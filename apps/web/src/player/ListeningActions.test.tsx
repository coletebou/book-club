import type * as CalStore from '../cal/calStore';
import { type BookDetail } from '@bookclub/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const dependencies = vi.hoisted(() => ({ saveNow: vi.fn(), openCal: vi.fn() }));
vi.mock('./AudioProvider', () => ({ useAudio: () => ({ saveNow: dependencies.saveNow }) }));
vi.mock('../cal/CalLauncher', () => ({ useClubCalContext: () => ({ clubId: 'club_1', enabled: true }) }));
vi.mock('../cal/calStore', async (actual) => ({ ...await actual<typeof CalStore>(), openCal: dependencies.openCal }));

import { Icon } from '../components/Icon';
import { AskListeningCal } from './ListeningActions';

function reportCarPlay(connected: boolean) {
  window.BookClubNative = { postMessage() {}, carPlayConnected: connected };
  window.dispatchEvent(new Event('bookclub:carplay-connection'));
}

afterEach(() => {
  cleanup();
  delete window.BookClubNative;
  Reflect.deleteProperty(navigator, 'mediaDevices');
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it.each([true, false])('keeps the dock launch typed after CarPlay interrupts a save (connected at tap: %s)', async (connectedAtTap) => {
  let finishSave!: () => void;
  dependencies.saveNow.mockImplementation(() => new Promise<void>((resolve) => { finishSave = resolve; }));
  const queryClient = new QueryClient();
  const book = { id: 'book_1', clubId: 'club_1' } as BookDetail;
  vi.stubGlobal('MediaRecorder', class {});
  vi.stubGlobal('AudioContext', class {});
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: vi.fn() }, configurable: true });
  reportCarPlay(connectedAtTap);
  render(
    <QueryClientProvider client={queryClient}>
      <AskListeningCal book={book} />
    </QueryClientProvider>,
  );

  fireEvent.click(screen.getByRole('button', { name: connectedAtTap ? 'Ask Cal' : 'Ask Cal by voice' }));
  await waitFor(() => expect(dependencies.saveNow).toHaveBeenCalledWith({ confirm: true }));
  expect(dependencies.openCal).not.toHaveBeenCalled();
  act(() => {
    if (!connectedAtTap) reportCarPlay(true);
    reportCarPlay(false);
    finishSave();
  });
  await waitFor(() => expect(dependencies.openCal).toHaveBeenCalledWith('club_1', 'book_1', { voice: false }));
});

// D369: a microphone on these screens records your own voice note. Cal by voice is the talk glyph
// (D364), never a microphone, and in the reader's dock he is named.
it.each([false, true])('offers Cal by voice with the talk glyph and never a microphone (in the dock: %s)', (compact) => {
  const book = { id: 'book_1', clubId: 'club_1' } as BookDetail;
  vi.stubGlobal('MediaRecorder', class {});
  vi.stubGlobal('AudioContext', class {});
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: vi.fn() }, configurable: true });
  reportCarPlay(false);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AskListeningCal book={book} compact={compact} />
    </QueryClientProvider>,
  );
  const button = screen.getByRole('button', { name: compact ? 'Ask Cal by voice about the audiobook' : 'Ask Cal by voice' });
  const glyph = (node: Element | null) => node?.querySelector('svg path')?.getAttribute('d');
  const drawn = (name: Parameters<typeof Icon>[0]['name']) => { const r = render(<Icon name={name} />); const d = glyph(r.container); r.unmount(); return d; };
  expect(glyph(button)).toBe(drawn('talk'));
  expect(glyph(button)).not.toBe(drawn('mic'));
  expect(button.textContent).toBe(compact ? 'Cal' : 'Ask Cal by voice');
});

it('draws Ask Cal by voice with the talk glyph, not the microphone of dictation (U2 F19)', () => {
  vi.stubGlobal('MediaRecorder', class {});
  vi.stubGlobal('AudioContext', class {});
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: vi.fn() }, configurable: true });
  reportCarPlay(false);
  const glyph = (node: Element | null) => node?.querySelector('svg path')?.getAttribute('d');
  const drawn = (name: Parameters<typeof Icon>[0]['name']) => { const r = render(<Icon name={name} />); const d = glyph(r.container); r.unmount(); return d; };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AskListeningCal book={{ id: 'book_1', clubId: 'club_1' } as BookDetail} />
    </QueryClientProvider>,
  );
  const button = screen.getByRole('button', { name: 'Ask Cal by voice' });
  expect(glyph(button)).toBe(drawn('talk'));
  expect(glyph(button)).not.toBe(drawn('mic'));
});
