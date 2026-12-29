import { request as requestHttp } from "node:http";
import { request as requestHttps } from "node:https";
import { pipeline } from "node:stream/promises";
import { audioExtensions, audioRequiringPreview, MAX_TRANSCRIPTION_AUDIO_BYTES, requestTranscription } from "./transcription.js";

export const ATTACHMENT_PATH = "/mcp/attachment";
export const ATTACHMENT_LINK_PATH = "/mcp/attachment-link";
const ATTACHMENT_STREAM_PATH = "/mcp/attachment/stream";
const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ATTACHMENT_REQUEST_BYTES = 1_024;
const ATTACHMENT_LIMIT_BYTES = 150_000_000;
const AUDIO_PREVIEW_LIMIT_BYTES = 32 * 1024 * 1024;
const DOWNLOAD_LIMIT_BYTES = 5_000_000_000;
const BODY_TIMEOUT_MS = 5_000;
const BACKEND_TIMEOUT_MS = 95_000;
const TRANSCRIPT_TIMEOUT_MS = 60_000;
const MCP_HEADERS = ["accept", "mcp-protocol-version", "mcp-method", "mcp-name"];
const attachmentErrors = new Map([
  ["invalid_attachment_request", [400, "The attachment request must identify one attachment and select original, preview, audio-preview, or transcript."]],
  ["full_privacy_required", [403, "The assigned Mac requires full privacy mode to return attachment files."]],
  ["attachment_source_not_live", [403, "The assigned Mac is serving a database copy. Attachment files require the live Messages archive."]],
  ["attachment_not_found", [404, "The Mac has no matching attachment in its Messages archive."]],
  ["attachment_not_downloaded", [404, "The Mac does not have the attachment file locally. Download it in Messages and retry."]],
  ["attachment_preview_unavailable", [415, "The Mac could not create a preview of this attachment."]],
]);
const transcriptionErrors = new Map([
  ["transcription_too_large", [413, "The audio exceeds the transcription size limit."]],
  ["transcription_unsupported", [415, "The attachment is not supported for audio transcription."]],
  ["transcription_failed", [502, "The transcription provider did not return a usable transcript."]],
  ["transcription_disabled", [503, "Audio transcription is disabled on the relay."]],
]);

const REQUEST_ERRORS = {
  method_not_allowed: 405,
  unsupported_media_type: 415,
  request_too_large: 413,
  request_timeout: 408,
};

const socketProblems = new Map([
  ["ENOTFOUND", "backend_dns_not_found"],
  ["ENODATA", "backend_dns_not_found"],
  ["EAI_AGAIN", "backend_dns_unavailable"],
  ["EAI_FAIL", "backend_dns_unavailable"],
  ["ECONNREFUSED", "backend_connection_refused"],
  ["ECONNRESET", "backend_connection_reset"],
  ["EPIPE", "backend_connection_reset"],
  ["ENETDOWN", "backend_network_unreachable"],
  ["ENETUNREACH", "backend_network_unreachable"],
  ["EHOSTDOWN", "backend_network_unreachable"],
  ["EHOSTUNREACH", "backend_network_unreachable"],
  ["EPROTO", "backend_tls_failed"],
  ["ETIMEDOUT", "backend_connection_timeout"],
]);

const macToolReasons = {
  backend_mcp_invalid_input: "The Mac MCP tool rejected the request arguments.",
  backend_mcp_ambiguous_contact: "The Mac MCP tool could not match the contact to a single person.",
  backend_mcp_privacy_restricted: "The requested operation exceeds the Mac MCP server’s configured privacy setting.",
  backend_mcp_database_unavailable: "The Mac MCP tool could not access its Messages database.",
  backend_mcp_database_changed: "The Mac Messages database changed during the check. If this repeats after Messages finishes syncing, restart the MCP service on the Mac.",
  backend_mcp_unsupported_schema: "The Mac MCP tool encountered an unsupported Messages database schema.",
  backend_mcp_decode_failed: "The Mac MCP tool could not decode the requested archive data.",
  backend_mcp_index_too_large: "The Mac MCP tool could not build its search index within the configured memory limit.",
  backend_mcp_index_building: "The Mac MCP search index is still building.",
  backend_mcp_query_budget_exceeded: "The Mac MCP tool exceeded its query or response limit.",
};

const problemReasons = new Map(Object.entries({
  method_not_allowed: "The MCP endpoint accepts POST requests only.",
  request_too_large: "The MCP request body exceeded the relay’s 256 KiB limit.",
  request_timeout: "The client did not finish sending the MCP request before the relay’s body deadline.",
  client_disconnected: "The client disconnected before the relay could finish the MCP response.",
  request_content_encoding_unsupported: "The relay only accepts uncompressed MCP request bodies.",
  request_content_type_unsupported: "The MCP request must use application/json.",
  backend_dns_not_found: "DNS did not resolve the Mac backend hostname.",
  backend_dns_unavailable: "DNS temporarily failed to resolve the Mac backend hostname.",
  backend_connection_refused: "The Mac backend refused the connection. Check that MCP is running and listening on the configured port.",
  backend_connection_reset: "The connection to the Mac backend closed before the response finished.",
  backend_network_unreachable: "The relay could not reach the Mac backend network.",
  backend_tls_failed: "The relay could not complete the TLS handshake with the Mac backend.",
  backend_connection_timeout: "The network connection to the Mac backend timed out.",
  backend_connection_failed: "The relay could not connect to the Mac backend.",
  backend_response_timeout: "The Mac backend did not answer before the relay timeout.",
  backend_auth_rejected: "The Mac backend denied access. Check its saved bearer token and access settings.",
  backend_redirected: "The Mac backend redirected the request. Check that the saved URL points directly to MCP.",
  backend_endpoint_missing: "The Mac backend did not find the requested MCP endpoint. Check the saved backend URL.",
  backend_rate_limited: "The Mac backend is limiting requests. Retry after it is ready.",
  backend_http_error: "The Mac backend returned an HTTP error.",
  backend_invalid_http: "The Mac backend sent an invalid HTTP response.",
  backend_response_content_type: "The Mac backend returned an unsupported response content type.",
  backend_response_invalid_json: "The Mac backend returned invalid JSON.",
  backend_response_too_large: "The Mac backend response exceeded the relay size limit.",
  backend_mcp_protocol_error: "The Mac MCP backend returned a JSON-RPC error.",
  backend_mcp_tool_error: "The Mac MCP tool reported an error.",
  backend_status_invalid: "The Mac backend response did not contain usable server status.",
  backend_status_rejected: "The Mac backend returned an error for the server status check.",
  backend_url_denied: "The saved backend URL is invalid for the relay.",
  host_status_probe_failed: "The relay could not complete the Mac status check.",
  ...macToolReasons,
}));

export function backendDiagnostic(code, upstreamStatus) {
  const reason = problemReasons.get(code);
  if (!reason) return undefined;
  const validStatus = Number.isInteger(upstreamStatus) && upstreamStatus >= 100 && upstreamStatus <= 599;
  return { code, reason, ...(validStatus ? { upstreamStatus } : {}) };
}

export function isBackendErrorCode(code) {
  return (typeof code === "string" && code.startsWith("backend_") && problemReasons.has(code)) ||
    attachmentErrors.has(code) || code === "transcription_failed" ||
    ["attachment_too_large", "attachment_range_unsatisfiable", "attachment_response_invalid"].includes(code);
}

export function backendToolProblem(reason) {
  const code = typeof reason === "string" && reason.length <= 32 ? `backend_mcp_${reason.toLowerCase()}` : undefined;
  return Object.hasOwn(macToolReasons, code) ? code : undefined;
}

export function backendConnectionProblem(error) {
  const code = error?.code;
  if (typeof code === "string") {
    if (code.startsWith("ERR_SSL_") || code.startsWith("ERR_TLS_")) return "backend_tls_failed";
    if (code.startsWith("HPE_")) return "backend_invalid_http";
  }
  return socketProblems.get(code) ?? "backend_connection_failed";
}

export function backendHttpProblem(status) {
  if (status === 401 || status === 403) return "backend_auth_rejected";
  if (status >= 300 && status < 400) return "backend_redirected";
  if (status === 404) return "backend_endpoint_missing";
  if (status === 429) return "backend_rate_limited";
  return "backend_http_error";
}

function isJson(contentType) {
  return typeof contentType === "string" && contentType.split(";", 1)[0].trim().toLowerCase() === "application/json";
}

function errorResponse(res, status, code, extraHeaders = {}) {
  if (!res.destroyed) {
    res.writeHead(status, {
      "content-type": "application/json",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    });
    res.end(JSON.stringify({ error: code }));
  }
  return code;
}

function rejectRequest(req, res, code) {
  req.pause();
  const headers = { connection: "close" };
  if (code === "method_not_allowed") headers.allow = "POST";
  return errorResponse(res, REQUEST_ERRORS[code], code, headers);
}

function mcpProblem(body) {
  for (const reply of Array.isArray(body) ? body : [body]) {
    if (reply?.jsonrpc !== "2.0") continue;
    if (reply.error) return "backend_mcp_protocol_error";
    if (reply.result?.isError !== true) continue;
    const reason = reply.result.structuredContent?.error?.reason;
    return backendToolProblem(reason) ?? "backend_mcp_tool_error";
  }
  return undefined;
}

function isMessage(row) {
  return Number.isSafeInteger(row?.message_id) && row.message_id > 0;
}

function countMessages(rows, isReturnedMessage = isMessage) {
  if (!Array.isArray(rows)) return 0;
  return rows.reduce((count, row) => count + Number(isReturnedMessage(row)), 0);
}

function returnedToolMessages(tool, data) {
  switch (tool) {
    case "list_conversations":
      return countMessages(data.conversations, row => isMessage(row?.latest_message));
    case "get_conversation":
      return countMessages(data.events, row => isMessage(row) && row.event_type === "message");
    case "list_unread_messages":
      return countMessages(data.messages);
    case "search_messages":
      return countMessages(data.results);
    case "search_messages_semantic":
      if (!Array.isArray(data.results)) return 0;
      return data.results.reduce((count, row) =>
        count + countMessages(row?.matched_messages) + countMessages(row?.context), 0);
    case "sync_messages":
      return countMessages(data.changes, row => isMessage(row) && (
        row.change_type === "message_created" || row.change_type === "message_edited"
      ));
    default:
      return 0;
  }
}

function messagesReturned(requestBody, decodedReply) {
  if (!decodedReply) return 0;
  let request;
  try {
    request = JSON.parse(requestBody.toString("utf8"));
  } catch {
    return 0;
  }
  const tools = new Map();
  for (const call of Array.isArray(request) ? request : [request]) {
    if (call?.jsonrpc === "2.0" && call.method === "tools/call" &&
        (typeof call.id === "number" || typeof call.id === "string")) {
      tools.set(call.id, call.params?.name);
    }
  }
  let count = 0;
  for (const reply of Array.isArray(decodedReply) ? decodedReply : [decodedReply]) {
    const tool = tools.get(reply?.id);
    if (!tool || reply.jsonrpc !== "2.0" || reply.error || reply.result?.isError === true) continue;
    const data = reply.result?.structuredContent?.data;
    if (!data) continue;
    // The aggregate projection has summary counts, which are not returned message rows.
    count += returnedToolMessages(tool, data);
    tools.delete(reply.id);
  }
  return count;
}

function readRequest(req, maxBytes = MAX_REQUEST_BYTES) {
  return new Promise((resolve) => {
    if (req.destroyed) {
      resolve({ error: "client_disconnected" });
      return;
    }

    const chunks = [];
    let size = 0;
    const deadline = setTimeout(() => finish({ error: "request_timeout" }), BODY_TIMEOUT_MS);
    deadline.unref();

    function finish(result) {
      clearTimeout(deadline);
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onClose);
      req.off("close", onClose);
      if (result.error) req.pause();
      resolve(result);
    }

    function onData(chunk) {
      size += chunk.length;
      if (size > maxBytes) finish({ error: "request_too_large" });
      else chunks.push(chunk);
    }

    function onEnd() {
      finish({ body: Buffer.concat(chunks, size) });
    }

    function onClose() {
      finish({ error: "client_disconnected" });
    }

    req.once("end", onEnd);
    req.once("error", onClose);
    req.once("close", onClose);
    req.on("data", onData);
  });
}

export function requestBackend(url, headers, body, signal, warn = () => {}) {
  const target = new URL(url);
  const secure = target.protocol === "https:";
  const send = secure ? requestHttps : requestHttp;
  const options = { method: "POST", headers, signal, agent: false };

  // Each HTTPS call gets its own TLS socket and certificate status.
  if (secure) options.rejectUnauthorized = false;

  return new Promise((resolve, reject) => {
    let receivedResponse = false;
    const upstream = send(target, options, (response) => {
      receivedResponse = true;
      resolve(response);
    });
    upstream.once("error", reject);
    upstream.once("close", () => {
      if (!receivedResponse) reject(Object.assign(new Error("Backend closed before sending a response."), { code: "ECONNRESET" }));
    });
    if (secure) {
      upstream.once("socket", (socket) => {
        socket.once("secureConnect", () => {
          if (!socket.authorized) warn("backend_untrusted_certificate");
        });
      });
    } else {
      warn("backend_http");
    }
    upstream.end(body);
  });
}

async function readResponse(response, maxBytes = MAX_RESPONSE_BYTES) {
  const acceptsEmpty = response.statusCode === 202 || response.statusCode === 204;
  if (Number(response.headers["content-length"]) > maxBytes) {
    response.destroy();
    return { error: "upstream_response_too_large", problem: "backend_response_too_large" };
  }
  const json = isJson(response.headers["content-type"]);
  if (!json && !acceptsEmpty) {
    response.destroy();
    return { error: "upstream_invalid_response", problem: "backend_response_content_type" };
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > maxBytes) return { error: "upstream_response_too_large", problem: "backend_response_too_large" };
    if (size > 0 && !json) return { error: "upstream_invalid_response", problem: "backend_response_content_type" };
    chunks.push(chunk);
  }
  if (acceptsEmpty && size === 0) return { body: Buffer.alloc(0) };

  const body = Buffer.concat(chunks, size);
  let decoded;
  try {
    decoded = JSON.parse(body.toString("utf8"));
  } catch {
    return { error: "upstream_invalid_response", problem: "backend_response_invalid_json" };
  }
  return { body, decoded, problem: mcpProblem(decoded) };
}

function attachmentSelection(body, link) {
  try {
    const { attachment_id, variant } = JSON.parse(body.toString("utf8"));
    if (!Number.isSafeInteger(attachment_id) || attachment_id <= 0) return;
    if (link) return { attachment_id, variant: "inspect" };
    if (["original", "preview", "audio-preview", "transcript"].includes(variant)) return { attachment_id, variant };
  } catch {
    return undefined;
  }
}

function attachmentTooLarge(res, diagnose, direct, upstreamStatus) {
  const reason = direct
    ? "The original attachment exceeds the 5 GB download limit."
    : "The attachment must be smaller than 150 MB for this endpoint.";
  const code = "attachment_too_large";
  diagnose({ code, reason, upstreamStatus });
  return errorResponse(res, 413, code);
}

async function attachmentBackendError(upstream, res, diagnose, direct) {
  const status = upstream.statusCode;
  if ([400, 403, 404, 413, 415].includes(status) && isJson(upstream.headers["content-type"])) {
    const reply = await readResponse(upstream, MAX_ATTACHMENT_REQUEST_BYTES);
    const code = reply.decoded?.error;
    if (status === 413 && code === "attachment_too_large") {
      return attachmentTooLarge(res, diagnose, direct, status);
    }
    const failure = attachmentErrors.get(code);
    if (failure?.[0] === status) {
      diagnose({ code, reason: failure[1], upstreamStatus: status });
      errorResponse(res, status, code);
      return "upstream_error";
    }
  }
  upstream.destroy();
  const problem = backendHttpProblem(status);
  diagnose(backendDiagnostic(problem, status));
  return errorResponse(res, 502, problem === "backend_auth_rejected" ? "upstream_auth_failed" : "upstream_error");
}

function fetchAttachment(backend, path, selection, signal, warn, range) {
  const body = Buffer.from(JSON.stringify(selection));
  return requestBackend(new URL(path, backend.url), {
    authorization: `Bearer ${backend.token}`,
    "content-type": "application/json",
    "accept-encoding": "identity",
    "content-length": String(body.length),
    ...(range ? { range } : {}),
  }, body, signal, warn);
}

async function sendTranscript(res, backend, attachmentId, config, signal, warn, diagnose) {
  const fail = (code, upstreamStatus) => {
    const [status, reason] = transcriptionErrors.get(code);
    diagnose({ code, reason, ...(upstreamStatus !== undefined ? { upstreamStatus } : {}) });
    return errorResponse(res, status, code);
  };
  if (!config) return fail("transcription_disabled");
  let audio;
  try {
    audio = await fetchAttachment(backend, ATTACHMENT_PATH, { attachment_id: attachmentId, variant: "original" }, signal, warn);
    if (audio.statusCode === 413) return fail("transcription_too_large");
    if (audio.statusCode !== 200) return await attachmentBackendError(audio, res, diagnose, false);
    if (Number(audio.headers["content-length"]) > MAX_TRANSCRIPTION_AUDIO_BYTES) return fail("transcription_too_large");
    let mime = audio.headers["content-type"];
    if (audioRequiringPreview.has(mime)) {
      audio.destroy();
      audio = await fetchAttachment(backend, ATTACHMENT_PATH, { attachment_id: attachmentId, variant: "audio-preview" }, signal, warn);
      if (audio.statusCode === 415) return fail("transcription_unsupported");
      if (audio.statusCode === 413) return fail("transcription_too_large");
      if (audio.statusCode !== 200) return await attachmentBackendError(audio, res, diagnose, false);
      mime = audio.headers["content-type"];
      if (mime !== "audio/wav") return fail("transcription_unsupported");
    }
    if (!audioExtensions.has(mime)) return fail("transcription_unsupported");
    const declared = audio.headers["content-length"];
    const length = Number(declared);
    if (length > MAX_TRANSCRIPTION_AUDIO_BYTES) return fail("transcription_too_large");
    if (!/^\d{1,10}$/.test(declared ?? "") || !length ||
        (audio.headers["content-encoding"] ?? "identity").toLowerCase() !== "identity") {
      return fail("transcription_unsupported");
    }
    const { text, upstreamStatus } = await requestTranscription(config, audio, mime, length, signal);
    if (!text) return fail("transcription_failed", upstreamStatus);
    const body = JSON.stringify({ text });
    res.writeHead(200, {
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(body)),
    });
    res.end(body);
    return "ok";
  } finally {
    audio?.destroy();
  }
}

async function readAttachmentSelection(req, res, diagnose, link) {
  const reject = (code, diagnostic = backendDiagnostic(code)) => {
    diagnose(diagnostic);
    return { result: rejectRequest(req, res, code) };
  };
  const oversizedRequest = { code: "request_too_large", reason: "The attachment request exceeded 1 KiB." };
  if (req.method !== "POST") return reject("method_not_allowed");
  const encoding = req.headers["content-encoding"]?.toLowerCase();
  if (encoding && encoding !== "identity") {
    return reject("unsupported_media_type", backendDiagnostic("request_content_encoding_unsupported"));
  }
  if (!isJson(req.headers["content-type"])) {
    return reject("unsupported_media_type", backendDiagnostic("request_content_type_unsupported"));
  }
  if (Number(req.headers["content-length"] ?? 0) > MAX_ATTACHMENT_REQUEST_BYTES) {
    return reject("request_too_large", oversizedRequest);
  }
  const request = await readRequest(req, MAX_ATTACHMENT_REQUEST_BYTES);
  if (request.error === "client_disconnected" || res.destroyed) {
    diagnose(backendDiagnostic("client_disconnected"));
    return { result: "client_disconnected" };
  }
  if (request.error) return reject(request.error, request.error === "request_too_large" ? oversizedRequest : undefined);
  const selection = attachmentSelection(request.body, link);
  if (!selection) {
    const reason = link ? "The attachment link request must contain one positive integer attachment_id."
      : attachmentErrors.get("invalid_attachment_request")[1];
    diagnose({ code: "invalid_attachment_request", reason });
    return { result: errorResponse(res, 400, "invalid_attachment_request") };
  }
  return { selection };
}

async function requestAttachment(req, res, backend, selection, warn, diagnose, { direct = false, issueLink, reportUsage, transcription } = {}) {
  if (res.destroyed) {
    diagnose(backendDiagnostic("client_disconnected"));
    return "client_disconnected";
  }
  const disconnected = new AbortController();
  const onClose = () => {
    if (!res.writableFinished && !res.headersSent) disconnected.abort();
  };
  res.once("close", onClose);
  const deadline = new AbortController();
  const onTimeout = () => deadline.abort();
  const transcript = selection.variant === "transcript";
  const timer = setTimeout(onTimeout, transcript ? TRANSCRIPT_TIMEOUT_MS : BACKEND_TIMEOUT_MS);
  timer.unref();
  const signal = AbortSignal.any([deadline.signal, disconnected.signal]);
  const range = direct ? req.headers.range : undefined;
  let status;
  try {
    if (transcript) return await sendTranscript(res, backend, selection.attachment_id, transcription, signal, warn, diagnose);
    const path = direct || issueLink ? ATTACHMENT_STREAM_PATH : ATTACHMENT_PATH;
    const upstream = await fetchAttachment(backend, path, selection, signal, warn, range);
    status = upstream.statusCode;
    if (direct && status === 416) {
      const unsatisfiedRange = /^bytes \*\/(\d{1,10})$/.exec(upstream.headers["content-range"] ?? "");
      if (unsatisfiedRange && Number(unsatisfiedRange[1]) <= DOWNLOAD_LIMIT_BYTES) {
        upstream.destroy();
        diagnose({ code: "attachment_range_unsatisfiable", upstreamStatus: status,
          reason: "The requested byte range does not select part of the original attachment." });
        return errorResponse(res, 416, "attachment_range_unsatisfiable", {
          "accept-ranges": "bytes", "content-range": unsatisfiedRange[0],
        });
      }
    }
    if (status !== 200 && !(direct && range && status === 206)) {
      return await attachmentBackendError(upstream, res, diagnose, direct || Boolean(issueLink));
    }
    if (issueLink) {
      const reply = await readResponse(upstream, MAX_ATTACHMENT_REQUEST_BYTES);
      const { size, reference } = reply.decoded ?? {};
      if (!Number.isSafeInteger(size) || size < 0) {
        diagnose({ code: "attachment_response_invalid", upstreamStatus: status,
          reason: "The Mac did not provide the size of the original attachment." });
        return errorResponse(res, 502, "upstream_invalid_response");
      }
      if (size > DOWNLOAD_LIMIT_BYTES) return attachmentTooLarge(res, diagnose, true, status);
      if (typeof reference !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(reference)) {
        diagnose({ code: "attachment_response_invalid", upstreamStatus: status,
          reason: "The Mac did not provide a valid reference for the original attachment." });
        return errorResponse(res, 502, "upstream_invalid_response");
      }
      clearTimeout(timer);
      return issueLink(selection.attachment_id, reference, size);
    }

    const declaredLength = upstream.headers["content-length"];
    const length = Number(declaredLength);
    const contentRange = status === 206
      ? /^bytes (\d{1,10})-(\d{1,10})\/(\d{1,10})$/.exec(upstream.headers["content-range"] ?? "")
      : undefined;
    const [first, last, total] = contentRange ? contentRange.slice(1).map(Number) : [];
    const rangeInvalid = status === 206 && (!contentRange || first > last || last >= total || last - first + 1 !== length);
    if (direct ? length > DOWNLOAD_LIMIT_BYTES || total > DOWNLOAD_LIMIT_BYTES : length >= ATTACHMENT_LIMIT_BYTES) {
      upstream.destroy();
      return attachmentTooLarge(res, diagnose, direct, status);
    }
    const audioPreview = selection.variant === "audio-preview";
    if (audioPreview && length > AUDIO_PREVIEW_LIMIT_BYTES) {
      upstream.destroy();
      const code = "attachment_too_large";
      diagnose({ code, upstreamStatus: status, reason: "The WAV preview exceeds the 32 MiB limit." });
      return errorResponse(res, 413, code);
    }
    const contentType = upstream.headers["content-type"];
    const disposition = upstream.headers["content-disposition"];
    if (!/^\d{1,10}$/.test(declaredLength ?? "") || rangeInvalid || !/^[\w.+-]+\/[\w.+-]+$/.test(contentType ?? "") ||
        (upstream.headers["content-encoding"] ?? "identity").toLowerCase() !== "identity" ||
        (selection.variant === "preview" && contentType !== "image/jpeg") ||
        (audioPreview && contentType !== "audio/wav") ||
        !/^attachment(?:;|$)/i.test(disposition ?? "") || disposition.length > 1_024) {
      upstream.destroy();
      diagnose({ code: "attachment_response_invalid", upstreamStatus: status,
        reason: "The Mac attachment response did not provide a safe content type, length and download filename." });
      return errorResponse(res, 502, "upstream_invalid_response");
    }

    if (direct) {
      clearTimeout(timer);
      upstream.setTimeout(BACKEND_TIMEOUT_MS, onTimeout);
    }
    res.writeHead(status, {
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "content-type": contentType,
      "content-disposition": disposition,
      "content-length": declaredLength,
      ...(direct ? { "accept-ranges": "bytes" } : {}),
      ...(contentRange ? { "content-range": contentRange[0] } : {}),
    });
    await pipeline(upstream, async function* (source) {
      let received = 0;
      for await (const chunk of source) {
        received += chunk.length;
        if (received > length) throw new Error("Unexpected attachment size");
        yield chunk;
      }
      if (received !== length) throw new Error("Incomplete attachment");
    }, res, { signal });
    if (status === 200 && length > 0 && /^image\//i.test(contentType)) reportUsage?.({ imagesReturned: 1 });
    return "ok";
  } catch (error) {
    if (deadline.signal.aborted) {
      diagnose(backendDiagnostic("backend_response_timeout", status));
      if (res.headersSent) res.destroy();
      else errorResponse(res, 504, "upstream_timeout");
      return "upstream_timeout";
    }
    if (disconnected.signal.aborted || error?.code === "ERR_STREAM_PREMATURE_CLOSE" && res.destroyed && !res.writableFinished) {
      diagnose(backendDiagnostic("client_disconnected", status));
      return "client_disconnected";
    }
    diagnose(backendDiagnostic(backendConnectionProblem(error), status));
    if (res.headersSent) res.destroy();
    else errorResponse(res, 502, "upstream_unavailable");
    return "upstream_unavailable";
  } finally {
    clearTimeout(timer);
    res.off("close", onClose);
  }
}

export async function proxyAttachment(req, res, backend, warn = () => {}, diagnose = () => {}, reportUsage, transcription) {
  const { selection, result } = await readAttachmentSelection(req, res, diagnose, false);
  return result ?? requestAttachment(req, res, backend, selection, warn, diagnose, { reportUsage, transcription });
}

export async function proxyAttachmentLink(req, res, backend, warn, diagnose, issueLink) {
  const { selection, result } = await readAttachmentSelection(req, res, diagnose, true);
  return result ?? requestAttachment(req, res, backend, selection, warn, diagnose, { issueLink });
}

export function proxyAttachmentDownload(req, res, backend, attachmentId, reference, warn, diagnose, reportUsage) {
  const selection = { attachment_id: attachmentId, variant: "original", reference };
  return requestAttachment(req, res, backend, selection, warn, diagnose, { direct: true, reportUsage });
}

/**
 * Forward one authenticated request to the selected Mac. The returned log code
 * is one of ok, client_disconnected, the REQUEST_ERRORS keys, upstream_auth_failed,
 * upstream_error, upstream_invalid_response, upstream_response_too_large,
 * upstream_unavailable, or upstream_timeout. Log codes contain no wire values.
 * warn receives only backend_http or backend_untrusted_certificate.
 * diagnose receives a fixed explanation and, when known, the upstream HTTP status.
 * reportUsage emits a count of returned message records without recording their data.
 */
export async function proxyMcp(req, res, backend, warn = () => {}, diagnose = () => {}, reportUsage) {
  if (req.method !== "POST") {
    diagnose(backendDiagnostic("method_not_allowed"));
    return rejectRequest(req, res, "method_not_allowed");
  }
  const encoding = req.headers["content-encoding"]?.toLowerCase();
  if (encoding && encoding !== "identity") {
    diagnose(backendDiagnostic("request_content_encoding_unsupported"));
    return rejectRequest(req, res, "unsupported_media_type");
  }
  if (!isJson(req.headers["content-type"])) {
    diagnose(backendDiagnostic("request_content_type_unsupported"));
    return rejectRequest(req, res, "unsupported_media_type");
  }
  if (Number(req.headers["content-length"] ?? 0) > MAX_REQUEST_BYTES) {
    diagnose(backendDiagnostic("request_too_large"));
    return rejectRequest(req, res, "request_too_large");
  }
  const request = await readRequest(req);
  if (request.error === "client_disconnected" || res.destroyed) {
    diagnose(backendDiagnostic("client_disconnected"));
    return "client_disconnected";
  }
  if (request.error) {
    diagnose(backendDiagnostic(request.error));
    return rejectRequest(req, res, request.error);
  }

  const disconnected = new AbortController();
  const onClose = () => disconnected.abort();
  res.once("close", onClose);
  const deadline = AbortSignal.timeout(BACKEND_TIMEOUT_MS);
  let status;
  try {
    const headers = {
      authorization: `Bearer ${backend.token}`,
      "content-type": req.headers["content-type"],
      "accept-encoding": "identity",
      "content-length": String(request.body.length),
    };
    for (const key of MCP_HEADERS) {
      const value = req.headers[key];
      if (typeof value === "string") headers[key] = value;
    }

    const signal = AbortSignal.any([deadline, disconnected.signal]);
    const upstream = await requestBackend(backend.url, headers, request.body, signal, warn);
    status = upstream.statusCode;
    if (status === 401 || status === 403) {
      upstream.destroy();
      diagnose(backendDiagnostic(backendHttpProblem(status), status));
      return errorResponse(res, 502, "upstream_auth_failed");
    }
    if ((status >= 300 && status < 400) || status >= 500) {
      upstream.destroy();
      diagnose(backendDiagnostic(backendHttpProblem(status), status));
      return errorResponse(res, 502, "upstream_error");
    }

    const response = await readResponse(upstream);
    if (response.error) {
      diagnose(backendDiagnostic(response.problem, status));
      return errorResponse(res, 502, response.error);
    }
    if (res.destroyed) {
      diagnose(backendDiagnostic("client_disconnected", status));
      return "client_disconnected";
    }

    const responseHeaders = {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    };
    if (status !== 204) responseHeaders["content-length"] = String(response.body.length);
    if (response.body.length > 0) responseHeaders["content-type"] = "application/json";
    const retryAfter = upstream.headers["retry-after"];
    if (status === 429 && /^[0-9]{1,8}$/.test(retryAfter ?? "")) {
      responseHeaders["retry-after"] = retryAfter;
    }
    res.writeHead(status, responseHeaders);
    res.end(response.body);
    if (status >= 200 && status < 300 && reportUsage) {
      const count = messagesReturned(request.body, response.decoded);
      if (count > 0) reportUsage({ messagesReturned: count });
    }
    if (status >= 200 && status < 300 && !response.problem) return "ok";
    diagnose(backendDiagnostic(response.problem ?? backendHttpProblem(status), status));
    return "upstream_error";
  } catch (error) {
    if (disconnected.signal.aborted || res.destroyed) {
      diagnose(backendDiagnostic("client_disconnected", status));
      return "client_disconnected";
    }
    if (deadline.aborted) {
      diagnose(backendDiagnostic("backend_response_timeout", status));
      return errorResponse(res, 504, "upstream_timeout");
    }
    diagnose(backendDiagnostic(backendConnectionProblem(error), status));
    return errorResponse(res, 502, "upstream_unavailable");
  } finally {
    res.off("close", onClose);
  }
}
