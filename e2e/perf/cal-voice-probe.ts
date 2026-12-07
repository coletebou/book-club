/**
 * The in-page half of the Cal voice latency harness (cal-voice-latency.mts). It is injected with
 * `addInitScript` and hooks the browser's own WebSocket, MediaDevices, HTMLMediaElement, WebAudio,
 * fetch and the Talk button, so the production code carries no test hook. Every entry is stamped
 * with the page's clock as epoch milliseconds (fractional), the same clock the server side uses.
 *
 * The function is serialised to a string, so it must not refer to anything outside itself.
 *
 * It reads one switch the harness may set before the page loads: `window.__calNoStream = true` makes the
 * page's `start` message leave out `streamSpeech`, so the server answers as it did before D354.
 */
export interface ProbeEntry {
  readonly t: number;
  readonly k: string;
  readonly d?: Record<string, unknown>;
}

export interface CalVoiceProbe {
  readonly log: ProbeEntry[];
  /**
   * Whether the turn that began at log index `since` is over: told it is done, and its reply is
   * audible (or, with `untilEnded`, every clip of it has played to its end).
   */
  settled(since: number, untilEnded: boolean): boolean;
}

export function calVoiceProbe(): void {
  const now = () => performance.timeOrigin + performance.now();
  const log: ProbeEntry[] = [];
  const mark = (k: string, d?: Record<string, unknown>) => { log.push(d ? { t: now(), k, d } : { t: now(), k }); };
  const settled = (since: number, untilEnded: boolean) => {
    const rest = log.slice(since);
    // The socket this turn is on: a close of an earlier one (each press opens a new socket) says nothing about it.
    const opened = rest.map((e) => e.k).lastIndexOf('ws.construct');
    if (rest.slice(opened + 1).some((e) => e.k === 'ws.error' || e.k === 'ws.close')) return true;
    const done = rest.find((e) => e.k === 'ws.turnDone');
    if (!done) return false;
    if (done.d?.outcome !== 'answered') return true;
    // Only the reply's own audio counts: the voice hook plays it from an object URL (`blob:`), so another sound on the page cannot stand in for it.
    const reply = (name: string) => rest.filter((e) => e.k === name && e.d?.src === 'blob:');
    if (reply('media.error').length > 0) return true;
    if (!untilEnded) return reply('media.playing').length > 0;
    // A reply sent in clips is over when each clip has ended; one sent as a file, when it has.
    const clips = rest.filter((e) => e.k === 'ws.clipEnd').length;
    return rest.some((e) => e.k === 'ws.speakingEnd') && reply('media.ended').length >= Math.max(1, clips);
  };
  (window as unknown as { __calLat: CalVoiceProbe }).__calLat = { log, settled };

  // One getUserMedia per call, counted and timed. The real (fake-device) implementation still runs.
  const devices = navigator.mediaDevices;
  if (devices?.getUserMedia) {
    // oxlint-disable-next-line typescript/unbound-method -- called on `devices` below
    const getUserMedia = devices.getUserMedia;
    devices.getUserMedia = async (constraints) => {
      mark('gum.call');
      try {
        const stream = await getUserMedia.call(devices, constraints);
        mark('gum.resolved');
        return stream;
      } catch (error) {
        mark('gum.rejected');
        throw error;
      }
    };
  }

  // Only the Cal voice socket is observed; every other WebSocket passes through untouched.
  const NativeWebSocket = window.WebSocket;
  const observed = new WeakSet<WebSocket>();
  class ProbedWebSocket extends NativeWebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      if (!String(url).includes('/ws/cal/voice')) return;
      observed.add(this);
      mark('ws.construct');
      // Added before the page's own handlers, so these stamps are the earliest the page could take.
      this.addEventListener('open', () => mark('ws.open'));
      this.addEventListener('close', (event) => mark('ws.close', { code: event.code }));
      this.addEventListener('message', (event) => {
        const data: unknown = event.data;
        if (typeof data !== 'string') {
          mark('ws.audio', { bytes: data instanceof ArrayBuffer ? data.byteLength : data instanceof Blob ? data.size : 0 });
          return;
        }
        try {
          const msg = JSON.parse(data) as { type?: string; outcome?: string; seq?: number };
          mark(`ws.${msg.type ?? 'unknown'}`, msg.outcome !== undefined ? { outcome: msg.outcome } : msg.seq !== undefined ? { seq: msg.seq } : undefined);
        } catch {
          mark('ws.unparsed');
        }
      });
    }

    override send(data: Parameters<WebSocket['send']>[0]): void {
      if (observed.has(this)) {
        if (typeof data === 'string') {
          try {
            const message = JSON.parse(data) as { type?: string; streamSpeech?: boolean };
            mark(`ws.send.${message.type ?? 'unknown'}`);
            // `window.__calNoStream`, set by the harness before the page loads: ask as a client without streamed speech does, so the old and new reply paths run from one build.
            if (message.type === 'start' && (window as unknown as { __calNoStream?: boolean }).__calNoStream === true) {
              delete message.streamSpeech;
              data = JSON.stringify(message);
            }
          } catch {
            mark('ws.send.unparsed');
          }
        } else {
          mark('ws.send.audio', { bytes: data instanceof Blob ? data.size : data.byteLength });
        }
      }
      super.send(data);
    }
  }
  window.WebSocket = ProbedWebSocket;

  // Reply audio through an element: when it is asked to play, when it plays, and when it ends.
  const watched = new WeakSet<HTMLMediaElement>();
  // The short "one moment" cue (D355) is played by an element of its own, before the reply has begun: an element that is asked to
  // play while no `speakingStart` or `clipStart` has arrived on this turn's socket is the cue. It is logged with the source `cue`,
  // so it never stands in for the reply being audible.
  const cues = new WeakSet<HTMLMediaElement>();
  const sourceOf = (el: HTMLMediaElement) => (cues.has(el) ? 'cue' : (el.currentSrc || el.src).slice(0, 5));
  // oxlint-disable-next-line typescript/unbound-method -- called on the element below
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function probedPlay(this: HTMLMediaElement) {
    if (!watched.has(this)) {
      const sinceSocket = log.slice(log.map((e) => e.k).lastIndexOf('ws.construct') + 1);
      if (!sinceSocket.some((e) => e.k === 'ws.speakingStart' || e.k === 'ws.clipStart')) cues.add(this);
    }
    mark('media.play', { src: sourceOf(this) });
    if (!watched.has(this)) {
      watched.add(this);
      for (const name of ['loadedmetadata', 'playing', 'waiting', 'stalled', 'pause', 'ended', 'error', 'volumechange']) {
        this.addEventListener(name, () => mark(`media.${name}`, { src: sourceOf(this), currentTime: this.currentTime, duration: Number.isFinite(this.duration) ? this.duration : -1, volume: this.volume }));
      }
    }
    return play.call(this);
  };
  // WebAudio starts are logged for information; they never count as the reply being audible.
  // oxlint-disable-next-line typescript/unbound-method -- applied to the node below
  const startSource = AudioBufferSourceNode.prototype.start;
  AudioBufferSourceNode.prototype.start = function probedStart(this: AudioBufferSourceNode, ...args: Parameters<AudioBufferSourceNode['start']>) {
    mark('webaudio.start');
    return startSource.apply(this, args);
  };

  // Writes under /api (a conversation created on the first press, the place saved before a turn): they can sit between a click and its effect.
  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const request = input instanceof Request ? input : null;
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.href);
    if (method === 'GET' || method === 'HEAD' || !url.pathname.startsWith('/api/')) return nativeFetch(input, init);
    const detail = { method, path: url.pathname.replace(/[0-9a-f-]{8,}/g, ':id') };
    mark('fetch.start', detail);
    try {
      return await nativeFetch(input, init);
    } finally {
      mark('fetch.end', detail);
    }
  };

  // The Talk button: the press, the stop, and the moment the page shows it is recording.
  document.addEventListener('click', (event) => {
    const label = (event.target as Element | null)?.closest?.('button')?.getAttribute('aria-label');
    if (label === 'Talk to Cal') mark('press');
    else if (label === 'Stop talking to Cal') mark('stopClick');
  }, true);
  let recording = false;
  new MutationObserver(() => {
    const showing = document.querySelector('button[aria-label="Stop talking to Cal"]') !== null;
    if (showing === recording) return;
    recording = showing;
    mark(recording ? 'ui.recording' : 'ui.notRecording');
  }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-label'] });
}
