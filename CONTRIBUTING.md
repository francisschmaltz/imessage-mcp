# Contributing

Use synthetic data only. Do not attach or commit Messages databases, WAL files, AddressBook data, attachments, message text, names, handles, group titles, URLs, filenames, tokens, home-directory paths, or screenshots from a real archive.

## Changes

1. Start from `main` and keep one focused change per commit.
2. Extend the synthetic fixtures in `tests/fixture.ts`; never use a real database in an automated test.
3. Run `npm ci` and `npm run verify` (typecheck, unit tests, the end-to-end suite, audit, pack). Before a release the maintainer runs `npm run preflight`, which adds the performance gates, the desktop bundle, and the read-only live parity check against a real archive.
4. Describe the user-facing behavior and the synthetic coverage in the pull request.

imessage-mcp is read-only. Sending or changing messages or contacts, public HTTP exposure, and fixtures built from real data are out of scope.

## Packed artifact verification

After building, run `npm pack` and `npm run test:package -- <generated.tgz>` to install the exact npm artifact in a clean temporary directory and run the synthetic stdio/HTTP protocol suite against it. The release workflow does this before publishing; repository-only tests cannot prove that all runtime files are packaged. Set `IMESSAGE_E2E_REQUIRE_BUNDLE=1` after `npm run build:mcpb` to require the desktop artifact checks too.

Set `IMESSAGE_E2E_OLD_NODE_BINARY` to an absolute Node 22 executable path to require the runtime-floor rejection check. An invalid explicit path or a binary that is not Node 22 fails the check.

## Desktop bundle signing

Claude Desktop marks an extension as signed only when its certificate passes the operating system's code-signing trust check, so a self-signed certificate still installs as unsigned. The release workflow signs `imessage-mcp.mcpb` with an Apple Developer ID Application certificate when these repository secrets exist, and fails the release if the result does not verify as trusted. Without them, releases ship unsigned as before.

1. In the Apple Developer Program, create a Developer ID Application certificate (Xcode, Settings, Accounts, Manage Certificates) and export it with its private key from Keychain Access as a `.p12`.
2. Convert it in a private directory. `openssl` prompts for the export password, so it never lands in shell history. Add `-legacy` if OpenSSL rejects the Keychain export.

```sh
openssl pkcs12 -in developer-id.p12 -clcerts -nokeys -out cert.pem
openssl pkcs12 -in developer-id.p12 -nocerts -nodes -out key.pem
curl -fsSL https://www.apple.com/certificateauthority/DeveloperIDG2CA.cer | openssl x509 -inform der -out intermediate.pem
```

3. Store the three files as secrets from stdin, then delete the local copies.

```sh
gh secret set MCPB_SIGNING_CERT --repo anipottsbuilds/imessage-mcp < cert.pem
gh secret set MCPB_SIGNING_KEY --repo anipottsbuilds/imessage-mcp < key.pem
gh secret set MCPB_SIGNING_INTERMEDIATE --repo anipottsbuilds/imessage-mcp < intermediate.pem
rm -P key.pem developer-id.p12
```

The next tagged release signs the bundle. To check a signature locally, point `MCPB_SIGNING_CERT_FILE`, `MCPB_SIGNING_KEY_FILE`, and `MCPB_SIGNING_INTERMEDIATE_FILE` at the PEM files and run `npm run build:mcpb && npm run sign:mcpb`.

## Compatibility reports

Open a bug report with the exact package version, macOS version, Node version, Mac architecture, source mode (`live` or `copy`), service family, transport, privacy ceiling, Contacts mode, tool name, stable error reason, and sanitized timing. Include the relevant `doctor --contacts none --privacy aggregate --json` check names and pass/warn/fail states, not private values.

Provide the smallest synthetic reproduction you can. If a schema capability differs, list only table and column names needed to explain it. Never upload a database, attributed-body blob, contact record, client configuration, screenshot, or raw tool result. Report security issues privately through [SECURITY.md](SECURITY.md).
