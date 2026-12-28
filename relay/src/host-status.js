import { requestBackend } from "./proxy.js";

const TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const PROTOCOL_VERSION = "2025-06-18";
const REQUEST_ID = 1;
const REQUEST_BODY = Buffer.from(JSON.stringify({
  jsonrpc: "2.0",
  id: REQUEST_ID,
  method: "tools/call",
  params: { name: "server_status", arguments: { privacy_mode: "aggregate" } },
}));
const states = new Set(["online", "unreachable", "unauthorized", "error"]);
const indexStates = new Set(["cold", "ready", "partial", "building", "failed"]);
const versionPattern = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-(?:alpha|beta|rc|canary)(?:[.-]?\d{1,6})?)?$/;
const MAX_INDEX_MB = 1_000_000_000;

export function sanitizeHostStatus(status) {
  const { state, version, indexState, indexMb } = status ?? {};
  if (state !== "online") return { state: states.has(state) ? state : "error" };
  return {
    state,
    ...(typeof version === "string" && version.length <= 32 && versionPattern.test(version) ? { version } : {}),
    ...(indexStates.has(indexState) ? { indexState } : {}),
    ...(Number.isFinite(indexMb) && indexMb >= 0 && indexMb <= MAX_INDEX_MB ? { indexMb } : {}),
  };
}

function parseJson(raw) {
  try { return JSON.parse(raw); } catch { return undefined; }
}

async function readReply(response) {
  const type = response.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
  if ((type !== "application/json" && type !== "text/event-stream") ||
      Number(response.headers["content-length"]) > MAX_RESPONSE_BYTES) {
    response.destroy();
    return undefined;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > MAX_RESPONSE_BYTES) return undefined;
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks, size).toString("utf8");
  if (type === "application/json") return parseJson(body);

  for (const event of body.split(/\r\n\r\n|\n\n|\r\r/)) {
    const data = event.split(/\r\n|\n|\r/)
      .filter(line => line.startsWith("data:"))
      .map(line => line.slice(5).replace(/^ /, ""));
    if (!data.length) continue;
    const reply = parseJson(data.join("\n"));
    if (reply?.id === REQUEST_ID) return reply;
  }
  return undefined;
}

function statusFromReply(reply) {
  if (reply?.jsonrpc !== "2.0" || reply.id !== REQUEST_ID || reply.error || reply.result?.isError) {
    return { state: "error" };
  }
  const result = reply.result;
  const firstText = Array.isArray(result?.content) && result.content.find(part => part?.type === "text")?.text;
  const data = (result?.structuredContent ?? (typeof firstText === "string" ? parseJson(firstText) : undefined))?.data;
  const index = data?.index_state;
  const bytes = index?.memory_used_bytes;
  const indexMb = index?.memory_used_mb ?? (Number.isSafeInteger(bytes) ? Math.round(bytes / 100_000) / 10 : undefined);
  const status = sanitizeHostStatus({
    state: "online", version: data?.package_version, indexState: index?.state, indexMb,
  });
  return status.version || status.indexState ? status : { state: "error" };
}

// The Mac's legacy HTTP endpoint is stateless and accepts one standalone tool call.
export async function probeHostStatus({ url, token }, { signal, warn } = {}) {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const response = await requestBackend(url, {
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
      "accept-encoding": "identity",
      "content-type": "application/json",
      "content-length": String(REQUEST_BODY.length),
      "mcp-protocol-version": PROTOCOL_VERSION,
    }, REQUEST_BODY, deadline, warn);
    if (response.statusCode !== 200) {
      response.destroy();
      return { state: response.statusCode === 401 || response.statusCode === 403 ? "unauthorized" : "error" };
    }
    return statusFromReply(await readReply(response));
  } catch {
    return { state: "unreachable" };
  }
}
