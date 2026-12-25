import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * An upload on a device whose storage is full (offline books and audio share the quota): tus keeps
 * each file's resume point in localStorage, and that write throws. The real tus client runs here,
 * its browser build, against a stand-in for the upload endpoint.
 */

vi.mock('tus-js-client', () => vi.importActual('../../node_modules/tus-js-client/lib/browser/index.js'));

const { uploadAll } = await import('./uploader');

const requests: string[] = [];
/** The connection drops half-way through the next PATCH, and stays down until the test says so. */
let dropNext = false;
let down = false;
let offset = 0;

class UploadEndpoint {
  method = '';
  url = '';
  status = 0;
  responseText = '';
  upload = {};
  onload: (() => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  private headers: Record<string, string> = {};
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader() {}
  getResponseHeader(name: string) {
    return this.headers[name] ?? null;
  }
  abort() {}
  send(body?: Blob) {
    requests.push(`${this.method} ${new URL(this.url, location.href).pathname}`);
    queueMicrotask(() => {
      if (down) return this.onerror?.(new Event('error'));
      if (this.method === 'POST') {
        this.status = 201;
        this.headers = { Location: '/api/uploads/up_1' };
      } else if (this.method === 'HEAD') {
        this.status = 200;
        this.headers = { 'Upload-Offset': String(offset), 'Upload-Length': '1000' };
      } else if (dropNext) {
        dropNext = false;
        down = true;
        offset = 600;
        return this.onerror?.(new Event('error'));
      } else {
        offset += body?.size ?? 0;
        this.status = 204;
        this.headers = { 'Upload-Offset': String(offset) };
      }
      this.onload?.();
    });
  }
}

const job = { index: 0, file: new Blob([new Uint8Array(1000)]), name: '01 - The Beginning.mp3', role: 'track' as const };
let running = new AbortController();

beforeEach(() => {
  running = new AbortController();
  requests.length = 0;
  dropNext = false;
  down = false;
  offset = 0;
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
    await vi.waitFor(() => expect(requests).toContain('PATCH /api/uploads/up_1'));
    await expect(done).resolves.toBeUndefined();
    expect(requests).toEqual(['POST /api/uploads', 'PATCH /api/uploads/up_1']);
    expect(waited).not.toContain(true);
  });

  it('still resumes from where the server got to when the connection drops and comes back', async () => {
    dropNext = true;
    const statuses: boolean[] = [];
    const done = uploadAll('imp_full02', [job], (s) => statuses.push(s.waiting), running.signal);
    done.catch(() => undefined);
    await vi.waitFor(() => expect(statuses.at(-1)).toBe(true));
    down = false;
    window.dispatchEvent(new Event('online'));
    await expect(done).resolves.toBeUndefined();
    // Never created a second time, which would send the file again from its start.
    expect(requests.filter((r) => r.startsWith('POST'))).toHaveLength(1);
    expect(requests.slice(-2)).toEqual(['HEAD /api/uploads/up_1', 'PATCH /api/uploads/up_1']);
    expect(offset).toBe(1000);
  });
});
