import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ONE_MOMENT_MP3 } from './one-moment';

describe('the local "one moment" recording', () => {
  it('is the one MP3 that CarPlay and the web voice mode have always played, unchanged', () => {
    const bytes = Buffer.from(ONE_MOMENT_MP3, 'base64');
    // Literals from the clip as it was first added (#68): an accidental edit of the base64 would change them.
    expect(bytes.length).toBe(2601);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe('c1c4e8ef6620d211f1adb41db5949d891cfa68c75b96a2aea26327ff1db70dc9');
    expect(bytes.subarray(0, 3).toString('latin1')).toBe('ID3');
  });
});
