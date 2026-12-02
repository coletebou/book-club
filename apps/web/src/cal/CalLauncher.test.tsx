import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../lib/queries', () => ({
  useSession: () => ({ data: { user: { id: 'user_1' } } }),
  useClubs: () => ({ data: [{ id: 'club_1' }] }),
  useBook: () => ({ data: undefined }),
}));
vi.mock('../lib/cal-api', () => ({ calApi: { status: () => Promise.resolve({ enabled: true }) } }));

import { CalLauncher } from './CalLauncher';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function at(path: string) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="*" element={<CalLauncher />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

it('floats on a club page', async () => {
  at('/clubs/club_1');
  expect((await screen.findByTestId('cal-launcher')).className).toBe('cal-launcher');
});

// U2 F21: on a phone the floating button sat over the player's Sleep selector, so the player never has one at any width.
it.each([320, 390, 500, 501, 1280])('does not float over the player or the reader at %i px wide', async (width) => {
  vi.stubGlobal('innerWidth', width);
  const club = at('/clubs/club_1');
  await screen.findByTestId('cal-launcher');
  club.unmount();
  for (const path of ['/books/book_1/listen', '/books/book_1/read']) {
    const page = at(path);
    // The club page above showed one, so the status has been fetched and is cached: anything missing here is the route's doing.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByTestId('cal-launcher')).toBeNull();
    page.unmount();
  }
});
