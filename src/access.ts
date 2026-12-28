import type { DatabaseSync } from "node:sqlite";
import { genToken, sha256, withTransaction } from "./db.ts";
import { isAdmin, isEditorOrAdmin, isHuman, type Actor } from "./auth.ts";
import { parsePin } from "./pin.ts";
import type { ResolvedSkill } from "./skills/catalog.ts";

export type AccessErrorCode = "forbidden" | "not_found" | "conflict" | "validation";

export interface AccessError {
  code: AccessErrorCode;
  message: string;
}

export type AccessResult<T> = { ok: true; value: T } | { ok: false; error: AccessError };

export function accessErrorHttpStatus(code: AccessErrorCode): number {
  switch (code) {
    case "forbidden":
      return 403;
    case "not_found":
      return 404;
    case "conflict":
      return 409;
    case "validation":
      return 400;
  }
}

export type TokenScope = "skills:read" | "skills:write";
export type AssignmentKind = "category" | "collection" | "skill";

export interface TokenSummary {
  id: number;
  name: string;
  prefix: string;
  scopes: TokenScope[];
  scopes_json: string;
  owner_user_id: number | null;
  owner_email: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
  created_at: string;
}

export interface MintTokenInput {
  name: string;
  scopes?: TokenScope[];
  expires_in_days?: number | null;
  auditAction?: "token.create" | "token.create.cli";
}

export interface MintedToken {
  id: number;
  token: string;
  expires_at: string | null;
}

export interface TokenAssignment {
  id: number;
  kind: AssignmentKind;
  target_id: number;
  pin: string;
  target_name: string | null;
}

export interface SetAssignmentInput {
  kind: AssignmentKind;
  target_id: number;
  pin?: string;
}

export interface TokenPreviewSkill {
  name: string;
  semver: string;
  description: string;
  category: string | null;
  pin: string;
}

export interface GroupAssignment {
  id: number;
  group_name: string;
  kind: AssignmentKind;
  target_id: number;
  pin: string;
  target_name: string | null;
}

export interface SetGroupAssignmentInput {
  group_name: string;
  kind: AssignmentKind;
  target_id: number;
  pin?: string;
}

export interface AccessDeps {
  db: DatabaseSync;
  previewToken(tokenId: number): ResolvedSkill[];
  audit(actor_kind: "admin" | "user" | "token" | "system", actor_id: number | null, action: string, detail?: unknown): void;
}

export interface ActorAccess {
  listTokens(): AccessResult<TokenSummary[]>;
  mintToken(input: MintTokenInput): AccessResult<MintedToken>;
  revokeToken(tokenId: number): AccessResult<{ ok: true }>;
  purgeToken(tokenId: number): AccessResult<{ ok: true }>;
  listAssignments(tokenId: number): AccessResult<TokenAssignment[]>;
  setAssignment(tokenId: number, input: SetAssignmentInput): AccessResult<{ ok: true; pin: string }>;
  deleteAssignment(tokenId: number, assignmentId: number): AccessResult<{ ok: true }>;
  previewToken(tokenId: number): AccessResult<TokenPreviewSkill[]>;
  activeTokenCount(): AccessResult<number>;
  listGroupAssignments(): AccessResult<GroupAssignment[]>;
  setGroupAssignment(input: SetGroupAssignmentInput): AccessResult<{ ok: true; pin: string }>;
  deleteGroupAssignment(id: number): AccessResult<{ ok: true }>;
}

export interface Access {
  for(actor: Actor): ActorAccess;
}

const targetNameExpr = (alias: string) =>
  `CASE ${alias}.kind WHEN 'category' THEN (SELECT name FROM categories WHERE id = ${alias}.target_id)
                      WHEN 'collection' THEN (SELECT name FROM collections WHERE id = ${alias}.target_id)
                      ELSE (SELECT name FROM skills WHERE id = ${alias}.target_id) END AS target_name`;

function ok<T>(value: T): AccessResult<T> {
  return { ok: true, value };
}

function err<T = never>(code: AccessErrorCode, message: string): AccessResult<T> {
  return { ok: false, error: { code, message } };
}

function ownsToken(actor: Actor, tok: { owner_user_id: number | null }): boolean {
  if (isAdmin(actor)) return true;
  return actor.kind === "user" && tok.owner_user_id === actor.id;
}

export function createAccess(deps: AccessDeps): Access {
  const { db, audit } = deps;

  const auditFor = (actor: Actor, action: string, detail: unknown = {}) => {
    audit(actor.kind, actor.id, action, detail);
  };

  const requireHuman = (actor: Actor): AccessResult<true> => {
    if (!isHuman(actor)) {
      return err("forbidden", "forbidden: user or admin session required");
    }
    return ok(true);
  };

  const requireAdmin = (actor: Actor): AccessResult<true> => {
    if (!isAdmin(actor)) {
      return err("forbidden", "forbidden: admin role required");
    }
    return ok(true);
  };

  const loadOwnedToken = (
    actor: Actor,
    tokenId: number,
  ): AccessResult<{ id: number; owner_user_id: number | null; revoked_at: string | null }> => {
    const human = requireHuman(actor);
    if (!human.ok) return human;
    const tok = db
      .prepare("SELECT id, owner_user_id, revoked_at FROM tokens WHERE id = ?")
      .get(tokenId) as { id: number; owner_user_id: number | null; revoked_at: string | null } | undefined;
    if (!tok) return err("not_found", "token not found");
    if (!ownsToken(actor, tok)) return err("forbidden", "forbidden");
    return ok(tok);
  };

  const applyGroupDefaultsToToken = (tokenId: number, groups: string[]) => {
    if (!groups.length) return;
    const lowered = groups.map((g) => g.trim().toLowerCase()).filter(Boolean);
    if (!lowered.length) return;
    const placeholders = lowered.map(() => "?").join(",");
    const rows = db
      .prepare(`SELECT kind, target_id, pin FROM group_assignments WHERE LOWER(group_name) IN (${placeholders})`)
      .all(...lowered) as { kind: string; target_id: number; pin: string }[];
    const stmt = db.prepare(
      "INSERT OR IGNORE INTO assignments (token_id, kind, target_id, pin) VALUES (?, ?, ?, ?)",
    );
    for (const r of rows) {
      stmt.run(tokenId, r.kind, r.target_id, r.pin);
    }
  };

  return {
    for(actor: Actor): ActorAccess {
      return {
        listTokens() {
          const human = requireHuman(actor);
          if (!human.ok) return human;
          const sql = isAdmin(actor)
            ? `SELECT t.id, t.name, t.prefix, t.scopes_json, t.owner_user_id, u.email AS owner_email, t.expires_at, t.revoked_at, t.last_used_at, t.created_at
               FROM tokens t LEFT JOIN users u ON u.id = t.owner_user_id
               ORDER BY t.created_at DESC`
            : `SELECT t.id, t.name, t.prefix, t.scopes_json, t.owner_user_id, u.email AS owner_email, t.expires_at, t.revoked_at, t.last_used_at, t.created_at
               FROM tokens t LEFT JOIN users u ON u.id = t.owner_user_id
               WHERE t.owner_user_id = ?
               ORDER BY t.created_at DESC`;
          const rows = (isAdmin(actor) ? db.prepare(sql).all() : db.prepare(sql).all(actor.id)) as any[];
          return ok(rows.map((r) => ({ ...r, scopes: JSON.parse(r.scopes_json) })));
        },

        mintToken(input) {
          const human = requireHuman(actor);
          if (!human.ok) return human;
          const name = input.name.trim();
          if (!name || name.length > 64) {
            return err("validation", "token name must be 1-64 characters");
          }
          const scopes: TokenScope[] = input.scopes ?? ["skills:read"];
          if (scopes.includes("skills:write") && !isEditorOrAdmin(actor)) {
            return err("forbidden", "viewer role can only mint skills:read tokens");
          }
          let expiresAt: string | null = null;
          if (input.expires_in_days != null) {
            if (!Number.isInteger(input.expires_in_days) || input.expires_in_days < 1 || input.expires_in_days > 3650) {
              return err("validation", "expires_in_days must be an integer between 1 and 3650");
            }
            const expRow = db
              .prepare("SELECT datetime('now', '+' || ? || ' days') AS ts")
              .get(input.expires_in_days) as { ts: string };
            expiresAt = expRow.ts;
          }
          const token = genToken("ct");
          const ownerUserId = actor.kind === "user" ? actor.id : null;
          const r = db
            .prepare("INSERT INTO tokens (name, token_hash, prefix, scopes_json, owner_user_id, expires_at) VALUES (?,?,?,?,?,?)")
            .run(name, sha256(token), token.slice(0, 8), JSON.stringify(scopes), ownerUserId, expiresAt);
          const tokenId = Number(r.lastInsertRowid);
          if (actor.kind === "user" && actor.groups.length > 0) {
            applyGroupDefaultsToToken(tokenId, actor.groups);
          }
          const auditAction = input.auditAction ?? "token.create";
          auditFor(actor, auditAction, {
            name,
            scopes,
            ...(auditAction === "token.create.cli" ? {} : { expires_at: expiresAt }),
            token_id: tokenId,
          });
          return ok({ id: tokenId, token, expires_at: expiresAt });
        },

        revokeToken(tokenId) {
          const owned = loadOwnedToken(actor, tokenId);
          if (!owned.ok) return owned;
          db.prepare("UPDATE tokens SET revoked_at = datetime('now') WHERE id = ?").run(tokenId);
          auditFor(actor, "token.revoke", { id: tokenId });
          return ok({ ok: true });
        },

        purgeToken(tokenId) {
          const owned = loadOwnedToken(actor, tokenId);
          if (!owned.ok) return owned;
          if (!owned.value.revoked_at) {
            return err("conflict", "revoke the token before deleting it");
          }
          withTransaction(db, () => {
            db.prepare("DELETE FROM assignments WHERE token_id = ?").run(tokenId);
            db.prepare("DELETE FROM tokens WHERE id = ?").run(tokenId);
          });
          auditFor(actor, "token.purge", { id: tokenId });
          return ok({ ok: true });
        },

        listAssignments(tokenId) {
          const owned = loadOwnedToken(actor, tokenId);
          if (!owned.ok) return owned;
          const rows = db
            .prepare(
              `SELECT a.id, a.kind, a.target_id, a.pin,
                 ${targetNameExpr("a")}
               FROM assignments a WHERE a.token_id = ? ORDER BY a.kind, a.id`,
            )
            .all(tokenId) as unknown as TokenAssignment[];
          return ok(rows);
        },

        setAssignment(tokenId, input) {
          const owned = loadOwnedToken(actor, tokenId);
          if (!owned.ok) return owned;
          const parsedPin = parsePin(input.pin ?? "latest");
          if (!parsedPin.ok) return err("validation", parsedPin.error);
          db.prepare(
            "INSERT INTO assignments (token_id, kind, target_id, pin) VALUES (?,?,?,?) ON CONFLICT(token_id, kind, target_id) DO UPDATE SET pin = excluded.pin",
          ).run(tokenId, input.kind, input.target_id, parsedPin.canonical);
          auditFor(actor, "assignment.set", {
            token_id: tokenId,
            kind: input.kind,
            target_id: input.target_id,
            pin: parsedPin.canonical,
          });
          return ok({ ok: true, pin: parsedPin.canonical });
        },

        deleteAssignment(tokenId, assignmentId) {
          const owned = loadOwnedToken(actor, tokenId);
          if (!owned.ok) return owned;
          db.prepare("DELETE FROM assignments WHERE id = ? AND token_id = ?").run(assignmentId, tokenId);
          auditFor(actor, "assignment.delete", { token_id: tokenId, aid: assignmentId });
          return ok({ ok: true });
        },

        previewToken(tokenId) {
          const owned = loadOwnedToken(actor, tokenId);
          if (!owned.ok) return owned;
          return ok(
            deps.previewToken(tokenId).map((r) => ({
              name: r.name,
              semver: r.semver,
              description: r.description,
              category: r.category,
              pin: r.pin,
            })),
          );
        },

        activeTokenCount() {
          const human = requireHuman(actor);
          if (!human.ok) return human;
          const row = isAdmin(actor)
            ? (db.prepare("SELECT COUNT(*) n FROM tokens WHERE revoked_at IS NULL").get() as { n: number })
            : (db
                .prepare("SELECT COUNT(*) n FROM tokens WHERE revoked_at IS NULL AND owner_user_id = ?")
                .get(actor.id) as { n: number });
          return ok(row.n);
        },

        listGroupAssignments() {
          const admin = requireAdmin(actor);
          if (!admin.ok) return admin;
          const rows = db
            .prepare(
              `SELECT g.id, g.group_name, g.kind, g.target_id, g.pin,
                 ${targetNameExpr("g")}
               FROM group_assignments g
               ORDER BY g.group_name, g.kind, g.id`,
            )
            .all() as unknown as GroupAssignment[];
          return ok(rows);
        },

        setGroupAssignment(input) {
          const admin = requireAdmin(actor);
          if (!admin.ok) return admin;
          const groupName = input.group_name.trim();
          if (!groupName || groupName.length > 128) {
            return err("validation", "group_name must be 1-128 characters");
          }
          const parsedPin = parsePin(input.pin ?? "latest");
          if (!parsedPin.ok) return err("validation", parsedPin.error);
          db.prepare(
            `INSERT INTO group_assignments (group_name, kind, target_id, pin)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(group_name, kind, target_id) DO UPDATE SET pin = excluded.pin`,
          ).run(groupName, input.kind, input.target_id, parsedPin.canonical);
          auditFor(actor, "group_assignment.set", {
            group_name: groupName,
            kind: input.kind,
            target_id: input.target_id,
            pin: parsedPin.canonical,
          });
          return ok({ ok: true, pin: parsedPin.canonical });
        },

        deleteGroupAssignment(id) {
          const admin = requireAdmin(actor);
          if (!admin.ok) return admin;
          db.prepare("DELETE FROM group_assignments WHERE id = ?").run(id);
          auditFor(actor, "group_assignment.delete", { id });
          return ok({ ok: true });
        },
      };
    },
  };
}
