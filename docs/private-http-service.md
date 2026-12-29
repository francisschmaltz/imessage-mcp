# Run the private HTTP service on macOS

Use the Mac account that owns the Messages archive and a Node version supported by `package.json`. Build the fork or install its packed artifact locally. Use the absolute paths to that Node binary and the fork's `bin/imessage-mcp.js` so launchd can start it without a shell or a Node version manager.

Keep the default loopback bind if a private HTTPS proxy runs on the Mac. To use `--bind 0.0.0.0`, first restrict inbound TCP port 3000 to the intended devices on an encrypted private network, or to a private HTTPS proxy. Verify the restriction on every reachable interface. A Host allowlist checks the HTTP authority and a bearer token authenticates the caller. The network controls who can reach the listener and protects the token and message data in transit.

## Install the LaunchAgent

Set up a private directory and generate the bearer token on the Mac. Run this once as the account that owns the archive. Store the token in the client's secret store for its `Authorization: Bearer` header.

```sh
service_dir='/Users/example/Library/Application Support/imessage-mcp'
umask 077
mkdir -p "$service_dir" /Users/example/Library/LaunchAgents
(set -C && /usr/bin/openssl rand -hex 32 > "$service_dir/token")
```

The token file must be owned by the service account with permissions `0600`. Save this plist as `/Users/example/Library/LaunchAgents/local.imessage-mcp.plist` and replace the sample account, paths, and hostname. If the client sends an Origin header, add its hostname to `IMESSAGE_ALLOWED_ORIGINS` as shown. Use the hostname that actually appears in each HTTP header, with no scheme or port.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>local.imessage-mcp</string>
  <key>ProgramArguments</key>
  <array>
    <string>/absolute/path/to/node</string>
    <string>/absolute/path/to/imessage-mcp/bin/imessage-mcp.js</string>
    <string>--transport</string><string>http</string>
    <string>--bind</string><string>0.0.0.0</string>
    <string>--port</string><string>3000</string>
    <string>--privacy</string><string>full</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>IMESSAGE_API_TOKEN_FILE</key>
    <string>/Users/example/Library/Application Support/imessage-mcp/token</string>
    <key>IMESSAGE_ALLOWED_HOSTS</key>
    <string>mini.example</string>
    <key>IMESSAGE_ALLOWED_ORIGINS</key>
    <string>mini.example,client.example</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>StandardErrorPath</key>
  <string>/Users/example/Library/Application Support/imessage-mcp/service.log</string>
</dict>
</plist>
```

`--privacy full` gives an authenticated client access to message text, attachment metadata, and requested attachment files from the live archive. Use it only with clients you trust with the archive. HTTP defaults to `redacted` if you remove the `--privacy full` arguments.

Grant Full Disk Access in System Settings to the launcher the agent actually runs. With the example plist, that is the Node executable in `ProgramArguments`. Load the agent from the signed-in account.

```sh
agent_file='/Users/example/Library/LaunchAgents/local.imessage-mcp.plist'
plutil -lint "$agent_file"
launchctl bootstrap "gui/$(id -u)" "$agent_file"
launchctl print "gui/$(id -u)/local.imessage-mcp"
```

The LaunchAgent runs while that account is signed in. Check the service log for `ready` and the configured bind address and port. Connect your MCP client to `http://mini.example:3000/mcp` over the encrypted private network, or to your private HTTPS proxy's `/mcp` URL. Call `server_status` through that client and confirm `source_mode` is `live`. This checks archive access from the background service itself. Wait for `semantic_index.state` to show `ready` before testing semantic search.

For Codex CLI, add the connection to your Codex configuration and supply `IMESSAGE_MCP_BEARER` in the environment that launches Codex. Keep the bearer token in your secret store. Replace the example URL with the private endpoint configured above.

```toml
[mcp_servers.private_messages]
url = "https://mini.example/mcp"
bearer_token_env_var = "IMESSAGE_MCP_BEARER"
```

## Attachment downloads

The relay uses the same Mac address and bearer token to request files from the private attachment endpoint. The Mac reads files that Messages has already downloaded. Send an authenticated `POST /mcp/attachment` with a JSON body containing the `attachment_id` from a Messages result. Set `variant` to `original` for the original under 150 MB, `preview` for a JPEG, or `audio-preview` for a WAV preview of CAF, AIFF, or AMR audio. WAV previews have a 32 MiB limit.

For relay download links, the Mac also serves the original up to 5 GB through authenticated `POST /mcp/attachment/stream`. Send the attachment ID with `variant` set to `inspect` to get the exact local file size and a reference. Set `variant` to `original` and pass back the reference to stream that file. A single byte range allows the client to resume a download.

The relay uses these originals and WAV previews to transcribe audio on request. Configure the provider on the [relay](../relay/README.md#audio-transcription).

## Stop or uninstall

```sh
launchctl bootout "gui/$(id -u)/local.imessage-mcp"
```

To uninstall, delete the LaunchAgent plist and the token file. Remove the client connection, its stored bearer token, and the port rule that exposed the service to private clients.
