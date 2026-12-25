import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { allowAudioOnly, setAllowAudioOnly } from './player/allow-audio-only';

/* What a tab holds only in memory, when another tab has signed someone else in on the device. */

vi.mock('./pages/HomePage', () => ({ HomePage: () => <p>Home</p> }));
vi.mock('./cal/CalLauncher', () => ({ CalHost: () => null, CalLauncher: () => null }));
vi.mock('./search/SearchLauncher', () => ({ SearchLauncher: () => null }));
vi.mock('./components/Notifications', () => ({ NotificationBell: () => null, NotificationToasts: () => null }));
vi.mock('./lib/realtime', async (original) => ({ ...(await original<object>()), initRealtime: () => ({ start: () => undefined, stop: () => undefined }) }));

const { App } = await import('./App');

let signedIn: string;

beforeEach(() => {
  localStorage.clear();
  signedIn = 'user_ana';
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url.startsWith('/api/session')
        ? new Response(JSON.stringify({ user: { id: signedIn, displayName: signedIn }, setupRequired: false }), { headers: { 'Content-Type': 'application/json' } })
        : new Response('{}', { status: 404 }),
    ),
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('forgets a choice of the audio-only view that only this tab was holding, the device being full', async () => {
  render(<App />);
  await waitFor(() => expect(localStorage.getItem('bookclub:last-user')).toBe('user_ana'));
  const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
    throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
  });
  setAllowAudioOnly(true);
  full.mockRestore();
  expect(allowAudioOnly()).toBe(true);

  // Another tab signs Ben in: it has forgotten the device already, and Ben has settings of his own.
  signedIn = 'user_ben';
  localStorage.setItem('bookclub:last-user', 'user_ben');
  localStorage.setItem('bookclub:speed', '1.5');
  window.dispatchEvent(new StorageEvent('storage', { key: 'bookclub:last-user', oldValue: 'user_ana', newValue: 'user_ben' }));

  await screen.findByRole('link', { name: 'Settings for user_ben' }, { timeout: 10_000 });
  expect(allowAudioOnly()).toBe(false);
  expect(localStorage.getItem('bookclub:speed')).toBe('1.5');
});
