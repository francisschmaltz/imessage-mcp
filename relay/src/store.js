import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { errors } from "oidc-provider";
import { ACTIVITY_LIMIT } from "./activity.js";
import { ATTACHMENT_LINK_KIND, ATTACHMENT_LINK_TTL_SECONDS } from "./attachment-links.js";
import { normalizeEmail } from "./config.js";
import { sanitizeHostError, sanitizeHostStatus } from "./host-status.js";

const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const ATTACHMENT_LINK_PAGE_SIZE = 50;
const attachmentAdminId = /^[a-f0-9]{64}$/;
const attachmentPeriod = `interval '${ATTACHMENT_LINK_TTL_SECONDS} seconds'`;
const attachmentMaxPeriod = `interval '${ATTACHMENT_LINK_TTL_SECONDS * 2} seconds'`;
// Previously issued download links had a fixed 90-day lifetime.
const attachmentIssuedAt = `COALESCE(attachment_issued_at, expires_at - ${attachmentPeriod})`;
const attachmentGrantOpen = `(grant_record.expires_at IS NULL OR grant_record.expires_at > clock_timestamp()
  OR grant_record.attachment_links_until > clock_timestamp())`;
const GRANT_MODELS = new Set([
  "AccessToken", "AuthorizationCode", "RefreshToken", "DeviceCode",
  "BackchannelAuthenticationRequest", "PreAuthorizedCode",
]);

async function transaction(pool, action) {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query("BEGIN");
    const result = await action(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

function contextBytes(context) {
  return Buffer.from(JSON.stringify(context));
}

export async function openStore(pool, stateKey) {
  if (!Buffer.isBuffer(stateKey) || stateKey.length !== 32) {
    throw new Error("The relay state key must be 32 bytes.");
  }
  const encryptionKey = Buffer.from(hkdfSync("sha256", stateKey, "", "relay postgres encryption v1", 32));
  const indexKey = Buffer.from(hkdfSync("sha256", stateKey, "", "relay postgres indexes v1", 32));

  // Bind each encrypted value to its record and purpose.
  function seal(value, context) {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", encryptionKey, nonce);
    cipher.setAAD(contextBytes(context));
    const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), data]);
  }

  function unseal(bytes, context) {
    const tagEnd = NONCE_BYTES + TAG_BYTES;
    const decipher = createDecipheriv("aes-256-gcm", encryptionKey, bytes.subarray(0, NONCE_BYTES));
    decipher.setAAD(contextBytes(context));
    decipher.setAuthTag(bytes.subarray(NONCE_BYTES, tagEnd));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(tagEnd)), decipher.final()]).toString("utf8"));
  }

  function index(kind, value) {
    if (typeof value !== "string" || !value) return null;
    return createHmac("sha256", indexKey).update(contextBytes([kind, value])).digest("hex");
  }

  try {
    await transaction(pool, async (client) => {
      // Overlapping allocations can start together. Serialize schema and key initialization.
      await client.query("SELECT pg_advisory_xact_lock(739797010543131979)");
      await client.query(`
        CREATE TABLE IF NOT EXISTS relay_metadata (
          name text PRIMARY KEY,
          value bytea NOT NULL
        );
        CREATE TABLE IF NOT EXISTS relay_users (
          id text PRIMARY KEY,
          email text UNIQUE NOT NULL,
          enabled boolean NOT NULL DEFAULT false,
          backend_url text,
          backend_secret bytea,
          issuer text,
          subject text,
          CONSTRAINT relay_users_identity UNIQUE (issuer, subject),
          CHECK ((issuer IS NULL) = (subject IS NULL)),
          CHECK ((backend_url IS NULL) = (backend_secret IS NULL))
        );
        ALTER TABLE relay_users
          ADD COLUMN IF NOT EXISTS host_status jsonb,
          ADD COLUMN IF NOT EXISTS host_status_route bytea,
          ADD COLUMN IF NOT EXISTS host_status_attempt bigint;
        CREATE SEQUENCE IF NOT EXISTS relay_host_check_attempt_seq;
        CREATE TABLE IF NOT EXISTS relay_oauth_records (
          model text NOT NULL,
          id text NOT NULL,
          payload bytea NOT NULL,
          expires_at timestamptz,
          updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
          uid text,
          user_code text,
          grant_id text,
          account text,
          consumed bigint,
          PRIMARY KEY (model, id)
        );
        ALTER TABLE relay_oauth_records
          ADD COLUMN IF NOT EXISTS attachment_generation text NOT NULL DEFAULT '',
          ADD COLUMN IF NOT EXISTS attachment_links_until timestamptz;
        CREATE INDEX IF NOT EXISTS relay_oauth_uid ON relay_oauth_records (model, uid) WHERE uid IS NOT NULL;
        CREATE INDEX IF NOT EXISTS relay_oauth_user_code ON relay_oauth_records (model, user_code) WHERE user_code IS NOT NULL;
        CREATE INDEX IF NOT EXISTS relay_oauth_grant ON relay_oauth_records (grant_id) WHERE grant_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS relay_oauth_account ON relay_oauth_records (account) WHERE account IS NOT NULL;
        CREATE INDEX IF NOT EXISTS relay_oauth_expiration ON relay_oauth_records (expires_at) WHERE expires_at IS NOT NULL;
        CREATE TABLE IF NOT EXISTS relay_transient_records (
          kind text NOT NULL,
          id text NOT NULL,
          payload bytea NOT NULL,
          expires_at timestamptz NOT NULL,
          PRIMARY KEY (kind, id)
        );
        ALTER TABLE relay_transient_records ADD COLUMN IF NOT EXISTS attachment_issued_at timestamptz;
        CREATE INDEX IF NOT EXISTS relay_transient_expiration ON relay_transient_records (expires_at);
        CREATE SEQUENCE IF NOT EXISTS relay_activity_id_seq;
        CREATE TABLE IF NOT EXISTS relay_activity (
          slot integer PRIMARY KEY CHECK (slot >= 0 AND slot < ${ACTIVITY_LIMIT}),
          id bigint NOT NULL,
          occurred_at timestamptz NOT NULL,
          event text NOT NULL,
          result text NOT NULL,
          warning text,
          status integer,
          duration_ms integer
        );
        ALTER TABLE relay_activity
          ADD COLUMN IF NOT EXISTS account_id text,
          ADD COLUMN IF NOT EXISTS account_activity_id bigint,
          ADD COLUMN IF NOT EXISTS messages_returned integer,
          ADD COLUMN IF NOT EXISTS images_returned integer,
          ADD COLUMN IF NOT EXISTS usage_activity_id bigint,
          ADD COLUMN IF NOT EXISTS upstream_code text,
          ADD COLUMN IF NOT EXISTS upstream_status integer,
          ADD COLUMN IF NOT EXISTS upstream_activity_id bigint;
      `);
      await client.query(
        "INSERT INTO relay_metadata VALUES ('key_check', $1) ON CONFLICT DO NOTHING",
        [seal(true, ["key_check"])],
      );
      const { rows: [keyCheck] } = await client.query("SELECT value FROM relay_metadata WHERE name = 'key_check'");
      try {
        if (unseal(keyCheck.value, ["key_check"]) !== true) throw new Error();
      } catch {
        throw Object.assign(new Error("The relay state key does not match this database."), {
          code: "DATABASE_STATE_KEY_MISMATCH",
        });
      }
    });
  } catch (error) {
    encryptionKey.fill(0);
    indexKey.fill(0);
    throw error;
  }

  async function listUsers() {
    const { rows } = await pool.query(`
      SELECT id, email, enabled, backend_url, backend_secret IS NOT NULL AS has_backend_token, host_status_attempt,
        CASE WHEN host_status_route = sha256(backend_secret) THEN host_status END AS host_status
      FROM relay_users ORDER BY email
    `);
    return rows.map(({ id, email, enabled, backend_url, has_backend_token, host_status, host_status_attempt }) => {
      const user = { email, enabled, backendUrl: backend_url, hasBackendToken: has_backend_token };
      if (!host_status) return user;
      const { sealedError, ...hostStatus } = host_status;
      if (typeof sealedError === "string") {
        try {
          hostStatus.error = unseal(Buffer.from(sealedError, "base64"), ["host_status_error", id, backend_url, String(host_status_attempt)]);
        } catch {
          // A damaged or mismatched detail should not prevent listing users.
        }
      }
      return { ...user, hostStatus };
    });
  }

  async function listHostChecks() {
    const { rows } = await pool.query(`
      SELECT email FROM relay_users WHERE backend_url IS NOT NULL ORDER BY email
    `);
    return rows.map(({ email }) => email);
  }

  async function getHostCheck(email) {
    const { rows: [row] } = await pool.query(`
      SELECT id, backend_url, backend_secret, sha256(backend_secret) AS route,
        nextval('relay_host_check_attempt_seq') AS attempt
      FROM relay_users WHERE email = $1 AND backend_url IS NOT NULL
    `, [normalizeEmail(email)]);
    if (!row) return undefined;
    return {
      id: row.id, url: row.backend_url, route: row.route, attempt: row.attempt,
      token: unseal(row.backend_secret, ["backend", row.id, row.backend_url]),
    };
  }

  async function recordHostStatus({ id, url, route, attempt, token }, status) {
    const summary = sanitizeHostStatus(status);
    const error = summary.state === "online" ? undefined : sanitizeHostError(status?.error, token);
    if (error !== undefined) {
      summary.sealedError = seal(error, ["host_status_error", id, url, String(attempt)]).toString("base64");
    }
    // The ciphertext changes when a route moves or credentials rotate. Only a newer check may replace it.
    const { rowCount } = await pool.query(`
      UPDATE relay_users SET
        host_status = $1::jsonb || jsonb_build_object('checkedAt', clock_timestamp()),
        host_status_route = $2, host_status_attempt = $3
      WHERE id = $4 AND backend_url = $5 AND sha256(backend_secret) = $2
        AND (host_status_attempt IS NULL OR host_status_attempt < $3)
    `, [summary, route, attempt, id, url]);
    return rowCount === 1;
  }

  async function ensureUser(client, email) {
    await client.query("INSERT INTO relay_users (id, email) VALUES ($1, $2) ON CONFLICT (email) DO NOTHING", [randomUUID(), email]);
  }

  async function saveUser({ email, enabled, backendUrl = null, backendToken }) {
    const address = normalizeEmail(email);
    if (!address || typeof enabled !== "boolean") throw new Error("Enter an email and account status.");
    await transaction(pool, async (client) => {
      await ensureUser(client, address);
      const { rows: [existing] } = await client.query(
        "SELECT id, backend_url, backend_secret FROM relay_users WHERE email = $1 FOR UPDATE", [address],
      );
      const { id } = existing;
      let credential = null;
      if (backendUrl !== null) {
        if (typeof backendUrl !== "string" || !backendUrl) throw new Error("Enter a backend URL.");
        if (backendToken) {
          if (typeof backendToken !== "string") throw new Error("Enter a backend bearer token.");
          credential = seal(backendToken, ["backend", id, backendUrl]);
        } else {
          if (existing.backend_url !== backendUrl || !existing.backend_secret) {
            throw new Error("Enter a bearer token when linking or moving a backend.");
          }
          credential = existing.backend_secret;
        }
      }

      await client.query(`
        UPDATE relay_users SET enabled = $1, backend_url = $2, backend_secret = $3
        WHERE id = $4
      `, [enabled, backendUrl, credential, id]);

      if (!enabled || existing.backend_url !== backendUrl) {
        await client.query(`
          DELETE FROM relay_oauth_records WHERE account = $1 OR grant_id IN (
            SELECT id FROM relay_oauth_records WHERE model = 'Grant' AND account = $1
          )
        `, [index("account", id)]);
      }
    });
  }

  async function bindIdentity({ email, issuer, subject }, { admin = false, onDenied } = {}) {
    function deny(code) {
      onDenied?.(code);
      return undefined;
    }
    const address = normalizeEmail(email);
    if (!address || typeof issuer !== "string" || !issuer || typeof subject !== "string" || !subject) {
      return deny("duo_identity_invalid");
    }

    try {
      return await transaction(pool, async (client) => {
        if (admin) await ensureUser(client, address);
        const { rows: [existing] } = await client.query(
          "SELECT id, email, enabled, backend_url, issuer, subject FROM relay_users WHERE email = $1 FOR UPDATE", [address],
        );
        if (!existing) return deny("account_not_invited");
        if (!admin && !existing.enabled) return deny("account_disabled");
        if (!admin && !existing.backend_url) return deny("account_backend_missing");
        if (existing.issuer && (existing.issuer !== issuer || existing.subject !== subject)) {
          return deny("duo_identity_changed");
        }
        if (!existing.issuer) {
          await client.query("UPDATE relay_users SET issuer = $1, subject = $2 WHERE id = $3", [issuer, subject, existing.id]);
        }
        return { id: existing.id, email: existing.email };
      });
    } catch (error) {
      if (error.code === "23505" && error.constraint === "relay_users_identity") return deny("duo_identity_already_linked");
      throw error;
    }
  }

  async function findUser(id) {
    const { rows: [row] } = await pool.query(
      "SELECT id, email, enabled, backend_url FROM relay_users WHERE id = $1", [id],
    );
    return row && { id: row.id, email: row.email, enabled: row.enabled, backendUrl: row.backend_url };
  }

  function backendFor(row) {
    return { url: row.backend_url, token: unseal(row.backend_secret, ["backend", row.id, row.backend_url]) };
  }

  function attachmentAssignment(row) {
    return index("attachment assignment", JSON.stringify([
      row.issuer, row.subject, row.backend_url, row.backend_secret.toString("hex"),
    ]));
  }

  function matchesAttachmentAssignment(row, binding) {
    return Boolean(row?.enabled && row.issuer && row.backend_url && row.backend_secret &&
      attachmentAssignment(row) === binding?.assignment);
  }

  async function findBackend(id, bearer, onDenied, { attachmentLink = false } = {}) {
    const token = index("AccessToken", bearer);
    if (bearer !== undefined && !token) return undefined;
    const { rows: [row] } = await pool.query(`
      SELECT users.id, users.enabled, users.backend_url, users.backend_secret, users.issuer, users.subject,
        access_grant.grant_id, access_grant.attachment_generation
      FROM relay_users AS users
      LEFT JOIN (
        SELECT grant_record.id AS grant_id, grant_record.attachment_generation
        FROM relay_oauth_records AS token
        JOIN relay_oauth_records AS grant_record ON grant_record.model = 'Grant'
          AND grant_record.id = token.grant_id AND grant_record.account = token.account
          AND (grant_record.expires_at IS NULL OR grant_record.expires_at > clock_timestamp())
        WHERE token.model = 'AccessToken' AND token.id = $2 AND token.account = $3
          AND (token.expires_at IS NULL OR token.expires_at > clock_timestamp())
      ) AS access_grant ON true
      WHERE users.id = $1
    `, [id, token, index("account", id)]);
    const denial = !row ? "account_not_invited" : !row.enabled ? "account_disabled"
      : !row.backend_url ? "account_backend_missing"
      : (token && !row.grant_id) || (attachmentLink && (!row.grant_id || !row.issuer)) ? "mcp_grant_inactive" : undefined;
    if (denial) {
      onDenied?.(denial);
      return undefined;
    }
    const backend = backendFor(row);
    if (attachmentLink) {
      backend.attachmentBinding = {
        grant: row.grant_id, generation: row.attachment_generation, assignment: attachmentAssignment(row),
      };
    }
    return backend;
  }

  async function findAttachmentBackend(id, binding) {
    if (!binding || typeof binding.grant !== "string" || typeof binding.generation !== "string"
      || typeof binding.assignment !== "string") return undefined;
    const { rows: [row] } = await pool.query(`
      SELECT id, enabled, backend_url, backend_secret, issuer, subject
      FROM relay_users WHERE id = $1 AND enabled AND backend_url IS NOT NULL AND issuer IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM relay_oauth_records AS grant_record
          WHERE model = 'Grant' AND id = $2 AND attachment_generation = $3 AND account = $4
            AND ${attachmentGrantOpen}
        )
    `, [id, binding.grant, binding.generation, index("account", id)]);
    return matchesAttachmentAssignment(row, binding) ? backendFor(row) : undefined;
  }

  function oauthPayload(record) {
    if (!record) return undefined;
    const value = unseal(record.payload, ["oauth", record.model, record.id]);
    if (record.consumed !== null) value.consumed = Number(record.consumed);
    return value;
  }

  async function activeAccount(client, accountId, grant, account) {
    const { rows: [user] } = await client.query(
      "SELECT id FROM relay_users WHERE id = $1 AND enabled AND backend_url IS NOT NULL FOR SHARE", [accountId],
    );
    if (!user) throw new errors.InvalidGrant("The account no longer has a backend.");
    if (grant) {
      const { rows: [record] } = await client.query(`
        SELECT id FROM relay_oauth_records
        WHERE model = 'Grant' AND id = $1 AND account = $2
          AND (expires_at IS NULL OR expires_at > clock_timestamp())
        FOR SHARE
      `, [grant, account]);
      if (!record) throw new errors.InvalidGrant("The grant is no longer usable.");
    }
  }

  const adapter = (model) => ({
    async upsert(id, payload, expiresIn) {
      const key = index(model, id);
      const lifetime = Number.isFinite(expiresIn) ? expiresIn : null;
      const accountId = payload.accountId ?? payload.session?.accountId;
      const account = index("account", accountId);
      const grant = GRANT_MODELS.has(model) ? index("Grant", payload.grantId) : null;
      const generation = model === "Grant" ? randomUUID() : "";

      const write = (client) => client.query(`
        INSERT INTO relay_oauth_records (model, id, payload, expires_at, uid, user_code, grant_id, account, attachment_generation)
          VALUES ($1, $2, $3, clock_timestamp() + $4::double precision * interval '1 second', $5, $6, $7, $8, $9)
        ON CONFLICT (model, id) DO UPDATE SET payload = excluded.payload, expires_at = excluded.expires_at,
          updated_at = excluded.updated_at, uid = excluded.uid, user_code = excluded.user_code,
          grant_id = excluded.grant_id, account = excluded.account, consumed = NULL
      `, [model, key, seal(payload, ["oauth", model, key]), lifetime,
        index("uid", payload.uid), index("user_code", payload.userCode), grant, account, generation]);

      // Take the same account lock as saveUser so issuance and revocation cannot race.
      if (account && (model === "Grant" || GRANT_MODELS.has(model))) {
        await transaction(pool, async (client) => {
          await activeAccount(client, accountId, grant, account);
          await write(client);
        });
      } else {
        await write(pool);
      }
    },
    async find(id) {
      const { rows: [row] } = await pool.query(`
        SELECT * FROM relay_oauth_records WHERE model = $1 AND id = $2
          AND (expires_at IS NULL OR expires_at > clock_timestamp())
      `, [model, index(model, id)]);
      return oauthPayload(row);
    },
    async findByUid(uid) {
      const { rows: [row] } = await pool.query(`
        SELECT * FROM relay_oauth_records WHERE model = $1 AND uid = $2
          AND (expires_at IS NULL OR expires_at > clock_timestamp())
        ORDER BY updated_at DESC, id LIMIT 1
      `, [model, index("uid", uid)]);
      return oauthPayload(row);
    },
    async findByUserCode(code) {
      const { rows: [row] } = await pool.query(`
        SELECT * FROM relay_oauth_records WHERE model = $1 AND user_code = $2
          AND (expires_at IS NULL OR expires_at > clock_timestamp())
        ORDER BY updated_at DESC, id LIMIT 1
      `, [model, index("user_code", code)]);
      return oauthPayload(row);
    },
    async consume(id) {
      const { rowCount } = await pool.query(`
        UPDATE relay_oauth_records SET consumed = floor(extract(epoch FROM clock_timestamp()))
        WHERE model = $1 AND id = $2 AND consumed IS NULL
          AND (expires_at IS NULL OR expires_at > clock_timestamp())
      `, [model, index(model, id)]);
      if (rowCount === 0) throw new errors.InvalidGrant("The authorization is no longer usable.");
    },
    async destroy(id) {
      await pool.query("DELETE FROM relay_oauth_records WHERE model = $1 AND id = $2", [model, index(model, id)]);
    },
    async revokeByGrantId(id) {
      // Access-token revocation can delete the token family while retaining its grant.
      await pool.query(`
        WITH invalidate_links AS (
          UPDATE relay_oauth_records SET attachment_generation = $2, attachment_links_until = NULL
          WHERE model = 'Grant' AND id = $1
        )
        DELETE FROM relay_oauth_records WHERE grant_id = $1
      `, [index("Grant", id), randomUUID()]);
    },
  });

  async function putTransient(kind, id, value, ttlSeconds) {
    if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) throw new Error("Set a positive state lifetime.");
    const key = index(`transient:${kind}`, id);
    await pool.query(`
      INSERT INTO relay_transient_records (kind, id, payload, expires_at)
      VALUES ($1, $2, $3, clock_timestamp() + $4::double precision * interval '1 second')
      ON CONFLICT (kind, id) DO UPDATE SET payload = excluded.payload, expires_at = excluded.expires_at
    `, [kind, key, seal(value, ["transient", kind, key]), ttlSeconds]);
  }

  async function putAttachmentLink(id, value, ttlSeconds) {
    if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) throw new Error("Set a positive state lifetime.");
    const kind = ATTACHMENT_LINK_KIND;
    const key = index(`transient:${kind}`, id);
    const { accountId, binding } = value;
    // Keep the grant's revocation marker for the link's lifetime without extending OAuth access.
    const { rowCount } = await pool.query(`
      WITH link_deadline AS (
        SELECT statement_timestamp() + $4::double precision * interval '1 second' AS expires_at
      ), retain_grant AS (
        UPDATE relay_oauth_records SET attachment_links_until = GREATEST(attachment_links_until, link_deadline.expires_at)
        FROM link_deadline
        WHERE model = 'Grant' AND id = $5 AND account = $6 AND attachment_generation = $7
          AND (relay_oauth_records.expires_at IS NULL OR relay_oauth_records.expires_at > clock_timestamp())
        RETURNING link_deadline.expires_at
      )
      INSERT INTO relay_transient_records (kind, id, payload, expires_at, attachment_issued_at)
      SELECT $1, $2, $3, expires_at, statement_timestamp() FROM retain_grant
      ON CONFLICT (kind, id) DO NOTHING
    `, [kind, key, seal(value, ["transient", kind, key]), ttlSeconds,
      binding.grant, index("account", accountId), binding.generation]);
    return rowCount === 1;
  }

  async function listAttachmentLinks({ before } = {}) {
    const kind = ATTACHMENT_LINK_KIND;
    if (before !== undefined && !attachmentAdminId.test(before)) return { links: [] };
    const { rows } = await pool.query(`
      SELECT id, payload, ${attachmentIssuedAt} AS "createdAt", expires_at AS "expiresAt",
        ${attachmentIssuedAt} + ${attachmentMaxPeriod} AS "maxExpiresAt"
      FROM relay_transient_records
      WHERE kind = $1 AND ($2::text IS NULL OR id < $2) AND expires_at > clock_timestamp()
      ORDER BY id DESC LIMIT $3
    `, [kind, before ?? null, ATTACHMENT_LINK_PAGE_SIZE + 1]);
    const next = rows.length > ATTACHMENT_LINK_PAGE_SIZE ? rows[ATTACHMENT_LINK_PAGE_SIZE - 1].id : undefined;
    const page = rows.slice(0, ATTACHMENT_LINK_PAGE_SIZE).map(({ payload, ...row }) => ({
      ...row, value: unseal(payload, ["transient", kind, row.id]),
    }));
    if (!page.length) return { links: [] };

    const targets = page.map(({ id, value: { accountId, binding } }) => ({
      id, account_id: accountId, account_key: index("account", accountId),
      grant_id: binding.grant, generation: binding.generation,
    }));
    const { rows: routes } = await pool.query(`
      SELECT target.id, users.email, users.enabled, users.issuer, users.subject, users.backend_url,
        users.backend_secret, grant_record.id IS NOT NULL AS grant_available
      FROM jsonb_to_recordset($1::jsonb)
        AS target(id text, account_id text, account_key text, grant_id text, generation text)
      LEFT JOIN relay_users AS users ON users.id = target.account_id
      LEFT JOIN relay_oauth_records AS grant_record ON grant_record.model = 'Grant'
        AND grant_record.id = target.grant_id AND grant_record.account = target.account_key
        AND grant_record.attachment_generation = target.generation AND ${attachmentGrantOpen}
    `, [JSON.stringify(targets)]);
    const byId = new Map(routes.map(row => [row.id, row]));
    const links = page.map(({ value, ...row }) => {
      const route = byId.get(row.id);
      return {
        ...row, email: route.email, attachmentId: value.attachmentId, size: value.size,
        active: route.grant_available && matchesAttachmentAssignment(route, value.binding),
      };
    });
    return { links, next };
  }

  async function extendAttachmentLink(id) {
    if (!attachmentAdminId.test(id)) return "unavailable";
    const kind = ATTACHMENT_LINK_KIND;
    return transaction(pool, async client => {
      const { rows: [row] } = await client.query(`
        SELECT payload
        FROM relay_transient_records
        WHERE kind = $1 AND id = $2 AND expires_at > clock_timestamp()
      `, [kind, id]);
      if (!row) return "unavailable";
      const { accountId, binding } = unseal(row.payload, ["transient", kind, id]);
      // Follow the same lock order as account edits, link issuance, and pruning.
      const { rows: [user] } = await client.query(`
        SELECT enabled, issuer, subject, backend_url, backend_secret FROM relay_users
        WHERE id = $1 FOR SHARE
      `, [accountId]);
      if (!matchesAttachmentAssignment(user, binding)) return "unavailable";
      const { rowCount: available } = await client.query(`
        SELECT 1 FROM relay_oauth_records AS grant_record
        WHERE model = 'Grant' AND id = $1 AND account = $2 AND attachment_generation = $3
          AND ${attachmentGrantOpen} FOR UPDATE
      `, [binding.grant, index("account", accountId), binding.generation]);
      if (!available) return "unavailable";
      const { rows: [link] } = await client.query(`
        SELECT expires_at < ${attachmentIssuedAt} + ${attachmentMaxPeriod} AS can_extend
        FROM relay_transient_records
        WHERE kind = $1 AND id = $2 AND payload = $3 AND expires_at > clock_timestamp() FOR UPDATE
      `, [kind, id, row.payload]);
      if (!link) return "unavailable";
      if (!link.can_extend) return "at_limit";

      const { rows: [updated] } = await client.query(`
        UPDATE relay_transient_records SET attachment_issued_at = ${attachmentIssuedAt},
          expires_at = LEAST(expires_at + ${attachmentPeriod}, ${attachmentIssuedAt} + ${attachmentMaxPeriod})
        WHERE kind = $1 AND id = $2 AND expires_at > clock_timestamp()
        RETURNING expires_at::text
      `, [kind, id]);
      if (!updated) return "unavailable";
      await client.query(`
        UPDATE relay_oauth_records
        SET attachment_links_until = GREATEST(attachment_links_until, $2::timestamptz)
        WHERE model = 'Grant' AND id = $1
      `, [binding.grant, updated.expires_at]);
      return "extended";
    });
  }

  async function revokeAttachmentLink(id) {
    if (!attachmentAdminId.test(id)) return false;
    const { rowCount } = await pool.query(`
      DELETE FROM relay_transient_records WHERE kind = $1 AND id = $2
    `, [ATTACHMENT_LINK_KIND, id]);
    return rowCount === 1;
  }

  return {
    listUsers, listHostChecks, getHostCheck, recordHostStatus,
    saveUser, bindIdentity, findUser, findBackend, findAttachmentBackend, adapter, putTransient, putAttachmentLink,
    listAttachmentLinks, extendAttachmentLink, revokeAttachmentLink,
    async appendActivity({ time, event, result, warning, status, durationMs, accountId, messagesReturned, imagesReturned,
      upstreamCode, upstreamStatus }) {
      // Reusing slots bounds the table across allocations. A delayed write can't replace a newer one.
      await pool.query(`
        WITH next_activity AS (SELECT nextval('relay_activity_id_seq') AS id)
        INSERT INTO relay_activity
          (slot, id, occurred_at, event, result, warning, status, duration_ms, account_id, account_activity_id,
           messages_returned, images_returned, usage_activity_id, upstream_code, upstream_status, upstream_activity_id)
        SELECT activity.id % ${ACTIVITY_LIMIT}, activity.id, $1, $2, $3, $4, $5, $6, users.id,
          CASE WHEN users.id IS NOT NULL THEN activity.id END, $8::integer, $9::integer, activity.id,
          $10::text, $11::integer, activity.id
        FROM next_activity AS activity LEFT JOIN relay_users AS users ON users.id = $7
        ON CONFLICT (slot) DO UPDATE SET
          id = excluded.id, occurred_at = excluded.occurred_at, event = excluded.event,
          result = excluded.result, warning = excluded.warning, status = excluded.status,
          duration_ms = excluded.duration_ms, account_id = excluded.account_id,
          account_activity_id = excluded.account_activity_id, messages_returned = excluded.messages_returned,
          images_returned = excluded.images_returned, usage_activity_id = excluded.usage_activity_id,
          upstream_code = excluded.upstream_code, upstream_status = excluded.upstream_status,
          upstream_activity_id = excluded.upstream_activity_id
        WHERE relay_activity.id < excluded.id
      `, [time, event, result, warning, status, durationMs, accountId, messagesReturned, imagesReturned, upstreamCode, upstreamStatus]);
    },
    async listActivity() {
      // An older allocation may reuse a slot without updating its attribution, counts, or upstream error.
      const { rows } = await pool.query(`
        SELECT activity.occurred_at AS time, activity.event, activity.result, activity.warning,
          activity.status, activity.duration_ms AS "durationMs", users.email,
          CASE WHEN activity.id = activity.usage_activity_id THEN activity.messages_returned END AS "messagesReturned",
          CASE WHEN activity.id = activity.usage_activity_id THEN activity.images_returned END AS "imagesReturned",
          CASE WHEN activity.id = activity.upstream_activity_id THEN activity.upstream_code END AS "upstreamCode",
          CASE WHEN activity.id = activity.upstream_activity_id THEN activity.upstream_status END AS "upstreamStatus"
        FROM relay_activity AS activity LEFT JOIN relay_users AS users
          ON users.id = activity.account_id AND activity.id = activity.account_activity_id
        ORDER BY activity.occurred_at DESC, activity.id DESC LIMIT ${ACTIVITY_LIMIT}
      `);
      return rows;
    },
    async getTransient(kind, id) {
      const key = index(`transient:${kind}`, id);
      const { rows: [row] } = await pool.query(`
        SELECT payload FROM relay_transient_records
        WHERE kind = $1 AND id = $2 AND expires_at > clock_timestamp()
      `, [kind, key]);
      return row && unseal(row.payload, ["transient", kind, key]);
    },
    async takeTransient(kind, id) {
      const key = index(`transient:${kind}`, id);
      const { rows: [row] } = await pool.query(`
        DELETE FROM relay_transient_records WHERE kind = $1 AND id = $2
          AND expires_at > clock_timestamp() RETURNING payload
      `, [kind, key]);
      return row && unseal(row.payload, ["transient", kind, key]);
    },
    async deleteTransient(kind, id) {
      await pool.query("DELETE FROM relay_transient_records WHERE kind = $1 AND id = $2", [kind, index(`transient:${kind}`, id)]);
    },
    async prune() {
      await pool.query(`
        DELETE FROM relay_oauth_records WHERE expires_at <= clock_timestamp()
          AND (attachment_links_until IS NULL OR attachment_links_until <= clock_timestamp());
        DELETE FROM relay_transient_records WHERE expires_at <= clock_timestamp();
      `);
    },
    async close() {
      try {
        await pool.end();
      } finally {
        encryptionKey.fill(0);
        indexKey.fill(0);
      }
    },
  };
}
