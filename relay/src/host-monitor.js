import { probeHostStatus } from "./host-status.js";
import { backendDiagnostic } from "./proxy.js";

const CHECK_INTERVAL_MS = 15 * 60_000;
const MAX_RUNNING_CHECKS = 4;

export function createHostMonitor({ store, validateBackendUrl, log, probe = probeHostStatus }) {
  const controller = new AbortController();
  const { signal } = controller;
  const pending = new Set();
  const running = new Map();
  let timer;
  let scan;

  function report(result, code, reason) {
    if (!signal.aborted) log({ event: "host_status", level: "error", result, code, reason });
  }

  async function inspectBackend(backend) {
    try {
      validateBackendUrl(backend.url);
    } catch {
      return { state: "error", problem: "backend_url_denied" };
    }
    try {
      return await probe(backend, { signal });
    } catch {
      const { code, reason } = backendDiagnostic("host_status_probe_failed");
      report("check_failed", code, reason);
      return { state: "error", problem: code };
    }
  }

  async function runCheck(email) {
    let backend;
    try {
      backend = await store.getHostCheck(email);
    } catch {
      report("check_failed", "host_assignment_read_failed", "The relay could not read the saved Mac assignment from PostgreSQL.");
      return;
    }
    if (!backend || signal.aborted) return;

    const status = await inspectBackend(backend);
    if (signal.aborted) return;
    try {
      await store.recordHostStatus(backend, status);
    } catch {
      report("check_failed", "host_status_save_failed", "The relay could not save the Mac status in PostgreSQL.");
    }
  }

  function startPending() {
    if (signal.aborted) return;
    for (const email of pending) {
      if (running.size >= MAX_RUNNING_CHECKS) break;
      if (running.has(email)) continue;

      pending.delete(email);
      const check = runCheck(email).finally(() => {
        running.delete(email);
        startPending();
      });
      running.set(email, check);
    }
  }

  function checkHost(email) {
    if (signal.aborted) return;
    // A save during a running check needs a fresh snapshot after that check finishes.
    pending.add(email);
    startPending();
  }

  async function scanHosts() {
    try {
      if (signal.aborted) return;
      const emails = await store.listHostChecks();
      if (signal.aborted) return;
      for (const email of emails) {
        if (!running.has(email)) pending.add(email);
      }
      startPending();
    } catch {
      report("scan_failed", "host_assignments_list_failed", "The relay could not list Mac assignments in PostgreSQL.");
    } finally {
      scan = undefined;
    }
  }

  function refresh() {
    if (scan || signal.aborted) return;
    scan = Promise.resolve().then(scanHosts);
  }

  return {
    start() {
      if (timer || signal.aborted) return;
      refresh();
      timer = setInterval(refresh, CHECK_INTERVAL_MS);
      timer.unref();
    },
    checkHost,
    async stop() {
      controller.abort();
      clearInterval(timer);
      pending.clear();
      await Promise.all([scan, ...running.values()]);
    },
  };
}
