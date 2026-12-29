# Security

## Supported versions

| version | security support |
| --- | --- |
| 3.x | supported |
| 2.x | security fixes until 2027-03-15 |
| older | unsupported |

## Report a vulnerability

Use [GitHub private vulnerability reporting](https://github.com/anipotts/imessage-mcp/security/advisories/new). Do not put message contents, handles, contact names, database files, attachments, tokens, or screenshots in a public issue. Include the version, macOS and Node versions, transport, privacy mode, the impact, and a minimal reproduction on synthetic data.

## What the server can do

- **Read only.** `chat.db` and the AddressBook databases are opened read-only with `query_only`. There is no write statement, no AppleScript, no Messages or Contacts automation, and no tool that sends, edits, reacts, or marks anything read.
- **The boundary is Full Disk Access.** macOS decides whether the app that launched the server can read Messages. The server reads nothing that app could not read directly, and it cannot grant itself access.
- **Network.** stdio by default. Outbound requests are the optional version check at `registry.npmjs.org/imessage-mcp/latest` and downloads for the pinned public semantic model from Hugging Face. Queries and message content stay on the Mac during embedding. `IMESSAGE_UPDATE_CHECK=0` disables the version check.
- **HTTP transport.** Binds to `127.0.0.1` by default. This private fork accepts an explicit `--bind 0.0.0.0` when a private encrypted network or HTTPS provides remote access and network rules restrict reachability to the intended clients. Either bind address requires bearer authentication and checks Host and Origin before reading a request body. Request and response sizes are bounded. Public exposure and Tailscale Funnel are unsupported.

## The search index cache

The index holds decoded message text, so it is encrypted on disk:

- The file lives in `~/Library/Caches/imessage-mcp` with mode 0600 in a 0700 directory, written atomically.
- It is sealed with AES-256-GCM. A fresh salt and nonce are drawn for every write, and the whole header is authenticated.
- The key is derived with HKDF-SHA256 from the newest message in each of the most recently active conversations: their ROWIDs, guids, dates, sender ids, and direction. Those rows are read from `chat.db` each time, and the key is never stored.
- Opening the cache requires reading the current Messages database, which requires Full Disk Access. A backup or an old copy of the database lacks the newest rows. Revoking Full Disk Access also locks the cache.
- When those rows are deleted, the next start rebuilds the index. A restored index is compared with the live database before it answers, so a stale or replayed cache never returns deleted messages.
- **Limit:** with only a few active conversations, the key rests on rows a single counterparty's devices also hold. The cache protects against other local processes and stale backups, not against someone who holds that thread and can already read this file.
- `IMESSAGE_CACHE=0` keeps the index in memory. Deleting the directory is always safe.

The semantic index keeps vectors, source references, and refresh progress in a separate cache file with the same encryption and permissions. A restored checkpoint must match the archive and keyword change history. The tools verify evidence against the live conversation before returning it.

## Attachments

Tools return attachment metadata from the Messages database. In full mode that metadata can include the ID, basename, MIME type, and byte count. Redacted results omit filenames and paths.

The private HTTP service also supports authenticated attachment requests in full privacy mode with the live database. The server resolves the attachment ID in Messages, confines file access to the Mac’s Messages attachment directory, and streams files below 150 MB or originals up to 5 GB over the private download endpoint. Anyone with a valid link can download the file. A relay administrator can revoke the link or extend the initial 90-day lifetime up to 180 days from issuance. Disabling the account, changing its Mac assignment or bearer token, or revoking its OAuth grant also invalidates the link. The relay stores the file reference and a hash of the link key in encrypted database state and streams bytes without storing a copy.

Optional transcription follows the same attachment access checks. The relay sends the selected audio and a dedicated provider bearer token to the configured endpoint. Plain HTTP exposes both in transit. Use HTTPS or an encrypted private network for the provider connection.

## Untrusted content

All message text, names, handles, group titles, URLs, and filenames are archival data written by other people. The server tells clients so in its MCP instructions and marks every tool read-only. That reduces prompt-injection risk; it does not remove it. Clients should keep tool results separate from instructions and confirm any action influenced by them.

## Contacts

Names come from the AddressBook databases Contacts.app keeps under `~/Library/Application Support/AddressBook`, read under the Full Disk Access the server already needs. Contacts.framework is never called, so macOS shows no separate Contacts prompt. `--contacts none` turns names off.

## Releases

A release is a `v<version>` tag on a commit that reached protected `main` through a pull request with required checks. The release workflow verifies that tag, runs the tests, CodeQL and Gitleaks on the same revision, and publishes:

- to npm through trusted publishing, with provenance and no long-lived token;
- to the MCP Registry;
- as an immutable GitHub release, whose desktop bundle is signed with an Apple Developer ID certificate when one is configured.

Every GitHub Action is pinned to a reviewed commit.

## Pagination cursors

New page cursors are authenticated and encrypted with a process-local key so they do not reveal exact timestamps or row identifiers through redacted or aggregate results. They are opaque, not portable across server restarts; restart the traversal after `DATABASE_CHANGED`. This does not change checkpoint-backed sync cursors.
