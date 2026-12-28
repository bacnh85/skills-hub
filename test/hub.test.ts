import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHub } from "../src/hub.ts";

function authHeaders(token: string, json = true) {
  return json
    ? { authorization: `Bearer ${token}`, "content-type": "application/json" }
    : { authorization: `Bearer ${token}` };
}

test("isolated concurrent hubs do not share skills, settings, or undo buffers", async () => {
  const hubA = await createHub({ dbPath: ":memory:", env: { ADMIN_TOKEN: "sk_hub_a" } });
  const hubB = await createHub({ dbPath: ":memory:", env: { ADMIN_TOKEN: "sk_hub_b" } });
  try {
    const createRes = await hubA.app.inject({
      method: "POST",
      url: "/api/skills",
      headers: authHeaders("sk_hub_a"),
      payload: {
        name: "alpha-only",
        description: "Skill that exists only in Hub A. Use when verifying multi-hub isolation.",
        body: "# Alpha\n\nInstructions for hub A.",
        semver: "1.0.0",
        publish: true,
      },
    });
    assert.equal(createRes.statusCode, 201);

    const listA = await hubA.app.inject({ method: "GET", url: "/api/skills", headers: authHeaders("sk_hub_a") });
    const listB = await hubB.app.inject({ method: "GET", url: "/api/skills", headers: authHeaders("sk_hub_b") });
    assert.equal(listA.statusCode, 200);
    assert.equal(listB.statusCode, 200);
    assert.equal(listA.json().length, 1);
    assert.equal(listA.json()[0].name, "alpha-only");
    assert.deepEqual(listB.json(), []);

    // Settings override stays isolated
    const tzRes = await hubA.app.inject({
      method: "PUT",
      url: "/api/settings/timezone",
      headers: authHeaders("sk_hub_a"),
      payload: { timezone: "Asia/Tokyo" },
    });
    assert.equal(tzRes.statusCode, 200);
    const setA = await hubA.app.inject({ method: "GET", url: "/api/settings", headers: authHeaders("sk_hub_a") });
    const setB = await hubB.app.inject({ method: "GET", url: "/api/settings", headers: authHeaders("sk_hub_b") });
    assert.equal(setA.json().timezone.effective, "Asia/Tokyo");
    assert.equal(setB.json().timezone.effective, null);

    // Undo buffer stays isolated between hubs
    const delA = await hubA.app.inject({
      method: "DELETE",
      url: "/api/skills/alpha-only",
      headers: authHeaders("sk_hub_a", false),
    });
    assert.equal(delA.statusCode, 200);
    const undoId = delA.json().undo_id;

    const undoB = await hubB.app.inject({
      method: "POST",
      url: "/api/skills/undo-delete",
      headers: authHeaders("sk_hub_b"),
      payload: { undo_id: undoId },
    });
    assert.equal(undoB.statusCode, 404);

    const undoA = await hubA.app.inject({
      method: "POST",
      url: "/api/skills/undo-delete",
      headers: authHeaders("sk_hub_a"),
      payload: { undo_id: undoId },
    });
    assert.equal(undoA.statusCode, 200);
    assert.deepEqual(undoA.json().restored, ["alpha-only"]);
  } finally {
    await hubA.close();
    await hubB.close();
  }
});

test("bootstrap invariants: auto token, env token, env admin user, and reopen", async () => {
  // 1. Auto-generated break-glass admin token returned silently
  const autoHub = await createHub({ dbPath: ":memory:", env: {} });
  try {
    assert.equal(autoHub.bootstrap.adminTokenCreated, true);
    assert.equal(autoHub.bootstrap.adminTokenFromEnv, false);
    assert.match(autoHub.bootstrap.adminToken ?? "", /^sk_/);

    const ok = await autoHub.app.inject({
      method: "GET",
      url: "/api/skills",
      headers: authHeaders(autoHub.bootstrap.adminToken!),
    });
    assert.equal(ok.statusCode, 200);
  } finally {
    await autoHub.close();
  }

  // 2. Env ADMIN_TOKEN is not returned in bootstrap info
  const envHub = await createHub({ dbPath: ":memory:", env: { ADMIN_TOKEN: "sk_from_env" } });
  try {
    assert.equal(envHub.bootstrap.adminTokenCreated, true);
    assert.equal(envHub.bootstrap.adminTokenFromEnv, true);
    assert.equal(envHub.bootstrap.adminToken, undefined);

    const ok = await envHub.app.inject({
      method: "GET",
      url: "/api/skills",
      headers: authHeaders("sk_from_env"),
    });
    assert.equal(ok.statusCode, 200);
  } finally {
    await envHub.close();
  }

  // 3. ADMIN_EMAIL + ADMIN_PASSWORD seeds an admin user that can log in
  const userHub = await createHub({
    dbPath: ":memory:",
    env: { ADMIN_EMAIL: "Owner@Example.com", ADMIN_PASSWORD: "password1234" },
  });
  try {
    assert.equal(userHub.bootstrap.adminUserCreated, "owner@example.com");
    const login = await userHub.app.inject({
      method: "POST",
      url: "/auth/login",
      headers: { "content-type": "application/json" },
      payload: { email: "owner@example.com", password: "password1234" },
    });
    assert.equal(login.statusCode, 200);
    assert.equal(login.json().role, "admin");
  } finally {
    await userHub.close();
  }

  // 4. Reopening a file-backed DB does not recreate the admin token
  const dir = mkdtempSync(join(tmpdir(), "hub-reopen-"));
  const dbPath = join(dir, "portal.db");
  try {
    const first = await createHub({ dbPath, env: {} });
    const token = first.bootstrap.adminToken!;
    assert.equal(first.bootstrap.adminTokenCreated, true);
    await first.close();

    const second = await createHub({ dbPath, env: {} });
    assert.equal(second.bootstrap.adminTokenCreated, false);
    assert.equal(second.bootstrap.adminToken, undefined);
    const ok = await second.app.inject({
      method: "GET",
      url: "/api/skills",
      headers: authHeaders(token),
    });
    assert.equal(ok.statusCode, 200);
    await second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("typed runtime settings provenance, overrides, clearing back to env, and tz validation", async () => {
  const warnings: string[] = [];
  const hub = await createHub({
    dbPath: ":memory:",
    env: {
      ADMIN_TOKEN: "sk_settings",
      AI_BASE_URL: "https://env-ai.example/v1",
      AI_MODEL: "env-model",
      OIDC_ISSUER: "https://env-oidc.example",
      OIDC_CLIENT_ID: "env-client",
      TZ: "America/New_York",
    },
    onWarn: (msg) => warnings.push(msg),
  });
  try {
    const initial = (
      await hub.app.inject({ method: "GET", url: "/api/settings", headers: authHeaders("sk_settings") })
    ).json();
    assert.equal(initial.ai.base_url, "https://env-ai.example/v1");
    assert.equal(initial.ai.source.base_url, "env");
    assert.equal(initial.ai.source.api_key, "unset");
    assert.equal(initial.oidc.issuer, "https://env-oidc.example");
    assert.equal(initial.oidc.source.issuer, "env");
    assert.equal(initial.oidc.source.enabled, "unset");
    assert.equal(initial.timezone.effective, "America/New_York");
    assert.equal(initial.timezone.source, "env");

    // Override AI, OIDC, timezone -> provenance becomes "settings"
    await hub.app.inject({
      method: "PUT",
      url: "/api/settings/ai",
      headers: authHeaders("sk_settings"),
      payload: { base_url: "https://db-ai.example/v1", model: "db-model", api_key: "secret-key", thinking_level: "high" },
    });
    await hub.app.inject({
      method: "PUT",
      url: "/api/settings/oidc",
      headers: authHeaders("sk_settings"),
      payload: { enabled: true, issuer: "https://db-oidc.example/", client_id: "db-client" },
    });
    await hub.app.inject({
      method: "PUT",
      url: "/api/settings/timezone",
      headers: authHeaders("sk_settings"),
      payload: { timezone: "asia/ho_chi_minh" },
    });

    const overridden = (
      await hub.app.inject({ method: "GET", url: "/api/settings", headers: authHeaders("sk_settings") })
    ).json();
    assert.equal(overridden.ai.base_url, "https://db-ai.example/v1");
    assert.equal(overridden.ai.api_key_set, true);
    assert.equal(overridden.ai.thinking_level, "high");
    assert.equal(overridden.ai.source.base_url, "settings");
    assert.equal(overridden.ai.source.thinking_level, "settings");
    assert.equal(overridden.oidc.enabled, true);
    assert.equal(overridden.oidc.issuer, "https://db-oidc.example");
    assert.equal(overridden.oidc.source.enabled, "settings");
    assert.equal(overridden.oidc.source.issuer, "settings");
    assert.equal(overridden.timezone.effective, "Asia/Ho_Chi_Minh");
    assert.equal(overridden.timezone.source, "settings");

    // Invalid IANA timezone rejected with 400
    const badTz = await hub.app.inject({
      method: "PUT",
      url: "/api/settings/timezone",
      headers: authHeaders("sk_settings"),
      payload: { timezone: "Mars/Olympus_Mons" },
    });
    assert.equal(badTz.statusCode, 400);

    // Clear overrides -> fall back to env
    await hub.app.inject({
      method: "PUT",
      url: "/api/settings/ai",
      headers: authHeaders("sk_settings"),
      payload: { base_url: "", model: "", api_key: "" },
    });
    await hub.app.inject({
      method: "PUT",
      url: "/api/settings/timezone",
      headers: authHeaders("sk_settings"),
      payload: { timezone: null },
    });

    const cleared = (
      await hub.app.inject({ method: "GET", url: "/api/settings", headers: authHeaders("sk_settings") })
    ).json();
    assert.equal(cleared.ai.base_url, "https://env-ai.example/v1");
    assert.equal(cleared.ai.source.base_url, "env");
    assert.equal(cleared.ai.api_key_set, false);
    assert.equal(cleared.timezone.effective, "America/New_York");
    assert.equal(cleared.timezone.source, "env");
    assert.deepEqual(warnings, []);

    // Invalid DB values for ai_thinking_level and oidc_default_role fall back and do not claim "settings" provenance
    hub.ctx.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('ai_thinking_level', 'bogus')").run();
    hub.ctx.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('oidc_default_role', 'superuser')").run();
    const afterBad = (
      await hub.app.inject({ method: "GET", url: "/api/settings", headers: authHeaders("sk_settings") })
    ).json();
    assert.equal(afterBad.ai.thinking_level, "medium");
    assert.equal(afterBad.ai.source.thinking_level, "unset");
    assert.equal(afterBad.oidc.default_role, "viewer");
    assert.equal(afterBad.oidc.source.default_role, "unset");
  } finally {
    await hub.close();
  }
});

test("injected fetch adapter handles AI and OIDC test endpoints without sockets", async () => {
  const seenUrls: string[] = [];
  const fakeFetch: typeof globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    seenUrls.push(url);
    if (url === "https://fake-ai.test/v1/models") {
      return new Response(JSON.stringify({ data: [{ id: "model-alpha" }, { id: "model-beta" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === "https://fake-oidc.test/.well-known/openid-configuration") {
      return new Response(
        JSON.stringify({
          issuer: "https://fake-oidc.test",
          authorization_endpoint: "https://fake-oidc.test/authorize",
          token_endpoint: "https://fake-oidc.test/token",
          jwks_uri: "https://fake-oidc.test/jwks",
          code_challenge_methods_supported: ["S256"],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === "https://fake-oidc.test/jwks") {
      return new Response(JSON.stringify({ keys: [{ kty: "OKP", crv: "Ed25519", x: "abc", kid: "k1" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  };

  const hub = await createHub({
    dbPath: ":memory:",
    env: {
      ADMIN_TOKEN: "sk_fetch",
      AI_BASE_URL: "https://fake-ai.test/v1",
      AI_MODEL: "model-alpha",
      OIDC_ISSUER: "https://fake-oidc.test",
    },
    fetch: fakeFetch,
  });
  try {
    const aiTest = await hub.app.inject({
      method: "POST",
      url: "/api/settings/ai/test",
      headers: authHeaders("sk_fetch", false),
    });
    assert.equal(aiTest.statusCode, 200);
    assert.equal(aiTest.json().ok, true);
    assert.deepEqual(aiTest.json().models, ["model-alpha", "model-beta"]);
    assert.equal(aiTest.json().model_known, true);

    const oidcTest = await hub.app.inject({
      method: "POST",
      url: "/api/settings/oidc/test",
      headers: authHeaders("sk_fetch"),
      payload: {},
    });
    assert.equal(oidcTest.statusCode, 200);
    assert.equal(oidcTest.json().ok, true);
    assert.equal(oidcTest.json().jwks_keys, 1);
    assert.equal(oidcTest.json().pkce_s256, true);

    assert.deepEqual(seenUrls, [
      "https://fake-ai.test/v1/models",
      "https://fake-oidc.test/.well-known/openid-configuration",
      "https://fake-oidc.test/jwks",
    ]);
  } finally {
    await hub.close();
  }
});

test("startWorkers and close are idempotent", async () => {
  const hub = await createHub({ dbPath: ":memory:", env: { ADMIN_TOKEN: "sk_life" } });
  hub.startWorkers();
  hub.startWorkers();
  await hub.close();
  await hub.close();
  // Calling startWorkers after close must remain a no-op
  hub.startWorkers();
});
