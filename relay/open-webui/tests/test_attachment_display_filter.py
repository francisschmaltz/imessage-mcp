import asyncio
import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest


ROOT = Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location("attachment_display_filter", ROOT / "attachment_display_filter.py")
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)

PHOTO = "bb5f043c-ec31-434e-a807-46f36b3ed34d"
PDF = "5d13b3d9-66d9-4053-b9c7-14ef9e4531af"
PREVIEW = "8b673b64-4830-456f-b259-b85c4d300a5a"
PHOTO_MARKER = "[[imessage_attachment_1]]"
PDF_MARKER = "[[imessage_attachment_2]]"
PHOTO_LINK = f"![iMessage photo](/api/v1/files/{PHOTO}/content)"
PDF_LINK = f"[Download original](/api/v1/files/{PDF}/content?attachment=true)"


def choice(text=None, finish=None):
    return {"choices": [{"index": 0, "delta": {"content": text}, "finish_reason": finish}]}


def item(text, item_id="msg_1"):
    return {"id": item_id, "type": "message", "role": "assistant", "content": [{"type": "output_text", "text": text}]}


def response(event_type, text):
    return {"type": event_type, "response": {"output": [item(text)]}}


class AttachmentDisplayTest(unittest.TestCase):
    def setUp(self):
        self.filter = MODULE.Filter()
        self.request = SimpleNamespace(state=SimpleNamespace(imessage_attachment_display={
            "reply": [
                {"marker": PHOTO_MARKER, "original_id": PHOTO, "image_id": PHOTO, "kind": "image"},
                {"marker": PDF_MARKER, "original_id": PDF, "image_id": None, "kind": "pdf"},
            ],
        }))

    def stream(self, event, reply="reply"):
        return asyncio.run(self.filter.stream(event, __request__=self.request, __message_id__=reply))

    def test_chat_stream_replaces_split_marker_and_appends_once_at_stop(self):
        chunks = []
        for character in f"Before\n{PHOTO_MARKER}\nAfter\n{PHOTO_MARKER}":
            event = self.stream(choice(character))
            chunks.append(event["choices"][0]["delta"]["content"])
        tool_event = self.stream(choice(finish="tool_calls"))
        self.assertNotIn(PDF_LINK, str(tool_event))
        finish_event = self.stream(choice(finish="stop"))
        chunks.append(finish_event["choices"][0]["delta"]["content"])
        text = "".join(chunks)
        self.assertLess(text.index("Before"), text.index(PHOTO_LINK))
        self.assertLess(text.index(PHOTO_LINK), text.index("After"))
        self.assertEqual(1, text.count(PHOTO_LINK))
        self.assertEqual(1, text.count(PDF_LINK))
        self.assertNotIn(f"[Download original](/api/v1/files/{PHOTO}/content?attachment=true)", text)
        self.assertNotIn("[Open PDF]", text)
        self.assertNotIn(PDF_LINK, str(self.stream(choice(finish="stop"))))

    def test_jpeg_preview_keeps_the_original_download_link(self):
        self.request.state.imessage_attachment_display["reply"][0]["image_id"] = PREVIEW
        event = self.stream(choice(f"{PHOTO_MARKER}\n"))
        text = event["choices"][0]["delta"]["content"]
        self.assertIn(f"![iMessage photo](/api/v1/files/{PREVIEW}/content)", text)
        self.assertIn(f"[Download original](/api/v1/files/{PHOTO}/content?attachment=true)", text)

    def test_marker_in_a_code_fence_gets_a_preview_after_the_fence(self):
        for ending in ("\n```", ""):
            with self.subTest(ending=ending):
                self.request.state.imessage_attachment_streams = {}
                text = f"```arduino\nExample\n{PHOTO_MARKER}{ending}"
                streamed = "".join(
                    self.stream(choice(char))["choices"][0]["delta"]["content"]
                    for char in text
                )
                tail = self.stream(choice(finish="stop"))["choices"][0]["delta"]["content"]
                result = streamed + tail
                self.assertEqual(2, result.count("```"))
                self.assertNotIn(PHOTO_LINK, streamed)
                self.assertNotIn(PHOTO_MARKER, result)
                self.assertLess(result.rindex("```"), result.index(PHOTO_LINK))

    def test_responses_snapshots_preserve_preview_and_final_fallback(self):
        source = f"Before {PHOTO_MARKER} after"
        for text in ("Before [[imessage_", "attachment_1]] after"):
            self.stream({"type": "response.output_text.delta", "item_id": "msg_1", "delta": text})
        for event in (
            {"type": "response.output_text.done", "item_id": "msg_1", "text": source},
            {"type": "response.content_part.done", "item_id": "msg_1", "part": {"type": "output_text", "text": source}},
            {"type": "response.output_item.done", "item": item(source)},
        ):
            self.assertIn(PHOTO_LINK, str(self.stream(event)))
        intermediate = response("response.completed", source)
        intermediate["response"]["output"].append({"type": "function_call", "id": "call"})
        self.assertNotIn(PDF_LINK, str(self.stream(intermediate)))
        complete = response("response.completed", source)
        for _ in range(2):
            output = self.stream(complete)["response"]["output"][0]["content"][0]["text"]
            self.assertEqual(1, output.count(PHOTO_LINK))
            self.assertEqual(1, output.count(PDF_LINK))
            self.assertNotIn(PHOTO_MARKER, output)

    def test_outlet_saves_markdown_and_request_removes_only_assistant_display_links(self):
        text = f"Before\n{PHOTO_MARKER}\nAfter."
        reply = {"id": "reply", "role": "assistant", "content": text, "output": [item(text)]}
        saved = {"id": "reply", "messages": [reply]}
        for _ in range(2):
            asyncio.run(self.filter.outlet(saved, __request__=self.request))
        self.assertEqual(reply["output"][0]["content"][0]["text"], reply["content"])
        self.assertEqual(1, reply["content"].count(PHOTO_LINK))
        self.assertIn(PDF_LINK, reply["content"])
        reply["content"] += f"\n[Open PDF](/api/v1/files/{PDF}/content)"
        user = {"role": "user", "content": PHOTO_LINK}
        asyncio.run(self.filter.request({"messages": [user, reply]}, __request__=self.request))
        self.assertTrue(self.request.state.imessage_attachment_filter_enabled)
        self.assertEqual(PHOTO_LINK, user["content"])
        self.assertIn("Before", reply["content"])
        self.assertNotIn(PHOTO, str(reply))
        self.assertNotIn(PDF, str(reply))

    def test_unrelated_reply_does_not_see_prepared_files(self):
        event = choice(PHOTO_MARKER, finish="stop")
        self.assertEqual(choice(PHOTO_MARKER, finish="stop"), self.stream(event, reply="other"))

    def test_inlet_and_request_remove_private_cards_before_retrieval_and_model_history(self):
        url = f"https://relay.example.test/a/{PHOTO}?key={'A' * 43}"
        large_download = {"type": "file", "url": url, "imessage_download": True}
        audio = {"type": "file", "id": PHOTO, "meta": {"content_type": "audio/wav"}, "imessage_download": True}
        unrelated = {"type": "file", "id": PDF}
        for hook in (self.filter.inlet, self.filter.request):
            with self.subTest(hook=hook.__name__):
                body = {
                    "files": [large_download, audio, unrelated],
                    "metadata": {"files": [large_download, audio, unrelated]},
                    "messages": [{"role": "assistant", "content": "File ready.", "files": [audio]}],
                    "input": [{"role": "assistant", "content": "File ready.", "files": [audio]}],
                }
                asyncio.run(hook(body))
                self.assertNotIn(url, str(body))
                self.assertNotIn(PHOTO, str(body))
                self.assertEqual(body["files"], [unrelated])
                self.assertEqual(body["metadata"]["files"], [unrelated])
                self.assertEqual(body["messages"][0]["content"], "File ready.")

    def test_empty_responses_snapshot_keeps_existing_output_and_saves_fallback(self):
        completed = {"type": "response.completed", "response": {"output": []}}
        self.assertEqual({"type": "response.completed", "response": {"output": []}}, self.stream(completed))
        reasoning = {"type": "reasoning", "id": "reasoning", "status": "completed"}
        reply = {"id": "reply", "role": "assistant", "content": "", "output": [reasoning]}
        saved = {"id": "reply", "messages": [reply]}
        for _ in range(2):
            asyncio.run(self.filter.outlet(saved, __request__=self.request))
        self.assertEqual(reasoning, reply["output"][0])
        self.assertEqual(2, len(reply["output"]))
        self.assertIn(PHOTO_LINK, reply["output"][1]["content"][0]["text"])
