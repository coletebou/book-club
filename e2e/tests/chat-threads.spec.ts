import { type Page, expect, test } from '@playwright/test';
import type { ChatHistory, ChatMessageView } from '@bookclub/shared';
import { browserAs, clubWithAlice, makeClub } from '../helpers/api';

/** One chat bubble, by the text it holds. */
const bubble = (page: Page, text: string) => page.getByTestId('chat-message').filter({ hasText: text });

test('the sender can see an accepted message before chat’s live connection is ready', async ({ browser }) => {
  const club = await makeClub([]);
  const context = await browserAs(browser, club.owner, { serviceWorkers: 'block' });
  let releaseHistory!: () => void;
  const oldHistoryCanFinish = new Promise<void>((resolve) => { releaseHistory = resolve; });
  try {
    const page = await context.newPage();
    const chatUrl = `/api/clubs/${club.id}/chat`;
    const historyUrl = `${chatUrl}?channel=general`;
    let historyRead!: () => void;
    const oldHistoryWasRead = new Promise<void>((resolve) => { historyRead = resolve; });
    let historyReturned!: () => void;
    const oldHistoryReturned = new Promise<void>((resolve) => { historyReturned = resolve; });
    await page.route((url) => url.pathname + url.search === historyUrl, async (route) => {
      const old = await route.fetch();
      historyRead();
      await oldHistoryCanFinish;
      try {
        await route.fulfill({ response: old });
      } finally {
        historyReturned();
      }
    }, { times: 1 });
    let socketHeld = false;
    await page.routeWebSocket('**/ws', () => { socketHeld = true; });
    await page.goto(`/clubs/${club.id}/chat`);
    await expect.poll(() => socketHeld).toBe(true);
    await oldHistoryWasRead;

    const text = 'Are you ready for the next chapter?';
    await page.getByTestId('chat-input').fill(text);
    const posted = page.waitForResponse((response) => response.url().endsWith(chatUrl) && response.request().method() === 'POST');
    await page.getByTestId('chat-send').click();
    const confirmed = await posted;
    expect(confirmed.status()).toBe(201);
    const message = await confirmed.json() as ChatMessageView;
    const sent = bubble(page, text);
    await expect(sent).toHaveAttribute('data-message-id', message.id);
    releaseHistory();
    await oldHistoryReturned;
    await expect(sent).toHaveAttribute('data-message-id', message.id);
  } finally {
    releaseHistory();
    await context.close();
  }
});

test('chat recovers a dropped send response without saving a second message', async ({ browser }) => {
  const club = await makeClub([]);
  const context = await browserAs(browser, club.owner, { serviceWorkers: 'block' });
  try {
    const page = await context.newPage();
    const chatUrl = `/api/clubs/${club.id}/chat`;
    const attempts: Array<{ clientId: string; status: number; id: string }> = [];
    await page.routeWebSocket('**/ws', () => {});
    await page.route((url) => url.pathname === chatUrl && !url.search, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const response = await route.fetch();
      const { clientId } = route.request().postDataJSON() as { clientId: string };
      const { id } = await response.json() as ChatMessageView;
      attempts.push({ clientId, status: response.status(), id });
      if (attempts.length === 1) return route.abort();
      await route.fulfill({ response });
    });
    await page.goto(`/clubs/${club.id}/chat`);
    await expect(page.getByText('No messages yet. Say hello.')).toBeVisible();
    const input = page.getByTestId('chat-input');
    const text = 'Only one copy of this chapter question.';
    await input.fill(text);
    await page.getByTestId('chat-send').click();

    await expect.poll(() => attempts.map((attempt) => attempt.status)).toEqual([201, 200]);
    expect(attempts[0]!.clientId).toBeTruthy();
    expect(attempts[1]).toEqual({ ...attempts[0]!, status: 200 });
    await expect(input).toHaveValue('');
    await expect(bubble(page, text)).toHaveAttribute('data-message-id', attempts[0]!.id);
    const stored = await club.owner.api.get(`${chatUrl}?channel=general`);
    expect(stored.status()).toBe(200);
    const history = await stored.json() as ChatHistory;
    expect(history.messages.map((message) => message.id)).toEqual([attempts[0]!.id]);
  } finally {
    await context.close();
  }
});

for (const { changed, gateway, detail } of [
  { changed: false, gateway: false, detail: 'both responses drop and the draft is unchanged' },
  { changed: true, gateway: false, detail: 'both responses drop and the draft is edited' },
  { changed: false, gateway: true, detail: 'the retry response is replaced by a gateway error' },
]) {
  test(`chat handles a manual resend when ${detail}`, async ({ browser }) => {
    const club = await makeClub([]);
    const context = await browserAs(browser, club.owner, { serviceWorkers: 'block' });
    try {
      const page = await context.newPage();
      const chatUrl = `/api/clubs/${club.id}/chat`;
      const attempts: Array<{ clientId: string; status: number; id: string }> = [];
      await page.routeWebSocket('**/ws', () => {});
      await page.route((url) => url.pathname === chatUrl && !url.search, async (route) => {
        if (route.request().method() !== 'POST') return route.continue();
        const response = await route.fetch();
        const { clientId } = route.request().postDataJSON() as { clientId: string };
        const { id } = await response.json() as ChatMessageView;
        const gatewayFailure = gateway && attempts.length === 1;
        attempts.push({ clientId, status: gatewayFailure ? 502 : response.status(), id });
        if (gatewayFailure) return route.fulfill({ status: 502, json: { error: { message: 'Gateway temporarily unavailable.' } } });
        if (attempts.length <= 2) return route.abort();
        await route.fulfill({ response });
      });
      await page.goto(`/clubs/${club.id}/chat`);
      await expect(page.getByText('No messages yet. Say hello.')).toBeVisible();
      const input = page.getByTestId('chat-input');
      const send = page.getByTestId('chat-send');
      const initial = 'Should we start chapter three tonight?';
      const next = changed ? 'Should we start chapter four on Friday?' : initial;
      await input.fill(initial);
      await send.click();
      await expect(page.getByText(gateway ? 'Gateway temporarily unavailable.' : 'You appear to be offline.', { exact: true })).toBeVisible();
      await expect(input).toHaveValue(initial);
      expect(attempts.map((attempt) => attempt.status)).toEqual([201, gateway ? 502 : 200]);
      expect(attempts[1]!.clientId).toBe(attempts[0]!.clientId);
      if (changed) await input.fill(next);
      await send.click();

      await expect.poll(() => attempts.map((attempt) => attempt.status)).toEqual([201, gateway ? 502 : 200, changed ? 201 : 200]);
      if (changed) expect(attempts[2]!.clientId).not.toBe(attempts[0]!.clientId);
      else expect(attempts[2]).toEqual({ ...attempts[0]!, status: 200 });
      await expect(input).toHaveValue('');
      await expect(bubble(page, next)).toHaveAttribute('data-message-id', attempts[2]!.id);
      const stored = await club.owner.api.get(`${chatUrl}?channel=general`);
      expect(stored.status()).toBe(200);
      const history = await stored.json() as ChatHistory;
      const ids = changed ? [attempts[0]!.id, attempts[2]!.id] : [attempts[0]!.id];
      expect(history.messages.map((message) => message.id).sort()).toEqual(ids.sort());
    } finally {
      await context.close();
    }
  });
}

test('a late chat confirmation does not bring back a message removed in another tab', async ({ browser }) => {
  const club = await makeClub([]);
  const context = await browserAs(browser, club.owner, { serviceWorkers: 'block' });
  try {
    const page = await context.newPage();
    const chatUrl = `/api/clubs/${club.id}/chat`;
    await page.routeWebSocket('**/ws', () => {});
    await page.route((url) => url.pathname === chatUrl && !url.search, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const accepted = await route.fetch();
      expect(accepted.status()).toBe(201);
      const message = await accepted.json() as ChatMessageView;
      expect((await club.owner.api.delete(`/api/chat/${message.id}`)).status()).toBe(204);
      await route.fulfill({ response: accepted });
    });
    await page.goto(`/clubs/${club.id}/chat`);
    await expect(page.getByText('No messages yet. Say hello.')).toBeVisible();
    const text = 'This message was taken back.';
    const input = page.getByTestId('chat-input');
    await input.fill(text);
    await page.getByTestId('chat-send').click();
    await expect(input).toHaveValue('');
    await expect(bubble(page, text)).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test.describe('reply threading in chat (D200)', () => {
  test('a friend answers a message from its menu; the reply quotes it, and the quote and the thread lead back to it', async ({ browser }) => {
    const club = await makeClub(['Ana', 'Ben']);
    const anaCtx = await browserAs(browser, club.members.Ana!);
    const ana = await anaCtx.newPage();
    const benCtx = await browserAs(browser, club.members.Ben!);
    const ben = await benCtx.newPage();
    await ana.goto(`/clubs/${club.id}/chat`);
    await ana.getByTestId('chat-input').fill('Who is the White Rabbit late for?');
    await ana.getByTestId('chat-send').click();
    await expect(bubble(ana, 'Who is the White Rabbit late for?')).toBeVisible();

    await ben.goto(`/clubs/${club.id}/chat`);
    const question = bubble(ben, 'Who is the White Rabbit late for?');
    await question.getByTestId('chat-message-menu-btn').click();
    await question.getByTestId('chat-message-reply').click();
    await expect(ben.getByTestId('chat-reply-bar')).toContainText('Replying to Ana');
    await ben.getByTestId('chat-input').fill('The Duchess, I think');
    await ben.getByTestId('chat-input').press('Enter');
    await expect(ben.getByTestId('chat-reply-bar')).toHaveCount(0);

    // Live on Ana's screen: the reply, with its quote of her question, and a count under it.
    const answer = bubble(ana, 'The Duchess, I think');
    await expect(answer.getByTestId('chat-quote')).toContainText('Who is the White Rabbit late for?');
    await expect(bubble(ana, 'Who is the White Rabbit late for?').getByTestId('chat-replies')).toHaveText(/1 reply/);

    // A tap on the quote goes to the question, which glows.
    await answer.getByTestId('chat-quote').click();
    await expect(ana.locator('.chat-message.is-highlighted')).toContainText('Who is the White Rabbit late for?');

    // "1 reply" opens the thread on its own; answering there joins it.
    await bubble(ana, 'Who is the White Rabbit late for?').getByTestId('chat-replies').click();
    const thread = ana.getByTestId('chat-thread');
    await expect(thread.getByTestId('chat-message')).toHaveCount(2);
    await expect(ana.getByTestId('chat-thread-note')).toContainText('Replying in the thread');
    await ana.getByTestId('chat-input').fill('Of course, the Duchess!');
    await ana.getByTestId('chat-send').click();
    await expect(thread.getByTestId('chat-message')).toHaveCount(3);
    await ana.getByTestId('chat-thread-close').click();
    await expect(ana.getByTestId('chat-thread')).toHaveCount(0);
    await expect(bubble(ana, 'Who is the White Rabbit late for?').getByTestId('chat-replies')).toHaveText(/2 replies/);
    // Ben, too, sees the thread grow without a reload.
    await expect(bubble(ben, 'Of course, the Duchess!').getByTestId('chat-quote')).toContainText('Who is the White Rabbit late for?');

    await anaCtx.close();
    await benCtx.close();
  });

  test('a quote is gated exactly as the message it quotes: a friend not that far sees where it opens, never its words', async ({ browser }) => {
    const { club, book } = await clubWithAlice(['Ana', 'Ben']);
    const epub = book.editions.find((e) => e.kind === 'epub')!;
    const geometry = epub.geometry!;
    if (geometry.kind !== 'epub') throw new Error('expected an epub edition');
    const mid = Math.max(1, Math.floor(geometry.sectionLengths.length / 2));
    const midLocator = { kind: 'epub' as const, section: mid, offset: 0 };
    const ana = club.members.Ana!;
    await ana.api.put(`/api/books/${book.id}/progress`, {
      data: { editionId: epub.id, locator: midLocator, readSpans: [{ from: { kind: 'epub', section: 0, offset: 0 }, to: midLocator }], at: Date.now() },
    });
    const bookPage = (await (await ana.api.get(`/api/books/${book.id}`)).json()) as { progress: { userId: string; t: number }[] };
    const anasPlace = bookPage.progress.find((p) => p.userId === ana.id)!.t;
    const fenced = (await (
      await ana.api.post(`/api/clubs/${club.id}/chat`, { data: { bookId: book.id, text: 'the Queen wants every head off', spoilerUpToT: anasPlace } })
    ).json()) as ChatMessageView;
    const answer = await ana.api.post(`/api/clubs/${club.id}/chat`, { data: { text: 'and nobody is ever beheaded', parentId: fenced.id } });
    expect(answer.ok()).toBe(true);

    const benCtx = await browserAs(browser, club.members.Ben!);
    const ben = await benCtx.newPage();
    await ben.goto(`/clubs/${club.id}/chat`);
    await ben.locator(`[data-testid="chat-channel-chip"][data-book-id="${book.id}"]`).click();
    const reply = bubble(ben, 'and nobody is ever beheaded');
    await expect(reply.getByTestId('chat-quote')).toHaveAttribute('data-hidden', 'true');
    await expect(reply.getByTestId('chat-quote')).toContainText(/Spoiler up to/);
    await expect(ben.getByTestId('chat-panel')).not.toContainText('every head off');
    // The thread on its own shows him no more of it.
    await reply.getByTestId('chat-quote').click();
    await expect(ben.getByTestId('chat-panel')).not.toContainText('every head off');
    await expect(ben.locator('.chat-message.is-highlighted [data-testid="chat-spoiler-marker"]')).toBeVisible();
    await benCtx.close();
  });
});
