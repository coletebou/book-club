import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/Toasts';
import { api } from '../lib/api';
import { HistoryPage } from './HistoryPage';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('announces that the history could not be loaded, once the wait ends', async () => {
  vi.spyOn(api, 'history').mockRejectedValue(new Error('offline'));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <MemoryRouter>
          <HistoryPage />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  // Waits on the words, so a missing role is what fails here and not a page that never settled.
  const words = await screen.findByText('Your history could not be loaded. Check your connection and try again.');
  expect(screen.getByRole('alert')).toBe(words);
});
