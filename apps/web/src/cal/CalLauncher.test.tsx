import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The floating launcher's glyph (U2 F19, D364): the button that opens Cal's voice from the player draws the same `talk` glyph as the
 * panel's Talk button and the player's own "Ask Cal by voice", not the microphone, which is the dictation button's.
 */
const state = vi.hoisted(() => ({ canAskByVoice: true }));
vi.mock('../lib/queries', () => ({
  useClubs: () => ({ data: [{ id: 'club_1' }] }),
  useSession: () => ({ data: { user: { id: 'u_1' } } }),
  useBook: () => ({ data: undefined }),
}));
vi.mock('../lib/cal-api', () => ({ calApi: { status: vi.fn(() => Promise.resolve({ enabled: true, webSearch: false })) } }));
vi.mock('./calStore', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), useCanAskCalByVoice: () => state.canAskByVoice }));

import { Icon } from '../components/Icon';
import { CalLauncher } from './CalLauncher';

const glyph = (node: Element | null) => node?.querySelector('svg path')?.getAttribute('d');
const drawn = (name: Parameters<typeof Icon>[0]['name']) => { const r = render(<Icon name={name} />); const d = glyph(r.container); r.unmount(); return d; };

beforeEach(() => {
  state.canAskByVoice = true;
  Object.defineProperty(window, 'innerWidth', { value: 400, configurable: true });
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => undefined, removeEventListener: () => undefined }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function launcherAt(path: string) {
  render(<QueryClientProvider client={new QueryClient()}><MemoryRouter initialEntries={[path]}><CalLauncher /></MemoryRouter></QueryClientProvider>);
  return screen.findByTestId('cal-launcher');
}

describe('the launcher’s glyph', () => {
  it('draws the talk glyph, not the microphone, where it opens Cal by voice', async () => {
    const button = await launcherAt('/books/b_1/listen');
    expect(button.getAttribute('aria-label')).toBe('Ask Cal by voice');
    expect(glyph(button)).toBe(drawn('talk'));
    expect(glyph(button)).not.toBe(drawn('mic'));
  });

  it('draws the sparkle where it opens the typed chat', async () => {
    const button = await launcherAt('/clubs/club_1');
    expect(button.getAttribute('aria-label')).toBe('Ask Cal');
    expect(glyph(button)).toBe(drawn('sparkle'));
  });
});
