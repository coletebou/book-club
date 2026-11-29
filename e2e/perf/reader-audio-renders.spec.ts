import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { ServerMessageSchema } from '@bookclub/shared';
import { type Page, type TestInfo, expect, test } from '@playwright/test';
import { type LocalFile, SYNTHETIC_DIR, aliceEpub, alicePdf, audioFolder, browserAs, makeClub, uploadBook } from '../helpers/api';
import { goInApp } from '../helpers/open';

const exec = promisify(execFile);

/** Keep both samples in a single playing file even when the PDF paints slowly. */
async function continuousAudio(info: TestInfo): Promise<LocalFile> {
  const fixture = info.outputPath('continuous.mp3');
  await mkdir(path.dirname(fixture), { recursive: true });
  await exec('ffmpeg', [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
    '-i', 'sine=frequency=331:sample_rate=12000:duration=60', '-c:a', 'libmp3lame', fixture,
  ], { timeout: 20_000 });
  return { name: 'continuous.mp3', path: fixture, type: 'audio/mpeg', role: 'track' };
}

const readers = [
  { kind: 'epub', component: 'EpubReader', file: aliceEpub },
  { kind: 'pdf', component: 'PdfReader', file: alicePdf },
] as const;

const commitProbe = `
  window.viewCommits = {};
  window.__recordPlaybackViewCommit = function (name) {
    window.viewCommits[name] = (window.viewCommits[name] || 0) + 1;
  };
`;

function observePlayingBook(page: Page, clubId: string, userId: string, bookId: string): () => number {
  let updates = 0;
  page.on('websocket', (socket) => {
    if (new URL(socket.url()).pathname !== '/ws') return;
    socket.on('framereceived', ({ payload }) => {
      const message = ServerMessageSchema.safeParse(JSON.parse(payload.toString()));
      if (message.success && message.data.type === 'presence:update' && message.data.clubId === clubId
        && message.data.entry.userId === userId && message.data.entry.reading?.bookId === bookId) {
        updates++;
      }
    });
  });
  return () => updates;
}

async function sampleCommits(page: Page, component: string) {
  return page.evaluate(async (name) => {
    const view = window as typeof window & { viewCommits: Record<string, number> };
    const audio = document.querySelector<HTMLAudioElement>('[data-testid="audio-element"]')!;
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const before = view.viewCommits[name];
    const position = audio.currentTime;
    let clockEvents = 0;
    const clock = { handleEvent() { clockEvents++; } };
    audio.addEventListener('timeupdate', clock);
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    audio.removeEventListener('timeupdate', clock);
    return {
      commits: before === undefined ? null : (view.viewCommits[name] ?? before) - before,
      clockEvents,
      position,
      endPosition: audio.currentTime,
    };
  }, component);
}

for (const { kind, component, file } of readers) {
  test(`profile the ${kind.toUpperCase()} reader while a different audiobook plays`, async ({ browser, baseURL }, info) => {
    const { id, owner, members } = await makeClub(kind === 'epub' ? ['Ben'] : []);
    const audiobook = await uploadBook(owner, id, 'audio', [await continuousAudio(info)], { title: 'Background audiobook', author: 'Fixture' });
    const book = await uploadBook(owner, id, kind, [file()], { title: 'A different book', author: 'Fixture' });
    const readerUrl = `/books/${book.id}/read?edition=${book.editions[0]!.id}`;
    const context = await browserAs(browser, owner, { baseURL, serviceWorkers: 'block' });
    try {
      await context.addInitScript(commitProbe);
      const page = await context.newPage();
      const audiobookUpdates = observePlayingBook(page, id, owner.id, audiobook.id);
      await page.goto(`/books/${audiobook.id}/listen`);
      await page.getByTestId('play-pause').click();
      await expect(page.getByTestId('play-pause')).toHaveAttribute('data-playing', 'true');
      await goInApp(page, readerUrl);
      const reader = page.getByTestId('reader');
      const pageAttribute = kind === 'epub' ? 'data-start' : 'data-page-index';
      await expect(reader).toHaveAttribute(pageAttribute, /^\d+$/);
      if (kind === 'epub') {
        await expect(page.getByTestId('page-number')).toHaveAttribute('data-ready', 'true', { timeout: 60_000 });
      } else {
        await expect.poll(() => reader.locator('canvas').evaluate((canvas: HTMLCanvasElement) =>
          canvas.getContext('2d')?.getImageData(0, 0, 1, 1).data[3] ?? 0,
        )).toBeGreaterThan(0);
      }

      const first = await sampleCommits(page, component);
      const updatesBefore = audiobookUpdates();
      const settled = await sampleCommits(page, component);
      const liveUpdates = audiobookUpdates() - updatesBefore;
      expect(first.clockEvents).toBeGreaterThan(10);
      expect(settled.clockEvents).toBeGreaterThan(10);
      expect(liveUpdates, 'presence for the other book must arrive during the sample').toBeGreaterThan(3);
      expect(settled.commits, 'the instrumented reader must report commits').not.toBeNull();
      expect(settled.commits).toBeLessThanOrEqual(3);

      const before = await reader.getAttribute(pageAttribute);
      await page.getByTestId('next-page').click();
      await expect(reader).not.toHaveAttribute(pageAttribute, before!);
      const footer = page.getByRole('group', { name: 'Now playing', exact: true });
      await footer.getByRole('button', { name: 'Pause the audiobook' }).click();
      await expect(footer.getByRole('button', { name: 'Play the audiobook' })).toBeVisible();
      const paused = await sampleCommits(page, component);
      expect(paused.endPosition).toBeCloseTo(paused.position);
      console.log(JSON.stringify({ format: kind, first, settled, liveUpdates, paused }));

      if (kind === 'epub') {
        const ben = members.Ben!;
        const other = await browserAs(browser, ben, { baseURL, serviceWorkers: 'block' });
        try {
          const reading = await other.newPage();
          await reading.goto(readerUrl);
          await expect(reader.locator(`[data-user="${ben.id}"]`)).toHaveAttribute('data-live', 'true');
        } finally {
          await other.close();
          await ben.api.dispose();
        }
      }
    } finally {
      await context.close();
      await owner.api.dispose();
    }
  });
}

test('book details keep the live marker for the displayed book during playback', async ({ browser, baseURL }) => {
  const { id, owner } = await makeClub([]);
  const audiobook = await uploadBook(owner, id, 'audio', audioFolder(SYNTHETIC_DIR), { title: 'Playing book', author: 'Fixture' });
  const book = await uploadBook(owner, id, 'epub', [aliceEpub()], { title: 'Other book', author: 'Fixture' });
  const context = await browserAs(browser, owner, { baseURL, serviceWorkers: 'block' });
  try {
    await context.addInitScript(commitProbe);
    const page = await context.newPage();
    const audiobookUpdates = observePlayingBook(page, id, owner.id, audiobook.id);
    await page.goto(`/books/${audiobook.id}/listen`);
    await page.getByTestId('play-pause').click();
    await expect(page.getByTestId('play-pause')).toHaveAttribute('data-playing', 'true');
    await goInApp(page, `/books/${book.id}`);
    await expect(page.getByRole('heading', { name: 'Other book', exact: true })).toBeVisible();

    await sampleCommits(page, 'BookPage');
    const updatesBefore = audiobookUpdates();
    const settled = await sampleCommits(page, 'BookPage');
    const liveUpdates = audiobookUpdates() - updatesBefore;
    expect(settled.clockEvents).toBeGreaterThan(10);
    expect(liveUpdates, 'presence for the playing book must arrive during the sample').toBeGreaterThan(3);
    expect(settled.commits, 'the instrumented BookPage must report commits').not.toBeNull();
    expect(settled.commits).toBeLessThanOrEqual(1);

    await goInApp(page, `/books/${audiobook.id}`);
    const marker = page.getByTestId('member-marker').and(page.locator(`[data-user="${owner.id}"]`));
    await expect(marker).toHaveAttribute('data-live', 'true');
    const before = Number(await marker.getAttribute('data-t'));
    await expect.poll(async () => Number(await marker.getAttribute('data-t'))).toBeGreaterThan(before);
    console.log(JSON.stringify({ view: 'book details', settled, liveUpdates, markerMoved: true }));
  } finally {
    await context.close();
    await owner.api.dispose();
  }
});
