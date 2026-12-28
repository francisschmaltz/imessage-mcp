import { request as requestHttp } from "node:http";
import { request as requestHttps } from "node:https";

const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const BODY_TIMEOUT_MS = 5_000;
const BACKEND_TIMEOUT_MS = 95_000;
const MCP_HEADERS = ["accept", "mcp-protocol-version", "mcp-method", "mcp-name"];

const REQUEST_ERRORS = {
  method_not_allowed: 405,
  unsupported_media_type: 415,
  request_too_large: 413,
  request_timeout: 408,
};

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

function readRequest(req) {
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
      if (size > MAX_REQUEST_BYTES) finish({ error: "request_too_large" });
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
      if (!receivedResponse) reject(new Error("Backend closed before sending a response."));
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

async function readResponse(response) {
  const acceptsEmpty = response.statusCode === 202 || response.statusCode === 204;
  if (Number(response.headers["content-length"]) > MAX_RESPONSE_BYTES) {
    response.destroy();
    return { error: "upstream_response_too_large" };
  }
  const json = isJson(response.headers["content-type"]);
  if (!json && !acceptsEmpty) {
    response.destroy();
    return { error: "upstream_invalid_response" };
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > MAX_RESPONSE_BYTES) return { error: "upstream_response_too_large" };
    if (size > 0 && !json) return { error: "upstream_invalid_response" };
    chunks.push(chunk);
  }
  if (acceptsEmpty && size === 0) return { body: Buffer.alloc(0) };

  const body = Buffer.concat(chunks, size);
  try {
    JSON.parse(body.toString("utf8"));
  } catch {
    return { error: "upstream_invalid_response" };
  }
  return { body };
}

/**
 * Forward one authenticated request to the selected Mac. The returned log code
 * is one of ok, client_disconnected, the REQUEST_ERRORS keys, upstream_auth_failed,
 * upstream_error, upstream_invalid_response, upstream_response_too_large,
 * upstream_unavailable, or upstream_timeout. Log codes contain no wire values.
 * warn receives only backend_http or backend_untrusted_certificate.
 */
export async function proxyMcp(req, res, backend, warn = () => {}) {
  if (req.method !== "POST") return rejectRequest(req, res, "method_not_allowed");
  const encoding = req.headers["content-encoding"]?.toLowerCase();
  if (!isJson(req.headers["content-type"]) || (encoding && encoding !== "identity")) {
    return rejectRequest(req, res, "unsupported_media_type");
  }
  if (Number(req.headers["content-length"] ?? 0) > MAX_REQUEST_BYTES) {
    return rejectRequest(req, res, "request_too_large");
  }
  const request = await readRequest(req);
  if (request.error === "client_disconnected" || res.destroyed) return "client_disconnected";
  if (request.error) return rejectRequest(req, res, request.error);

  const disconnected = new AbortController();
  const onClose = () => disconnected.abort();
  res.once("close", onClose);
  const deadline = AbortSignal.timeout(BACKEND_TIMEOUT_MS);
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
    const status = upstream.statusCode;
    if (status === 401 || status === 403) {
      upstream.destroy();
      return errorResponse(res, 502, "upstream_auth_failed");
    }
    if ((status >= 300 && status < 400) || status >= 500) {
      upstream.destroy();
      return errorResponse(res, 502, "upstream_error");
    }

    const response = await readResponse(upstream);
    if (response.error) return errorResponse(res, 502, response.error);
    if (res.destroyed) return "client_disconnected";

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
    return status >= 200 && status < 300 ? "ok" : "upstream_error";
  } catch {
    if (disconnected.signal.aborted || res.destroyed) return "client_disconnected";
    if (deadline.aborted) return errorResponse(res, 504, "upstream_timeout");
    return errorResponse(res, 502, "upstream_unavailable");
  } finally {
    res.off("close", onClose);
  }
}
