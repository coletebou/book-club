import { expect, test } from '@playwright/test';
import { browserAs, clubWithAlice } from '../helpers/api';

// U2 F21 (D365): where "Ask Cal" is in the full player. The player's own header holds it from 501px
// wide; at 500px and under (a portrait phone) it is one of the tools beside Speed and Sleep instead.
// Never both, and never a floating button over the Sleep selector. The boundary is ListenPage's
// `useNarrow(NARROW_PLAYER_PX)`, which this walks across both ways in one page.
test('Ask Cal is in the player header from 501px wide and among its tools at 500px and under', async ({ browser }) => {
  const { club, book } = await clubWithAlice([], { audio: 'tiny' });
  const ctx = await browserAs(browser, club.owner, { audioOnlyView: true, serviceWorkers: 'block' });
  try {
    const page = await ctx.newPage();
    await page.setViewportSize({ width: 501, height: 800 });
    await page.goto(`/books/${book.id}/listen`);
    const player = page.getByTestId('listen-page');
    const header = player.locator('header.reader-header').getByTestId('cal-launcher');
    const tools = player.locator('.listen-tools').getByTestId('cal-launcher');
    // Talking to Cal is the speech-bubble-with-a-wave glyph (D364), the same one the panel draws, and not the microphone, which is
    // dictation's. Its path ends in the wave; the microphone's and the plain speech bubble's do not.
    const glyph = async (button: typeof header) => (await button.locator('svg path').first().getAttribute('d')) ?? '';
    const placement = async () => ({ header: await header.count(), tools: await tools.count(), all: await page.getByTestId('cal-launcher').count(), floating: await page.locator('button.cal-launcher').count() });

    await expect(header).toBeVisible();
    expect(await placement()).toEqual({ header: 1, tools: 0, all: 1, floating: 0 });
    // The header's button has no visible text: the name is its label.
    await expect(header).toHaveAccessibleName('Ask Cal by voice');
    expect(await glyph(header)).toContain('M12 8.5v5');

    await page.setViewportSize({ width: 500, height: 800 });
    await expect(tools).toBeVisible();
    expect(await placement()).toEqual({ header: 0, tools: 1, all: 1, floating: 0 });
    // The in-flow button says its name aloud, the way Chat's does beside it (WCAG 2.5.3: the name has the visible words).
    await expect(tools).toHaveText(/Ask Cal/);
    await expect(tools).toHaveAccessibleName('Ask Cal by voice');
    expect(await glyph(tools)).toContain('M12 8.5v5');

    // Back across the line the other way: the header's again, and the tools' is gone.
    await page.setViewportSize({ width: 501, height: 800 });
    await expect(header).toBeVisible();
    expect(await placement()).toEqual({ header: 1, tools: 0, all: 1, floating: 0 });

    // A phone's width, and one narrower than the widest phone still in use.
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 800 });
      await expect(tools).toBeVisible();
      expect(await placement()).toEqual({ header: 0, tools: 1, all: 1, floating: 0 });
    }
  } finally {
    await ctx.close();
  }
});
