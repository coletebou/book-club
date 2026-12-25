import type { BookDetail, Edition } from '@bookclub/shared';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const dependencies = vi.hoisted(() => ({ saveNow: vi.fn(), nowPlaying: vi.fn() }));
vi.mock('./AudioProvider', () => ({
  useAudio: () => ({ saveNow: dependencies.saveNow }),
  useAudioElapsedSeconds: () => 0,
  useAudioNowPlaying: dependencies.nowPlaying,
  useAudioTransportPlaying: () => false,
}));
vi.mock('../components/QuickVoiceMemo', () => ({ AudioVoiceMemo: () => null }));

import { MiniPlayer } from './MiniPlayer';

const audio = { id: 'audio', kind: 'audio', status: 'ready', tracks: [{ index: 0, title: 'Track 1', url: '/track/0', durationMs: 100_000, chapter: null }] } as unknown as Edition;
const text = { id: 'text', kind: 'epub', status: 'ready', tracks: [] } as unknown as Edition;
const book = { id: 'book', title: 'Test', author: 'Author', coverUrl: '/cover?x=1', chapters: [], editions: [text, audio] } as unknown as BookDetail;

/** Whether the page took the click over; the browser's own following of the link is then stopped, as jsdom has none. */
let taken: boolean | undefined;
const afterThePage = (event: MouseEvent) => {
  taken = event.defaultPrevented;
  event.preventDefault();
};

function Place() {
  const { pathname, search } = useLocation();
  return <output data-testid="place">{pathname + search}</output>;
}

beforeEach(() => {
  taken = undefined;
  dependencies.saveNow.mockResolvedValue(undefined);
  dependencies.nowPlaying.mockReturnValue({ book, edition: audio, track: 0, chapter: null, error: null, canSeek: true, canPlayPause: true, roomNeedsPlayTap: false });
  window.addEventListener('click', afterThePage);
});
afterEach(() => {
  window.removeEventListener('click', afterThePage);
  cleanup();
  vi.clearAllMocks();
});

it.each([
  ['metaKey', false],
  ['ctrlKey', false],
  ['shiftKey', false],
  ['altKey', false],
  ['ctrlKey', true],
] as const)('leaves a %s click on the book to the browser, as on any link (in a footer: %s)', async (modifier, footer) => {
  render(<MemoryRouter initialEntries={['/']}><MiniPlayer footer={footer} /><Place /></MemoryRouter>);
  const link = screen.getByRole('link');
  expect(link.getAttribute('href')).toBe('/books/book/read?edition=text');

  fireEvent.click(link, { [modifier]: true });
  expect(taken).toBe(false);
  expect(dependencies.saveNow).not.toHaveBeenCalled();

  // A plain click is the page's: it saves the narrator's place, then opens the book here (D309).
  fireEvent.click(link);
  expect(taken).toBe(true);
  expect(dependencies.saveNow).toHaveBeenCalledWith({ waitForOutbox: false });
  await waitFor(() => expect(screen.getByTestId('place').textContent).toBe('/books/book/read?edition=text'));
});
