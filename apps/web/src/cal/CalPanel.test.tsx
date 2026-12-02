import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invalidatePageUserGeneration } from '../lib/api';
import type { CalConversationDetail, CalConversationSummary, CalMessage } from '../lib/cal-api';
import type { StreamHandlers } from './text-reply';

/**
 * Cal's panel with threads (D183): it opens on the latest thread (about the book it was opened
 * from, if any), lists every earlier one to carry on in, starts a new one only at its first
 * question, and carries no spoiler control of its own — the scope lives in his settings.
 */

const api = vi.hoisted(() => ({
  status: vi.fn(),
  settings: vi.fn(),
  conversations: vi.fn(),
  conversation: vi.fn(),
  createConversation: vi.fn(),
  deleteConversation: vi.fn(),
  stream: vi.fn(),
}));

vi.mock('../lib/cal-api', () => ({
  calApi: {
    status: api.status,
    settings: api.settings,
    conversations: api.conversations,
    conversation: api.conversation,
    createConversation: api.createConversation,
    deleteConversation: api.deleteConversation,
    shelf: vi.fn(() => Promise.resolve([])),
  },
}));
vi.mock('./text-reply', () => ({ streamCalMessage: api.stream }));
vi.mock('../player/pauseWhile', () => ({ usePauseAudiobookWhile: () => undefined }));
/** The audiobook player, as the panel sees it: what is loaded and whether it plays, and the one control it uses (Play). */
const player = vi.hoisted(() => ({ state: { book: null as { id: string } | null, playing: false, speed: 1 }, play: vi.fn(() => Promise.resolve()) }));
vi.mock('../player/AudioProvider', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAudioState: () => player.state,
  useAudioMaybe: () => ({ play: player.play }),
}));

/** A stand-in for push-to-talk (jsdom has no microphone): a turn's state is set by each test. */
const voice = vi.hoisted(() => ({
  state: { supported: true, handsFree: false, handsFreeSupported: false, recording: false, speaking: false, replying: false, connecting: false, waiting: false, stillThinking: false, listenLevel: null as unknown as ListenLevel, transcript: null as string | null, words: null as { sentences: string[]; replyId: string | null } | null, error: null as string | null, busy: false },
  start: vi.fn((_inConversation?: string) => Promise.resolve()),
  stop: vi.fn(),
  cancel: vi.fn(),
  bargeIn: vi.fn(),
  onTurnDone: undefined as ((id: string, replyId?: string, info?: { spokenEnd?: number }) => void) | undefined,
  beforeTurn: undefined as (() => Promise<void>) | undefined,
}));
vi.mock('./useCalVoice', () => ({
  useCalVoice: (_club: string, _thread: string, _speaking: unknown, options?: { onTurnDone: (id: string, replyId?: string, info?: { spokenEnd?: number }) => void; beforeTurn?: () => Promise<void> }) => {
    voice.onTurnDone = options?.onTurnDone;
    voice.beforeTurn = options?.beforeTurn;
    return { ...voice.state, start: voice.start, stop: voice.stop, cancel: voice.cancel, bargeIn: voice.bargeIn };
  },
}));

import { Icon } from '../components/Icon';
import { createListenLevel, type ListenLevel } from './listen-level';
import { CalPanel, replyVoiceLine } from './CalPanel';

const now = Date.now();
const iso = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();

function message(id: string, role: 'user' | 'assistant', text: string): CalMessage {
  return { id, role, content: [{ type: 'text', text }], wholeSeries: false, createdAt: iso(1) };
}

const rabbit: CalConversationSummary = { id: 'c_rabbit', title: 'What does the White Rabbit say?', bookId: 'b_alice', bookTitle: 'Alice', shared: false, createdAt: iso(90), updatedAt: iso(5) };
const cat: CalConversationSummary = { id: 'c_cat', title: 'Who is the Cheshire Cat?', bookId: null, bookTitle: null, shared: false, createdAt: iso(3000), updatedAt: iso(2000) };

const details: Record<string, CalConversationDetail> = {
  c_rabbit: { ...rabbit, messages: [message('m1', 'user', 'What does the White Rabbit say?'), message('m2', 'assistant', 'He is late.')] },
  c_cat: { ...cat, messages: [message('m3', 'user', 'Who is the Cheshire Cat?'), message('m4', 'assistant', 'A grinning cat.')] },
};

function renderPanel(bookId: string | null = null, beforeVoiceTurn?: (bookId: string | null) => Promise<void>) {
  return render(
    <MemoryRouter>
      <CalPanel clubId="club_1" bookId={bookId} {...(beforeVoiceTurn ? { beforeVoiceTurn } : {})} onClose={() => undefined} />
    </MemoryRouter>,
  );
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
}

async function sendQuestion(text: string) {
  fireEvent.change(screen.getByTestId('cal-input'), { target: { value: text } });
  fireEvent.click(screen.getByTestId('cal-send'));
  await settle();
}

beforeEach(() => {
  api.status.mockResolvedValue({ enabled: true, webSearch: false });
  api.settings.mockResolvedValue({ wholeSeries: false });
  api.conversations.mockResolvedValue([rabbit, cat]);
  api.conversation.mockImplementation((id: string) => Promise.resolve(details[id]));
  api.createConversation.mockResolvedValue({ id: 'c_new', title: '', bookId: null, bookTitle: null, shared: false, updatedAt: iso(0) });
  api.deleteConversation.mockResolvedValue(undefined);
  api.stream.mockImplementation(async (_id: string, text: string, handlers: { onDone?: (m: CalMessage) => void }) => {
    handlers.onDone?.(message(`reply-${text}`, 'assistant', `Answer to ${text}`));
  });
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0));
  voice.state = { supported: true, handsFree: false, handsFreeSupported: false, recording: false, speaking: false, replying: false, connecting: false, waiting: false, stillThinking: false, listenLevel: createListenLevel(), transcript: null, words: null, error: null, busy: false };
  player.state = { book: null, playing: false, speed: 1 };
  // jsdom lays nothing out, so it has no scrollTo for the panel's keep-the-latest-in-view effect.
  Element.prototype.scrollTo = vi.fn();
});

afterEach(() => {
  cleanup();
  delete window.BookClubNative;
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function reportCarPlay(connected: boolean) {
  act(() => {
    window.BookClubNative = { postMessage() {}, carPlayConnected: connected };
    window.dispatchEvent(new Event('bookclub:carplay-connection'));
  });
}

describe('Cal panel threads (D183)', () => {
  it('recovers confirmed answers across threads and keeps the latest reply through a stale history read', async () => {
    const interrupt = () => api.stream.mockImplementationOnce(async (_id: string, _text: string, handlers: StreamHandlers) => {
      handlers.onError?.('The connection to Cal was interrupted.');
    });
    const open = async (title: string) => {
      fireEvent.click(screen.getByTestId('cal-threads-open'));
      fireEvent.click(within(screen.getByTestId('cal-threads')).getByText(title));
      await settle();
    };

    renderPanel();
    await settle();
    interrupt();
    await sendQuestion('A question about the rabbit');
    await open(cat.title);
    interrupt();
    await sendQuestion('A question about the cat');
    await open(rabbit.title);

    const earlier = details.c_rabbit!;
    api.conversation.mockResolvedValueOnce(earlier);
    await sendQuestion('Does he have a watch?');
    expect(screen.getByText('Answer to Does he have a watch?')).toBeTruthy();

    api.conversation.mockResolvedValueOnce({ ...earlier, messages: [
      ...earlier.messages,
      message('rabbit-recovered', 'assistant', 'Recovered earlier answer'),
      message('reply-Does he have a watch?', 'assistant', 'Answer to Does he have a watch?'),
      message('reply-What time is it?', 'assistant', 'Answer to What time is it?'),
    ] });
    await sendQuestion('What time is it?');
    expect(screen.getByText('Recovered earlier answer')).toBeTruthy();
    expect(screen.getByText('Answer to Does he have a watch?')).toBeTruthy();
    expect(screen.getByText('Answer to What time is it?')).toBeTruthy();
  });

  it.each([false, true])('restores a confirmed history prefix while keeping the later turn (answered: %s)', async (answered) => {
    renderPanel();
    await settle();
    const earlier = details.c_rabbit!;
    let resolveHistory!: (detail: CalConversationDetail) => void;
    api.conversation.mockReturnValueOnce(new Promise<CalConversationDetail>((resolve) => { resolveHistory = resolve; }));
    await sendQuestion('Confirmed question');
    if (answered) api.conversation.mockResolvedValueOnce(earlier);
    else api.stream.mockImplementationOnce(async (_id: string, _text: string, handlers: StreamHandlers) => {
      handlers.onError?.('The later reply stopped.');
    });
    await sendQuestion('Another question');
    await act(async () => {
      resolveHistory({ ...earlier, messages: [
        ...earlier.messages,
        message('previous-answer', 'assistant', 'Recovered answer'),
        message('saved-question', 'user', 'Confirmed question'),
        message('reply-Confirmed question', 'assistant', 'Answer to Confirmed question'),
      ] });
    });
    expect(screen.getByText('Recovered answer')).toBeTruthy();
    expect(screen.getByText('Another question')).toBeTruthy();
    expect(screen.getByText(answered ? 'Answer to Another question' : 'The later reply stopped.')).toBeTruthy();
    expect(screen.getAllByText('Confirmed question')).toHaveLength(1);
  });

  it('keeps the spoken reply and the typed follow-up when spoken history arrives slowly', async () => {
    renderPanel();
    await settle();
    let loadSpokenTurn!: (detail: CalConversationDetail) => void;
    api.conversation.mockReturnValueOnce(new Promise<CalConversationDetail>((resolve) => { loadSpokenTurn = resolve; }));
    await act(async () => { voice.onTurnDone?.('c_rabbit', 'spoken-reply'); });
    expect(api.conversation).toHaveBeenCalledTimes(2);
    fireEvent.change(screen.getByTestId('cal-input'), { target: { value: 'Typed follow-up' } });
    fireEvent.click(screen.getByTestId('cal-send'));
    await settle();
    expect(api.stream).not.toHaveBeenCalled();
    const earlier = details.c_rabbit!;
    await act(async () => {
      loadSpokenTurn({ ...earlier, messages: [...earlier.messages, message('spoken-reply', 'assistant', 'Spoken reply')] });
    });
    expect(screen.getByText('Spoken reply')).toBeTruthy();
    expect(screen.getByText('Typed follow-up')).toBeTruthy();
    expect(screen.getByText('Answer to Typed follow-up')).toBeTruthy();
  });

  it('keeps displayed history until it can see the saved spoken reply', async () => {
    renderPanel();
    await settle();
    const earlier = details.c_rabbit!;
    const stale = message('stale-reply', 'assistant', 'Earlier cached answer');
    api.conversation.mockResolvedValueOnce({ ...earlier, messages: [stale] });
    await act(async () => { voice.onTurnDone?.('c_rabbit', 'spoken-reply'); });
    expect(screen.queryByText('Earlier cached answer')).toBeNull();

    const saved = message('spoken-reply', 'assistant', 'Fresh spoken answer');
    api.conversation.mockResolvedValueOnce({ ...earlier, messages: [...earlier.messages, saved] });
    await act(async () => { voice.onTurnDone?.('c_rabbit', saved.id); });
    expect(screen.getByText('Fresh spoken answer')).toBeTruthy();
  });

  it('marks in the reply where the voice stopped, and keeps the whole text (F11)', async () => {
    renderPanel();
    await settle();
    const earlier = details.c_rabbit!;
    const text = 'He is late. He is very late. Nobody knows why he hurries.';
    const spokenEnd = 'He is late. He is very late.'.length;
    const saved = message('marked-reply', 'assistant', text);
    api.conversation.mockResolvedValueOnce({ ...earlier, messages: [...earlier.messages, saved] });
    await act(async () => { voice.onTurnDone?.('c_rabbit', saved.id, { spokenEnd }); });
    const bubble = screen.getAllByTestId('cal-message-assistant').at(-1)!;
    const cut = within(bubble).getByTestId('cal-voice-cut');
    expect(cut.textContent).toBe('The voice stopped here. The rest is in the text below.');
    // Before it what was read, after it the rest: nothing is lost, and the mark sits between the two.
    expect(bubble.textContent).toBe(`He is late. He is very late.${cut.textContent}Nobody knows why he hurries.`);
    // A reply that was read whole, or one with no mark, shows none.
    expect(within(screen.getAllByTestId('cal-message-assistant')[0]!).queryByTestId('cal-voice-cut')).toBeNull();
  });

  it('keeps the mark when the panel is closed and opened again, and shows none for a mark that falls outside the text', async () => {
    const first = renderPanel();
    await settle();
    const earlier = details.c_rabbit!;
    const saved = message('kept-reply', 'assistant', 'One sentence. Another sentence.');
    api.conversation.mockResolvedValueOnce({ ...earlier, messages: [...earlier.messages, saved] });
    await act(async () => { voice.onTurnDone?.('c_rabbit', saved.id, { spokenEnd: 'One sentence.'.length }); });
    first.unmount();
    api.conversation.mockResolvedValue({ ...earlier, messages: [...earlier.messages, saved] });
    renderPanel();
    await settle();
    expect(screen.getAllByTestId('cal-voice-cut')).toHaveLength(1);
    cleanup();
    const odd = message('odd-reply', 'assistant', 'Short.');
    api.conversation.mockResolvedValue({ ...earlier, messages: [...earlier.messages, odd] });
    renderPanel();
    await settle();
    await act(async () => { voice.onTurnDone?.('c_rabbit', odd.id, { spokenEnd: 500 }); });
    expect(screen.queryByTestId('cal-voice-cut')).toBeNull();
  });

  it('opens on the latest thread, with its full history, and has no spoiler checkbox in the chat', async () => {
    renderPanel();
    await settle();
    expect(api.conversation).toHaveBeenCalledWith('c_rabbit');
    expect(screen.getByTestId('cal-thread-current').textContent).toBe('What does the White Rabbit say?');
    expect(screen.getByText('He is late.')).toBeTruthy();
    expect(screen.queryByTestId('cal-whole-series')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    // The hint says where the scope is chosen instead.
    await act(async () => {
      fireEvent.click(screen.getByTestId('cal-new-chat'));
    });
    expect(screen.getByTestId('cal-hint').textContent).toMatch(/open his settings/);
  });

  it('opened from a book, carries on in that book’s latest thread', async () => {
    renderPanel('b_alice');
    await settle();
    expect(api.conversation).toHaveBeenCalledWith('c_rabbit');
    expect(api.conversation).not.toHaveBeenCalledWith('c_cat');
  });

  it('confirms the book from the selected voice thread, including a general conversation', async () => {
    const confirm = vi.fn(async (_bookId: string | null) => {});
    renderPanel('b_alice', confirm);
    await settle();
    await voice.beforeTurn?.();
    expect(confirm).toHaveBeenLastCalledWith('b_alice');

    fireEvent.click(screen.getByTestId('cal-threads-open'));
    await settle();
    fireEvent.click(screen.getByRole('button', { name: /^Who is the Cheshire Cat/ }));
    await settle();
    await voice.beforeTurn?.();
    expect(confirm).toHaveBeenLastCalledWith(null);
  });

  it('opened from a book with no thread yet, waits on a new chat and creates nothing until the first question', async () => {
    renderPanel('b_other');
    await settle();
    expect(api.conversation).not.toHaveBeenCalled();
    expect(api.createConversation).not.toHaveBeenCalled();
    expect(screen.getByTestId('cal-thread-current').textContent).toBe('New chat');
  });

  it('lists every thread, most recent first, with when; switching shows that thread’s own history', async () => {
    renderPanel();
    await settle();
    await act(async () => {
      fireEvent.click(screen.getByTestId('cal-threads-open'));
    });
    await settle();
    const rows = screen.getAllByTestId('cal-thread');
    expect(rows.map((r) => within(r).getByText(/\?$/).textContent)).toEqual(['What does the White Rabbit say?', 'Who is the Cheshire Cat?']);
    expect(rows[0]!.getAttribute('aria-current')).toBe('true');
    expect(rows[0]!.textContent).toContain('5 min ago');
    expect(rows[0]!.textContent).toContain('Alice');

    await act(async () => {
      fireEvent.click(rows[1]!);
    });
    await settle();
    expect(screen.getByTestId('cal-thread-current').textContent).toBe('Who is the Cheshire Cat?');
    expect(screen.getByText('A grinning cat.')).toBeTruthy();
    expect(screen.queryByText('He is late.')).toBeNull();
  });

  it('a new chat is created at its first question, and later questions go to the same thread', async () => {
    renderPanel();
    await settle();
    await act(async () => {
      fireEvent.click(screen.getByTestId('cal-new-chat'));
    });
    expect(screen.queryByText('He is late.')).toBeNull();
    expect(api.createConversation).not.toHaveBeenCalled();

    const input = screen.getByTestId('cal-input');
    fireEvent.change(input, { target: { value: 'Is the Hatter mad?' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('cal-send'));
    });
    await settle();
    expect(api.createConversation).toHaveBeenCalledTimes(1);
    expect(api.createConversation).toHaveBeenCalledWith('club_1', { bookId: null });
    expect(api.stream).toHaveBeenLastCalledWith('c_new', 'Is the Hatter mad?', expect.anything());
    expect(screen.getByText('Answer to Is the Hatter mad?')).toBeTruthy();

    fireEvent.change(input, { target: { value: 'And the March Hare?' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('cal-send'));
    });
    await settle();
    expect(api.createConversation).toHaveBeenCalledTimes(1);
    expect(api.stream).toHaveBeenLastCalledWith('c_new', 'And the March Hare?', expect.anything());
  });

  it('keeps edits made while Cal is creating a conversation for the submitted question', async () => {
    api.conversations.mockResolvedValue([]);
    let finishCreate!: (value: CalConversationSummary) => void;
    api.createConversation.mockReturnValueOnce(new Promise((resolve) => { finishCreate = resolve; }));
    renderPanel();
    await settle();
    const input = screen.getByTestId<HTMLTextAreaElement>('cal-input');
    await sendQuestion('When should we meet?');
    expect(input.value).toBe('When should we meet?');
    expect(api.stream).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: 'Where should we meet?' } });
    await act(async () => finishCreate({ id: 'c_new', title: '', bookId: null, shared: false, updatedAt: iso(0) }));
    expect(api.stream).toHaveBeenCalledExactlyOnceWith('c_new', 'When should we meet?', expect.anything());
    expect(input.value).toBe('Where should we meet?');
  });

  it('leaves a draft from another tab in the original new-chat slot', async () => {
    const key = 'bookclub:draft:["cal-new","draft-owner","club_1",null]';
    const threadKey = 'bookclub:draft:["cal-thread","draft-owner","club_1","c_new"]';
    const created = { id: 'c_new', title: 'When should we meet?', bookId: null, shared: false, updatedAt: iso(0) };
    api.conversations.mockResolvedValue([]);
    let finishCreate!: (value: CalConversationSummary) => void;
    api.createConversation.mockReturnValueOnce(new Promise((resolve) => { finishCreate = resolve; }));
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <CalPanel clubId="club_1" userId="draft-owner" onClose={() => undefined} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await settle();
    try {
      await sendQuestion('When should we meet?');
      expect(localStorage.getItem(key)).toBe('When should we meet?');
      localStorage.setItem(key, 'A question in the other tab');
      api.conversations.mockResolvedValue([created]);
      await act(async () => finishCreate(created));
      expect(localStorage.getItem(key)).toBe('A question in the other tab');
      expect(localStorage.getItem(threadKey)).toBeNull();
      expect(screen.getByTestId<HTMLTextAreaElement>('cal-input').value).toBe('');
    } finally {
      localStorage.removeItem(key);
      localStorage.removeItem(threadKey);
    }
  });

  it.each(['closed', 'signed out'])('stops before sending if the panel was %s while creating a conversation', async (ending) => {
    api.conversations.mockResolvedValue([]);
    let finishCreate!: (value: CalConversationSummary) => void;
    api.createConversation.mockReturnValueOnce(new Promise((resolve) => { finishCreate = resolve; }));
    const { unmount } = renderPanel();
    await settle();
    await sendQuestion('When should we meet?');
    expect(api.createConversation).toHaveBeenCalledOnce();
    if (ending === 'closed') unmount();
    else invalidatePageUserGeneration();
    await act(async () => finishCreate({ id: 'c_new', title: '', bookId: null, shared: false, updatedAt: iso(0) }));
    expect(api.stream).not.toHaveBeenCalled();
  });

  it('leaves a conversation creation error in the original draft scope', async () => {
    api.conversations.mockResolvedValue([]);
    let failCreate!: (reason: Error) => void;
    api.createConversation.mockReturnValueOnce(new Promise((_resolve, reject) => { failCreate = reject; }));
    const panel = (bookId: string) => (
      <MemoryRouter>
        <CalPanel clubId="club_1" bookId={bookId} onClose={() => undefined} />
      </MemoryRouter>
    );
    const { rerender } = render(panel('b_alice'));
    await settle();
    await sendQuestion('When should we meet?');
    expect(api.createConversation).toHaveBeenCalledOnce();
    rerender(panel('b_other'));
    await act(async () => failCreate(new Error('Alice conversation could not be created.')));
    expect(screen.queryByText('Alice conversation could not be created.')).toBeNull();
    expect(api.stream).not.toHaveBeenCalled();
  });

  it('a question in an existing thread goes to that thread, with no spoiler scope sent', async () => {
    renderPanel();
    await settle();
    fireEvent.change(screen.getByTestId('cal-input'), { target: { value: 'Why is he late?' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('cal-send'));
    });
    await settle();
    expect(api.createConversation).not.toHaveBeenCalled();
    expect(api.stream).toHaveBeenCalledWith('c_rabbit', 'Why is he late?', expect.anything());
    // Exactly three arguments: the thread, the text, the handlers — no per-question scope.
    expect(api.stream.mock.calls[0]).toHaveLength(3);
  });

  it('deleting the open thread, after confirming, leaves a new chat and the others listed', async () => {
    renderPanel();
    await settle();
    await act(async () => {
      fireEvent.click(screen.getByTestId('cal-threads-open'));
    });
    await settle();
    api.conversations.mockResolvedValue([cat]);
    await act(async () => {
      fireEvent.click(screen.getAllByTestId('cal-thread-delete')[0]!);
    });
    const confirm = screen.getByRole('alertdialog', { name: 'Delete this chat?' });
    await act(async () => {
      fireEvent.click(within(confirm).getByRole('button', { name: 'Delete' }));
    });
    await settle();
    expect(api.deleteConversation).toHaveBeenCalledWith('c_rabbit');
    expect(screen.getAllByTestId('cal-thread').map((r) => r.textContent)).toEqual([expect.stringContaining('Who is the Cheshire Cat?')]);
    expect(screen.getByTestId('cal-thread-new')).toBeTruthy();
  });

  it('a send and a mic tap at once in a new chat make one thread, not two', async () => {
    let finishCreate: (v: CalConversationSummary) => void = () => undefined;
    api.createConversation.mockImplementation(() => new Promise((resolve) => (finishCreate = resolve)));
    api.conversations.mockResolvedValue([]);
    renderPanel();
    await settle();

    fireEvent.change(screen.getByTestId('cal-input'), { target: { value: 'Is the Hatter mad?' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('cal-send'));
      fireEvent.click(screen.getByRole('button', { name: 'Talk to Cal' }));
      fireEvent.click(screen.getByRole('button', { name: 'Talk to Cal' }));
    });
    await act(async () => {
      finishCreate({ id: 'c_once', title: '', bookId: null, shared: false, updatedAt: iso(0) });
    });
    await settle();
    expect(api.createConversation).toHaveBeenCalledTimes(1);
    expect(api.stream).toHaveBeenCalledWith('c_once', 'Is the Hatter mad?', expect.anything());
    expect(voice.start).toHaveBeenCalledWith('c_once');
    expect(voice.start.mock.calls.every(([id]) => id === 'c_once')).toBe(true);
  });

  it('unblocks typed Send when CarPlay interrupts permission before the microphone promise settles', async () => {
    let allowPermission!: () => void;
    voice.start.mockReturnValueOnce(new Promise<void>((resolve) => { allowPermission = resolve; }));
    renderPanel();
    await settle();
    fireEvent.change(screen.getByTestId('cal-input'), { target: { value: 'Is the rabbit late?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Talk to Cal' }));
    await settle();
    expect(voice.start).toHaveBeenCalledOnce();
    expect(screen.getByTestId('cal-send').hasAttribute('disabled')).toBe(true);

    reportCarPlay(true);
    expect(screen.getByTestId('cal-send').hasAttribute('disabled')).toBe(false);
    fireEvent.click(screen.getByTestId('cal-send'));
    await settle();
    expect(api.stream).toHaveBeenCalledWith('c_rabbit', 'Is the rabbit late?', expect.anything());
    await act(async () => { allowPermission(); });
  });

  it('requires a fresh tap after a CarPlay connection interrupts opening a new voice thread', async () => {
    let finishCreate!: (thread: CalConversationSummary) => void;
    api.createConversation.mockReturnValueOnce(new Promise<CalConversationSummary>((resolve) => { finishCreate = resolve; }));
    renderPanel('b_other');
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Talk to Cal' }));
    expect(api.createConversation).toHaveBeenCalledOnce();
    reportCarPlay(true);
    reportCarPlay(false);
    await act(async () => { finishCreate({ ...rabbit, id: 'c_interrupted', bookId: 'b_other' }); });
    expect(voice.start).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Talk to Cal' }));
    await settle();
    expect(voice.start).toHaveBeenCalledWith('c_interrupted');
  });

  it('while a voice turn is under way, the thread stays fixed: no new chat, switching or deleting', async () => {
    renderPanel();
    await settle();
    await act(async () => {
      fireEvent.click(screen.getByTestId('cal-threads-open'));
    });
    await settle();
    voice.state = { ...voice.state, busy: true, recording: true };
    // Re-render with the turn under way (the real hook re-renders its panel the same way).
    await act(async () => {
      fireEvent.click(screen.getByTestId('cal-threads-open'));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('cal-threads-open'));
    });
    expect(screen.getByTestId<HTMLButtonElement>('cal-new-chat').disabled).toBe(true);
    expect(screen.getByTestId<HTMLButtonElement>('cal-thread-new').disabled).toBe(true);
    for (const row of screen.getAllByTestId<HTMLButtonElement>('cal-thread')) expect(row.disabled).toBe(true);
    for (const bin of screen.getAllByTestId<HTMLButtonElement>('cal-thread-delete')) expect(bin.disabled).toBe(true);
  });

  it('says Cal is waiting, not speaking, in a hands-free turn until his reply is playing (the wait cue is not his reply)', async () => {
    voice.state = { ...voice.state, handsFree: true, handsFreeSupported: true, busy: true };
    const view = renderPanel();
    await settle();
    const status = () => screen.getByTestId('cal-voice-status').textContent;
    expect(status()).toBe('Waiting for Cal…');
    expect(screen.queryByRole('button', { name: 'Interrupt reply' })).toBeNull();
    voice.state = { ...voice.state, replying: true };
    view.rerender(<MemoryRouter><CalPanel clubId="club_1" bookId={null} onClose={() => undefined} /></MemoryRouter>);
    expect(status()).toBe('Cal is speaking…');
    expect(screen.getByRole('button', { name: 'Interrupt reply' })).toBeTruthy();
  });

  it('says in words what push-to-talk is doing in every phase (F6), and that it is connecting (F1, F16)', async () => {
    const view = renderPanel();
    await settle();
    const status = () => screen.getByTestId('cal-voice-status').textContent;
    const show = (state: Partial<typeof voice.state>) => {
      voice.state = { ...voice.state, ...state };
      view.rerender(<MemoryRouter><CalPanel clubId="club_1" bookId={null} onClose={() => undefined} /></MemoryRouter>);
    };
    expect(status()).toBe('');
    show({ busy: true, connecting: true });
    expect(status()).toBe('Connecting…');
    show({ connecting: false, recording: true });
    expect(status()).toBe('Recording…');
    show({ recording: false, waiting: true });
    expect(status()).toBe('Waiting for Cal…');
    show({ waiting: false, speaking: true });
    expect(status()).toBe('Waiting for Cal…');
    show({ replying: true });
    expect(status()).toBe('Cal is speaking…');
    show({ busy: false, speaking: false, replying: false });
    expect(status()).toBe('');
  });

  it('shows the listening level beside "Listening…" while a hands-free question is being heard, hidden from screen readers (U2 F20, D374)', async () => {
    voice.state = { ...voice.state, handsFree: true, handsFreeSupported: true, busy: true, recording: true };
    const view = renderPanel();
    await settle();
    const status = screen.getByTestId('cal-voice-status');
    expect(status.textContent).toBe('Listening…');
    const meter = within(status).getByTestId('cal-level');
    expect(meter.getAttribute('aria-hidden')).toBe('true');
    act(() => voice.state.listenLevel.push(0.15));
    expect(meter.getAttribute('data-lit')).toBe('5');
    // The same element goes on being the status line's content: the line says what it said and its own box did not change.
    expect(screen.getByTestId('cal-voice-status')).toBe(status);
    // Waiting for Cal: no meter, only the words.
    voice.state = { ...voice.state, recording: false, waiting: true };
    view.rerender(<MemoryRouter><CalPanel clubId="club_1" bookId={null} onClose={() => undefined} /></MemoryRouter>);
    expect(screen.getByTestId('cal-voice-status').textContent).toBe('Waiting for Cal…');
    expect(screen.queryByTestId('cal-level')).toBeNull();
  });

  it('has no listening level in a push-to-talk recording: there is no analyser on it, and the bars would sit still', async () => {
    voice.state = { ...voice.state, busy: true, recording: true };
    renderPanel();
    await settle();
    expect(screen.getByTestId('cal-voice-status').textContent).toBe('Recording…');
    expect(screen.queryByTestId('cal-level')).toBeNull();
  });

  it('says Still thinking in the status line for as long as the reply has not begun, in both modes (F10)', async () => {
    voice.state = { ...voice.state, busy: true, waiting: true, stillThinking: true };
    const view = renderPanel();
    await settle();
    const status = () => screen.getByTestId('cal-voice-status').textContent;
    expect(status()).toBe('Still thinking…');
    voice.state = { ...voice.state, handsFree: true, handsFreeSupported: true };
    view.rerender(<MemoryRouter><CalPanel clubId="club_1" bookId={null} onClose={() => undefined} /></MemoryRouter>);
    expect(status()).toBe('Still thinking…');
    voice.state = { ...voice.state, waiting: false, stillThinking: false, replying: true };
    view.rerender(<MemoryRouter><CalPanel clubId="club_1" bookId={null} onClose={() => undefined} /></MemoryRouter>);
    expect(status()).toBe('Cal is speaking…');
  });

  it('marks the talk button busy while connecting, and lets it cancel', async () => {
    voice.state = { ...voice.state, busy: true, connecting: true };
    renderPanel();
    await settle();
    const button = screen.getByRole('button', { name: 'Cancel' });
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.hasAttribute('disabled')).toBe(false);
    fireEvent.click(button);
    expect(voice.cancel).toHaveBeenCalledOnce();
  });

  it.each([{ speaking: true, replying: false }, { speaking: false, replying: true }, { speaking: true, replying: true }])('has one meaning for the talk button while Cal is speaking or replying: Stop Cal, and no new recording (%o)', async (state) => {
    voice.state = { ...voice.state, busy: true, ...state };
    renderPanel();
    await settle();
    const button = screen.getByRole('button', { name: 'Stop Cal' });
    expect(button.hasAttribute('disabled')).toBe(false);
    fireEvent.click(button);
    await settle();
    expect(voice.bargeIn).toHaveBeenCalledOnce();
    expect(voice.start).not.toHaveBeenCalled();
  });

  it('offers to resume the audiobook once a spoken turn is over and the book it was about is still paused (F14)', async () => {
    player.state = { book: { id: 'b_alice' }, playing: false, speed: 1 };
    const view = renderPanel('b_alice');
    await settle();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Talk to Cal' })); });
    await settle();
    const rerender = (state: Partial<typeof voice.state>) => {
      voice.state = { ...voice.state, ...state };
      view.rerender(<MemoryRouter><CalPanel clubId="club_1" bookId="b_alice" onClose={() => undefined} /></MemoryRouter>);
    };
    // Not while the turn is under way, and not before anything was asked.
    expect(screen.queryByRole('button', { name: 'Resume audiobook' })).toBeNull();
    rerender({ busy: true, transcript: 'Why is he late?' });
    expect(screen.queryByRole('button', { name: 'Resume audiobook' })).toBeNull();
    rerender({ busy: false });
    fireEvent.click(screen.getByRole('button', { name: 'Resume audiobook' }));
    expect(player.play).toHaveBeenCalledOnce();
    // A book that plays again, or another book, needs no button.
    player.state = { book: { id: 'b_alice' }, playing: true, speed: 1 };
    rerender({});
    expect(screen.queryByRole('button', { name: 'Resume audiobook' })).toBeNull();
    player.state = { book: { id: 'b_other' }, playing: false, speed: 1 };
    rerender({});
    expect(screen.queryByRole('button', { name: 'Resume audiobook' })).toBeNull();
  });

  it('takes the first-time hint away once a voice turn has started (F17)', async () => {
    api.conversations.mockResolvedValue([]);
    const view = renderPanel();
    await settle();
    expect(screen.getByTestId('cal-hint')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Talk to Cal' })); });
    await settle();
    voice.state = { ...voice.state, busy: true, recording: true };
    view.rerender(<MemoryRouter><CalPanel clubId="club_1" bookId={null} onClose={() => undefined} /></MemoryRouter>);
    expect(screen.queryByTestId('cal-hint')).toBeNull();
  });

  describe('Cal’s words while his voice reads them (F9)', () => {
    const rerender = (view: ReturnType<typeof renderPanel>, state: Partial<typeof voice.state>) => {
      voice.state = { ...voice.state, ...state };
      view.rerender(<MemoryRouter><CalPanel clubId="club_1" bookId={null} onClose={() => undefined} /></MemoryRouter>);
    };
    /** A spoken turn in the open thread: the panel is told which thread the voice turn is in by the talk button. */
    async function spokenTurn() {
      const view = renderPanel();
      await settle();
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Talk to Cal' })); });
      await settle();
      return view;
    }
    const reading = () => screen.queryByTestId('cal-message-reading');
    /** How many saved-answer bubbles hold exactly this text (the words being read have a bubble of their own). */
    const copiesOf = (text: string) => screen.queryAllByTestId('cal-message-assistant').filter((bubble) => bubble.textContent === text).length;

    it('shows the sentences read so far, one by one, in a polite live region that is already in the page', async () => {
      const view = await spokenTurn();
      const live = screen.getByTestId('cal-words');
      expect(live.getAttribute('aria-live')).toBe('polite');
      expect(reading()).toBeNull();
      rerender(view, { busy: true, replying: true, words: { sentences: ['He is late.'], replyId: null } });
      // The same region that was there before the first words: a region added together with its text is not read out.
      expect(screen.getByTestId('cal-words')).toBe(live);
      expect(live.contains(reading())).toBe(true);
      expect(reading()!.textContent).toBe('He is late.');
      const first = within(reading()!).getAllByText('He is late.')[0];
      rerender(view, { words: { sentences: ['He is late.', 'He is very late.'], replyId: null } });
      expect(reading()!.textContent).toBe('He is late. He is very late.');
      // The sentence read already is the very same element, so a screen reader is not given it again: only the new sentence is added.
      expect(within(reading()!).getAllByText('He is late.')[0]).toBe(first);
    });

    it('holds the saved answer back while its words are being read, then swaps the two in one step: one copy, never two, never none', async () => {
      const view = await spokenTurn();
      const whole = 'He is late. He is very late. Nobody knows why.';
      const saved = message('m9', 'assistant', whole);
      api.conversation.mockResolvedValue({ ...details.c_rabbit!, messages: [...details.c_rabbit!.messages, saved] });
      await act(async () => { voice.onTurnDone?.('c_rabbit', 'm9'); });
      // The server is done and the chat has the answer, but Cal is only part way through it.
      rerender(view, { busy: false, replying: true, words: { sentences: ['He is late.', 'He is very late.'], replyId: 'm9' } });
      expect(reading()!.textContent).toBe('He is late. He is very late.');
      expect(copiesOf(whole)).toBe(0);
      // The last sentence begins: still the words.
      rerender(view, { words: { sentences: ['He is late.', 'He is very late.', 'Nobody knows why.'], replyId: 'm9' } });
      expect(reading()!.textContent).toBe(whole);
      expect(copiesOf(whole)).toBe(0);
      // The reading is over: the answer takes the words' place.
      rerender(view, { replying: false });
      expect(reading()).toBeNull();
      expect(copiesOf(whole)).toBe(1);
      // And the answer is not in a live region, so it is not read out a second time.
      const answer = screen.getAllByTestId('cal-message-assistant').at(-1)!;
      expect(answer.textContent).toBe(whole);
      expect(answer.closest('[aria-live]')).toBeNull();
    });

    it('keeps the words after the reading until the saved answer is in the chat, so there is never a gap', async () => {
      const view = await spokenTurn();
      rerender(view, { replying: true, words: { sentences: ['He is late.'], replyId: 'm_late' } });
      rerender(view, { replying: false });
      expect(reading()!.textContent).toBe('He is late.');
      // The answer is fetched: now it replaces them.
      const saved = message('m_late', 'assistant', 'He is late. Very.');
      api.conversation.mockResolvedValue({ ...details.c_rabbit!, messages: [...details.c_rabbit!.messages, saved] });
      await act(async () => { voice.onTurnDone?.('c_rabbit', 'm_late'); });
      expect(reading()).toBeNull();
      expect(copiesOf('He is late. Very.')).toBe(1);
    });

    it('shows no words for a turn spoken in a thread that is not the one open: they come back with that thread, not into this one', async () => {
      const view = await spokenTurn();
      rerender(view, { replying: false, busy: false, words: { sentences: ['Words of the rabbit thread.'], replyId: null } });
      expect(reading()!.textContent).toBe('Words of the rabbit thread.');
      await act(async () => { fireEvent.click(screen.getByTestId('cal-threads-open')); });
      await settle();
      await act(async () => { fireEvent.click(screen.getAllByTestId('cal-thread')[1]!); });
      await settle();
      expect(screen.getByTestId('cal-thread-current').textContent).toBe('Who is the Cheshire Cat?');
      expect(reading()).toBeNull();
      expect(screen.getByTestId('cal-words').childElementCount).toBe(0);
      expect(screen.getByText('A grinning cat.')).toBeTruthy();
    });

    it('lets the words go when the hook does, and the saved answer is in the list again', async () => {
      const view = await spokenTurn();
      const saved = message('m10', 'assistant', 'He is late. Very.');
      api.conversation.mockResolvedValue({ ...details.c_rabbit!, messages: [...details.c_rabbit!.messages, saved] });
      await act(async () => { voice.onTurnDone?.('c_rabbit', 'm10'); });
      rerender(view, { replying: true, busy: true, words: { sentences: ['He is late.'], replyId: 'm10' } });
      expect(reading()!.textContent).toBe('He is late.');
      expect(copiesOf('He is late. Very.')).toBe(0);
      // The listener presses Stop Cal: the hook lets the words go, and the answer that was held back is there at once.
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Stop Cal' })); });
      expect(voice.bargeIn).toHaveBeenCalledOnce();
      rerender(view, { replying: false, busy: false, words: null });
      expect(reading()).toBeNull();
      expect(copiesOf('He is late. Very.')).toBe(1);
    });

    it('scrolls to the bottom when the answer takes the words’ place, as it does for each new sentence', async () => {
      const view = await spokenTurn();
      const saved = message('m11', 'assistant', 'He is late. Very, very late.');
      api.conversation.mockResolvedValue({ ...details.c_rabbit!, messages: [...details.c_rabbit!.messages, saved] });
      await act(async () => { voice.onTurnDone?.('c_rabbit', 'm11'); });
      rerender(view, { replying: true, busy: true, words: { sentences: ['He is late.'], replyId: 'm11' } });
      const scrolled = vi.fn();
      Element.prototype.scrollTo = scrolled;
      rerender(view, { replying: false, busy: false });
      expect(copiesOf('He is late. Very, very late.')).toBe(1);
      expect(scrolled).toHaveBeenCalled();
    });
  });

  describe('one glyph for talking with Cal (F19)', () => {
    const glyph = (node: Element | null) => node?.querySelector('svg path')?.getAttribute('d');
    const drawn = (name: Parameters<typeof Icon>[0]['name']) => { const r = render(<Icon name={name} />); const d = glyph(r.container); r.unmount(); return d; };

    it('draws Talk to Cal as the talk glyph, not the headphones of listening to a book or the microphone of putting words in a box', async () => {
      renderPanel();
      await settle();
      const talk = glyph(screen.getByRole('button', { name: 'Talk to Cal' }));
      expect(talk).toBe(drawn('talk'));
      expect(talk).not.toBe(drawn('headphones'));
      expect(talk).not.toBe(drawn('mic'));
    });

    it('keeps the microphone for the dictation button next to it', async () => {
      // The dictation button shows only where the browser can record and the server offers it.
      api.status.mockResolvedValue({ enabled: true, webSearch: false, dictation: true, dictationAvailable: true });
      vi.stubGlobal('MediaRecorder', class {});
      Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: vi.fn() }, configurable: true });
      try {
        render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><CalPanel clubId="club_1" userId="u_1" bookId={null} onClose={() => undefined} /></MemoryRouter></QueryClientProvider>);
        await settle();
        const dictate = screen.getByTestId('dictation');
        expect(glyph(dictate)).toBe(drawn('mic'));
        expect(glyph(dictate)).not.toBe(glyph(screen.getByRole('button', { name: 'Talk to Cal' })));
      } finally {
        Reflect.deleteProperty(navigator, 'mediaDevices');
      }
    });
  });

  it('the voice transcript belongs to the thread it was spoken in', async () => {
    renderPanel();
    await settle();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Talk to Cal' }));
    });
    await settle();
    expect(voice.start).toHaveBeenCalledWith('c_rabbit');
    voice.state = { ...voice.state, transcript: 'Why is he late?' };
    await act(async () => {
      fireEvent.click(screen.getByTestId('cal-threads-open'));
    });
    await act(async () => {
      fireEvent.click(screen.getAllByTestId('cal-thread')[0]!);
    });
    await settle();
    expect(screen.getByText('You said: “Why is he late?”')).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByTestId('cal-new-chat'));
    });
    expect(screen.queryByText(/You said/)).toBeNull();
  });
});

describe('saying whose voice Cal answers in (D223)', () => {
  it('never calls a voice made to match a narrator the narrator’s own; only a consented clone is theirs', () => {
    expect(replyVoiceLine({ kind: 'narrator', narrator: 'Kris Reader', source: 'designed' })).toBe('Cal is answering in a voice made to sound like Kris Reader, the narrator. It isn’t Kris Reader.');
    expect(replyVoiceLine({ kind: 'narrator', narrator: '', source: 'designed' })).toBe('Cal is answering in a voice made to sound like the narrator.');
    expect(replyVoiceLine({ kind: 'narrator', narrator: 'Kris Reader', source: 'clone' })).toBe('Cal is answering in Kris Reader’s voice, with their permission.');
    expect(replyVoiceLine({ kind: 'narrator', narrator: 'Kris Reader', source: 'narration' })).toBe('Cal is answering in the voice that reads this audiobook.');
  });
});

describe('the rate a reply in a narrator’s voice plays at (D223)', () => {
  it('is the listener’s own speed times the server’s correction for the narrator’s pace', async () => {
    const { narratorReplyRate } = await import('./CalPanel');
    expect(narratorReplyRate({ kind: 'narrator', narrator: '', source: 'designed', rate: 0.83 }, 1.5)).toBeCloseTo(1.245, 5);
    expect(narratorReplyRate({ kind: 'narrator', narrator: '', source: 'designed' }, 1.25)).toBe(1.25);
    expect(narratorReplyRate({ kind: 'cal' }, 1.5)).toBe(1);
  });
});

