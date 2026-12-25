import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../lib/api';
import { ClubReportsCard } from './MemberSafety';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('names the players of a reported recording and a reported video, as the reported picture is named', async () => {
  vi.spyOn(api, 'contentReports').mockResolvedValue({
    reports: [{ id: 'report_1', clubId: 'club_1', bookId: 'book_1', targetId: 'note_1', parentId: null, kind: 'comment', reason: 'spam', details: null, reporterName: 'Ana', authorName: 'Ben', createdAt: '2026-10-01T00:00:00.000Z' }],
    before: null,
  });
  vi.spyOn(api, 'reportedContent').mockResolvedValue({
    text: 'Listen to this.',
    reaction: null,
    media: [
      { id: 'one', kind: 'voice', url: '/reported/voice' },
      { id: 'two', kind: 'video', url: '/reported/video' },
    ],
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ClubReportsCard clubId="club_1" />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Review note' }));
  await screen.findByText('Listen to this.');
  expect(screen.getByLabelText('Reported recording').getAttribute('src')).toBe('/reported/voice');
  expect(screen.getByLabelText('Reported video').getAttribute('src')).toBe('/reported/video');
});
