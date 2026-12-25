/** Test data: a stand-in for the upload endpoint, spoken to by the real tus client over XMLHttpRequest. */
export const endpoint = {
  /** Every request made, as "METHOD /path". */
  requests: [] as string[],
  /** The connection drops half-way through the next PATCH, and stays down until the test says so. */
  dropNext: false,
  down: false,
  /** How much of the file it has. */
  offset: 0,
};

export function resetEndpoint(): void {
  endpoint.requests.length = 0;
  endpoint.dropNext = false;
  endpoint.down = false;
  endpoint.offset = 0;
}

export class UploadEndpoint {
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
    endpoint.requests.push(`${this.method} ${new URL(this.url, location.href).pathname}`);
    queueMicrotask(() => {
      if (endpoint.down) return this.onerror?.(new Event('error'));
      if (this.method === 'POST') {
        // As the server does: a file created again starts again.
        endpoint.offset = 0;
        this.status = 201;
        this.headers = { Location: '/api/uploads/up_1' };
      } else if (this.method === 'HEAD') {
        this.status = 200;
        this.headers = { 'Upload-Offset': String(endpoint.offset), 'Upload-Length': '1000' };
      } else if (endpoint.dropNext) {
        endpoint.dropNext = false;
        endpoint.down = true;
        endpoint.offset = 600;
        return this.onerror?.(new Event('error'));
      } else {
        endpoint.offset += body?.size ?? 0;
        this.status = 204;
        this.headers = { 'Upload-Offset': String(endpoint.offset) };
      }
      this.onload?.();
    });
  }
}
