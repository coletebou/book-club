import { describe, expect, it, vi } from 'vitest';
import { type LiveAudioPlace } from '../audio/NativeAudioEngine';
import { SiriBroker } from './SiriBroker';

const here: LiveAudioPlace = {
  userId: 'reader-a', bookId: 'book123', editionId: 'audio123', playing: true,
  trackUrl: 'https://books.test/audio', locator: { kind: 'audio', track: 2, ms: 14_500 },
};
const question = { id: 'siri-ask-123', action: 'cal', text: ' What did the reader find? ' } as const;
const note = { id: 'siri-note-123', action: 'note', text: ' A private reminder ' } as const;
const privatePath = 'https://books.test/api/books/book123/comments/private';
const spokenPath = 'https://books.test/api/books/book123/cal/spoken';

function setup() {
  const engine = {
    livePlace: vi.fn<() => LiveAudioPlace | null>(() => here),
    flushPlace: vi.fn().mockResolvedValue(true),
    listeningPlaceRevision: vi.fn(() => 1),
  };
  const fetch = vi.fn<typeof globalThis.fetch>();
  const finish = vi.fn<(id: string, dialog: string) => Promise<void>>().mockResolvedValue(undefined);
  const signedOut = vi.fn(() => false);
  const broker = new SiriBroker({ engine, signedOut, fetch, finish, serverUrl: 'https://books.test/' });
  return { broker, engine, fetch, finish, signedOut };
}

describe('Siri’s bridge to authenticated live audiobook actions', () => {
  it('flushes the live place and uses the signed-in account on the spoiler-gated Siri route', async () => {
    const { broker, engine, fetch, finish } = setup();
    fetch.mockResolvedValueOnce(Response.json({ answer: 'The reader found a scarf.' }));
    await broker.handle(question);
    expect(engine.flushPlace).toHaveBeenCalledWith(here, expect.any(AbortSignal));
    expect(fetch).toHaveBeenCalledWith(spokenPath, expect.objectContaining({
      credentials: 'include', method: 'POST', headers: expect.objectContaining({ 'x-bookclub-user': 'reader-a' }),
    }));
    expect(JSON.parse(fetch.mock.calls[0]![1]?.body as string)).toEqual({
      delivery: 'siri', questionText: 'What did the reader find?', editionId: here.editionId, locator: here.locator,
    });
    expect(finish).toHaveBeenCalledWith(question.id, 'The reader found a scarf.');
  });

  it.each([
    ['signed out', here, true, 'Sign-in required'],
    ['missing account', { ...here, userId: null }, false, 'Sign-in required'],
    ['missing place', null, false, 'No confirmed listening place'],
  ] as const)('fails closed with %s', async (_case, place, signedOut, message) => {
    const fixture = setup();
    fixture.signedOut.mockReturnValue(signedOut);
    fixture.engine.livePlace.mockReturnValue(place);
    await fixture.broker.handle(question);
    expect(fixture.engine.flushPlace).not.toHaveBeenCalled();
    expect(fixture.fetch).not.toHaveBeenCalled();
    expect(fixture.finish).toHaveBeenCalledWith(question.id, message);
  });

  it('does not ask Cal without a confirmed save, and maps the server consent refusal', async () => {
    const { broker, engine, fetch, finish } = setup();
    engine.flushPlace.mockResolvedValueOnce(false);
    await broker.handle(question);
    expect(fetch).not.toHaveBeenCalled();
    expect(finish).toHaveBeenLastCalledWith(question.id, 'Listening place has not synced');
    fetch.mockResolvedValueOnce(Response.json({ error: { code: 'cal_consent_required' } }, { status: 403 }));
    await broker.handle(question);
    expect(finish).toHaveBeenLastCalledWith(question.id, 'Cal needs AI consent');
  });

  it('checks private support and writes only the private text note at the captured place', async () => {
    const { broker, engine, fetch, finish } = setup();
    fetch.mockResolvedValueOnce(Response.json({ visibility: 'private' })).mockResolvedValueOnce(new Response(null, { status: 201 }));
    await broker.handle(note);
    expect(fetch.mock.calls.map(([url, opts]) => [url, opts?.method ?? 'GET'])).toEqual([
      [privatePath, 'GET'], [privatePath, 'POST'],
    ]);
    expect(fetch.mock.calls[1]?.[1]).toMatchObject({ credentials: 'include', headers: { 'x-bookclub-user': 'reader-a' } });
    expect(JSON.parse(fetch.mock.calls[1]![1]?.body as string)).toEqual({
      editionId: here.editionId, locator: here.locator, text: 'A private reminder', visibility: 'private', clientId: note.id,
    });
    expect(engine.flushPlace).toHaveBeenCalledWith(here, expect.any(AbortSignal));
    expect(finish).toHaveBeenCalledWith(note.id, 'Private note saved');
  });

  it.each([13_500, 15_500])('retries the same private note after an autosave moves the place to %i ms', async (ms) => {
    const { broker, engine, fetch, finish } = setup();
    const locator = { ...here.locator, ms };
    fetch
      .mockResolvedValueOnce(Response.json({ visibility: 'private' }))
      .mockResolvedValueOnce(Response.json({ error: { code: 'place_unavailable' } }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ mine: { editionId: here.editionId, locator } }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }));
    await broker.handle(note);
    expect(fetch.mock.calls.map(([url, opts]) => [url, opts?.method ?? 'GET'])).toEqual([
      [privatePath, 'GET'], [privatePath, 'POST'], ['https://books.test/api/books/book123/progress', 'GET'], [privatePath, 'POST'],
    ]);
    const initial = JSON.parse(fetch.mock.calls[1]![1]?.body as string) as Record<string, unknown>;
    expect(initial).toMatchObject({ locator: here.locator, clientId: note.id });
    expect(JSON.parse(fetch.mock.calls[3]![1]?.body as string)).toEqual({ ...initial, locator });
    expect(engine.flushPlace).toHaveBeenCalledOnce();
    expect(finish).toHaveBeenCalledWith(note.id, 'Private note saved');
  });

  it.each([
    { editionId: here.editionId, locator: { ...here.locator, ms: 15_501 } },
    { editionId: here.editionId, locator: { ...here.locator, track: 3 } },
    { editionId: 'other-edition', locator: here.locator },
  ])('does not retry the note outside the confirmed edition, track or drift window', async (mine) => {
    const { broker, fetch, finish } = setup();
    fetch
      .mockResolvedValueOnce(Response.json({ visibility: 'private' }))
      .mockResolvedValueOnce(Response.json({ error: { code: 'place_unavailable' } }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ mine }));
    await broker.handle(note);
    expect(fetch.mock.calls.filter(([, opts]) => opts?.method === 'POST')).toHaveLength(1);
    expect(finish).toHaveBeenCalledWith(note.id, 'Listening place has changed');
  });

  it('does not retry if the player seeks while the saved-place read is in flight', async () => {
    const { broker, engine, fetch, finish } = setup();
    fetch
      .mockResolvedValueOnce(Response.json({ visibility: 'private' }))
      .mockResolvedValueOnce(Response.json({ error: { code: 'place_unavailable' } }, { status: 409 }))
      .mockImplementationOnce(async () => {
        engine.listeningPlaceRevision.mockReturnValue(2);
        return Response.json({ mine: { editionId: here.editionId, locator: here.locator } });
      });
    await broker.handle(note);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(finish).toHaveBeenCalledWith(note.id, 'Listening place has changed');
  });

  it('refuses to write when the server does not explicitly promise private notes', async () => {
    const { broker, engine, fetch, finish } = setup();
    fetch.mockResolvedValueOnce(Response.json({ enabled: true }));
    await broker.handle(note);
    expect(fetch).toHaveBeenCalledOnce();
    expect(engine.flushPlace).not.toHaveBeenCalled();
    expect(finish).toHaveBeenCalledWith(note.id, 'Private notes are unavailable');
  });

  it('does not write a dictated note after Siri cancels a held place confirmation', async () => {
    const { broker, engine, fetch, finish } = setup();
    let confirm!: (saved: boolean) => void;
    engine.flushPlace.mockReturnValueOnce(new Promise((resolve) => { confirm = resolve; }));
    fetch.mockResolvedValueOnce(Response.json({ visibility: 'private' }));
    const pending = broker.handle(note);
    await vi.waitFor(() => expect(engine.flushPlace).toHaveBeenCalledOnce());
    await broker.handle({ id: note.id, action: 'cancel' });
    confirm(true);
    await pending;
    expect(fetch).toHaveBeenCalledOnce();
    expect(finish).not.toHaveBeenCalled();
  });

  it('does not use a Cal answer after the live player switches accounts', async () => {
    const { broker, engine, fetch, finish } = setup();
    fetch.mockImplementationOnce(async () => {
      engine.livePlace.mockReturnValue({ ...here, userId: 'reader-b' });
      return Response.json({ answer: 'The other account’s private material' });
    });
    await broker.handle(question);
    expect(finish).toHaveBeenCalledWith(question.id, 'Listening place has changed');
  });

  it('refuses to attach the note if the same track is scrubbed during confirmation', async () => {
    const { broker, engine, fetch, finish } = setup();
    fetch.mockResolvedValueOnce(Response.json({ visibility: 'private' }));
    engine.flushPlace.mockImplementationOnce(async () => {
      engine.livePlace.mockReturnValue({ ...here, locator: { ...here.locator, ms: 1_000 } });
      engine.listeningPlaceRevision.mockReturnValue(2);
      return true;
    });
    await broker.handle(note);
    expect(fetch).toHaveBeenCalledOnce();
    expect(finish).toHaveBeenCalledWith(note.id, 'Listening place has changed');
  });

  it('accepts the next invocation while the previous Expo completion is returning', async () => {
    const { broker, fetch, finish } = setup();
    let returned!: () => void;
    finish.mockImplementationOnce(() => new Promise((resolve) => { returned = resolve; }));
    fetch.mockImplementation(() => Promise.resolve(Response.json({ answer: 'A short answer.' })));
    const pending = broker.handle(question);
    await vi.waitFor(() => expect(finish).toHaveBeenCalledOnce());
    await broker.handle({ ...question, id: 'siri-ask-456' });
    returned();
    await pending;
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(finish).toHaveBeenLastCalledWith('siri-ask-456', 'A short answer.');
  });
});
