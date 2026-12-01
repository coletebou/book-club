import { ONE_MOMENT_MP3 } from '@bookclub/shared';
import { describe, expect, it } from 'vitest';
import { oneMomentBlob } from './oneMoment';

describe('oneMomentBlob', () => {
  it('is the shared recording, as an audio/mpeg blob', async () => {
    const blob = oneMomentBlob();
    expect(blob.type).toBe('audio/mpeg');
    expect(blob.size).toBe(2601);
    expect(Buffer.from(await blob.arrayBuffer()).toString('base64')).toBe(ONE_MOMENT_MP3);
  });
});
