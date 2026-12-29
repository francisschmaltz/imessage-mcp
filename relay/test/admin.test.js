import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { adminPage, verifyAdminForm } from '../src/admin.js';

const csrf = 'synthetic-session-csrf';
const backendToken = 'synthetic-token-for-tests-only-123';
const backendUrl = 'https://mac.example.net/mcp';

async function fixture(t, users = [], storeOverrides = {}) {
  const saved = [];
  const checked = [];
  const entries = [];
  const log = entry => entries.push(entry);
  const store = {
    listUsers: () => users.map(({ backendToken, ...user }) => ({ ...user, hasBackendToken: Boolean(backendToken) })),
    saveUser(user) {
      saved.push(user);
      const index = users.findIndex((previous) => previous.email === user.email);
      const next = { ...user, backendToken: user.backendUrl ? user.backendToken ?? users[index]?.backendToken : undefined };
      if (index === -1) users.push(next);
      else users[index] = next;
    },
    ...storeOverrides,
  };
  const server = createServer(async (req, res) => {
    try {
      if (req.url === '/admin/logout') {
        const verified = await verifyAdminForm(req, csrf, log);
        res.writeHead(verified ? 204 : 403).end();
        return;
      }
      await adminPage(req, res, {
        store,
        log,
        csrfToken: csrf,
        checkHost: email => checked.push(email),
        validateBackendUrl(value) {
          const url = new URL(value);
          if (url.protocol !== 'https:' || url.username || url.password) throw new Error(`Invalid URL: ${value}`);
          return url.href;
        },
      });
    } catch {
      res.writeHead(500).end();
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const endpoint = `http://127.0.0.1:${server.address().port}/admin`;
  const submit = (fields = {}) => fetch(endpoint, {
    method: 'POST',
    redirect: 'manual',
    body: new URLSearchParams({ action: 'add', email: 'new@example.net', csrf, enabled: '1', ...fields }),
  });
  return { endpoint, saved, submit, users, checked, entries };
}

test('admin page lists users, escapes values, and keeps stored tokens out of HTML', async (t) => {
  const { endpoint } = await fixture(t, [
    {
      email: 'a&b@example.net', enabled: true, backendUrl: 'https://mac.example.net/"archive', backendToken,
      hostStatus: {
        state: 'online', checkedAt: '2026-12-28T22:30:00.000Z', version: '3.4.2', updateState: 'available', latestVersion: '3.5.0',
        indexState: 'building', indexProgress: 0.5, indexedMessages: 12_345, totalMessages: 25_000,
        indexMb: 12.5, indexLimitMb: 512, indexCacheState: 'restored', semanticState: 'ready',
        semanticIndexMb: 63.7, semanticWindows: 8_910, semanticPartial: true, contactsState: 'available',
      },
    },
    { email: 'unassigned@example.net', enabled: true, backendUrl: null },
  ]);
  const response = await fetch(endpoint);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  const style = html.match(/<style>([\s\S]*?)<\/style>/)[1];
  const styleHash = createHash('sha256').update(style).digest('base64');
  assert.ok(response.headers.get('content-security-policy').includes(`'sha256-${styleHash}'`));
  assert.match(html, /a&amp;b@example\.net/);
  assert.match(html, /https:\/\/mac\.example\.net\/&quot;archive/);
  assert.match(html, /unassigned@example\.net<\/span><span>No backend/);
  assert.match(html, /data-state="online">Online/);
  assert.match(html, /datetime="2026-12-28T22:30:00\.000Z"/);
  assert.match(html, /MCP version<\/dt><dd>3\.4\.2 · Update available: 3\.5\.0/);
  assert.match(html, /Keyword index<\/dt><dd>Building · 50% built · 12,345 indexed · 25,000 in archive/);
  assert.match(html, /Keyword index RAM<\/dt><dd>12\.5 MB used · 512 MB limit/);
  assert.match(html, /Semantic index<\/dt><dd>Ready · 8,910 windows · 63\.7 MB · Partial coverage/);
  assert.match(html, /Contacts<\/dt><dd>Readable/);
  const urls = [...html.matchAll(/<input type="url"[^>]*\bvalue="([^"]*)"/g)].map((input) => input[1]);
  assert.deepEqual(urls, ['https://mac.example.net/&quot;archive', '', '']);
  assert.match(html, /Clear the URL and leave the token field blank to remove this assignment\./);
  assert.match(html, /Leave blank to keep the saved token for this URL\./);
  assert.match(html, /action="\/admin\/logout" method="post"/);
  assert.ok(html.includes(`name="csrf" value="${csrf}"`));
  assert.ok(!html.includes(backendToken));
});

test('admin attachment links show expiry, ownership and available actions without exposing credentials', async t => {
  const id = '1'.repeat(64);
  const next = '2'.repeat(64);
  const expiresAt = new Date(Date.now() + 12 * 86_400_000);
  const link = {
    id, email: 'first&second@example.net', attachmentId: 42, size: 310_000_000,
    expiresAt, maxExpiresAt: new Date(expiresAt.getTime() + 90 * 86_400_000), active: true,
    url: 'https://relay.example.net/a/fixture?key=synthetic-secret-key',
    keyHash: 'synthetic-secret-hash',
  };
  const pages = [];
  const { endpoint } = await fixture(t, [], {
    listAttachmentLinks({ before }) {
      pages.push(before);
      if (before) return { links: [{ ...link, maxExpiresAt: expiresAt }] };
      return { links: [link], next };
    },
  });
  const first = await fetch(`${endpoint}?tab=attachments`);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('cache-control'), 'no-store');
  const html = await first.text();
  assert.match(html, /tab=attachments" aria-current="page">Attachments/);
  assert.match(html, /first&amp;second@example\.net/);
  assert.match(html, /Attachment 42 · 310 MB/);
  assert.match(html, /12 days left/);
  assert.ok(html.includes(`datetime="${expiresAt.toISOString()}"`));
  assert.ok(html.includes(`name="attachmentLinkId" value="${id}"`));
  assert.ok(html.includes(`name="csrf" value="${csrf}"`));
  assert.match(html, /value="extend-attachment">Extend 90 days/);
  assert.match(html, /value="revoke-attachment">Revoke/);
  assert.ok(html.includes(`tab=attachments&amp;before=${next}`));
  assert.doesNotMatch(html, /synthetic-secret|\/a\/fixture/);

  const second = await fetch(`${endpoint}?tab=attachments&before=${next}`);
  const later = await second.text();
  assert.match(later, /180-day limit reached/);
  assert.match(later, /value="extend-attachment" disabled/);
  assert.match(later, /tab=attachments">First page/);
  assert.deepEqual(pages, [undefined, next]);
});

test('admin dates use the browser time zone on every tab and logs only show upstream codes', async t => {
  const timestamp = new Date('2026-01-02T01:02:03.000Z');
  const { endpoint } = await fixture(t, [{
    email: 'admin@example.net', enabled: true, backendUrl,
    hostStatus: { state: 'online', checkedAt: timestamp },
  }], {
    listActivity: () => [{
      time: timestamp, email: 'admin@example.net', event: 'mcp_request', result: 'upstream_error',
      status: 502, upstreamCode: 'backend_auth_rejected', upstreamStatus: 403,
      reason: 'private upstream detail', error: { message: 'private upstream detail' },
    }],
    listAttachmentLinks: () => ({
      links: [{ id: '1'.repeat(64), email: 'admin@example.net', attachmentId: 42, expiresAt: timestamp, active: false }],
    }),
  });
  for (const [query, mode] of [['', 'host'], ['?tab=logs', 'activity'], ['?tab=attachments', 'expiry']]) {
    const response = await fetch(endpoint + query);
    const html = await response.text();
    const [renderedTime] = html.matchAll(/<time datetime="([^"]+)" data-local-time="([^"]+)">/g);
    assert.deepEqual(renderedTime.slice(1), [timestamp.toISOString(), mode]);
    const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    const hash = createHash('sha256').update(script).digest('base64');
    assert.ok(response.headers.get('content-security-policy').includes(`script-src 'sha256-${hash}'`));

    const element = {
      dateTime: renderedTime[1], dataset: { localTime: renderedTime[2] },
      firstChild: { textContent: '' }, lastElementChild: { textContent: '' }, textContent: '',
    };
    runInNewContext(script, {
      document: { querySelectorAll: () => [element] },
      Intl: {
        DateTimeFormat: function (_locale, options) {
          assert.equal(options.timeZone, undefined);
          return new Intl.DateTimeFormat('en-US', { ...options, timeZone: 'America/Los_Angeles' });
        },
      },
    });
    if (mode === 'activity') {
      assert.match(element.firstChild.textContent, /5:02:03 PM PST/);
      assert.match(element.lastElementChild.textContent, /Jan 1, 2026/);
      assert.match(html, /Upstream backend_auth_rejected HTTP 403/);
      assert.doesNotMatch(html, /private upstream detail|Time \(UTC\)/);
    } else {
      assert.match(element.textContent, /Jan 1.*5:02 PM PST/);
    }
  }
});

test('admin shows full status error JSON as escaped text and falls back to local diagnostics', async t => {
  const checkedAt = new Date();
  const { endpoint } = await fixture(t, [
    {
      email: 'first@example.net', enabled: true, backendUrl,
      hostStatus: {
        state: 'error', checkedAt, problem: 'backend_mcp_protocol_error', httpStatus: 200, rpcCode: -32603,
        error: { code: -32603, message: '<script>unsafe()</script>', data: { detail: 'synthetic detail', steps: [1, 2] } },
      },
    },
    {
      email: 'second@example.net', enabled: true, backendUrl,
      hostStatus: { state: 'unreachable', checkedAt, problem: 'backend_dns_not_found' },
    },
  ]);
  const response = await fetch(endpoint);
  const html = await response.text();
  assert.equal(response.status, 200);
  const blocks = [...html.matchAll(/<pre class="host-error"[^>]*>([\s\S]*?)<\/pre>/g)];
  assert.equal(blocks.length, 2);
  assert.match(blocks[0][1], /&quot;code&quot;: -32603/);
  assert.match(blocks[0][1], /&lt;script&gt;unsafe\(\)&lt;\/script&gt;/);
  assert.match(blocks[0][1], /&quot;detail&quot;: &quot;synthetic detail&quot;/);
  assert.match(blocks[0][1], /&quot;steps&quot;: \[\s+1,\s+2\s+\]/);
  assert.match(blocks[1][1], /&quot;problem&quot;: &quot;backend_dns_not_found&quot;/);
  assert.doesNotMatch(html, /<script>unsafe\(\)<\/script>/);
});

test('attachment admin actions require a valid form and preserve safe redirects and errors', async t => {
  const id = 'a'.repeat(64);
  const attempts = [];
  let extension = 'extended';
  const { endpoint, entries } = await fixture(t, [], {
    listAttachmentLinks: () => ({ links: [] }),
    extendAttachmentLink(linkId) {
      attempts.push(['extend', linkId]);
      return extension;
    },
    revokeAttachmentLink(linkId) {
      attempts.push(['revoke', linkId]);
      return true;
    },
  });
  const submit = (action, fields = {}) => fetch(`${endpoint}?tab=attachments`, {
    method: 'POST', redirect: 'manual',
    body: new URLSearchParams({ csrf, attachmentLinkId: id, action, ...fields }),
  });
  assert.equal((await submit('revoke-attachment', { csrf: 'wrong-csrf' })).status, 403);
  assert.equal((await submit('extend-attachment', { attachmentLinkId: 'synthetic-invalid-key' })).status, 400);
  assert.equal((await submit('edit')).status, 400);
  assert.deepEqual(attempts, []);

  const extended = await submit('extend-attachment');
  assert.equal(extended.status, 303);
  assert.equal(extended.headers.get('location'), '/admin?tab=attachments&changed=extended');
  extension = 'at_limit';
  const capped = await submit('extend-attachment');
  assert.equal(capped.status, 409);
  assert.match(await capped.text(), /This link has reached its 180-day limit\./);
  extension = 'unavailable';
  assert.equal((await submit('extend-attachment')).status, 404);

  const revoked = await submit('revoke-attachment');
  assert.equal(revoked.status, 303);
  assert.equal(revoked.headers.get('location'), '/admin?tab=attachments&changed=revoked');
  assert.deepEqual(attempts, [
    ['extend', id], ['extend', id], ['extend', id], ['revoke', id],
  ]);
  assert.doesNotMatch(JSON.stringify(entries), /wrong-csrf|synthetic-invalid-key|a{64}/);
});

test('admin adds an unassigned user and can link, edit, rotate, move, or remove their backend', async (t) => {
  const { saved, submit, users, checked } = await fixture(t);
  const invitation = await submit({ email: '  User@Example.NET  ' });
  assert.equal(invitation.status, 303);
  assert.equal(invitation.headers.get('location'), '/admin?saved=1');
  assert.deepEqual(saved[0], { email: 'user@example.net', enabled: true, backendUrl: null, backendToken: undefined });
  assert.equal((await submit({ email: 'user@example.net' })).status, 409);

  const linked = await submit({ action: 'edit', email: 'user@example.net', backendUrl, backendToken });
  assert.equal(linked.status, 303);
  assert.equal(users[0].backendToken, backendToken);
  const unchanged = await submit({ action: 'edit', email: 'user@example.net', backendUrl, enabled: '0' });
  assert.equal(unchanged.status, 303);
  assert.equal(saved.at(-1).backendToken, undefined);
  assert.equal(users[0].backendToken, backendToken);
  assert.equal(users[0].enabled, false);

  const editedUser = { action: 'edit', email: 'user@example.net' };
  const rotatedToken = 'synthetic-rotated-backend-token-only';
  assert.equal((await submit({ ...editedUser, backendUrl, backendToken: rotatedToken })).status, 303);
  assert.equal(users[0].backendToken, rotatedToken);

  const otherUrl = 'https://other.example.net/mcp';
  assert.equal((await submit({ ...editedUser, backendUrl: otherUrl })).status, 400);
  assert.equal(users[0].backendUrl, backendUrl);
  assert.equal(users[0].backendToken, rotatedToken);
  const otherToken = 'synthetic-other-backend-token-only';
  assert.equal((await submit({ ...editedUser, backendUrl: otherUrl, backendToken: otherToken })).status, 303);
  assert.equal(users[0].backendUrl, otherUrl);
  assert.equal(users[0].backendToken, otherToken);

  const unlinked = await submit({ ...editedUser, backendUrl: '' });
  assert.equal(unlinked.status, 303);
  assert.equal(users[0].backendUrl, null);
  assert.equal(users[0].backendToken, undefined);
  assert.deepEqual(checked, Array(4).fill('user@example.net'));
});

test('admin rejects invalid input without exposing submitted URL or token', async (t) => {
  const { saved, submit, entries } = await fixture(t);
  const invalidUrl = 'https://synthetic-credential@mac.example.net/mcp';
  const invalid = await submit({ backendUrl: invalidUrl, backendToken });
  assert.equal(invalid.status, 400);
  const html = await invalid.text();
  assert.match(html, /Enter an HTTP or HTTPS backend URL ending in \/mcp\./);
  assert.ok(!html.includes('synthetic-credential'));
  assert.ok(!html.includes(backendToken));
  assert.equal((await submit({ csrf: 'other-session' })).status, 403);
  assert.equal(saved.length, 0);
  assert.deepEqual(entries.map(({ code, status }) => [code, status]), [['backend_url_invalid', 400], ['admin_csrf_mismatch', 403]]);
  assert.match(entries[0].reason, /without credentials, a query, or a fragment/);
  assert.doesNotMatch(JSON.stringify(entries), /synthetic-credential|synthetic-token|other-session|new@example/);
});

test('admin logs the failed database operation with no raw error details', async (t) => {
  const secretError = () => { throw Object.assign(new Error(backendToken), { code: '42501' }); };
  const { endpoint, submit, entries } = await fixture(t, [], { saveUser: secretError, listActivity: secretError });
  assert.equal((await submit()).status, 500);
  assert.equal((await fetch(`${endpoint}?tab=logs`)).status, 503);
  assert.deepEqual(entries.map(({ level, operation, code }) => [level, operation, code]), [
    ['error', 'save_assignment', 'insufficient_permissions'],
    ['error', 'read_activity', 'insufficient_permissions'],
  ]);
  assert.match(entries[0].reason, /save the backend assignment.*permission/);
  assert.match(entries[1].reason, /load the recent relay activity.*permission/);
  assert.ok(!JSON.stringify(entries).includes(backendToken));
});

test('admin limits POST body bytes and rejects duplicate fields', async (t) => {
  const { endpoint, saved, submit } = await fixture(t);
  assert.equal((await submit({ backendToken: 'a'.repeat(25 * 1024) })).status, 413);
  const oversizedStream = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new ReadableStream({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode(`csrf=${csrf}&email=`));
        controller.enqueue(encoder.encode('a'.repeat(25 * 1024)));
        controller.close();
      },
    }),
    duplex: 'half',
  });
  assert.equal(oversizedStream.status, 413);
  const duplicate = await fetch(endpoint, {
    method: 'POST', body: new URLSearchParams([['csrf', csrf], ['csrf', csrf]]),
  });
  assert.equal(duplicate.status, 400);
  assert.equal(saved.length, 0);
});

test('logout verifies the same form token without mutating user mappings', async (t) => {
  const { endpoint, saved, entries } = await fixture(t);
  async function logout(token) {
    return fetch(`${endpoint}/logout`, { method: 'POST', body: new URLSearchParams({ csrf: token }) });
  }
  assert.equal((await logout('other-session')).status, 403);
  assert.equal((await logout(csrf)).status, 204);
  assert.equal(saved.length, 0);
  assert.deepEqual(entries.map(({ operation, code }) => [operation, code]), [['sign_out', 'admin_csrf_mismatch']]);
});
