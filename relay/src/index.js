import pg from "pg";
import { createActivityLogger } from "./activity.js";
import { createRelay, DUO_CALLBACK } from "./app.js";
import { loadConfig } from "./config.js";
import { createDuo, duoFailure } from "./duo.js";
import { createHostMonitor } from "./host-monitor.js";
import { log } from "./log.js";
import { listenerFailure, postgresFailure } from "./startup-diagnostics.js";
import { openStore } from "./store.js";

function startupFailure(result, details) {
  log({ event: "startup", level: "error", result, ...details });
  process.exitCode = 1;
}

function storageFailure(result, error) {
  log({ event: "storage", level: "error", result, ...postgresFailure(error) });
}

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    // loadConfig exposes only fixed messages about its environment variable checks.
    startupFailure("invalid_configuration", { reason: error.message });
    return;
  }
  let duo;
  try {
    duo = await createDuo({ ...config.duo, redirectUri: new URL(DUO_CALLBACK, config.publicUrl).href });
  } catch (error) {
    startupFailure("duo_discovery_failed", duoFailure(error));
    return;
  }

  let pool;
  let store;
  let storageStage = "connect";
  try {
    pool = new pg.Pool({
      connectionString: config.databaseUrl,
      application_name: "imessage-relay",
      connectionTimeoutMillis: 5_000,
      statement_timeout: 5_000,
      idle_in_transaction_session_timeout: 10_000,
      max: 8,
    });
    pool.on("error", error => log({ event: "storage", level: "error", result: "connection_lost", ...postgresFailure(error, "connect") }));
    const client = await pool.connect();
    client.release();
    storageStage = "initialize";
    store = await openStore(pool, config.stateKey);
  } catch (error) {
    startupFailure(storageStage === "connect" ? "database_connection_failed" : "database_initialization_failed", postgresFailure(error, storageStage));
    await pool?.end().catch(error => storageFailure("close_failed", error));
    return;
  }

  const activity = createActivityLogger({ store, log });
  const hostMonitor = createHostMonitor({ store, validateBackendUrl: config.validateBackendUrl, log });
  let server;
  try {
    server = createRelay({ config, store, duo, log: activity.log, checkHost: hostMonitor.checkHost });
  } catch {
    startupFailure("relay_initialization_failed", { reason: "The relay could not initialize its HTTP and OAuth handlers." });
    await store.close().catch(error => storageFailure("close_failed", error));
    return;
  }

  const prune = setInterval(() => {
    store.prune().catch(error => storageFailure("prune_failed", error));
  }, 5 * 60_000);
  prune.unref();
  function closeStore() {
    clearInterval(prune);
    Promise.all([hostMonitor.stop(), activity.drain()])
      .catch(() => log({ event: "shutdown", level: "error", result: "drain_failed", reason: "The relay could not finish its background work before shutting down." }))
      .then(() => store.close())
      .catch(error => storageFailure("close_failed", error));
  }
  server.once("error", error => {
    startupFailure("listener_failed", listenerFailure(error));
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
  startupFailure("unexpected_failure", { reason: "The relay encountered an unexpected startup error." });
});
