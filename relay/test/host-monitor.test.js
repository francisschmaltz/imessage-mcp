import assert from "node:assert/strict";
import { test } from "node:test";
import { createHostMonitor } from "../src/host-monitor.js";

const flushChecks = () => new Promise(resolve => setImmediate(resolve));
const online = { state: "online", version: "1.2.3" };
const mailbox = "first@example.test";
const log = entry => assert.fail(`Unexpected monitor log: ${entry.result}`);

test("checks assigned hosts at launch and every 15 minutes", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const checked = [];
  const store = {
    async listHostChecks() { return [mailbox, "second@example.test"]; },
    async getHostCheck(email) { return { email, url: "https://mac.example.test/mcp" }; },
    async recordHostStatus(check, status) { checked.push([check.email, status]); },
  };
  const monitor = createHostMonitor({ store, probe: async () => online, validateBackendUrl: () => {}, log });
  t.after(() => monitor.stop());
  monitor.start();
  await flushChecks();
  assert.deepEqual(checked, [[mailbox, online], ["second@example.test", online]]);

  t.mock.timers.tick(15 * 60_000 - 1);
  await flushChecks();
  assert.equal(checked.length, 2);
  t.mock.timers.tick(1);
  await flushChecks();
  assert.deepEqual(checked.slice(2), checked.slice(0, 2));
});

test("limits simultaneous probes and rechecks after coalesced saves", async t => {
  const firstProbe = Promise.withResolvers();
  const otherProbes = Promise.withResolvers();
  const started = [];
  let revision = 1;
  const store = {
    async listHostChecks() { return [mailbox, "second", "third", "fourth", "fifth"]; },
    async getHostCheck(email) { return { email, revision, url: "https://mac.example.test/mcp" }; },
    async recordHostStatus() {},
  };
  const probe = async check => {
    started.push(check);
    await (check.email === mailbox && check.revision === 1 ? firstProbe.promise : otherProbes.promise);
    return online;
  };
  const monitor = createHostMonitor({ store, probe, validateBackendUrl: () => {}, log });
  t.after(async () => {
    firstProbe.resolve();
    otherProbes.resolve();
    await monitor.stop();
  });
  monitor.start();
  await flushChecks();
  assert.equal(started.length, 4);

  revision = 2;
  monitor.checkHost(mailbox);
  monitor.checkHost(mailbox);
  await flushChecks();
  assert.equal(started.length, 4);

  otherProbes.resolve();
  await flushChecks();
  assert.equal(started[4].email, "fifth");
  assert.equal(started.length, 5);
  firstProbe.resolve();
  await flushChecks();
  assert.deepEqual(started.filter(check => check.email === mailbox).map(check => check.revision), [1, 2]);
});

test("stops active checks and drops pending work on shutdown", async () => {
  const started = Promise.withResolvers();
  const store = {
    async getHostCheck(email) { return { email, url: "https://mac.example.test/mcp" }; },
    async recordHostStatus() { assert.fail("An aborted probe must not persist a result"); },
  };
  const probe = async (check, { signal }) => {
    started.resolve();
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    return online;
  };
  const monitor = createHostMonitor({ store, probe, validateBackendUrl: () => {}, log });
  monitor.checkHost(mailbox);
  await started.promise;
  monitor.checkHost(mailbox);
  await monitor.stop();
});

test("distinguishes status storage failures and keeps routine backend failures in the saved status", async t => {
  const logs = [];
  const statuses = [];
  const failure = new Error(`Do not print ${mailbox}`);
  const store = {
    async listHostChecks() { throw failure; },
    async getHostCheck(email) {
      if (email === "load") throw failure;
      return { email, url: "https://mac.example.test/mcp" };
    },
    async recordHostStatus(check, status) {
      if (check.email === "save") throw failure;
      statuses.push(status);
    },
  };
  const offline = { state: "unreachable", problem: "backend_connection_refused" };
  const monitor = createHostMonitor({
    store, probe: async () => offline, validateBackendUrl: () => {}, log: entry => logs.push(entry),
  });
  t.after(() => monitor.stop());
  monitor.start();
  monitor.checkHost("load");
  monitor.checkHost("save");
  monitor.checkHost(mailbox);
  await flushChecks();

  assert.deepEqual(statuses, [offline]);
  assert.deepEqual(logs.map(entry => entry.code).sort(), [
    "host_assignment_read_failed", "host_assignments_list_failed", "host_status_save_failed",
  ]);
  assert.ok(logs.every(entry => entry.level === "error" && entry.reason.includes("PostgreSQL")));
  assert.ok(!JSON.stringify(logs).includes(mailbox));
});
