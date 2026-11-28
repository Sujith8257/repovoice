"""Async WebSocket client for Voice Infra MCP."""

from __future__ import annotations

import base64
import inspect
import json
from collections import defaultdict
from dataclasses import dataclass, field
from typing import Any, AsyncIterator, Awaitable, Callable, Literal
from urllib.parse import urlparse, urlunparse

import httpx
import websockets
from websockets.exceptions import ConnectionClosed

EventType = Literal[
    "transcript",
    "audio",
    "tool_call",
    "confirmation_required",
    "error",
]

KNOWN_EVENT_TYPES: frozenset[str] = frozenset(
    {"transcript", "audio", "tool_call", "confirmation_required", "error"}
)


@dataclass(slots=True)
class VoiceEvent:
    """Normalized event emitted by a Voice Infra MCP server."""

    type: str
    data: dict[str, Any] = field(default_factory=dict)
    text: str | None = None
    role: str | None = None
    is_final: bool | None = None
    audio: bytes | None = None
    format: str | None = None
    sample_rate: int | None = None
    call_id: str | None = None
    confirmation_token: str | None = None
    tool_name: str | None = None
    arguments: dict[str, Any] | None = None
    result: Any = None
    risk_level: str | None = None
    error: str | None = None
    code: str | None = None

    @classmethod
    def from_raw(cls, raw: str | bytes) -> VoiceEvent:
        """Parse a raw WebSocket frame (JSON text or binary audio) into a VoiceEvent."""
        if isinstance(raw, (bytes, bytearray, memoryview)):
            audio_bytes = bytes(raw)
            return cls(type="audio", data={"size": len(audio_bytes)}, audio=audio_bytes)

        try:
            payload = json.loads(raw)
        except json.JSONDecodeError:
            return cls(
                type="error",
                data={"raw": raw},
                error="Received invalid JSON message from server",
            )
        if not isinstance(payload, dict):
            return cls(
                type="error",
                data={"raw": payload},
                error="Expected JSON object message from server",
            )

        event_type = str(payload.get("type", "error"))
        audio_bytes: bytes | None = None
        if event_type == "audio":
            encoded = payload.get("audio") or payload.get("data")
            if isinstance(encoded, str):
                try:
                    audio_bytes = base64.b64decode(encoded, validate=True)
                except Exception:
                    return cls(
                        type="error",
                        data=payload,
                        error="Received invalid base64 audio from server",
                    )

        is_final = payload.get("isFinal") if "isFinal" in payload else payload.get("is_final")
        sample_rate = (
            payload.get("sampleRate") if "sampleRate" in payload else payload.get("sample_rate")
        )

        return cls(
            type=event_type,
            data=payload,
            text=payload.get("text"),
            role=payload.get("role"),
            is_final=is_final,
            audio=audio_bytes,
            format=payload.get("format"),
            sample_rate=sample_rate,
            call_id=payload.get("callId") or payload.get("call_id"),
            confirmation_token=payload.get("confirmationToken") or payload.get("confirmation_token"),
            tool_name=payload.get("tool") or payload.get("tool_name") or payload.get("name"),
            arguments=payload.get("arguments"),
            result=payload.get("result"),
            risk_level=payload.get("riskLevel") or payload.get("risk_level"),
            error=payload.get("error") or payload.get("message") if event_type == "error" else None,
            code=payload.get("code"),
        )


EventCallback = Callable[[VoiceEvent], Awaitable[None] | None]


class VoiceAgentClient:
    """Async client for connecting to a Voice Infra MCP WebSocket gateway."""

    def __init__(self, url: str, api_key: str | None = None) -> None:
        self.url = url
        self.api_key = api_key
        self._ws: Any = None
        self._callbacks: dict[str, list[EventCallback]] = defaultdict(list)

    @property
    def connected(self) -> bool:
        """Return True if the WebSocket connection is currently open."""
        if self._ws is None:
            return False
        closed = getattr(self._ws, "closed", None)
        if closed is not None:
            return not bool(closed)
        state = getattr(self._ws, "state", None)
        if state is not None:
            return getattr(state, "name", "") == "OPEN"
        return True

    def _auth_headers(self) -> dict[str, str]:
        if not self.api_key:
            return {}
        return {"Authorization": f"Bearer {self.api_key}"}

    async def connect(self) -> VoiceAgentClient:
        """Open the WebSocket connection to the voice gateway."""
        if self.connected:
            return self

        headers = self._auth_headers()
        connect_kwargs: dict[str, Any] = {}
        if headers:
            sig = inspect.signature(websockets.connect)
            if "additional_headers" in sig.parameters:
                connect_kwargs["additional_headers"] = headers
            else:
                connect_kwargs["extra_headers"] = headers

        self._ws = await websockets.connect(self.url, **connect_kwargs)
        return self

    async def __aenter__(self) -> VoiceAgentClient:
        return await self.connect()

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        await self.close()

    def _require_connection(self) -> Any:
        if not self.connected or self._ws is None:
            raise RuntimeError("VoiceAgentClient is not connected. Call connect() first.")
        return self._ws

    @staticmethod
    def serialize_audio(audio_bytes: bytes) -> str:
        """Serialize raw audio bytes into a JSON protocol frame."""
        if not isinstance(audio_bytes, (bytes, bytearray, memoryview)):
            raise TypeError("audio_bytes must be bytes-like")
        encoded = base64.b64encode(bytes(audio_bytes)).decode("ascii")
        return json.dumps({"type": "audio", "audio": encoded})

    @staticmethod
    def serialize_text(text: str) -> str:
        """Serialize a user text message into a JSON protocol frame."""
        if not isinstance(text, str):
            raise TypeError("text must be a str")
        return json.dumps({"type": "text", "text": text})

    @staticmethod
    def serialize_tool_confirmation(
        call_id: str,
        confirmation_token: str = "",
        approved: bool = True,
    ) -> str:
        """Serialize a tool confirmation response into a JSON protocol frame."""
        if not call_id or not isinstance(call_id, str):
            raise ValueError("call_id must be a non-empty string")
        return json.dumps(
            {
                "type": "confirm_tool_call",
                "callId": call_id,
                "confirmationToken": confirmation_token,
                "approved": bool(approved),
            }
        )

    async def send_audio(self, audio_bytes: bytes) -> None:
        """Send an audio chunk to the voice agent."""
        ws = self._require_connection()
        await ws.send(self.serialize_audio(audio_bytes))

    async def send_text(self, text: str) -> None:
        """Send a text message to the voice agent."""
        ws = self._require_connection()
        await ws.send(self.serialize_text(text))

    async def confirm_tool_call(
        self,
        call_id: str,
        confirmation_token: str = "",
        approved: bool = True,
    ) -> None:
        """Approve or deny a pending tool call requested by the voice agent."""
        ws = self._require_connection()
        await ws.send(
            self.serialize_tool_confirmation(
                call_id,
                confirmation_token=confirmation_token,
                approved=approved,
            )
        )

    def on(
        self,
        event_type: EventType | Literal["*"],
        callback: EventCallback | None = None,
    ) -> EventCallback | Callable[[EventCallback], EventCallback]:
        """Register a callback for an event type (or '*' for all events).

        Can be used either as ``client.on("transcript", handler)`` or as a
        decorator ``@client.on("transcript")``.
        """
        if callback is not None:
            self._callbacks[event_type].append(callback)
            return callback

        def decorator(fn: EventCallback) -> EventCallback:
            self._callbacks[event_type].append(fn)
            return fn

        return decorator

    def off(self, event_type: str, callback: EventCallback) -> None:
        """Unregister a previously registered callback."""
        callbacks = self._callbacks.get(event_type)
        if callbacks and callback in callbacks:
            callbacks.remove(callback)

    async def _dispatch(self, event: VoiceEvent) -> None:
        handlers = list(self._callbacks.get(event.type, ())) + list(
            self._callbacks.get("*", ())
        )
        for handler in handlers:
            result = handler(event)
            if inspect.isawaitable(result):
                await result

    async def receive_event(self) -> VoiceEvent | None:
        """Receive and dispatch a single event, returning None when the socket closes."""
        ws = self._ws
        if ws is None:
            raise RuntimeError("VoiceAgentClient is not connected. Call connect() first.")
        try:
            raw = await ws.recv()
        except ConnectionClosed:
            return None

        event = VoiceEvent.from_raw(raw)
        await self._dispatch(event)
        return event

    async def events(self) -> AsyncIterator[VoiceEvent]:
        """Yield events from the server until the WebSocket connection closes."""
        while self._ws is not None:
            event = await self.receive_event()
            if event is None:
                break
            yield event

    def __aiter__(self) -> AsyncIterator[VoiceEvent]:
        return self.events()

    async def listen(self) -> None:
        """Consume all incoming events and invoke registered callbacks until closed."""
        async for _ in self.events():
            pass

    async def fetch_health(self, timeout: float = 5.0) -> dict[str, Any]:
        """Query the gateway HTTP ``/health`` endpoint derived from ``self.url``."""
        parsed = urlparse(self.url)
        http_scheme = "https" if parsed.scheme == "wss" else "http"
        health_url = urlunparse((http_scheme, parsed.netloc, "/health", "", "", ""))
        async with httpx.AsyncClient(headers=self._auth_headers(), timeout=timeout) as http:
            response = await http.get(health_url)
            response.raise_for_status()
            return response.json()

    async def close(self) -> None:
        """Close the WebSocket connection."""
        ws = self._ws
        self._ws = None
        if ws is not None:
            await ws.close()
