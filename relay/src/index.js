import pg from "pg";
import { createActivityLogger } from "./activity.js";
import { createRelay, DUO_CALLBACK } from "./app.js";
import { loadConfig } from "./config.js";
import { createDuo } from "./duo.js";
import { createHostMonitor } from "./host-monitor.js";
import { openStore } from "./store.js";

const log = entry => console.log(JSON.stringify({ time: new Date().toISOString(), ...entry }));

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    log({ event: "startup", result: "invalid_configuration", reason: error.message });
    process.exitCode = 1;
    return;
  }
  const duo = await createDuo({ ...config.duo, redirectUri: new URL(DUO_CALLBACK, config.publicUrl).href });
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    application_name: "imessage-relay",
    connectionTimeoutMillis: 5_000,
    statement_timeout: 5_000,
    idle_in_transaction_session_timeout: 10_000,
    max: 8,
  });
  pool.on("error", () => log({ event: "storage", result: "connection_lost" }));
  let store;
  let activity;
  let hostMonitor;
  let server;
  try {
    store = await openStore(pool, config.stateKey);
    activity = createActivityLogger({ store, log });
    hostMonitor = createHostMonitor({ store, validateBackendUrl: config.validateBackendUrl, log });
    server = createRelay({ config, store, duo, log: activity.log, checkHost: hostMonitor.checkHost });
  } catch (error) {
    await pool.end();
    throw error;
  }
  const prune = setInterval(() => {
    store.prune().catch(() => {
      log({ event: "storage", result: "prune_failed" });
    });
  }, 5 * 60_000);
  prune.unref();
  function closeStore() {
    clearInterval(prune);
    Promise.all([hostMonitor.stop(), activity.drain()])
      .then(() => store.close()).catch(() => log({ event: "storage", result: "close_failed" }));
  }
  server.once("error", () => {
    log({ event: "startup", result: "listener_failed" });
    process.exitCode = 1;
    closeStore();
  });
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.once(signal, () => server.close(closeStore));
  }
  server.listen(config.port, config.host, () => {
    log({ event: "startup", result: "ready" });
    hostMonitor.start();
  });
}

main().catch(() => {
  log({ event: "startup", result: "duo_or_storage_failed" });
  process.exitCode = 1;
});
