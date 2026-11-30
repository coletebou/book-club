import { z } from 'zod';
import { EXPECTED_USER_HEADER, getPageUser } from '../lib/api';

/** Cal's own content parts, mirroring apps/server/src/cal/types.ts (CalContentPart). */
const CalContentPartSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('citation'), chunkId: z.string(), bookId: z.string(), bookTitle: z.string(), chapterTitle: z.string().nullable(), t: z.number(), quote: z.string() }),
  z.object({ type: z.literal('tool_use'), id: z.string(), name: z.string(), input: z.unknown() }),
  z.object({ type: z.literal('tool_result'), toolUseId: z.string(), name: z.string(), summary: z.string() }),
]);
const CalMessageSchema = z.object({
  id: z.string(),
  role: z.enum(['user', 'assistant']),
  content: z.array(CalContentPartSchema),
  wholeSeries: z.boolean(),
  createdAt: z.string(),
});
export type CalContentPart = z.infer<typeof CalContentPartSchema>;
export type CalMessage = Readonly<z.infer<typeof CalMessageSchema>>;

export interface StreamHandlers {
  readonly onDelta?: (text: string) => void;
  readonly onDone?: (message: CalMessage) => void;
  readonly onError?: (message: string, code?: string) => void;
  readonly onInterrupted?: () => void;
}

/**
 * Send a message and stream Cal's reply (server-sent events over a plain fetch body, not
 * EventSource: the message is a POST body, and EventSource only does GET). Each line pair
 * `event: X\ndata: Y\n\n` is parsed by hand.
 */
export async function streamCalMessage(conversationId: string, text: string, handlers: StreamHandlers): Promise<void> {
  const interrupted = () => {
    handlers.onInterrupted?.();
    handlers.onError?.('The connection to Cal was interrupted.');
  };
  const user = getPageUser();
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'text/event-stream' };
  if (user) headers[EXPECTED_USER_HEADER] = user;
  const res = await fetch(`/api/cal/conversations/${conversationId}/messages`, {
    method: 'POST',
    credentials: 'same-origin',
    headers,
    // No spoiler scope here (D183): the server uses the asker's standing setting for every turn.
    body: JSON.stringify({ text }),
  }).catch(() => null);
  if (!res) return interrupted();
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    let message = `Cal could not answer (${res.status}).`;
    let code: string | undefined;
    try {
      const error = (JSON.parse(errText) as { error?: { message?: string; code?: string } }).error;
      message = error?.message ?? message;
      code = error?.code;
    } catch {
      // not JSON
    }
    handlers.onError?.(message, code);
    return;
  }
  if (!res.body) return interrupted();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep: number;
      while ((sep = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        const eventLine = block.split('\n').find((l) => l.startsWith('event: '));
        const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
        if (!eventLine || !dataLine) continue;
        const event = eventLine.slice('event: '.length);
        const data = JSON.parse(dataLine.slice('data: '.length)) as { text?: unknown; message?: unknown } | null;
        if (event === 'delta') {
          if (typeof data?.text !== 'string') return interrupted();
          handlers.onDelta?.(data.text);
        } else if (event === 'done') {
          const message = CalMessageSchema.safeParse(data);
          if (!message.success || message.data.role !== 'assistant') return interrupted();
          return handlers.onDone?.(message.data);
        } else if (event === 'error') {
          if (typeof data?.message !== 'string') return interrupted();
          return handlers.onError?.(data.message);
        }
      }
    }
  } catch {
    // A dropped or malformed stream cannot complete the reply.
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  // A connection can close cleanly before the server's final event reaches the browser (D183).
  interrupted();
}
