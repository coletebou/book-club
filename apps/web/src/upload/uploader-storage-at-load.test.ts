import { afterAll, expect, it, vi } from 'vitest';
import { UploadEndpoint, endpoint } from './upload-test-endpoint';

/*
 * An upload on a device whose storage is already full as the page loads tus: tus tries a write then,
 * once, and when it fails keeps no resume points at all, saying nothing. In a file of its own because
 * that happens only as the module loads. The real tus client runs here, its browser build.
 */

vi.mock('tus-js-client', () => vi.importActual('../../node_modules/tus-js-client/lib/browser/index.js'));

vi.stubGlobal('XMLHttpRequest', UploadEndpoint);
vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
  throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
});

const { canStoreURLs } = await import('tus-js-client');
const { uploadAll } = await import('./uploader');

const running = new AbortController();

afterAll(() => {
  running.abort();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('resumes from where the server got to when the connection drops and comes back, though tus keeps no resume points', async () => {
  expect(canStoreURLs).toBe(false);
  endpoint.dropNext = true;
  const statuses: boolean[] = [];
  const job = { index: 0, file: new Blob([new Uint8Array(1000)]), name: '01 - The Beginning.mp3', role: 'track' as const };
  const done = uploadAll('imp_full03', [job], (s) => statuses.push(s.waiting), running.signal);
  done.catch(() => undefined);
  await vi.waitFor(() => expect(statuses.at(-1)).toBe(true));
  endpoint.down = false;
  window.dispatchEvent(new Event('online'));
  await expect(done).resolves.toBeUndefined();
  // Never created a second time: the server drops what it has of a file that is.
  expect(endpoint.requests.filter((r) => r.startsWith('POST'))).toHaveLength(1);
  expect(endpoint.requests.slice(-2)).toEqual(['HEAD /api/uploads/up_1', 'PATCH /api/uploads/up_1']);
  expect(endpoint.offset).toBe(1000);
});
