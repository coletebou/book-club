import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

// The Cal panel's own code is a separate chunk, loaded by `import('./CalDialogs')` when Cal opens (D303).
// This stands in for that chunk: it throws for the first `failures` times it is asked for, then loads.
const chunk = vi.hoisted(() => ({ asked: 0, failures: 2 }));
vi.mock('./CalDialogs', () => {
  chunk.asked += 1;
  if (chunk.asked <= chunk.failures) throw new Error('Failed to fetch dynamically imported module');
  return {
    CalPanel: () => <div role="dialog" aria-label="Ask Cal">Cal panel</div>,
    CalConsentDialog: () => <div role="dialog" aria-label="Allow Cal to use AI?" />,
  };
});
vi.mock('../lib/queries', () => ({ useSession: () => ({ data: { user: { id: 'user_1' } } }), useClubs: () => ({ data: [] }), useBook: () => ({ data: undefined }) }));
vi.mock('../lib/cal-consent', () => ({
  calStatusKey: ['cal-status'],
  useCalConsent: () => ({ data: { enabled: true, allowed: true }, isError: false, refetch: vi.fn() }),
}));
vi.mock('../player/AudioProvider', () => ({ useAudioMaybe: () => null }));

import { CalHost } from './CalLauncher';
import { closeCal, openCal } from './calStore';

afterEach(() => {
  act(() => closeCal());
  cleanup();
});

it('offers Try again when Cal fails to load, and asks for his code afresh each time', async () => {
  render(<CalHost />);
  act(() => openCal('club_1'));

  expect((await screen.findByRole('alert')).textContent).toBe('Cal failed to load. Check your connection and try again.');
  expect(chunk.asked).toBe(1);

  // The rejected import is not reused: pressing the button asks for the chunk again, which fails a second time ...
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await vi.waitFor(() => expect(chunk.asked).toBe(2));
  // ... and ends on the same message and the same button, not on a blank sheet.
  expect((await screen.findByRole('alert')).textContent).toBe('Cal failed to load. Check your connection and try again.');

  // The third ask succeeds, and the panel opens.
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('Cal panel')).toBeTruthy();
  expect(chunk.asked).toBe(3);
  expect(screen.queryByRole('alert')).toBeNull();
});
