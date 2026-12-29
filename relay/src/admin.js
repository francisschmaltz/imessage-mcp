import { createHash, timingSafeEqual } from 'node:crypto';
import { backendUrlFailure, normalizeEmail } from './config.js';
import { backendDiagnostic } from './proxy.js';
import { postgresFailure } from './startup-diagnostics.js';

const MAX_FORM_BYTES = 24 * 1024;
const LOGS_PATH = '/admin?tab=logs';
const ATTACHMENTS_PATH = '/admin?tab=attachments';
const attachmentAdminId = /^[0-9a-f]{64}$/;
const eventLabels = {
  mcp_request: 'MCP request',
  attachment_request: 'Attachment request',
  attachment_link: 'Attachment link',
  attachment_download: 'Attachment download',
  mcp_sign_in: 'MCP sign-in',
  duo_sign_in: 'Duo sign-in',
  admin_sign_in: 'Admin sign-in',
  oauth: 'OAuth',
  relay_request: 'Relay request',
};
const resultLabels = {
  ok: 'OK',
  invalid_attachment_request: 'Invalid attachment request',
  attachment_too_large: 'Attachment too large',
  attachment_link_revoked: 'Attachment link revoked',
  backend_unassigned: 'No backend assigned',
  upstream_auth_failed: 'Backend rejected authentication',
  upstream_unavailable: 'Backend unavailable',
  upstream_timeout: 'Backend timed out',
};
const warningLabels = {
  backend_http: 'Plain HTTP',
  backend_untrusted_certificate: 'Untrusted certificate',
};
const hostLabels = {
  online: 'Online',
  unreachable: 'Unreachable',
  unauthorized: 'Auth failed',
  error: 'Status error',
};
const hostProblemLabels = {
  DATABASE_UNAVAILABLE: 'Messages database unavailable',
  UNSUPPORTED_SCHEMA: 'Unsupported Messages database schema',
  QUERY_BUDGET_EXCEEDED: 'Status check exceeded the Mac’s query budget',
};
const indexLabels = {
  cold: 'Not built', ready: 'Ready', partial: 'Partial', building: 'Building', failed: 'Failed', unavailable: 'Unavailable',
};
const cacheLabels = {
  disabled: 'Disabled', unavailable: 'Unavailable', pending: 'Pending', written: 'Saved', restored: 'Restored', write_failed: 'Save failed',
};
const hostCheckTime = new Intl.DateTimeFormat('en-US', {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC', timeZoneName: 'short',
});
const hostNumber = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
const attachmentTime = new Intl.DateTimeFormat('en-US', {
  year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  hourCycle: 'h23', timeZone: 'UTC', timeZoneName: 'short',
});
const localTimesScript = `
  (() => {
    const day = { month: 'short', day: 'numeric' };
    const clock = { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' };
    const format = {
      host: new Intl.DateTimeFormat(undefined, { ...day, ...clock }),
      expiry: new Intl.DateTimeFormat(undefined, { year: 'numeric', ...day, ...clock }),
      activity: new Intl.DateTimeFormat(undefined, { ...clock, second: '2-digit' }),
      activityDate: new Intl.DateTimeFormat(undefined, { year: 'numeric', ...day }),
    };
    for (const element of document.querySelectorAll('time[data-local-time]')) {
      const mode = element.dataset.localTime;
      const date = new Date(element.dateTime);
      if (!Number.isFinite(date.getTime())) continue;
      const label = format[mode].format(date);
      if (mode === 'activity') {
        element.firstChild.textContent = label;
        element.lastElementChild.textContent = format.activityDate.format(date);
      } else {
        element.textContent = label;
      }
    }
  })();
`;
const style = `
  :root {
    color-scheme: light dark;
    font: 100%/1.45 system-ui, sans-serif;
    --page: #fff;
    --surface: #f6f6f7;
    --text: #17181b;
    --muted: #595b61;
    --line: #dedee1;
    --control-line: #909196;
    --primary: #17181b;
    --primary-hover: #33353b;
    --on-primary: #fff;
    --error: #a02524;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --page: #18191c;
      --surface: #232428;
      --text: #f1f1f2;
      --muted: #b9babf;
      --line: #3c3d43;
      --control-line: #777981;
      --primary: #f1f1f2;
      --primary-hover: #d7d8db;
      --on-primary: #18191c;
      --error: #ffaaa6;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--page); color: var(--text); -webkit-font-smoothing: antialiased; }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    min-height: 3.5rem;
    padding: .375rem 1.5rem;
    border-bottom: 1px solid var(--line);
  }
  h1, h2, p { margin: 0; }
  h1 { font-size: 1.0625rem; font-weight: 650; }
  h2 { font-size: .9375rem; font-weight: 650; }
  main { max-width: 74rem; margin: 0 auto; padding: 1.125rem 1.5rem 2rem; }
  .tabs { display: flex; gap: 1.5rem; margin-bottom: 1rem; border-bottom: 1px solid var(--line); }
  .tabs a {
    display: flex;
    align-items: center;
    min-height: 2.75rem;
    margin-bottom: -1px;
    border-bottom: 2px solid transparent;
    color: var(--muted);
    font-size: .875rem;
    font-weight: 600;
    text-decoration: none;
  }
  .tabs a:hover, .tabs a[aria-current] { color: var(--text); }
  .tabs a[aria-current] { border-color: var(--text); }
  .layout { display: grid; grid-template-columns: minmax(0, 1fr) minmax(19rem, 22rem); gap: 1rem; align-items: start; }
  .panel { min-width: 0; border: 1px solid var(--line); border-radius: .25rem; }
  .panel h2 { padding: .875rem 1rem; }
  .users { margin: 0; padding: 0; list-style: none; }
  .users li, .empty, .add-form, .edit-form { border-top: 1px solid var(--line); }
  .empty { padding: 1rem; color: var(--muted); font-size: .875rem; }
  summary {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.15fr) minmax(0, .85fr) .625rem;
    gap: .75rem;
    align-items: center;
    min-height: 2.875rem;
    padding: .625rem 1rem;
    list-style: none;
    cursor: pointer;
    overflow-wrap: anywhere;
    font-size: .875rem;
  }
  summary::-webkit-details-marker { display: none; }
  summary:hover, details[open] summary { background: var(--surface); }
  summary::after {
    content: '';
    width: .4375rem;
    height: .4375rem;
    border: solid var(--muted);
    border-width: 0 1.5px 1.5px 0;
    transform: rotate(-45deg);
  }
  details[open] summary::after { transform: rotate(45deg); }
  summary > :first-child { font-weight: 550; }
  summary > :nth-child(2), small { color: var(--muted); }
  summary small { display: block; font-weight: 400; }
  .host-status { font-size: .8125rem; }
  .host-status[data-state='online'] { font-weight: 600; }
  .host-status[data-state='unreachable'], .host-status[data-state='unauthorized'], .host-status[data-state='error'] { color: var(--error); }
  .host-detail { margin: 0; padding: .75rem 1rem; border-top: 1px solid var(--line); font-size: .8125rem; }
  dl.host-detail { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: .375rem 1rem; }
  .host-detail dt { color: var(--muted); }
  .host-detail dd { margin: 0; font-variant-numeric: tabular-nums; }
  .host-problem { color: var(--error); }
  .host-error { margin: .5rem 0 0; max-height: 24rem; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
  .add-form, .edit-form { padding: 1rem; }
  .field + .field { margin-top: .875rem; }
  .field label { display: block; margin-bottom: .25rem; font-size: .8125rem; font-weight: 600; }
  .field small { display: block; margin-top: .25rem; font-size: .75rem; }
  input, button { font: inherit; }
  .field input {
    display: block;
    width: 100%;
    min-height: 2.5rem;
    padding: .4375rem .625rem;
    border: 1px solid var(--control-line);
    border-radius: .1875rem;
    background: var(--page);
    color: var(--text);
  }
  .access { display: flex; align-items: center; gap: .5rem; width: fit-content; min-height: 2.75rem; margin-top: .25rem; font-size: .875rem; cursor: pointer; }
  .access input { width: 1rem; height: 1rem; margin: 0; accent-color: var(--primary); }
  button {
    min-height: 2.5rem;
    padding: .4375rem .75rem;
    border: 1px solid var(--line);
    border-radius: .1875rem;
    background: var(--page);
    color: var(--text);
    font-size: .8125rem;
    font-weight: 600;
    white-space: nowrap;
    cursor: pointer;
  }
  button:hover { background: var(--surface); }
  .primary { margin-top: .25rem; background: var(--primary); border-color: var(--primary); color: var(--on-primary); }
  .primary:hover { background: var(--primary-hover); border-color: var(--primary-hover); }
  :focus-visible { outline: 2px solid var(--text); outline-offset: 2px; }
  summary:focus-visible { outline-offset: -2px; }
  .activity { width: 100%; border-collapse: collapse; text-align: left; font-size: .875rem; }
  .activity th, .activity td { border-top: 1px solid var(--line); padding: .5rem 1rem; vertical-align: top; }
  .activity th { color: var(--muted); background: var(--surface); font-size: .8125rem; font-weight: 600; }
  .activity th:first-child, .activity time { white-space: nowrap; }
  .activity th:first-child { width: 9rem; }
  .activity th:nth-child(2) { width: 20rem; }
  .activity time, .activity small { font-variant-numeric: tabular-nums; }
  .activity small { display: block; }
  .activity-user { overflow-wrap: anywhere; }
  .activity .error { color: var(--error); }
  .usage { display: flex; flex-wrap: wrap; gap: .5rem 1.5rem; margin: 0; padding: 0 1rem .875rem; font-size: .875rem; }
  .usage div { display: flex; gap: .5rem; }
  .usage dt { color: var(--muted); }
  .usage dd { margin: 0; font-weight: 600; font-variant-numeric: tabular-nums; }
  .attachment-links { margin: 0; padding: 0; list-style: none; }
  .attachment-links li {
    display: grid;
    grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr) minmax(14rem, .9fr);
    align-items: center;
    gap: .625rem 1rem;
    padding: .75rem 1rem;
    border-top: 1px solid var(--line);
    font-size: .875rem;
  }
  .attachment-links li > div:first-child { overflow-wrap: anywhere; }
  .attachment-links small { display: block; }
  .attachment-links time { font-variant-numeric: tabular-nums; }
  .attachment-actions, .attachment-pages { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
  .attachment-actions button:disabled { opacity: .6; cursor: default; }
  .attachment-pages { padding: .75rem 1rem; border-top: 1px solid var(--line); font-size: .875rem; }
  .attachment-pages a { color: var(--text); }
  [role=alert], [role=status] { margin-bottom: 1rem; padding: .625rem .75rem; border-inline-start: 2px solid; background: var(--surface); font-size: .875rem; }
  [role=alert] { color: var(--error); }
  @media (max-width: 52rem) {
    header, main { padding-inline: .875rem; }
    .layout { grid-template-columns: minmax(0, 1fr); }
    .activity th:first-child, .activity th:nth-child(2) { width: auto; }
  }
  @media (max-width: 42rem) {
    .attachment-links li { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
    .attachment-actions { grid-column: 1 / -1; }
  }
  @media (max-width: 30rem) {
    summary { grid-template-columns: minmax(0, 1fr) .625rem; gap: .1875rem .75rem; }
    summary > :nth-child(2) { grid-column: 1; font-size: .8125rem; }
    summary > :nth-child(3) { grid-column: 1; }
    summary::after { grid-column: 2; grid-row: 1 / span 3; }
    .activity { table-layout: fixed; }
    .activity th, .activity td { padding-inline: .5rem; }
    .activity th:first-child { width: 5.5rem; }
    .activity th:nth-child(2) { width: 44%; }
    .activity td { overflow-wrap: anywhere; }
  }
  @media (pointer: coarse) { .field input, button { min-height: 2.75rem; } }
`;
const styleHash = createHash('sha256').update(style).digest('base64');
const localTimesHash = createHash('sha256').update(localTimesScript).digest('base64');
const privateHeaders = {
  'cache-control': 'no-store',
  'content-security-policy': `default-src 'none'; style-src 'sha256-${styleHash}'; script-src 'sha256-${localTimesHash}'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

class FormError extends Error {
  constructor(status, code, message, reason = message) {
    super(message);
    this.status = status;
    this.code = code;
    this.reason = reason;
  }
}

class AdminStoreError extends Error {
  constructor(operation, cause) {
    super('An admin storage operation failed.', { cause });
    this.operation = operation;
  }
}

async function adminStore(operation, work) {
  try {
    return await work();
  } catch (error) {
    throw new AdminStoreError(operation, error);
  }
}

const adminStoreActions = {
  list_users: 'load the admin user list',
  read_assignment: 'read the current backend assignment before saving',
  save_assignment: 'save the backend assignment',
  read_activity: 'load the recent relay activity',
  list_attachments: 'load the attachment links',
  extend_attachment: 'extend an attachment link',
  revoke_attachment: 'revoke an attachment link',
};

function logAdminStoreFailure(log, operation, error, status) {
  const { code, reason, errorCode } = postgresFailure(error, 'query');
  log({
    event: 'admin_request', result: 'storage_failed', level: 'error', operation, status, errorCode,
    code: code === 'storage_query_failed' ? `${operation}_failed` : code,
    reason: `The relay could not ${adminStoreActions[operation]}. ${reason}`,
  });
}

function logFormRejection(log, operation, error, status = error.status) {
  log({ event: 'admin_request', result: 'form_rejected', level: 'warn', operation, status, code: error.code, reason: error.reason });
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function userForm(csrf, user, id = 'new') {
  const emailInput = user
    ? `<input type="hidden" name="email" value="${escapeHtml(user.email)}">`
    : `<div class="field">
      <label for="${id}-email">Email</label>
      <input id="${id}-email" name="email" type="email" maxlength="254" autocomplete="email" required>
    </div>`;
  const urlHint = user?.backendUrl
    ? 'Clear the URL and leave the token field blank to remove this assignment.'
    : 'Leave blank to save this user without a backend.';
  const tokenHint = user?.hasBackendToken
    ? 'Leave blank to keep the saved token for this URL. A new URL needs a token.'
    : 'Enter the backend’s bearer token when you add a URL.';

  return `<form action="/admin" method="post" class="${user ? 'edit-form' : 'add-form'}">
    ${csrf}
    <input type="hidden" name="action" value="${user ? 'edit' : 'add'}">
    ${emailInput}
    <div class="field">
      <label for="${id}-url">MCP URL (optional)</label>
      <input type="url" id="${id}-url" name="backendUrl" maxlength="2048" value="${escapeHtml(user?.backendUrl)}" autocomplete="off" aria-describedby="${id}-url-hint">
      <small id="${id}-url-hint">${urlHint}</small>
    </div>
    <div class="field">
      <label for="${id}-token">Bearer token</label>
      <input type="password" id="${id}-token" name="backendToken" minlength="32" maxlength="4096" autocomplete="new-password" aria-describedby="${id}-token-hint">
      <small id="${id}-token-hint">${tokenHint}</small>
    </div>
    <label class="access"><input type="checkbox" name="enabled" value="1" ${user?.enabled === false ? '' : 'checked'}> Allow access</label>
    <button class="primary" type="submit">${user ? 'Save changes' : 'Add user'}</button>
  </form>`;
}

function hostSummary({ backendUrl, hostStatus }) {
  if (!backendUrl) return '<span></span>';
  if (!hostStatus) return '<span class="host-status">Not checked</span>';
  const { state, checkedAt } = hostStatus;
  const timestamp = new Date(checkedAt);
  return `<span class="host-status" data-state="${escapeHtml(state)}">${hostLabels[state] ?? 'Status error'}
    <small><time datetime="${timestamp.toISOString()}" data-local-time="host">${hostCheckTime.format(timestamp)}</time></small>
  </span>`;
}

function hostDetail(status) {
  if (!status) return '';
  if (status.state !== 'online') {
    const problem = Object.hasOwn(hostProblemLabels, status.problem) ? hostProblemLabels[status.problem]
      : backendDiagnostic(status.problem, status.httpStatus)?.reason;
    const details = [problem, status.rpcCode && `JSON-RPC ${status.rpcCode}`, status.httpStatus && `HTTP ${status.httpStatus}`]
      .filter(Boolean).join(' · ');
    const error = status.error ?? {
      state: status.state, problem: status.problem, httpStatus: status.httpStatus, rpcCode: status.rpcCode,
    };
    return `<div class="host-detail host-problem">${details ? `<p>${escapeHtml(details)}</p>` : ''}
      <pre class="host-error" aria-label="Status check error JSON">${escapeHtml(JSON.stringify(error, null, 2))}</pre>
    </div>`;
  }
  const {
    version, updateState, latestVersion, indexState, indexProgress, indexedMessages, totalMessages,
    indexMb, indexLimitMb, indexCacheState, semanticState, semanticIndexMb, semanticWindows, semanticPartial,
    contactsState,
  } = status;
  const number = value => hostNumber.format(value);
  const parts = values => values.filter(Boolean).join(' · ');
  const versionText = parts([version, updateState === 'available' && `Update available${latestVersion ? `: ${latestVersion}` : ''}`]);
  const keyword = parts([
    indexLabels[indexState],
    indexProgress != null && `${Math.round(indexProgress * 100)}% built`,
    indexedMessages != null && `${number(indexedMessages)} indexed`,
    totalMessages != null && `${number(totalMessages)} in archive`,
  ]);
  const ram = parts([
    indexMb != null && `${number(indexMb)} MB used`,
    indexLimitMb != null && `${number(indexLimitMb)} MB limit`,
  ]);
  const semantic = parts([
    indexLabels[semanticState],
    semanticWindows != null && `${number(semanticWindows)} windows`,
    semanticIndexMb != null && `${number(semanticIndexMb)} MB`,
    semanticPartial && 'Partial coverage',
  ]);
  const rows = [
    ['MCP version', versionText],
    ['Keyword index', keyword],
    ['Keyword index RAM', ram],
    ['Index cache', cacheLabels[indexCacheState]],
    ['Semantic index', semantic || 'Not reported'],
    ['Contacts', contactsState === 'available' ? 'Readable' : indexLabels[contactsState]],
  ].filter(([, value]) => value);
  return `<dl class="host-detail">${rows.map(([label, value]) => `<dt>${label}</dt><dd>${escapeHtml(value)}</dd>`).join('')}</dl>`;
}

function renderUsers(res, csrf, users, { status, notice, saved, close } = {}) {
  const list = users.length
    ? `<ul class="users">${users.map((user, index) => `<li><details>
        <summary><span>${escapeHtml(user.email)}${user.enabled ? '' : '<small>Access disabled</small>'}</span><span>${user.backendUrl ? escapeHtml(user.backendUrl) : 'No backend'}</span>${hostSummary(user)}</summary>
        ${hostDetail(user.hostStatus)}
        ${userForm(csrf, user, `user-${index}`)}
      </details></li>`).join('')}</ul>`
    : '<p class="empty">No users added.</p>';
  render(res, csrf, `
    ${notice ? `<p role="alert">${escapeHtml(notice)}</p>` : ''}
    ${saved ? '<p role="status">User saved.</p>' : ''}
    <div class="layout">
      <section class="panel" aria-labelledby="users-title"><h2 id="users-title">Users</h2>${list}</section>
      <section class="panel" aria-labelledby="add-title"><h2 id="add-title">Add a user</h2>${userForm(csrf)}</section>
    </div>`, { status, close });
}

function activityRow({ time, email, event, result, status, durationMs, warning, upstreamCode, upstreamStatus }) {
  const timestamp = time.toISOString();
  const upstream = [upstreamCode, upstreamStatus != null && `HTTP ${upstreamStatus}`].filter(Boolean).join(' ');
  const details = [
    status != null && `HTTP ${status}`,
    upstream && `Upstream ${upstream}`,
    durationMs != null && `${durationMs} ms`,
    warningLabels[warning],
  ].filter(Boolean).join(' · ');
  const outcome = resultLabels[result] ?? `${result[0].toUpperCase()}${result.slice(1).replaceAll('_', ' ')}`;
  return `<tr>
    <td><time datetime="${timestamp}" data-local-time="activity">${timestamp.slice(11, 19)} UTC<small>${timestamp.slice(0, 10)}</small></time></td>
    <td class="activity-user">${escapeHtml(email ?? '—')}<small>${escapeHtml(eventLabels[event] ?? 'Relay event')}</small></td>
    <td><span${result === 'ok' ? '' : ' class="error"'}>${escapeHtml(outcome)}</span>${details ? `<small>${escapeHtml(details)}</small>` : ''}</td>
  </tr>`;
}

async function renderLogs(res, csrf, store, log) {
  let entries;
  try {
    entries = await store.listActivity();
  } catch (error) {
    logAdminStoreFailure(log, 'read_activity', error, 503);
    render(res, csrf, '<p role="alert">Logs are temporarily unavailable.</p>', { logs: true, status: 503 });
    return;
  }
  const activity = entries.length ? `<table class="activity" aria-labelledby="activity-title">
    <thead><tr><th scope="col">Time</th><th scope="col">User / event</th><th scope="col">Result</th></tr></thead>
    <tbody>${entries.map(activityRow).join('')}</tbody>
  </table>` : '<p class="empty">No recent activity.</p>';
  const totals = entries.reduce((total, entry) => ({
    messages: total.messages + (entry.messagesReturned ?? 0),
    images: total.images + (entry.imagesReturned ?? 0),
  }), { messages: 0, images: 0 });
  render(res, csrf, `
    <section class="panel" aria-labelledby="activity-title">
      <h2 id="activity-title">Recent activity</h2>
      <dl class="usage" aria-label="Totals for recent activity">
        <div><dt>Messages returned</dt><dd>${totals.messages.toLocaleString('en-US')}</dd></div>
        <div><dt>Images returned</dt><dd>${totals.images.toLocaleString('en-US')}</dd></div>
      </dl>
      ${activity}
    </section>`, { logs: true });
}

function timeLeft(expiresAt, now) {
  const minutes = Math.ceil((expiresAt.getTime() - now) / 60_000);
  if (minutes <= 0) return 'Expired';
  if (minutes < 60) return `${minutes} min left`;
  if (minutes < 24 * 60) return `${Math.ceil(minutes / 60)} hr left`;
  const days = Math.ceil(minutes / (24 * 60));
  return `${days} ${days === 1 ? 'day' : 'days'} left`;
}

function attachmentPagePath(before) {
  return before ? `${ATTACHMENTS_PATH}&before=${before}` : ATTACHMENTS_PATH;
}

function attachmentRow({ id, email, attachmentId, size, expiresAt, maxExpiresAt, active }, csrf, pagePath, now) {
  const expiry = new Date(expiresAt);
  const canExtend = active && expiry.getTime() < new Date(maxExpiresAt).getTime();
  const sizeText = size == null ? '' : size < 1_000_000
    ? ` · ${hostNumber.format(size / 1_000)} kB` : ` · ${hostNumber.format(size / 1_000_000)} MB`;
  return `<li>
    <div><strong>${escapeHtml(email ?? '—')}</strong><small>Attachment ${escapeHtml(attachmentId)}${sizeText}</small></div>
    <div>${active ? timeLeft(expiry, now) : 'Unavailable'}<small>Expires <time datetime="${expiry.toISOString()}" data-local-time="expiry">${attachmentTime.format(expiry)}</time></small>${active && !canExtend ? '<small>180-day limit reached</small>' : ''}</div>
    <form class="attachment-actions" action="${escapeHtml(pagePath)}" method="post" aria-label="Manage attachment ${escapeHtml(attachmentId)} for ${escapeHtml(email ?? 'this user')}">
      ${csrf}<input type="hidden" name="attachmentLinkId" value="${escapeHtml(id)}">
      <button type="submit" name="action" value="extend-attachment"${canExtend ? '' : ' disabled'}>Extend 90 days</button>
      <button type="submit" name="action" value="revoke-attachment">Revoke</button>
    </form>
  </li>`;
}

async function renderAttachments(res, csrf, store, before, { status, notice, changed, close } = {}) {
  const { links, next } = await adminStore('list_attachments', () => store.listAttachmentLinks({ before }));
  const now = Date.now();
  const pagePath = attachmentPagePath(before);
  const list = links.length
    ? `<ul class="attachment-links">${links.map(link => attachmentRow(link, csrf, pagePath, now)).join('')}</ul>`
    : '<p class="empty">No attachment links on this page.</p>';
  const pages = before || next ? `<nav class="attachment-pages" aria-label="Attachment pages">
    ${before ? `<a href="${ATTACHMENTS_PATH}">First page</a>` : ''}
    ${next ? `<a href="${escapeHtml(attachmentPagePath(next))}">Next page</a>` : ''}
  </nav>` : '';
  render(res, csrf, `
    ${notice ? `<p role="alert">${escapeHtml(notice)}</p>` : ''}
    ${changed === 'extended' ? '<p role="status">Link extended.</p>' : ''}
    ${changed === 'revoked' ? '<p role="status">Link revoked.</p>' : ''}
    <section class="panel" aria-labelledby="attachment-title">
      <h2 id="attachment-title">Attachment links</h2>${list}${pages}
    </section>`, { status, close, attachments: true });
}

function render(res, csrf, content, { status = 200, close, logs = false, attachments = false } = {}) {
  const page = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>iMessage Relay Admin</title>
  <style>${style}</style>
</head>
<body>
  <header>
    <h1>iMessage Relay Admin</h1>
    <form action="/admin/logout" method="post">${csrf}<button type="submit">Sign out</button></form>
  </header>
  <main>
    <nav class="tabs" aria-label="Admin sections">
      <a href="/admin"${logs || attachments ? '' : ' aria-current="page"'}>Users</a>
      <a href="${LOGS_PATH}"${logs ? ' aria-current="page"' : ''}>Logs</a>
      <a href="${escapeHtml(ATTACHMENTS_PATH)}"${attachments ? ' aria-current="page"' : ''}>Attachments</a>
    </nav>
    ${content}
  </main>
  <script>${localTimesScript}</script>
</body>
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
    throw new FormError(415, 'admin_form_content_type', 'Submit the form from the admin page.',
      'The admin form must be sent as application/x-www-form-urlencoded.');
  }
  if (Number(req.headers['content-length']) > MAX_FORM_BYTES) {
    throw new FormError(413, 'admin_form_too_large', 'The form is too large.', `The admin form exceeds the ${MAX_FORM_BYTES} byte limit.`);
  }

  const chunks = [];
  let size = 0;
  // Leave the connection available for the 413 response if the request exceeds the limit.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_FORM_BYTES) {
      throw new FormError(413, 'admin_form_too_large', 'The form is too large.', `The admin form exceeds the ${MAX_FORM_BYTES} byte limit.`);
    }
    chunks.push(chunk);
  }

  const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  if (new Set(form.keys()).size !== form.size) {
    throw new FormError(400, 'admin_form_duplicate_field', 'Submit one value for each field.',
      'The admin form submitted a field more than once.');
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
  const supplied = form.get('csrf');
  if (!validCsrf(supplied, csrfToken)) {
    throw new FormError(403, supplied ? 'admin_csrf_mismatch' : 'admin_csrf_missing', 'The form expired. Reload the page and try again.',
      supplied ? 'The form verification token does not match the current admin session. Reload the page and retry.'
        : 'The admin form did not include its verification token. Reload the page and retry.');
  }
  return form;
}

export async function verifyAdminForm(req, csrfToken, log = () => {}) {
  try {
    await readVerifiedForm(req, csrfToken);
    return true;
  } catch (error) {
    if (!(error instanceof FormError)) throw error;
    logFormRejection(log, 'sign_out', error, 403);
    req.resume();
    return false;
  }
}

async function saveUser(form, { store, validateBackendUrl, checkHost }) {
  const action = form.get('action');
  const email = normalizeEmail(form.get('email'));
  const url = (form.get('backendUrl') ?? '').trim();
  const backendToken = form.get('backendToken') || undefined;
  if (!email) {
    throw new FormError(400, 'admin_email_invalid', 'Enter a valid email address.', 'The admin form is missing a valid email address.');
  }
  if (backendToken && !url) {
    throw new FormError(400, 'admin_backend_url_missing', 'Enter a backend URL or clear the token field to save without a backend.');
  }
  if (backendToken && !/^[!-~]{32,4096}$/.test(backendToken)) {
    throw new FormError(400, 'admin_bearer_token_format', 'Enter a bearer token of 32 to 4096 printable characters without spaces.');
  }
  let backendUrl = null;
  if (url) {
    if (url.length > 2048) {
      throw new FormError(400, 'admin_backend_url_too_long', 'Enter a shorter MCP URL.', 'The backend URL exceeds 2048 characters.');
    }
    try {
      backendUrl = await validateBackendUrl(url);
    } catch (error) {
      const { code, reason } = backendUrlFailure(error);
      throw new FormError(400, code, 'Enter an HTTP or HTTPS backend URL ending in /mcp.', reason);
    }
  }

  const previous = (await adminStore('read_assignment', () => store.listUsers())).find((user) => user.email === email);
  if (action !== 'add' && action !== 'edit') {
    throw new FormError(400, 'admin_form_action_invalid', 'Select a user to update.', 'The admin form did not specify a valid add or edit action.');
  }
  if (action === 'add' && previous) {
    throw new FormError(409, 'admin_assignment_exists', 'This email already has a user. Edit the existing entry.');
  }
  if (action === 'edit' && !previous) {
    throw new FormError(404, 'admin_assignment_not_found', 'This user could not be found.', 'The backend assignment being edited no longer exists.');
  }
  if (backendUrl && !backendToken && (previous?.backendUrl !== backendUrl || !previous?.hasBackendToken)) {
    throw new FormError(400, 'admin_bearer_token_required', 'Enter a bearer token when linking or moving a backend.');
  }
  await adminStore('save_assignment', () => store.saveUser({ email, enabled: form.get('enabled') === '1', backendUrl, backendToken }));
  if (backendUrl) checkHost?.(email);
}

async function saveAttachmentLink(form, store) {
  const id = form.get('attachmentLinkId');
  if (!attachmentAdminId.test(id ?? '')) {
    throw new FormError(400, 'admin_attachment_id_invalid', 'Select an attachment link.');
  }
  const action = form.get('action');
  if (action === 'extend-attachment') {
    const outcome = await adminStore('extend_attachment', () => store.extendAttachmentLink(id));
    if (outcome === 'extended') return outcome;
    if (outcome === 'at_limit') {
      throw new FormError(409, 'admin_attachment_limit', 'This link has reached its 180-day limit.');
    }
  } else if (action === 'revoke-attachment') {
    if (await adminStore('revoke_attachment', () => store.revokeAttachmentLink(id))) return 'revoked';
  } else {
    throw new FormError(400, 'admin_attachment_action_invalid', 'Select Extend or Revoke.');
  }
  throw new FormError(404, 'admin_attachment_unavailable', 'This link is no longer available.');
}

async function handleAdminPage(req, res, options, log) {
  const { store, csrfToken } = options;
  const csrf = `<input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">`;
  const { searchParams } = new URL(req.url, 'http://localhost');
  const tab = searchParams.get('tab');
  const cursor = searchParams.get('before');
  const before = attachmentAdminId.test(cursor ?? '') ? cursor : undefined;
  if (req.method === 'GET') {
    if (tab === 'logs') await renderLogs(res, csrf, store, log);
    else if (tab === 'attachments') await renderAttachments(res, csrf, store, before, { changed: searchParams.get('changed') });
    else renderUsers(res, csrf, await adminStore('list_users', () => store.listUsers()), { saved: searchParams.get('saved') === '1' });
    return;
  }
  if (req.method !== 'POST') {
    log({ event: 'admin_request', result: 'method_rejected', level: 'warn', operation: 'admin_page', status: 405,
      code: 'admin_method_invalid', reason: 'The admin page accepts GET to view and POST to apply changes.' });
    res.writeHead(405, { ...privateHeaders, allow: 'GET, POST' });
    res.end();
    return;
  }

  let location = '/admin?saved=1';
  try {
    const form = await readVerifiedForm(req, csrfToken);
    if (tab === 'attachments') {
      const changed = await saveAttachmentLink(form, store);
      log({ event: 'admin_request', result: 'ok', operation: changed === 'extended' ? 'extend_attachment' : 'revoke_attachment', status: 303 });
      location = `${attachmentPagePath(before)}&changed=${changed}`;
    } else {
      await saveUser(form, options);
    }
  } catch (error) {
    if (!(error instanceof FormError)) throw error;
    logFormRejection(log, tab === 'attachments' ? 'manage_attachment' : 'save_assignment', error);
    const close = error.status === 413 || error.status === 415;
    if (close) req.resume();
    const presentation = { status: error.status, notice: error.message, close };
    if (tab === 'attachments') await renderAttachments(res, csrf, store, before, presentation);
    else renderUsers(res, csrf, await adminStore('list_users', () => store.listUsers()), presentation);
    return;
  }

  res.writeHead(303, { ...privateHeaders, location });
  res.end();
}

export async function adminPage(req, res, options) {
  const { log = () => {} } = options;
  try {
    await handleAdminPage(req, res, options, log);
  } catch (error) {
    if (!(error instanceof AdminStoreError)) throw error;
    logAdminStoreFailure(log, error.operation, error.cause, 500);
    res.writeHead(500, { ...privateHeaders, 'content-type': 'application/json', connection: 'close' });
    res.end(JSON.stringify({ error: 'internal_error' }));
  }
}
