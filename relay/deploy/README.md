# Nomad deployment

The [publish workflow](../../.github/workflows/relay-container.yml) builds and publishes `ghcr.io/francisschmaltz/imessage-relay:latest` when relay files change on `main`. The Nomad job pulls it directly.

GHCR creates a new package as private. After the first publish, set the package visibility to **Public** for anonymous pulls from Nomad. [GitHub package visibility docs](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility#configuring-visibility-of-packages-for-your-personal-account)

Set `public_hostname` and `PUBLIC_BASE_URL` directly in the job. Use the same hostname in both and include `https://` in `PUBLIC_BASE_URL`. The relay accepts the public Host and the Nomad service name `imessage-relay`. OAuth URLs always use `PUBLIC_BASE_URL`. Use the existing private ingress reachable by Open WebUI and the users' browsers and restrict the allocation port to trusted clients. Keep ingress logs free of query strings, authorization headers, cookies, and request and response bodies.

Create a dedicated PostgreSQL database for the relay. Give its role permission to create tables and indexes in its schema. The relay initializes the schema on startup. Keep `STATE_ENCRYPTION_KEY` stable across allocations so they can read the encrypted database state.

Set these items in a Nomad Variable at `nomad/jobs/imessage-relay` in the job's namespace. Replace the example values through Nomad Variables.

| Item | Value |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection URL. Use the password PostgreSQL already expects. Percent-encode reserved characters in the password portion and put `?sslmode=no-verify` after the database name. |
| `STATE_ENCRYPTION_KEY` | Reuse the original key for an initialized relay database. For a new database, run `openssl rand -base64 32` and paste the resulting string. |
| `ADMIN_EMAILS` | Comma-separated Duo account emails for relay admins |
| `DUO_OIDC_ISSUER` | Copy the HTTPS Issuer or Discovery URL from the Metadata tab of the Duo Generic OIDC application. Enter the client ID separately. |
| `DUO_CLIENT_ID` | Duo client ID |
| `DUO_CLIENT_SECRET` | Duo client secret |
| `OPEN_WEBUI_CLIENT_ID` | Client ID configured in Open WebUI |
| `OPEN_WEBUI_CLIENT_SECRET` | Client secret of at least 32 bytes configured in Open WebUI |
| `OPEN_WEBUI_REDIRECT_URI` | Exact Open WebUI callback URL |
| `TRANSCRIPTION_URL` | Full OpenAI-compatible transcription endpoint |
| `TRANSCRIPTION_MODEL` | Model name configured by the transcription provider |
| `TRANSCRIPTION_TOKEN` | Transcription provider's token without the `Bearer` prefix |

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
    "OPEN_WEBUI_REDIRECT_URI": "https://webui.example.net/oauth/clients/mcp:imessage-relay/callback",
    "TRANSCRIPTION_URL": "https://transcription.example/v1/audio/transcriptions",
    "TRANSCRIPTION_MODEL": "whisper-large-v3-turbo-asr-8bit",
    "TRANSCRIPTION_TOKEN": "REPLACE_ME"
  }
}
```

In `DATABASE_URL`, a password such as `a/b+c==` is written as `a%2Fb%2Bc%3D%3D` between the username and `@host`. PostgreSQL still receives the original password.

In Duo, enable the authorization code grant, PKCE S256, and the `openid` and `email` scopes. Add `<relay origin>/oauth/duo/callback` to Sign-In Redirect URLs. Follow the [relay setup instructions](../README.md) for Open WebUI. Restrict access to Nomad Variables and keep their values out of the job file and Git.

Enter each Mac's MCP URL and bearer token once on the relay's admin page. The relay connects to HTTP and self-signed HTTPS backends over the private network and logs a warning when it uses either. The token is write-only.

## Audio transcription

This job template requires `TRANSCRIPTION_URL`, `TRANSCRIPTION_MODEL`, and `TRANSCRIPTION_TOKEN` in the same `nomad/jobs/imessage-relay` Variable before submission. The template passes them to the relay through its private environment. See the [relay transcription settings](../README.md#audio-transcription) for the values.

## Deploy

Wait for the image publish for your commit to succeed. Set the relay hostname in the job file, then render and submit the job.

```sh
nomad job run -output relay/deploy/imessage-relay.nomad.hcl
nomad job run relay/deploy/imessage-relay.nomad.hcl
```

The Docker task pulls the configured image when an allocation starts. To roll out a new image with an otherwise identical job spec, set `image` to the published `ghcr.io/francisschmaltz/imessage-relay:sha-<full-commit-sha>` tag before submitting the job.

Check the new allocation for a healthy `/healthz` check and a `startup` event with `result: ready` on stdout. If it fails to start, use that allocation’s relay stderr. Startup failures identify the exact step and include a reason and an upstream status or error code when available.
