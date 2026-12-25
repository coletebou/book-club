import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import type { ClubDetail } from '@bookclub/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api } from '../lib/api';
import { keys } from '../lib/queries';
import { ClubSettingsPage } from './ClubSettingsPage';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const CLUB: ClubDetail = {
  id: 'club_1',
  name: 'Tuesday Readers',
  description: '',
  role: 'owner',
  memberCount: 1,
  bookCount: 0,
  upNext: null,
  members: [],
  invite: { code: 'AbCd1234', url: 'https://books.example.org/join/AbCd1234' },
  createdAt: '2026-10-01T00:00:00.000Z',
  plan: { name: 'free', until: null, storage: { usedBytes: 0, maxBytes: null }, members: { count: 1, max: null }, proUrl: null },
};

describe('Club settings: the invite link', () => {
  it('says so by the link when replacing it fails: the old one still works', async () => {
    vi.spyOn(api, 'club').mockResolvedValue(CLUB);
    vi.spyOn(api, 'contentReports').mockResolvedValue({ reports: [], before: null });
    const rotate = vi.spyOn(api, 'rotateInvite').mockRejectedValue(new ApiError(500, 'internal', 'The link was not replaced.'));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(keys.session, { user: { id: 'user_ana', displayName: 'Ana', email: null, color: '#FF6B6B', source: 'local' }, setupRequired: false, upstream: null });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/clubs/club_1/settings']}>
          <Routes>
            <Route path="/clubs/:clubId/settings" element={<ClubSettingsPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Replace invite link' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('The link was not replaced.');
    expect(alert.closest('section')?.getAttribute('aria-labelledby')).toBe('invite-title');
    expect(rotate).toHaveBeenCalledWith('club_1');
  });
});
