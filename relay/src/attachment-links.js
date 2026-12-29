import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

export const ATTACHMENT_LINK_KIND = "attachment-link";
export const ATTACHMENT_LINK_TTL_SECONDS = 90 * 24 * 60 * 60;
const linkPath = /^\/a\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;
const linkKey = /^[A-Za-z0-9_-]{43}$/;
const digest = key => createHash("sha256").update(key).digest();

export async function issueAttachmentLink(store, origin, { accountId, attachmentId, reference, size, binding }) {
  const id = randomUUID();
  const key = randomBytes(32).toString("base64url");
  const expiresAt = Math.floor(Date.now() / 1000) + ATTACHMENT_LINK_TTL_SECONDS;
  const saved = await store.putAttachmentLink(id, {
    keyHash: digest(key).toString("hex"), accountId, attachmentId, reference, size, binding,
  }, ATTACHMENT_LINK_TTL_SECONDS);
  if (saved) return { url: `${origin}/a/${id}?key=${key}`, expires_at: expiresAt };
}

export async function findAttachmentLink(store, url) {
  const id = linkPath.exec(url.pathname)?.[1];
  const keys = url.searchParams.getAll("key");
  if (!id || keys.length !== 1 || !linkKey.test(keys[0])) return;
  const link = await store.getTransient(ATTACHMENT_LINK_KIND, id);
  if (!link || !timingSafeEqual(digest(keys[0]), Buffer.from(link.keyHash, "hex"))) return;
  return link;
}
