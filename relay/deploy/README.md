# Nomad deployment

The [publish workflow](../../.github/workflows/relay-container.yml) tests and publishes `ghcr.io/francisschmaltz/imessage-relay:latest` when relay files change on `main`. The Nomad job pulls it directly.

GHCR creates a new package as private. After the first publish, set the package visibility to **Public** for anonymous pulls from Nomad. [GitHub package visibility docs](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility#configuring-visibility-of-packages-for-your-personal-account)

Set `public_hostname` and `PUBLIC_BASE_URL` directly in the job. Use the same hostname in both and include `https://` in `PUBLIC_BASE_URL`. Use the existing private ingress reachable by Open WebUI and the users' browsers, preserve the original Host header, and restrict the allocation port to trusted clients. Keep ingress logs free of query strings, authorization headers, cookies, and request and response bodies.

Create a dedicated PostgreSQL database for the relay. Give its role permission to create tables and indexes in its schema. The relay initializes the schema on startup. Keep `STATE_ENCRYPTION_KEY` stable across allocations so they can read the encrypted database state.

Set these items in a Nomad Variable at `nomad/jobs/imessage-relay` in the job's namespace. Replace the example values through Nomad Variables.

| Item | Value |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection URL. Use `sslmode=no-verify` for the private database with a self-signed certificate. |
| `STATE_ENCRYPTION_KEY` | Base64 encoding of 32 random bytes |
| `ADMIN_EMAILS` | Comma-separated Duo account emails for relay admins |
| `DUO_OIDC_ISSUER` | Duo Generic OIDC issuer |
| `DUO_CLIENT_ID` | Duo client ID |
| `DUO_CLIENT_SECRET` | Duo client secret |
| `OPEN_WEBUI_CLIENT_ID` | Client ID configured in Open WebUI |
| `OPEN_WEBUI_CLIENT_SECRET` | Client secret of at least 32 bytes configured in Open WebUI |
| `OPEN_WEBUI_REDIRECT_URI` | Exact Open WebUI callback URL |

```json
{
  "Namespace": "default",
  "Path": "nomad/jobs/imessage-relay",
  "Items": {
    "DATABASE_URL": "postgresql://imessage_relay:REPLACE_ME@postgres.example.net:5432/imessage_relay?sslmode=no-verify",
    "STATE_ENCRYPTION_KEY": "REPLACE_WITH_BASE64_OF_32_RANDOM_BYTES",
    "ADMIN_EMAILS": "admin@example.net",
    "DUO_OIDC_ISSUER": "https://duo.example.net/oidc",
    "DUO_CLIENT_ID": "REPLACE_ME",
    "DUO_CLIENT_SECRET": "REPLACE_ME",
    "OPEN_WEBUI_CLIENT_ID": "imessage-relay",
    "OPEN_WEBUI_CLIENT_SECRET": "REPLACE_WITH_AT_LEAST_32_RANDOM_BYTES",
    "OPEN_WEBUI_REDIRECT_URI": "https://webui.example.net/oauth/clients/mcp:imessage-relay/callback"
  }
}
```

Set the Duo callback to `<relay origin>/oauth/duo/callback` and follow the [relay setup instructions](../README.md) for Open WebUI. Restrict access to Nomad Variables and keep their values out of the job file and Git.

Enter each Mac's MCP URL and bearer token once on the relay's admin page. The relay connects to HTTP and self-signed HTTPS backends over the private network and logs a warning when it uses either. The token is write-only.

Render the job before submitting it with your normal deployment process.

```sh
nomad job run -output relay/deploy/imessage-relay.nomad.hcl
```
