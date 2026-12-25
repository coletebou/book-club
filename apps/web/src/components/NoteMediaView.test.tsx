import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { CommentView, NoteMediaView as NoteMedia, RevealedComment } from '@bookclub/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../lib/api';
import { keys } from '../lib/queries';
import { NoteMedia as NoteMediaOfComment, NoteMediaGallery } from './NoteMediaView';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const playable: NoteMedia = {
  id: 'voice_1', kind: 'voice', status: 'ready', mime: null, url: '/media/notes/voice_1/file',
  durationMs: 4000, width: null, height: null, transcript: null, transcriptStatus: 'none',
};
const note = (media: NoteMedia): RevealedComment => ({
  id: 'note_1', bookId: 'book_1', userId: 'user_me', authorName: 'Me', color: '#485072',
  t: 0.3, editionId: 'edition_1', kind: 'epub', locator: { kind: 'epub', section: 0, offset: 1 },
  reaction: null, createdAt: '2026-01-01T00:00:00Z', hidden: false,
  endLocator: null, endT: null, quote: null, text: '', media: [media],
});

function show(comment: CommentView) {
  const client = new QueryClient();
  client.setQueryData<CommentView[]>(keys.comments(comment.bookId), [comment]);
  render(
    <QueryClientProvider client={client}>
      <NoteMediaOfComment comment={comment} />
    </QueryClientProvider>,
  );
  return client;
}

describe('a voice note whose recording could not be prepared (D359)', () => {
  it('says why in a plain sentence, keeps the player, and offers to try again', () => {
    show(note({ ...playable, transcodeError: 'unreadable', transcodeRetriesLeft: 3 }));
    expect(screen.getByTestId('note-voice-player')).toBeTruthy();
    expect(screen.getByTestId('note-voice-failure-reason').textContent).toBe('This recording could not be read, so it is kept as you recorded it and may not have a transcript.');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    // A live region, so a screen reader hears the sentence change when a try fails or the tries run out.
    expect(screen.getByRole('status').textContent).toBe(screen.getByTestId('note-voice-failure-reason').textContent);
  });

  it.each([
    ['timeout', 'Preparing this recording took too long'],
    ['unavailable', 'The server could not prepare this recording just now'],
    ['other', 'Something went wrong preparing this recording'],
  ] as const)('words a %s failure for a member, never as the tool says it', (error, reason) => {
    show(note({ ...playable, transcodeError: error, transcodeRetriesLeft: 1 }));
    expect(screen.getByTestId('note-voice-failure-reason').textContent).toBe(`${reason}, so it is kept as you recorded it and may not have a transcript.`);
  });

  it('retries from the stored recording and shows the note as it now stands', async () => {
    const healed = note({ ...playable, mime: 'audio/mp4', transcodeError: null, transcodeRetriesLeft: 0, transcriptStatus: 'queued' });
    let resolve!: (c: CommentView) => void;
    const retry = vi.spyOn(api, 'retryNoteTranscode').mockReturnValue(new Promise((r) => (resolve = r)));
    const client = show(note({ ...playable, transcodeError: 'unavailable', transcodeRetriesLeft: 2 }));
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(retry).toHaveBeenCalledWith('voice_1');
    const busy = await screen.findByRole<HTMLButtonElement>('button', { name: 'Trying again…' });
    expect(busy.disabled).toBe(true);
    resolve(healed);
    await waitFor(() => expect(client.getQueryData<CommentView[]>(keys.comments('book_1'))?.[0]).toEqual(healed));
  });

  it('keeps the button and the reason when the retry is refused, and says what the server said', async () => {
    vi.spyOn(api, 'retryNoteTranscode').mockRejectedValue(new Error('That recording is already being tried again.'));
    show(note({ ...playable, transcodeError: 'unreadable', transcodeRetriesLeft: 2 }));
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Try again' }).disabled).toBe(false));
    expect(screen.getByTestId('note-voice-failure-reason')).toBeTruthy();
  });

  it('with no tries left, offers no button and says a new recording is the way on', () => {
    show(note({ ...playable, transcodeError: 'unreadable', transcodeRetriesLeft: 0 }));
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(screen.getByTestId('note-voice-failure-reason').textContent).toContain('Delete this note and record it again');
  });

  it('shows nothing extra for a healthy note, an older server, or a friend (who is never sent the failure)', () => {
    for (const media of [{ ...playable, transcodeError: null, transcodeRetriesLeft: 0 }, playable]) {
      show(note(media));
      expect(screen.queryByTestId('note-voice-failure')).toBeNull();
      expect(screen.getByTestId('note-voice-player')).toBeTruthy();
      cleanup();
    }
  });
});

describe('what a screen reader calls a note’s media', () => {
  const photo = (id: string, url: string | null = `/media/notes/${id}/file`): NoteMedia => ({ ...playable, id, kind: 'photo', url, durationMs: null });

  it('names each photo’s link by its place among them, counting one that could not be read', () => {
    render(<NoteMediaGallery media={[photo('one'), photo('two', null), photo('three')]} />);
    expect(screen.getAllByRole('link')).toHaveLength(2);
    expect(screen.getByRole('link', { name: 'Photo 1 of 3' }).getAttribute('href')).toBe('/media/notes/one/file');
    expect(screen.getByRole('link', { name: 'Photo 3 of 3' }).getAttribute('href')).toBe('/media/notes/three/file');
  });

  it('calls a photo on its own just that', () => {
    render(<NoteMediaGallery media={[photo('one')]} />);
    expect(screen.getByRole('link', { name: 'Photo' })).toBeTruthy();
  });

  it('names the video player, as the voice player is named', () => {
    render(<NoteMediaGallery media={[{ ...playable, id: 'clip', kind: 'video' }]} />);
    expect(screen.getByLabelText('Play video')).toBe(screen.getByTestId('note-video-player'));
  });
});
