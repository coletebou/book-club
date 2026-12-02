import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

// The Cal panel's own code is a separate chunk, loaded by `import('./CalDialogs')` when Cal opens (D303).
// This stands in for that chunk: it throws for the first `failures` times it is asked for, then loads.
// While `gate` is set a request waits for it, so a test can look at the sheet during a load.
const chunk = vi.hoisted(() => ({ asked: 0, failures: 2, gate: null as Promise<void> | null }));
vi.mock('./CalDialogs', async () => {
  const nth = ++chunk.asked;
  if (chunk.gate) await chunk.gate;
  if (nth <= chunk.failures) throw new Error('Failed to fetch dynamically imported module');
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

const FAILED = 'Cal failed to load. Check your connection and try again.';

afterEach(() => {
  act(() => closeCal());
  cleanup();
  chunk.asked = 0;
  chunk.failures = 2;
  chunk.gate = null;
});

// Before the test that ends in a loaded chunk: a module that loads is kept by the test runner for good.
it('asks for his code afresh when Cal is closed after a failure and opened again', async () => {
  chunk.failures = Infinity;
  render(<CalHost />);
  act(() => openCal('club_1'));
  expect((await screen.findByRole('alert')).textContent).toBe(FAILED);
  expect(chunk.asked).toBe(1);

  act(() => closeCal());
  let release!: () => void;
  chunk.gate = new Promise<void>((resolve) => { release = resolve; });
  act(() => openCal('club_1'));

  // The old failure is not shown again while the new ask is out: it is "Opening Cal…" until the answer comes.
  expect((await screen.findByRole('status')).textContent).toBe('Opening Cal…');
  expect(screen.queryByRole('alert')).toBeNull();
  await vi.waitFor(() => expect(chunk.asked).toBe(2));
  release();
  expect((await screen.findByRole('alert')).textContent).toBe(FAILED);
});

it('offers Try again when Cal fails to load, asks for his code afresh each time, and keeps the keyboard in the dialog', async () => {
  render(<CalHost />);
  act(() => openCal('club_1'));

  expect((await screen.findByRole('alert')).textContent).toBe(FAILED);
  expect(chunk.asked).toBe(1);

  // A keyboard user is on the button when pressing it. The sheet stays up while the code is asked for
  // again, with the same button (named for what is going on, and not pressable twice) still holding the focus ...
  const dialog = screen.getByRole('dialog', { name: 'Ask Cal' });
  const tryAgain = screen.getByRole('button', { name: 'Try again' });
  // A polite live region is already in the dialog, empty, so that the retry's text is announced when it arrives.
  const announce = screen.getByRole('status');
  expect(announce.textContent).toBe('');
  tryAgain.focus();
  let release!: () => void;
  chunk.gate = new Promise<void>((resolve) => { release = resolve; });
  fireEvent.click(tryAgain);
  const trying = await screen.findByRole('button', { name: 'Trying again…' });
  expect(trying).toBe(tryAgain);
  expect(trying.getAttribute('aria-disabled')).toBe('true');
  expect(document.activeElement).toBe(trying);
  expect(screen.getByRole('status')).toBe(announce);
  expect(announce.textContent).toBe('Trying again…');
  fireEvent.click(trying);
  await vi.waitFor(() => expect(chunk.asked).toBe(2));
  expect(chunk.asked).toBe(2);

  // ... the rejected import is not reused: the second ask fails too, and ends on the same message and the
  // same button, not on a blank sheet, with the focus still on it and inside the dialog.
  chunk.gate = null;
  release();
  const again = await screen.findByRole('button', { name: 'Try again' });
  expect(again).toBe(tryAgain);
  expect(again.getAttribute('aria-disabled')).toBeNull();
  expect(announce.textContent).toBe('');
  expect(screen.getByRole('alert').textContent).toBe(FAILED);
  expect(document.activeElement).toBe(again);
  expect(dialog.contains(document.activeElement)).toBe(true);

  // The third ask succeeds, and the panel opens.
  fireEvent.click(again);
  expect(await screen.findByText('Cal panel')).toBeTruthy();
  expect(chunk.asked).toBe(3);
  expect(screen.queryByRole('alert')).toBeNull();
});
