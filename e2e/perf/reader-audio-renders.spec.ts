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

async function sampleReader(page: Page, component: string) {
  return page.evaluate(async (name) => {
    const reader = window as typeof window & { readerCommits: Record<string, number> };
    const audio = document.querySelector<HTMLAudioElement>('[data-testid="audio-element"]')!;
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const before = reader.readerCommits[name];
    const position = audio.currentTime;
    let clockEvents = 0;
    const clock = { handleEvent() { clockEvents++; } };
    audio.addEventListener('timeupdate', clock);
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    audio.removeEventListener('timeupdate', clock);
    return {
      commits: before === undefined ? null : (reader.readerCommits[name] ?? before) - before,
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
      await context.addInitScript(`
        window.readerCommits = {};
        window.__otherBookReaderCommit = function (name) {
          window.readerCommits[name] = (window.readerCommits[name] || 0) + 1;
        };
      `);
      const page = await context.newPage();
      let audiobookUpdates = 0;
      page.on('websocket', (socket) => {
        if (new URL(socket.url()).pathname !== '/ws') return;
        socket.on('framereceived', ({ payload }) => {
          const message = ServerMessageSchema.safeParse(JSON.parse(payload.toString()));
          if (message.success && message.data.type === 'presence:update' && message.data.clubId === id
            && message.data.entry.userId === owner.id && message.data.entry.reading?.bookId === audiobook.id) {
            audiobookUpdates++;
          }
        });
      });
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

      const first = await sampleReader(page, component);
      const updatesBefore = audiobookUpdates;
      const settled = await sampleReader(page, component);
      const liveUpdates = audiobookUpdates - updatesBefore;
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
      const paused = await sampleReader(page, component);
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
