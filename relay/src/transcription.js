import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";

export const MAX_TRANSCRIPTION_AUDIO_BYTES = 25_000_000;
const PROVIDER_TIMEOUT_MS = 45_000;
const MAX_PROVIDER_RESPONSE_BYTES = 64 * 1024;
const MAX_TRANSCRIPT_RESPONSE_BYTES = 16 * 1024;

export const audioExtensions = new Map([
  ["audio/flac", "flac"], ["audio/mp4", "m4a"], ["audio/mpeg", "mp3"],
  ["audio/ogg", "ogg"], ["audio/wav", "wav"], ["audio/webm", "webm"],
]);
export const audioRequiringPreview = new Set(["audio/x-caf", "audio/aiff", "audio/amr"]);

function readTokenFile(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || (info.mode & 0o777) !== 0o600 || (process.getuid && info.uid !== process.getuid()) || info.size > 4096) {
      throw new Error();
    }
    return readFileSync(fd, "utf8").replace(/\r?\n$/, "");
  } catch {
    throw new Error("TRANSCRIPTION_TOKEN_FILE must point to a relay-owned 0600 regular file.");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function loadTranscriptionConfig(env) {
  const {
    TRANSCRIPTION_URL: endpoint,
    TRANSCRIPTION_TOKEN: tokenValue,
    TRANSCRIPTION_TOKEN_FILE: tokenFile,
    TRANSCRIPTION_MODEL: modelName,
  } = env;
  if (endpoint === undefined && tokenValue === undefined && tokenFile === undefined && modelName === undefined) return null;
  if (tokenValue !== undefined && tokenFile !== undefined) throw new Error("Set only one transcription token source.");
  const url = endpoint && URL.parse(endpoint);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error("TRANSCRIPTION_URL must be a full HTTP(S) URL without credentials or a fragment.");
  }
  const model = modelName?.trim();
  if (!model || Buffer.byteLength(model) > 256 || /\p{Cc}/u.test(model)) {
    throw new Error("TRANSCRIPTION_MODEL must name the provider's transcription model.");
  }
  const token = tokenValue ?? (tokenFile ? readTokenFile(tokenFile) : undefined);
  if (!token || !/^[\x21-\x7e]{1,4096}$/.test(token)) {
    throw new Error("Set TRANSCRIPTION_TOKEN or TRANSCRIPTION_TOKEN_FILE to a raw bearer token.");
  }
  return { url, token, model };
}

export async function requestTranscription(config, audio, mime, length, signal) {
  const boundary = `imessage-${randomUUID()}`;
  const filename = `audio.${audioExtensions.get(mime)}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\n${config.model}\r\n` +
    `--${boundary}\r\nContent-Disposition: form-data; name="response_format"\r\n\r\njson\r\n` +
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  let complete = false;
  // Preserve the declared length without holding the recording in relay memory.
  async function* multipart() {
    yield head;
    let remaining = length;
    for await (const chunk of audio) {
      remaining -= chunk.length;
      if (remaining < 0) throw new Error("Unexpected audio size");
      yield chunk;
    }
    if (remaining !== 0) throw new Error("Incomplete audio");
    complete = true;
    yield tail;
  }
  try {
    const reply = await fetch(config.url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.token}`,
        accept: "application/json",
        "content-type": `multipart/form-data; boundary=${boundary}`,
        "content-length": String(head.length + length + tail.length),
      },
      body: multipart(),
      duplex: "half",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(PROVIDER_TIMEOUT_MS)]),
    });
    if (!reply.ok || !complete || Number(reply.headers.get("content-length")) > MAX_PROVIDER_RESPONSE_BYTES) {
      await reply.body?.cancel();
      return reply.ok ? {} : { upstreamStatus: reply.status };
    }
    return { text: await readTranscript(reply) };
  } catch {
    signal.throwIfAborted();
    return {};
  }
}

async function readTranscript(reply) {
  const reader = reply.body?.getReader();
  if (!reader) return;
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_PROVIDER_RESPONSE_BYTES) {
      await reader.cancel();
      return;
    }
    chunks.push(value);
  }
  const result = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  const text = typeof result?.text === "string" ? result.text.trim() : "";
  if (text && Buffer.byteLength(JSON.stringify({ text })) <= MAX_TRANSCRIPT_RESPONSE_BYTES) return text;
}
