# iMessage attachments in stock Open WebUI

Install the Workspace Tool and reply filter on stock Open WebUI 0.12.0 or newer. The tool runs inside the Open WebUI server and uses the existing Duo sign-in and Mac assignment. Update the Mac and relay before installing the tool. The relay needs `/mcp/attachment` and `/mcp/attachment-link`. The Mac needs `/mcp/attachment` and `/mcp/attachment/stream`.

1. Open **Workspace → Tools** as an administrator. Create **iMessage Attachments**. Paste the complete [Workspace Tool](imessage_attachments.py) into the editor and save it.
2. Open the tool's **Valves**. Set `MCP_CONNECTION_ID` to the **Connection ID** of the existing iMessage server under **Settings → Integrations**. The default is `imessage-relay`. Give the tool to the same users who can use the iMessage server.
3. In **Settings → Functions** as an administrator, create **iMessage Attachment Display**. Paste the complete [reply filter](attachment_display_filter.py) into the editor. Save and enable it.
4. Edit your model under **Workspace → Models**. Add **iMessage Attachment Display** under **Filters**. Enable the existing iMessage connection and **iMessage Attachments** in the model or in the chat. Use native function calling and a regular saved chat.
5. If **Admin Panel → Settings → Documents → Files → Max Upload Size** is set below 150 MB, raise it to 150 MB to allow all inline attachments. Originals smaller than 150,000,000 bytes can be saved in Open WebUI. If Open WebUI rejects the upload because of its own size limit, the tool offers a download card instead.

Ask the chat to show a photo from Messages. The model puts a text marker on its own line where it wants the photo. The reply filter replaces the marker with the photo and **Download original**. If the model omits the marker, the filter adds the attachment at the end of the answer.

For files under 150 MB, the tool uses the original for JPEG, PNG, GIF, WebP, and still AVIF images. For other image formats, the tool requests a JPEG from the Mac. PDFs get a viewer link and a download link. Videos get a playback link and a download link. The browser can download a video if playback is unavailable. Other files get a download link. **Download original** always returns the original file bytes.

Open WebUI saves these files under the signed-in user with file processing off. The browser and the native iPhone app fetch those previews from Open WebUI.

Originals from 150 MB through 5 GB get a file card on the assistant reply. In the browser, click the card, then click its title to download. On iPhone, tap the card to download the file to the preview screen and use Save or Share. The link expires after 90 days. Ask for the attachment again to get a fresh card. Anyone with the link can use it while it is valid.

The relay streams the original from the assigned Mac when the client opens the download. The relay stores only the link record. Open WebUI saves the card and skips the large file upload. The model receives only a text message about the card.
