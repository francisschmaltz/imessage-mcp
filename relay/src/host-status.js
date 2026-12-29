import { backendConnectionProblem, backendDiagnostic, backendHttpProblem, backendToolProblem, requestBackend } from "./proxy.js";

const TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_ERROR_BYTES = 16 * 1024;
const PROTOCOL_VERSION = "2025-06-18";
const REQUEST_ID = 1;
const REQUEST_BODY = Buffer.from(JSON.stringify({
  jsonrpc: "2.0",
  id: REQUEST_ID,
  method: "tools/call",
  params: { name: "server_status", arguments: {} },
}));
const states = new Set(["online", "unreachable", "unauthorized", "error"]);
const indexStates = new Set(["cold", "ready", "partial", "building", "failed"]);
const indexCacheStates = new Set(["disabled", "unavailable", "pending", "written", "restored", "write_failed"]);
const semanticStates = new Set(["building", "ready", "unavailable"]);
const contactsStates = new Set(["available", "unavailable"]);
const updateStates = new Set(["current", "available", "unknown", "disabled"]);
const problems = new Set(["DATABASE_UNAVAILABLE", "UNSUPPORTED_SCHEMA", "QUERY_BUDGET_EXCEEDED"]);
const privateErrorFields = new Set([
  "authorization", "proxyauthorization", "cookie", "setcookie", "token", "accesstoken", "apitoken", "backendtoken",
  "bearertoken", "refreshtoken", "apikey", "secret", "clientsecret", "password", "privatekey",
  "request", "requestbody", "requestheaders",
]);
const versionPattern = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-(?:alpha|beta|rc|canary)(?:[.-]?\d{1,6})?)?$/;
const MAX_INDEX_MB = 1_000_000_000;

function safeVersion(value) {
  return typeof value === "string" && value.length <= 32 && versionPattern.test(value) ? value : undefined;
}

function safeCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function boundedNumber(value, max) {
  return Number.isFinite(value) && value >= 0 && value <= max ? value : undefined;
}

function safeMegabytes(value) {
  const valid = boundedNumber(value, MAX_INDEX_MB);
  return valid === undefined ? undefined : Math.round(valid * 10) / 10;
}

export function sanitizeHostStatus(status) {
  const state = states.has(status?.state) ? status.state : "error";
  if (state !== "online") {
    const { problem, httpStatus, rpcCode } = status ?? {};
    return {
      state,
      ...((problems.has(problem) || backendDiagnostic(problem)) ? { problem } : {}),
      ...(Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 ? { httpStatus } : {}),
      ...(problem === "backend_mcp_protocol_error" && Number.isInteger(rpcCode) && rpcCode >= -32768 && rpcCode <= -32000
        ? { rpcCode } : {}),
    };
  }
  const details = {
    state,
    version: safeVersion(status.version),
    indexState: indexStates.has(status.indexState) ? status.indexState : undefined,
    indexCacheState: indexCacheStates.has(status.indexCacheState) ? status.indexCacheState : undefined,
    indexMb: safeMegabytes(status.indexMb),
    indexLimitMb: safeMegabytes(status.indexLimitMb),
    indexProgress: boundedNumber(status.indexProgress, 1),
    indexedMessages: safeCount(status.indexedMessages),
    totalMessages: safeCount(status.totalMessages),
    semanticState: semanticStates.has(status.semanticState) ? status.semanticState : undefined,
    semanticIndexMb: safeMegabytes(status.semanticIndexMb),
    semanticWindows: safeCount(status.semanticWindows),
    semanticPartial: typeof status.semanticPartial === "boolean" ? status.semanticPartial : undefined,
    contactsState: contactsStates.has(status.contactsState) ? status.contactsState : undefined,
    updateState: updateStates.has(status.updateState) ? status.updateState : undefined,
    latestVersion: safeVersion(status.latestVersion),
  };
  return Object.fromEntries(Object.entries(details).filter(([, value]) => value !== undefined));
}

export function sanitizeHostError(error, token) {
  if (error == null) return undefined;
  try {
    const json = JSON.stringify(error, (key, value) =>
      privateErrorFields.has(key.toLowerCase().replace(/[-_]/g, "")) ? "[redacted]" : value);
    if (!json || Buffer.byteLength(json) > MAX_ERROR_BYTES) return undefined;
    // The configured backend can echo its bearer token even in a message or object key.
    if (!token) return JSON.parse(json);
    return JSON.parse(json.replaceAll(JSON.stringify(token).slice(1, -1), "[redacted]"));
  } catch {
    return undefined;
  }
}

function parseJson(raw) {
  try { return JSON.parse(raw); } catch { return undefined; }
}

async function readReply(response, { jsonOnly = false } = {}) {
  const type = response.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
  const isJson = type === "application/json" || (jsonOnly && type?.endsWith("+json"));
  if (!isJson && (jsonOnly || type !== "text/event-stream")) {
    response.destroy();
    return { problem: "backend_response_content_type" };
  }
  if (Number(response.headers["content-length"]) > MAX_RESPONSE_BYTES) {
    response.destroy();
    return { problem: "backend_response_too_large" };
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > MAX_RESPONSE_BYTES) return { problem: "backend_response_too_large" };
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks, size).toString("utf8");
  if (isJson) {
    const reply = parseJson(body);
    return reply === undefined ? { problem: "backend_response_invalid_json" } : { reply };
  }

  for (const event of body.split(/\r\n\r\n|\n\n|\r\r/)) {
    const data = event.split(/\r\n|\n|\r/)
      .filter(line => line.startsWith("data:"))
      .map(line => line.slice(5).replace(/^ /, ""));
    if (!data.length) continue;
    const reply = parseJson(data.join("\n"));
    if (reply?.id === REQUEST_ID) return { reply };
  }
  return { problem: "backend_status_invalid" };
}

function megabytes(reported, bytes) {
  return safeMegabytes(reported) ?? (safeCount(bytes) === undefined ? undefined : bytes / 1_000_000);
}

function statusFromReply(reply) {
  if (reply?.jsonrpc !== "2.0" || reply.id !== REQUEST_ID) {
    return { state: "error", problem: "backend_status_invalid" };
  }
  if (reply.error) return { state: "error", problem: "backend_mcp_protocol_error", rpcCode: reply.error.code, error: reply.error };
  const result = reply.result;
  const firstText = Array.isArray(result?.content) && result.content.find(part => part?.type === "text")?.text;
  const envelope = result?.structuredContent ?? (typeof firstText === "string" ? parseJson(firstText) : undefined);
  if (result?.isError || envelope?.error) {
    const problem = envelope?.error?.reason;
    return {
      state: "error",
      problem: problems.has(problem) ? problem : backendToolProblem(problem) ?? "backend_status_rejected",
      error: envelope?.error ?? envelope ?? result?.content,
    };
  }
  const data = envelope?.data;
  const index = data?.index_state;
  const semantic = data?.semantic_index;
  const status = sanitizeHostStatus({
    state: "online",
    version: data?.package_version,
    indexState: index?.state,
    indexCacheState: index?.cache_state?.state,
    indexMb: megabytes(index?.memory_used_mb, index?.memory_used_bytes),
    indexLimitMb: megabytes(index?.memory_limit_mb, index?.memory_limit_bytes),
    indexProgress: index?.progress,
    indexedMessages: index?.indexed_messages,
    totalMessages: data?.conversation_membership?.total_messages,
    semanticState: semantic?.state,
    semanticIndexMb: megabytes(semantic?.index_mb, semantic?.index_bytes),
    semanticWindows: semantic?.windows,
    semanticPartial: semantic?.partial_coverage,
    contactsState: data?.contacts?.state,
    updateState: data?.update?.status,
    latestVersion: data?.update?.latest_version,
  });
  return status.version || status.indexState ? status : { state: "error", problem: "backend_status_invalid" };
}

function completeProbe(status, httpStatus, token) {
  const result = sanitizeHostStatus({ ...status, httpStatus });
  const error = sanitizeHostError(status.error, token);
  return error === undefined ? result : { ...result, error };
}

// The Mac's legacy HTTP endpoint is stateless and accepts one standalone tool call.
export async function probeHostStatus({ url, token }, { signal, warn } = {}) {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let httpStatus;
  try {
    const response = await requestBackend(url, {
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
      "accept-encoding": "identity",
      "content-type": "application/json",
      "content-length": String(REQUEST_BODY.length),
      "mcp-protocol-version": PROTOCOL_VERSION,
    }, REQUEST_BODY, deadline, warn);
    httpStatus = response.statusCode;
    if (httpStatus !== 200) {
      const { reply } = await readReply(response, { jsonOnly: true }).catch(() => ({}));
      const state = httpStatus === 401 || httpStatus === 403 ? "unauthorized" : "error";
      return completeProbe({ state, problem: backendHttpProblem(httpStatus), error: reply }, httpStatus, token);
    }
    const { reply, problem } = await readReply(response);
    const status = problem ? { state: "error", problem } : statusFromReply(reply);
    return completeProbe(status, httpStatus, token);
  } catch (error) {
    const problem = timeout.aborted ? "backend_response_timeout" : backendConnectionProblem(error);
    return sanitizeHostStatus({ state: "unreachable", problem, httpStatus });
  }
}
