# voice-infra-mcp

Async Python client SDK for connecting to a Voice Infra MCP WebSocket gateway.

## Installation

```bash
pip install voice-infra-mcp
```

For local development and running tests:

```bash
pip install -e ".[dev]"
```

## Quickstart

```python
import asyncio
from voice_infra_mcp import VoiceAgentClient, VoiceEvent


async def main() -> None:
    async with VoiceAgentClient("ws://localhost:4100/v1/voice/session", api_key="your-api-key") as client:
        @client.on("transcript")
        async def on_transcript(event: VoiceEvent) -> None:
            print(f"[{event.role}] {event.text}")

        await client.send_text("List my recent invoices")

        async for event in client:
            if event.type == "confirmation_required" and event.call_id:
                await client.confirm_tool_call(
                    event.call_id,
                    event.confirmation_token or "",
                    approved=True,
                )
            elif event.type == "error":
                print(f"Error: {event.error}")
                break


asyncio.run(main())
```

## API

- `VoiceAgentClient(url, api_key=None)`
  - `await client.connect()` / `async with VoiceAgentClient(...) as client:`
  - `await client.send_audio(audio_bytes)`
  - `await client.send_text(text)`
  - `await client.confirm_tool_call(call_id, confirmation_token="", approved=True)`
  - `client.on(event_type, callback=None)` / `client.off(event_type, callback)`
  - `async for event in client:` or `async for event in client.events():`
  - `await client.listen()`
  - `await client.close()`

Supported event types: `transcript`, `audio`, `tool_call`, `confirmation_required`, `error`.

## Running Tests

```bash
pytest
```
