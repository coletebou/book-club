import type { AppContext } from '../context';

type Reply = { readonly signal: AbortSignal | undefined };
const activeReplies = new WeakMap<AppContext, Map<string, Reply>>();

export const CAL_REPLY_PENDING = 'Cal is still answering in this chat. Try again shortly.';
export const CAL_TEXT_TURN_DEADLINE_MS = 3 * 60_000;

/** D183: text and voice share the same conversation and process-local registry. */
export function calRepliesFor(ctx: AppContext) {
  const replies = activeReplies.get(ctx) ?? new Map<string, Reply>();
  activeReplies.set(ctx, replies);
  return {
    pending(conversationId: string) {
      const reply = replies.get(conversationId);
      return reply !== undefined && !reply.signal?.aborted;
    },
    track(conversationId: string, signal?: AbortSignal) {
      const reply = { signal };
      replies.set(conversationId, reply);
      return () => {
        // A barge-in can replace a cancelled voice reply before its task finishes.
        if (replies.get(conversationId) === reply) replies.delete(conversationId);
      };
    },
  };
}

/** A stalled provider cannot hold a reply after the turn's signal aborts. */
export function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason as Error);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', stop);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', stop);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}
