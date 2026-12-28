import { createHub } from "./hub.ts";

const hub = await createHub();

if (hub.bootstrap.adminTokenCreated) {
  if (hub.bootstrap.adminToken) {
    console.log("==============================================");
    console.log("Admin token (shown once, store it now):");
    console.log(hub.bootstrap.adminToken);
    console.log("==============================================");
  } else if (hub.bootstrap.adminTokenFromEnv) {
    console.log("Admin token from ADMIN_TOKEN env configured.");
  }
}

if (hub.bootstrap.adminUserCreated) {
  console.log(`Initial admin user configured for ${hub.bootstrap.adminUserCreated}.`);
}

hub.startWorkers();

const shutdown = async () => {
  await hub.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

try {
  await hub.app.listen({ port: hub.env.PORT, host: "0.0.0.0" });
  hub.settings.setBaseUrl(`http://localhost:${hub.env.PORT}`);
  console.log(`skills-hub listening on :${hub.env.PORT} — UI at /ui/index.html, MCP at /mcp`);
} catch (err) {
  hub.app.log.error(err);
  await hub.close();
  process.exit(1);
}
