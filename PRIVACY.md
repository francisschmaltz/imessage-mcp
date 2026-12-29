# Privacy policy

Effective 2026-09-15. This policy covers `imessage-mcp` in every form it ships: the npm package, the Claude Code plugin, and the Claude Desktop extension (`imessage-mcp.mcpb`).

imessage-mcp is open source software that reads your archive on your Mac. The author receives none of your data.

## What it reads

- **Messages history** in the Messages database on your Mac, read-only. The server uses message text, timestamps, handles (phone numbers and email addresses), conversation names, reactions, receipts, and attachment metadata for its tools. The search indexes can also read history in the background to prepare for searches.
- **Requested attachment files** when the private HTTP service is used with full privacy and the live Messages database. The relay streams them without storing a copy. When it issues a download link, the encrypted relay database holds the file reference, file size, and a hash of the link key. Links start with 90 days of access. A relay administrator can extend a link up to 180 days from issuance or revoke it early. The relay prunes expired records.
- **Contact names** from the database Contacts.app keeps on your Mac, when contact names are on (`--contacts live`, the default). They are used only to put names on handles and are never modified.

macOS Full Disk Access, granted by you to the app that runs the server, gates all of it. The server cannot grant itself access.

## How it uses that data

The privacy mode you choose (`full`, `redacted`, or `aggregate`) limits what a result can contain. Semantic search runs on your Mac and requires `full` mode. The server cannot send, edit, or delete messages.

## Where it is stored

- **Search index.** Built from your messages and cached, encrypted, in `~/Library/Caches/imessage-mcp` so the next start is fast. The key comes from your Messages database itself, so only an app that can already read your messages can open it.
- **Semantic index.** The full-privacy server stores vectors and source references in a separate encrypted checkpoint in the same cache directory. The downloaded public model files are cached separately from the vectors. The model runs locally.
- **Diagnostics.** Logs contain tool names, durations, and error codes. Queries, names, handles, paths, and message text are excluded.
- **Relay status checks.** The relay stores the latest failed status check's JSON encrypted for relay admins, after masking credentials. Relay activity logs record upstream error codes and HTTP statuses.

## Who it is shared with

- **Your MCP client and its model provider.** Results go to the app that launched the server (for example Claude, Codex, Cursor, or VS Code), which may send them to its model provider and keep them under that provider's policy. This is the purpose of the server. Use `redacted` or `aggregate` mode to limit what that app receives.
- **Your configured transcription provider.** When transcription is enabled, the private relay sends the selected audio to that provider on request. The provider's retention policy applies. Open WebUI sends the returned text to the configured chat model in a tool result. Open WebUI and the chat model provider may retain that text under their policies. See the [relay transcription setup](relay/README.md#audio-transcription).
- **The public npm registry, for version checks only.** When `server_status` or `doctor` runs, the server may request `https://registry.npmjs.org/imessage-mcp/latest` to learn the newest version number, at most about twice a day. It sends no message data, contact data, or identifiers. Like any web request, the registry sees your IP address. Set `IMESSAGE_UPDATE_CHECK=0`, or turn off "Check for updates" in Claude Desktop, to stop it.
- **Hugging Face, for model files.** Semantic search can download a pinned public model and tokenizer. The download sends no queries, message data, or contacts. The model host sees your IP address.
- **No one else.** There is no telemetry, crash reporting, advertising, or sale of data.

## Retention

The author retains nothing, because nothing is collected. The search index cache stays until you delete `~/Library/Caches/imessage-mcp` or macOS clears caches; the server rebuilds it when needed. Data returned to your MCP client is retained under that client's and its model provider's policies.

## Your choices

- Choose a stricter privacy mode, or turn contact names off, with `--privacy` and `--contacts` or in the Claude Desktop extension settings.
- Keep both indexes in memory with `IMESSAGE_CACHE=0`. This option still allows caching the public model files.
- Revoke Full Disk Access in System Settings at any time.
- Uninstall by removing the server from your client and deleting `~/Library/Caches/imessage-mcp`.

## Changes

Changes to this policy are published in this file and noted in [CHANGELOG.md](CHANGELOG.md).

## Contact

- Questions and privacy requests: [open an issue](https://github.com/anipotts/imessage-mcp/issues). Do not include message contents, handles, or contact names in a public issue.
- Security or privacy vulnerabilities: [report privately](https://github.com/anipotts/imessage-mcp/security/advisories/new).
