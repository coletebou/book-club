import { type Page, expect, test } from '@playwright/test';
import type { BookDetail, PartyState } from '@bookclub/shared';
import { ALICE_TINY_DIR, LIBRIVOX_DIR, aliceEpub, audioFolder, browserAs, clubWithAlice, uploadBook } from '../helpers/api';
import { goInApp } from '../helpers/open';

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

for (const { sleeper, hostOnly } of [
  { sleeper: 'guest', hostOnly: true },
  { sleeper: 'host', hostOnly: false },
  { sleeper: 'host', hostOnly: true },
] as const) {
  const sleepingHostInHostOnlyRoom = hostOnly && sleeper === 'host';
  test(`track-end sleep lets the ${hostOnly ? 'host-only' : 'shared-control'} room advance with the ${sleeper} asleep`, async ({ browser }) => {
    const { club, book: printed } = await clubWithAlice(['Ana'], sleepingHostInHostOnlyRoom ? { audio: 'tiny' } : {});
    const book = sleepingHostInHostOnlyRoom ? printed : await uploadBook(
      club.owner, club.id, 'audio', [audioFolder(ALICE_TINY_DIR)[0]!, audioFolder(LIBRIVOX_DIR)[1]!],
      { title: printed.title, author: printed.author, bookId: printed.id },
    );
    const hostContext = await browserAs(browser, club.owner, { serviceWorkers: 'block' });
    const guestContext = await browserAs(browser, club.members.Ana!, { serviceWorkers: 'block' });
    try {
      const [host, guest] = await Promise.all([hostContext.newPage(), guestContext.newPage()]);
      await Promise.all([openReader(host, book.id), openReader(guest, book.id)]);
      const [hostSheet, guestSheet] = await Promise.all([openPausedPlayer(host), openPausedPlayer(guest)]);
      if (hostOnly) {
        await host.route(`**/api/books/${book.id}/party/start`, async (route) => {
          const body = route.request().postDataJSON() as { settings?: object };
          await route.continue({ postData: { ...body, settings: { ...body.settings, hostOnlyControls: true } } });
        });
      }
      await hostSheet.getByRole('button', { name: 'Listen together' }).click();
      await expect(hostSheet.getByTestId('party-bar')).toHaveAttribute('data-joined', 'true');
      if (hostOnly) {
        const response = await club.owner.api.get(`/api/books/${book.id}/party`);
        expect(((await response.json()) as PartyState).settings.hostOnlyControls).toBe(true);
      }
      await guestSheet.getByTestId('party-join').click();
      const warn = guest.getByRole('button', { name: 'Join anyway' });
      const joined = guestSheet.locator('[data-testid="party-bar"][data-joined="true"]');
      await expect(warn.or(joined).first()).toBeVisible();
      if (await warn.isVisible()) await warn.click();
      await expect(joined).toBeVisible();
      await expect(hostSheet.getByTestId('party-bar')).toContainText('with Ana');
      const hostPlay = hostSheet.getByTestId('sheet-play');
      await expect(hostPlay).toHaveAccessibleName('Play');
      const sleeperPage = sleeper === 'host' ? host : guest;
      const sleeperSheet = sleeper === 'host' ? hostSheet : guestSheet;
      const awakePage = sleeper === 'host' ? guest : host;
      const sleepingAudio = sleeperPage.getByTestId('audio-element');
      const awakeAudio = awakePage.getByTestId('audio-element');
      await expect(sleepingAudio).toHaveAttribute('src', new RegExp('/tracks/0$'));
      const sleep = sleeperSheet.getByRole('combobox', { name: 'Sleep timer' });
      await sleep.selectOption('track');
      await expect(sleep).toHaveValue('track');
      if (sleeper === 'guest') {
        await expect(sleepingAudio).toHaveJSProperty('paused', true);
        // WebKit can queue ended after a paused seek (D289). Keep this ordering in both engines.
        await sleepingAudio.evaluate((el) => {
          el.dispatchEvent(new Event('seeking'));
          el.dispatchEvent(new Event('ended'));
        });
        await expect(sleep).toHaveValue('track');
      }

      let guestControls = 0;
      guest.on('request', (request) => {
        if (request.method() === 'POST' && request.url().endsWith(`/api/books/${book.id}/party/control`)) guestControls++;
      });
      await hostPlay.click();
      await expect(awakeAudio).toHaveAttribute('src', new RegExp('/tracks/1$'), { timeout: 20_000 });
      await expect.poll(() => awakeAudio.evaluate((el: HTMLAudioElement) => el.currentTime)).toBeGreaterThan(1.2);
      await expect(sleep).toHaveValue('off');
      await expect(sleepingAudio).toHaveJSProperty('paused', true);
      await expect(sleepingAudio).toHaveAttribute('src', new RegExp('/tracks/0$'));
      await expect(sleeperSheet.getByText('Only the host controls this party.')).toHaveCount(0);

      if (sleepingHostInHostOnlyRoom) {
        // The guest cannot send an advance and the host is still on file 0.
        await expect(awakeAudio).toHaveAttribute('src', /\/tracks\/2$/, { timeout: 20_000 });
        await expect.poll(() => awakeAudio.evaluate((el: HTMLAudioElement) => el.currentTime)).toBeGreaterThan(0.5);
        const response = await club.owner.api.get(`/api/books/${book.id}/party`);
        expect(response.ok()).toBe(true);
        expect(await response.json()).toMatchObject({ track: 2, playing: true, members: expect.arrayContaining([
          expect.objectContaining({ displayName: 'Ana' }),
        ]) });
        await expect(sleepingAudio).toHaveAttribute('src', /\/tracks\/0$/);
        await expect(sleepingAudio).toHaveJSProperty('paused', true);
        expect(guestControls).toBe(0);
      }

      if (sleeper === 'guest') {
        await sleep.selectOption('track');
        const [seek] = await Promise.all([
          host.waitForResponse((response) => response.url().endsWith(`/api/books/${book.id}/party/control`) &&
            (response.request().postDataJSON() as { action?: unknown } | null)?.action === 'seek'),
          hostSheet.getByTestId('sheet-scrubber').fill('12'),
        ]);
        expect(seek.ok()).toBe(true);
        expect(await seek.json()).toMatchObject({ track: 1, position: 12, playing: true });
        // Observe the existing one-second shared sync while the sleeper is still held.
        await sleeperPage.waitForTimeout(1_100);
        await expect(sleep).toHaveValue('track');
        await expect(sleepingAudio).toHaveJSProperty('paused', true);
      }

      let sharedCommands = 0;
      sleeperPage.on('request', (request) => {
        if (request.method() === 'POST' && request.url().endsWith(`/api/books/${book.id}/party/control`)) {
          const body = request.postDataJSON() as { fromTrack?: number };
          if (body.fromTrack === undefined) sharedCommands++;
        }
      });
      const wake = sleeperSheet.getByTestId('sheet-play');
      await expect(wake).toHaveAccessibleName('Play');
      await wake.click();
      await expect(sleepingAudio).toHaveAttribute('src', sleepingHostInHostOnlyRoom ? /\/tracks\/2$/ : /\/tracks\/1$/);
      await expect(sleepingAudio).toHaveJSProperty('paused', false);
      if (sleeper === 'guest') await expect(sleep).toHaveValue('track');
      expect(sharedCommands).toBe(0);

      if (sleepingHostInHostOnlyRoom) {
        const last = book.editions.find((edition) => edition.kind === 'audio')!.tracks.at(-1)!;
        const partyPath = `/api/books/${book.id}/party`;
        // Delay local ended handling so the shared clock owns the final stop too.
        await Promise.all([sleepingAudio, awakeAudio].map((audio) => audio.evaluate((el) => {
          el.addEventListener('ended', (event) => event.stopImmediatePropagation(), { capture: true });
        })));
        expect((await club.owner.api.post(`${partyPath}/control`, { data: { action: 'pause' } })).ok()).toBe(true);
        const seek = await club.owner.api.post(`${partyPath}/control`, {
          data: { action: 'seek', track: last.index, position: last.durationMs / 1000 - 1 },
        });
        expect(seek.ok()).toBe(true);
        await expect(awakeAudio).toHaveAttribute('src', new RegExp(`/tracks/${last.index}$`));
        const guestSleep = guestSheet.getByRole('combobox', { name: 'Sleep timer' });
        await guestSleep.selectOption('track');
        await expect(guestSleep).toHaveValue('track');
        expect((await club.owner.api.post(`${partyPath}/control`, { data: { action: 'play' } })).ok()).toBe(true);
        await expect(guestSleep).toHaveValue('off');
        await expect(awakeAudio).toHaveJSProperty('paused', true);
        const finished = await club.owner.api.get(partyPath);
        expect(finished.ok()).toBe(true);
        expect(await finished.json()).toMatchObject({
          track: last.index, position: last.durationMs / 1000, playing: false, paused: { reason: 'manual', by: null },
        });
        await guestSleep.selectOption('track');
        await awakePage.waitForTimeout(1_100);
        await expect(guestSleep).toHaveValue('track');
      }
    } finally {
      await Promise.all([hostContext.close(), guestContext.close(), club.owner.api.dispose(), club.members.Ana!.api.dispose()]);
    }
  });
}

test('only the host can change the room speed in its picker', async ({ browser }) => {
  const { club, book } = await clubWithAlice(['Ana'], { audio: 'tiny' });
  const hostContext = await browserAs(browser, club.owner, { serviceWorkers: 'block' });
  const guestContext = await browserAs(browser, club.members.Ana!, { serviceWorkers: 'block' });
  try {
    const [host, guest] = await Promise.all([hostContext.newPage(), guestContext.newPage()]);
    await Promise.all([openReader(host, book.id), openReader(guest, book.id)]);
    const [hostSheet, guestSheet] = await Promise.all([openPausedPlayer(host), openPausedPlayer(guest)]);
    const partyPath = `/api/books/${book.id}/party`;
    await host.route(`**${partyPath}/start`, async (route) => {
      const body = route.request().postDataJSON() as { settings?: object };
      await route.continue({ postData: { ...body, settings: { ...body.settings, hostOnlyControls: true } } });
    });
    await hostSheet.getByRole('button', { name: 'Listen together' }).click();
    await expect(hostSheet.getByTestId('party-bar')).toHaveAttribute('data-joined', 'true');
    await guestSheet.getByTestId('party-join').click();
    const warn = guest.getByRole('button', { name: 'Join anyway' });
    const joined = guestSheet.locator('[data-testid="party-bar"][data-joined="true"]');
    await expect(warn.or(joined).first()).toBeVisible();
    if (await warn.isVisible()) await warn.click();
    await expect(joined).toBeVisible();

    const guestAudio = guest.getByTestId('audio-element');
    const sleep = guestSheet.getByRole('combobox', { name: 'Sleep timer' });
    await sleep.evaluate((select) => {
      // Expire this listener's timer without shifting the shared clock.
      select.addEventListener('change', () => {
        const now = Date.now;
        Date.now = () => now() - (15 * 60_000 - 500);
        queueMicrotask(() => { Date.now = now; });
      }, { capture: true, once: true });
    });
    await sleep.selectOption('15');
    await expect(sleep).toHaveValue('off');
    await expect(guestAudio).toHaveJSProperty('paused', true);

    await guestSheet.getByTestId('speed').click();
    const guestSpeed = guest.getByRole('dialog', { name: 'Playback speed' });
    const preset = guestSpeed.getByTestId('speed-preset-1.25').getByRole('radio');
    await expect(guestSpeed.getByText('Only the host can change the room speed.')).toBeVisible();
    await expect(preset).toBeDisabled();
    await expect(guestSpeed.getByTestId('speed-down')).toBeDisabled();
    await expect(guestSpeed.getByTestId('speed-up')).toBeDisabled();
    const hostSpeedButton = hostSheet.getByTestId('speed');
    await hostSpeedButton.click();
    const hostSpeed = host.getByRole('dialog', { name: 'Playback speed' });
    const [rate] = await Promise.all([
      host.waitForResponse((response) => response.url().endsWith(`${partyPath}/control`) && (response.request().postDataJSON() as { action?: unknown } | null)?.action === 'rate'),
      hostSpeed.getByTestId('speed-preset-1.25').click(),
    ]);
    expect(rate.ok()).toBe(true);
    expect(await rate.json()).toMatchObject({ rate: 1.25 });
    await expect(guestSpeed.getByTestId('speed-value')).toHaveText('1.25×');
    await expect(guestAudio).toHaveJSProperty('playbackRate', 1);
    expect((await club.owner.api.post(`${partyPath}/leave`, { data: {} })).ok()).toBe(true);
    await expect(preset).toBeEnabled();
    await expect(guestSpeed.getByTestId('speed-up')).toBeEnabled();
    const [handoff] = await Promise.all([
      guest.waitForResponse((response) => response.url().endsWith(`${partyPath}/control`) && (response.request().postDataJSON() as { action?: unknown } | null)?.action === 'rate'),
      guestSpeed.getByTestId('speed-preset-1.5').click(),
    ]);
    expect(handoff.ok()).toBe(true);
    expect(await handoff.json()).toMatchObject({ hostId: club.members.Ana!.id, rate: 1.5 });
    await expect(guestSpeed.getByTestId('speed-value')).toHaveText('1.5×');
  } finally {
    await Promise.all([hostContext.close(), guestContext.close(), club.owner.api.dispose(), club.members.Ana!.api.dispose()]);
  }
});

test('a host-only room for another audio edition leaves local speed editable', async ({ browser }) => {
  const { club, book } = await clubWithAlice(['Ana'], { audio: 'tiny' });
  const first = book.editions.find((edition) => edition.kind === 'audio')!;
  const otherBook = await uploadBook(club.owner, club.id, 'audio', [audioFolder(LIBRIVOX_DIR)[2]!], {
    title: book.title, author: book.author, bookId: book.id,
  });
  const other = otherBook.editions.find((edition) => edition.kind === 'audio' && edition.id !== first.id)!;
  const partyPath = `/api/books/${book.id}/party`;
  const guest = club.members.Ana!;
  const context = await browserAs(browser, guest, { serviceWorkers: 'block', audioOnlyView: true });
  try {
    const started = await club.owner.api.post(`${partyPath}/start`, {
      data: { editionId: first.id, settings: { hostOnlyControls: true } },
    });
    expect(started.ok()).toBe(true);
    expect((await guest.api.post(`${partyPath}/join`, { data: {} })).ok()).toBe(true);
    const page = await context.newPage();
    await page.goto(`/books/${book.id}/listen?edition=${other.id}`);
    const audio = page.getByTestId('audio-element');
    await expect(audio).toHaveAttribute('src', other.tracks[0]!.url);
    await page.getByTestId('listen-page').getByTestId('speed').click();
    const picker = page.getByRole('dialog', { name: 'Playback speed' });
    const preset = picker.getByTestId('speed-preset-1.25');
    await expect(preset.getByRole('radio')).toBeEnabled();
    await preset.click();
    await expect(audio).toHaveJSProperty('playbackRate', 1.25);
    const room = await club.owner.api.get(partyPath);
    expect(room.ok()).toBe(true);
    expect(await room.json()).toMatchObject({ editionId: first.id, rate: 1 });
  } finally {
    await Promise.all([context.close(), club.owner.api.dispose(), guest.api.dispose()]);
  }
});

for (const surface of ['full player', 'reader sheet'] as const) {
  test(`${surface} follows host-only transport permissions when the host changes`, async ({ browser }) => {
    const { club, book } = await clubWithAlice(['Ana'], { audio: 'tiny' });
    const longTitle = 'Pneumonoultramicroscopicsilicovolcanoconiosis';
    const hostContext = await browserAs(browser, club.owner, { serviceWorkers: 'block' });
    const guestContext = await browserAs(browser, club.members.Ana!, { serviceWorkers: 'block', audioOnlyView: surface === 'full player' });
    try {
      const [host, guest] = await Promise.all([hostContext.newPage(), guestContext.newPage()]);
      if (surface === 'reader sheet') {
        const renamed = await club.owner.api.patch(`/api/books/${book.id}`, { data: { title: longTitle } });
        expect(renamed.ok()).toBe(true);
        await guest.setViewportSize({ width: 320, height: 659 });
      }
      await openReader(host, book.id);
      const hostSheet = await openPausedPlayer(host);
      const edition = book.editions.find((e) => e.kind === 'audio')!;
      const transcript = await club.owner.api.put(`/api/editions/${edition.id}/transcript`, {
        data: {
          format: 'bookclub-transcript/1', engine: 'test',
          tracks: edition.tracks.map(({ durationMs }) => ({ durationMs, words: [[100, 300, 'Sample'], [300, 600, 'words.']] })),
        },
      });
      expect(transcript.status()).toBe(202);
      await expect.poll(async () => {
        const details = (await (await club.owner.api.get(`/api/books/${book.id}`)).json()) as BookDetail;
        return details.editions.find((e) => e.id === edition.id)?.hasTranscript;
      }).toBe(true);
      if (surface === 'full player') await guest.goto(`/books/${book.id}/listen?edition=${edition.id}`);
      else await openReader(guest, book.id);
      const player = surface === 'full player' ? guest.getByTestId('listen-page') : await openPausedPlayer(guest);
      if (surface === 'reader sheet') await guest.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
      const partyPath = `/api/books/${book.id}/party`;
      await host.route(`**${partyPath}/start`, async (route) => {
        const body = route.request().postDataJSON() as { settings?: object };
        await route.continue({ postData: { ...body, settings: { ...body.settings, hostOnlyControls: true } } });
      });
      await hostSheet.getByRole('button', { name: 'Listen together' }).click();
      await expect(hostSheet.getByTestId('party-bar')).toHaveAttribute('data-joined', 'true');
      await player.getByTestId('party-join').click();
      const warn = guest.getByRole('button', { name: 'Join anyway' });
      const joined = player.locator('[data-testid="party-bar"][data-joined="true"]');
      await expect(warn.or(joined).first()).toBeVisible();
      if (await warn.isVisible()) await warn.click();
      await expect(joined).toBeVisible();

      if (surface === 'reader sheet') {
        const close = player.getByRole('button', { name: 'Close', exact: true });
        await close.click();
        await guest.getByTestId('dock-expand').click();
        await expect(close).toBeFocused();
      }
      const play = player.getByTestId(surface === 'full player' ? 'play-pause' : 'sheet-play');
      await expect(play).toHaveAccessibleName('Play');
      await expect.soft(play, `${surface} room Play is unavailable to the guest`).toBeDisabled({ timeout: 1500 });
      const next = player.getByRole('button', { name: 'Next chapter', exact: true });
      const previous = player.getByRole('button', { name: 'Previous chapter', exact: true });
      const scrubber = player.getByTestId(surface === 'full player' ? 'scrubber' : 'sheet-scrubber');
      const seekControls = [
        next, player.getByRole('button', { name: 'Back 15 seconds', exact: true }),
        player.getByRole('button', { name: 'Forward 30 seconds', exact: true }), scrubber,
      ];
      const hint = player.getByText('Only the host controls playback for the room.');
      await expect(hint).toBeVisible();
      if (surface === 'reader sheet') {
        const title = player.locator('.now-playing-text').getByText(longTitle, { exact: true });
        await expect(title).toBeVisible();
        expect(await title.evaluate((element) => {
          const text = document.createRange();
          text.selectNodeContents(element);
          return text.getClientRects().length;
        })).toBeGreaterThan(1);
        await hint.scrollIntoViewIfNeeded();
        await expect.poll(() => hint.evaluate((element) => {
          const dialog = element.closest('[role="dialog"]')!;
          const insideViewport = (target: Element) => {
            const { left, right } = target.getBoundingClientRect();
            return left >= -1 && right <= window.innerWidth + 1;
          };
          const transport = [...dialog.querySelectorAll('.transport button')];
          return {
            hintFits: insideViewport(element),
            controlCount: transport.filter((button) => {
              const { width, height } = button.getBoundingClientRect();
              return width >= 44 && height >= 44 && insideViewport(button);
            }).length,
            overflow: dialog.scrollWidth - dialog.clientWidth,
          };
        })).toEqual({ hintFits: true, controlCount: 5, overflow: 0 });
      }
      for (const control of seekControls) await expect(control).toBeDisabled();
      await expect(next).toHaveCSS('cursor', 'default');
      await expect(play).toHaveCSS('cursor', 'default');
      await expect(scrubber).toHaveCSS('cursor', 'default');
      const words = player.getByRole('region', { name: 'Audiobook transcript' });
      const sentence = words.getByRole('button', { name: 'Sample words.', exact: true });
      await words.getByRole('button', { name: 'Show words' }).click();
      await expect(sentence).toBeDisabled();
      if (surface === 'reader sheet') {
        await expect.soft(guest.getByTestId('footer-play'), 'reader dock Play is unavailable to the guest').toBeDisabled({ timeout: 1500 });
        for (const id of ['dock-scrubber', 'footer-skip-back', 'footer-skip-forward']) {
          await expect(guest.getByTestId(id)).toBeDisabled();
        }
      }
      const audio = guest.getByTestId('audio-element');
      await hostSheet.getByRole('button', { name: 'Next chapter', exact: true }).click();
      await expect(audio).toHaveAttribute('src', /\/tracks\/1$/);
      await expect(previous).toBeDisabled();
      if (surface === 'reader sheet') {
        const other = await uploadBook(club.owner, club.id, 'epub', [aliceEpub()], { title: 'Another book', author: 'Lewis Carroll' });
        await goInApp(guest, `/books/${other.id}/read`);
        const fallback = guest.getByRole('group', { name: 'Now playing', exact: true });
        await expect(fallback.getByTestId('footer-skip-back')).toBeDisabled();
        await expect(fallback.getByTestId('footer-skip-back')).toHaveCSS('cursor', 'default');
        await expect.soft(fallback.getByTestId('footer-play'), 'cross-book footer Play is unavailable to the guest').toBeDisabled({ timeout: 1500 });
        await goInApp(guest, `/clubs/${club.id}`);
        const miniPlay = guest.getByRole('region', { name: 'Now playing', exact: true }).getByRole('button', { name: 'Play', exact: true });
        await expect.soft(miniPlay, 'browse mini-player Play is unavailable to the guest').toBeDisabled({ timeout: 1500 });
        await goInApp(guest, `/books/${other.id}/read`);
      }
      expect((await club.owner.api.post(`${partyPath}/leave`, { data: {} })).ok()).toBe(true);
      if (surface === 'reader sheet') {
        await expect(guest.getByRole('group', { name: 'Now playing', exact: true }).getByTestId('footer-skip-back')).toBeEnabled();
        await goInApp(guest, `/books/${book.id}/read`);
        await guest.getByTestId('dock-expand').click();
        await words.getByRole('button', { name: 'Show words' }).click();
      }
      await expect(hint).toHaveCount(0);
      for (const control of seekControls) await expect(control).toBeEnabled();
      await expect(previous).toBeEnabled();
      await expect(sentence).toBeEnabled();
      const [seek] = await Promise.all([
        guest.waitForResponse((res) => res.url().endsWith(`${partyPath}/control`) && (res.request().postDataJSON() as { action?: unknown } | null)?.action === 'seek'),
        next.click(),
      ]);
      expect(seek.ok()).toBe(true);
      expect(await seek.json()).toMatchObject({ track: 2, hostId: club.members.Ana!.id });
      await expect(audio).toHaveAttribute('src', /\/tracks\/2$/);
      await expect(play).toBeEnabled();
      const [start] = await Promise.all([
        guest.waitForResponse((res) => res.url().endsWith(`${partyPath}/control`) && (res.request().postDataJSON() as { action?: unknown } | null)?.action === 'play'),
        play.click(),
      ]);
      expect(start.ok()).toBe(true);
      expect(await start.json()).toMatchObject({ playing: true, hostId: club.members.Ana!.id });
      if (surface === 'reader sheet') {
        await player.getByRole('button', { name: 'Close', exact: true }).click();
        await expect(guest.getByTestId('dock-scrubber')).toBeEnabled();
        await expect(guest.getByTestId('footer-skip-forward')).toBeEnabled();
      }
    } finally {
      await Promise.all([hostContext.close(), guestContext.close(), club.owner.api.dispose(), club.members.Ana!.api.dispose()]);
    }
  });
}

test('a sleeping guest can wake locally while the host-only room is paused', async ({ browser }) => {
  const { club, book } = await clubWithAlice(['Ana'], { audio: 'tiny' });
  const hostContext = await browserAs(browser, club.owner, { serviceWorkers: 'block' });
  const guestContext = await browserAs(browser, club.members.Ana!, { serviceWorkers: 'block' });
  try {
    const [host, guest] = await Promise.all([hostContext.newPage(), guestContext.newPage()]);
    await Promise.all([openReader(host, book.id), openReader(guest, book.id)]);
    const [hostSheet, guestSheet] = await Promise.all([openPausedPlayer(host), openPausedPlayer(guest)]);
    const partyPath = `/api/books/${book.id}/party`;
    await host.route(`**${partyPath}/start`, async (route) => {
      const body = route.request().postDataJSON() as { settings?: object };
      await route.continue({ postData: { ...body, settings: { ...body.settings, hostOnlyControls: true } } });
    });
    await hostSheet.getByRole('button', { name: 'Listen together' }).click();
    await expect(hostSheet.getByTestId('party-bar')).toHaveAttribute('data-joined', 'true');
    await guestSheet.getByTestId('party-join').click();
    const warn = guest.getByRole('button', { name: 'Join anyway' });
    const joined = guestSheet.locator('[data-testid="party-bar"][data-joined="true"]');
    await expect(warn.or(joined).first()).toBeVisible();
    if (await warn.isVisible()) await warn.click();
    await expect(joined).toBeVisible();


    const guestAudio = guest.getByTestId('audio-element');
    const sleep = guestSheet.getByRole('combobox', { name: 'Sleep timer' });
    await sleep.evaluate((select) => {
      select.addEventListener('change', () => {
        const now = Date.now;
        Date.now = () => now() - (15 * 60_000 - 1_500);
        queueMicrotask(() => { Date.now = now; });
      }, { capture: true, once: true });
    });
    await sleep.selectOption('15');
    await expect(sleep).toHaveValue('on');
    await expect(sleep).toHaveValue('off');
    await expect(guestAudio).toHaveJSProperty('paused', true);
    await guestAudio.evaluate((el) => {
      el.dataset.playsBeforeHost = '0';
      el.addEventListener('play', () => { el.dataset.playsBeforeHost = '1'; }, { once: true });
    });
    const play = guestSheet.getByTestId('sheet-play');
    await expect(play).toHaveAccessibleName('Play');
    await expect(play).toBeEnabled();
    let guestControls = 0;
    guest.on('request', (request) => {
      if (request.method() === 'POST' && request.url().endsWith(`${partyPath}/control`)) guestControls++;
    });
    await play.focus();
    await play.press('Space');
    await expect.soft(play, 'room Play is unavailable after the local hold clears').toBeDisabled({ timeout: 1500 });
    await expect(play).toBeFocused();
    await play.press('Space');
    const refusal = guestSheet.getByText('Only the host controls this party.');
    await expect(refusal).toHaveCount(0);
    const response = await club.owner.api.get(partyPath);
    expect(response.ok()).toBe(true);
    const room = (await response.json()) as PartyState;
    expect(room).toMatchObject({ playing: false, settings: { hostOnlyControls: true } });
    await expect(guestAudio).toHaveJSProperty('paused', true);
    await expect(guestAudio).toHaveAttribute('data-plays-before-host', '0');
    await hostSheet.getByTestId('sheet-play').click();
    await expect.poll(() => guestAudio.evaluate((el: HTMLAudioElement) => !el.paused && el.currentTime > 0.15)).toBe(true);
    await expect(play).toHaveAccessibleName('Pause');
    await expect.soft(play, 'room Pause is unavailable while the guest follows playback').toBeDisabled({ timeout: 1500 });
    expect(guestControls).toBe(0);
  } finally {
    await Promise.all([hostContext.close(), guestContext.close(), club.owner.api.dispose(), club.members.Ana!.api.dispose()]);
  }
});

for (const { surface, delayedFile } of [
  { surface: 'full player', delayedFile: false },
  { surface: 'reader sheet', delayedFile: false },
  { surface: 'reader sheet', delayedFile: true },
] as const) {
  test(`a guest can start this device after the browser refuses room playback in the ${surface}${delayedFile ? ' with delayed metadata' : ''}`, async ({ browser }) => {
    const { club, book } = await clubWithAlice(['Ana'], { audio: 'librivox' });
    const hostContext = await browserAs(browser, club.owner, { serviceWorkers: 'block' });
    const guestContext = await browserAs(browser, club.members.Ana!, { serviceWorkers: 'block', audioOnlyView: surface === 'full player' });
    let allowFile!: () => void;
    const fileAllowed = new Promise<void>((resolve) => { allowFile = resolve; });
    try {
      const [host, guest] = await Promise.all([hostContext.newPage(), guestContext.newPage()]);
      await openReader(host, book.id);
      const hostSheet = await openPausedPlayer(host);
      if (surface === 'full player') await guest.goto(`/books/${book.id}/listen`);
      else await openReader(guest, book.id);
      const player = surface === 'full player' ? guest.getByTestId('listen-page') : await openPausedPlayer(guest);
      const guestAudio = guest.getByTestId('audio-element');
      await expect(guestAudio).toHaveAttribute('src', /\/tracks\/0$/);
      const playTestId = surface === 'full player' ? 'play-pause' : 'sheet-play';
      if (delayedFile) await guest.route('**/tracks/1', async (route) => {
        await fileAllowed;
        await route.continue();
      });
      await guestAudio.evaluate((audio: HTMLAudioElement, { testId, delay }) => {
        // Reproduce the browser's gesture requirement after the two players are in place.
        const play = audio.play.bind(audio);
        let acceptedTap = false;
        let playClick: MouseEvent | null = null;
        let speedClick = false;
        document.addEventListener('click', (e) => {
          if (!e.isTrusted || !(e.target instanceof Element)) return;
          if (e.target.closest(`[data-testid="${testId}"]`)) playClick = e;
          if (e.target.closest('[data-testid="speed"]')) speedClick = true;
        }, { capture: true });
        audio.play = () => {
          if (delay && !audio.src.endsWith('/tracks/1')) return play();
          if (playClick && playClick.eventPhase !== Event.NONE) acceptedTap = true;
          // Model the browser allowing playback after an unrelated gesture while Speed is open.
          if (acceptedTap || (speedClick && document.querySelector('.speed-sheet'))) return play();
          return Promise.reject(new DOMException('A gesture is required', 'NotAllowedError'));
        };
      }, { testId: playTestId, delay: delayedFile });
      const partyPath = `/api/books/${book.id}/party`;
      await host.route(`**${partyPath}/start`, async (route) => {
        const body = route.request().postDataJSON() as { settings?: object };
        await route.continue({ postData: { ...body, settings: { ...body.settings, hostOnlyControls: true } } });
      });
      await hostSheet.getByRole('button', { name: 'Listen together' }).click();
      await expect(hostSheet.getByTestId('party-bar')).toHaveAttribute('data-joined', 'true');
      await player.getByTestId('party-join').click();
      const warn = guest.getByRole('button', { name: 'Join anyway' });
      const joined = player.locator('[data-testid="party-bar"][data-joined="true"]');
      await expect(warn.or(joined).first()).toBeVisible();
      if (await warn.isVisible()) await warn.click();
      await expect(joined).toBeVisible();

      await hostSheet.getByTestId('sheet-play').click();
      const warning = player.getByText('Tap play to start listening.');
      if (delayedFile) {
        await expect(guestAudio).toHaveJSProperty('paused', false);
        await hostSheet.getByRole('button', { name: 'Next chapter', exact: true }).click();
        await expect(guestAudio).toHaveAttribute('src', /\/tracks\/1$/);
        await expect(guestAudio).toHaveJSProperty('readyState', 0);
      } else await expect(warning).toBeVisible();
      await expect(guestAudio).toHaveJSProperty('paused', true);
      if (surface === 'reader sheet') await expect(guest.getByTestId('along-start')).toHaveCount(0);
      const room = await club.owner.api.get(partyPath);
      expect(room.ok()).toBe(true);
      expect(await room.json()).toMatchObject({ playing: true, settings: { hostOnlyControls: true } });

      const localPlay = player.getByTestId(playTestId);
      await expect(localPlay).toHaveAccessibleName('Play on this device');
      await expect(localPlay).toBeEnabled();
      if (surface === 'reader sheet') {
        await player.getByTestId('speed').click();
        const speed = guest.getByRole('dialog', { name: 'Playback speed' });
        await expect(speed).toBeVisible();
        if (delayedFile) {
          allowFile();
          await expect.poll(() => guestAudio.evaluate((audio: HTMLAudioElement) => audio.readyState)).toBeGreaterThanOrEqual(1);
        }
        const openedAt = Date.now();
        await expect.poll(() => Date.now() - openedAt).toBeGreaterThan(2100); // Two room sync ticks.
        await expect(guestAudio).toHaveJSProperty('paused', true);
        await speed.getByRole('button', { name: 'Close', exact: true }).click();
        await expect(localPlay).toHaveAccessibleName('Play on this device');
        if (!delayedFile) {
          const sleep = player.getByRole('combobox', { name: 'Sleep timer' });
          await sleep.evaluate((select) => {
            select.addEventListener('change', () => {
              const now = Date.now;
              Date.now = () => now() - (15 * 60_000 - 1_500);
              queueMicrotask(() => { Date.now = now; });
            }, { capture: true, once: true });
          });
          await sleep.selectOption('15');
          await expect(sleep).toHaveValue('on');
          await expect(sleep).toHaveValue('off');
          await expect(localPlay).toHaveAccessibleName('Play');
        }
      }
      let sharedCommands = 0;
      guest.on('request', (req) => {
        if (req.method() === 'POST' && req.url().endsWith(`${partyPath}/control`)) sharedCommands++;
      });
      await localPlay.focus();
      await localPlay.press('Space');
      await expect.poll(() => guestAudio.evaluate((audio: HTMLAudioElement) => !audio.paused && audio.currentTime > 0.15)).toBe(true);
      await expect(warning).toHaveCount(0);
      await expect(localPlay).toHaveAccessibleName('Pause');
      await expect(localPlay).toBeDisabled();
      await expect(localPlay).toBeFocused();
      await localPlay.press('Space');
      await expect(player.getByText('Only the host controls this party.', { exact: true })).toHaveCount(0);
      expect(sharedCommands).toBe(0);
    } finally {
      allowFile();
      await Promise.all([hostContext.close(), guestContext.close(), club.owner.api.dispose(), club.members.Ana!.api.dispose()]);
    }
  });
}

test('a guest can retry the current room file when its download failed', async ({ browser }) => {
  const { club, book } = await clubWithAlice(['Ana'], { audio: 'librivox' });
  const hostContext = await browserAs(browser, club.owner, { serviceWorkers: 'block' });
  const guestContext = await browserAs(browser, club.members.Ana!, { serviceWorkers: 'block' });
  try {
    const [host, guest] = await Promise.all([hostContext.newPage(), guestContext.newPage()]);
    let guestSeek: PartyState | undefined;
    guest.on('websocket', (socket) => {
      if (!socket.url().endsWith('/ws')) return;
      socket.on('framereceived', ({ payload }) => {
        const event = JSON.parse(payload.toString()) as { type: string; bookId?: string; state?: PartyState };
        if (event.type === 'party:state' && event.bookId === book.id && event.state?.track === 1 && event.state.position === 8) {
          guestSeek = event.state;
        }
      });
    });
    await Promise.all([openReader(host, book.id), openReader(guest, book.id)]);
    const [hostSheet, guestSheet] = await Promise.all([openPausedPlayer(host), openPausedPlayer(guest)]);
    const partyPath = `/api/books/${book.id}/party`;
    await host.route(`**${partyPath}/start`, async (route) => {
      const body = route.request().postDataJSON() as { settings?: object };
      await route.continue({ postData: { ...body, settings: { ...body.settings, hostOnlyControls: true } } });
    });
    let chapterAvailable = false;
    await guest.route('**/tracks/1', async (route) => {
      if (chapterAvailable) await route.continue();
      else await route.abort('failed');
    });
    await hostSheet.getByRole('button', { name: 'Listen together' }).click();
    await expect(hostSheet.getByTestId('party-bar')).toHaveAttribute('data-joined', 'true');
    await guestSheet.getByTestId('party-join').click();
    const warn = guest.getByRole('button', { name: 'Join anyway' });
    const joined = guestSheet.locator('[data-testid="party-bar"][data-joined="true"]');
    await expect(warn.or(joined).first()).toBeVisible();
    if (await warn.isVisible()) await warn.click();
    await expect(joined).toBeVisible();

    await hostSheet.getByTestId('sheet-play').click();
    await expect(hostSheet.getByTestId('sheet-play')).toHaveAccessibleName('Pause');
    await hostSheet.getByRole('button', { name: 'Next chapter', exact: true }).click();
    const guestAudio = guest.getByTestId('audio-element');
    await expect(guestAudio).toHaveAttribute('src', /\/tracks\/1$/);
    await expect.poll(() => guestAudio.evaluate((audio: HTMLAudioElement) => audio.error?.code ?? 0)).toBeGreaterThan(0);
    const error = guestSheet.getByText('This track could not be played.');
    await expect(error).toBeVisible();
    const [seek] = await Promise.all([
      host.waitForResponse((res) => res.url().endsWith(`${partyPath}/control`) && (res.request().postDataJSON() as { position?: unknown } | null)?.position === 8),
      hostSheet.getByTestId('sheet-scrubber').fill('8'),
    ]);
    expect(seek.ok()).toBe(true);
    const snapshot = await seek.json() as PartyState;
    expect(snapshot).toMatchObject({ playing: true, track: 1, position: 8, rate: 1 });
    await expect.poll(() => guestSeek?.updatedAt).toBe(snapshot.updatedAt);
    await expect.poll(() => Date.now() - snapshot.updatedAt).toBeGreaterThan(1500);

    chapterAvailable = true;
    const localPlay = guestSheet.getByTestId('sheet-play');
    await expect(localPlay).toHaveAccessibleName('Play on this device');
    await expect(localPlay).toBeEnabled();
    await guestAudio.evaluate((audio: HTMLAudioElement) => {
      audio.addEventListener('playing', () => { audio.dataset.retryStartedAt = String(audio.currentTime); }, { once: true });
    });
    let sharedCommands = 0;
    guest.on('request', (req) => {
      if (req.method() === 'POST' && req.url().endsWith(`${partyPath}/control`)) sharedCommands++;
    });
    const beforeTap = Date.now();
    await localPlay.click();
    const afterTap = Date.now();
    await expect.poll(() => guestAudio.getAttribute('data-retry-started-at')).not.toBeNull();
    const startedAt = Number(await guestAudio.getAttribute('data-retry-started-at'));
    // The room clock runs during the failure, so merely using the eight-second seek would fail.
    expect(startedAt).toBeGreaterThan(8 + (beforeTap - snapshot.updatedAt) / 1000 - 0.5);
    expect(startedAt).toBeLessThan(8 + (afterTap - snapshot.updatedAt) / 1000 + 0.75);
    await expect(guestAudio).toHaveJSProperty('paused', false);
    await expect(error).toHaveCount(0);
    await expect(localPlay).toHaveAccessibleName('Pause');
    await expect(localPlay).toBeDisabled();
    expect(sharedCommands).toBe(0);
  } finally {
    await Promise.all([hostContext.close(), guestContext.close(), club.owner.api.dispose(), club.members.Ana!.api.dispose()]);
  }
});
