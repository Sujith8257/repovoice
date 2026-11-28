"""Tests for voice_infra_mcp.client."""

from __future__ import annotations

import asyncio
import base64
import json

import pytest
import websockets

from voice_infra_mcp import VoiceAgentClient, VoiceEvent


class TestSerialization:
    def test_serialize_text(self) -> None:
        raw = VoiceAgentClient.serialize_text("hello world")
        assert json.loads(raw) == {"type": "text", "text": "hello world"}

    def test_serialize_text_invalid_type(self) -> None:
        with pytest.raises(TypeError):
            VoiceAgentClient.serialize_text(123)  # type: ignore[arg-type]

    def test_serialize_audio(self) -> None:
        pcm = b"\x00\x01\x02\xff"
        raw = VoiceAgentClient.serialize_audio(pcm)
        payload = json.loads(raw)
        assert payload["type"] == "audio"
        assert base64.b64decode(payload["audio"]) == pcm

    def test_serialize_audio_invalid_type(self) -> None:
        with pytest.raises(TypeError):
            VoiceAgentClient.serialize_audio("not-bytes")  # type: ignore[arg-type]

    def test_serialize_tool_confirmation_approved(self) -> None:
        raw = VoiceAgentClient.serialize_tool_confirmation("call-42", "tok-1", approved=True)
        assert json.loads(raw) == {
            "type": "confirm_tool_call",
            "callId": "call-42",
            "confirmationToken": "tok-1",
            "approved": True,
        }

    def test_serialize_tool_confirmation_denied(self) -> None:
        raw = VoiceAgentClient.serialize_tool_confirmation("call-99", "tok-2", approved=False)
        assert json.loads(raw) == {
            "type": "confirm_tool_call",
            "callId": "call-99",
            "confirmationToken": "tok-2",
            "approved": False,
        }

    def test_serialize_tool_confirmation_empty_call_id(self) -> None:
        with pytest.raises(ValueError):
            VoiceAgentClient.serialize_tool_confirmation("")


class TestEventParsing:
    def test_parse_transcript_event(self) -> None:
        event = VoiceEvent.from_raw(
            json.dumps(
                {
                    "type": "transcript",
                    "role": "assistant",
                    "text": "Checking that now.",
                    "is_final": True,
                }
            )
        )
        assert event.type == "transcript"
        assert event.role == "assistant"
        assert event.text == "Checking that now."
        assert event.is_final is True

    def test_parse_audio_json_and_binary(self) -> None:
        sample = b"RIFF\x00\x00\x00\x00"
        json_event = VoiceEvent.from_raw(
            json.dumps({"type": "audio", "data": base64.b64encode(sample).decode("ascii")})
        )
        assert json_event.type == "audio"
        assert json_event.audio == sample

        bin_event = VoiceEvent.from_raw(sample)
        assert bin_event.type == "audio"
        assert bin_event.audio == sample

    def test_parse_confirmation_required_event(self) -> None:
        event = VoiceEvent.from_raw(
            json.dumps(
                {
                    "type": "confirmation_required",
                    "call_id": "call-7",
                    "tool_name": "delete_record",
                    "arguments": {"id": "rec_123"},
                    "risk_level": "destructive",
                }
            )
        )
        assert event.type == "confirmation_required"
        assert event.call_id == "call-7"
        assert event.tool_name == "delete_record"
        assert event.arguments == {"id": "rec_123"}
        assert event.risk_level == "destructive"

    def test_parse_error_event(self) -> None:
        event = VoiceEvent.from_raw(
            json.dumps({"type": "error", "code": "unauthorized", "error": "Invalid API key"})
        )
        assert event.type == "error"
        assert event.code == "unauthorized"
        assert event.error == "Invalid API key"

    def test_parse_camel_case_and_invalid_frames(self) -> None:
        ev = VoiceEvent.from_raw(
            json.dumps(
                {
                    "type": "confirmation_required",
                    "callId": "call-9",
                    "confirmationToken": "tok-9",
                    "tool": "delete_user",
                    "riskLevel": "destructive",
                    "arguments": {"id": "1"},
                }
            )
        )
        assert ev.call_id == "call-9"
        assert ev.confirmation_token == "tok-9"
        assert ev.tool_name == "delete_user"
        assert ev.risk_level == "destructive"

        bad_json = VoiceEvent.from_raw("{not-json")
        assert bad_json.type == "error"
        assert bad_json.error is not None

        bad_b64 = VoiceEvent.from_raw(json.dumps({"type": "audio", "audio": "!!!"}))
        assert bad_b64.type == "error"
        assert bad_b64.error is not None


class TestWebSocketRoundTrip:
    async def test_round_trip_with_callbacks_and_iteration(self) -> None:
        received_headers: dict[str, str] = {}
        server_received: list[dict[str, object]] = []

        async def handler(websocket: websockets.WebSocketServerProtocol) -> None:
            headers = getattr(websocket, "request_headers", None)
            if headers is None and hasattr(websocket, "request"):
                headers = websocket.request.headers
            if headers is not None:
                received_headers["authorization"] = headers.get("Authorization", "")

            async for raw in websocket:
                msg = json.loads(raw)
                server_received.append(msg)

                if msg["type"] == "text":
                    await websocket.send(
                        json.dumps(
                            {
                                "type": "transcript",
                                "role": "assistant",
                                "text": f"Echo: {msg['text']}",
                                "is_final": True,
                            }
                        )
                    )
                    await websocket.send(
                        json.dumps(
                            {
                                "type": "confirmation_required",
                                "call_id": "call-1",
                                "tool_name": "send_email",
                                "arguments": {"to": "a@example.com"},
                                "risk_level": "write",
                            }
                        )
                    )
                elif msg["type"] == "confirm_tool_call":
                    await websocket.send(
                        json.dumps(
                            {
                                "type": "tool_call",
                                "callId": msg["callId"],
                                "tool": "send_email",
                                "result": {"sent": msg["approved"]},
                            }
                        )
                    )
                elif msg["type"] == "audio":
                    await websocket.send(
                        json.dumps(
                            {
                                "type": "audio",
                                "audio": msg["audio"],
                                "format": "pcm16",
                                "sampleRate": 24000,
                            }
                        )
                    )
                    await websocket.send(
                        json.dumps({"type": "error", "code": "done", "error": "end of stream"})
                    )
                    await websocket.close()

        async with websockets.serve(handler, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            url = f"ws://127.0.0.1:{port}"

            transcript_events: list[VoiceEvent] = []
            all_events: list[VoiceEvent] = []

            async with VoiceAgentClient(url, api_key="secret-token") as client:
                assert client.connected

                @client.on("transcript")
                async def on_transcript(ev: VoiceEvent) -> None:
                    transcript_events.append(ev)

                client.on("*", lambda ev: all_events.append(ev))

                await client.send_text("hello")

                seen: list[VoiceEvent] = []
                async for event in client:
                    seen.append(event)
                    if event.type == "confirmation_required" and event.call_id:
                        await client.confirm_tool_call(event.call_id, approved=True)
                    elif event.type == "tool_call":
                        await client.send_audio(b"\x10\x20\x30")
                    elif event.type == "error":
                        break

                await client.close()
                assert not client.connected

            assert received_headers.get("authorization") == "Bearer secret-token"
            assert [m["type"] for m in server_received] == ["text", "confirm_tool_call", "audio"]
            assert server_received[1] == {
                "type": "confirm_tool_call",
                "callId": "call-1",
                "confirmationToken": "",
                "approved": True,
            }
            assert len(transcript_events) == 1
            assert transcript_events[0].text == "Echo: hello"
            assert [e.type for e in seen] == [
                "transcript",
                "confirmation_required",
                "tool_call",
                "audio",
                "error",
            ]
            assert seen[3].audio == b"\x10\x20\x30"
            assert len(all_events) == len(seen)
