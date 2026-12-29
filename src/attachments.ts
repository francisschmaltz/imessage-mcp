// Turns one row of the attachment table into content an MCP tool can return.
// The file named in that row was chosen by whoever sent the message, so every
// step here is defensive: the path is resolved and confined to the real
// Attachments directory, size and pixel counts are capped before any bytes
// are decoded, images are re-encoded through sips rather than parsed in
// process, and the metadata sips itself can embed (EXIF GPS, device info) is
// stripped from the JPEG we hand back. The private HTTP download route can
// also use afconvert to make a WAV for a client that cannot play the original.

import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import {
  chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, stat, type FileHandle,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { cacheDirectory } from "./cache.js";

export const ATTACHMENT_LIMITS = {
  maxFileBytes: 25 * 1024 * 1024,
  maxMegapixels: 50,
  defaultLongEdge: 1600,
  maxTextBytes: 64 * 1024,
  // The whole read (dimension probe plus conversion) shares one deadline;
  // this is that deadline's default length, not a per-call timeout.
  sipsTimeoutMs: 10_000,
} as const;

const TEMP_PREFIX = "att-";
const TEMP_SWEEP_MAX_AGE_MS = 60 * 60 * 1000; // one hour
export const ATTACHMENT_DOWNLOAD_LIMIT = 150_000_000;
const ATTACHMENT_STREAM_LIMIT = 5_000_000_000;
const ATTACHMENT_PREVIEW_LIMIT = 4 * 1024 * 1024;
const ATTACHMENT_AUDIO_PREVIEW_LIMIT = 32 * 1024 * 1024;
const ATTACHMENT_AUDIO_PREVIEW_TIMEOUT_MS = 10_000;
// Darwin's O_NOFOLLOW_ANY from sys/fcntl.h also rejects symlinks in parent directories.
const NO_FOLLOW = process.platform === "darwin" ? 0x20000000 : constants.O_NOFOLLOW;

export type AttachmentContent =
  | { kind: "image"; mimeType: "image/jpeg"; data: Buffer; width: number; height: number }
  | { kind: "text"; text: string; truncated: boolean }
  | {
      kind: "metadata";
      reason: "not_downloaded" | "outside_attachments" | "too_large" | "unsupported_type" | "image_too_large" | "conversion_failed" | "unreadable";
    };

export interface AttachmentRecord {
  filename: string | null;
  transfer_name?: string | null;
  mime_type: string | null;
  uti: string | null;
  total_bytes: number | null;
}

export interface ReadAttachmentOptions {
  attachmentsRoot?: string;
  home?: string;
  tempRoot?: string;
  maxLongEdge?: number;
  sips?: string;
  // Overrides ATTACHMENT_LIMITS.sipsTimeoutMs for the whole read. Test-only
  // in practice (production callers rely on the default).
  timeoutMs?: number;
}

// UTIs Messages assigns to images whose mime_type row is missing or generic.
const IMAGE_UTIS = new Set([
  "public.heic",
  "public.heif",
  "public.jpeg",
  "public.png",
  "public.tiff",
  "public.avif",
  "com.compuserve.gif",
  "com.canon.cr2-raw-image",
  "com.canon.cr3-raw-image",
  "public.webp",
]);

const DOWNLOAD_MIME_BY_EXTENSION = new Map([
  [".avif", "image/avif"], [".bmp", "image/bmp"], [".cr2", "image/x-canon-cr2"], [".cr3", "image/x-canon-cr3"],
  [".dng", "image/x-adobe-dng"], [".gif", "image/gif"], [".heic", "image/heic"],
  [".heif", "image/heif"], [".ico", "image/vnd.microsoft.icon"], [".jpeg", "image/jpeg"], [".jpg", "image/jpeg"],
  [".png", "image/png"], [".tif", "image/tiff"], [".tiff", "image/tiff"], [".webp", "image/webp"],
  [".m4v", "video/mp4"], [".mov", "video/quicktime"], [".mp4", "video/mp4"], [".webm", "video/webm"],
  [".aac", "audio/aac"], [".aif", "audio/aiff"], [".aifc", "audio/aiff"], [".aiff", "audio/aiff"],
  [".amr", "audio/amr"], [".caf", "audio/x-caf"], [".flac", "audio/flac"], [".m4a", "audio/mp4"],
  [".mp3", "audio/mpeg"], [".oga", "audio/ogg"], [".ogg", "audio/ogg"], [".opus", "audio/ogg"], [".wav", "audio/wav"],
  [".pdf", "application/pdf"], [".pkpass", "application/vnd.apple.pkpass"],
  [".pkpasses", "application/vnd.apple.pkpasses"],
]);
const DOWNLOAD_MIME_TYPES = new Set([...DOWNLOAD_MIME_BY_EXTENSION.values(), "audio/webm"]);
const DOWNLOAD_MIME_ALIASES = new Map([
  ["audio/caf", "audio/x-caf"], ["audio/opus", "audio/ogg"], ["audio/wave", "audio/wav"],
  ["audio/x-aac", "audio/aac"], ["audio/x-aiff", "audio/aiff"], ["audio/x-flac", "audio/flac"],
  ["audio/x-m4a", "audio/mp4"], ["audio/x-wav", "audio/wav"],
  ["image/x-icon", "image/vnd.microsoft.icon"], ["image/x-ms-bmp", "image/bmp"],
]);
const AUDIO_PREVIEW_EXTENSIONS = new Map([
  ["audio/x-caf", ".caf"], ["audio/aiff", ".aiff"], ["audio/amr", ".amr"],
]);

type AttachmentMetadata = Extract<AttachmentContent, { kind: "metadata" }>;

interface AttachmentRange {
  start: number;
  end: number;
  size: number;
}

type AttachmentFile = {
  kind: "download";
  body: Buffer | Readable;
  length: number;
  filename: string;
  mimeType: string;
  range?: AttachmentRange;
};

export type AttachmentDownload = AttachmentMetadata | AttachmentFile
  | { kind: "inspection"; size: number; reference: string }
  | { kind: "range_unsatisfiable"; size: number };

// text/* subtypes that are really structured metadata, not prose to read back.
const TEXT_METADATA_MIME = new Set(["text/vcard", "text/x-vlocation"]);

// SOF0 (baseline), SOF1 (extended sequential) and SOF2 (progressive): the
// only encodings sips's own JPEG output uses. Arithmetic-coded and
// hierarchical SOF variants are out of scope, matching what we ever produce.
const SOF_MARKERS = new Set([0xffc0, 0xffc1, 0xffc2]);

function metadata(reason: AttachmentMetadata["reason"]): AttachmentMetadata {
  return { kind: "metadata", reason };
}

// Resolves "~" against the given home, matching how Messages stores paths in
// the filename column.
function expandHome(filename: string, home: string): string {
  if (filename === "~") return home;
  if (filename.startsWith("~/")) return path.join(home, filename.slice(2));
  return filename;
}

function isImage(mimeType: string | null, uti: string | null): boolean {
  if (mimeType && mimeType.startsWith("image/")) return true;
  if (uti && IMAGE_UTIS.has(uti)) return true;
  return false;
}

function isReadableText(mimeType: string | null): boolean {
  if (!mimeType || !mimeType.startsWith("text/")) return false;
  return !TEXT_METADATA_MIME.has(mimeType);
}

// A validated long-edge request: an integer of at least 1, else the default.
// A caller-supplied 0, a negative number, NaN or a fraction is never passed
// to sips; it silently falls back rather than producing a malformed -Z arg.
function validatedLongEdge(requested: number | undefined): number {
  if (typeof requested === "number" && Number.isInteger(requested) && requested >= 1) return requested;
  return ATTACHMENT_LIMITS.defaultLongEdge;
}

// Passes arguments to the executable directly and kills it on timeout. The
// timeout is derived from a shared per-attachment deadline (not a fresh
// window per call), so a slow probe leaves less time for the conversion
// rather than letting the two calls add up past ATTACHMENT_LIMITS.sipsTimeoutMs.
// Resolves with stdout on a clean exit; rejects on any non-zero exit,
// timeout, or spawn failure so callers can uniformly report a failure.
function runMediaTool(tool: string, args: string[], deadline: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const timeout = Math.max(1, deadline - Date.now());
    execFile(
      tool,
      args,
      { timeout, killSignal: "SIGKILL", maxBuffer: 64 * 1024 },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

// Parses the two "-g pixelWidth -g pixelHeight" lines sips prints, e.g.
//   pixelWidth: 1600
//   pixelHeight: 1200
function parseDimensions(sipsOutput: string): { width: number; height: number } | null {
  const width = /pixelWidth:\s*(\d+)/.exec(sipsOutput);
  const height = /pixelHeight:\s*(\d+)/.exec(sipsOutput);
  if (!width || !height) return null;
  return { width: Number(width[1]), height: Number(height[1]) };
}

// Reads the image dimensions straight from a JPEG's SOF0/SOF1/SOF2 segment,
// so the caller never needs a third sips invocation just to learn the size
// of the file it already produced. Permissive on anything it doesn't
// recognize (returns null): stripJpegMetadata is the strict validator, this
// only ever runs on a buffer that already passed it.
function readJpegDimensions(jpeg: Buffer): { width: number; height: number } | null {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return null;
  let offset = 2;
  while (offset < jpeg.length) {
    if (jpeg[offset] !== 0xff) return null;
    let markerOffset = offset;
    while (markerOffset < jpeg.length && jpeg[markerOffset] === 0xff) markerOffset += 1;
    if (markerOffset >= jpeg.length) return null;
    const marker = 0xff00 | jpeg[markerOffset];
    const segmentStart = markerOffset - 1;
    if (marker === 0xffd9 || marker === 0xffda) return null; // EOI/SOS before any SOF
    if ((marker >= 0xffd0 && marker <= 0xffd7) || marker === 0xff01) {
      offset = segmentStart + 2;
      continue;
    }
    if (segmentStart + 4 > jpeg.length) return null;
    const length = jpeg.readUInt16BE(segmentStart + 2);
    const segmentEnd = segmentStart + 2 + length;
    if (length < 2 || segmentEnd > jpeg.length) return null;
    if (SOF_MARKERS.has(marker) && segmentStart + 9 <= jpeg.length) {
      const height = jpeg.readUInt16BE(segmentStart + 5);
      const width = jpeg.readUInt16BE(segmentStart + 7);
      if (height > 0 && width > 0) return { width, height };
    }
    offset = segmentEnd;
  }
  return null;
}

// Walks JPEG segments from the SOI marker, dropping every APPn (0xFFE0-0xFFEF)
// and COM (0xFFFE) segment so no EXIF/XMP/ICC/IPTC metadata survives. Copies
// everything else verbatim. Past the first SOS, entropy-coded scan data is
// scanned rather than blindly copied to the end of the buffer: FF00 stuffing
// and FFD0-FFD7 restart markers stay inside the scan, any other marker is
// treated as a segment under the same APPn/COM drop rule (a progressive
// JPEG's later scans each start with their own SOS, which resumes scanning),
// and the first EOI is kept but ends output immediately; bytes after it
// (MPF, a gain map, a second embedded JPEG appended by some encoders) are
// never copied. Throws on malformed input (missing SOI, or a segment length
// that runs past the buffer) rather than guessing, since a truncated or
// hostile file should never be reported as successfully cleaned.
export function stripJpegMetadata(jpeg: Buffer): Buffer {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
    throw new Error("not a JPEG: missing SOI marker");
  }
  const chunks: Buffer[] = [jpeg.subarray(0, 2)];
  let offset = 2;
  let inScan = false;
  while (offset < jpeg.length) {
    if (inScan) {
      const scanStart = offset;
      while (offset < jpeg.length) {
        if (jpeg[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        let markerOffset = offset;
        while (markerOffset < jpeg.length && jpeg[markerOffset] === 0xff) markerOffset += 1;
        if (markerOffset >= jpeg.length) {
          offset = markerOffset;
          break;
        }
        const next = jpeg[markerOffset];
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          // A stuffed literal 0xFF byte, or a restart marker: both stay
          // inside the entropy-coded data, so keep scanning past them.
          offset = markerOffset + 1;
          continue;
        }
        // A real marker: stop copying scan data at the last fill byte
        // before it (matching the header parser's own convention below).
        offset = markerOffset - 1;
        break;
      }
      if (offset > scanStart) chunks.push(jpeg.subarray(scanStart, offset));
      if (offset >= jpeg.length) break; // truncated mid-scan: nothing more to add
      inScan = false;
      continue;
    }

    if (jpeg[offset] !== 0xff) throw new Error(`malformed JPEG: expected marker at offset ${offset}`);
    // Skip any fill bytes (0xFF) before the real marker byte.
    let markerOffset = offset;
    while (markerOffset < jpeg.length && jpeg[markerOffset] === 0xff) markerOffset += 1;
    if (markerOffset >= jpeg.length) throw new Error("malformed JPEG: truncated marker");
    const marker = 0xff00 | jpeg[markerOffset];
    const segmentStart = markerOffset - 1; // include the 0xFF byte
    if (marker === 0xffd9) {
      // The first EOI: keep it, then stop entirely. Anything appended after
      // it (MPF secondary images, a gain map with its own APP1) is dropped
      // rather than copied verbatim.
      chunks.push(jpeg.subarray(segmentStart, segmentStart + 2));
      offset = jpeg.length;
      break;
    }
    if (marker === 0xffda) {
      // Start of Scan: copy the scan header itself (its own length field
      // covers only the header, not the entropy-coded data that follows),
      // then resume as entropy-coded data.
      if (segmentStart + 4 > jpeg.length) throw new Error("malformed JPEG: truncated segment length");
      const scanLength = jpeg.readUInt16BE(segmentStart + 2);
      const scanHeaderEnd = segmentStart + 2 + scanLength;
      if (scanLength < 2 || scanHeaderEnd > jpeg.length) throw new Error("malformed JPEG: segment length runs past buffer");
      chunks.push(jpeg.subarray(segmentStart, scanHeaderEnd));
      offset = scanHeaderEnd;
      inScan = true;
      continue;
    }
    // Markers with no payload length (RSTn, TEM) - copy the 2 bytes and move on.
    if ((marker >= 0xffd0 && marker <= 0xffd7) || marker === 0xff01) {
      chunks.push(jpeg.subarray(segmentStart, segmentStart + 2));
      offset = segmentStart + 2;
      continue;
    }
    if (segmentStart + 4 > jpeg.length) throw new Error("malformed JPEG: truncated segment length");
    const length = jpeg.readUInt16BE(segmentStart + 2);
    const segmentEnd = segmentStart + 2 + length;
    if (length < 2 || segmentEnd > jpeg.length) throw new Error("malformed JPEG: segment length runs past buffer");
    const isApp = marker >= 0xffe0 && marker <= 0xffef;
    const isCom = marker === 0xfffe;
    if (!isApp && !isCom) chunks.push(jpeg.subarray(segmentStart, segmentEnd));
    offset = segmentEnd;
  }
  return Buffer.concat(chunks);
}

// Ensures `root` exists, is a real directory (not a symlink or something
// planted at that path) and is 0700, fixing the mode if it drifted. Throws
// rather than using an unsafe directory, which the caller turns into
// conversion_failed.
async function ensureSecureTempRoot(root: string): Promise<string> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const info = await lstat(root);
  if (!info.isDirectory()) throw new Error("attachment temp root is not a directory");
  const owner = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (owner !== undefined && info.uid !== owner) throw new Error("attachment temp root is not owned by the current user");
  if ((info.mode & 0o777) !== 0o700) await chmod(root, 0o700);
  return root;
}

// Deletes att-* directories older than an hour under `root` (default: the
// standard temp root under the cache directory). Attachment temp directories
// are always removed in a `finally` right after use, so anything still here
// past the sweep age is leftover from a crash or a killed process, not live
// work. The server sweeps once at startup. Best-effort throughout: a directory
// another process is still using, or one that disappears mid-sweep, is left
// alone rather than failing the whole sweep.
export async function sweepAttachmentTemp(root: string = path.join(cacheDirectory(), "tmp")): Promise<void> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  const cutoff = Date.now() - TEMP_SWEEP_MAX_AGE_MS;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(TEMP_PREFIX)) continue;
    const full = path.join(root, entry.name);
    try {
      const info = await stat(full);
      if (info.mtimeMs < cutoff) await rm(full, { recursive: true, force: true });
    } catch {
      // Raced with another sweep or the directory's own cleanup; not our problem.
    }
  }
}

export async function readAttachmentContent(
  record: AttachmentRecord,
  options: ReadAttachmentOptions = {},
): Promise<AttachmentContent> {
  const resolved = await resolveAttachmentPath(record, options);
  if (resolved.kind === "metadata") return resolved;
  let fileStat;
  try {
    fileStat = await stat(resolved.file);
  } catch {
    return metadata("not_downloaded");
  }
  if (!fileStat.isFile()) return metadata("unreadable");
  if (fileStat.size > ATTACHMENT_LIMITS.maxFileBytes) return metadata("too_large");

  if (isImage(record.mime_type, record.uti)) {
    return readImage(resolved.file, options.sips ?? "/usr/bin/sips", options);
  }
  if (isReadableText(record.mime_type)) {
    return readText(resolved.file, fileStat.size);
  }
  return metadata("unsupported_type");
}

async function resolveAttachmentPath(
  record: AttachmentRecord,
  options: ReadAttachmentOptions,
): Promise<AttachmentMetadata | { kind: "file"; file: string }> {
  const home = options.home ?? homedir();
  const attachmentsRoot = options.attachmentsRoot ?? path.join(home, "Library/Messages/Attachments");

  if (!record.filename) return metadata("not_downloaded");
  const resolvedPath = expandHome(record.filename, home);
  // A record path that isn't absolute even after "~" expansion would resolve
  // against this process's cwd inside realpath, not against Messages'
  // Attachments directory; reject it before ever calling realpath on it.
  if (!path.isAbsolute(resolvedPath)) return metadata("outside_attachments");

  // The file first: on a Mac that never received an attachment the root does
  // not exist either, and a missing file is simply not downloaded.
  let realRoot: string;
  let realFile: string;
  try {
    realFile = await realpath(resolvedPath);
  } catch {
    return metadata("not_downloaded");
  }
  try {
    realRoot = await realpath(attachmentsRoot);
  } catch {
    return metadata("outside_attachments");
  }

  const relative = path.relative(realRoot, realFile);
  // Exact ".." (the root's parent itself) or a ".." + separator prefix (an
  // actual escape) are outside the root; a real filename that merely starts
  // with ".." (e.g. "..foo") is not and must stay readable.
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return metadata("outside_attachments");
  }
  return { kind: "file", file: realFile };
}

export async function openAttachmentDownload(
  record: AttachmentRecord,
  variant: "original" | "preview" | "audio-preview" | "stream" | "inspect",
  options: ReadAttachmentOptions & { range?: string; reference?: string } = {},
): Promise<AttachmentDownload> {
  const resolved = await resolveAttachmentPath(record, options);
  if (resolved.kind === "metadata") return resolved;
  let handle: FileHandle;
  try {
    handle = await open(resolved.file, constants.O_RDONLY | constants.O_NONBLOCK | NO_FOLLOW);
  } catch {
    return metadata("not_downloaded");
  }
  let streaming = false;
  try {
    const info = await handle.stat();
    if (!info.isFile()) return metadata("unreadable");
    if (variant === "stream" || variant === "inspect") {
      const identity = JSON.stringify([resolved.file, info.dev, info.ino, info.size, info.mtimeMs]);
      const reference = createHash("sha256").update(identity).digest("base64url");
      if (variant === "stream" && reference !== options.reference) return metadata("unreadable");
      if (info.size > ATTACHMENT_STREAM_LIMIT) return metadata("too_large");
      if (variant === "inspect") return { kind: "inspection", size: info.size, reference };
    } else if (info.size >= ATTACHMENT_DOWNLOAD_LIMIT) {
      return metadata("too_large");
    }
    const shown = record.transfer_name || record.filename || resolved.file;
    const name = path.posix.basename(shown.replaceAll("\\", "/")).replace(/\p{Cc}/gu, "").trim();
    const fallback = path.basename(resolved.file).replace(/\p{Cc}/gu, "").trim();
    const originalName = Buffer.from(name || fallback || "attachment").subarray(0, 300).toString("utf8");
    const mimeType = downloadMime(record, originalName, resolved.file);
    const filename = mimeType === "audio/x-caf" && !path.extname(originalName) ? `${originalName}.caf` : originalName;
    if (variant === "preview") {
      if (!isImage(mimeType, record.uti) || !info.size) return metadata("unsupported_type");
      return await previewDownload(handle, info.size, filename, options);
    }
    if (variant === "audio-preview") {
      const extension = AUDIO_PREVIEW_EXTENSIONS.get(mimeType);
      if (!extension || !info.size || process.platform !== "darwin") return metadata("unsupported_type");
      if (info.size > ATTACHMENT_AUDIO_PREVIEW_LIMIT) return metadata("conversion_failed");
      return await previewDownload(handle, info.size, filename, options, extension);
    }
    const range = variant === "stream" && options.range !== undefined ? attachmentRange(options.range, info.size) : undefined;
    if (range === null) return { kind: "range_unsatisfiable", size: info.size };
    const start = range?.start ?? 0;
    const end = range?.end ?? info.size - 1;
    const length = end - start + 1;
    const body = length ? handle.createReadStream({ start, end, autoClose: true }) : Buffer.alloc(0);
    streaming = length !== 0;
    return { kind: "download", body, length, filename, mimeType, range };
  } catch {
    return metadata("unreadable");
  } finally {
    if (!streaming) await handle.close();
  }
}

function attachmentRange(header: string, size: number): AttachmentRange | null {
  const match = /^bytes=(\d*)-(\d*)$/iu.exec(header);
  if (!match || (!match[1] && !match[2]) || size === 0) return null;
  const start = match[1] ? Number(match[1]) : Math.max(size - Number(match[2]), 0);
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (start >= size || end < start) return null;
  return { start, end, size };
}

function downloadMime(record: AttachmentRecord, filename: string, resolved: string): string {
  const declared = record.mime_type?.split(";", 1)[0]?.trim().toLowerCase();
  const mime = declared && (DOWNLOAD_MIME_ALIASES.get(declared) ?? declared);
  if (mime && DOWNLOAD_MIME_TYPES.has(mime)) return mime;
  return DOWNLOAD_MIME_BY_EXTENSION.get(path.extname(filename).toLowerCase())
    ?? DOWNLOAD_MIME_BY_EXTENSION.get(path.extname(resolved).toLowerCase())
    ?? (record.uti === "com.apple.coreaudio-format" ? "audio/x-caf" : "application/octet-stream");
}

async function previewDownload(
  handle: FileHandle,
  size: number,
  filename: string,
  options: ReadAttachmentOptions,
  audioExtension?: string,
): Promise<AttachmentMetadata | AttachmentFile> {
  const tempRoot = options.tempRoot ?? path.join(cacheDirectory(), "tmp");
  await ensureSecureTempRoot(tempRoot);
  const directory = await mkdtemp(path.join(tempRoot, TEMP_PREFIX));
  try {
    // Stage bytes from the confined open file so a converter can only reopen the staged copy.
    const extension = audioExtension ?? path.extname(filename).match(/^\.[a-z0-9]{1,12}$/iu)?.[0] ?? "";
    const source = path.join(directory, `source${extension}`);
    await pipeline(handle.createReadStream({ start: 0, end: size - 1, autoClose: false }),
      createWriteStream(source, { flags: "wx", mode: 0o600 }));
    if ((await stat(source)).size !== size) return metadata("unreadable");
    if (audioExtension) return await convertAudioPreview(source, path.join(directory, "preview.wav"), filename);
    const result = await readImage(source, options.sips ?? "/usr/bin/sips", options);
    if (result.kind !== "image" || result.data.length > ATTACHMENT_PREVIEW_LIMIT) return metadata("conversion_failed");
    return {
      kind: "download", body: result.data, length: result.data.length,
      filename: `${path.parse(filename).name || "attachment"}.jpg`, mimeType: result.mimeType,
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function convertAudioPreview(source: string, destination: string, filename: string): Promise<AttachmentMetadata | AttachmentFile> {
  try {
    // Darwin's shell file limit uses KiB blocks. Set it before exec so an
    // expanding input cannot make afconvert write past the preview cap.
    // The shell program is fixed. Staged paths go in quoted arguments.
    await runMediaTool("/bin/sh", [
      "-p", "-c", `ulimit -f ${ATTACHMENT_AUDIO_PREVIEW_LIMIT / 1024} || exit 1\nexec /usr/bin/afconvert -f WAVE -d LEF32 "$1" "$2"`,
      "afconvert", source, destination,
    ], Date.now() + ATTACHMENT_AUDIO_PREVIEW_TIMEOUT_MS);
    const { size } = await stat(destination);
    if (size < 44 || size > ATTACHMENT_AUDIO_PREVIEW_LIMIT) return metadata("conversion_failed");
    const data = await readFile(destination);
    if (data.toString("ascii", 0, 4) !== "RIFF" || data.toString("ascii", 8, 12) !== "WAVE") {
      return metadata("conversion_failed");
    }
    return {
      kind: "download", body: data, length: data.length,
      filename: `${path.parse(filename).name || "attachment"}.wav`, mimeType: "audio/wav",
    };
  } catch {
    return metadata("conversion_failed");
  }
}

// Drops up to 3 trailing bytes that form a UTF-8 sequence cut in half, so a
// bounded read never hands the decoder a lead byte with some of its
// continuation bytes missing (which would otherwise surface as U+FFFD).
function lastCompleteUtf8Boundary(bytes: Buffer): number {
  const length = bytes.length;
  for (let back = 1; back <= 3 && back <= length; back += 1) {
    const byte = bytes[length - back];
    if ((byte & 0xc0) === 0x80) continue; // a continuation byte; look further back
    let need = 1;
    if ((byte & 0xe0) === 0xc0) need = 2;
    else if ((byte & 0xf0) === 0xe0) need = 3;
    else if ((byte & 0xf8) === 0xf0) need = 4;
    return need <= back ? length : length - back;
  }
  return length;
}

async function readText(file: string, sizeBytes: number): Promise<AttachmentContent> {
  const truncated = sizeBytes > ATTACHMENT_LIMITS.maxTextBytes;
  const readLength = truncated ? ATTACHMENT_LIMITS.maxTextBytes : sizeBytes;
  let handle;
  try {
    handle = await open(file, "r");
  } catch {
    return metadata("unreadable");
  }
  try {
    const buffer = Buffer.allocUnsafe(readLength);
    let readTotal = 0;
    while (readTotal < readLength) {
      const { bytesRead } = await handle.read(buffer, readTotal, readLength - readTotal, readTotal);
      if (bytesRead === 0) break; // file shrank under us; take what we got
      readTotal += bytesRead;
    }
    const boundary = truncated ? lastCompleteUtf8Boundary(buffer.subarray(0, readTotal)) : readTotal;
    const text = new TextDecoder("utf-8", { fatal: false }).decode(buffer.subarray(0, boundary));
    return { kind: "text", text, truncated };
  } catch {
    return metadata("unreadable");
  } finally {
    await handle.close();
  }
}

async function readImage(file: string, sips: string, options: ReadAttachmentOptions): Promise<AttachmentContent> {
  const totalMs = typeof options.timeoutMs === "number" && options.timeoutMs >= 1 ? options.timeoutMs : ATTACHMENT_LIMITS.sipsTimeoutMs;
  const deadline = Date.now() + totalMs;

  let dimensions: { width: number; height: number } | null;
  try {
    const output = await runMediaTool(sips, ["-g", "pixelWidth", "-g", "pixelHeight", file], deadline);
    dimensions = parseDimensions(output);
  } catch {
    return metadata("conversion_failed");
  }
  if (!dimensions) return metadata("conversion_failed");
  const megapixels = (dimensions.width * dimensions.height) / 1_000_000;
  if (megapixels > ATTACHMENT_LIMITS.maxMegapixels) return metadata("image_too_large");

  // sips's -Z resizes to fit the given long edge either way, which means it
  // upscales a smaller image rather than leaving it alone; only pass -Z when
  // the source is actually bigger than the target.
  const edge = Math.min(ATTACHMENT_LIMITS.defaultLongEdge, validatedLongEdge(options.maxLongEdge));
  const longEdge = Math.max(dimensions.width, dimensions.height);

  const tempParent = options.tempRoot ?? path.join(cacheDirectory(), "tmp");
  let tempDir: string | undefined;
  try {
    await ensureSecureTempRoot(tempParent);
    // mkdtemp always creates the directory with 0700 permissions (mode is not
    // a supported option; the OS enforces this regardless of the umask).
    tempDir = await mkdtemp(path.join(tempParent, TEMP_PREFIX));
  } catch {
    return metadata("conversion_failed");
  }
  try {
    const outFile = path.join(tempDir, `${randomBytes(8).toString("hex")}.jpg`);
    const convertArgs = ["-s", "format", "jpeg", "-s", "formatOptions", "80"];
    if (longEdge > edge) convertArgs.push("-Z", String(edge));
    convertArgs.push(file, "--out", outFile);
    try {
      await runMediaTool(sips, convertArgs, deadline);
    } catch {
      return metadata("conversion_failed");
    }
    let converted: Buffer;
    try {
      converted = await readFile(outFile);
    } catch {
      return metadata("conversion_failed");
    }
    let stripped: Buffer;
    try {
      stripped = stripJpegMetadata(converted);
    } catch {
      return metadata("conversion_failed");
    }
    // Read the final size from the JPEG itself rather than a third sips
    // call; fall back to the pre-strip buffer in the (expected-never) case
    // that stripping somehow removed the SOF segment.
    const finalDims = readJpegDimensions(stripped) ?? readJpegDimensions(converted);
    if (!finalDims) return metadata("conversion_failed");
    return { kind: "image", mimeType: "image/jpeg", data: stripped, width: finalDims.width, height: finalDims.height };
  } finally {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
    }
  }
}
