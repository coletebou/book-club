import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UploadEndpoint, endpoint, resetEndpoint } from './upload-test-endpoint';

/*
 * An upload on a device whose storage fills up once the page has loaded tus (offline books and audio
 * share the quota): tus keeps each file's resume point in localStorage, and that write throws.
 * (Full already as tus loads: uploader-storage-at-load.test.ts.) The real tus client runs here,
 * its browser build, against a stand-in for the upload endpoint.
 */

vi.mock('tus-js-client', () => vi.importActual('../../node_modules/tus-js-client/lib/browser/index.js'));

const { uploadAll } = await import('./uploader');

const job = { index: 0, file: new Blob([new Uint8Array(1000)]), name: '01 - The Beginning.mp3', role: 'track' as const };
let running = new AbortController();

beforeEach(() => {
  running = new AbortController();
  resetEndpoint();
  localStorage.clear();
  vi.stubGlobal('XMLHttpRequest', UploadEndpoint);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
  });
});

afterEach(() => {
  running.abort();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('an upload when storage is full', () => {
  it('sends the file, rather than waiting for ever for a connection that was never lost', async () => {
    const waited: boolean[] = [];
    const done = uploadAll('imp_full01', [job], (s) => waited.push(s.waiting), running.signal);
    done.catch(() => undefined);
    await vi.waitFor(() => expect(endpoint.requests).toContain('PATCH /api/uploads/up_1'));
    await expect(done).resolves.toBeUndefined();
    expect(endpoint.requests).toEqual(['POST /api/uploads', 'PATCH /api/uploads/up_1']);
    expect(waited).not.toContain(true);
  });

  it('still resumes from where the server got to when the connection drops and comes back', async () => {
    endpoint.dropNext = true;
    const statuses: boolean[] = [];
    const done = uploadAll('imp_full02', [job], (s) => statuses.push(s.waiting), running.signal);
    done.catch(() => undefined);
    await vi.waitFor(() => expect(statuses.at(-1)).toBe(true));
    endpoint.down = false;
    window.dispatchEvent(new Event('online'));
    await expect(done).resolves.toBeUndefined();
    // Never created a second time, which would send the file again from its start.
    expect(endpoint.requests.filter((r) => r.startsWith('POST'))).toHaveLength(1);
    expect(endpoint.requests.slice(-2)).toEqual(['HEAD /api/uploads/up_1', 'PATCH /api/uploads/up_1']);
    expect(endpoint.offset).toBe(1000);
  });
});
