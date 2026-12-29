# iMessage attachments in stock Open WebUI

Install the Workspace Tool and reply filter on stock Open WebUI 0.12.0 or newer. The tool runs inside the Open WebUI server and uses the existing Duo sign-in and Mac assignment. Update the Mac and relay before installing the tool. The relay needs `/mcp/attachment` and `/mcp/attachment-link`. The Mac needs `/mcp/attachment` and `/mcp/attachment/stream`.

1. Open **Workspace → Tools** as an administrator. Create or edit **iMessage Attachments**. Paste the complete [Workspace Tool](imessage_attachments.py) into the editor and save it.
2. Open the tool's **Valves**. Set `MCP_CONNECTION_ID` to the **Connection ID** of the existing iMessage server under **Settings → Integrations**. The default is `imessage-relay`. Give the tool to the same users who can use the iMessage server.
3. In **Settings → Functions** as an administrator, create **iMessage Attachment Display**. Paste the complete [reply filter](attachment_display_filter.py) into the editor. Save and enable it.
4. Edit your model under **Workspace → Models**. Add **iMessage Attachment Display** under **Filters**. Enable the existing iMessage connection and **iMessage Attachments** in the model or in the chat. Use native function calling and a regular saved chat.
5. If **Admin Panel → Settings → Documents → Files → Max Upload Size** is set below 150 MB, raise it to 150 MB to let Open WebUI save originals up to its supported size. If Open WebUI rejects an upload because of its size limit, the tool offers a download card.

Ask the chat to show a photo from Messages. For an inline photo, the model puts a text marker where it wants the photo. The reply filter replaces the marker with the image. If the model omits the marker, the filter adds the image at the end of the answer.

iMessage attachments use the original files from Messages. Supported images appear inline and other images get original-file cards. `INLINE_HEIF` is on by default. Turn it off to show HEIC and HEIF originals as file cards on clients that have trouble displaying them inline.

PDFs, voice messages, and other audio get file cards. In the native iPhone app, tap the card to open the system preview. On the web, open the card and select **Preview** when available. Playback depends on whether your app supports the original audio format. Videos get links for playback and download.

Ask the chat to show a voice message. When transcription is enabled on the relay, the tool automatically returns the provider's text in the `transcript` field of its JSON result for the chat model. The reply includes the original audio card. Ask the chat to quote or summarize the transcript, including for a voice message you already opened. If transcription fails, the reply gives a short error message and the original audio stays available. The relay can request a WAV copy for the provider when the original audio format needs conversion. See the [relay transcription setup](../README.md#audio-transcription).

Open WebUI saves these files under the signed-in user with file processing off. The browser and the native iPhone app fetch the files from Open WebUI. All file bytes stay out of model input.

Originals from 150 MB through 5 GB get a file card on the assistant reply. In the browser, click the card, then click its title to download. On iPhone, tap the card to download the file to the preview screen and use Save or Share. The link starts with 90 days of access. A relay administrator can extend it, or you can ask for the attachment again to get a fresh card. Anyone with the link can use it while it is valid.

The relay streams the original from the assigned Mac when the client opens the download. The relay stores only the link record. Open WebUI saves the card and skips the large file upload. The model receives only a text message about the card.
