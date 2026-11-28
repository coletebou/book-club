import { vi } from 'vitest';
import { DeterministicFakeChatModel } from '../src/cal/fake-model';

/** Hold the first fake model response so another real request can reach the server while it runs. */
export function pauseFakeCalReply() {
  let begin!: () => void;
  let resume!: () => void;
  const started = new Promise<void>((resolve) => { begin = resolve; });
  const waiting = new Promise<void>((resolve) => { resume = resolve; });
  const model = DeterministicFakeChatModel.prototype;
  const original = model.stream;
  const delayed = vi.spyOn(model, 'stream').mockImplementationOnce(function (this: DeterministicFakeChatModel, params) {
    const stream = original.call(this, params);
    return { ...stream, finalMessage: async () => {
      begin();
      await waiting;
      return stream.finalMessage();
    } };
  });
  return { started, release: () => { delayed.mockRestore(); resume(); } };
}
