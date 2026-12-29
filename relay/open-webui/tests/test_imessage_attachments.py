import asyncio
import importlib.util
import json
import sys
import unittest
from pathlib import Path
from time import time
from types import ModuleType, SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch
from uuid import uuid4


JPEG = b"\xff\xd8\xff" + b"synthetic jpeg"
PNG = b"\x89PNG\r\n\x1a\n" + b"synthetic png"
GIF = b"GIF89a" + b"synthetic gif"
WEBP = b"RIFF\x10\0\0\0WEBP" + b"synthetic webp"
BMP = b"BM" + b"\x3a\x00\x00\x00" + b"\x00" * 4 + b"\x36\x00\x00\x00" + b"\x28\x00\x00\x00" + b"\x00" * 40
ICO = b"\x00\x00\x01\x00\x01\x00" + b"\x00" * 16
WAV = b"RIFF\x0c\x00\x00\x00WAVE" + b"data\x00\x00\x00\x00"
DOWNLOAD_KEY = "A" * 43
DOWNLOAD_PATH = f"/a/4242c629-c944-4ead-bcd5-024745719d67?key={DOWNLOAD_KEY}"
DOWNLOAD_URL = f"https://relay.example.test{DOWNLOAD_PATH}"
DOWNLOAD_TTL = 90 * 24 * 60 * 60


def file_type_box(major_brand, *compatible_brands):
    fields = major_brand + b"\x00" * 4 + b"".join(compatible_brands)
    return (8 + len(fields)).to_bytes(4, "big") + b"ftyp" + fields


HEIC = file_type_box(b"heic", b"mif1") + b"synthetic heic"


def load_plugin(name):
    path = Path(__file__).resolve().parents[1] / f"{name}.py"
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def load_tool():
    class HTTPException(Exception):
        def __init__(self, status_code):
            self.status_code = status_code

    modules = {
        "aiohttp": dict(
            ClientError=type("ClientError", (Exception,), {}),
            ClientTimeout=Mock(),
            ClientSession=Mock(),
            DummyCookieJar=Mock(),
        ),
        "fastapi": dict(HTTPException=HTTPException, Request=object, UploadFile=SimpleNamespace),
        "open_webui.env": dict(ENABLE_TOOL_SERVERS=True),
        "open_webui.models.chats": dict(Chats=SimpleNamespace()),
        "open_webui.models.config": dict(Config=SimpleNamespace()),
        "open_webui.models.users": dict(Users=SimpleNamespace()),
        "open_webui.routers.files": dict(upload_file_handler=AsyncMock()),
        "open_webui.utils.access_control": dict(has_connection_access=AsyncMock()),
        "pydantic": dict(BaseModel=object, Field=lambda default, **kwargs: default),
        "starlette.datastructures": dict(Headers=dict),
    }
    stubs = {}
    for name, attributes in modules.items():
        stubs[name] = ModuleType(name)
        vars(stubs[name]).update(attributes)
    with patch.dict(sys.modules, stubs):
        return load_plugin("imessage_attachments")


def response(data=HEIC, status=200, *, filename="synthetic%20photo.heic", mime="image/heic", **headers):
    async def stream(_):
        yield data[:4]
        await asyncio.sleep(0)
        yield data[4:]

    class Response:
        def __init__(self):
            self.status = status
            self.headers = {
                "Content-Length": str(len(data)),
                "Content-Disposition": f"attachment; filename*=UTF-8''{filename}",
                "Content-Type": mime,
                **headers,
            }
            self.content = SimpleNamespace(iter_chunked=stream)

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_):
            pass

    return Response()


def json_response(data, status=200):
    return response(json.dumps(data).encode(), status=status, mime="application/json")


class AttachmentToolTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.plugin = load_tool()
        self.tool = self.plugin.Tools()
        self.user = SimpleNamespace(id="fixture-webui-user")
        self.connection = {
            "type": "mcp",
            "auth_type": "oauth_2.1_static",
            "url": "https://relay.example.test/mcp",
            "config": {"enable": True},
            "info": {"id": "imessage-relay"},
        }
        self.plugin.Users.get_user_by_id = AsyncMock(return_value=self.user)
        self.plugin.Chats.is_chat_owner = AsyncMock(return_value=True)
        self.plugin.Chats.get_message_by_id_and_message_id = AsyncMock(return_value={"role": "assistant"})
        self.plugin.Chats.get_message_metadata = AsyncMock(side_effect=self.get_metadata)
        self.plugin.Chats.upsert_message_to_chat_by_id_and_message_id = AsyncMock(side_effect=self.save_metadata)
        self.plugin.Config.get = AsyncMock(return_value=[self.connection])
        self.plugin.has_connection_access.return_value = True
        self.oauth = AsyncMock(return_value={"access_token": "fixture-relay-oauth-token"})
        self.event_emitter = AsyncMock()
        self.request = SimpleNamespace(
            state=SimpleNamespace(imessage_attachment_filter_enabled=True),
            app=SimpleNamespace(state=SimpleNamespace(
                oauth_client_manager=SimpleNamespace(get_oauth_token=self.oauth)
            )),
        )
        self.client = Mock()
        self.client_context = AsyncMock()
        self.client_context.__aenter__.return_value = self.client
        self.plugin.aiohttp.ClientSession.return_value = self.client_context
        self.saved = []
        self.file_ids = []
        self.message_files = {}
        self.plugin.upload_file_handler.side_effect = self.save

    async def save(self, request, *, file, user, process, process_in_background, metadata):
        self.assertIs(request, self.request)
        self.assertIs(user, self.user)
        self.assertFalse(process)
        self.assertFalse(process_in_background)
        self.assertIsNone(metadata)
        self.saved.append((file.filename, file.headers["content-type"], file.file.read()))
        file_id = str(uuid4())
        self.file_ids.append(file_id)
        return SimpleNamespace(id=file_id)

    async def get_metadata(self, chat_id, message_id, field):
        self.assertEqual(chat_id, "fixture-chat")
        self.assertEqual(field, "files")
        return self.message_files.get(message_id)

    async def save_metadata(self, chat_id, message_id, update, *, touch):
        self.assertEqual(chat_id, "fixture-chat")
        self.assertFalse(touch)
        self.message_files[message_id] = update["files"]
        return SimpleNamespace(id=chat_id)

    async def call(self, attachment_id=42, reply_id="fixture-reply", *, show_cards=True):
        return await self.tool.show_imessage_attachment(
            attachment_id,
            __request__=self.request,
            __user__={"id": self.user.id},
            __chat_id__="fixture-chat",
            __message_id__=reply_id,
            __event_emitter__=self.event_emitter if show_cards else None,
        )

    def display(self, reply_id="fixture-reply"):
        return self.request.state.imessage_attachment_display[reply_id]

    def assert_safe_tool_result(self, result):
        self.assertIn("[[imessage_attachment_1]]", result)
        for private_value in [*self.file_ids, "fixture", "synthetic", "/api/", "base64"]:
            self.assertNotIn(private_value, result)

    async def test_supported_images_use_the_same_original_for_display_and_download(self):
        images = (
            ("jpg", "image/jpeg", JPEG),
            ("png", "image/png", PNG),
            ("gif", "image/gif", GIF),
            ("webp", "image/webp", WEBP),
            ("bmp", "image/bmp", BMP),
            ("ico", "image/vnd.microsoft.icon", ICO),
            ("avif", "image/avif", file_type_box(b"avif", b"mif1") + b"synthetic avif"),
            ("avif-compatible", "image/avif", file_type_box(b"mif1", b"avif")),
            ("avif-sequence", "image/avif", file_type_box(b"avis", b"msf1")),
        )
        for suffix, mime, data in images:
            with self.subTest(mime=mime):
                filename = f"synthetic.{suffix}"
                self.client.post.return_value = response(data, filename=filename, mime=mime)
                result = await self.call(reply_id=suffix)
                self.assert_safe_tool_result(result)
                self.assertEqual(self.display(suffix), [{
                    "marker": "[[imessage_attachment_1]]",
                    "original_id": self.file_ids[-1],
                    "image_id": self.file_ids[-1],
                    "filename": filename,
                    "kind": "image",
                }])
                self.assertEqual(self.saved[-1], (filename, mime, data))
        self.assertEqual(self.client.post.call_count, len(images))
        self.assertTrue(all(call.kwargs["json"]["variant"] == "original" for call in self.client.post.call_args_list))

    async def test_heif_formats_show_originals_inline_when_enabled(self):
        self.tool.valves.INLINE_HEIF = True
        for filename, content_type, body in (
            ("fixture.heic", "image/heic", HEIC),
            ("fixture.heif", "image/heif", file_type_box(b"mif1", b"msf1")),
        ):
            with self.subTest(filename=filename):
                self.client.post.return_value = response(body, filename=filename, mime=content_type)
                self.assert_safe_tool_result(await self.call(reply_id=filename))
                item, = self.display(filename)
                self.assertEqual(item["original_id"], item["image_id"])
                self.assertEqual(self.saved[-1], (filename, content_type, body))
        self.assertTrue(all(call.kwargs["json"]["variant"] == "original" for call in self.client.post.call_args_list))

    async def test_heic_uses_jpeg_fallback_and_keeps_the_untouched_original(self):
        self.client.post.side_effect = [response(), response(JPEG, filename="preview.jpg", mime="image/jpeg")]
        result = await self.call()
        self.assert_safe_tool_result(result)
        self.oauth.assert_awaited_once_with(self.user.id, "mcp:imessage-relay", force_refresh=False)
        for invocation, variant in zip(self.client.post.call_args_list, ("original", "preview")):
            self.assertEqual(invocation.args, ("https://relay.example.test/mcp/attachment",))
            self.assertEqual(invocation.kwargs["json"], {"attachment_id": 42, "variant": variant})
            self.assertEqual(invocation.kwargs["headers"]["Authorization"], "Bearer fixture-relay-oauth-token")
            self.assertFalse(invocation.kwargs["allow_redirects"])
        self.assertEqual(self.saved, [
            ("synthetic photo.heic", "image/heic", HEIC),
            ("preview.jpg", "image/jpeg", JPEG),
        ])
        self.assertEqual(self.display(), [{
            "marker": "[[imessage_attachment_1]]",
            "original_id": self.file_ids[0],
            "image_id": self.file_ids[1],
            "filename": "synthetic photo.heic",
            "kind": "image",
        }])

    async def test_preview_failure_keeps_original_downloadable(self):
        for preview in (response(status=415), response(b"wrong bytes", filename="fake.jpg", mime="image/jpeg")):
            with self.subTest(status=preview.status):
                self.client.post.side_effect = [response(), preview]
                reply_id = str(preview.status)
                self.assert_safe_tool_result(await self.call(reply_id=reply_id))
                item, = self.display(reply_id)
                self.assertEqual(item["kind"], "file")
                self.assertEqual(item["original_id"], self.file_ids[-1])
                self.assertIsNone(item["image_id"])
        self.assertEqual(len(self.saved), 2)

    async def test_pdf_uses_one_file_card_and_keeps_the_untouched_original(self):
        data = b"%PDF-1.7 fixture contents"
        self.client.post.return_value = response(data, filename="fixture.pdf", mime="application/pdf")
        first, second = await asyncio.gather(self.call(), self.call())
        self.assertEqual(first, second)
        self.assertIn("PDF attachment card", first)
        for private_value in [self.file_ids[0], "fixture.pdf", "/api/", "[[imessage_attachment_"]:
            self.assertNotIn(private_value, first)
        self.assertEqual(self.display(), [])
        self.assertEqual(self.saved, [("fixture.pdf", "application/pdf", data)])
        card, = self.message_files["fixture-reply"]
        self.assertEqual(card, {
            "type": "file",
            "id": self.file_ids[0],
            "name": "fixture.pdf",
            "url": f"/api/v1/files/{self.file_ids[0]}/content",
            "content_type": "application/pdf",
            "meta": {"content_type": "application/pdf"},
            "size": len(data),
            "imessage_download": True,
        })
        self.event_emitter.assert_awaited_once_with({
            "type": "chat:message:files", "data": {"files": [card]},
        })
        filtered = await load_plugin("attachment_display_filter").Filter().request(
            {"messages": [{"role": "assistant", "content": first, "files": [card]}]}, __request__=self.request
        )
        self.assertEqual(filtered["messages"][0]["files"], [])

    async def test_video_and_document_keep_their_original(self):
        for filename, mime, kind, stored_type in (
            ("fixture.mp4", "video/mp4", "video", "video/mp4"),
            ("fixture.docx", "application/octet-stream", "file", "application/octet-stream"),
            ("fixture.html", "text/html", "file", "application/octet-stream"),
        ):
            with self.subTest(filename=filename):
                data = b"fixture contents"
                self.client.post.return_value = response(data, filename=filename, mime=mime)
                self.assert_safe_tool_result(await self.call(reply_id=filename))
                item, = self.display(filename)
                self.assertIsNone(item["image_id"])
                self.assertEqual(item["kind"], kind)
                self.assertEqual(item["original_id"], self.file_ids[-1])
                self.assertEqual(self.saved[-1], (filename, stored_type, data))
        self.assertEqual(self.client.post.call_count, 3)

    async def test_native_audio_saves_a_private_transcript_card_beside_the_original(self):
        data = b"synthetic MP3"
        transcript = "Synthetic voice note\nCafé at five."
        self.client.post.side_effect = [
            response(data, filename="fixture.mp3", mime="audio/mpeg"),
            json_response({"text": transcript}),
        ]
        notice, repeated = await asyncio.gather(self.call(), self.call())
        self.assertEqual(notice, repeated)
        self.assertIn("audio attachment card", notice)
        self.assertIn("transcript file", notice)
        self.assertNotIn(transcript, notice)
        self.assertEqual(self.display(), [])
        audio, transcript_card = self.message_files["fixture-reply"]
        self.assertEqual(audio["id"], self.file_ids[0])
        self.assertEqual(audio["meta"], {"content_type": "audio/mpeg"})
        self.assertEqual(audio["name"], "fixture.mp3")
        self.assertEqual(transcript_card["id"], self.file_ids[1])
        self.assertEqual(transcript_card["name"], "Transcript.txt")
        self.assertEqual(transcript_card["meta"], {"content_type": "text/plain"})
        self.assertEqual(self.saved, [
            ("fixture.mp3", "audio/mpeg", data),
            ("Transcript.txt", "text/plain", transcript.encode()),
        ])
        self.event_emitter.assert_awaited_once_with({
            "type": "chat:message:files", "data": {"files": [audio, transcript_card]},
        })
        history = {"messages": [{"role": "assistant", "content": notice, "files": [audio, transcript_card]}]}
        filtered = await load_plugin("attachment_display_filter").Filter().request(history)
        self.assertEqual(filtered["messages"][0]["files"], [])
        for private_value in (*self.file_ids, transcript):
            self.assertNotIn(private_value, str(filtered))
        self.assertEqual(
            [call.kwargs["json"]["variant"] for call in self.client.post.call_args_list],
            ["original", "transcript"],
        )
        invocation = self.client.post.call_args
        self.assertEqual(invocation.args, ("https://relay.example.test/mcp/attachment",))
        self.assertEqual(invocation.kwargs["headers"]["Authorization"], "Bearer fixture-relay-oauth-token")
        self.assertFalse(invocation.kwargs["allow_redirects"])

    async def test_invalid_or_unavailable_transcript_keeps_the_audio_card(self):
        rejected = (
            json_response({"error": "transcription_disabled"}, 503),
            json_response({"text": "x" * self.plugin.MAX_TRANSCRIPT_BYTES}),
            json_response({"text": {"content": "synthetic"}}),
            TimeoutError(),
        )
        for index, failure in enumerate(rejected):
            with self.subTest(index=index):
                reply_id = str(index)
                self.client.post.side_effect = [
                    response(b"synthetic MP3", filename="fixture.mp3", mime="audio/mpeg"),
                    failure,
                ]
                self.assertEqual(await self.call(reply_id=reply_id), self.plugin.AUDIO_READY)
                self.assertEqual(self.display(reply_id), [])
                self.assertEqual(self.message_files[reply_id][0]["id"], self.file_ids[-1])

    async def test_legacy_audio_saves_wav_and_original_cards_together(self):
        sources = (("caf", "audio/x-caf"), ("aiff", "audio/aiff"), ("amr", "audio/amr"), ("m4a", "audio/x-caf"))
        old_cards = [
            {"type": "file", "name": "Previous document.pdf", "id": str(uuid4())},
            {"type": "file", "name": "Download iMessage original", "url": DOWNLOAD_URL},
        ]
        for calls, (suffix, content_type) in enumerate(sources, start=1):
            with self.subTest(suffix=suffix):
                data = b"synthetic original audio"
                filename = f"fixture.{suffix}"
                self.message_files[suffix] = list(old_cards)
                self.client.post.side_effect = [
                    response(data, filename=filename, mime=content_type),
                    response(WAV, filename="preview.wav", mime="audio/wav"),
                    json_response({"error": "transcription_disabled"}, 503),
                ]
                notice = await self.call(reply_id=suffix)
                self.assertIn("audio attachment card", notice)
                for value in [*self.file_ids[-2:], filename, "[[imessage_attachment_"]:
                    self.assertNotIn(value, notice)
                self.assertEqual(self.display(suffix), [])
                cards = self.message_files[suffix]
                self.assertEqual(cards[:2], old_cards)
                preview, original = cards[2:]
                self.assertEqual(preview["id"], self.file_ids[-1])
                self.assertEqual(preview["name"], "Voice message (WAV)")
                self.assertEqual(preview["meta"], {"content_type": "audio/wav"})
                self.assertEqual(original["id"], self.file_ids[-2])
                self.assertEqual(original["name"], filename)
                self.assertEqual(self.saved[-2:], [(filename, content_type, data), ("preview.wav", "audio/wav", WAV)])
                self.assertEqual(self.plugin.Chats.upsert_message_to_chat_by_id_and_message_id.await_count, calls)
                self.assertEqual(self.event_emitter.await_count, calls)
                self.assertEqual(self.event_emitter.await_args.args, ({
                    "type": "chat:message:files", "data": {"files": cards},
                },))
        self.assertEqual(
            [call.kwargs["json"]["variant"] for call in self.client.post.call_args_list],
            ["original", "audio-preview", "transcript"] * len(sources),
        )

    async def test_invalid_or_oversized_audio_previews_leave_the_original_card(self):
        previews = (
            response(WAV, filename="preview.wav", mime="audio/mpeg"),
            response(b"not a wave file", filename="preview.wav", mime="audio/wav"),
            response(WAV, filename="preview.wav", mime="audio/wav",
                     **{"Content-Length": str(self.plugin.MAX_AUDIO_PREVIEW_BYTES + 1)}),
        )
        for index, preview in enumerate(previews):
            reply_id = str(index)
            self.client.post.side_effect = [
                response(b"original CAF", filename="fixture.caf", mime="audio/x-caf"), preview,
                json_response({"error": "transcription_disabled"}, 503),
            ]
            self.assertIn("audio attachment card", await self.call(reply_id=reply_id))
            self.assertEqual(self.display(reply_id), [])
            self.assertEqual(self.message_files[reply_id][0]["id"], self.file_ids[-1])
        self.assertEqual(len(self.saved), len(previews))

    async def test_keeps_one_download_fallback_without_a_card_emitter(self):
        for filename, content_type, kind in (
            ("fixture.pdf", "application/pdf", "pdf"), ("fixture.caf", "audio/x-caf", "file"),
        ):
            with self.subTest(filename=filename):
                self.client.post.return_value = response(b"original", filename=filename, mime=content_type)
                self.assert_safe_tool_result(await self.call(reply_id=filename, show_cards=False))
                record, = self.display(filename)
                self.assertEqual(record["kind"], kind)
                self.assertNotIn("file_cards", record)
        self.event_emitter.assert_not_awaited()
        self.assertEqual(self.client.post.call_count, 2)

    async def test_refreshes_the_relay_token_once_on_auth_failure(self):
        self.oauth.side_effect = [
            {"access_token": "expired-fixture-token"},
            {"access_token": "refreshed-fixture-token"},
        ]
        self.client.post.side_effect = [
            response(status=401),
            response(JPEG, filename="photo.jpg", mime="image/jpeg"),
        ]
        self.assert_safe_tool_result(await self.call())
        self.assertEqual(self.oauth.await_args.kwargs, {"force_refresh": True})
        self.assertEqual(self.client.post.call_args.kwargs["headers"]["Authorization"], "Bearer refreshed-fixture-token")
        self.assertEqual(len(self.saved), 1)

    async def test_repeated_parallel_calls_reuse_the_file_and_marker(self):
        self.client.post.return_value = response(JPEG, filename="photo.jpg", mime="image/jpeg")
        first, second = await asyncio.gather(self.call(), self.call())
        self.assertEqual(first, second)
        self.assert_safe_tool_result(first)
        self.client.post.assert_called_once()
        self.assertEqual(len(self.display()), 1)
        self.assertIn("[[imessage_attachment_2]]", await self.call(43))
        self.assertEqual(len(self.display()), 2)

    async def test_never_saves_oversize_partial_redirected_or_compressed_transfers(self):
        for rejected in (
            response(**{"Content-Length": "150000000"}),
            response(b"short", **{"Content-Length": "10"}),
            response(b"overrun", **{"Content-Length": "4"}),
            response(status=302, Location="https://other.example.test/"),
            response(**{"Content-Encoding": "gzip"}),
        ):
            with self.subTest(status=rejected.status, headers=rejected.headers):
                self.client.post.return_value = rejected
                self.assertNotIn("[[imessage_attachment_", await self.call())
        self.assertEqual(self.saved, [])
        self.assertEqual(self.display(), [])

    async def test_large_original_only_emits_a_private_file_card(self):
        self.client.post.side_effect = [
            json_response({"error": "attachment_too_large"}, 413),
            response(status=401),
            json_response({"url": DOWNLOAD_URL, "expires_at": int(time()) + DOWNLOAD_TTL}),
        ]
        self.oauth.side_effect = [
            {"access_token": "expired-fixture-token"},
            {"access_token": "refreshed-fixture-token"},
        ]
        first, second = await asyncio.gather(self.call(), self.call())
        self.assertEqual(first, second)
        self.assertIn("90 days", first)
        self.assertNotIn(DOWNLOAD_KEY, first)
        self.assertNotIn(DOWNLOAD_URL, first)
        self.assertNotIn("[[imessage_attachment_", first)
        self.event_emitter.assert_awaited_once_with({
            "type": "chat:message:files",
            "data": {"files": [{
                "type": "file",
                "name": "Download iMessage original",
                "url": DOWNLOAD_URL,
                "imessage_download": True,
            }]},
        })
        invocation = self.client.post.call_args
        self.assertEqual(invocation.args, ("https://relay.example.test/mcp/attachment-link",))
        self.assertEqual(invocation.kwargs["json"], {"attachment_id": 42})
        self.assertEqual(invocation.kwargs["headers"]["Authorization"], "Bearer refreshed-fixture-token")
        self.assertFalse(invocation.kwargs["allow_redirects"])
        self.assertEqual(self.client.post.call_count, 3)
        self.assertEqual(self.display(), [])
        self.assertEqual(self.saved, [])

    async def test_later_download_cards_keep_existing_assistant_files(self):
        prior = {"type": "image", "url": "/generated/photo.png"}
        self.message_files["fixture-reply"] = [prior]
        second_url = DOWNLOAD_URL.replace("4242c629", "4343c629")
        self.client.post.side_effect = [
            json_response({"error": "attachment_too_large"}, 413),
            json_response({"url": DOWNLOAD_URL, "expires_at": int(time()) + DOWNLOAD_TTL}),
            json_response({"error": "attachment_too_large"}, 413),
            json_response({"url": second_url, "expires_at": int(time()) + DOWNLOAD_TTL}),
        ]
        await asyncio.gather(self.call(42), self.call(43))
        sent = [event.args[0]["data"]["files"] for event in self.event_emitter.await_args_list]
        self.assertEqual([file["url"] for file in sent[0]], [prior["url"], DOWNLOAD_URL])
        self.assertEqual([file["url"] for file in sent[1]], [prior["url"], DOWNLOAD_URL, second_url])
        self.assertEqual(self.message_files["fixture-reply"], sent[1])

    async def test_download_link_must_point_to_the_configured_https_relay(self):
        for invalid in (
            DOWNLOAD_PATH,
            f"http://relay.example.test{DOWNLOAD_PATH}",
            f"https://relay.example.test.evil.test{DOWNLOAD_PATH}",
            f"https://relay.example.test@evil.test{DOWNLOAD_PATH}",
            DOWNLOAD_URL + "&extra=1",
            DOWNLOAD_URL + "#fragment",
        ):
            with self.subTest(invalid=invalid):
                self.client.post.side_effect = [
                    json_response({"error": "attachment_too_large"}, 413),
                    json_response({"url": invalid, "expires_at": int(time()) + DOWNLOAD_TTL}),
                ]
                result = await self.call()
                self.assertIn("could not create a download link", result)
                self.assertNotIn(DOWNLOAD_KEY, result)
        self.event_emitter.assert_not_awaited()
        self.assertEqual(self.saved, [])

    async def test_relay_rejects_attachments_above_the_download_limit(self):
        self.client.post.side_effect = [
            json_response({"error": "attachment_too_large"}, 413),
            json_response({"error": "attachment_too_large"}, 413),
        ]
        self.assertIn("5 GB", await self.call())
        self.event_emitter.assert_not_awaited()
        self.assertEqual(self.saved, [])

    async def test_open_webui_upload_limit_falls_back_to_a_download_card(self):
        self.client.post.side_effect = [
            response(JPEG, filename="photo.jpg", mime="image/jpeg"),
            json_response({"url": DOWNLOAD_URL, "expires_at": int(time()) + DOWNLOAD_TTL}),
        ]
        self.plugin.upload_file_handler.side_effect = self.plugin.HTTPException(413)
        self.assertIn("download card", await self.call())
        self.event_emitter.assert_awaited_once()
        self.assertEqual(self.display(), [])
        self.assertEqual(self.saved, [])

    async def test_audio_upload_limit_keeps_the_transcript_with_the_download_card(self):
        transcript = "Synthetic voice note"
        self.client.post.side_effect = [
            response(b"synthetic MP3", filename="fixture.mp3", mime="audio/mpeg"),
            json_response({"url": DOWNLOAD_URL, "expires_at": int(time()) + DOWNLOAD_TTL}),
            json_response({"text": transcript}),
        ]
        async def reject_audio(request, **kwargs):
            if kwargs["file"].filename == "fixture.mp3":
                raise self.plugin.HTTPException(413)
            return await self.save(request, **kwargs)

        self.plugin.upload_file_handler.side_effect = reject_audio
        result = await self.call()
        self.assertIn("download card", result)
        self.assertIn("transcript file", result)
        self.assertNotIn(DOWNLOAD_URL, result)
        self.assertNotIn(transcript, result)
        self.assertEqual(self.display(), [])
        card, transcript_card = self.message_files["fixture-reply"]
        self.assertEqual(card["url"], DOWNLOAD_URL)
        self.assertEqual(transcript_card["id"], self.file_ids[0])
        self.event_emitter.assert_awaited_once()
        self.assertEqual(self.saved, [("Transcript.txt", "text/plain", transcript.encode())])

    async def test_transcript_upload_failure_keeps_the_audio_card(self):
        self.client.post.side_effect = [
            response(b"synthetic MP3", filename="fixture.mp3", mime="audio/mpeg"),
            json_response({"text": "Synthetic voice note"}),
        ]

        async def reject_transcript(request, **kwargs):
            if kwargs["file"].filename == "Transcript.txt":
                raise self.plugin.HTTPException(413)
            return await self.save(request, **kwargs)

        self.plugin.upload_file_handler.side_effect = reject_transcript
        self.assertEqual(await self.call(), self.plugin.AUDIO_READY)
        audio, = self.message_files["fixture-reply"]
        self.assertEqual(audio["id"], self.file_ids[0])
        self.event_emitter.assert_awaited_once()

    async def test_unrelated_413_does_not_create_a_download_link(self):
        self.client.post.return_value = json_response({"error": "request_too_large"}, 413)
        self.assertEqual(await self.call(), "The Mac could not provide the attachment.")
        self.client.post.assert_called_once()
        self.event_emitter.assert_not_awaited()

    async def test_requires_filter_and_owned_reply_with_connection_access(self):
        self.request.state.imessage_attachment_filter_enabled = False
        self.assertIn("filter", await self.call())
        self.request.state.imessage_attachment_filter_enabled = True
        self.plugin.Chats.is_chat_owner.return_value = False
        await self.call()
        self.plugin.Chats.is_chat_owner.return_value = True
        self.plugin.Chats.get_message_by_id_and_message_id.return_value = {"role": "user"}
        await self.call()
        self.plugin.Chats.get_message_by_id_and_message_id.return_value = {"role": "assistant"}
        self.plugin.has_connection_access.return_value = False
        await self.call()
        self.plugin.has_connection_access.return_value = True
        self.oauth.return_value = None
        await self.call()
        self.client.post.assert_not_called()
        self.assertEqual(self.saved, [])

    async def test_tool_and_filter_place_photo_without_returning_file_refs_to_the_model(self):
        display_filter = load_plugin("attachment_display_filter").Filter()
        del self.request.state.imessage_attachment_filter_enabled
        await display_filter.request({"messages": []}, __request__=self.request)
        self.client.post.return_value = response(JPEG, filename="photo.jpg", mime="image/jpeg")
        self.assert_safe_tool_result(await self.call())
        chunks = []
        for raw in ("Before\n\n[[imessage_att", "achment_1]]\n\nAfter"):
            chunk = await display_filter.stream(
                {"choices": [{"delta": {"content": raw}, "finish_reason": None}]},
                __request__=self.request,
                __message_id__="fixture-reply",
            )
            chunks.append(chunk["choices"][0]["delta"]["content"])
        displayed = "".join(chunks)
        url = f"/api/v1/files/{self.file_ids[0]}/content"
        image_position = displayed.index(f"![iMessage photo]({url})")
        self.assertLess(displayed.index("Before"), image_position)
        self.assertLess(image_position, displayed.index("After"))
        self.assertNotIn("Download original", displayed)
        request_body = {"messages": [{"role": "assistant", "content": displayed}]}
        await display_filter.request(request_body, __request__=self.request)
        model_history = request_body["messages"][0]["content"]
        self.assertIn("Before", model_history)
        self.assertIn("After", model_history)
        self.assertNotIn(self.file_ids[0], model_history)
        self.assertNotIn("imessage_attachment_", model_history)


if __name__ == "__main__":
    unittest.main()
