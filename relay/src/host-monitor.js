import { probeHostStatus } from "./host-status.js";

const CHECK_INTERVAL_MS = 15 * 60_000;
const MAX_RUNNING_CHECKS = 4;

export function createHostMonitor({ store, validateBackendUrl, log, probe = probeHostStatus }) {
  const controller = new AbortController();
  const { signal } = controller;
  const pending = new Set();
  const running = new Map();
  let timer;
  let scan;

  async function runCheck(email) {
    const backend = await store.getHostCheck(email);
    if (!backend || signal.aborted) return;

    let status;
    try {
      validateBackendUrl(backend.url);
      status = await probe(backend, { signal });
    } catch {
      status = { state: "error" };
    }
    if (!signal.aborted) await store.recordHostStatus(backend, status);
  }

  function startPending() {
    if (signal.aborted) return;
    for (const email of pending) {
      if (running.size >= MAX_RUNNING_CHECKS) break;
      if (running.has(email)) continue;

      pending.delete(email);
      const check = runCheck(email).catch(() => {
        log({ event: "host_status", result: "check_failed" });
      }).finally(() => {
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
      log({ event: "host_status", result: "scan_failed" });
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
