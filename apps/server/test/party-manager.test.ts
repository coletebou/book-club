import { type PartyControlBody, type PartyState, projectPosition } from '@bookclub/shared';
import { type FastifyBaseLogger } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PartyManager } from '../src/realtime/party';
import { type Hub } from '../src/realtime/hub';

describe('party transition diagnostics', () => {
  let manager: PartyManager;
  let info = vi.fn<(obj: unknown, msg: string) => void>();
  let broadcast: PartyState[];
  beforeEach(() => {
    vi.useFakeTimers();
    info = vi.fn<(obj: unknown, msg: string) => void>();
    broadcast = [];
    manager = new PartyManager({
      publish: (_clubId: string, eventForMember: () => { type: string; state?: PartyState }) => {
        const event = eventForMember();
        if (event.type === 'party:state' && event.state) broadcast.push(event.state);
      },
    } as unknown as Hub, { info } as unknown as FastifyBaseLogger);
    manager.start();
    manager.startParty('club', 'book', 'edition', 'host', 'Private host name', '#abc', undefined, [2000, 3000, 4000]);
    manager.join('club', 'book', 'member', 'Private member name', '#def');
  });
  afterEach(() => { manager.stop(); vi.useRealTimers(); });

  it('records controls, speaking, auto-pause and auto-resume at info without names or resync spam', () => {
    manager.control('club', 'book', 'host', { action: 'play' });
    manager.speaking('club', 'book', 'member', true);
    vi.advanceTimersByTime(1000);
    expect(manager.get('club', 'book')?.paused?.reason).toBe('interruption');
    manager.speaking('club', 'book', 'member', false);
    vi.advanceTimersByTime(4000);
    expect(manager.get('club', 'book')?.playing).toBe(true);
    const events = info.mock.calls.map(([, msg]) => msg);
    expect(events).toEqual(['party.start', 'party.join', 'party.control', 'party.speaking', 'party.auto-pause', 'party.speaking', 'party.auto-resume']);
    expect(JSON.stringify(info.mock.calls)).not.toContain('Private');
  });

  it('ignores nonparticipants speaking, and leaving clears a stuck speaking interruption', () => {
    manager.control('club', 'book', 'host', { action: 'play' });
    manager.speaking('club', 'book', 'stranger', true);
    vi.advanceTimersByTime(1000);
    expect(manager.get('club', 'book')?.playing).toBe(true);
    manager.speaking('club', 'book', 'member', true);
    vi.advanceTimersByTime(1000);
    expect(manager.get('club', 'book')?.playing).toBe(false);
    manager.leave('club', 'book', 'member');
    vi.advanceTimersByTime(4000);
    expect(manager.get('club', 'book')?.playing).toBe(true);
  });

  it.each(['still talking', 'already quiet'] as const)('auto-resumes from the new place after a seek during an interruption, speaker %s', (speaker) => {
    manager.control('club', 'book', 'host', { action: 'play' });
    manager.speaking('club', 'book', 'member', true);
    vi.advanceTimersByTime(1000);
    if (speaker === 'already quiet') manager.speaking('club', 'book', 'member', false);
    manager.control('club', 'book', 'host', { action: 'seek', track: 1, position: 30 });
    expect(manager.get('club', 'book')).toMatchObject({ track: 1, position: 30, playing: false, paused: { reason: 'interruption', by: 'Private member name' } });
    if (speaker === 'still talking') {
      vi.advanceTimersByTime(5000);
      expect(manager.get('club', 'book')?.playing).toBe(false);
      manager.speaking('club', 'book', 'member', false);
    }
    vi.advanceTimersByTime(4000);
    // The default 2 s rewind applies to the place that was sought.
    expect(manager.get('club', 'book')).toMatchObject({ track: 1, position: 28, playing: true, paused: null });
  });

  it('stays paused after a seek during a manual pause', () => {
    manager.control('club', 'book', 'host', { action: 'play' });
    manager.control('club', 'book', 'host', { action: 'pause' });
    manager.control('club', 'book', 'host', { action: 'seek', track: 1, position: 30 });
    vi.advanceTimersByTime(5000);
    expect(manager.get('club', 'book')).toMatchObject({ track: 1, position: 30, playing: false });
  });

  it('does not rewind the next track when a second listener ends the old track late', () => {
    manager.control('club', 'book', 'host', { action: 'play' });
    manager.control('club', 'book', 'host', { action: 'seek', track: 1, position: 0, fromTrack: 0 });
    const first = manager.get('club', 'book')!;
    vi.advanceTimersByTime(2000);
    manager.control('club', 'book', 'member', { action: 'seek', track: 1, position: 0, fromTrack: 0 });
    const second = manager.get('club', 'book')!;
    expect(second.updatedAt).toBe(first.updatedAt);
    expect(second.revision).toBe(first.revision);
    expect(projectPosition(second, Date.now())).toBe(2);
  });

  it('versions membership and settings even when the projection timestamp does not change', () => {
    const first = manager.get('club', 'book')!;
    manager.control('club', 'book', 'host', { action: 'settings', settings: { hostOnlyControls: true } });
    const second = manager.get('club', 'book')!;
    expect(second.updatedAt).toBe(first.updatedAt);
    expect(second.revision).toBeGreaterThan(first.revision!);
    manager.leave('club', 'book', 'member');
    const third = manager.get('club', 'book')!;
    expect(third.revision).toBeGreaterThan(second.revision!);
  });

  it('deduplicates speaking and bounds rapid alternating server diagnostic transitions', () => {
    manager.control('club', 'book', 'host', { action: 'settings', settings: { autoPause: false } });
    manager.control('club', 'book', 'host', { action: 'play' });
    for (let i = 0; i < 100; i++) manager.speaking('club', 'book', 'member', true);
    expect(info.mock.calls.filter(([, msg]) => msg === 'party.speaking')).toHaveLength(1);
    for (let i = 0; i < 1000; i++) manager.speaking('club', 'book', 'member', i % 2 === 0);
    expect(info.mock.calls.filter(([, msg]) => msg === 'party.speaking').length).toBeLessThanOrEqual(120);
  });

  it('refuses a delayed command for a party incarnation that has ended', () => {
    const old = manager.get('club', 'book')!;
    manager.leave('club', 'book', 'member');
    manager.leave('club', 'book', 'host');
    const next = manager.startParty('club', 'book', 'edition', 'host', 'Private', '#abc');
    expect(next.partyId).not.toBe(old.partyId);
    expect(manager.control('club', 'book', 'host', { action: 'play', partyId: old.partyId })).toEqual({ ok: false, reason: 'not_found' });
    expect(manager.get('club', 'book')?.playing).toBe(false);
  });

  it('does not let a late end command undo a newer rewind or final-track play', () => {
    manager.control('club', 'book', 'host', { action: 'play' });
    const ending = manager.get('club', 'book')!;
    manager.control('club', 'book', 'member', { action: 'seek', track: 0, position: 20 });
    manager.control('club', 'book', 'host', { action: 'seek', track: 1, position: 0, fromTrack: 0, expectedClockRevision: ending.clockRevision });
    expect(manager.get('club', 'book')?.track).toBe(0);
    expect(manager.get('club', 'book')?.position).toBe(20);
    const beforeReplay = manager.get('club', 'book')!;
    manager.control('club', 'book', 'member', { action: 'play' });
    manager.control('club', 'book', 'host', { action: 'pause', expectedClockRevision: beforeReplay.clockRevision });
    expect(manager.get('club', 'book')?.playing).toBe(true);
  });

  it('advances a host-only room on the shared clock without an ended command from either member', () => {
    manager.control('club', 'book', 'host', { action: 'settings', settings: { hostOnlyControls: true } });
    manager.control('club', 'book', 'host', { action: 'play' });
    const start = manager.get('club', 'book')!;
    vi.advanceTimersByTime(2499);
    expect(manager.get('club', 'book')).toEqual(start);
    vi.advanceTimersByTime(1);
    const first = manager.get('club', 'book')!;
    expect(first).toMatchObject({
      track: 1, position: 0, playing: true, updatedAt: start.updatedAt + 2500,
      clockRevision: start.clockRevision! + 1, revision: start.revision! + 1,
    });
    expect(broadcast.at(-1)).toEqual(first);
    vi.advanceTimersByTime(1000);

    // A delayed host seek with an older clock revision or only the old file is superseded.
    for (const condition of [{ expectedClockRevision: start.clockRevision }, {}]) {
      expect(manager.control('club', 'book', 'host', { action: 'seek', track: 1, position: 0, fromTrack: 0, ...condition }))
        .toEqual({ ok: true, state: first });
    }
    expect(projectPosition(manager.get('club', 'book')!, Date.now())).toBe(1);
    vi.advanceTimersByTime(2500);
    expect(manager.get('club', 'book')).toMatchObject({ track: 2, position: 0, playing: true, clockRevision: first.clockRevision! + 1 });
  });

  it('accepts the awake host’s ended seek first and refuses guest controls', () => {
    manager.control('club', 'book', 'host', { action: 'settings', settings: { hostOnlyControls: true } });
    manager.control('club', 'book', 'host', { action: 'play' });
    const guestCommands: PartyControlBody[] = [
      { action: 'play' }, { action: 'pause' }, { action: 'resume' },
      { action: 'seek', track: 1, position: 0 }, { action: 'seek', track: 1, position: 0, fromTrack: 0 },
      { action: 'rate', rate: 2 }, { action: 'settings', settings: { hostOnlyControls: false } },
    ];
    for (const body of guestCommands) {
      expect(manager.control('club', 'book', 'member', body)).toEqual({ ok: false, reason: 'forbidden' });
    }
    vi.advanceTimersByTime(2000);
    const ending = manager.get('club', 'book')!;
    manager.control('club', 'book', 'host', { action: 'seek', track: 1, position: 0, fromTrack: 0, expectedClockRevision: ending.clockRevision });
    const advanced = manager.get('club', 'book')!;
    expect(advanced).toMatchObject({ track: 1, position: 0, playing: true, clockRevision: ending.clockRevision! + 1 });
    vi.advanceTimersByTime(500);
    expect(manager.get('club', 'book')).toEqual(advanced);
  });

  it('stops once at the final file’s duration and supersedes its delayed pause', () => {
    manager.control('club', 'book', 'host', { action: 'settings', settings: { hostOnlyControls: true } });
    manager.control('club', 'book', 'host', { action: 'seek', track: 2, position: 3 });
    manager.control('club', 'book', 'host', { action: 'rate', rate: 1.5 });
    manager.control('club', 'book', 'host', { action: 'play' });
    const playing = manager.get('club', 'book')!;
    vi.advanceTimersByTime(1000);
    const ended = manager.get('club', 'book')!;
    expect(ended).toMatchObject({
      track: 2, position: 4, playing: false, paused: { reason: 'manual', by: null }, clockRevision: playing.clockRevision! + 1,
    });
    expect(broadcast.at(-1)).toEqual(ended);
    const count = broadcast.length;
    vi.advanceTimersByTime(5000);
    expect(manager.control('club', 'book', 'host', { action: 'pause', expectedClockRevision: playing.clockRevision }))
      .toEqual({ ok: true, state: ended });
    expect(broadcast).toHaveLength(count);
  });

  it('keeps tracking continuous speech across an automatic file advance', () => {
    manager.control('club', 'book', 'host', { action: 'settings', settings: { hostOnlyControls: true } });
    manager.control('club', 'book', 'host', { action: 'play' });
    vi.advanceTimersByTime(2250);
    manager.speaking('club', 'book', 'member', true);
    vi.advanceTimersByTime(250);
    expect(manager.get('club', 'book')).toMatchObject({ track: 1, playing: true });
    vi.advanceTimersByTime(500);
    expect(manager.get('club', 'book')).toMatchObject({ track: 1, playing: false, paused: { reason: 'interruption' } });
  });

  it.each(['manual', 'interruption'] as const)('does not advance a %s pause at the boundary', (reason) => {
    manager.control('club', 'book', 'host', { action: 'settings', settings: { hostOnlyControls: true } });
    manager.control('club', 'book', 'host', { action: 'seek', track: 0, position: 1.5 });
    manager.control('club', 'book', 'host', { action: 'play' });
    if (reason === 'manual') manager.control('club', 'book', 'host', { action: 'pause' });
    else manager.speaking('club', 'book', 'member', true);
    vi.advanceTimersByTime(5000);
    const state = manager.get('club', 'book')!;
    expect(state).toMatchObject({ track: 0, playing: false, paused: { reason } });
    vi.advanceTimersByTime(5000);
    expect(manager.get('club', 'book')).toEqual(state);
  });

  it('leaves shared-control rooms to their clients and drops an empty host-only room', () => {
    manager.control('club', 'book', 'host', { action: 'play' });
    vi.advanceTimersByTime(5000);
    expect(manager.get('club', 'book')).toMatchObject({ track: 0, playing: true });
    manager.control('club', 'book', 'host', { action: 'settings', settings: { hostOnlyControls: true } });
    manager.leave('club', 'book', 'member');
    manager.leave('club', 'book', 'host');
    const count = broadcast.length;
    vi.advanceTimersByTime(5000);
    expect(manager.get('club', 'book')).toBeNull();
    expect(broadcast).toHaveLength(count);
  });
});
