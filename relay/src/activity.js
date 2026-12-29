import { postgresFailure } from "./startup-diagnostics.js";
import { isBackendErrorCode } from "./proxy.js";

export const ACTIVITY_LIMIT = 100;

const macRequestResults = new Set([
  "ok", "origin_denied", "unauthorized", "backend_unassigned", "backend_url_denied",
  "internal_error", "client_disconnected", "method_not_allowed", "unsupported_media_type",
  "request_too_large", "request_timeout", "upstream_auth_failed", "upstream_error",
  "upstream_invalid_response", "upstream_response_too_large", "upstream_unavailable", "upstream_timeout",
]);
const attachmentResults = new Set([
  ...macRequestResults, "invalid_attachment_request", "attachment_too_large", "attachment_range_unsatisfiable",
  "attachment_link_revoked", "transcription_disabled", "transcription_too_large", "transcription_unsupported",
  "transcription_failed",
]);
const results = new Map([
  ["mcp_request", macRequestResults],
  ["attachment_request", attachmentResults],
  ["attachment_link", attachmentResults],
  ["attachment_download", attachmentResults],
  ["mcp_sign_in", new Set(["ok", "denied"])],
  ["admin_sign_in", new Set(["ok", "denied"])],
  ["duo_sign_in", new Set(["failed"])],
  ["relay_request", new Set(["internal_error"])],
  ["oauth", new Set(["request_error", "server_error"])],
]);
const warnings = new Set(["backend_http", "backend_untrusted_certificate"]);
const duoSignInEvents = new Set(["duo_sign_in", "mcp_sign_in", "admin_sign_in"]);
const duoUpstreamErrors = new Set([
  "duo_client_auth_failed", "duo_token_rejected", "duo_token_exchange_failed", "duo_userinfo_failed",
  "duo_provider_http_error", "duo_provider_response_invalid", "duo_provider_timeout",
  "duo_provider_unreachable", "duo_provider_tls_failed",
]);
const accountIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function activityEntry({ event, result, warning, status, durationMs, accountId, messagesReturned, imagesReturned,
  code, upstreamStatus }) {
  if (!results.get(event)?.has(result)) return undefined;
  const request = event === "mcp_request" || results.get(event) === attachmentResults;
  const hasAccountId = typeof accountId === "string" && accountId.length === 36 && accountIdPattern.test(accountId);
  const validMessageCount = event === "mcp_request" && status >= 200 && status < 300 &&
    Number.isInteger(messagesReturned) && messagesReturned > 0 && messagesReturned <= 2_147_483_647;
  const deliveredImage = (event === "attachment_request" || event === "attachment_download") &&
    result === "ok" && status === 200 && imagesReturned === 1;
  const backendFailure = request &&
    (result.startsWith("upstream_") || result === "attachment_too_large" || result === "attachment_range_unsatisfiable" ||
      result === "transcription_failed" && upstreamStatus != null);
  const duoFailure = duoSignInEvents.has(event) && result !== "ok" && duoUpstreamErrors.has(code);
  return {
    time: new Date(),
    event,
    result,
    accountId: hasAccountId ? accountId : null,
    warning: request && warnings.has(warning) ? warning : null,
    status: request && result !== "client_disconnected" && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
    durationMs: request && Number.isInteger(durationMs) && durationMs >= 0 && durationMs <= 2_147_483_647 ? durationMs : null,
    messagesReturned: validMessageCount ? messagesReturned : null,
    imagesReturned: deliveredImage ? imagesReturned : null,
    upstreamCode: (backendFailure && isBackendErrorCode(code)) || duoFailure ? code : null,
    upstreamStatus: (backendFailure || duoFailure) && Number.isInteger(upstreamStatus) &&
      upstreamStatus >= 100 && upstreamStatus <= 599 ? upstreamStatus : null,
  };
}

export function createActivityLogger({ store, log }) {
  const pending = [];
  let writer;

  async function writePending() {
    try {
      while (pending.length) await store.appendActivity(pending.shift());
    } catch (error) {
      pending.length = 0;
      log({ event: "storage", result: "activity_write_failed", operation: "save recent admin activity", ...postgresFailure(error) });
    } finally {
      writer = undefined;
    }
  }

  return {
    log(entry) {
      log(entry);
      const activity = activityEntry(entry);
      if (!activity) return;
      // At most one write uses the shared pool. Keep the newest events during a burst.
      if (pending.length === ACTIVITY_LIMIT) pending.shift();
      pending.push(activity);
      writer ??= Promise.resolve().then(writePending);
    },
    async drain() { await writer; },
  };
}
