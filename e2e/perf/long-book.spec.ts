import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { type Page, expect, test } from '@playwright/test';
import type { BookDetail, Publication } from '@bookclub/shared';
import { browserAs, makeClub, putProgress, uploadBook } from '../helpers/api';
import { longEpubFixture } from './long-epub-fixture';

/**
 * Brief stretch 6: "a very long EPUB (War and Peace) opens quickly at a saved position". The book
 * is Project Gutenberg #2600 (WAR_AND_PEACE or .cache/downloads/war-and-peace/war-and-peace.epub).
 * Measured: ingest; then opening the reader at a place three quarters in, twice (the second time
 * the page counts are cached on the device): until the page is on screen, and until the
 * book-wide page numbers are there. BOOKCLUB_SYNTHETIC_EPUB=1 uses a generated book of similar size.
 */
const BOOK = process.env.WAR_AND_PEACE ?? path.resolve(import.meta.dirname, '../../.cache/downloads/war-and-peace/war-and-peace.epub');
const synthetic = process.env.BOOKCLUB_SYNTHETIC_EPUB === '1';

async function openAndTime(page: Page, url: string) {
  await page.addInitScript(() => {
    if (Reflect.has(window, '__perfPageCountCommit')) return;
    const labels: string[] = [];
    Reflect.set(window, '__perfPageCountLabels', labels);
    Reflect.set(window, '__perfPageCountCommit', (label: string) => labels.push(label));
  });

  const started = Date.now();
  await page.goto(url);
  const reader = page.getByTestId('reader');
  await expect(reader).not.toHaveAttribute('data-start', '', { timeout: 120_000 });
  const firstPage = Date.now() - started;
  // Turning a page while the pages are still being counted.
  let pageTurn: number | null = null;
  if ((await page.getByTestId('page-number').getAttribute('data-ready')) !== 'true') {
    const before = await reader.getAttribute('data-start');
    const tapped = Date.now();
    await page.getByTestId('next-page').click();
    await expect(reader).not.toHaveAttribute('data-start', before ?? '', { timeout: 10_000 });
    pageTurn = Date.now() - tapped;
  }
  await expect(page.getByTestId('page-number')).toHaveAttribute('data-ready', 'true', { timeout: 600_000 });
  const numbers = Date.now() - started;
  const label = await page.getByTestId('page-number').textContent();
  const countUpdates = await page.evaluate(() => {
    const labels = Reflect.get(window, '__perfPageCountLabels') as string[] | undefined;
    if (!labels?.length) return null;
    return {
      commits: labels.length,
      displayedValues: new Set(labels).size,
      repeated: labels.filter((value, index) => value === labels[index - 1]).length,
    };
  });
  return { firstPage, pageTurn, numbers, label, countUpdates };
}

interface StoredPageCount {
  key: string;
  sectionPages: number[];
  tocPages: number[];
  storyStart: { section: number; page: number };
}

async function pageCountFingerprints(page: Page, publication: Publication) {
  const prefix = `${publication.editionId}|`;
  const entries = await page.evaluate((prefix) => new Promise<StoredPageCount[]>((resolve, reject) => {
    const open = indexedDB.open('bookclub');
    open.onerror = () => reject(open.error ?? new Error('Could not open the database'));
    open.onsuccess = () => {
      const database = open.result;
      try {
        const transaction = database.transaction('pagecounts');
        const request = transaction.objectStore('pagecounts').getAll(IDBKeyRange.bound(prefix, `${prefix}\uffff`));
        transaction.oncomplete = () => {
          database.close();
          resolve(request.result);
        };
        transaction.onabort = () => {
          database.close();
          reject(transaction.error ?? new Error('The transaction aborted'));
        };
      } catch (error) {
        database.close();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    };
  }), prefix);

  expect(entries.length).toBeGreaterThan(0);
  return entries.map(({ key, sectionPages, tocPages, storyStart }) => {
    expect(sectionPages).toHaveLength(publication.sections.length);
    expect(tocPages).toHaveLength(publication.toc.length);
    const counts = JSON.stringify({ sectionPages, tocPages, storyStart });
    return { layout: key.slice(prefix.length), sha256: createHash('sha256').update(counts).digest('hex') };
  });
}

test(`${synthetic ? 'A synthetic long EPUB' : 'War and Peace'} opens at a saved place`, async ({ browser }, info) => {
  const club = await makeClub([]);
  const fileName = synthetic ? 'synthetic-long.epub' : 'war-and-peace.epub';
  const bookPath = synthetic ? info.outputPath(fileName) : BOOK;
  if (synthetic) {
    mkdirSync(path.dirname(bookPath), { recursive: true });
    writeFileSync(bookPath, longEpubFixture());
  }
  const ingestStart = Date.now();
  const book: BookDetail = await uploadBook(
    club.owner, club.id, 'epub', [{ name: fileName, path: bookPath, type: 'application/epub+zip', role: 'main' }],
    synthetic ? { title: 'Synthetic long EPUB', author: 'Sample Text' } : { title: 'War and Peace', author: 'Leo Tolstoy' },
  );
  const ingest = Date.now() - ingestStart;
  const epub = book.editions[0]!;
  const pub = (await (await club.owner.api.get(epub.publicationUrl!)).json()) as Publication;
  // A saved place three quarters through the book.
  const target = Math.floor(pub.sections.length * 0.75);
  const place = { kind: 'epub' as const, section: target, offset: Math.floor(pub.sections[target]!.textLength / 2) };
  await putProgress(club.owner, book.id, epub.id, place, [{ from: { ...place, offset: 0 }, to: place }]);

  const ctx = await browserAs(browser, club.owner);
  const page = await ctx.newPage();
  const url = `/books/${book.id}/read?edition=${epub.id}`;
  const first = await openAndTime(page, url);
  expect(Number(await page.getByTestId('reader').getAttribute('data-section'))).toBe(target);
  if (process.env.BOOKCLUB_EPUB_COUNT_COMMITS === '1') {
    expect(first.countUpdates, 'an instrumented build must report EPUB reader commits').not.toBeNull();
    expect(first.countUpdates?.repeated).toBeLessThanOrEqual(25);
  }
  const firstPageCounts = await pageCountFingerprints(page, pub);
  const second = await openAndTime(page, url);
  // On a phone's network (Chromium can emulate one): 150 ms round trips, 9 Mbit/s down, on a
  // device that has not counted this book's pages yet (a fresh context).
  let slowNetwork: Awaited<ReturnType<typeof openAndTime>> | null = null;
  if (info.project.name.startsWith('chromium')) {
    const slowCtx = await browserAs(browser, club.owner);
    const slow = await slowCtx.newPage();
    const cdp = await slowCtx.newCDPSession(slow);
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 150, downloadThroughput: (9 * 1024 * 1024) / 8, uploadThroughput: (3 * 1024 * 1024) / 8 });
    slowNetwork = await openAndTime(slow, url);
    await slowCtx.close();
  }
  const result = {
    project: info.project.name,
    sections: pub.sections.length,
    characters: pub.sections.reduce((n, s) => n + s.textLength, 0),
    ingestMs: ingest,
    firstOpen: first,
    firstPageCounts,
    secondOpen: second,
    slowNetwork,
  };
  console.log(JSON.stringify(result));
  mkdirSync(path.resolve(import.meta.dirname, '../reports'), { recursive: true });
  const reportName = `perf-long-book-${info.project.name}${synthetic ? '-synthetic' : ''}.json`;
  writeFileSync(path.resolve(import.meta.dirname, '../reports', reportName), JSON.stringify(result, null, 1));
  await ctx.close();
});
