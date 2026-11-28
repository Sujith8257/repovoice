import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { VoiceAgentClient } from '../src/index.js';
import type {
  AudioEvent,
  ConfirmationRequiredEvent,
  TranscriptEvent,
} from '../src/index.js';

function startMockServer(): Promise<{
  wss: WebSocketServer;
  url: string;
  received: Array<{ headers: Record<string, unknown>; messages: unknown[] }>;
}> {
  return new Promise((resolve) => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    const received: Array<{ headers: Record<string, unknown>; messages: unknown[] }> = [];

    wss.on('connection', (socket, req) => {
      const entry = {
        headers: req.headers as Record<string, unknown>,
        messages: [] as unknown[],
      };
      received.push(entry);

      socket.on('message', (data, isBinary) => {
        if (isBinary) {
          entry.messages.push(data);
          return;
        }
        const msg = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
        entry.messages.push(msg);

        if (msg.type === 'text') {
          socket.send(
            JSON.stringify({
              type: 'transcript',
              role: 'assistant',
              text: `Echo: ${String(msg.text)}`,
              isFinal: true,
            }),
          );
          socket.send(
            JSON.stringify({
              type: 'confirmation_required',
              callId: 'call-1',
              confirmationToken: 'tok-abc',
              tool: 'delete_user',
              riskLevel: 'destructive',
              arguments: { userId: '42' },
            }),
          );
        } else if (msg.type === 'audio') {
          socket.send(
            JSON.stringify({
              type: 'audio',
              data: msg.data,
            }),
          );
        } else if (msg.type === 'confirm_tool_call') {
          socket.send(
            JSON.stringify({
              type: 'tool_call',
              callId: msg.callId,
              tool: 'delete_user',
              arguments: { userId: '42' },
              result: { approved: msg.approved },
            }),
          );
        }
      });
    });

    wss.on('listening', () => {
      const addr = wss.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ wss, url: `ws://127.0.0.1:${port}`, received });
    });
  });
}

describe('VoiceAgentClient', () => {
  const servers: WebSocketServer[] = [];

  afterEach(async () => {
    await Promise.all(
      servers.map(
        (wss) =>
          new Promise<void>((resolve) => {
            wss.close(() => resolve());
          }),
      ),
    );
    servers.length = 0;
  });

  it('connects with apiKey header, sends text/audio, and handles events + confirmation', async () => {
    const { wss, url, received } = await startMockServer();
    servers.push(wss);

    const client = new VoiceAgentClient({ url, apiKey: 'secret-key' });
    const transcripts: TranscriptEvent[] = [];
    const audios: AudioEvent[] = [];
    const confirmations: ConfirmationRequiredEvent[] = [];
    const toolCalls: unknown[] = [];

    client.on('transcript', (ev) => transcripts.push(ev));
    client.on('audio', (ev) => audios.push(ev));
    client.on('confirmation_required', (ev) => {
      confirmations.push(ev);
      client.confirmToolCall(ev.callId, ev.confirmationToken, true);
    });
    client.on('tool_call', (ev) => toolCalls.push(ev));

    await client.connect();
    expect(client.connected).toBe(true);

    client.sendText('delete user 42');
    client.sendAudio(Buffer.from('pcm-bytes'));

    await new Promise((r) => setTimeout(r, 80));

    expect(received).toHaveLength(1);
    expect(received[0].headers.authorization).toBe('Bearer secret-key');

    expect(transcripts).toEqual([
      {
        type: 'transcript',
        role: 'assistant',
        text: 'Echo: delete user 42',
        isFinal: true,
      },
    ]);

    expect(confirmations).toHaveLength(1);
    expect(confirmations[0]).toMatchObject({
      callId: 'call-1',
      confirmationToken: 'tok-abc',
      tool: 'delete_user',
      riskLevel: 'destructive',
    });

    expect(toolCalls).toEqual([
      {
        type: 'tool_call',
        callId: 'call-1',
        tool: 'delete_user',
        arguments: { userId: '42' },
        result: { approved: true },
      },
    ]);

    expect(audios).toHaveLength(1);
    expect(Buffer.from(audios[0].audio).toString('utf8')).toBe('pcm-bytes');

    await client.close();
    expect(client.connected).toBe(false);
  });

  it('throws when sending before connect()', () => {
    const client = new VoiceAgentClient({ url: 'ws://127.0.0.1:1' });
    expect(() => client.sendText('hi')).toThrow(/not connected/i);
    expect(() => client.sendAudio(new Uint8Array([1, 2]))).toThrow(/not connected/i);
    expect(() => client.confirmToolCall('c1', 't1', false)).toThrow(/not connected/i);
  });
});
