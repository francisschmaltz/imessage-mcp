"""
title: iMessage Attachments
description: Prepare a private iMessage attachment for the current reply.
version: 1.2.0
required_open_webui_version: 0.12.0
"""

import asyncio
import json
import re
from io import BytesIO
from pathlib import PurePath
from tempfile import SpooledTemporaryFile
from time import time
from typing import NamedTuple
from urllib.parse import unquote, urlsplit, urlunsplit
from uuid import UUID

import aiohttp
from fastapi import HTTPException, Request, UploadFile
from open_webui.env import ENABLE_TOOL_SERVERS
from open_webui.models.chats import Chats
from open_webui.models.config import Config
from open_webui.models.users import Users
from open_webui.routers.files import upload_file_handler
from open_webui.utils.access_control import has_connection_access
from pydantic import BaseModel, Field
from starlette.datastructures import Headers


MAX_ATTACHMENT_BYTES = 150_000_000
MAX_PREVIEW_BYTES = 4 * 1024 * 1024
MAX_AUDIO_PREVIEW_BYTES = 32 * 1024 * 1024
MAX_TRANSCRIPT_BYTES = 16 * 1024
MAX_ATTACHMENT_ID = 2**53 - 1
JPEG = "image/jpeg"
WAV = "audio/wav"
BINARY = "application/octet-stream"
IMAGE_EXTENSIONS = {
    ".avif", ".bmp", ".cr2", ".cr3", ".dng", ".gif", ".heic", ".heif", ".ico",
    ".jpeg", ".jpg", ".png", ".tif", ".tiff", ".webp",
}
AUDIO_PREVIEW_EXTENSIONS = {".aif", ".aifc", ".aiff", ".amr", ".caf"}
AUDIO_PREVIEW_TYPES = {"audio/aiff", "audio/amr", "audio/x-caf"}
ACTIVE_DOCUMENT_TYPES = {
    "image/svg+xml", "text/html", "application/xhtml+xml", "text/xml", "application/xml",
}
ATTACHMENT_ERRORS = {
    403: "This attachment is unavailable under your relay or Mac privacy settings.",
    404: "The attachment is unavailable on the Mac. Open it in Messages on the Mac and retry.",
}
DOWNLOAD_PATH = re.compile(r"/a/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
DOWNLOAD_KEY = re.compile(r"key=[A-Za-z0-9_-]{43}")
DOWNLOAD_READY = "A private download card is available with this reply. The link expires in 90 days."
PDF_READY = "A PDF attachment card is available with this reply."
AUDIO_READY = "An audio attachment card is available with this reply."
TRANSCRIPT_READY = "A transcript file is available with this reply."
IMAGE_SIGNATURES = (
    (b"\xff\xd8\xff", JPEG),
    (b"\x89PNG\r\n\x1a\n", "image/png"),
    (b"GIF87a", "image/gif"),
    (b"GIF89a", "image/gif"),
)


class AttachmentError(Exception):
    """A message safe to return to the model."""


class RelayUnauthorized(AttachmentError):
    def __init__(self):
        super().__init__("Reconnect iMessage in Open WebUI and try again.")


class AttachmentTooLarge(AttachmentError):
    def __init__(self):
        super().__init__("This attachment needs a download link because it is 150 MB or larger.")


class AttachmentUploadTooLarge(AttachmentError):
    def __init__(self, is_audio):
        super().__init__("The attachment exceeds Open WebUI's file size limit.")
        self.is_audio = is_audio


class StoredAttachment(NamedTuple):
    id: str
    filename: str
    content_type: str
    inline_image: bool
    size: int


def _attachment_endpoint(connection):
    url = urlsplit(connection["url"])
    if (
        url.scheme != "https" or not url.hostname or url.username is not None
        or url.password is not None or url.query or url.fragment or url.path != "/mcp"
    ):
        raise AttachmentError("The iMessage relay connection needs an HTTPS URL ending in /mcp.")
    return urlunsplit((url.scheme, url.netloc, "/mcp/attachment", "", ""))


def _file_size(headers, maximum):
    value = headers.get("Content-Length", "")
    if not re.fullmatch(r"[0-9]{1,12}", value):
        raise AttachmentError("The relay did not return a valid attachment size.")
    size = int(value)
    if size > maximum:
        raise AttachmentError("The attachment exceeds the size limit.")
    return size


def _filename(headers):
    disposition = headers.get("Content-Disposition", "")
    match = re.search(r"(?:^|;)\s*filename\*=UTF-8''([^;]+)", disposition, re.I)
    candidate = unquote(match.group(1)) if match else "attachment"
    name = candidate.replace("\\", "/").rsplit("/", 1)[-1]
    name = "".join(character for character in name if character.isprintable()).strip()
    return name if name not in {"", ".", ".."} else "attachment"


def _content_type(headers):
    value = headers.get("Content-Type", "").split(";", 1)[0].strip().lower()
    if (
        not re.fullmatch(r"[a-z0-9][a-z0-9!#$&^_.+-]*/[a-z0-9][a-z0-9!#$&^_.+-]*", value)
        or value in ACTIVE_DOCUMENT_TYPES
    ):
        return BINARY
    return value


def _inline_image_type(content, inline_heif=False):
    header = content.read(4096)
    content.seek(0)
    for signature, mime_type in IMAGE_SIGNATURES:
        if header.startswith(signature):
            return mime_type
    if header[:4] == b"RIFF" and header[8:12] == b"WEBP":
        return "image/webp"
    if (
        header[:2] == b"BM" and len(header) >= 26 and header[6:10] == b"\x00" * 4
        and int.from_bytes(header[14:18], "little") in {12, 16, 40, 52, 56, 64, 108, 124}
    ):
        return "image/bmp"
    if header[:4] == b"\x00\x00\x01\x00" and len(header) >= 22 and int.from_bytes(header[4:6], "little") > 0:
        return "image/vnd.microsoft.icon"
    box_size = int.from_bytes(header[:4], "big")
    if header[4:8] == b"ftyp" and 16 <= box_size <= len(header) and box_size % 4 == 0:
        brands = {header[8:12], *(header[offset:offset + 4] for offset in range(16, box_size, 4))}
        if brands & {b"avif", b"avis"}:
            return "image/avif"
        if inline_heif:
            if brands & {b"heic", b"heix", b"hevc", b"hevx", b"heim", b"heis", b"hevm", b"hevs"}:
                return "image/heic"
            if brands & {b"mif1", b"msf1"}:
                return "image/heif"
    return None


def _needs_audio_preview(filename, content_type):
    return PurePath(filename).suffix.lower() in AUDIO_PREVIEW_EXTENSIONS or content_type in AUDIO_PREVIEW_TYPES


async def _read_json(response, maximum=2048):
    body = bytearray()
    async for chunk in response.content.iter_chunked(1024):
        if len(body) + len(chunk) > maximum:
            return {}
        body.extend(chunk)
    try:
        data = json.loads(body)
    except (UnicodeDecodeError, ValueError, RecursionError):
        return {}
    return data if isinstance(data, dict) else {}


async def _fetch_transcript(client, endpoint, token, attachment_id):
    async with client.post(
        endpoint,
        json={"attachment_id": attachment_id, "variant": "transcript"},
        headers={"Authorization": f"Bearer {token}", "Accept-Encoding": "identity"},
        allow_redirects=False,
        timeout=aiohttp.ClientTimeout(total=70, connect=10, sock_read=65),
    ) as response:
        if response.status == 401:
            raise RelayUnauthorized()
        if (
            response.status != 200 or _content_type(response.headers) != "application/json"
            or response.headers.get("Content-Encoding", "identity").lower() != "identity"
        ):
            return None
        text = (await _read_json(response, MAX_TRANSCRIPT_BYTES)).get("text")
        if isinstance(text, str):
            return re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ud800-\udfff]", "", text).strip()


async def _create_download_link(client, endpoint, token, attachment_id):
    async with client.post(
        f"{endpoint}-link",
        json={"attachment_id": attachment_id},
        headers={"Authorization": f"Bearer {token}", "Accept-Encoding": "identity"},
        allow_redirects=False,
    ) as response:
        if response.status == 401:
            raise RelayUnauthorized()
        if response.status == 413 and (await _read_json(response)).get("error") == "attachment_too_large":
            raise AttachmentError("This attachment exceeds the 5 GB download limit.")
        failure = "The relay could not create a download link for this attachment."
        if response.status != 200:
            raise AttachmentError(ATTACHMENT_ERRORS.get(response.status, failure))
        data = await _read_json(response)
        url = data.get("url")
        expires_at = data.get("expires_at")
        if not isinstance(url, str) or type(expires_at) is not int or expires_at <= time():
            raise AttachmentError(failure)
        origin = urlsplit(endpoint)
        try:
            target = urlsplit(url)
            target_port, origin_port = target.port, origin.port
            same_origin = (
                target.scheme == origin.scheme
                and target.hostname == origin.hostname
                and (target_port == origin_port or {target_port, origin_port} == {None, 443})
            )
        except ValueError:
            raise AttachmentError(failure) from None
        if (
            not same_origin or target.username is not None or target.fragment or target.geturl() != url
            or not DOWNLOAD_PATH.fullmatch(target.path) or not DOWNLOAD_KEY.fullmatch(target.query)
        ):
            raise AttachmentError(failure)
        return url


async def _store_attachment(request, user, content, name, content_type, size, *, inline_image=False):
    uploaded = await upload_file_handler(
        request,
        file=UploadFile(
            file=content,
            filename=name,
            size=size,
            headers=Headers({"content-type": content_type}),
        ),
        metadata=None,
        process=False,
        process_in_background=False,
        user=user,
    )
    return StoredAttachment(str(UUID(str(uploaded.id))), name, content_type, inline_image, size)


async def _save_variant(client, endpoint, token, attachment_id, *, request, user, variant, inline_heif=False):
    async with client.post(
        endpoint,
        json={"attachment_id": attachment_id, "variant": variant},
        headers={"Authorization": f"Bearer {token}", "Accept-Encoding": "identity"},
        allow_redirects=False,
    ) as response:
        if response.status == 401:
            raise RelayUnauthorized()
        if response.status == 413 and (await _read_json(response)).get("error") == "attachment_too_large":
            raise AttachmentTooLarge()
        if response.status != 200:
            raise AttachmentError(ATTACHMENT_ERRORS.get(
                response.status, "The Mac could not provide the attachment."
            ))
        if response.headers.get("Content-Encoding", "identity").lower() != "identity":
            raise AttachmentError("The relay returned an unsupported attachment encoding.")
        limits = {"preview": MAX_PREVIEW_BYTES, "audio-preview": MAX_AUDIO_PREVIEW_BYTES}
        size = _file_size(response.headers, limits.get(variant, MAX_ATTACHMENT_BYTES - 1))
        content_type = _content_type(response.headers)
        name = _filename(response.headers)

        # The stock upload handler requires a seekable file. Spool only in Open WebUI.
        with SpooledTemporaryFile(max_size=1024 * 1024, mode="w+b") as content:
            received = 0
            async for chunk in response.content.iter_chunked(64 * 1024):
                received += len(chunk)
                if received > size:
                    raise AttachmentError("The attachment size did not match the relay response.")
                content.write(chunk)
            if received != size:
                raise AttachmentError("The attachment transfer was incomplete.")
            content.seek(0)
            image_type = _inline_image_type(content, inline_heif)
            if variant == "preview":
                if content_type != JPEG or image_type != JPEG:
                    raise AttachmentError("The Mac did not return a JPEG preview.")
                if PurePath(name).suffix.lower() not in {".jpg", ".jpeg"}:
                    name = f"{name}.jpg"
            if variant == "audio-preview":
                header = content.read(12)
                content.seek(0)
                if content_type != WAV or header[:4] != b"RIFF" or header[8:12] != b"WAVE":
                    raise AttachmentError("The Mac did not return a WAV preview.")
                if PurePath(name).suffix.lower() != ".wav":
                    name = f"{name}.wav"
            if image_type:
                content_type = image_type
            try:
                return await _store_attachment(
                    request, user, content, name, content_type, size, inline_image=image_type is not None,
                )
            except HTTPException as error:
                if error.status_code != 413:
                    raise
                is_audio = content_type.startswith("audio/") or _needs_audio_preview(name, content_type)
                raise AttachmentUploadTooLarge(is_audio) from None


async def _access_token(request, user_id, connection_id, *, refresh=False):
    oauth = await request.app.state.oauth_client_manager.get_oauth_token(
        user_id, f"mcp:{connection_id}", force_refresh=refresh
    )
    token = (oauth or {}).get("access_token")
    if not isinstance(token, str) or not token:
        raise RelayUnauthorized()
    return token


async def _prepare_attachment(request, user, connection_id, endpoint, attachment_id, marker, can_attach_files, inline_heif):
    token = await _access_token(request, user.id, connection_id)
    refreshed = False
    async with aiohttp.ClientSession(
        timeout=aiohttp.ClientTimeout(total=120, connect=10, sock_read=30),
        auto_decompress=False,
        cookie_jar=aiohttp.DummyCookieJar(),
    ) as client:
        async def relay(operation, **kwargs):
            nonlocal token, refreshed
            try:
                return await operation(client, endpoint, token, attachment_id, **kwargs)
            except RelayUnauthorized:
                if refreshed:
                    raise
                token = await _access_token(request, user.id, connection_id, refresh=True)
                refreshed = True
                return await operation(client, endpoint, token, attachment_id, **kwargs)

        async def audio_cards(cards, notice):
            try:
                text = await relay(_fetch_transcript)
                if text:
                    data = text.encode("utf-8")
                    with BytesIO(data) as content:
                        transcript = await _store_attachment(
                            request, user, content, "Transcript.txt", "text/plain", len(data),
                        )
                    cards.append(_file_card(transcript))
                    notice += f" {TRANSCRIPT_READY}"
            except (AttachmentError, aiohttp.ClientError, TimeoutError, HTTPException):
                # Transcription is optional. Preserve any audio cards already prepared.
                pass
            return {"file_cards": cards, "notice": notice}

        try:
            original = await relay(_save_variant, request=request, user=user, variant="original", inline_heif=inline_heif)
        except (AttachmentTooLarge, AttachmentUploadTooLarge) as error:
            if not can_attach_files:
                if isinstance(error, AttachmentUploadTooLarge):
                    raise
                raise AttachmentError("Open this chat in Open WebUI to get a download link for the attachment.")
            cards = [{
                "type": "file",
                "name": "Download iMessage original",
                "url": await relay(_create_download_link),
                "imessage_download": True,
            }]
            if isinstance(error, AttachmentUploadTooLarge) and error.is_audio:
                return await audio_cards(cards, DOWNLOAD_READY)
            return {"file_cards": cards, "notice": DOWNLOAD_READY}
        suffix = PurePath(original.filename).suffix.lower()
        needs_audio_preview = _needs_audio_preview(original.filename, original.content_type)
        is_audio = original.content_type.startswith("audio/") or needs_audio_preview
        image_id = original.id if original.inline_image else None
        if not image_id and (
            original.content_type.startswith("image/") or suffix in IMAGE_EXTENSIONS
        ):
            try:
                image_id = (await relay(_save_variant, request=request, user=user, variant="preview")).id
            except (AttachmentError, aiohttp.ClientError, TimeoutError, HTTPException):
                # Keep the original downloadable if the Mac cannot generate a preview.
                pass
        if not image_id and can_attach_files:
            if original.content_type == "application/pdf":
                return {"file_cards": [_file_card(original)], "notice": PDF_READY}
            if is_audio:
                cards = [_file_card(original)]
                if needs_audio_preview:
                    try:
                        preview = await relay(_save_variant, request=request, user=user, variant="audio-preview")
                    except (AttachmentError, aiohttp.ClientError, TimeoutError, HTTPException):
                        # The original remains available from its file card.
                        pass
                    else:
                        cards.insert(0, _file_card(preview, name="Voice message (WAV)"))
                return await audio_cards(cards, AUDIO_READY)
        if image_id:
            kind = "image"
        elif original.content_type == "application/pdf":
            kind = "pdf"
        elif original.content_type.startswith("video/"):
            kind = "video"
        else:
            kind = "file"
        return {
            "marker": marker,
            "image_id": image_id,
            "original_id": original.id,
            "filename": original.filename,
            "kind": kind,
        }


def _file_card(attachment, *, name=None):
    return {
        "type": "file",
        "id": attachment.id,
        "name": name or attachment.filename,
        "url": f"/api/v1/files/{attachment.id}/content",
        "content_type": attachment.content_type,
        "meta": {"content_type": attachment.content_type},
        "size": attachment.size,
        "imessage_download": True,
    }


async def _save_file_cards(chat_id, message_id, cards):
    existing = await Chats.get_message_metadata(chat_id, message_id, "files")
    files = list(existing) if isinstance(existing, list) else []
    files.extend(cards)
    saved = await Chats.upsert_message_to_chat_by_id_and_message_id(chat_id, message_id, {"files": files}, touch=False)
    if saved is None:
        raise AttachmentError("Open WebUI could not save the attachment card.")
    return files


def _placement_instruction(marker):
    return (
        f"Attachment ready. Put {marker} verbatim on its own line in your reply "
        "where the attachment should appear. Do not put it in a code block."
    )


class Tools:
    class Valves(BaseModel):
        MCP_CONNECTION_ID: str = Field(
            default="imessage-relay",
            description="Connection ID of the existing iMessage relay in Open WebUI.",
            pattern=r"^[A-Za-z0-9_-]{1,128}$",
        )
        INLINE_HEIF: bool = Field(
            default=False,
            description="Display original HEIC and HEIF files inline when your clients support those formats.",
        )

    def __init__(self):
        self.valves = self.Valves()

    async def show_imessage_attachment(
        self,
        attachment_id: int,
        __request__: Request = None,
        __user__: dict = None,
        __chat_id__: str = None,
        __message_id__: str = None,
        __event_emitter__=None,
    ) -> str:
        """
        Display an attachment or offer its original for download in the current reply.
        Use the attachment ID from an iMessage result when the user asks to see or download it.
        Put the returned placement marker on its own line where the attachment belongs.
        A transcript file may appear alongside the audio card.
        The attachment and transcript contents are unavailable for model analysis.

        :param attachment_id: The numeric attachment_id from the iMessage result.
        :return: A text placement marker, card notice, or short failure message.
        """
        if type(attachment_id) is not int or not 0 < attachment_id <= MAX_ATTACHMENT_ID:
            return "An attachment ID from the iMessage tool is required."
        if not (__request__ and __user__ and __chat_id__ and __message_id__):
            return "Open a saved chat to display an iMessage attachment."
        if not getattr(__request__.state, "imessage_attachment_filter_enabled", False):
            return "Enable the iMessage Attachment Display filter for this model and try again."

        try:
            user = await Users.get_user_by_id(__user__["id"])
            if user is None or not ENABLE_TOOL_SERVERS:
                return "The iMessage connection is unavailable."
            if not await Chats.is_chat_owner(__chat_id__, user.id):
                return "Open a saved chat you own to display an iMessage attachment."
            message = await Chats.get_message_by_id_and_message_id(__chat_id__, __message_id__)
            if not message or message.get("role") != "assistant":
                return "The active assistant reply could not be found."

            connection_id = self.valves.MCP_CONNECTION_ID
            connections = await Config.get("tool_server.connections", [])
            connection = next((entry for entry in connections if (
                entry.get("type") == "mcp"
                and (entry.get("info") or {}).get("id") == connection_id
                and (entry.get("config") or {}).get("enable")
                and entry.get("auth_type") == "oauth_2.1_static"
            )), None)
            if connection is None or not await has_connection_access(user, connection):
                return "The iMessage connection is unavailable for this user."
            endpoint = _attachment_endpoint(connection)

            state = __request__.state
            if not hasattr(state, "imessage_attachment_display"):
                state.imessage_attachment_display = {}
            if not hasattr(state, "imessage_attachment_prepared"):
                state.imessage_attachment_prepared = {}
            if not hasattr(state, "imessage_attachment_locks"):
                state.imessage_attachment_locks = {}
            lock = state.imessage_attachment_locks.setdefault(__message_id__, asyncio.Lock())
            async with lock:
                prepared = state.imessage_attachment_prepared.setdefault(__message_id__, {})
                if attachment_id not in prepared:
                    display = state.imessage_attachment_display.setdefault(__message_id__, [])
                    marker = f"[[imessage_attachment_{len(display) + 1}]]"
                    record = await _prepare_attachment(
                        __request__, user, connection_id, endpoint, attachment_id, marker,
                        __event_emitter__ is not None, self.valves.INLINE_HEIF,
                    )
                    cards = record.get("file_cards")
                    if cards:
                        files = await _save_file_cards(__chat_id__, __message_id__, cards)
                    if notice := record.get("notice"):
                        prepared[attachment_id] = notice
                    else:
                        display.append(record)
                        prepared[attachment_id] = _placement_instruction(marker)
                    if cards:
                        # The client replaces its list with this snapshot. The
                        # legacy `files` event would also append it in the database.
                        await __event_emitter__({"type": "chat:message:files", "data": {"files": files}})
                return prepared[attachment_id]
        except AttachmentError as error:
            return str(error)
        except HTTPException as error:
            if error.status_code == 413:
                return "The attachment exceeds Open WebUI's file size limit."
            return "Open WebUI could not save the attachment."
        except (aiohttp.ClientError, TimeoutError):
            return "The attachment transfer from the relay did not complete."
        except Exception:
            return "The iMessage attachment could not be added to the reply."
