import type { AppContext } from '../context';

type Reply = { readonly signal: AbortSignal | undefined };
const activeReplies = new WeakMap<AppContext, Map<string, Reply>>();

export const CAL_REPLY_PENDING = 'Cal is still answering in this chat. Try again shortly.';

/** D183: text and voice take their history from the same conversation. */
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
