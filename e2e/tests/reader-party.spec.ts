import { type Page, expect, test } from '@playwright/test';
import type { PartyState } from '@bookclub/shared';
import { browserAs, clubWithAlice } from '../helpers/api';

async function openReader(page: Page, bookId: string) {
  await page.goto(`/books/${bookId}/read`);
  await expect(page.getByTestId('page-number')).toHaveAttribute('data-ready', 'true', { timeout: 30_000 });
}

async function openPausedPlayer(page: Page) {
  await page.getByTestId('listen-here').click();
  const dock = page.getByRole('group', { name: /^Now playing:/ });
  const play = dock.getByTestId('footer-play');
  await expect(play).toHaveAttribute('data-playing', 'true');
  await play.click();
  await expect(play).toHaveAttribute('data-playing', 'false');
  await dock.getByTestId('dock-expand').click();
  return page.getByRole('dialog', { name: 'Now in this book' });
}

test('two members can start and join listening together in the reader and keep playing after closing Now Playing', async ({ browser }) => {
  const { club, book } = await clubWithAlice(['Ana'], { audio: 'librivox' });
  const hostContext = await browserAs(browser, club.owner);
  const guestContext = await browserAs(browser, club.members.Ana!, { serviceWorkers: 'block' });
  try {
    const host = await hostContext.newPage();
    const guest = await guestContext.newPage();
    let unavailableVoiceChunk = false;
    await guest.route(/\/assets\/PartyVoiceSync-[^/]+\.js$/, async (route) => {
      unavailableVoiceChunk = true;
      await route.abort();
    });
    await Promise.all([openReader(host, book.id), openReader(guest, book.id)]);
    await guest.getByTestId('open-chat-sheet').click();
    const chat = guest.getByTestId('chat-sheet');
    await expect(chat.getByRole('button', { name: 'Join voice' })).toBeVisible();
    await guest.keyboard.press('Escape');
    await expect(chat).toHaveCount(0);

    const [hostSheet, guestSheet] = await Promise.all([openPausedPlayer(host), openPausedPlayer(guest)]);
    await hostSheet.getByRole('button', { name: 'Listen together' }).click();
    await expect(hostSheet.getByTestId('party-bar')).toHaveAttribute('data-joined', 'true');
    await guestSheet.getByTestId('party-join').click();
    const warn = guest.getByRole('button', { name: 'Join anyway' });
    const joined = guestSheet.locator('[data-testid="party-bar"][data-joined="true"]');
    await expect(warn.or(joined).first()).toBeVisible();
    if (await warn.isVisible()) await warn.click();
    await expect(joined).toBeVisible();
    await expect.poll(() => unavailableVoiceChunk).toBe(true);
    await expect(hostSheet.getByTestId('party-bar')).toContainText('with Ana');
    await expect(hostSheet.getByRole('button', { name: 'Chapters', exact: true })).toBeDisabled();

    await Promise.all([host.keyboard.press('Escape'), guest.keyboard.press('Escape')]);
    await expect(hostSheet).toHaveCount(0);
    await expect(guestSheet).toHaveCount(0);
    const hostPlay = host.getByTestId('footer-play');
    const guestPlay = guest.getByTestId('footer-play');
    await expect(hostPlay).toHaveAttribute('data-playing', 'false');
    const command = host.waitForRequest((request) => request.url().endsWith(`/api/books/${book.id}/party/control`) && request.method() === 'POST');
    await hostPlay.click();
    expect((await command).postDataJSON()).toMatchObject({ action: 'play' });
    await expect(guestPlay).toHaveAttribute('data-playing', 'true');
    const clock = (page: Page) => page.getByTestId('audio-element').evaluate((element: HTMLAudioElement) => ({ paused: element.paused, time: element.currentTime }));
    await expect.poll(async () => {
      const [a, b] = await Promise.all([clock(host), clock(guest)]);
      return !a.paused && !b.paused && Math.abs(a.time - b.time) < 1.5;
    }).toBe(true);
    await hostPlay.click();
    await expect(guestPlay).toHaveAttribute('data-playing', 'false');
    await expect.poll(async () => (await clock(guest)).paused).toBe(true);
  } finally {
    await Promise.all([hostContext.close(), guestContext.close()]);
  }
});

for (const sharedState of ['playing', 'paused'] as const) {
  test(`timed sleep stays local when the party is ${sharedState} at expiry`, async ({ browser }) => {
    const { club, book } = await clubWithAlice(['Ana'], { audio: 'librivox' });
    const hostContext = await browserAs(browser, club.owner, { serviceWorkers: 'block' });
    const guestContext = await browserAs(browser, club.members.Ana!, { serviceWorkers: 'block' });
    try {
      const [host, guest] = await Promise.all([hostContext.newPage(), guestContext.newPage()]);
      await Promise.all([openReader(host, book.id), openReader(guest, book.id)]);
      const [hostSheet, guestSheet] = await Promise.all([openPausedPlayer(host), openPausedPlayer(guest)]);
      await hostSheet.getByRole('button', { name: 'Listen together' }).click();
      await expect(hostSheet.getByTestId('party-bar')).toHaveAttribute('data-joined', 'true');
      await guestSheet.getByTestId('party-join').click();
      const warn = guest.getByRole('button', { name: 'Join anyway' });
      const joined = guestSheet.locator('[data-testid="party-bar"][data-joined="true"]');
      await expect(warn.or(joined).first()).toBeVisible();
      if (await warn.isVisible()) await warn.click();
      await expect(joined).toBeVisible();
      await expect(hostSheet.getByTestId('party-bar')).toContainText('with Ana');
      const hostPlay = hostSheet.getByTestId('sheet-play');
      if (await hostPlay.getAttribute('data-playing') === 'false') {
        await hostPlay.click();
      }
      const hostSeconds = () => host.getByTestId('audio-element').evaluate((el: HTMLAudioElement) => el.currentTime);
      const guestAudio = guest.getByTestId('audio-element');
      await expect.poll(() => guestAudio.evaluate((el: HTMLAudioElement) => !el.paused && el.currentTime > 0.1)).toBe(true);
      if (sharedState === 'paused') {
        await hostPlay.click();
        await expect(guestAudio).toHaveJSProperty('paused', true);
      }
      const pausedBeforeTimer = await guestAudio.evaluate((el: HTMLAudioElement) => {
        el.dataset.playsDuringSleep = '0';
        el.addEventListener('play', () => { el.dataset.playsDuringSleep = '1'; });
        el.addEventListener('pause', () => { el.dataset.sleptAt = String(el.currentTime); }, { once: true });
        return el.currentTime;
      });

      const play = guestSheet.getByTestId('sheet-play');
      let sharedCommands = 0;
      guest.on('request', (request) => {
        if (request.method() === 'POST' && request.url().endsWith(`/api/books/${book.id}/party/control`)) sharedCommands++;
      });
      const sleep = guestSheet.getByRole('combobox', { name: 'Sleep timer' });
      await sleep.evaluate((select) => {
        // Shorten only the selected sleep deadline. The shared clock keeps real time.
        select.addEventListener('change', () => {
          const now = Date.now;
          Date.now = () => now() - (15 * 60_000 - 1_500);
          queueMicrotask(() => { Date.now = now; });
        }, { capture: true, once: true });
      });
      await sleep.selectOption('15');
      await expect(sleep).toHaveValue('on');
      if (sharedState === 'playing') await expect(guestAudio).toHaveAttribute('data-slept-at', /.+/);
      await expect(sleep).toHaveValue('off');
      const sleptAt = sharedState === 'paused' ? pausedBeforeTimer : Number(await guestAudio.getAttribute('data-slept-at'));
      if (sharedState === 'paused') {
        await hostPlay.click();
      } else {
        await hostSheet.getByTestId('sheet-scrubber').fill('12');
        await expect.poll(hostSeconds).toBeGreaterThan(11.5);
      }
      const hostAt = await hostSeconds();
      await expect.poll(hostSeconds).toBeGreaterThan(hostAt + 2);
      await expect(hostSheet.getByTestId('party-bar')).toContainText('with Ana');
      const after = await guestAudio.evaluate((el: HTMLAudioElement) => ({ paused: el.paused, seconds: el.currentTime }));
      expect(after.paused).toBe(true);
      expect(after.seconds).toBeCloseTo(sleptAt, 1);
      await expect(guestAudio).toHaveAttribute('data-plays-during-sleep', '0');

      const response = await club.owner.api.get(`/api/books/${book.id}/party`);
      expect(response.ok()).toBe(true);
      const room = (await response.json()) as PartyState;
      expect(room.playing).toBe(true);
      await expect(play).toHaveAccessibleName('Play');
      await play.click();
      await expect.poll(async () => {
        const guestNow = await guestAudio.evaluate((el: HTMLAudioElement) => ({ paused: el.paused, seconds: el.currentTime }));
        // The server clock is authoritative (D155). A headless background player can lag it.
        const roomTime = room.position + ((Date.now() - room.updatedAt) / 1000) * room.rate;
        return { ...guestNow, roomTime, advanced: guestNow.seconds > sleptAt + 1, trackingRoom: Math.abs(roomTime - guestNow.seconds) < 1.5 };
      }).toMatchObject({ paused: false, advanced: true, trackingRoom: true });
      expect(sharedCommands).toBe(0);
    } finally {
      await Promise.all([hostContext.close(), guestContext.close(), club.owner.api.dispose(), club.members.Ana!.api.dispose()]);
    }
  });
}
