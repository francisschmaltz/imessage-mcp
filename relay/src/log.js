const warnings = {
  backend_http: "The configured Mac backend URL uses plain HTTP.",
  backend_untrusted_certificate: "The relay connected to the Mac backend over HTTPS with an untrusted certificate.",
};
const successes = new Set(["ready", "ok"]);

export function createRelayLogger({ stdout = process.stdout, stderr = process.stderr } = {}) {
  return function log({ event, result, level, code, reason, errorCode, stage, operation, status,
    upstreamStatus, durationMs, accountId, warning }) {
    const warningReason = Object.hasOwn(warnings, warning) ? warnings[warning] : undefined;
    const severity = level ?? (successes.has(result) ? (warningReason ? "warn" : "info") : "error");
    const stream = severity === "info" ? stdout : stderr;
    stream.write(`${JSON.stringify({
      time: new Date().toISOString(), level: severity, event, result, code, reason, errorCode, stage,
      operation, status, upstreamStatus, durationMs, accountId, warning, warningReason,
    })}\n`);
  };
}

export const log = createRelayLogger();
