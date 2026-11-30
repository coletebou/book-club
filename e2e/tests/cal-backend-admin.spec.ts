import { type CalBackendStatus } from '@bookclub/shared';
import { devices, expect, test } from '@playwright/test';
import { ADMIN_EMAIL, ADMIN_PASSWORD, apiAs, browserAs, makeClub } from '../helpers/api';

const backend = '/api/admin/cal-backend';

test('Cal backend is an instance admin control with live saved settings', async ({ browser, browserName }, testInfo) => {
  const club = await makeClub();
  const device = browserName === 'webkit' ? devices['iPhone 15'] : {};
  const memberContext = await browserAs(browser, club.owner, device);
  try {
    const member = await memberContext.newPage();
    await member.goto('/settings');
    await expect(member.getByRole('heading', { name: 'Settings' })).toBeVisible();
    await expect(member.getByRole('link', { name: 'Cal backend' })).toHaveCount(0);
    await member.goto('/admin/cal-backend');
    await expect(member.getByRole('alert')).toHaveText('Instance administrator access is required.');
    await expect(member.getByRole('button', { name: 'Save' })).toHaveCount(0);
  } finally {
    await memberContext.close();
  }

  const admin = await apiAs(ADMIN_EMAIL, ADMIN_PASSWORD);
  const adminContext = await browser.newContext({ ...device, storageState: await admin.storageState() });
  try {
    const page = await adminContext.newPage();
    await page.goto('/settings');
    await page.getByRole('link', { name: 'Cal backend' }).click();
    await expect(page.getByRole('heading', { name: 'Cal backend' })).toBeVisible();
    const speech = page.getByRole('combobox', { name: 'Speech to text' });
    await expect(speech.getByRole('option', { name: /Grok voice.*Not built/ })).toBeDisabled();
    await expect(speech.getByRole('option', { name: /OpenAI.*No OPENAI_API_KEY/ })).toBeDisabled();
    const sol = page.getByRole('combobox', { name: 'Sol fallback' });
    await expect(sol.getByRole('option', { name: /On.*No CAL_SOL_BASE_URL/ })).toBeDisabled();
    await expect(page.getByText(/Embedding provider:.*requires a reindex/)).toBeVisible();

    // Both browsers verify the access and options. Only one writes the shared instance row.
    if (browserName === 'chromium') {
      const before = await admin.post(`${backend}/status`);
      expect(before.status()).toBe(200);
      const previous = (await before.json() as CalBackendStatus).stored.solFallback ?? null;
      try {
        await sol.selectOption('false');
        const saved = page.waitForResponse((response) => response.url().endsWith(backend) && response.request().method() === 'PATCH');
        await page.getByRole('button', { name: 'Save' }).click();
        expect((await saved).status()).toBe(200);
        await page.reload();
        await expect(sol).toHaveValue('false');
        await expect(page.getByText('Effective: Off (stored)')).toBeVisible();
        await expect(page.getByRole('heading', { name: 'Recent changes' })).toBeVisible();
        await expect(page.getByText('Sol fallback · Off (environment) → Off (stored)').first()).toBeVisible();
      } finally {
        expect((await admin.patch(backend, { data: { solFallback: previous } })).status()).toBe(200);
      }
    }
    await testInfo.attach('Cal backend settings', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
  } finally {
    await adminContext.close();
    await admin.dispose();
  }
});
