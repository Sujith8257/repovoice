import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { ElevenLabsAdapter } from '../src/adapters/elevenlabs.js';

describe('ElevenLabsAdapter', () => {
  let wss: WebSocketServer;
  let wsUrl: string;
  const receivedFromAdapter: Array<Record<string, unknown>> = [];

  beforeAll(async () => {
    wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => {
      wss.once('listening', () => resolve());
    });
    const addr = wss.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind mock ElevenLabs WebSocket server');
    }
    wsUrl = `ws://127.0.0.1:${addr.port}/v1/convai/conversation?agent_id=test-agent`;

    wss.on('connection', (socket) => {
      socket.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        receivedFromAdapter.push(msg);

        if (msg.type === 'conversation_initiation_client_data') {
          socket.send(JSON.stringify({ type: 'ping', ping_event: { event_id: 7 } }));
        }

        if (msg.type === 'user_message') {
          socket.send(
            JSON.stringify({
              type: 'client_tool_call',
              client_tool_call: {
                tool_call_id: 'el_call_1',
                tool_name: 'list_todos',
                parameters: { completed: false },
              },
            }),
          );
        }

        if (msg.type === 'client_tool_result') {
          socket.send(
            JSON.stringify({
              type: 'agent_response',
              agent_response_event: { agent_response: 'You have 2 pending todos.' },
            }),
          );
          socket.send(
            JSON.stringify({
              type: 'audio',
              audio_event: {
                audio_base_64: Buffer.from('PCM16_AUDIO').toString('base64'),
              },
            }),
          );
        }
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  });

  it('handles ping/pong, sendText, sendAudio, client_tool_call, and audio/transcript events', async () => {
    const adapter = new ElevenLabsAdapter({
      provider: 'elevenlabs',
      agentId: 'test-agent',
      apiKey: 'test-key',
      url: wsUrl,
    });

    const transcripts: Array<{ role: string; text: string }> = [];
    const toolCalls: Array<{ callId: string; name: string; arguments: Record<string, unknown> }> = [];
    const audios: Buffer[] = [];

    adapter.on('transcript', (t) => transcripts.push({ role: t.role, text: t.text }));
    adapter.on('tool_call', (tc) => toolCalls.push(tc));
    adapter.on('audio', (a) => audios.push(a.audio));

    await adapter.connect([]);
    await adapter.sendAudio(Buffer.from([1, 2, 3, 4]));
    await adapter.sendText('List my todos');

    await new Promise((r) => setTimeout(r, 80));
    expect(toolCalls).toEqual([
      {
        callId: 'el_call_1',
        name: 'list_todos',
        arguments: { completed: false },
      },
    ]);

    await adapter.submitToolResult('el_call_1', { todos: [{ id: '1' }, { id: '2' }] });
    await new Promise((r) => setTimeout(r, 80));

    expect(transcripts).toContainEqual({ role: 'user', text: 'List my todos' });
    expect(transcripts).toContainEqual({
      role: 'assistant',
      text: 'You have 2 pending todos.',
    });
    expect(audios).toEqual([Buffer.from('PCM16_AUDIO')]);
    expect(receivedFromAdapter).toContainEqual({ type: 'pong', event_id: 7 });
    expect(receivedFromAdapter).toContainEqual({
      user_audio_chunk: Buffer.from([1, 2, 3, 4]).toString('base64'),
    });

    await adapter.close();
  });
});
