import { type FastifyInstance } from 'fastify';
import { CAL_HANDS_FREE_MAX_MS, CAL_HANDS_FREE_MAX_TURNS, TurnBuffer } from '@bookclub/shared';
import { originAllowed } from '../auth/plugin';
import { calBackendConfig } from '../cal/backend';
import { calConsentFor } from '../cal/consent';
import { CAL_REPLY_PENDING, CAL_TEXT_TURN_DEADLINE_MS, calRepliesFor } from '../cal/reply-lifetime';
import { calBudgetSpent, conversationById, settingsFor } from '../cal/store';
import { voiceFailureMessage, VoiceProviderError } from '../cal/voice/errors';
import { runVoiceTurn } from '../cal/voice/pipeline';
import { voiceRateLimiterFor } from '../cal/voice/transcription';
import { recordVoiceOutcome, voiceTurnRecorder } from '../cal/voice/outcomes';
import { sttProviderFor, ttsProviderFor } from '../cal/voice';
import { type AppContext } from '../context';
import { type Config } from '../config';
import { requireMember } from '../auth/access';
import { resolveSession } from '../repos/sessions';
import { calEnabled } from '../services/chat-agents';

/**
 * One voice turn's audio, held in memory while push-to-talk (or hands-free silence detection) is
 * still deciding it is over: generous for a real turn (minutes of compressed speech), far short
 * of what the shared Node process can hold before every club on it starts feeling it (PR #13
 * security review: see `@bookclub/shared`'s `TurnBuffer`).
 */
const MAX_TURN_BYTES = 25 * 1024 * 1024;

interface StartMessage {
  readonly type: 'start';
  readonly mimeType: string;
  readonly handsFree?: boolean;
  /** The client plays a reply clip by clip as it is spoken (D354); absent, it gets the whole reply in one stream, as it always did. */
  readonly streamSpeech?: boolean;
}
interface EndMessage {
  readonly type: 'end';
}
interface BargeInMessage {
  readonly type: 'bargeIn';
}
// No per-turn spoiler scope message any more (D183): each turn reads the asker's standing setting.
type ControlMessage = StartMessage | EndMessage | BargeInMessage;

function parseControl(raw: string): ControlMessage | null {
  try {
    const msg = JSON.parse(raw) as Partial<ControlMessage>;
    if (msg.type === 'start' && typeof (msg as StartMessage).mimeType === 'string') return msg as StartMessage;
    if (msg.type === 'end' || msg.type === 'bargeIn') return msg as ControlMessage;
    return null;
  } catch {
    return null;
  }
}

/**
 * Voice with Cal (D160, D167): push-to-talk or hands-free turns over one WebSocket per
 * conversation. The client sends binary audio chunks between a `{type:"start"}` and a
 * `{type:"end"}` control message (push-to-talk release, or the client's own hands-free silence
 * detection); the server runs STT -> Claude -> streaming TTS (voice/pipeline.ts) and sends audio
 * chunks back, bracketed by `speakingStart`/`speakingEnd` control messages the client uses to duck
 * or pause whatever audiobook is playing. `speakingStart` says whose voice the reply is in: Cal's,
 * or the conversation's book's narrator's (D223). A `{type:"bargeIn"}` message (the listener starts
 * talking over Cal) aborts whatever is still being generated or sent.
 *
 * An `{type:"error"}` that comes after the answer was saved (speaking it failed) carries that answer's `replyId`, as `turnDone` does,
 * so the client can bring the answer into the open chat before it says where the answer is.
 *
 * A client whose `start` says `streamSpeech: true` is spoken to while Cal is still writing (D354):
 * after `speakingStart`, each sentence is a clip, `{type:"clipStart",seq,text}` (seq counts from 0), the
 * clip's binary audio chunks, `{type:"clipEnd",seq}`, each clip a complete file; `speakingEnd` follows
 * the last. `text` is exactly the string the clip is synthesised from, so it carries nothing the listener does not hear (D364): a client
 * with the sound off reads along from it. Without the field the reply is one stream of audio between `speakingStart` and `speakingEnd`.
 */
export function calVoiceRoutes(app: FastifyInstance, ctx: AppContext): void {
  const rateLimiter = voiceRateLimiterFor(ctx);
  const replies = calRepliesFor(ctx);

  app.get<{ Querystring: { clubId?: string; conversationId?: string } }>('/ws/cal/voice', { websocket: true }, (socket, request) => {
    const origin = request.headers.origin;
    if (origin !== undefined && !originAllowed(ctx, request, origin)) return socket.close(4003, 'origin not allowed');
    const token = request.sessionToken;
    if (!request.user || !token) return socket.close(4001, 'sign in');
    const initialBackend = calBackendConfig(ctx);
    if (!calEnabled(initialBackend)) return socket.close(4004, 'cal is not set up on this server');
    if (!sttProviderFor(initialBackend) || !ttsProviderFor(initialBackend)) return socket.close(4004, 'voice is not configured on this server');

    const { clubId, conversationId } = request.query;
    if (!clubId || !conversationId) return socket.close(4000, 'clubId and conversationId are required');
    try {
      requireMember(ctx.db, clubId, request.user.id);
    } catch {
      return socket.close(4003, 'not a member of this club');
    }
    const conversation = conversationById(ctx.db, conversationId);
    if (!conversation || conversation.user_id !== request.user.id || conversation.club_id !== clubId) {
      return socket.close(4004, 'conversation not found');
    }

    const userId = request.user.id;
    if (!calConsentFor(ctx, userId).allowed) return socket.close(4003, 'AI access disabled');
    let turn: { audio: TurnBuffer; mimeType: string; handsFree: boolean; streamSpeech: boolean } | null = null;
    let abort: AbortController | null = null;
    let speaking: AbortController | null = null;
    let handsFreeTurns = 0;
    let handsFreeDeadline: number | undefined;
    let handsFreeTimer: ReturnType<typeof setTimeout> | undefined;
    /** Aborted when the socket closes: what is being spoken stops, and a turn still being written carries on to its saved answer (D363). */
    const listenerGone = new AbortController();
    /** When the running turn began: a turn that outlives its socket is held to the text chat's deadline from here, as a typed question is. */
    let abortStartedAt = 0;
    /** What calls off a turn that outlived its socket. Held here, so that a listener on one cannot be collected before it fires. */
    const departedDeadlines = new Set<AbortSignal>();
    const stopAtLimit = () => {
      turn = null;
      abort?.abort();
      socket.close(4010, 'hands-free session limit');
    };

    const canSend = (config?: Config): boolean => {
      if (socket.readyState !== socket.OPEN) return false;
      // A hands-free conversation can stay open across sign-out or a club removal.
      if (resolveSession(ctx.db, token, ctx.config.SESSION_DAYS)?.user.id !== userId) {
        abort?.abort();
        socket.close(4001, 'sign in');
        return false;
      }
      try {
        requireMember(ctx.db, clubId, userId);
      } catch {
        abort?.abort();
        socket.close(4003, 'not a member of this club');
        return false;
      }
      if (!calConsentFor(ctx, userId, config).allowed) {
        abort?.abort();
        socket.close(4003, 'AI access disabled');
        return false;
      }
      if (handsFreeDeadline !== undefined && Date.now() >= handsFreeDeadline) {
        stopAtLimit();
        return false;
      }
      return true;
    };
    /** Whether the member may still be answered, with no socket to say it to: the session, the club and the consent, as `canSend` asks, but closing nothing. */
    const stillAllowed = (config?: Config): boolean => {
      if (resolveSession(ctx.db, token, ctx.config.SESSION_DAYS)?.user.id !== userId) return false;
      try {
        requireMember(ctx.db, clubId, userId);
      } catch {
        return false;
      }
      return calConsentFor(ctx, userId, config).allowed;
    };
    const send = (data: unknown, config?: Config) => {
      if (canSend(config)) socket.send(JSON.stringify(data));
    };

    const endSpeech = (controller: AbortController) => {
      if (speaking !== controller) return;
      speaking = null;
      send({ type: 'speakingEnd' });
    };
    const interrupt = () => {
      if (!abort) return;
      abort.abort();
      endSpeech(abort);
    };

    const endTurn = () => {
      const clip = turn;
      turn = null;
      if (!canSend() || !clip) return;
      if (!conversationById(ctx.db, conversationId)) {
        socket.close(4004, 'conversation not found');
        return;
      }
      const audio = clip.audio.take();
      if (audio.byteLength === 0) {
        recordVoiceOutcome(ctx, { surface: 'turn', outcome: 'silent' });
        send({ type: 'turnDone', outcome: 'silent' });
        return;
      }
      if (replies.pending(conversationId)) {
        send({ type: 'error', message: CAL_REPLY_PENDING });
        return;
      }
      const config = calBackendConfig(ctx);
      const stt = sttProviderFor(config);
      const tts = ttsProviderFor(config);
      if (!calEnabled(config) || !stt || !tts) {
        socket.close(4004, 'voice is not configured on this server');
        return;
      }
      const bounded = handsFreeDeadline !== undefined;
      if (bounded && handsFreeTurns >= CAL_HANDS_FREE_MAX_TURNS) {
        stopAtLimit();
        return;
      }
      if (!rateLimiter.attempt(userId)) {
        send({ type: 'error', message: "You've asked Cal a lot in the last minute. Try again shortly." });
        return;
      }
      const spent = calBudgetSpent(ctx.db, clubId, { club: ctx.config.CAL_MONTHLY_SPEND_CAP_USD, instance: ctx.config.CAL_INSTANCE_MONTHLY_SPEND_CAP_USD });
      if (spent) {
        send({ type: 'error', message: spent === 'club' ? 'This club has reached its Cal budget for this month.' : "Cal has reached this month's budget for every club here." });
        return;
      }
      // The standing setting as it is now, so a change made in Cal's settings mid-session holds from the next turn on.
      const wholeSeries = settingsFor(ctx.db, userId).whole_series === 1;
      if (bounded) handsFreeTurns += 1;
      const controller = new AbortController();
      const releaseReply = replies.track(conversationId, controller.signal);
      abort = controller;
      abortStartedAt = Date.now();
      const sendTurn = (data: unknown) => {
        if (!controller.signal.aborted) send(data, config);
      };
      // D360: how this turn ends is counted, whichever way it does.
      const recorder = voiceTurnRecorder(ctx, { stt, tts, signal: controller.signal, listenerGone: listenerGone.signal });
      // Tracked by the server's agents, as the text chat's answer is (D204): a stopping server waits for the turn to unwind
      // before it closes the database, and a client that left cannot make it outlast that.
      const turnDone = runVoiceTurn({
        ctx,
        config,
        stt: recorder.stt,
        tts: recorder.tts,
        clubId,
        userId,
        conversationId,
        wholeSeries,
        audio,
        mimeType: clip.mimeType,
        handsFree: clip.handsFree,
        streamSpeech: clip.streamSpeech,
        signal: controller.signal,
        listenerGone: listenerGone.signal,
        verifyAccess: () => {
          // With the socket gone the turn goes on for as long as the member could still be answered, to the text chat's own deadline.
          if (socket.readyState === socket.OPEN ? !canSend(config) : !stillAllowed(config)) controller.abort();
        },
        onTranscript: (text) => sendTurn({ type: 'transcript', text }),
        onTextDelta: (text) => sendTurn({ type: 'textDelta', text }),
        onSpeakingStart: (voice) => {
          speaking = controller;
          sendTurn({ type: 'speakingStart', voice, mimeType: tts.outputMimeType });
        },
        onClipStart: (seq, text) => sendTurn({ type: 'clipStart', seq, text }),
        onAudioChunk: (chunk) => {
          if (!controller.signal.aborted && canSend(config)) socket.send(chunk);
        },
        onClipEnd: (seq) => sendTurn({ type: 'clipEnd', seq }),
        onSpeakingEnd: () => endSpeech(controller),
      }).then((result) => {
        recorder.settle({ result });
        sendTurn({ type: 'turnDone', ...result, ...(bounded && handsFreeTurns >= CAL_HANDS_FREE_MAX_TURNS ? { limitReached: true } : {}) });
      }).catch((err: unknown) => {
        recorder.settle({ error: err });
        if (controller.signal.aborted) return;
        // A client that left during the one synthesis call of a whole-reply turn: the answer is saved, and nothing failed.
        if (listenerGone.signal.aborted && err instanceof Error && err.name === 'AbortError') return;
        ctx.log.error({ err, conversationId, ...(err instanceof VoiceProviderError ? { stage: err.stage, provider: err.provider, failure: err.failure, status: err.status, timedOut: err.timedOut } : {}) }, 'cal voice turn failed');
        send({ type: 'error', message: voiceFailureMessage(err) ?? 'Cal had trouble with that. Try again.', ...(err instanceof VoiceProviderError && err.replyId ? { replyId: err.replyId } : {}) });
      }).finally(() => {
        releaseReply();
        if (abort === controller) abort = null;
      });
      ctx.agents.run('cal voice turn', () => turnDone);
    };

    socket.on('message', (data: Buffer, isBinary: boolean) => {
      if (isBinary) {
        if (turn && !canSend()) return;
        if (turn && !turn.audio.push(new Uint8Array(data))) {
          send({ type: 'error', message: 'That turn is too long. Release and try again.' });
          turn = null;
          abort?.abort();
          socket.close(4009, 'turn too large');
        }
        return;
      }
      const msg = parseControl(data.toString('utf8'));
      if (!msg) return;
      if (msg.type === 'start') {
        if (!canSend()) return;
        if (handsFreeTurns >= CAL_HANDS_FREE_MAX_TURNS) {
          stopAtLimit();
          return;
        }
        if (msg.handsFree === true && handsFreeDeadline === undefined) {
          handsFreeDeadline = Date.now() + CAL_HANDS_FREE_MAX_MS;
          handsFreeTimer = setTimeout(stopAtLimit, CAL_HANDS_FREE_MAX_MS).unref();
        }
        interrupt();
        turn = { audio: new TurnBuffer(MAX_TURN_BYTES), mimeType: msg.mimeType, handsFree: msg.handsFree === true, streamSpeech: msg.streamSpeech === true };
      } else if (msg.type === 'end') {
        endTurn();
      } else if (msg.type === 'bargeIn') {
        turn = null;
        interrupt();
        send({ type: 'turnDone', outcome: 'aborted' });
      }
    });
    const dispose = () => {
      clearTimeout(handsFreeTimer);
      // A failed socket says so twice (an error, then a close): the second call has nothing to add.
      if (listenerGone.signal.aborted) return;
      listenerGone.abort();
      // A client that went away leaves its question to be answered (a typed question's is, D183): the answer is written and saved
      // within the text chat's deadline, and the server's shutdown, and nothing is spoken. A turn already called off stays so.
      const running = abort;
      if (!running || running.signal.aborted) return;
      // The text chat's own signal (cal/in-chat.ts): its deadline counted from the turn's start, and the server's shutdown. One signal,
      // so nothing is left to clear when the turn ends, and a shutdown already under way is seen at once.
      const left = AbortSignal.any([AbortSignal.timeout(Math.max(0, CAL_TEXT_TURN_DEADLINE_MS - (Date.now() - abortStartedAt))), ctx.agents.shutdown]);
      if (left.aborted) running.abort();
      else {
        departedDeadlines.add(left);
        left.addEventListener('abort', () => {
          departedDeadlines.delete(left);
          running.abort();
        }, { once: true });
      }
    };
    socket.on('close', dispose);
    socket.on('error', dispose);
  });
}
