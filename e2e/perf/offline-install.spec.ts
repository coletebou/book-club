import { expect, test } from '@playwright/test';
import { browserAs, clubWithAlice } from '../helpers/api';

test('install skips unused assets and keeps a downloaded book and its queued note', async ({ browser }) => {
  const { club, book } = await clubWithAlice([]);
  const epub = book.editions.find((edition) => edition.kind === 'epub')!;
  const readerUrl = `/books/${book.id}/read?edition=${epub.id}`;
  const context = await browserAs(browser, club.owner);
  const text = 'Written after the book was kept';
  const notes = async () => {
    const response = await club.owner.api.get(`/api/books/${book.id}/comments`);
    expect(response.ok()).toBe(true);
    const comments: { text?: string }[] = (await response.json()) as { text?: string }[];
    return comments.filter((comment) => comment.text === text);
  };
  try {
    const page = await context.newPage();
    await page.goto(readerUrl);
    await expect(page.getByTestId('reader')).toHaveAttribute('data-offline', 'kept', { timeout: 30_000 });
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller), { timeout: 20_000 }).toBe(true);
    await expect.poll(() => page.evaluate(async (bookId) => (await caches.match(`/api/books/${bookId}`, { cacheName: 'bc-api' }))?.ok, book.id)).toBe(true);
    const precached = await page.evaluate(async () => {
      const names = (await caches.keys()).filter((name) => name.startsWith('workbox-precache'));
      const requests = await Promise.all(names.map(async (name) => (await caches.open(name)).keys()));
      return requests.flat().map((req) => new URL(req.url).pathname);
    });
    expect(precached).toContain('/index.html');
    expect(precached.filter((url) => url.startsWith('/landing/'))).toEqual([]);
    expect(precached).toContain('/fonts/eb-garamond-latin-wght-normal.woff2');
    expect(precached.filter((url) => /^\/fonts\/(italianno|jetbrains-mono)-/.test(url))).toEqual([]);

    await page.close();
    await context.setOffline(true);
    const offline = await context.newPage();
    // The reader is the only route visited online. The Book page must be able to load on its first visit.
    await offline.goto(`/books/${book.id}`);
    await expect(offline.getByRole('heading', { name: book.title, level: 1 })).toBeVisible();
    await offline.goto(readerUrl);
    await expect(offline.getByTestId('page-number')).toHaveAttribute('data-ready', 'true', { timeout: 30_000 });
    const reader = offline.getByTestId('reader');
    const before = await reader.getAttribute('data-start');
    await offline.getByTestId('next-page').click();
    await expect(reader).not.toHaveAttribute('data-start', before ?? '');
    await offline.getByTestId('add-note').click();
    await offline.getByTestId('note-text').fill(text);
    await offline.getByTestId('note-submit').click();
    await expect(offline.getByText('No network: this is kept on this device and will be pinned when you are back online.')).toBeVisible();
    expect(await notes()).toHaveLength(0);

    await offline.reload();
    await expect(offline.getByTestId('page-number')).toHaveAttribute('data-ready', 'true', { timeout: 30_000 });
    await context.setOffline(false);
    await expect.poll(async () => (await notes()).length, { timeout: 30_000 }).toBe(1);
  } finally {
    await context.close();
  }
});

for (const earlierCaches of [0, 32]) {
  test(`offline audio ranges work with ${earlierCaches} earlier edition caches and a legacy entry`, async ({ browser, baseURL }) => {
    const context = await browser.newContext({ baseURL });
    const track = '/media/editions/track-cache-fixture/tracks/0';
    const legacy = '/media/editions/legacy-track-fixture/tracks/0?copy=previous';
    try {
      const page = await context.newPage();
      await page.goto('/healthz');
      await page.evaluate(async ({ earlierCaches, track, legacy }) => {
        await navigator.serviceWorker.register('/sw.js', { scope: '/' });
        for (let index = 0; index < earlierCaches; index++) {
          const cache = await caches.open(`bc-ed-earlier-fixture-${index}`);
          await cache.put('/media/editions/earlier/file', new Response('Another edition'));
        }
        const bytes = new Uint8Array(1_048_576).fill(107);
        const media = new Response(bytes, { headers: { 'Content-Type': 'audio/mpeg' } });
        await (await caches.open('bc-ed-track-cache-fixture')).put(track, media.clone());
        await (await caches.open('bc-ed-legacy-copy')).put(legacy, media);
      }, { earlierCaches, track, legacy });
      await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller), { timeout: 20_000 }).toBe(true);
      await context.setOffline(true);

      const { current, older, names } = await page.evaluate(async ({ track, legacy }) => {
        const readRange = async (url: string) => {
          const started = performance.now();
          const response = await fetch(url, { headers: { Range: 'bytes=1015808-' } });
          const bytes = new Uint8Array(await response.arrayBuffer());
          return {
            status: response.status,
            range: response.headers.get('Content-Range'),
            length: bytes.byteLength,
            correct: bytes.every((byte) => byte === 107),
            ms: performance.now() - started,
          };
        };
        await readRange(track);
        const current = [];
        for (let sample = 0; sample < 20; sample++) current.push(await readRange(track));
        return { current, older: await readRange(legacy), names: await caches.keys() };
      }, { track, legacy });
      for (const response of [...current, older]) {
        expect(response).toMatchObject({ status: 206, range: 'bytes 1015808-1048575/1048576', length: 32768, correct: true });
      }
      expect(names).not.toContain('bc-ed-legacy-track-fixture');
      const times = current.map((response) => response.ms).sort((a, b) => a - b);
      console.log(JSON.stringify({ earlierCaches, medianMs: (times[9]! + times[10]!) / 2 }));

      if (earlierCaches > 0) {
        const firstByte = await page.evaluate(async (url) => {
          // A stale duplicate in the first cache must not win over the track's own cache.
          const earlier = await caches.open('bc-ed-earlier-fixture-0');
          await earlier.put(url, new Response(new Uint8Array([59])));
          const response = await fetch(url, { headers: { Range: 'bytes=0-0' } });
          return new Uint8Array(await response.arrayBuffer())[0];
        }, track);
        expect(firstByte).toBe(107);
      }
    } finally {
      await context.close();
    }
  });
}
