"""
title: iMessage attachment display
description: Put private iMessage files in the displayed reply.
version: 1.0.1
required_open_webui_version: 0.12.0
"""

import re


FILE_ID = r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}"
MARKER = re.compile(r"\[\[imessage_attachment_[1-9][0-9]{0,5}\]\]")
FENCE_PREFIX = re.compile(r"^ {0,3}(`{3,}|~{3,})")
DISPLAY_LINK = re.compile(
    rf"(?:!\[iMessage photo\]|\[(?:Open PDF|Play video|Download original)\])"
    rf"\(/api/v1/files/{FILE_ID}/content(?:\?attachment=true)?\)"
)


def _display_blocks(request, message_id):
    records = getattr(request.state, "imessage_attachment_display", {}).get(message_id, ())
    blocks = {}
    for record in records:
        marker = record["marker"]
        original_id = record["original_id"]
        image_id = record.get("image_id")
        if not MARKER.fullmatch(marker) or not re.fullmatch(FILE_ID, original_id):
            continue
        original = f"/api/v1/files/{original_id}/content"
        lines = []
        if image_id and re.fullmatch(FILE_ID, image_id):
            lines.append(f"![iMessage photo](/api/v1/files/{image_id}/content)")
        if record.get("kind") == "video":
            lines.append(f"[Play video]({original})")
        if image_id != original_id:
            lines.append(f"[Download original]({original}?attachment=true)")
        blocks[marker] = "\n\n" + "\n\n".join(lines) + "\n\n"
    return blocks


def _assistant_parts(output):
    for item in output or ():
        if item.get("type") == "message" and item.get("role") == "assistant":
            for index, part in enumerate(item.get("content") or ()):
                if part.get("type") == "output_text" and isinstance(part.get("text"), str):
                    yield (item.get("id"), index), part


def _scrub(text):
    return MARKER.sub("", DISPLAY_LINK.sub("", text))


def _strip_download_cards(container):
    files = container.get("files")
    if isinstance(files, list):
        container["files"] = [
            file for file in files
            if not (isinstance(file, dict) and file.get("imessage_download") is True)
        ]


class _Fence:
    def __init__(self):
        self.delimiter = ""
        self.prefix = ""
        self.trailing_text = False

    def feed(self, text):
        lines = text.split("\n")
        for index, line in enumerate(lines):
            room = 128 - len(self.prefix)
            self.prefix += line[:room]
            self.trailing_text = self.trailing_text or bool(line[room:].strip())
            if index == len(lines) - 1:
                break
            match = FENCE_PREFIX.match(self.prefix)
            if match:
                marker = match.group(1)
                rest = self.prefix[match.end():]
                if self.delimiter:
                    if (marker.startswith(self.delimiter) and not rest.strip()
                            and not self.trailing_text):
                        self.delimiter = ""
                elif marker[0] == "~" or "`" not in rest:
                    self.delimiter = marker
            self.prefix = ""
            self.trailing_text = False

    def render_markers(self, text, replace):
        previous_end = 0

        def render(match):
            nonlocal previous_end
            self.feed(text[previous_end:match.start()])
            previous_end = match.end()
            self.feed(match.group())
            return "" if self.delimiter else replace(match)

        result = MARKER.sub(render, text)
        self.feed(text[previous_end:])
        return result

    def close_before_attachment(self):
        self.feed("\n")
        return f"\n{self.delimiter}\n" if self.delimiter else ""


class _ReplyStream:
    def __init__(self):
        self.tails = {}
        self.placement = {}
        self.delta_markers = set()
        self.fallbacks = {}
        self.fences = {}

    def _render(self, text, part, blocks, fence, seen):
        def replace(match):
            marker = match.group()
            if marker not in blocks or marker in seen:
                return ""
            if self.placement.setdefault(marker, part) != part:
                return ""
            seen.add(marker)
            return blocks[marker]

        return fence.render_markers(text, replace)

    def delta(self, text, part, blocks, finish=False):
        text = self.tails.pop(part, "") + text
        if not finish:
            # Keep only a suffix which could be the start of a known marker.
            held = max(
                (length for marker in blocks for length in range(1, len(marker))
                 if text.endswith(marker[:length])),
                default=0,
            )
            if held:
                self.tails[part] = text[-held:]
                text = text[:-held]
        fence = self.fences.get(part)
        if fence is None:
            fence = _Fence()
            self.fences[part] = fence
        return self._render(text, part, blocks, fence, self.delta_markers)

    def snapshot(self, text, part, blocks):
        # The Responses API repeats each text part on its done events. Render
        # the original marker again so the snapshot agrees with the deltas.
        self.tails.pop(part, None)
        fence = _Fence()
        text = self._render(text, part, blocks, fence, set())
        fallback = "".join(
            blocks[marker] for marker in self.fallbacks.get(part, ()) if blocks[marker].strip() not in text
        )
        return text + (fence.close_before_attachment() + fallback if fallback else "")

    def append_missing(self, part, blocks, snapshot=None):
        missing = [marker for marker in blocks if marker not in self.placement]
        if not missing:
            return ""
        for marker in missing:
            self.placement[marker] = part
        self.fallbacks.setdefault(part, []).extend(missing)
        if snapshot is None:
            fence = self.fences[part]
        else:
            fence = _Fence()
            fence.feed(snapshot)
        return fence.close_before_attachment() + "".join(blocks[marker] for marker in missing)


def _chat_chunk(event, reply, blocks):
    for choice in event.get("choices") or ():
        part = ("chat", choice.get("index", 0))
        delta = choice.get("delta") or {}
        text = delta.get("content")
        finish = choice.get("finish_reason")
        if isinstance(text, str) or finish:
            display = reply.delta(text if isinstance(text, str) else "", part, blocks, finish=bool(finish))
            if finish in {"stop", "length"}:
                display += reply.append_missing(part, blocks)
            if display or isinstance(text, str):
                delta["content"] = display
                choice["delta"] = delta


def _responses_event(event, reply, blocks):
    kind = event.get("type")
    part = (event.get("item_id"), event.get("content_index", 0))
    if kind == "response.output_text.delta":
        event["delta"] = reply.delta(event["delta"], part, blocks)
    elif kind == "response.output_text.done":
        event["text"] = reply.snapshot(event["text"], part, blocks)
    elif kind == "response.content_part.done":
        value = event.get("part") or {}
        if value.get("type") == "output_text":
            value["text"] = reply.snapshot(value["text"], part, blocks)
    elif kind == "response.output_item.done":
        for key, value in _assistant_parts([event["item"]]):
            value["text"] = reply.snapshot(value["text"], key, blocks)
    elif kind in {"response.completed", "response.incomplete"}:
        response = event.get("response") or {}
        output = response.get("output") or []
        parts = list(_assistant_parts(output))
        for key, value in parts:
            value["text"] = reply.snapshot(value["text"], key, blocks)
        more_tools = any(
            item.get("type") in {"function_call", "custom_tool_call", "mcp_approval_request"}
            for item in output
        )
        reached_limit = (response.get("incomplete_details") or {}).get("reason") == "max_output_tokens"
        if parts and not more_tools and (kind == "response.completed" or reached_limit):
            key, value = parts[-1]
            value["text"] += reply.append_missing(key, blocks, snapshot=value["text"])


def _saved_display(texts, blocks):
    # Streamed replies already contain these blocks. Also handle non-streamed
    # replies and providers which omit the terminal stream event.
    shown = {marker for marker, block in blocks.items() if any(block.strip() in text for text in texts)}

    def replace(match):
        marker = match.group()
        if marker not in blocks or marker in shown:
            return ""
        shown.add(marker)
        return blocks[marker]

    result = [_Fence().render_markers(text, replace) for text in texts]
    fallback = "".join(block for marker, block in blocks.items() if marker not in shown)
    if fallback:
        fence = _Fence()
        fence.feed(result[-1])
        result[-1] += fence.close_before_attachment() + fallback
    return result


class Filter:
    async def inlet(self, body):
        # Open WebUI collects files for retrieval before the provider request hook.
        return await self.request(body)

    async def request(self, body, __request__=None):
        if __request__ is not None:
            __request__.state.imessage_attachment_filter_enabled = True
        _strip_download_cards(body)
        metadata = body.get("metadata")
        if isinstance(metadata, dict):
            _strip_download_cards(metadata)
        for key in ("messages", "input"):
            messages = body.get(key)
            if not isinstance(messages, list):
                continue
            for message in messages:
                if not isinstance(message, dict) or message.get("role") != "assistant":
                    continue
                _strip_download_cards(message)
                content = message.get("content")
                if isinstance(content, str):
                    message["content"] = _scrub(content)
                elif isinstance(content, list):
                    for part in content:
                        if (isinstance(part, dict) and part.get("type") in {"text", "output_text"}
                                and isinstance(part.get("text"), str)):
                            part["text"] = _scrub(part["text"])
                for _, part in _assistant_parts(message.get("output")):
                    part["text"] = _scrub(part["text"])
        return body

    async def stream(self, event, __request__=None, __message_id__=None):
        if __request__ is None or not __message_id__ or not isinstance(event, dict):
            return event
        blocks = _display_blocks(__request__, __message_id__)
        if not blocks:
            return event
        state = __request__.state
        if not hasattr(state, "imessage_attachment_streams"):
            state.imessage_attachment_streams = {}
        reply = state.imessage_attachment_streams.get(__message_id__)
        if reply is None:
            reply = _ReplyStream()
            state.imessage_attachment_streams[__message_id__] = reply
        if "choices" in event:
            _chat_chunk(event, reply, blocks)
        else:
            _responses_event(event, reply, blocks)
        return event

    async def outlet(self, body, __request__=None, __message_id__=None):
        message_id = body.get("id") or __message_id__
        if __request__ is None or not message_id:
            return body
        blocks = _display_blocks(__request__, message_id)
        if not blocks:
            return body
        for message in body.get("messages") or ():
            if message.get("id") != message_id or message.get("role") != "assistant":
                continue
            if message.get("error") or message.get("finish_reason") in {"tool_calls", "content_filter", "error"}:
                break
            parts = [part for _, part in _assistant_parts(message.get("output"))]
            if parts:
                for part, text in zip(parts, _saved_display([part["text"] for part in parts], blocks)):
                    part["text"] = text
            content = message.get("content")
            if isinstance(content, str) or not parts:
                message["content"] = _saved_display([content if isinstance(content, str) else ""], blocks)[0]
            if not parts and message.get("output"):
                # An empty terminal Responses snapshot can follow earlier
                # output. Keep those items and add the saved display as text.
                message["output"].append({
                    "id": f"msg_{message_id}_imessage_attachments",
                    "type": "message",
                    "role": "assistant",
                    "status": "completed",
                    "content": [{"type": "output_text", "text": message["content"]}],
                })
            break
        return body
