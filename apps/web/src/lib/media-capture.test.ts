import { describe, expect, it } from 'vitest';
import { LIMITS } from '@bookclub/shared';
import { checkPhotoFile, microphoneErrorMessage, pickVoiceMimeType, suggestedFilename } from './media-capture';

describe('media-capture (D140, D149)', () => {
  it('accepts a photo within the size cap, refuses one over it', () => {
    const small = new File([new Uint8Array(1024)], 'a.jpg', { type: 'image/jpeg' });
    expect(checkPhotoFile(small)).toEqual({ ok: true, message: null });
    const big = new File([new Uint8Array(LIMITS.photoNoteBytes + 1)], 'b.jpg', { type: 'image/jpeg' });
    const result = checkPhotoFile(big);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/larger than/);
  });

  it('picks the first mime type the browser supports, in order: mp4 (Safari) before webm (Chrome)', () => {
    const supportsOnly = (...types: string[]) => ({ isTypeSupported: (t: string) => types.includes(t) });
    expect(pickVoiceMimeType(supportsOnly('audio/mp4'))).toBe('audio/mp4');
    expect(pickVoiceMimeType(supportsOnly('audio/webm;codecs=opus', 'audio/webm'))).toBe('audio/webm;codecs=opus');
    expect(pickVoiceMimeType(supportsOnly('audio/mp4', 'audio/webm'))).toBe('audio/mp4');
    expect(pickVoiceMimeType(supportsOnly())).toBeUndefined();
  });

  it('never throws when isTypeSupported itself throws on an unknown string', () => {
    expect(pickVoiceMimeType({ isTypeSupported: () => { throw new Error('nope'); } })).toBeUndefined();
  });

  it('suggests a filename with the right extension for each mime family', () => {
    expect(suggestedFilename('voice', 'audio/mp4')).toMatch(/\.m4a$/);
    expect(suggestedFilename('voice', 'audio/webm;codecs=opus')).toMatch(/\.webm$/);
    expect(suggestedFilename('video', 'video/mp4')).toMatch(/\.mp4$/);
    expect(suggestedFilename('voice', undefined)).toMatch(/\.m4a$/);
  });
});

describe('microphoneErrorMessage (Q4-28)', () => {
  const fallback = 'Could not record. Check microphone permission and try again.';
  const named = (name: string) => Object.assign(new Error('browser words'), { name });

  it('says no microphone was found for a missing or unmatched device', () => {
    for (const name of ['NotFoundError', 'DevicesNotFoundError', 'OverconstrainedError']) {
      expect(microphoneErrorMessage(named(name), fallback)).toBe('No microphone was found. Check that one is connected.');
    }
  });

  it('says the microphone is in use or could not start for a device that cannot be opened', () => {
    for (const name of ['NotReadableError', 'TrackStartError']) {
      expect(microphoneErrorMessage(named(name), fallback)).toBe('The microphone is in use by another app or could not start. Close other apps that use it and try again.');
    }
  });

  it('keeps the caller\'s own sentence for a permission refusal and every other error', () => {
    expect(microphoneErrorMessage(named('NotAllowedError'), fallback)).toBe(fallback);
    expect(microphoneErrorMessage(named('SecurityError'), fallback)).toBe(fallback);
    expect(microphoneErrorMessage(named('AbortError'), fallback)).toBe(fallback);
    expect(microphoneErrorMessage(new Error('Could not start audio source'), fallback)).toBe(fallback);
    expect(microphoneErrorMessage(new TypeError('boom'), fallback)).toBe(fallback);
  });

  it('keeps the fallback for values that are not errors', () => {
    for (const value of [undefined, null, 'NotFoundError', 42, {}]) {
      expect(microphoneErrorMessage(value, fallback)).toBe(fallback);
    }
    expect(microphoneErrorMessage({ name: 'NotFoundError' }, fallback)).toBe('No microphone was found. Check that one is connected.');
  });
});

