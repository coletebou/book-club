import { afterEach, describe, expect, it, vi } from 'vitest';
import { calApi } from './cal-api';

const html = (status: number) => new Response('<html><body><h1>nginx</h1></body></html>', { status, headers: { 'Content-Type': 'text/html' } });
const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const answer = (res: Response) => vi.stubGlobal('fetch', vi.fn(async () => res));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each([
  { name: 'a request', call: () => calApi.conversations('club_1'), fallback: 'Cal request failed' },
  { name: 'a shelf upload', call: () => calApi.uploadShelfFile('club_1', new File(['text'], 'notes.txt'), 'txt'), fallback: 'Cal could not take that file' },
])('$name', ({ call, fallback }) => {
  it.each([413, 502])('names the status when a proxy answers %i with a page that is not JSON', async (status) => {
    answer(html(status));
    await expect(call()).rejects.toThrow(new Error(`${fallback} (${status}).`));
  });

  it("shows the server's own message when the error body has one", async () => {
    answer(json({ error: { code: 'refused', message: 'Ask the club owner first.' } }, 403));
    await expect(call()).rejects.toThrow(new Error('Ask the club owner first.'));
  });

  it('rejects a successful answer that is not JSON, rather than passing it on as empty', async () => {
    answer(html(200));
    await expect(call()).rejects.toThrow(new Error('Cal sent an answer that could not be read (200).'));
  });
});
