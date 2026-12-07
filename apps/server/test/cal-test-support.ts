import { vi } from 'vitest';
import { type ChatModel } from '../src/cal/anthropic';
import { DeterministicFakeChatModel } from '../src/cal/fake-model';

/** Hold the first fake model response so another real request can reach the server while it runs. */
export function pauseFakeCalReply({ afterFirstCall = false, reportedUsage }: {
  afterFirstCall?: boolean;
  reportedUsage?: ReturnType<ChatModel['stream']>['reportedUsage'];
} = {}) {
  let begin!: (signal: AbortSignal | undefined) => void;
  let resume!: () => void;
  let finish!: () => void;
  const started = new Promise<AbortSignal | undefined>((resolve) => { begin = resolve; });
  const waiting = new Promise<void>((resolve) => { resume = resolve; });
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  const model = DeterministicFakeChatModel.prototype;
  // `original` is only ever called with an explicit `this` (or handed to mockImplementationOnce, which
  // spies on the same prototype), so the unbound reference is safe.
  // oxlint-disable-next-line typescript/unbound-method
  const original = model.stream;
  const delayed = vi.spyOn(model, 'stream');
  if (afterFirstCall) delayed.mockImplementationOnce(original);
  delayed.mockImplementationOnce(function (this: DeterministicFakeChatModel, params, options?: Parameters<ChatModel['stream']>[1]) {
    const stream = original.call(this, params);
    return { ...stream, reportedUsage, finalMessage: async () => {
      begin(options?.signal);
      await waiting;
      try {
        return await stream.finalMessage();
      } finally {
        finish();
      }
    } };
  });
  return { started, finished, release: () => { delayed.mockRestore(); resume(); } };
}
