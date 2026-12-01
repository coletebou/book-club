import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceRecorder } from './VoiceRecorder';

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
    this.onstop?.();
  }
  /** What the browser does on its own when the microphone goes away: the stop event, nobody asked. */
  endByItself() {
    this.state = 'inactive';
    this.onstop?.();
  }
  capture(text: string) {
    this.ondataavailable?.({ data: new Blob([text], { type: 'audio/webm' }) });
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

  it('treats the recorder error event the same: partial take kept, microphone released, a message', async () => {
    const { onUse } = await startRecording();
    act(() => latest().capture('some audio'));
    act(() => latest().onerror?.(new Event('error')));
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
      latest().onerror?.(new Event('error'));
      latest().endByItself();
    });
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByTestId('voice-recorder').getAttribute('data-state')).toBe('preview');
  });

  it('with nothing captured, says so and goes back to the start, with no empty preview to send', async () => {
    await startRecording();
    act(() => latest().onerror?.(new Event('error')));
    expect(screen.getByRole('alert').textContent).toMatch(/stopped early/i);
    expect(screen.getByTestId('voice-recorder').getAttribute('data-state')).toBe('idle');
    expect(screen.queryByTestId('voice-preview-player')).toBeNull();
    expect(stopTrack).toHaveBeenCalled();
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
});
