import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceRecorder } from './VoiceRecorder';

/**
 * A MediaRecorder started with no timeslice, as the component starts it: audio is held inside the
 * recorder and handed over in one `dataavailable` at stop, just before the `stop` event. A browser
 * that faults fires `error` first, then that final slice, then `stop` (MediaStream Recording).
 */
class FakeRecorder {
  static instances: FakeRecorder[] = [];
  static isTypeSupported(type: string) {
    return type === 'audio/webm';
  }
  readonly mimeType = 'audio/webm';
  state: 'inactive' | 'recording' | 'paused' = 'inactive';
  onerror: ((event: unknown) => void) | null = null;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  stopCalls = 0;
  /** When set, stop() ends the recorder but its final slice and stop event come later, via settle(). */
  deferStop = false;
  /** When set, no stop event ever comes (a recorder that wedged). */
  neverStops = false;
  private held: Blob[] = [];
  constructor() {
    FakeRecorder.instances.push(this);
  }
  start() {
    this.state = 'recording';
  }
  pause() {
    this.state = 'paused';
  }
  resume() {
    this.state = 'recording';
  }
  /** What a browser does when asked: a last slice, then its stop event. */
  stop() {
    this.stopCalls += 1;
    this.state = 'inactive';
    if (!this.deferStop && !this.neverStops) this.settle();
  }
  /** Audio the recorder is holding until it stops. */
  capture(text: string) {
    this.held.push(new Blob([text], { type: 'audio/webm' }));
  }
  /** Audio already handed over (a recorder given a timeslice would do this). */
  deliverNow(text: string) {
    this.ondataavailable?.({ data: new Blob([text], { type: 'audio/webm' }) });
  }
  /** The final slice, then the stop event. */
  settle() {
    this.state = 'inactive';
    for (const data of this.held.splice(0)) this.ondataavailable?.({ data });
    this.onstop?.();
  }
  /** What the browser does on its own when the microphone goes away: the stop event, nobody asked. */
  endByItself() {
    this.settle();
  }
  /** A fault as a browser reports it: the error first, the recorder already inactive, then the data and stop. */
  browserFault() {
    this.state = 'inactive';
    this.onerror?.(new Event('error'));
    this.settle();
  }
  /** A fault that leaves the recorder running: only the error event comes. */
  errorOnly() {
    this.onerror?.(new Event('error'));
  }
}

const stopTrack = vi.fn();
const latest = () => FakeRecorder.instances[FakeRecorder.instances.length - 1]!;

async function startRecording(onUse = vi.fn(), onCancel = vi.fn()) {
  render(<VoiceRecorder onUse={onUse} onCancel={onCancel} />);
  fireEvent.click(screen.getByTestId('voice-record-start'));
  await waitFor(() => expect(screen.getByTestId('voice-recorder').getAttribute('data-state')).toBe('recording'));
  return { onUse, onCancel };
}

beforeEach(() => {
  FakeRecorder.instances = [];
  stopTrack.mockReset();
  vi.stubGlobal('MediaRecorder', FakeRecorder);
  vi.stubGlobal('navigator', { onLine: true, mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop: stopTrack }] }) } });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a note that stops early (Q4-04)', () => {
  it('keeps what was captured, says it stopped early and lets the member use it, when the browser ends the take on its own', async () => {
    const { onUse } = await startRecording();
    act(() => latest().capture('first seconds'));
    act(() => latest().endByItself());
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toMatch(/stopped early/i);
    expect(alert.textContent).toMatch(/kept/i);
    expect(screen.getByTestId('voice-recorder').getAttribute('data-state')).toBe('preview');
    expect(screen.getByTestId('voice-preview-player')).toBeTruthy();
    expect(stopTrack).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('voice-use'));
    expect(onUse).toHaveBeenCalledOnce();
    expect((onUse.mock.calls[0]![0] as Blob).size).toBe('first seconds'.length);
  });

  it('names the player of the take you are about to use', async () => {
    await startRecording();
    act(() => latest().capture('some audio'));
    act(() => latest().endByItself());
    expect(screen.getByLabelText('Play your recording')).toBe(screen.getByTestId('voice-preview-player'));
  });

  it('treats the recorder error event the same: partial take kept, microphone released, a message', async () => {
    const { onUse } = await startRecording();
    act(() => latest().capture('some audio'));
    act(() => latest().browserFault());
    expect(screen.getByRole('alert').textContent).toMatch(/stopped early/i);
    expect(screen.getByTestId('voice-recorder').getAttribute('data-state')).toBe('preview');
    expect(stopTrack).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('voice-use'));
    expect((onUse.mock.calls[0]![0] as Blob).size).toBe('some audio'.length);
  });

  it('says so once, even when an error is followed by the stop event the browser sends after it', async () => {
    await startRecording();
    act(() => latest().capture('some audio'));
    act(() => {
      latest().browserFault();
      latest().endByItself();
    });
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByTestId('voice-recorder').getAttribute('data-state')).toBe('preview');
  });

  it('with nothing captured, says so and goes back to the start, with no empty preview to send', async () => {
    await startRecording();
    act(() => latest().browserFault());
    expect(screen.getByRole('alert').textContent).toMatch(/stopped early/i);
    expect(screen.getByTestId('voice-recorder').getAttribute('data-state')).toBe('idle');
    expect(screen.queryByTestId('voice-preview-player')).toBeNull();
    expect(stopTrack).toHaveBeenCalled();
  });

  it('keeps the audio that the browser hands over after its error: error, then data, then stop', async () => {
    const { onUse } = await startRecording();
    act(() => latest().capture('the whole take'));
    // As a browser orders it: the recorder is already inactive when the error fires.
    act(() => {
      latest().state = 'inactive';
      latest().onerror?.(new Event('error'));
    });
    // Nothing is final until the stop event: the take has not been judged empty yet.
    expect(screen.getByTestId('voice-recorder').getAttribute('data-state')).toBe('recording');
    expect(latest().stopCalls).toBe(0);
    act(() => latest().settle());
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('alert').textContent).toMatch(/kept/i);
    expect(screen.getByRole('alert').textContent).not.toMatch(/before anything was captured/i);
    expect(screen.getByTestId('voice-recorder').getAttribute('data-state')).toBe('preview');
    fireEvent.click(screen.getByTestId('voice-use'));
    expect((onUse.mock.calls[0]![0] as Blob).size).toBe('the whole take'.length);
  });

  it('stops a recorder that an error left running, and keeps what that stop hands over', async () => {
    const { onUse } = await startRecording();
    act(() => latest().capture('still held'));
    act(() => latest().errorOnly());
    expect(latest().stopCalls).toBe(1);
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByTestId('voice-recorder').getAttribute('data-state')).toBe('preview');
    fireEvent.click(screen.getByTestId('voice-use'));
    expect((onUse.mock.calls[0]![0] as Blob).size).toBe('still held'.length);
  });

  it('does not wait forever for a stop event that never comes: it ends with what it has and lets the microphone go', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    render(<VoiceRecorder onUse={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByTestId('voice-record-start'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    latest().neverStops = true;
    act(() => latest().deliverNow('what arrived'));
    act(() => latest().errorOnly());
    expect(screen.getByTestId('voice-recorder').getAttribute('data-state')).toBe('recording');
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(screen.getByTestId('voice-recorder').getAttribute('data-state')).toBe('preview');
    expect(screen.getByRole('alert').textContent).toMatch(/kept/i);
    expect(stopTrack).toHaveBeenCalled();
  });

  it('does not call an error a fault once the member has pressed Stop', async () => {
    await startRecording();
    latest().deferStop = true;
    act(() => latest().capture('some audio'));
    fireEvent.click(screen.getByTestId('voice-stop'));
    act(() => latest().onerror?.(new Event('error')));
    act(() => latest().settle());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('voice-recorder').getAttribute('data-state')).toBe('preview');
  });

  it('forgets the message when the member records again', async () => {
    await startRecording();
    act(() => latest().capture('some audio'));
    act(() => latest().endByItself());
    fireEvent.click(screen.getByTestId('voice-rerecord'));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says nothing when the member pressed Stop', async () => {
    await startRecording();
    act(() => latest().capture('some audio'));
    fireEvent.click(screen.getByTestId('voice-stop'));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('voice-recorder').getAttribute('data-state')).toBe('preview');
  });

  it('says nothing when the recorder stops itself at the five minute limit', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'requestAnimationFrame', 'cancelAnimationFrame'] });
    render(<VoiceRecorder onUse={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByTestId('voice-record-start'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('voice-recorder').getAttribute('data-state')).toBe('recording');
    act(() => latest().capture('five minutes'));
    act(() => {
      vi.setSystemTime(Date.now() + 301_000);
      vi.advanceTimersByTime(40);
    });
    expect(latest().stopCalls).toBe(1);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('voice-recorder').getAttribute('data-state')).toBe('preview');
  });

  it('asks the recorder to stop once at the five minute limit, however many clock ticks pass before its stop event', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'requestAnimationFrame', 'cancelAnimationFrame'] });
    render(<VoiceRecorder onUse={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByTestId('voice-record-start'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    latest().deferStop = true;
    act(() => {
      vi.setSystemTime(Date.now() + 301_000);
      vi.advanceTimersByTime(100);
    });
    expect(latest().stopCalls).toBe(1);
    act(() => latest().settle());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('voice-recorder').getAttribute('data-state')).toBe('preview');
  });
});

describe('a microphone that cannot be opened (Q4-28)', () => {
  const refuseWith = (name: string) =>
    vi.stubGlobal('navigator', { onLine: true, mediaDevices: { getUserMedia: async () => { throw Object.assign(new Error('browser words'), { name }); } } });
  const tryRecording = async () => {
    render(<VoiceRecorder onUse={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByTestId('voice-record-start'));
    return waitFor(() => screen.getByRole('alert'));
  };

  it('says no microphone was found, not to check a permission, when there is none', async () => {
    refuseWith('NotFoundError');
    expect((await tryRecording()).textContent).toBe('No microphone was found. Check that one is connected.');
    expect(screen.getByTestId('voice-recorder').getAttribute('data-state')).toBe('idle');
  });

  it('says the microphone is in use by another app when it cannot be read', async () => {
    refuseWith('NotReadableError');
    expect((await tryRecording()).textContent).toBe('The microphone is in use by another app or could not start. Close other apps that use it and try again.');
  });

  it('keeps the permission sentence for a refusal and for any other failure', async () => {
    refuseWith('NotAllowedError');
    expect((await tryRecording()).textContent).toBe('Could not reach the microphone. Check its permission and try again.');
    cleanup();
    refuseWith('SomethingElse');
    expect((await tryRecording()).textContent).toBe('Could not reach the microphone. Check its permission and try again.');
  });
});

