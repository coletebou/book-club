import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import type { ClubDetail, NextBookState, Nomination, Round, UpNext } from '@bookclub/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api } from '../lib/api';
import { keys } from '../lib/queries';

// Every question asked here is answered yes: the dialog has its own tests (confirm.test.tsx).
vi.mock('../lib/confirm', () => ({ confirmAction: () => Promise.resolve(true) }));

import { NextBookPage } from './NextBookPage';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const ANA = { userId: 'user_ana', displayName: 'Ana', color: '#FF6B6B' };
const AT = '2026-10-01T00:00:00.000Z';

const CLUB: ClubDetail = {
  id: 'club_1',
  name: 'Tuesday Readers',
  description: '',
  role: 'owner',
  memberCount: 1,
  bookCount: 0,
  upNext: null,
  members: [],
  invite: null,
  createdAt: AT,
  plan: { name: 'free', until: null, storage: { usedBytes: 0, maxBytes: null }, members: { count: 1, max: null }, proUrl: null },
};

function roundWith(votedByMe: boolean): Round {
  const nomination: Nomination = {
    id: 'nom_1',
    roundId: 'round_1',
    title: 'Piranesi',
    author: null,
    link: null,
    pitch: null,
    createdBy: ANA,
    createdAt: AT,
    updatedAt: AT,
    votes: votedByMe ? 1 : 0,
    voters: votedByMe ? [ANA] : [],
    votedByMe,
  };
  return { id: 'round_1', clubId: 'club_1', status: 'open', openedBy: ANA, openedAt: AT, closedBy: null, closedAt: null, winnerNominationId: null, nominations: [nomination] };
}

const FAILED = new ApiError(500, 'internal', 'That did not go through.');

const UP_NEXT: UpNext = { nominationId: 'nom_0', roundId: 'round_0', title: 'Circe', author: null, link: null, pitch: null, setAt: AT };

function open(state: Partial<NextBookState>) {
  vi.spyOn(api, 'club').mockResolvedValue(CLUB);
  vi.spyOn(api, 'nextBook').mockResolvedValue({ upNext: null, round: null, history: [], ...state });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(keys.session, { user: { id: 'user_ana', displayName: 'Ana', email: null, color: '#FF6B6B', source: 'local' }, setupRequired: false, upstream: null });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/clubs/club_1/next-book']}>
        <Routes>
          <Route path="/clubs/:clubId/next-book" element={<NextBookPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('Picking the next book: what fails is said', () => {
  it.each([
    { what: 'a vote', fail: () => vi.spyOn(api, 'voteFor').mockRejectedValue(FAILED), control: 'vote-toggle', state: { round: roundWith(false) } },
    { what: 'taking a vote back', fail: () => vi.spyOn(api, 'unvoteFor').mockRejectedValue(FAILED), control: 'vote-toggle', state: { round: roundWith(true) } },
    { what: 'withdrawing a nomination', fail: () => vi.spyOn(api, 'withdrawNomination').mockRejectedValue(FAILED), control: 'nomination-withdraw', state: { round: roundWith(false) } },
    { what: 'opening a round', fail: () => vi.spyOn(api, 'openRound').mockRejectedValue(FAILED), control: 'open-round', state: {} },
    { what: 'marking Up next as done', fail: () => vi.spyOn(api, 'clearUpNext').mockRejectedValue(FAILED), control: 'up-next-clear', state: { upNext: UP_NEXT } },
  ])('$what', async ({ fail, control, state }) => {
    const request = fail();
    open(state);
    fireEvent.click(await screen.findByTestId(control));
    expect((await screen.findByRole('alert')).textContent).toBe('That did not go through.');
    expect(request).toHaveBeenCalledTimes(1);
  });
});
