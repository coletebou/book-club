import { devices, expect, test } from '@playwright/test';
import { PASSWORD, allowCal, browserAs, makeClub } from '../helpers/api';

const messagesEndpoint = '**/api/cal/conversations/*/messages';

for (const committed of [true, false]) {
  test(`Cal refreshes saved chat after an interrupted reply ${committed ? 'with a saved answer' : 'before the server received it'}`, async ({ browser, browserName }, testInfo) => {
    const club = await makeClub();
    await allowCal(club.owner);
    const context = await browserAs(browser, club.owner, { ...(browserName === 'webkit' ? devices['iPhone 15'] : {}), serviceWorkers: 'block' });
    try {
      const page = await context.newPage();
      const question = 'When is our first meeting?';
      let threadId: string | undefined;
      let sends = 0;
      page.on('request', (request) => {
        if (request.method() === 'POST' && /\/api\/cal\/conversations\/[^/]+\/messages$/.test(request.url())) sends += 1;
      });
      await page.route(messagesEndpoint, async (route) => {
        threadId = new URL(route.request().url()).pathname.split('/').at(-2);
        if (!committed) return route.abort();
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        expect(await response.text()).toContain('event: done');
        await route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'event: delta\ndata: {"text":"Partial reply"}\n\n' });
      }, { times: 1 });

      await page.goto(`/clubs/${club.id}`);
      await page.getByTestId('cal-launcher').click();
      const dialog = page.getByRole('dialog', { name: 'Ask Cal' });
      const input = page.getByTestId('cal-input');
      await expect(page.getByTestId('cal-new-chat')).toBeEnabled();
      if (committed) {
        // The first history list can arrive before the new thread is visible there.
        let initialList = true;
        await page.route(`**/api/clubs/${club.id}/cal/conversations`, (route) => {
          if (initialList && route.request().method() === 'GET') {
            initialList = false;
            return route.fulfill({ json: [] });
          }
          return route.continue();
        });
      }
      await input.fill(question);
      await page.getByTestId('cal-send').click();
      await expect(dialog).toContainText('The connection to Cal was interrupted.');
      const detail = `/api/cal/conversations/${threadId}`;
      const saved = await club.owner.api.get(detail);
      expect(saved.status()).toBe(200);
      const { messages } = await saved.json() as { messages: { role: string }[] };
      expect(messages.map((message) => message.role)).toEqual(committed ? ['user', 'assistant'] : []);

      const refresh = dialog.getByRole('button', { name: 'Refresh saved chat' });
      await expect(refresh).toBeEnabled();
      const draft = 'Where should I bring the book?';
      await input.fill(draft);
      if (committed) {
        await page.route(`**${detail}`, (route) => route.fulfill({ status: 503 }), { times: 1 });
        await refresh.click();
        await expect(page.getByText('Could not refresh this chat. Try again in a moment.')).toBeVisible();
        await expect(dialog).toContainText('The connection to Cal was interrupted.');
        await expect(input).toHaveValue(draft);
      }
      const refreshed = page.waitForResponse((response) => new URL(response.url()).pathname === detail && response.request().method() === 'GET');
      await refresh.click();
      expect((await refreshed).status()).toBe(200);
      await expect(dialog).not.toContainText('The connection to Cal was interrupted.');
      await expect(input).toHaveValue(draft);
      if (committed) {
        await expect(page.getByTestId('cal-thread-current')).toHaveText(question);
        await expect(page.getByTestId('cal-message-user')).toHaveText(question);
        await expect(input).toHaveValue(draft);
      } else await expect(page.getByTestId('cal-message-user')).toHaveCount(0);
      await expect(page.getByTestId('cal-message-assistant').filter({ hasText: 'Let me check the shelf.' })).toHaveCount(committed ? 1 : 0);
      expect(sends).toBe(1);
      if (committed) await testInfo.attach('Saved Cal answer and unsent draft after refresh', { body: await dialog.screenshot(), contentType: 'image/png' });
    } finally {
      await context.close();
    }
  });
}

const rateLimit = { name: 'a rate-limited question', status: 429, code: 'rate_limited', message: "You've asked Cal a lot in the last minute. Try again shortly." };
const spendCap = {
  name: 'a question refused by the spend cap',
  status: 402,
  code: 'spend_cap',
  message: 'This club has reached its Cal budget for this month. Ask the club owner to raise CAL_MONTHLY_SPEND_CAP_USD.',
};

for (const { refusal, existing } of [
  { refusal: rateLimit, existing: false },
  { refusal: rateLimit, existing: true },
  { refusal: spendCap, existing: false },
  { refusal: spendCap, existing: true },
]) {
  test(`Cal keeps ${refusal.name} in ${existing ? 'an existing chat' : 'a new chat'}`, async ({ browser, browserName }) => {
    const club = await makeClub();
    await allowCal(club.owner);
    if (existing) {
      const created = await club.owner.api.post(`/api/clubs/${club.id}/cal/conversations`, { data: {} });
      expect(created.status()).toBe(201);
      const { id } = await created.json() as { id: string };
      const first = await club.owner.api.post(`/api/cal/conversations/${id}/messages`, { data: { text: 'What should we read?' } });
      expect(first.status()).toBe(200);
      expect(await first.text()).toContain('event: done');
    }
    const context = await browserAs(browser, club.owner, { ...(browserName === 'webkit' ? devices['iPhone 15'] : {}), serviceWorkers: 'block' });
    try {
      const page = await context.newPage();
      let attempts = 0;
      page.on('request', (request) => {
        if (request.method() === 'POST' && /\/api\/cal\/conversations\/[^/]+\/messages$/.test(new URL(request.url()).pathname)) attempts += 1;
      });
      await page.route(messagesEndpoint, (route) => route.fulfill({
        status: refusal.status,
        json: { error: { code: refusal.code, message: refusal.message } },
      }), { times: 1 });

      await page.goto(`/clubs/${club.id}`);
      const launcher = page.getByTestId('cal-launcher');
      const input = page.getByTestId('cal-input');
      const send = page.getByTestId('cal-send');
      const questions = page.getByTestId('cal-message-user');
      await launcher.click();
      await expect(page.getByTestId('cal-new-chat')).toBeEnabled();
      const question = 'When should we meet?';
      await input.fill(question);
      await send.click();
      await expect(page.getByRole('dialog', { name: 'Ask Cal' })).toContainText(refusal.message);
      await expect(input).toHaveValue(question);
      await expect(questions).toHaveCount(existing ? 1 : 0);
      expect(attempts).toBe(1);

      await page.reload();
      await launcher.click();
      await expect(input).toHaveValue(question);
      expect(attempts).toBe(1);
      await send.click();
      await expect(questions).toHaveText(existing ? ['What should we read?', question] : [question]);
      await expect(page.getByTestId('cal-message-assistant')).toHaveCount(existing ? 2 : 1);
      await expect(input).toHaveValue('');
      expect(attempts).toBe(2);
    } finally {
      await context.close();
    }
  });
}

test('Cal skips an old rate limit after a newer first question is sent', async ({ browser, browserName }) => {
  const club = await makeClub();
  await allowCal(club.owner);
  const context = await browserAs(browser, club.owner, { ...(browserName === 'webkit' ? devices['iPhone 15'] : {}), serviceWorkers: 'block' });
  let refuse!: () => void;
  const held = new Promise<void>((resolve) => { refuse = resolve; });
  try {
    const page = await context.newPage();
    await page.route(messagesEndpoint, async (route) => {
      await held;
      await route.fulfill({ status: 429, json: { error: { code: 'rate_limited', message: 'Try again shortly.' } } });
    }, { times: 1 });
    const threads = `/api/clubs/${club.id}/cal/conversations`;
    const isQuestion = (request: { method(): string; url(): string }) =>
      request.method() === 'POST' && /\/api\/cal\/conversations\/[^/]+\/messages$/.test(new URL(request.url()).pathname);
    await page.goto(`/clubs/${club.id}`);
    const launcher = page.getByTestId('cal-launcher');
    const input = page.getByTestId('cal-input');
    const send = page.getByTestId('cal-send');
    await launcher.click();
    await expect(page.getByTestId('cal-new-chat')).toBeEnabled();
    await input.fill('When should we meet?');
    const original = page.waitForRequest(isQuestion);
    await send.click();
    const originalUrl = (await original).url();
    await page.getByRole('dialog', { name: 'Ask Cal' }).getByRole('button', { name: 'Close', exact: true }).click();

    await launcher.click();
    await expect(page.getByTestId('cal-new-chat')).toBeEnabled();
    await input.fill('Where do we meet instead?');
    const later = page.waitForRequest(isQuestion);
    const refreshed = page.waitForResponse((res) => res.url().endsWith(threads) && res.request().method() === 'GET');
    await send.click();
    expect((await later).url()).not.toBe(originalUrl);
    await refreshed;
    await expect(page.getByTestId('cal-message-assistant')).toContainText('Let me check the shelf.');

    const handled = page.waitForRequest((request) => request.url().endsWith(threads) && request.method() === 'GET');
    refuse();
    await handled;
    const draftKey = `bookclub:draft:${JSON.stringify(['cal-new', club.owner.id, club.id, null])}`;
    expect(await page.evaluate((key) => localStorage.getItem(key), draftKey)).toBeNull();
    await expect(input).toHaveValue('');
    await expect(page.getByTestId('cal-message-user')).toHaveText('Where do we meet instead?');
  } finally {
    refuse();
    await context.close();
  }
});

test('Cal keeps the first question if creating its conversation fails', async ({ browser, browserName }) => {
  const club = await makeClub();
  await allowCal(club.owner);
  const context = await browserAs(browser, club.owner, { ...(browserName === 'webkit' ? devices['iPhone 15'] : {}), serviceWorkers: 'block' });
  try {
    const page = await context.newPage();
    let questionPosts = 0;
    page.on('request', (request) => {
      if (request.method() === 'POST' && /\/api\/cal\/conversations\/[^/]+\/messages$/.test(new URL(request.url()).pathname)) questionPosts += 1;
    });
    const refusal = 'Cal could not start this chat. Try again.';
    await page.route(`**/api/clubs/${club.id}/cal/conversations`, (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      return route.fulfill({ status: 503, json: { error: { message: refusal } } });
    });
    await page.goto(`/clubs/${club.id}`);
    const launcher = page.getByTestId('cal-launcher');
    const input = page.getByTestId('cal-input');
    const send = page.getByTestId('cal-send');
    await launcher.click();
    await expect(page.getByTestId('cal-new-chat')).toBeEnabled();
    const question = 'When does our chapter discussion start?';
    await input.fill(question);
    await send.click();
    await expect(page.getByRole('dialog', { name: 'Ask Cal' })).toContainText(refusal);
    await expect(input).toHaveValue(question);
    await expect(page.getByTestId('cal-message-user')).toHaveCount(0);
    expect(questionPosts).toBe(0);

    await page.unroute(`**/api/clubs/${club.id}/cal/conversations`);
    await page.reload();
    await launcher.click();
    await expect(input).toHaveValue(question);
    await send.click();
    await expect(page.getByTestId('cal-message-user')).toHaveText(question);
    await expect(page.getByTestId('cal-message-assistant')).toContainText('Let me check the shelf.');
    await expect(input).toHaveValue('');
    const key = `bookclub:draft:${JSON.stringify(['cal-new', club.owner.id, club.id, null])}`;
    expect(await page.evaluate((draftKey) => localStorage.getItem(draftKey), key)).toBeNull();
    expect(questionPosts).toBe(1);
  } finally {
    await context.close();
  }
});

test('Cal keeps a written question when Send is pressed offline', async ({ browser, browserName }) => {
  const club = await makeClub();
  await allowCal(club.owner);
  const context = await browserAs(browser, club.owner, { ...(browserName === 'webkit' ? devices['iPhone 15'] : {}), serviceWorkers: 'block' });
  try {
    const page = await context.newPage();
    let posts = 0;
    page.on('request', (request) => {
      const route = new URL(request.url()).pathname;
      if (request.method() === 'POST' && (route === `/api/clubs/${club.id}/cal/conversations` || /\/api\/cal\/conversations\/[^/]+\/messages$/.test(route))) posts += 1;
    });
    await page.goto(`/clubs/${club.id}`);
    const launcher = page.getByTestId('cal-launcher');
    const input = page.getByTestId('cal-input');
    await launcher.click();
    await expect(page.getByTestId('cal-new-chat')).toBeEnabled();
    const question = 'Where should we meet for chapter three?';
    await input.fill(question);

    await context.setOffline(true);
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
    await page.getByTestId('cal-send').click();
    await expect(input).toHaveValue(question);
    await expect(page.getByText('You’re offline. Reconnect to send your question.', { exact: true })).toBeVisible();
    await expect(page.getByTestId('cal-message-user')).toHaveCount(0);
    expect(posts).toBe(0);

    await context.setOffline(false);
    await page.reload();
    await launcher.click();
    await expect(input).toHaveValue(question);
    expect(posts).toBe(0);
    await page.getByTestId('cal-send').click();
    await expect(page.getByTestId('cal-message-user')).toHaveText(question);
    await expect(page.getByTestId('cal-message-assistant')).toContainText('Let me check the shelf.');
    await expect(input).toHaveValue('');
    expect(posts).toBe(2);
  } finally {
    await context.close();
  }
});

for (const interruption of ['before the response', 'during the reply', 'before its thread is listed', 'before a closed thread is listed', 'with an invalid final event'] as const) {
  const partial = interruption === 'during the reply' || interruption === 'before its thread is listed' || interruption === 'before a closed thread is listed';
  test(`Cal can answer the next question after a connection drops ${interruption}`, async ({ browser, browserName }, testInfo) => {
    const club = await makeClub();
    await allowCal(club.owner);
    const context = await browserAs(browser, club.owner, { ...(browserName === 'webkit' ? devices['iPhone 15'] : {}), serviceWorkers: 'block' });
    let revealThreads = () => {};
    let answerConflict = () => {};
    try {
      const page = await context.newPage();
      let sends = 0;
      let threadId: string | undefined;
      page.on('request', (request) => {
        if (request.method() === 'POST' && /\/api\/cal\/conversations\/[^/]+\/messages$/.test(request.url())) sends += 1;
      });
      await page.route(messagesEndpoint, async (route) => {
        threadId = new URL(route.request().url()).pathname.split('/').at(-2);
        if (interruption === 'before the response') {
          await route.abort();
          return;
        }
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        expect(await response.text()).toContain('event: done');
        // Let the real server save the question and answer. Break what reaches the browser.
        const body = partial
          ? 'event: delta\ndata: {"text":"Only a partial reply."}\n\n'
          : 'event: done\ndata: {}\n\n';
        await route.fulfill({ status: 200, contentType: 'text/event-stream', body });
      }, { times: 1 });

      await page.goto(`/clubs/${club.id}`);
      await page.getByTestId('cal-launcher').click();
      const input = page.getByTestId('cal-input');
      const send = page.getByTestId('cal-send');
      const nextChat = page.getByTestId('cal-new-chat');
      await expect(nextChat).toBeEnabled();
      if (partial) {
        const threadsHeld = new Promise<void>((resolve) => { revealThreads = resolve; });
        await page.route(`**/api/clubs/${club.id}/cal/conversations`, async (route) => {
          if (route.request().method() === 'GET') await threadsHeld;
          await route.continue();
        });
      }
      await input.fill('When is our first meeting?');
      await send.click();
      const dialog = page.getByRole('dialog', { name: 'Ask Cal' });
      try {
        await expect(dialog).toContainText('The connection to Cal was interrupted.');
      } finally {
        if (await dialog.isVisible()) await testInfo.attach('Cal after the interrupted reply', { body: await dialog.screenshot(), contentType: 'image/png' });
      }
      await expect(nextChat).toBeEnabled();
      await expect(dialog).not.toContainText('Only a partial reply.');
      await expect(page.getByTestId('cal-message-assistant')).toHaveCount(1);
      expect(sends).toBe(1);

      const nextQuestion = 'Where are we meeting?';
      await input.fill(nextQuestion);
      if (partial) {
        // Use the same response as the server's pending-reply gate, tested through HTTP separately.
        const conflictHeld = new Promise<void>((resolve) => { answerConflict = resolve; });
        await page.route(messagesEndpoint, async (route) => {
          await conflictHeld;
          await route.fulfill({
            status: 409,
            json: { error: { code: 'cal_reply_pending', message: 'Cal is still answering in this chat. Try again shortly.' } },
          });
        }, { times: 1 });
        await send.click();
        const thread = page.getByTestId('cal-thread-current');
        if (interruption === 'during the reply') {
          // The thread can appear in history before the refusal reaches the composer.
          revealThreads();
          await expect(thread).toHaveText('When is our first meeting?');
        }
        if (interruption === 'before a closed thread is listed') {
          // Another draft may be entered while the old panel's refusal is arriving.
          await dialog.getByRole('button', { name: 'Close', exact: true }).click();
          await page.getByTestId('cal-launcher').click();
          await input.fill('An unrelated new question');
          answerConflict();
          const key = `bookclub:draft:${JSON.stringify(['cal-thread', club.owner.id, club.id, threadId])}`;
          await expect.poll(() => page.evaluate((draftKey) => localStorage.getItem(draftKey), key)).toBe(nextQuestion);
          await expect(input).toHaveValue('An unrelated new question');
          await input.fill('');
          revealThreads();
          await expect(thread).toHaveText('When is our first meeting?');
          await expect(input).toHaveValue(nextQuestion);
        } else {
          answerConflict();
          await expect(dialog).toContainText('Cal is still answering in this chat.');
          await expect(input).toHaveValue(nextQuestion);
        }
        if (interruption === 'during the reply') {
          await expect(dialog.getByRole('button', { name: 'Refresh saved chat' })).toBeEnabled();
        }
        if (interruption === 'before its thread is listed') {
          await expect(thread).toHaveText('New chat');
          await page.getByTestId('cal-new-chat').click();
          await expect(input).toHaveValue('');
          await dialog.getByRole('button', { name: 'Close', exact: true }).click();
          await page.getByTestId('cal-launcher').click();
          revealThreads();
          await expect(thread).toHaveText('When is our first meeting?');
          await expect(input).toHaveValue(nextQuestion);
        }
        await expect(page.getByTestId('cal-message-user')).toHaveCount(1);
      }
      await send.click();
      await expect(page.getByTestId('cal-message-user').last()).toHaveText(nextQuestion);
      await expect(nextChat).toBeEnabled();
      expect(sends).toBe(partial ? 3 : 2);
      const questions = interruption === 'before the response' ? [nextQuestion] : ['When is our first meeting?', nextQuestion];
      await expect(page.getByTestId('cal-message-user')).toHaveText(questions);
      await expect(page.getByTestId('cal-message-assistant').filter({ hasText: 'Let me check the shelf.' })).toHaveCount(questions.length);
      await expect(dialog).not.toContainText('The connection to Cal was interrupted.');

      await page.getByTestId('cal-threads-open').click();
      await page.getByTestId('cal-thread').click();
      await expect(page.getByTestId('cal-message-user')).toHaveText(questions);
      await expect(page.getByTestId('cal-message-assistant')).toHaveCount(questions.length);
    } finally {
      revealThreads();
      answerConflict();
      await context.close();
    }
  });
}

const reopenedCases = [
  { newer: false, signedOut: false, title: 'Cal saves a refused follow-up when its panel closes before the response arrives' },
  { newer: true, signedOut: false, title: 'Cal skips an old refusal after the reopened panel sends a newer question' },
  { newer: false, signedOut: true, title: 'Cal does not recreate a private draft after sign-out' },
  { newer: false, signedOut: true, signsBackIn: true, title: 'Cal ignores an old-session refusal after signing back in with the same account' },
  { newer: false, signedOut: true, deleted: true, title: 'Cal does not recreate a private draft after account deletion' },
];

for (const { newer, signedOut, signsBackIn, deleted, title } of reopenedCases) test(title, async ({ browser, browserName }) => {
  const club = await makeClub();
  await allowCal(club.owner);
  const created = await club.owner.api.post(`/api/clubs/${club.id}/cal/conversations`, { data: {} });
  expect(created.status()).toBe(201);
  const { id } = await created.json() as { id: string };
  const messages = `/api/cal/conversations/${id}/messages`;
  expect((await club.owner.api.post(messages, { data: { text: 'When should we meet?' } })).status()).toBe(200);

  const context = await browserAs(browser, club.owner, { ...(browserName === 'webkit' ? devices['iPhone 15'] : {}), serviceWorkers: 'block' });
  let refuse!: () => void;
  const held = new Promise<void>((resolve) => { refuse = resolve; });
  try {
    const page = await context.newPage();
    await page.route(`**${messages}`, async (route) => {
      await held;
      await route.fulfill({ status: 409, json: { error: { code: 'cal_reply_pending', message: 'Cal is still answering in this chat.' } } });
    }, { times: 1 });
    await page.goto(`/clubs/${club.id}`);
    const launcher = page.getByTestId('cal-launcher');
    await launcher.click();
    await expect(page.getByTestId('cal-thread-current')).toHaveText('When should we meet?');
    const text = 'Which station should we meet at?';
    await page.getByTestId('cal-input').fill(text);
    const started = page.waitForRequest((request) => request.url().endsWith(messages) && request.method() === 'POST');
    await page.getByTestId('cal-send').click();
    await started;
    await page.getByRole('dialog', { name: 'Ask Cal' }).getByRole('button', { name: 'Close', exact: true }).click();
    if (signedOut) {
      await page.getByRole('link', { name: /^Settings for/ }).click();
      if (deleted) {
        await page.getByTestId('delete-account').click();
        await page.getByLabel('Your password').fill(PASSWORD);
        await page.getByTestId('confirm-delete-account').click();
      } else await page.getByTestId('sign-out').click();
      await expect(page).toHaveURL(/\/signin(?:\?|$)/);
      if (signsBackIn) {
        await page.getByLabel('Email').fill(club.owner.email);
        await page.getByLabel('Password').fill(PASSWORD);
        await page.getByRole('button', { name: 'Sign in', exact: true }).click();
        await expect(page.getByRole('heading', { level: 1, name: club.name })).toBeVisible();
        await expect.poll(() => page.evaluate(() => localStorage.getItem('bookclub:last-user'))).toBe(club.owner.id);
      }
    } else {
      await launcher.click();
      await expect(page.getByTestId('cal-thread-current')).toHaveText('When should we meet?');
      await expect(page.getByTestId('cal-input')).toHaveValue('');
    }
    const newerText = 'Where do we find the entrance?';
    const threads = `/api/clubs/${club.id}/cal/conversations`;
    if (newer) {
      const refreshed = page.waitForResponse((res) => res.url().endsWith(threads) && res.request().method() === 'GET');
      await page.getByTestId('cal-input').fill(newerText);
      await page.getByTestId('cal-send').click();
      await refreshed;
      await expect(page.getByTestId('cal-message-assistant')).toHaveCount(2);
    }
    const response = page.waitForResponse((res) => res.url().endsWith(messages) && res.status() === 409);
    const handled = page.waitForRequest((request) => request.url().endsWith(threads) && request.method() === 'GET');
    refuse();
    await response;
    await handled;
    const draftKey = `bookclub:draft:${JSON.stringify(['cal-thread', club.owner.id, club.id, id])}`;
    await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), draftKey)).toBe(newer || signedOut ? null : text);
    if (signedOut) return;
    await expect(page.getByTestId('cal-input')).toHaveValue(newer ? '' : text);
    await expect(page.getByTestId('cal-message-user')).toHaveText(newer ? ['When should we meet?', newerText] : ['When should we meet?']);
  } finally {
    refuse();
    await context.close();
  }
});
