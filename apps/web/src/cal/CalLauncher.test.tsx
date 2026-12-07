import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../lib/queries', () => ({
  useSession: () => ({ data: { user: { id: 'user_1' } } }),
  useClubs: () => ({ data: [{ id: 'club_1' }] }),
  useBook: () => ({ data: { clubId: 'club_1' } }),
}));
const status = vi.hoisted(() => vi.fn(() => Promise.resolve({ enabled: true })));
vi.mock('../lib/cal-api', () => ({ calApi: { status } }));

import { CalLauncher } from './CalLauncher';

afterEach(() => {
  cleanup();
  status.mockClear();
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

it.each(['/clubs/club_1', '/books/book_1'])('floats on %s', async (path) => {
  at(path);
  expect((await screen.findByTestId('cal-launcher')).className).toBe('cal-launcher');
});

// U2 F21: on a phone the floating button sat over the player's Sleep selector, so the player has none.
// It is never a question of width here: the player and the reader put Ask Cal in their own header, and a
// portrait phone's player among its tools (ListenPage, D365), which player-launcher.spec.ts checks at 500 and 501.
it.each(['/books/book_1/listen', '/books/book_1/read'])('does not float over %s', async (path) => {
  at(path);
  // The book's club is known and Cal is reachable there (the same state as the book page above, which floats one),
  // so a button missing here is the route's doing, not a late answer.
  await waitFor(() => expect(status).toHaveBeenCalledWith('club_1'));
  await waitFor(() => expect(status).toHaveReturned());
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  expect(screen.queryByTestId('cal-launcher')).toBeNull();
});
