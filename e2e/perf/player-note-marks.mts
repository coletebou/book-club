import { createHash } from 'node:crypto';
import path from 'node:path';
import { locatorToT } from '@bookclub/shared';
import { chromium, expect, webkit } from '@playwright/test';
import { seedDemoIfEmpty } from '../../apps/server/src/cli/seed';
import { editionById, editionTimeline } from '../../apps/server/src/repos/books';
import { insertComment } from '../../apps/server/src/repos/comments';
import { makeTestApp } from '../../apps/server/test/helpers';

// Run against a web build made with reader-commits.config.mjs.
const [dist, engine = 'chromium', ...flags] = process.argv.slice(2);
if (!dist || (engine !== 'chromium' && engine !== 'webkit')) throw new Error('Pass the instrumented web build and browser engine.');
const app = await makeTestApp({ WEB_DIST: path.resolve(dist) });
try {
  await seedDemoIfEmpty(app.ctx);
  process.env.BOOKCLUB_URL = app.baseUrl;
  const { SYNTHETIC_DIR, audioFolder, browserAs, makeClub, uploadBook } = await import('../helpers/api');
  const { id, owner, members } = await makeClub(['Ben']);
  const book = await uploadBook(owner, id, 'audio', audioFolder(process.env.LIBRIVOX_DIR ?? SYNTHETIC_DIR), { title: 'Player note marks', author: 'Fixture' });
  const edition = book.editions[0]!;
  const db = app.ctx.db;
  const timeline = editionTimeline(editionById(db, edition.id)!)!;
  const visibleNotes = 500;
  db.tx(() => {
    const createdAt = Date.now();
    for (let index = 0; index <= visibleNotes; index++) {
      const held = index === visibleNotes;
      const locator = { kind: 'audio' as const, track: 0, ms: Math.round(edition.tracks[0]!.durationMs * (0.55 + index / 1600)) };
      const horizon = { kind: 'audio' as const, track: 1, ms: 3000 };
      const noteId = insertComment(db, {
        bookId: book.id, userId: held ? members.Ben!.id : owner.id, editionId: edition.id,
        kind: 'audio', locator, endLocator: null, t: locatorToT(timeline, locator), endT: null, quote: null,
        text: held ? 'Unheard chapter note' : `Player note ${index + 1}`, reaction: null, clientId: null,
        horizon: held ? { editionId: edition.id, locator: horizon, t: locatorToT(timeline, horizon) } : null,
      });
      db.exec('UPDATE comments SET created_at = ? WHERE id = ?', [createdAt + index, noteId]);
    }
  });

  const browser = await (engine === 'webkit' ? webkit : chromium).launch({ headless: engine === 'chromium' });
  try {
    const context = await browserAs(browser, owner, { serviceWorkers: 'block', audioOnlyView: true });
    await context.addInitScript(`
      window.scrubberWork = { observed: false, active: false, projections: 0, passes: 0 };
      window.__recordScrubberMarks = function (count) {
        window.scrubberWork.observed = true;
        if (window.scrubberWork.active) {
          window.scrubberWork.projections += count;
          window.scrubberWork.passes++;
        }
      };
    `);
    const page = await context.newPage();
    const cdp = engine === 'chromium' ? await context.newCDPSession(page) : null;
    await cdp?.send('Performance.enable');
    const taskDuration = async () => (await cdp?.send('Performance.getMetrics'))?.metrics
      .find((metric) => metric.name === 'TaskDuration')?.value;
    await page.goto(new URL(`/books/${book.id}/listen`, app.baseUrl).href);
    const markerLayer = page.locator('.scrubber-marks');
    const marks = markerLayer.locator('.scrub-mark');
    const hash = async () => createHash('sha256').update(await markerLayer.innerHTML()).digest('hex');
    await expect(marks).toHaveCount(501);
    await expect(markerLayer.locator('.is-hidden')).toHaveCount(1);
    await expect.poll(() => page.getByTestId('audio-element').evaluate((audio: HTMLAudioElement) => audio.duration)).toBeGreaterThan(7);
    const before = await hash();

    const play = page.getByTestId('play-pause');
    await play.click();
    await expect(play).toHaveAttribute('data-playing', 'true');
    const start = await taskDuration();
    const sample = await page.evaluate(async () => {
      const view = window as typeof window & { scrubberWork: { observed: boolean; active: boolean; projections: number; passes: number } };
      const audio = document.querySelector<HTMLAudioElement>('[data-testid="audio-element"]')!;
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      view.scrubberWork.active = true;
      const position = audio.currentTime;
      let clocks = 0;
      const clock = { handleEvent() { clocks++; } };
      audio.addEventListener('timeupdate', clock);
      await new Promise((resolve) => setTimeout(resolve, 5000));
      audio.removeEventListener('timeupdate', clock);
      view.scrubberWork.active = false;
      return { ...view.scrubberWork, clocks, position, end: audio.currentTime };
    });
    const end = await taskDuration();
    expect(sample.observed, 'the marker projection must be instrumented').toBe(true);
    expect(sample.clocks).toBeGreaterThan(10);
    expect(sample.end).toBeGreaterThan(sample.position);
    expect(await hash()).toBe(before);
    if (flags.includes('--projection-budget')) expect(sample.projections).toBeLessThanOrEqual(501);

    await play.click();
    await expect(play).toHaveAttribute('data-playing', 'false');
    await page.getByTestId('toggle-tracks').click();
    await page.locator('.track-item').nth(1).click();
    await expect(page.getByTestId('listen-page')).toHaveAttribute('data-track', '1');
    await expect(marks).toHaveCount(0);

    console.log(JSON.stringify({
      engine, marks: 501, hidden: 1, fingerprint: before, ...sample,
      rendererTaskMs: start !== undefined && end !== undefined ? Math.round((end - start) * 1000) : null,
    }));
  } finally {
    await Promise.all([browser.close(), owner.api.dispose(), members.Ben!.api.dispose()]);
  }
} finally {
  await app.close();
}
