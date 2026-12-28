import { createHash, timingSafeEqual } from 'node:crypto';
import { normalizeEmail } from './config.js';

const MAX_FORM_BYTES = 24 * 1024;
const style = `
  :root { font: 100%/1.5 system-ui, sans-serif; color-scheme: light dark; }
  body { margin: 0; }
  main { max-width: 42rem; margin: 2rem auto; padding: 0 1rem 2rem; }
  header, summary { display: flex; align-items: baseline; justify-content: space-between; gap: 1rem; }
  h1, h2, p { margin: 0; }
  h1 { font-size: 1.625rem; }
  h2 { font-size: 1.125rem; }
  section { margin-top: 1.75rem; }
  form, ul { margin: .75rem 0 0; }
  ul { padding: 0; list-style: none; }
  li { border-bottom: 1px solid GrayText; }
  details { padding: .75rem 0; }
  summary { cursor: pointer; overflow-wrap: anywhere; }
  summary::before { content: '▸'; }
  details[open] summary::before { content: '▾'; }
  summary > :first-child { flex: 1; }
  summary > :last-child { white-space: nowrap; color: GrayText; }
  label { display: block; margin-top: .75rem; }
  input, button { font: inherit; }
  input:not([type=checkbox]) { display: block; box-sizing: border-box; width: 100%; padding: .375rem .5rem; }
  button { margin-top: .875rem; padding: .3rem .65rem; cursor: pointer; }
  header form, header button { margin: 0; }
  small { color: GrayText; }
  [role=alert], [role=status] { border-inline-start: 3px solid; margin-top: 1rem; padding-inline-start: .75rem; }
  @media (max-width: 26rem) { summary { gap: .4rem; } }
`;
const styleHash = createHash('sha256').update(style).digest('base64');
const privateHeaders = {
  'cache-control': 'no-store',
  'content-security-policy': `default-src 'none'; style-src 'sha256-${styleHash}'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

class FormError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function userForm(csrf, user) {
  const emailInput = user
    ? `<input type="hidden" name="email" value="${escapeHtml(user.email)}">`
    : '<label>Email <input name="email" type="email" maxlength="254" required></label>';
  const urlHint = user?.backendUrl
    ? 'Clear the URL and leave the token field blank to remove this assignment.'
    : 'Leave blank to save this user without a backend.';
  const tokenHint = user?.hasBackendToken
    ? 'Leave blank to keep the saved token for this URL. Enter a new token if you’re replacing it or changing the URL.'
    : 'Enter the backend’s bearer token when you add a URL.';

  return `<form action="/admin" method="post">
    ${csrf}
    <input type="hidden" name="action" value="${user ? 'edit' : 'add'}">
    ${emailInput}
    <label>MCP URL (optional)
      <input type="url" name="backendUrl" maxlength="2048" value="${escapeHtml(user?.backendUrl)}" autocomplete="off">
      <small>${urlHint}</small>
    </label>
    <label>Backend bearer token
      <input type="password" name="backendToken" minlength="32" maxlength="4096" autocomplete="new-password">
      <small>${tokenHint}</small>
    </label>
    <label><input type="checkbox" name="enabled" value="1" ${user?.enabled === false ? '' : 'checked'}> Allow access</label>
    <button type="submit">${user ? 'Save changes' : 'Add user'}</button>
  </form>`;
}

function render(res, csrfToken, users, { status = 200, notice, saved, close } = {}) {
  const csrf = `<input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">`;
  const list = users.length
    ? `<ul>${users.map((user) => `<li><details>
        <summary><span>${escapeHtml(user.email)}</span><span>${user.backendUrl ? 'Backend linked' : 'No backend'}${user.enabled ? '' : ' · Disabled'}</span></summary>
        ${userForm(csrf, user)}
      </details></li>`).join('')}</ul>`
    : '<p>No users added.</p>';
  const page = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>iMessage Relay Admin</title>
  <style>${style}</style>
</head>
<body><main>
  <header>
    <h1>iMessage Relay Admin</h1>
    <form action="/admin/logout" method="post">${csrf}<button type="submit">Sign out</button></form>
  </header>
  ${notice ? `<p role="alert">${escapeHtml(notice)}</p>` : ''}
  ${saved ? '<p role="status">User saved.</p>' : ''}
  <section><h2>Users</h2>${list}</section>
  <section><h2>Add a user</h2>${userForm(csrf)}</section>
</main></body>
</html>`;
  res.writeHead(status, {
    ...privateHeaders,
    'content-type': 'text/html; charset=utf-8',
    ...(close ? { connection: 'close' } : {}),
  });
  res.end(page);
}

async function readForm(req) {
  const mediaType = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
  if (mediaType !== 'application/x-www-form-urlencoded') {
    throw new FormError(415, 'Submit the form from the admin page.');
  }
  if (Number(req.headers['content-length']) > MAX_FORM_BYTES) {
    throw new FormError(413, 'The form is too large.');
  }

  const chunks = [];
  let size = 0;
  // Leave the connection available for the 413 response if the request exceeds the limit.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_FORM_BYTES) throw new FormError(413, 'The form is too large.');
    chunks.push(chunk);
  }

  const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  if (new Set(form.keys()).size !== form.size) {
    throw new FormError(400, 'Submit one value for each field.');
  }
  return form;
}

function validCsrf(supplied, expected) {
  if (!supplied || !expected) return false;
  const actualBytes = Buffer.from(supplied);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

async function readVerifiedForm(req, csrfToken) {
  const form = await readForm(req);
  if (!validCsrf(form.get('csrf'), csrfToken)) {
    throw new FormError(403, 'The form expired. Reload the page and try again.');
  }
  return form;
}

export async function verifyAdminForm(req, csrfToken) {
  try {
    await readVerifiedForm(req, csrfToken);
    return true;
  } catch (error) {
    if (!(error instanceof FormError)) throw error;
    req.resume();
    return false;
  }
}

async function saveUser(form, { store, validateBackendUrl }) {
  const action = form.get('action');
  const email = normalizeEmail(form.get('email'));
  const url = (form.get('backendUrl') ?? '').trim();
  const backendToken = form.get('backendToken') || undefined;
  if (!email) {
    throw new FormError(400, 'Enter a valid email address.');
  }
  if (backendToken && !url) {
    throw new FormError(400, 'Enter a backend URL or clear the token field to save without a backend.');
  }
  if (backendToken && !/^[!-~]{32,4096}$/.test(backendToken)) {
    throw new FormError(400, 'Enter a bearer token of 32 to 4096 printable characters without spaces.');
  }
  let backendUrl = null;
  if (url) {
    if (url.length > 2048) throw new FormError(400, 'Enter a shorter MCP URL.');
    try {
      backendUrl = await validateBackendUrl(url);
    } catch {
      throw new FormError(400, 'Enter an HTTP or HTTPS backend URL ending in /mcp.');
    }
  }

  const previous = (await store.listUsers()).find((user) => user.email === email);
  if (action !== 'add' && action !== 'edit') throw new FormError(400, 'Select a user to update.');
  if (action === 'add' && previous) throw new FormError(409, 'This email already has a user. Edit the existing entry.');
  if (action === 'edit' && !previous) throw new FormError(404, 'This user could not be found.');
  if (backendUrl && !backendToken && (previous?.backendUrl !== backendUrl || !previous?.hasBackendToken)) {
    throw new FormError(400, 'Enter a bearer token when linking or moving a backend.');
  }
  await store.saveUser({ email, enabled: form.get('enabled') === '1', backendUrl, backendToken });
}

export async function adminPage(req, res, options) {
  const { store, csrfToken } = options;
  if (req.method === 'GET') {
    const { searchParams } = new URL(req.url, 'http://localhost');
    render(res, csrfToken, await store.listUsers(), { saved: searchParams.get('saved') === '1' });
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { ...privateHeaders, allow: 'GET, POST' });
    res.end();
    return;
  }

  try {
    const form = await readVerifiedForm(req, csrfToken);
    await saveUser(form, options);
  } catch (error) {
    if (!(error instanceof FormError)) throw error;
    const close = error.status === 413 || error.status === 415;
    if (close) req.resume();
    render(res, csrfToken, await store.listUsers(), { status: error.status, notice: error.message, close });
    return;
  }

  res.writeHead(303, { ...privateHeaders, location: '/admin?saved=1' });
  res.end();
}
