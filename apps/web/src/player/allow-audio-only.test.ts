import { afterEach, describe, expect, it, vi } from 'vitest';
import { allowAudioOnly, readAlongFromListen, setAllowAudioOnly } from './allow-audio-only';

afterEach(() => {
  localStorage.removeItem('bookclub:allow-audio-only');
});

describe('allow audio-only view (D198)', () => {
  it('is off by default', () => {
    expect(allowAudioOnly()).toBe(false);
  });

  it('remembers the choice on this device', () => {
    setAllowAudioOnly(true);
    expect(allowAudioOnly()).toBe(true);
    // Under the key it has always had (e2e plants it too): a rename would forget everyone's choice.
    expect(localStorage.getItem('bookclub:allow-audio-only')).toBe('1');
    setAllowAudioOnly(false);
    expect(allowAudioOnly()).toBe(false);
  });

  it('holds the choice for this visit when the device cannot store it, until one is stored', () => {
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    });
    try {
      setAllowAudioOnly(true);
      expect(allowAudioOnly()).toBe(true);
    } finally {
      full.mockRestore();
    }
    setAllowAudioOnly(false);
    expect(allowAudioOnly()).toBe(false);
    localStorage.setItem('bookclub:allow-audio-only', '1');
    expect(allowAudioOnly()).toBe(true);
  });

  it('redirects /listen to the reader keeping at and comment', () => {
    expect(readAlongFromListen('book_1', 'ed_audio', new URLSearchParams())).toBe('/books/book_1/read?along=ed_audio');
    expect(readAlongFromListen('book_1', 'ed_audio', new URLSearchParams('at=0.4&comment=c1&edition=ed_audio'))).toBe(
      '/books/book_1/read?along=ed_audio&at=0.4&comment=c1',
    );
  });
});
