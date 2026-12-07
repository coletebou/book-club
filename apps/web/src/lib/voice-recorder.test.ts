import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FALLBACK_VOICE_TYPE, openLevelTap, openVoiceRecorder } from './voice-recorder';

/** A MediaRecorder that records how it was built and reports whatever type the test gives it. */
class FakeRecorder {
  static supported: string[] = [];
  static ownType = '';
  static built: { stream: unknown; args: unknown[] }[] = [];
  static isTypeSupported(type: string) { return FakeRecorder.supported.includes(type); }
  readonly mimeType = FakeRecorder.ownType;
  constructor(stream: unknown, ...args: unknown[]) { FakeRecorder.built.push({ stream, args }); }
}

const stream = { id: 'mic' } as unknown as MediaStream;
const chunk = (type: string) => new Blob(['x'], { type });

beforeEach(() => {
  FakeRecorder.supported = [];
  FakeRecorder.ownType = '';
  FakeRecorder.built = [];
  vi.stubGlobal('MediaRecorder', FakeRecorder);
});
afterEach(() => vi.unstubAllGlobals());

describe('openVoiceRecorder', () => {
  it('asks for the first type the browser supports, in the shared picker order', () => {
    FakeRecorder.supported = ['audio/webm', 'audio/mp4'];
    const voice = openVoiceRecorder(stream, 'recorder-first');
    expect(voice.pickedType).toBe('audio/mp4');
    expect(FakeRecorder.built).toEqual([{ stream, args: [{ mimeType: 'audio/mp4' }] }]);
    expect(voice.recorder).toBeInstanceOf(FakeRecorder);
  });

  it('passes no options when nothing was picked, leaving the type to the browser', () => {
    const voice = openVoiceRecorder(stream, 'recorder-first');
    expect(voice.pickedType).toBeUndefined();
    expect(FakeRecorder.built).toEqual([{ stream, args: [] }]);
  });

  it('does not start the recorder or set a handler', () => {
    const voice = openVoiceRecorder(stream, 'picked-first');
    expect(voice.recorder).not.toHaveProperty('ondataavailable');
    expect(voice.recorder).not.toHaveProperty('onstop');
  });

  describe('blobType keeps each surface\'s rule', () => {
    it('picked-first (the notes recorder): the type asked for wins over the recorder\'s own', () => {
      FakeRecorder.supported = ['audio/webm;codecs=opus'];
      FakeRecorder.ownType = 'audio/webm';
      expect(openVoiceRecorder(stream, 'picked-first').blobType()).toBe('audio/webm;codecs=opus');
    });

    it('picked-first falls back to the recorder\'s own type when none was picked', () => {
      FakeRecorder.ownType = 'audio/ogg';
      expect(openVoiceRecorder(stream, 'picked-first').blobType()).toBe('audio/ogg');
    });

    it('recorder-first (quick memo, Cal): the recorder\'s own type wins over the one asked for', () => {
      FakeRecorder.supported = ['audio/webm;codecs=opus'];
      FakeRecorder.ownType = 'audio/webm';
      expect(openVoiceRecorder(stream, 'recorder-first').blobType()).toBe('audio/webm');
    });

    it('recorder-first falls back to the type asked for when the recorder reports none', () => {
      FakeRecorder.supported = ['audio/mp4'];
      expect(openVoiceRecorder(stream, 'recorder-first').blobType()).toBe('audio/mp4');
    });

    it('recorder-then-chunk (dictation): recorder, then the first chunk, then the type asked for', () => {
      FakeRecorder.supported = ['audio/mp4'];
      expect(openVoiceRecorder(stream, 'recorder-then-chunk').blobType([chunk('audio/ogg')])).toBe('audio/ogg');
      expect(openVoiceRecorder(stream, 'recorder-then-chunk').blobType([chunk('')])).toBe('audio/mp4');
      expect(openVoiceRecorder(stream, 'recorder-then-chunk').blobType()).toBe('audio/mp4');
      FakeRecorder.ownType = 'audio/webm';
      expect(openVoiceRecorder(stream, 'recorder-then-chunk').blobType([chunk('audio/ogg')])).toBe('audio/webm');
    });

    it.each(['picked-first', 'recorder-first', 'recorder-then-chunk'] as const)('%s never yields an empty type: dictation used to send one', (rule) => {
      expect(openVoiceRecorder(stream, rule).blobType([chunk('')])).toBe(FALLBACK_VOICE_TYPE);
      expect(openVoiceRecorder(stream, rule).blobType()).toBe('audio/webm');
    });

    it('reads the recorder\'s type when asked, not when built', () => {
      const voice = openVoiceRecorder(stream, 'recorder-first');
      Object.defineProperty(voice.recorder, 'mimeType', { value: 'audio/ogg' });
      expect(voice.blobType()).toBe('audio/ogg');
    });
  });
});

describe('openLevelTap', () => {
  class FakeContext {
    static made: FakeContext[] = [];
    static failOn: 'analyser' | 'source' | 'connect' | null = null;
    static resumeFails = false;
    closed = 0;
    resumed = 0;
    analyser = { fftSize: 0 };
    connected: unknown[] = [];
    constructor() { FakeContext.made.push(this); }
    createAnalyser() {
      if (FakeContext.failOn === 'analyser') throw new Error('no analyser');
      return this.analyser;
    }
    createMediaStreamSource(input: unknown) {
      if (FakeContext.failOn === 'source') throw new Error('no source');
      return { connect: (node: unknown) => {
        if (FakeContext.failOn === 'connect') throw new Error('cannot connect');
        this.connected.push([input, node]);
      } };
    }
    close() { this.closed += 1; return Promise.resolve(); }
    resume() { this.resumed += 1; return FakeContext.resumeFails ? Promise.reject(new Error('refused')) : Promise.resolve(); }
  }

  beforeEach(() => {
    FakeContext.made = [];
    FakeContext.failOn = null;
    FakeContext.resumeFails = false;
    vi.stubGlobal('AudioContext', FakeContext);
  });

  it('wires the stream to an analyser of the asked size', () => {
    const tap = openLevelTap(stream, 512);
    const [context] = FakeContext.made;
    expect(FakeContext.made).toHaveLength(1);
    expect(tap.context).toBe(context);
    expect(tap.analyser).toBe(context?.analyser);
    expect(tap.analyser.fftSize).toBe(512);
    expect(context?.connected).toEqual([[stream, context?.analyser]]);
  });

  it('leaves the context as it is unless asked to resume it', () => {
    openLevelTap(stream, 512);
    expect(FakeContext.made[0]?.resumed).toBe(0);
    openLevelTap(stream, 512, { resume: true });
    expect(FakeContext.made[1]?.resumed).toBe(1);
  });

  it('ignores a refused resume', async () => {
    FakeContext.resumeFails = true;
    expect(() => openLevelTap(stream, 512, { resume: true })).not.toThrow();
    await Promise.resolve();
  });

  it.each(['connect', 'source', 'analyser'] as const)('closes the context it made and rethrows when %s fails', (failOn) => {
    FakeContext.failOn = failOn;
    expect(() => openLevelTap(stream, 512, { resume: true })).toThrow();
    expect(FakeContext.made).toHaveLength(1);
    expect(FakeContext.made[0]?.closed).toBe(1);
    expect(FakeContext.made[0]?.resumed).toBe(0);
  });

  it('close() lets the context go, and does not throw when it cannot', () => {
    const tap = openLevelTap(stream, 512);
    tap.close();
    expect(FakeContext.made[0]?.closed).toBe(1);
    FakeContext.made[0]!.close = () => { throw new Error('already closed'); };
    expect(() => tap.close()).not.toThrow();
  });
});
