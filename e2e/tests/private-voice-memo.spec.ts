import { expect, test } from '@playwright/test';
import type { AudioLocator, CommentView, CreateCommentBody } from '@bookclub/shared';
import { browserAs, clubWithAlice } from '../helpers/api';
import { stubRecorderScript } from '../helpers/voice';

// One microphone in the reader, in its header (D369). Reading, a memo is pinned to the page; while
// the audiobook plays over the page it is pinned to the narrator's moment, as the button the dock
// had before D369 pinned it.
for (const surface of ['reader', 'reader while the audiobook plays'] as const) {
  test(`one tap starts a private voice memo from the ${surface}`, async ({ browser, browserName }) => {
    const listening = surface !== 'reader';
    const { club, book } = await clubWithAlice([], { audio: listening ? 'librivox' : undefined });
    const ctx = await browserAs(browser, club.owner, browserName === 'chromium'
      ? { permissions: ['microphone'], viewport: { width: 390, height: 720 } } : {});
    try {
      if (browserName === 'webkit') await ctx.addInitScript(stubRecorderScript());
      const page = await ctx.newPage();
      await page.goto(`/books/${book.id}/read`);
      await expect(page.getByTestId('page-number')).toHaveAttribute('data-ready', 'true', { timeout: 30_000 });
      const audioMs = () => page.getByTestId('audio-element').evaluate((audio: HTMLAudioElement) => audio.currentTime * 1_000);
      if (listening) {
        await page.getByTestId('listen-here').click();
        await expect.poll(audioMs).toBeGreaterThan(100);
      }
      const mic = page.getByTestId('quick-voice-memo-reader');
      // The one in the header is the only one (the dock had a second).
      await expect(page.locator('.reader .quick-voice-memo')).toHaveCount(1);
      const composer = page.getByRole('dialog', { name: 'Leave a note' });
      await mic.click();
      await expect(mic).toHaveAttribute('data-state', 'recording');
      await expect(composer).toHaveCount(0);
      const capturedAt = listening ? await audioMs() : 0;
      if (listening) await expect(page.getByTestId('footer-play')).toHaveAttribute('data-playing', 'false');
      // Chromium records real audio from the fake input. Give it enough time for an audio packet.
      if (browserName === 'chromium') await page.waitForTimeout(1_000);
      const posted = page.waitForResponse((response) => response.url().endsWith(`/api/books/${book.id}/comments`) && response.request().method() === 'POST');
      await mic.click();
      const created = await posted;
      expect(created.status(), await created.text()).toBe(201);
      const input = created.request().postDataJSON() as CreateCommentBody;
      expect(input.visibility).toBe('private');
      const comment = await created.json() as CommentView;
      const edition = book.editions.find(({ kind }) => kind === (listening ? 'audio' : 'epub'))!;
      expect(comment).toMatchObject({ editionId: edition.id, visibility: 'private', locator: { kind: edition.kind }, media: [{ kind: 'voice' }] });
      if (listening) {
        const place = comment.locator as AudioLocator;
        expect(place.track).toBe(0);
        expect(Math.abs(place.ms - capturedAt)).toBeLessThan(500);
      }
      const sheet = page.getByTestId('marker-sheet');
      await expect(sheet.getByText('Private', { exact: true })).toBeVisible();
      await expect(sheet.getByTestId('note-voice-player')).toBeVisible();
      await expect(sheet.getByTestId('note-voice-duration')).toHaveText(/\d+:\d\d/);
      await expect(composer).toHaveCount(0);
      await page.keyboard.press('Escape');
      const marker = page.getByRole('button', { name: /private voice note, \d+:\d\d/ });
      await marker.click();
      const share = sheet.getByRole('button', { name: 'Share with club' });
      await share.click();
      await expect(share).toHaveCount(0);
      await expect(sheet.getByTestId('note-voice-player')).toBeVisible();
    } finally {
      await ctx.close();
    }
  });
}

test('connecting a car cancels a quick voice recording without uploading it', async ({ browser }) => {
  const { club, book } = await clubWithAlice([]);
  const ctx = await browserAs(browser, club.owner);
  try {
    await ctx.addInitScript(stubRecorderScript());
    const page = await ctx.newPage();
    const uploads: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().includes(`/api/books/${book.id}/media?kind=voice`)) uploads.push(request.url());
    });
    await page.goto(`/books/${book.id}/read`);
    await expect(page.getByTestId('page-number')).toHaveAttribute('data-ready', 'true', { timeout: 30_000 });
    const mic = page.getByTestId('quick-voice-memo-reader');
    await mic.click();
    await expect(mic).toHaveAttribute('data-state', 'recording');
    await page.evaluate(() => {
      Object.defineProperty(window, 'BookClubNative', { configurable: true, value: { postMessage() {}, carPlayConnected: true } });
      window.dispatchEvent(new Event('bookclub:carplay-connection'));
    });
    await expect(mic).toHaveCount(0);
    await page.evaluate(() => {
      Reflect.deleteProperty(window, 'BookClubNative');
      window.dispatchEvent(new Event('bookclub:carplay-connection'));
    });
    await expect(mic).toHaveAttribute('data-state', 'idle');
    expect(uploads).toEqual([]);
    await expect(page.getByTestId('marker-sheet')).toHaveCount(0);
    // Install the clock after the reader is ready so the simulated two minutes only exercise
    // elapsed recording time. Stub audio still goes through the real upload and note create.
    await page.clock.install();
    await mic.click();
    await expect(mic).toHaveAttribute('data-state', 'recording');
    await page.clock.fastForward(120_000);
    await expect(page.getByTestId('marker-sheet').getByTestId('note-voice-player')).toBeVisible();
    expect(uploads).toHaveLength(1);
  } finally {
    await ctx.close();
  }
});
