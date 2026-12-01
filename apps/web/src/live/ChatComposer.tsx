import type { VoiceRecorder } from '../components/VoiceRecorder';
import { type KeyboardEvent, type RefObject, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { type ComposerStore, type MentionCandidate, type MentionDirectory, canSend, findMentions, imageFilesFrom, mentionTokenFor, sameTarget } from '@coletebou/chat-core';
import { Avatar } from '../components/People';
import { DictationButton } from '../components/DictationButton';
import { Icon } from '../components/Icon';
import { useToast } from '../components/Toasts';
import type { ChatAgentAvatar } from '@bookclub/shared';
import type { ReplyTarget } from '../lib/chat-model';
import { appendDictation, supportsVoiceRecording } from '../lib/media-capture';
import { useListeningCaptureAllowed } from '../player/native-bridge';
import { AgentAvatar } from './ChatAgent';

/** How tall the composer grows with a long message before it scrolls inside itself instead. */
const MAX_COMPOSER_PX = 120;

interface Props {
  readonly clubId: string;
  readonly selfId: string | undefined;
  readonly dictationScope: string;
  readonly store: ComposerStore<ReplyTarget>;
  readonly directory: MentionDirectory;
  readonly inputRef: RefObject<HTMLTextAreaElement | null>;
  readonly placeholder: string;
  readonly sending: boolean;
  /** "Spoiler up to <your chapter>", offered in a book's channel (D150). */
  readonly spoiler: { readonly label: string; readonly checked: boolean; readonly onChange: (checked: boolean) => void } | null;
  /** In a thread with nothing picked to answer, what the reply bar says instead ("Replying in the thread"). */
  readonly threadNote?: string | null;
  /** Where else the message being written goes, said before it goes (D205: "Sent to Lux, outside Book Club"). */
  readonly outside?: string | null;
  /** Why sending is not possible here right now, said in the composer instead of a send button. */
  readonly blocked?: string | null;
  /** A candidate's colour in the club, for their avatar in the picker. */
  readonly colorOf: (candidate: MentionCandidate) => string | undefined;
  /** What an agent is and what happens to a message naming it (D204), said in the picker before anything is sent. */
  readonly aboutOf?: (candidate: MentionCandidate) => string | undefined;
  /** An agent's own mark (D205), if it has one. */
  readonly avatarOf?: (candidate: MentionCandidate) => ChatAgentAvatar | null | undefined;
  readonly onSend: () => void;
  readonly onTyping: () => void;
  /** Pictures picked, pasted (D203): the panel uploads them. */
  readonly onAddFiles: (files: File[]) => void;
  readonly onAddVoice: (blob: Blob, mimeType: string) => Promise<boolean>;
  readonly onRemoveAttachment: (key: string) => void;
  /** No connection: pictures need one (D146's rule for a note's media), words do not. */
  readonly offline: boolean;
}

/**
 * The chat composer (D173's one auto-growing line and paper-plane send), with @-mention
 * autocomplete (D201) and the message being answered (D200). Its state lives in chat-core's
 * composer store, outside React: this component only draws the snapshot and reports keystrokes,
 * caret moves and picks, so what is offered and what a pick writes follow the very rules the
 * server reads mentions by.
 *
 * Keyboard: with the picker open, ↑/↓ move, Enter or Tab picks, Escape closes it; never while an
 * input method is still composing a character (a Japanese or Chinese keyboard's own Enter). The
 * picker's options take no focus (mousedown is held back), so a tap on one never closes the
 * phone's keyboard.
 */
export function ChatComposer({ clubId, selfId, dictationScope, store, directory, inputRef, placeholder, sending, spoiler, threadNote = null, outside = null, blocked = null, colorOf, aboutOf = () => undefined, avatarOf = () => null, onSend, onTyping, onAddFiles, onAddVoice, onRemoveAttachment, offline }: Props) {
  const fileRef = useRef<HTMLInputElement>(null);
  const toast = useToast();
  const [dictating, setDictating] = useState(false);
  const [recording, setRecording] = useState<{ scope: string; Recorder?: typeof VoiceRecorder; failed?: boolean; uploading?: boolean } | null>(null);
  const captureAllowed = useListeningCaptureAllowed();
  if (recording && (recording.scope !== dictationScope || blocked || (!captureAllowed && !recording.Recorder))) setRecording(null);
  const Recorder = recording?.Recorder;
  const takingVoice = !!recording && !recording.failed;
  const state = useSyncExternalStore(store.subscribe, store.getState);
  const listId = useId();
  const caretAfter = useRef<number | null>(null);
  // The picker shows only while the field has the focus: tapping elsewhere hides it, and coming
  // back to the name being typed brings it back (a blur is not a dismissal).
  const [focused, setFocused] = useState(false);
  const picker = focused ? state.mention : null;
  const optionId = (i: number) => `${listId}-option-${i}`;

  const openRecorder = () => {
    const attempt = { scope: dictationScope };
    setRecording(attempt);
    void import('../components/VoiceRecorder').then(
      ({ VoiceRecorder }) => setRecording((current) => current === attempt ? { ...attempt, Recorder: VoiceRecorder } : current),
      () => setRecording((current) => current === attempt ? { ...attempt, failed: true } : current),
    );
  };

  const attachRecording = async (clip: Blob, mimeType: string) => {
    if (!recording || recording.uploading) return;
    const attempt = { ...recording, uploading: true };
    setRecording(attempt);
    const attached = await onAddVoice(clip, mimeType);
    setRecording((current) => current === attempt ? (attached ? null : recording) : current);
  };

  // A single-line composer that grows with what is typed, up to MAX_COMPOSER_PX, then scrolls.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, MAX_COMPOSER_PX)}px`;
  }, [state.text, inputRef]);

  // After a pick the field's text is the store's: put the caret after the name it wrote.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el || caretAfter.current === null) return;
    el.setSelectionRange(caretAfter.current, caretAfter.current);
    caretAfter.current = null;
  }, [state.text, inputRef]);

  const pick = (index?: number) => {
    const { text: before, caret, mention } = store.getState();
    if (!mention) return;
    const { start } = mention.query;
    const candidate = mention.candidates[index ?? mention.active];
    if (!candidate) return;
    // D278: edit the whole existing mention when the caret is inside a recognized name.
    const held = findMentions(before, directory).find((span) => span.start === start && caret <= span.end);
    let next;
    if (held) {
      const stem = `${before.slice(0, start)}@${mentionTokenFor(candidate, directory)}`;
      const suffix = before.slice(held.end) || ' ';
      const namesCandidate = (text: string) => findMentions(text, directory).some((span) => span.start === start && span.end === stem.length && sameTarget(span.target, candidate.target));
      let text = stem + suffix;
      if (!namesCandidate(text)) {
        // A single space can join the next word to a shorter name. Keep the whole suffix.
        text = `${stem} ${suffix}`;
        if (!/^[ \u00a0]/u.test(suffix) || !namesCandidate(text)) {
          toast.show('Add a separator after this mention and pick the name again.', 'error');
          return;
        }
      }
      next = { text, caret: stem.length + (text[stem.length] === ' ' ? 1 : 0) };
      store.input(next.text, next.caret);
      store.dismiss();
    } else {
      next = store.pick(index);
    }
    if (!next) return;
    // The text the field holds changes with the next render, and the caret is put right then; a
    // pick that changes nothing (the name was already typed out) has no render to wait for.
    if (next.text === before) inputRef.current?.setSelectionRange(next.caret, next.caret);
    else caretAfter.current = next.caret;
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // An input method still composing a character owns its own Enter: `isComposing`, and Safari's
    // keyCode 229 for the Enter that ends a composition (its isComposing is already false then).
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (picker) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        store.move(e.key === 'ArrowDown' ? 1 : -1);
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault();
        pick();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        store.dismiss();
        return;
      }
    }
    if (e.key === 'Escape' && state.replyTo) {
      e.preventDefault();
      e.stopPropagation();
      store.replyTo(null);
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (!dictating && !takingVoice) onSend();
    }
  };

  const reportCaret = () => {
    const el = inputRef.current;
    // React reports a select on the very keydown that picked (Enter, with the caret moved since it
    // last looked: text pasted, dictated or put in by a phone's suggestions), after the pick wrote
    // the store and before the render that puts it in the field: what the field holds then is what
    // the pick replaced, and taking it back would undo the pick. The caret is put right with that
    // render (the layout effect above).
    if (el && el.value === store.getState().text) store.input(el.value, el.selectionEnd ?? el.value.length);
  };

  return (
    <form
      className="chat-composer"
      data-testid="chat-composer"
      onSubmit={(e) => {
        e.preventDefault();
        if (!dictating && !takingVoice) onSend();
      }}
    >
      {state.replyTo ? (
        <div className="chat-reply-bar" data-testid="chat-reply-bar">
          <Icon name="reply" size={14} />
          <span className="chat-reply-bar-text">
            Replying to <strong style={{ color: state.replyTo.authorColor }}>{state.replyTo.authorName}</strong>
            {state.replyTo.text ? <span className="chat-reply-bar-quote"> {state.replyTo.text}</span> : null}
          </span>
          <button type="button" className="icon-btn" aria-label="Stop replying" data-testid="chat-reply-cancel" onClick={() => store.replyTo(null)}>
            <Icon name="close" size={14} />
          </button>
        </div>
      ) : threadNote ? (
        <div className="chat-reply-bar is-thread" data-testid="chat-thread-note">
          <Icon name="reply" size={14} />
          <span className="chat-reply-bar-text">{threadNote}</span>
        </div>
      ) : null}
      {outside ? (
        <p className="chat-outside-note" data-testid="chat-outside-note">
          <Icon name="share" size={14} />
          <span>{outside}</span>
        </p>
      ) : null}
      {spoiler ? (
        <label className="chat-spoiler-toggle">
          <input type="checkbox" checked={spoiler.checked} onChange={(e) => spoiler.onChange(e.target.checked)} data-testid="chat-spoiler-toggle" />
          {spoiler.label}
        </label>
      ) : null}
      {state.attachments.length > 0 ? (
        <ul className="chat-attachments" aria-label="Attachments to send" data-testid="chat-attachments">
          {state.attachments.map((a) => (
            <li key={a.key} className={`chat-attachment is-${a.status}`} data-testid="chat-attachment" data-status={a.status} title={a.error ?? a.name}>
              {a.preview ? <img src={a.preview} alt="" /> : <Icon name="mic" size={18} />}
              {a.status === 'uploading' ? <span className="spinner chat-attachment-spinner" role="status" aria-label={`Uploading ${a.name}`} /> : null}
              {a.status === 'failed' ? <span className="chat-attachment-error">{a.error}</span> : null}
              <button type="button" className="icon-btn chat-attachment-remove" aria-label={`Remove ${a.name}`} data-testid="chat-attachment-remove" onClick={() => onRemoveAttachment(a.key)}>
                <Icon name="close" size={12} />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {Recorder ? (
        <fieldset className="chat-recording" disabled={recording.uploading} aria-label="Voice recording">
          <Recorder
            key={dictationScope}
            autoStart
            onCancel={() => setRecording(null)}
            onUse={(clip, mimeType) => { void attachRecording(clip, mimeType); }}
          />
        </fieldset>
      ) : recording?.failed ? (
        <p className="form-error" role="alert">The voice recorder could not open. Try again.</p>
      ) : takingVoice ? (
        <div className="row">
          <span role="status">Opening the voice recorder…</span>
          <button type="button" className="btn btn-ghost" onClick={() => setRecording(null)}>Cancel</button>
        </div>
      ) : null}
      {blocked ? (
        <p className="muted small chat-blocked" data-testid="chat-blocked">
          {blocked}
        </p>
      ) : (
        <div className="chat-input-row">
          <button
            type="button"
            className="icon-btn chat-attach"
            aria-label="Add pictures"
            title={offline ? 'No connection: pictures need one. Words still send.' : 'Add pictures'}
            data-testid="chat-attach"
            disabled={offline}
            onClick={() => fileRef.current?.click()}
          >
            <Icon name="camera" size={20} />
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            multiple
            hidden
            data-testid="chat-attach-input"
            onChange={(e) => {
              const files = imageFilesFrom(e.target);
              e.target.value = '';
              if (files.length > 0) onAddFiles(files);
            }}
          />
          {selfId && captureAllowed && supportsVoiceRecording() ? (
            <button type="button" className="icon-btn chat-attach" aria-label="Record a voice message" title="Record a voice message" disabled={offline || sending || dictating || takingVoice} onClick={openRecorder}>
              <Icon name="mic" size={20} />
            </button>
          ) : null}
          {picker ? (
            <ul className="chat-mention-picker" id={listId} role="listbox" aria-label="People you can mention" data-testid="chat-mention-picker">
              {picker.candidates.map((c, i) => (
                <li
                  key={c.target.kind === 'member' ? `m:${c.target.id}` : `a:${c.target.handle}`}
                  id={optionId(i)}
                  role="option"
                  aria-selected={i === picker.active}
                  className={`chat-mention-option${i === picker.active ? ' is-active' : ''}`}
                  data-testid="chat-mention-option"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pick(i)}
                >
                  {c.target.kind === 'agent' ? (
                    <AgentAvatar kind={c.target.handle === 'cal' ? 'cal' : 'agent'} avatar={avatarOf(c) ?? null} size={22} />
                  ) : (
                    <Avatar name={c.displayName} color={colorOf(c) ?? 'var(--surface-3)'} size={22} />
                  )}
                  <span className="chat-mention-text">
                    <span className="chat-mention-name">{c.displayName}</span>
                    {aboutOf(c) ? (
                      <span className="chat-mention-about" data-testid="chat-mention-about">
                        {aboutOf(c)}
                      </span>
                    ) : null}
                  </span>
                  {c.target.kind === 'agent' ? <span className="chat-mention-handle">@{c.handle ?? c.target.handle}</span> : null}
                </li>
              ))}
            </ul>
          ) : null}
          <textarea
            ref={inputRef}
            value={state.text}
            onChange={(e) => {
              store.input(e.target.value, e.target.selectionEnd ?? e.target.value.length);
              onTyping();
            }}
            onSelect={reportCaret}
            onPaste={(e) => {
              // A pasted picture (a screenshot, an image copied from a page) is added, not lost.
              const files = imageFilesFrom(e.clipboardData);
              if (files.length === 0) return;
              if (!e.clipboardData.getData('text/plain')) e.preventDefault();
              onAddFiles(files);
            }}
            onKeyDown={onKeyDown}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            placeholder={placeholder}
            rows={1}
            enterKeyHint="send"
            autoCapitalize="sentences"
            inputMode="text"
            aria-label="Write a message"
            aria-autocomplete="list"
            aria-controls={picker ? listId : undefined}
            aria-activedescendant={picker ? optionId(picker.active) : undefined}
            data-testid="chat-input"
          />
          {selfId ? (
            <DictationButton
              key={dictationScope}
              clubId={clubId}
              userId={selfId}
              disabled={offline || sending || takingVoice}
              onActiveChange={setDictating}
              onText={(transcript) => {
                const next = appendDictation(store.getState().text, transcript);
                store.input(next, next.length);
                onTyping();
              }}
            />
          ) : null}
          <button type="submit" className="btn btn-primary chat-send" disabled={!canSend(state) || sending || dictating || takingVoice} aria-label="Send" data-testid="chat-send">
            <Icon name="send" size={18} />
          </button>
        </div>
      )}
      <p className="visually-hidden" role="status" aria-live="polite">
        {picker ? `${picker.candidates.length} to mention. Up and down to choose, Enter to pick.` : ''}
      </p>
    </form>
  );
}
