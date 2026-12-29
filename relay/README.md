# iMessage MCP Relay

Run one shared MCP connection in Open WebUI. Each user connects through Duo SSO. The relay looks up that Duo account and calls its assigned Mac using the Mac’s existing MCP URL and bearer token.

The relay is a separate Node service. It keeps user assignments, encrypted backend credentials, and OAuth state in PostgreSQL so a replacement allocation can pick up where the previous one left off. It passes MCP request and response bodies through without retaining them. The Mac controls archive access and the configured privacy mode.

## Configure

Run on Node 24.16+ or use [the Nomad job and Variables JSON](deploy/README.md). Give the relay a PostgreSQL database with a role that can create its tables. Set these values in your environment or secret store.

| Variable | Value |
|---|---|
| `PUBLIC_BASE_URL` | The HTTPS origin users and Open WebUI will reach, such as `https://relay.example.net`. The TLS proxy must preserve its Host header. |
| `DATABASE_URL` | PostgreSQL connection URL. Defaults to `sslmode=no-verify` for a private database with a self-signed certificate. An explicit `sslmode` takes precedence. |
| `STATE_ENCRYPTION_KEY` | Base64-encoded 32-byte secret used to protect saved backend tokens, OAuth state, and session cookies. Generate once with `openssl rand -base64 32` and reuse it on every allocation. |
| `ADMIN_EMAILS` | Comma-separated Duo directory email addresses for relay admins. |
| `DUO_OIDC_ISSUER` | Issuer or Discovery URL from your Duo Generic OIDC Relying Party metadata. |
| `DUO_CLIENT_ID` | Duo application client ID. |
| `DUO_CLIENT_SECRET` | Duo application client secret. |
| `OPEN_WEBUI_CLIENT_ID` | Client ID you choose for the shared Open WebUI connection. |
| `OPEN_WEBUI_CLIENT_SECRET` | Random shared client secret, at least 32 bytes. Generate a fresh value with `openssl rand -hex 32`. Enter it in Open WebUI and the relay secret store. |
| `OPEN_WEBUI_REDIRECT_URI` | Exact Open WebUI callback URL. See below. |
| `HOST`, `PORT` | Local listener. Defaults to `127.0.0.1:3000`. |

1. In Duo, create a [Generic OIDC Relying Party](https://duo.com/docs/sso-oidc-generic). Register `<relay origin>/oauth/duo/callback` as the sign-in redirect URI. Enable the authorization code grant, PKCE S256 and the `openid` and `email` scopes. Use a managed directory email attribute and apply the desired Duo MFA policy.
2. Start the relay with `npm ci && npm start` from this directory. Sign in at `<relay origin>/admin` through Duo. Add a user by Duo email, then enter their Mac’s `/mcp` URL and bearer token when ready. See [the Mac setup](../docs/private-http-service.md) for the backend listener and allowed Host.
3. In [Open WebUI’s MCP server settings](https://docs.openwebui.com/features/tools/mcp/#set-up-oauth-21), add one MCP server using the relay’s `/mcp` URL. Use [Open WebUI 0.9.0](https://github.com/open-webui/open-webui/releases/tag/v0.9.0) or later for per-user static-client tokens in chat. Choose **OAuth 2.1 (Static)**. Use the relay client ID and secret and leave **OAuth Server URL** empty so discovery starts from the MCP URL. For connection ID `imessage` on `https://chat.example.net`, set `OPEN_WEBUI_REDIRECT_URI` to `https://chat.example.net/oauth/clients/mcp:imessage/callback`. Register Client, then Save.
4. Each assigned user connects in Open WebUI, completes Duo sign-in, and runs a read-only tool such as `server_status` to confirm their connection. The first successful connection binds their invited email to the Duo issuer and subject. Disabling or unlinking them in the admin page revokes their relay grant.

## Audio transcription

To enable transcription, set the endpoint, model, and one token source in the relay process environment and restart it. For Nomad, see the [deployment setup](deploy/README.md#audio-transcription).

| Variable | Value |
| --- | --- |
| `TRANSCRIPTION_URL` | Full OpenAI-compatible endpoint, such as `https://transcription.example/v1/audio/transcriptions` |
| `TRANSCRIPTION_MODEL` | Model to send to the provider, such as `whisper-large-v3-turbo-asr-8bit` |
| `TRANSCRIPTION_TOKEN` | Provider's bearer token without the `Bearer` prefix |
| `TRANSCRIPTION_TOKEN_FILE` | Alternative to the raw token. Point to a `0600` regular file owned by the relay service account. |

Use HTTPS or send HTTP over an encrypted private network to protect the voice recording and bearer token in transit.

Send an authenticated `POST /mcp/attachment` to the relay with `attachment_id` and `"variant": "transcript"`. The assigned Mac must serve the live archive in full privacy mode. The relay streams the original audio or a converted WAV to the provider as multipart form data and returns JSON with a `text` field. Open WebUI attaches the original audio and passes the transcript to the chat model in the tool result. The relay keeps no copy of the audio or transcript. Uploads are limited to 25,000,000 bytes and responses to 16 KiB. The provider request has a 45-second timeout within the relay's 60-second total deadline.

## Operate

- Give the relay network access to the existing Macs and let the intended users and Open WebUI reach its HTTPS endpoint. Limit access to trusted clients. Exclude query strings for `/authorize`, `/oauth/duo/callback`, and `/a/` download routes from reverse-proxy access logs. They can contain credentials.
- In `/admin`, expand a user to edit their assignment. Enter the HTTP or HTTPS URL and bearer token there. The relay connects to self-signed HTTPS backends and logs a warning for plain HTTP or an untrusted certificate. Leave the token field empty to keep the saved token for the same URL. To move to a different URL, enter its token. To remove the backend, clear the URL and save. Users with no backend cannot access MCP.
- The admin **Users** tab shows the last `server_status` check for each assigned Mac. The relay checks at startup, every 15 minutes, and after an admin saves an assignment. Expand a user to see the running MCP version, keyword index coverage and RAM, and semantic index metrics when the Mac reports them. The relay uses the Mac’s configured privacy mode and keeps only the status fields it displays.
- The app writes normal JSON activity to stdout and warnings and failures to stderr. Error entries identify the failed operation, explain the cause, and include a safe HTTP, OAuth, or PostgreSQL code when available. Request diagnostics can include timing, status, and an opaque account ID. Logs exclude emails, request and response bodies, URLs, and credentials.
- The admin **Logs** tab shows up to 100 recent requests, sign-ins, and relay errors. It totals the message records and complete images returned in those events. The relay keeps this activity in PostgreSQL across restarts. Entries can show the account email, timestamp, result, HTTP status, duration, and transport warnings. They exclude backend URLs, credentials, and message content.
- The admin **Attachments** tab shows issued download links by owner and attachment ID, with their expiry and file size when available. **Extend 90 days** adds time to the same link, up to 180 days from when the relay issued it. **Revoke** blocks later downloads and attempts to resume them.
- Keep the same PostgreSQL database and encryption key across updates and reschedules. Back up the database and keep the key in your secret store so the backup can be restored.
- The authenticated `POST /mcp/attachment` endpoint accepts an `attachment_id` and a `variant` of `original`, `preview` for JPEG, or `audio-preview` for WAV. The relay streams files under 150 MB from the signed-in user’s assigned Mac. WAV previews have a 32 MiB limit. For larger originals up to 5 GB, authenticated `POST /mcp/attachment-link` takes the attachment ID, checks the file on the Mac, and returns a 90-day download URL. The relay checks the account, Mac assignment, and grant revocation status each time the URL is opened. The link can outlive normal Open WebUI sign-in expiry. PostgreSQL holds the link metadata and key hash. Logs hold the outcome and account, without URLs, keys, or file data.
- Use the [attachment tool and reply filter](open-webui/README.md) to show photos, play and transcribe audio, and download originals in stock Open WebUI.

Run `npm test` from this directory on your Mac before pushing. Set `TEST_DATABASE_URL` to a disposable PostgreSQL database to include the database and cross-allocation tests. The tests use synthetic users and backends.

Pushes to `main` that change the relay build and publish its `linux/amd64` and `linux/arm64` image to `ghcr.io/francisschmaltz/imessage-relay`.
