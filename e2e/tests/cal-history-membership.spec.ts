import { expect, test } from '@playwright/test';
import { allowCal, browserAs, makeClub } from '../helpers/api';

test('the service worker cannot replay an old Cal conversation while offline', async ({ browser }) => {
  const club = await makeClub(['Bea']);
  const member = club.members.Bea!;
  await allowCal(member);
  const created = await member.api.post(`/api/clubs/${club.id}/cal/conversations`, { data: {} });
  expect(created.status()).toBe(201);
  const { id } = await created.json() as { id: string };
  const history = `/api/cal/conversations/${id}`;
  const historyUrls = [history, `/api/c%61l/conversations/${id}`];
  expect((await member.api.post(`${history}/messages`, { data: { text: 'When should we meet?' } })).status()).toBe(200);

  const context = await browserAs(browser, member);
  try {
    const page = await context.newPage();
    await page.goto(`/clubs/${club.id}`);
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker?.controller)).toBe(true);
    for (const url of historyUrls) {
      const saved = await page.evaluate(async (historyUrl) => {
        const live = await fetch(historyUrl);
        if (!live.ok) throw new Error(`Cal history returned ${live.status}`);
        // Reproduce the cache entry an older worker could leave on a returning device.
        await (await caches.open('bc-api')).put(historyUrl, live.clone());
        return live.text();
      }, url);
      expect(saved).toContain('When should we meet?');
    }

    expect((await club.owner.api.delete(`/api/clubs/${club.id}/members/${member.id}`)).status()).toBe(204);
    await context.setOffline(true);
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
    const cached = await page.evaluate((urls) => Promise.all(urls.map((url) => fetch(url).then((response) => response.ok, () => false))), historyUrls);
    expect(cached).toEqual([false, false]);
  } finally {
    await context.close();
  }
});
