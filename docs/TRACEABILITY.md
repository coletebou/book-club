# Traceability

Every requirement in v1's design documents and every v1 lesson in the original brief, mapped to the code
that delivers it and the automated test that proves it. Where v2 delivers a requirement
differently (a recorded decision), the row says how and points at the test of the replacement.

Sources: **D** = v1's `2026-02-23-book-club-design.md`; **P** =
`2026-02-23-book-club-implementation.md`; **S** = `2026-03-09-session-summary.md`; **C** =
`2026-03-11-progress-comments-design.md` (and its plan); **L** = the v1 lessons in the original brief;
**G** = v1's git history.

Tests: `e2e:` Playwright specs in `e2e/tests` (real stack, both projects unless marked
`@chromium-only`), quoted by test title; `server:` vitest files in `apps/server/test`; `shared:`,
`epub:`, `web:` unit tests in `packages/shared/src`, `packages/epub/test`, `apps/web/src`.

## v1 lessons (the original brief)

| # | Requirement | Code | Test |
|---|-------------|------|------|
| L1 | Book-wide page totals must not double after a font change (epub.js `locations.generate()` concatenated) | `apps/web/src/reader/epub/pagecount.ts` (counts from scratch per layout signature, D9) | e2e `reader-pages.spec` "a font-size change recomputes the totals once, never doubling, and keeps the passage on screen"; web `pagecount.test` |
| L2 | Page numbers must not restart at every chapter (v1's fallback) | `pagecount.ts` `bookPage` | e2e `reader-pages.spec` "numbers do not restart at chapter boundaries (v1 fallback bug)" |
| L3 | Creating a comment must work: the reader's position is wired to the comment's anchor | `apps/web/src/reader/EpubReader.tsx` `createComment` (anchor from the page on screen or the selection); `apps/server/src/routes/reading.ts` requires a locator | e2e `spoilers.spec` "a comment cannot be written without a position (v1 bug) and lands where it was written"; server `comments.test` |
| L4 | Covers must load (v1: blocked cross-origin by CORP) | one origin (D1); `routes/media.ts` covers with `Cross-Origin-Resource-Policy: same-origin` | e2e `library.spec` "covers load on the library page (same origin, no CORP failure as in v1)"; server `media.test` |
| L5 | Audio must seek: Range requests answered with 206 | `apps/server/src/lib/send.ts` (`Accept-Ranges`, 206, 416, `If-Range`) | e2e `audio.spec` "seeking uses HTTP range requests answered with 206" (`@chromium-only`) and "tracks answer byte-range requests with 206, as iOS Safari asks for them"; server `media.test`; shared `range.test` |
| L6 | Auth-gated media must never be cached as public | `routes/media.ts` (`Cache-Control: private`), `sw.ts` per-edition caches wiped on sign-out (D22, D37) | e2e `security.spec` "book files are only ever privately cacheable"; e2e `auth.spec` "signing out clears the session and the device"; server `media.test` header sweep |
| L7 | Chapter navigation must survive TOC and spine href mismatches | `packages/epub/src/toc.ts` (resolution against the spine, section + offset) | e2e `reader-pages.spec` "chapter navigation lands on the chapter even when TOC and spine paths differ"; epub `edge-cases.test` |
| L8 | A modal must not lose focus on every render (unstable `onClose`) | `apps/web/src/components/Modal.tsx` (`onClose` held in a ref, focus trap) | e2e `a11y.spec` "a dialog keeps the field you type in while live updates re-render the page behind it (v1 modal bug)", "dialogs trap focus and give it back (v1 modal bug)" |
| L9 | Audiobooks must take their metadata from ID3 tags | `apps/server/src/ingest/audio.ts` (music-metadata), `apps/web/src/upload/metadata.ts`; tags music-metadata stops short in (LibriVox's, unsynchronised) read again by `packages/shared/src/media/id3.ts` (D76) | e2e `upload.spec` "a multi-track audiobook fills in title, author and cover from its tags, tracks in filename order"; e2e `carol.spec` "its five tracks are matched to the five staves…" (LibriVox's full titles); server `ingest.test`, `librivox-tags.test`; shared `id3.test`; web `metadata.test` |
| L10 | There must be tests | every package | `pnpm test` (shared, epub, web, server: 1100+ tests) and the 90+ E2E tests, both part of the acceptance run |
| L11 | Deployment must not depend on a fragile private-network path | one container, one origin, bound to 127.0.0.1 (D1, D24); `Dockerfile`, `compose.yaml` | e2e global setup health check against the stack brought up with `docker compose up -d --build --wait` from a fresh clone (the acceptance run) |

## Design document (D, 2026-02-23)

| # | Requirement | Code | Test |
|---|-------------|------|------|
| D1 | Friends sign in with their existing upstream account (no new registration when one exists) | v1 trusted the upstream's shared JWT cookie, which the upstream no longer shares; v2 uses the upstream's sign-in grant (D116): `apps/server/src/auth/upstream.ts` (state, PKCE S256, the exchange), `routes/auth.ts` `GET /api/auth/upstream` and `GET /api/auth/upstream/callback`; in the app on a Home Screen, whose cookies are not the browser's, a one-time code from Settings (`repos/codes.ts`, `POST /api/auth/codes`, `POST /api/auth/code`, D87) | e2e `upstream.spec` "a friend with an upstream account joins by the invite link, without making an account here" and "an upstream friend signed in in Safari gets a code there, and the app on the Home Screen, with cookies of its own, signs in with it once"; server `upstream.test` "continuing with the upstream through its sign-in grant" (the code redeemed with the verifier; a state not this device's, someone else's code, an old or replayed way back, the upstream's refusals, a bad or slow exchange all sign nobody in) and "with the upstream stand-in…" (the whole grant over HTTP), `codes.test` (once, newest only, ten minutes, retired by a new password or signing out everywhere, limits, an upstream friend) |
| D2 | Runs standalone with its own accounts (v2: invite-link sign-up) | `routes/auth.ts` sign-up through an invite | e2e `invites.spec` "a new friend opens the invite link, creates an account and lands in the club" |
| D3 | Copy minimal user info on first access | `auth/external-identity.ts` `upsertUpstreamUser`, from the exchange's `{ id, name, email, emailVerified }` (`auth/upstream.ts` `identityOf`, D116) | server `upstream.test` "signs an upstream account in here, named and addressed as the upstream has it…", "a repeat sign-in is the same person here, with the name and the address the upstream has now", "an address the upstream has not verified is not taken as theirs", and its table of names and addresses ("a name trimmed, to 60 characters", "a name cut to 60 characters, then trimmed", "no name: the name of the address", "an address that is not one"…); e2e `upstream.spec` (name from the upstream, not editable here) |
| D4 | Book: title, author, cover, format, ordered files, uploader | `db/migrations/001_init.sql` (books, editions, edition_files), `repos/books.ts` | server `ingest.test`, `uploads.test` |
| D5 | A book in several clubs (`clubIds`) | one club per book, identical files stored once (D45) | server `uploads.test` "keeps a file uploaded twice once, and keeps it while any book still uses it" |
| D6 | Club: name, description, owner, invite code, members with roles | `repos/clubs.ts`, `routes/clubs.ts` | server `clubs.test`; e2e `pdf-pwa-settings.spec` "the owner renames the club" |
| D7 | Reading progress per member, ebook and audio in one record | one book timeline across formats (D10, D11); `services/progress.ts` | e2e `crossformat.spec` "a reader and a listener see each other on the same club bar, in the same chapter"; server `progress.test` |
| D8 | Comments anchored at a position (CFI / PDF page / track + time) | locators per format (`packages/shared/src/timeline/locators.ts`), `routes/reading.ts` | e2e `formats.spec` "a note made in the PDF appears at the matching place in the EPUB"; shared `locators.test` |
| D9 | Online presence in memory: "currently reading" with position | `apps/server/src/realtime/hub.ts` | e2e `presence.spec` "a friend sees who is online and who is reading, live" |
| D10 | Chunked upload of audiobooks up to about 1 GB | tus resumable uploads (D7); `routes/imports.ts`, `apps/web/src/upload/uploader.ts` | e2e `resumable.spec` "is cut off midway and then finishes without starting over" (1 GiB) |
| D11 | Presigned direct-to-storage uploads | uploads go to the app itself, resumable (D6, D7) | e2e `resumable.spec` (all three tests); server `uploads.test` |
| D12 | After upload the server creates the book record | `ingest/pipeline.ts` `finalizeImport` (idempotent) | server `uploads.test` "finishing again (a retry after a lost answer) answers with the same book" |
| D13 | Folder of tracks sorted by filename, reorderable before confirming | `upload/metadata.ts` (natural order), `UploadModal.tsx` | e2e `upload.spec` "tracks can be reordered before uploading, and play in the chosen order" |
| D14 | EPUB with pagination, font sizing and themes | own engine (D8): `reader/epub/view.ts`, `layout.ts`, `panels.tsx` | e2e `reader-pages.spec` "shows page X of Y…" and "themes change colours without changing pages" |
| D15 | PDF with pdf.js | `apps/web/src/reader/PdfReader.tsx` | e2e `pdf-pwa-settings.spec` "pages, chapters from the outline, percentage and resume"; e2e `touch.spec` "the PDF opens with its first page drawn" |
| D16 | Progress saved on page turn and about every 30 s | `reader/useReadingReport.ts`, `lib/outbox.ts` | e2e `reader-pages.spec` "the same page has the same numbers after a reload"; web `outbox.test`, `useReadingReport.test` |
| D17 | Inline comment markers at anchor positions | `EpubReader.tsx` margin markers and underlines | e2e `spoilers.spec` "a reaction pinned to a passage reaches a friend only as a marker until they get there" |
| D18 | Player: play/pause, skip track, scrubber, speed | `apps/web/src/player/ListenPage.tsx`, `AudioProvider.tsx` | e2e `audio.spec` "speed changes the playback rate, holds across tracks and is remembered", "skip back and forward buttons move by 15 and 30 seconds" |
| D19 | iOS background audio with lock-screen controls (Media Session) | `AudioProvider.tsx` (one app-wide element), `player/useMediaSession.ts`, `player/now-playing.ts` (D190), `player/useNativeQueue.ts` (D181) | e2e `audio.spec` "lock-screen controls (Media Session) play, pause, skip and seek", "the lock screen keeps one player through a chapter change…", "the previous and next chapter buttons go by chapter…"; unit `now-playing.test.ts`, `AudioProvider.test.tsx` "the lock screen and the iOS app’s own queue" |
| D20 | Audio progress saved on pause and periodically | `AudioProvider.tsx` `report` | e2e `audio.spec` "listening resumes at the same place after a reload" |
| D21 | Track list with chapter names | `ListenPage.tsx`, alignment (`packages/shared/src/timeline/align.ts`; staves and cantos number chapters, a hand match held to a match's pace, D77) | e2e `audio.spec` "the track list names chapters and a finished track moves on to the next"; e2e `carol.spec` "its five tracks are matched to the five staves, and a note at the very end is no friend's spoiler", "a match by hand that would hear four tracks in the last stave is refused, naming the track"; server `carol.test` |
| D22 | Dashboard: the club's books | `pages/LibraryPage.tsx` | e2e `library.spec` "each book card shows its formats and where every member is" |
| D23 | Per-book member progress bars | `components/ClubBar.tsx` (compact on cards) | e2e `library.spec` "each book card shows its formats and where every member is" |
| D24 | Active readers marked (green dot) | `components/People.tsx`, `BookCard.tsx` | e2e `library.spec` "a friend reading right now shows on the card"; e2e `presence.spec` |
| D25 | A comment feed per book | `components/Discussion.tsx` on the book page | e2e `spoilers.spec` "a new comment appears live on a friend's screen, gated for them" |
| D26 | Opening a book broadcasts "currently reading" with position | `useReadingReport.ts`, `hub.ts` | e2e `presence.spec` "a friend's marker moves on my screen within two seconds of their page turn" |
| D27 | PWA: manifest, service worker, add to home screen | `apps/web/public/manifest.webmanifest`, `src/sw.ts`; on an iPhone in the browser the library says how to add it (Share, then "Add to Home Screen"; iOS offers no install button), until dismissed: `components/InstallHint.tsx` | e2e `pdf-pwa-settings.spec` "manifest, icons, theme colour and a service worker are in place" and "on an iPhone the library says how to put the club on the Home Screen, until told “Got it”"; web `InstallHint.test` |
| D28 | Cached UI shell (v2 goes further: books offline) | `sw.ts` precache, per-edition caches (D19) | e2e `offline.spec` (all three tests) |
| D29 | Hosting on Cloudflare, a VPS, R2, Atlas | one container with SQLite and files (D1, D5, D6, D24) | e2e suite against `docker compose up -d --build --wait` (the acceptance run) |
| D30 | Rendering with epub.js | replaced by our own engine (D8) | e2e `reader-pages.spec` (all eight tests); web `text.test` (client and server measure the same text) |

## Implementation plan (P)

| # | Requirement | Code | Test |
|---|-------------|------|------|
| P1 | Skip 15 s back and 30 s forward | `ListenPage.tsx`, `AudioProvider.seekBy` | e2e `audio.spec` "skip back and forward buttons move by 15 and 30 seconds" |
| P2 | Previous and next track; finished track moves on | `AudioProvider.tsx` | e2e `audio.spec` "the track list names chapters and a finished track moves on to the next" |
| P3 | Playback speed 0.5× to 3×, any 0.05 step, a default on your profile, each book's own (D195) | `packages/shared/src/audio/rate.ts`, `apps/web/src/player/SpeedControl.tsx`, `speed-memory.ts`, `apps/server/src/routes/listening.ts` | e2e `audio.spec` "speed changes the playback rate, holds across tracks and is remembered", `speed.spec` (stepper, pointer and keyboard presets, per-book on every device, the default); unit `rate.test.ts`, `speed-memory.test.ts`, `SpeedControl.test.tsx`, server `playback.test.ts`, mobile `NativeAudioEngine.test.ts` |
| P4 | EPUB tap and swipe paging | `reader/epub/view.ts` (pointer events, D43), `reader/tap-zones.ts` (D366) | e2e `touch.spec` "a tap at the right edge of the page turns it…" and "a swipe turns the page, and the next tap still works" (`@chromium-only`); web `tap-zones.test` |
| P5 | PDF paging by buttons, taps and swipes; the page is restored | `PdfReader.tsx`, `reader/tap-zones.ts` (D366) | e2e `touch.spec` "the PDF opens with its first page drawn…" (tap paging); e2e `pdf-pwa-settings.spec` "…and resume" |
| P6 | PDF zoom (v1 commit dc1bb3f) | `PdfReader.tsx` zoom controls | e2e `pdf-pwa-settings.spec` "zooms in and out, and pages turn at the page size" |
| P7 | The note button captures the position on screen | `EpubReader.tsx` `add-note` | e2e `spoilers.spec` "a comment cannot be written without a position (v1 bug)…" |
| P8 | Note popover: author, text, time | `reader/panels.tsx` `MarkerSheet` (with `formatWhen`) | e2e `moments.spec` "\"Go to passage\" from the discussion opens the book at the note"; shared `format.test` `formatWhen` |
| P9 | Notes on the audio scrubber | `ListenPage.tsx` scrub marks | e2e `crossformat.spec` "a note written in the EPUB is heard at the matching moment of the audiobook, and back" |
| P10 | Tap a member to see their position | `ClubBar.tsx` marker tooltip (tap pins it; hover and focus a tap sends are ignored) | e2e `clubbar.spec` "tapping a friend's marker says who it is and where, and tapping again closes it" (real touch in WebKit); web `ClubBar.test` "a tap opens the tip and a second tap closes it" |
| P11 | Share the invite from the dashboard | `components/InviteButton.tsx` on the library (any member, D40) | e2e `invites.spec` "the owner shares the invite link from the library"; server `clubs.test` |
| P12 | `/join/:code` | `pages/JoinPage.tsx`, `routes/clubs.ts` | e2e `invites.spec` "someone already signed in joins with one tap" |
| P13 | Upload progress bar | `UploadModal.tsx` | e2e `resumable.spec` (reads the progress bar's sent bytes) |
| P14 | Mobile first: 44 px controls, safe areas | `styles/*.css` (`--tap`, `env(safe-area-inset-*)`), club bar 26 px targets (D31) | e2e `a11y.spec` (axe, including target size), Lighthouse mobile accessibility in the acceptance run |

## Session summary (S, 2026-03-09)

| # | Requirement | Code | Test |
|---|-------------|------|------|
| S1 | Covers load (CORP) | see L4 | e2e `library.spec` "covers load on the library page…" |
| S2 | Range forwarding for audio | see L5 | e2e `audio.spec` 206 tests |
| S3 | Covers cached privately | see L6 | e2e `security.spec` "book files are only ever privately cacheable" |
| S4 | Modal focus fix | see L8 | e2e `a11y.spec` "dialogs trap focus and give it back (v1 modal bug)" |
| S5 | TOC and spine mismatch | see L7 | e2e `reader-pages.spec` "chapter navigation lands on the chapter…" |
| S6 | `mobile-web-app-capable` meta, not the deprecated one | `apps/web/index.html` | e2e `pdf-pwa-settings.spec` "manifest, icons, theme colour and a service worker are in place" |
| S7 | One-step upload: drop, detect type, extract title, author, cover; editable | `UploadModal.tsx`, `upload/metadata.ts` | e2e `upload.spec` "an EPUB fills in its own title, author and cover", "a PDF fills in title and author…", "a file that is not a book is refused…" |
| S8 | A reusable modal: escape, backdrop, scroll lock | `components/Modal.tsx` | e2e `a11y.spec` dialogs test |
| S9 | Illuminated-manuscript look (D117): parchment, ink, a sanguine accent, two themes | `styles/base.css`, `styles/fonts.css` design tokens | e2e `a11y.spec` (contrast checked by axe on every page), `pdf-pwa-settings.spec` "manifest, icons, theme colour…" |
| S10 | Book-wide page numbers (the known issue) | see L1, L2 | e2e `reader-pages.spec` |
| S11 | ID3 tags (the known issue) | see L9 | e2e `upload.spec` multi-track test |
| S12 | Tests (the known issue) | see L10 | `pnpm test`, E2E |

## Progress, comments and reactions (C, 2026-03-11)

| # | Requirement | Code | Test |
|---|-------------|------|------|
| C1 | "Page 47 / 312" book-wide | `pagecount.ts`, `EpubReader.tsx` footer | e2e `reader-pages.spec` "shows page X of Y, the page within the chapter and the percentage" |
| C2 | The page within the chapter | same; chapters are the contents entries that start chapters (`packages/shared/src/timeline/contents.ts`, D77) | same test; e2e `carol.spec` "its staves are its chapters: … the page in the stave past its picture"; web `pagecount.test` "counts no chapter from an entry that starts none" |
| C3 | The percentage | same | same test |
| C4 | Generated once; no doubling after a font change | see L1 | e2e `reader-pages.spec` font-size test |
| C5 | A club progress bar in the reader, live over the WebSocket | `ClubBar.tsx` in the reader, `realtime.ts` | e2e `presence.spec` "a friend's marker moves on my screen within two seconds…" |
| C6 | Tooltip: name, percentage, comment count | `ClubBar.tsx` tip | web `ClubBar.test` "counts each friend's notes in their tip"; e2e `clubbar.spec` (name and chapter on a tap) |
| C7 | Member colours from an 8-colour palette | per-club colour slots (D32) | server `colors.test` "gives everyone in a club of up to eight a colour of their own" |
| C8 | Your own marker larger with a white outline | `styles/app.css` `.club-bar-dot.is-self` | web `ClubBar.test` (self marker class) |
| C9 | A compact bar on each library card | `BookCard.tsx` | e2e `library.spec` "each book card shows its formats and where every member is" |
| C10 | Names on hover on the card dots | `ClubBar.tsx` compact dots' `title` | web `ClubBar.test` |
| C11 | Presence carries the percentage | `ReadingState.t`, `label` | e2e `crossformat.spec` "a reader and a listener see each other…" (reads `data-t`) |
| C12 | Six reactions: 😱 😢 😡 😂 ❤️ 🤯 | `packages/shared/src/constants.ts` `REACTIONS` | shared `format.test` (constants); server `comments.test` |
| C13 | A comment is text, a reaction, or both | `CreateCommentBodySchema`, migration CHECK | server `comments.test`; e2e `moderation.spec` "a reaction straight from a selected passage, without words" |
| C14 | A reaction picker in the note form | `panels.tsx` `NoteComposer` | e2e `spoilers.spec` "a reaction pinned to a passage…" (picks 😱) |
| C15 | Markers show grouped reactions | margin markers and club bar groups (D31) | web `ClubBar.test` (groups); e2e `formats.spec` (😂 marker) |
| C16 | The reaction shown in the popover | `MarkerSheet` | e2e `spoilers.spec` "a reaction without words is a spoiler-free marker on the club bar" |
| C17 | Reactions are spoiler-free sentiment markers | server gating (D12, D13): `services/gating.ts` | e2e `spoilers.spec` (all six tests); server `comments.test`, `realtime.test`; e2e `notes-further.spec` (a note written from further on waits, or is only about its passage; one made in another format says it opens a little further on, and opens; D78) |
| C18 | The comment-creation bug fixed | see L3 | e2e `spoilers.spec` "a comment cannot be written without a position…" |
| C19 | An `auth.me` endpoint | `routes/auth.ts` `GET /api/me` | server `auth.test` |

## From v1's history (G)

| # | Requirement | Code | Test |
|---|-------------|------|------|
| G1 | Books cached on first open, with offline badges (3e2ddb2) | `EpubReader.tsx`, `PdfReader.tsx` keep books; next track kept while listening; `offline-toggle` on the book page | e2e `offline.spec` "a cached book opens and pages turn with no network…" and "a PDF read once is kept on the device…"; e2e `formats.spec` "audio saved for offline plays and seeks with no network" |
| G2 | A reader error boundary (71ed42a) | `components/ErrorBoundary.tsx` around every route | web `ErrorBoundary.test` |
| G3 | SPA routing on the server (71ed42a) | `routes/static.ts` falls back to `index.html` | server `static.test` |
| G4 | Book content runs no script (311dc42) | sanitiser (`packages/epub/src/normalize.ts`), served types (D39), CSP, sandbox (D27) | e2e `security.spec` "book content cannot run script: sections carry a CSP with no script source"; epub `edge-cases.test`; server `media.test` |

## Stretch items from the brief (X)

Beyond the v1 requirements: what the brief's stretch list asked for, as it is built.

| # | Requirement | Code | Test |
|---|-------------|------|------|
| X1 | Sentence-level sync by forced alignment, a listener's position mapped to the exact sentence and back, highlight-as-you-listen, error measured on the reference pair (docs/ALIGNMENT.md) | `packages/shared/src/timeline/forced.ts`, `text/words.ts`; `apps/server/src/services/readalong.ts`, `routes/readalong.ts`; `tools/align/`; `apps/web/src/player/ReadAlong.tsx`, `reader/EpubReader.tsx` (narrated sentence, following) | shared `forced.test`, `words.test`; server `readalong.test`; web `readalong.test`; e2e `readalong.spec` (both tests, both browsers); measurement `docs/alignment/spotcheck-librivox-alice.json` |
| X2 | Notifications: when a friend reaches a passage you commented on, or replies to you, batched per friend per chapter so a whole chapter caught up at once says so once, not note by note (D145) | `apps/server/src/services/notifications.ts`, `routes/notifications.ts`, migrations 004, 013; `apps/web/src/components/Notifications.tsx` | server `replies.test` ("tells the note's author and the others in the conversation, live…", "tells a note's author when a friend gets to it, once per friend", "marks notifications read…", "notifications from a club you left are not shown"); server `notifications-batch.test` (one sweep opening three notes makes one notification pushed once; reading it frees the chapter for a fresh one; different chapters never batch); e2e `replies.spec` (both tests); e2e `media-notes.spec` (the batched "got to 2 of your notes") |
| X3 | Replies and threads on comments; highlights with notes (a note can quote the passage it is on, D13); a reply may be media-only, with no words (D140) | `routes/reading.ts` `POST /api/comments/:id/replies`, `repos/comments.ts`, `services/gating.ts`; `apps/web/src/components/Thread.tsx`, `lib/threads.ts` | server `replies.test`; server `note-media.test` "a reply may be media-only, with no words at all"; web `threads.test`; e2e `replies.spec` "a friend answers a note…"; e2e `spoilers.spec` (quoted passages); e2e `media-notes.spec` (a text reply to a voice note) |
| X4 | Performance: a very long EPUB (War and Peace) opens quickly at a saved position, measured and improved (docs/PERFORMANCE.md) | `apps/web/src/reader/epub/pagecount.ts` (time-sliced counting), `EpubReader.tsx` (the saved page first) | `e2e/perf/long-book.spec.ts` (results in `docs/perf/`); web `pagecount.test` |
| X5 | A deploy kit: single-host Docker deployment with TLS, backups and a restore drill, documented and tested locally (docs/DEPLOY.md) | `deploy/compose.yaml`, `deploy/Caddyfile`, `deploy/.env.example`; `apps/server/src/cli/backup.ts` | `scripts/deploy-drill.sh` (HTTPS, Secure cookie, WebSocket, upload, backup, delete everything, restore, byte-identical file); server `cli.test` (backup and restore) |
| X6 | An upstream-identity adapter tested against a fake JWT issuer that mimics v1's upstream cookie flow | The upstream stopped sharing that cookie, so the adapter is the upstream's sign-in grant, tested against a stand-in for the grant (D116): `tools/fake-upstream/server.mjs` (start, its own sign-in form and session, single-use codes bound to their challenge, the exchange; callbacks by the name the browser came by); `apps/server/src/auth/upstream.ts`, `routes/auth.ts` `GET /api/auth/upstream` and `/callback`; `apps/web/src/components/Form.tsx` `UpstreamSignIn`; `compose.yaml` service `upstream` | e2e `upstream.spec` (all four tests, both browsers: joining by invite through the upstream; signing out and back in through the upstream with no form; a deactivated account, a forged way back, someone else's code and a replayed way back refused; a sign-in code for the app on the Home Screen); server `upstream.test` "with the upstream stand-in…" (eight tests over HTTP), "continuing with the upstream through its sign-in grant" (against a stand-in exchange) and "the sign-in grant’s edges" |
| X7 | Something more for reading together: the club's next stop, how far to read before talking it over, and by when (D53) | `packages/shared/src/timeline/meeting.ts` (stops, chapters to go, time to go, days); `apps/server/src/repos/meetings.ts`, `routes/books.ts` `PUT/DELETE /api/books/:id/meeting`, migration 006; `apps/web/src/components/Meeting.tsx`, `ClubBar.tsx` (the flag), the greeting in `reader/EpubReader.tsx`, `reader/PdfReader.tsx` and `player/ListenPage.tsx` (arriving by listening, not by a jump: `player/arrival.ts`, D55) | e2e `meeting.spec` (all three tests, both browsers: set by one friend and seen live by another with who is there and how far; the greeting on the EPUB's page turn past it; the same greeting turning the PDF's page and listening past it); server `meetings.test`; shared `meeting.test`; web `Meeting.test`, `arrival.test` |

## Cal (Callimachus): native AI assistant (2026-10-28 brief, D160-D169)

| # | Requirement | Code | Test |
|---|-------------|------|------|
| CAL1 | A native AI assistant, text and voice, any question about anything, named Callimachus/Cal | `apps/server/src/cal/anthropic.ts`, `voice/pipeline.ts` (D160) | server `anthropic.test`; e2e `cal.spec` "answers a question about Alice…" |
| CAL2 | Every club book's text indexed automatically after ingest (EPUB, PDF, audiobook transcripts where they exist) | `apps/server/src/cal/extract.ts`, `indexer.ts`, hooked into `ingest/pipeline.ts` and `services/readalong.ts` (D164, D165) | server `search.test` "indexes an uploaded EPUB into cal_chunks automatically" |
| CAL3 | Cal's shelf: upload or paste a URL for other material, SSRF-safe, size-limited | `apps/server/src/cal/shelf.ts`, `shelf-extract.ts`, `safe-fetch.ts` (D163) | server `safe-fetch.test`, `safe-fetch-rebinding.test` (a name resolving to loopback is refused before connecting), `shelf-extract.test` |
| CAL4 | Hybrid (BM25 + vector) search, measured at scale, sqlite-vec only if measurements demand it | `apps/server/src/cal/search.ts`, `vector-math.ts`, `vector-search.ts`; `packages/shared/src/cal/rrf.ts`, `chunker.ts` (D161) | shared `rrf.test`, `chunker.test`; server `vector-math.test`; `apps/server/scripts/cal-bench.ts` (numbers: D161) |
| CAL5 | Pluggable embeddings (OpenAI default, Gemini alternative, deterministic fake for tests); retries, cost logged | `apps/server/src/cal/embeddings/` | server `fake.test`; `cal-embeddings-outbound.test` (`openai.ts`/`gemini.ts` against a local server that stalls, refuses or answers nonsense, and what the shelf then shows and logs); `openai.ts`/`gemini.ts` exercised by the gated real smoke test (none written yet — see "Not yet covered" below) |
| VO22 | Only the owner and current club member can read a saved Cal conversation. The browser fetches it without falling back to an older cached copy. | `apps/server/src/routes/cal.ts`, `apps/web/src/sw.ts` (D166) | server `cal-history-membership.test` reads a stored quote then removes the member. Browser `cal-history-membership.spec` checks old snapshots of both URL spellings. |
| VO23 | Sharing one's own saved Cal conversation requires current club membership. Its owner can still rename, unshare or delete it. | `apps/server/src/routes/cal.ts` (D166) | server `cal-history-membership.test` shares as a member, then verifies that a removed member's combined rename and share request is refused without a write |
| CAL6 | Spoiler-safe by default, configurable (whole series, a standing setting chosen only in Cal's settings since D183, no longer per question); friends' notes never given to Cal past the asker's place | `apps/server/src/cal/gating.ts` (`CalGate`); `services/gating.ts`'s `Gate.readSpans` (new, additive) (D162); `apps/web/src/cal/CalSettings.tsx` (D176, D183) | server `search.test` "a chunk is only returned…", "a series book…"; `tools.test` "get_passage refuses a passage of the club’s own book the asker has not read, and leaves out neighbours past their place"; `cal-threads.test` "the spoiler scope is the standing setting for every message…"; e2e `cal.spec` "a reader early in the book gets no citation or text… with the whole-series setting on" |
| CAL7 | Tool use: search_library, get_passage, whats_my_place, web_search; citations with tap-to-open links | `apps/server/src/cal/tools.ts`, `anthropic.ts` (citation building); `apps/web/src/cal/CalPanel.tsx` (citation links to `/books/:id/read?at=`, the reader's existing `?at=` jump) | server `tools.test`, `anthropic.test`; e2e `cal.spec` "…citation opens the place" |
| CAL8 | Streaming chat, prompt caching on system/tools, conversations stored per user, private by default | `apps/server/src/cal/anthropic.ts`, `routes/cal.ts` (SSE), `cal/store.ts` (D166) | server `anthropic.test`; e2e `cal.spec` |
| VO21 | Cal reports an interrupted text reply and lets the member refresh saved history or ask another question. A conversation accepts one pending typed or spoken turn at a time. Typed replies have a deadline and stop at server shutdown. The composer keeps a refused typed question and refreshes saved messages after a successful follow-up. | `apps/web/src/cal/text-reply.ts`, `cal/CalPanel.tsx`, `apps/server/src/cal/reply-lifetime.ts` (D183, D344) | e2e `cal-interrupted-reply.spec` exercises dropped streams, draft recovery and the open history. Server `cal-threads.test.ts` and `cal-voice-turns.test.ts` verify turn order and other-thread access. Typed HTTP tests hold a model through expiry and actual shutdown, and `cal/search.test.ts` verifies a cancelled embedding cannot resume database work. |
| CAL9 | Voice: STT -> Claude -> TTS, pluggable providers, measured, barge-in, push-to-talk/hands-free, ducks the audiobook | `apps/server/src/cal/voice/`, `routes/cal-voice.ts`; `apps/web/src/cal/useCalVoice.ts` (D167, D169); streamed, sentence-by-sentence speech: `cal/voice/speech-splitter.ts`, `streamed-speech.ts`, `pipeline.ts` (D354); opt-in fast mode for a spoken turn, `fastModeFor` in `cal/anthropic.ts`, and the local wait cue and the audiobook's one hold across a turn, `useCalVoice.ts`, `oneMoment.ts` and `packages/shared/src/cal/one-moment.ts` (D355); deadlines, one retry, a named second provider and what the listener is told when a speech call fails, `cal/voice/errors.ts`, `provider-call.ts`, `resilient.ts`, `index.ts` (`speechFallbackFor`), `routes/cal-voice.ts`, `routes/dictation.ts` (D358) | `apps/server/scripts/cal-voice-bench.ts` (numbers: D167); server `narrator-voice.test` runs whole turns over `/ws/cal/voice` (start, audio, end, then `speakingStart`, the reply's audio and `speakingEnd`) with the stand-in STT, model and TTS (D223); web `useCalVoice.test` (clips play in order, barge-in, old-server fallback); server `speech-splitter.test`, `cal-voice-stream.test` (first audio before the model finishes, whole clips in order, spoken text equals the stored reply, barge-in and revoked consent start no further clip, today's messages for a client that did not ask); server `anthropic.test` and `cal-voice-stream.test` (fast mode only when asked, at twice the logged price, standard speed after a rate limit), web `useCalVoice.test` (the cue two seconds after the transcript, faded by the first clip, none after a barge-in or an error; one audiobook hold from the question to the end of the reply), `oneMoment.test` and shared `one-moment.test` (the one recording); latency harness `e2e/perf/cal-voice-latency.mts`; turn bench `apps/server/scripts/cal-turn-bench.ts`; server `cal-voice-providers.test` (both providers against recorded responses), `cal-voice-tts-cache.test` (a sentence cut off by a barge-in is never cached), `cal-voice-resilience.test`, `cal-voice-fallback.test`, `cal-voice-wiring.test` and `cal-voice-errors.test` (D358: deadlines, retry, second provider, the policy and consent naming it, the words the listener gets), and `cal-voice-cap-resilience.test` (D357 with D358: a sentence waiting for its retry or second provider is spoken once when the cap is reached, the hand-off line has the same deadline, retry, second provider and access check, and the closed speaker is no provider's wait), `dictation.test` (a stalled first provider reaches the second), `cal-consent.test` (a version-2 grant is not carried over to a named second speech provider), and in the voice tests the re-check before each retry or second provider, a provider that stalled once in a turn not waited for again, one clock for the first audio and a budget that covers the retry; a bound on one spoken turn, `CAL_VOICE_MAX_OUTPUT_TOKENS` and `CAL_VOICE_MAX_SPOKEN_CHARS`, with a spoken hand-off line when a cap cuts a reply: `cal/voice/spoken-cap.ts`, `streamed-speech.ts`, `pipeline.ts`, `runChatTurn`'s `maxRoundTokens` (D357); server `spoken-cap.test`, `speech-splitter.test`, `cal-voice-stream.test`, `anthropic.test` and `mantle.test` (the caps, the whole-sentence cut at `max_tokens`, one line, the full reply stored and shown, the cut in `turnDone`); connecting, closes, refusals, one meaning per button, the audiobook, a leaving client and a hidden tab (D363): web `useCalVoice.friction.test`, `CalPanel.test`, `cal-css.test`, `AudioProvider.test`, server `cal-voice-turns.test` and `cal-voice-errors.test`; Cal's words readable while his voice reads them, an error that lets the sentence being said finish, and one glyph for Talk to Cal (D364): server `cal-voice-stream.test` (the text on each `clipStart`), web `useCalVoice.words.test`, `CalPanel.test`, `ListeningActions.test` and `cal-css.test`, and for the player's two Ask Cal buttons `e2e/tests/player-launcher.spec.ts`; the listening level beside "Listening…" in hands-free mode, read from the end-of-speech watcher's own analyser, throttled, reduced-motion aware and hidden from screen readers (D374): web `speech-end.test`, `listen-level.test`, `useCalVoice.listen-level.test`, `ListeningLevel.test`, `CalPanel.test` and `cal-css.test`; a real microphone in a browser is still not covered (the browser tests use a fake microphone) |
| CAL10 | Graceful when no key is set | `routes/cal.ts` `requireCal`/`calEnabled`; `apps/web/src/cal/CalLauncher.tsx` (hidden, not just disabled) | manual: `ANTHROPIC_API_KEY` unset -> `/api/clubs/:id/cal/status` returns `enabled:false`, every other Cal route 404s |
| CAL11 | Rate limits and a per-club monthly spend cap | `apps/server/src/cal/store.ts` (`cal_cost_log`, `monthSpend`), `routes/cal.ts`, `routes/cal-voice.ts` (D168, D176) | server `limits.test` (a club's cap, and the instance's across every club), `cal-threads.test` (a typed question refused at either cap), `dictation.test` (the per-member limit and both caps), `chat-cal.test` and `car-cal.test`; behaviour under load is not covered (see "Not yet covered") |
| CAL12 | Threads: a new chat with Cal keeps every earlier one, each its own conversation, listed most recent first with titles from the first question and when; private, per user per club | `apps/server/src/routes/cal.ts`, `cal/store.ts` (`conversationsForUser`, `threadTitle`), `cal/voice/pipeline.ts`; `apps/web/src/cal/CalPanel.tsx` (`ThreadList`, header "Your chats" and "New chat") (D183) | server `cal-threads.test`; web `CalPanel.test`; e2e `cal.spec` "threads (D183)…" (both browsers) |
| VO20 | Ask Cal on a book route opens for the book's club once it is known, even when Home already loaded a different club | `apps/web/src/cal/CalLauncher.tsx` (D170) | e2e `cal.spec` holds the book lookup after opening it from Home, then sends in the book's club (both browsers) |
| CAL13 | Cal answers an audiobook's listeners in its narrator's voice: (a) the narration's own ElevenLabs voice, (c) a clone only with recorded consent, else (b) a voice designed from a description, never cloned from the recording; speed matched to the narrator's measured pace, the listener's own speed on the device; spoken replies cached | migration 026 (`narrator_voices`); `apps/server/src/cal/voice/narrator.ts`, `pitch.ts`, `tts-cache.ts`, `elevenlabs.ts` (`ElevenLabsVoiceDesign`, `DESIGN_FIELDS`), `pipeline.ts` (`replyVoiceFor`), `routes/cal-voice.ts`; `cli/narrator-voice.ts`; `apps/web/src/cal/useCalVoice.ts`, `CalPanel.tsx` (`replyVoiceLine`) (D223) | server `narrator-voice.test` (voice order, consent at table/resolver/command, pace, pitch, speed, request bodies with no reference audio, cache, WebSocket voice turns, `design` end to end); web `useCalVoice.test` "plays a reply in the narrator's voice at the rate…"; web `CalPanel.test` "saying whose voice Cal answers in" |
| CAL14 | How each Cal voice turn ended is counted where the instance admin can read it after a deploy has replaced the logs: answered, silent, stopped, interrupted, or failed with the stage (speech to text, text to speech, other), an error class and the provider; kept 90 days to the hour, with no member, club, conversation or words | migration 041 (`cal_voice_outcomes`); `apps/server/src/cal/voice/outcomes.ts` (`voiceRecorder`, `voiceTurnRecorder`, `voiceOutcomeReport`), `routes/cal-voice.ts`, `routes/dictation.ts`, `routes/car-cal.ts`, `routes/admin-cal.ts` (`POST /api/admin/cal-backend/voice-outcomes`); `apps/web/src/pages/CalBackendPage.tsx` ("Voice turns"); queries: docs/DEPLOY.md (D360) | server `cal-voice-outcomes.test` (every outcome, each error class, the stage and who is blamed, the columns kept and no words, the time to the hour, ninety-day retention and its hourly throttle, a row that cannot be written, the admin-only report with 7- and 30-day windows, dictation through D358's retry) and `car-cal-outcomes.test` (every way a car request ends); web `CalBackendPage.test` |
| CAL15 | Ask Cal is never a floating button over the player: the player's header holds it from 501px wide, a portrait phone's player (500px and under) lists it among its tools, never both; Cal's panel keeps one height through a voice turn; a failed load of the panel's code offers Try again, keeps the keyboard on that button through the retry, and asks for the code afresh each time (also when Cal is closed and opened again) | `apps/web/src/cal/CalLauncher.tsx` (`CalHost`, `NARROW_PLAYER_PX`), `apps/web/src/player/ListenPage.tsx`, `apps/web/src/cal/cal.css` (D365) | web `cal/CalHost.test` (a load that fails twice then opens: three asks, focus stays on the button, a reopen after a failure asks again), `cal/CalLauncher.test` (no floating button on the player or the reader, one on the book page), `cal/cal-css.test` (the panel's height); e2e `player-launcher.spec` "Ask Cal is in the player header from 501px wide and among its tools at 500px and under", `cal-consent.spec` "a failed Cal download leaves the library usable and can recover after reopening", `player-chapters.spec` "the full player chapter list opens at the chapter in use" |

CAL5/CAL9's real-provider smoke test: `apps/server/src/cal/real-provider.smoke.test.ts`
(`describe.skipIf` without both `OPENAI_API_KEY` and `ANTHROPIC_API_KEY`) indexes a short chapter
with real OpenAI embeddings and asks the real Claude API a question about it.

**Not yet covered this pass** (time-boxed; flagged rather than silently skipped): a real-provider
voice test (`apps/server/scripts/cal-voice-bench.ts` measures real-provider latency, but is a script,
not a vitest/Playwright-gated test; the voice round trip itself is covered by e2e `cal-voice.spec`,
which drives Chromium's fake microphone against the stand-in providers, and by server `cal-voice-*.test`); `cal_cost_log`/rate-limit behaviour under
load; the reader's "ask Cal about this passage" on a text selection (Cal is reachable from the
reader via the global launcher, D160, but not yet wired to a selection shortcut — a deliberate
scope cut to avoid destabilising `EpubReader.tsx`'s existing selection and comment-composer flow
under time pressure); "share to club chat" (D166, scoped out, not half-built).
| X8 | Media notes: a note or reply carries a voice recording, 1-4 photos, or a short video, gated like any note's words (D140-D144); images stripped of EXIF, voice and video made web-safe with ffmpeg when the deploy has it (D141); a voice note's transcript from the same recogniser audiobooks use, shown under its player (D79, D143); a voice note whose recording could not be prepared says why to its writer and can be tried again, a bounded number of times, from the stored original (D359); offline media is explicitly refused, not queued (D146); deleting a note deletes its media (D147) | `packages/shared/src/api/schemas.ts` (`NoteMediaKindSchema`, `NoteMediaViewSchema`, `HiddenNoteMediaSchema`); migration 013 (`comment_media`); `apps/server/src/services/note-media.ts`, `note-media-cleanup.ts`; `routes/note-media.ts`, `routes/media.ts`, `routes/reading.ts` (`POST /api/notes-media/:mediaId/retry`) (`/media/notes/:id/file`, `/poster`); `repos/comment-media.ts`; `services/gating.ts` (`noteMediaView`); `apps/web/src/components/VoiceRecorder.tsx`, `NoteMediaComposer.tsx`, `NoteMediaView.tsx`; `lib/media-capture.ts`; `player/pauseWhile.ts` | server `note-media.test` (upload and content-sniff validation for each kind, attach/claim races, spoiler gating of media bytes including Range, delete cascades to media); server `note-transcode-retry.test` (failure class to the writer only, retry from the original, three tries, two tries pressed together, a writer who left the club, the private cap on a heal, the real audio type a recording is served under, private and reply notes); server `note-voice-hardening.test` (a note's playback copy carries chat voice's whitelists, metadata and chapter strip and output bound; a recording that lies about or lacks its length is refused past five minutes, on upload and on retry, keeping no blob or row); server `note-video-hardening.test` (a video note's probe and encode take only the containers a phone makes, so an ID3-tagged concat playlist is refused; the first picture and sound only, metadata and chapters stripped, output bounded then measured against the two-minute cap); web `media-capture.test`, `NoteMediaView.test`, `VoiceRecorder.test` (a take the browser ends early keeps its audio and says so); e2e `media-notes.spec` (Ana leaves a voice note and a photo note; Ben sees only markers; Ben reaches the place; Ana is notified; Ben plays the voice note and replies; Ana is notified and sees it — both browser projects, a fake microphone in Chromium, a stubbed recorder in WebKit) |

## Live chat, voice channels and listening together (2026-10-28 round, D150-D159)

Cole's goal (2026-10-28): "live chat capabilities both live text chat and also live
voice channels. you should be able to listen to ebooks together in realtime and also talk and say
something while listening together with optional autopause on interruption." Migration 015.

| # | Requirement | Code | Test |
|---|-------------|------|------|
| LV1 | Live text chat per club, with history, edits, deletes of your own messages, reactions, replies/quotes and links | migration 015 `chat_messages`/`chat_reactions`/`chat_reads`; `apps/server/src/repos/chat.ts`, `services/chat.ts`, `routes/chat.ts`; `apps/web/src/live/ChatPanel.tsx`, `live/ChatPage.tsx`, `lib/api.ts`/`lib/queries.ts` chat helpers | server `chat.test` ("posts, lists newest-first, edits and deletes…", "retries the same clientId…", "reacts and un-reacts…") |
| LV2 | Typing indicators, unread counts and a badge | `ClientMessage`/`ServerMessage` `chat:typing` (`realtime/hub.ts` `chatTyping`); `chat_reads`, `unreadChatCount`; `apps/web/src/lib/realtime.ts` `useChatTyping`, `apps/web/src/pages/LibraryPage.tsx` chat badge | server `chat.test` "an unread count counts the club chat…"; web unit coverage of the realtime store (`realtime.test.ts`, existing suite, extended message-type map) |
| LV3 | @-mentions that notify via `services/notifications.ts` (so the parallel iOS push work picks them up) | `services/chat.ts` `notifyMentions` (read by chat-core's `findMentions` since D201); `services/notifications.ts` `createMentionNotifications`, `kind: 'mention'` (D152) | server `chat.test` "@-mentions a member and notifies them, never the writer…" |
| LV4 | Spoiler fence: "spoiler up to your current chapter", gated server-side like notes, default suggestion when ahead (D150) | `services/chat.ts` `gatedPlace`/`toChatView` (reuses `services/gating.ts` `Gate`); `apps/web/src/live/ChatPanel.tsx` (the toggle, defaulted from the club's own progress) | server `chat.test` "hides a spoiler-fenced message until the reader reaches that place…" |
| LV5 | Voice channels: join/leave, mute, deafen, push-to-talk, speaking indicators, shown in presence | `services/livekit.ts`, `routes/livekit.ts`, `routes/livekit-webhook.ts`; hub.ts `voiceJoin`/`voiceLeave`/`voiceSelf`/`voiceAnnounce` (D153-D154); `apps/web/src/live/livekit.ts`, `live/voiceStore.ts`, `live/VoiceBar.tsx` | server `livekit.test` (token minting, membership, ad hoc rooms, disabled when unset) |
| LV6 | Listening together: one shared playback state, drift-corrected, join/leave mid-way, play/pause/seek/rate, settings | `realtime/party.ts` `PartyManager`; `packages/shared/src/live/party.ts` (`projectPosition`, `driftCorrection`); `routes/party.ts`; `apps/web/src/live/PartyBar.tsx` | shared `party.test.ts`; server `party.test` (start/join/control/leave, host-only controls) |
| LV7 | Join-ahead spoiler warning; listening in a party saves your place like listening alone (D157) | `apps/web/src/live/PartyBar.tsx` `join` (client-side warning via `tOf`/`chapterLabel`); D157 (no server change: the existing `AudioProvider` progress pipeline is unmodified) | documented in D157; exercised by the e2e party spec's normal progress assertions |
| LV8 | Auto-pause on interruption, optional per party, with sensitivity, auto-resume and rewind (D158) | `packages/shared/src/live/autopause.ts` `AutoPauseEngine`; `realtime/party.ts` `speaking`/`tick` | shared `autopause.test.ts` (fake speaker events, fake clock); server `party.test` "pauses for everyone on an interruption and resumes after quiet…" |
| LV9 | LiveKit deployment kit: compose service, generated config, demo stack, nginx, documented ports | `deploy/compose.yaml` `livekit` service, `deploy/livekit/`, `deploy/nginx/rtc.books.example.org.conf`; `compose.yaml` dev `livekit` service; `docs/DEPLOY.md` "Voice and listening together" (D159) | `scripts/dev-livekit.sh` (manual); e2e party/voice specs run against it on a development host |

## Chat: replies, mentions, images and agents (2026-11-05 round, D200-D205)

Cole's request (2026-11-05): "the ability in the general chat to tag with @cal and @Lux and if anyone
tags you they should be able to request features or changes to book-club right there in the chat.
Need to support reply threading and images in chat as well. And tagging other users." Migration 022.

| # | Requirement | Code | Test |
|---|---|---|---|
| CS1 | Reply to a message from its menu; the reply quotes it in its bubble | `routes/chat.ts` (parent checks, its channel, `thread_id`), migration 022, `services/chat.ts` `ChatViews`/`toChatQuote`; `apps/web/src/live/ChatMessageItem.tsx`, `ChatComposer.tsx` (the reply bar), `ChatMessageText.tsx` `ChatQuote` (D200) | server `chat-threads.test` "a reply joins its parent’s thread…", "keeps a reply in the channel…", "refuses a reply…"; web `ChatPanel.test` "answers a message from its menu…"; e2e `chat-threads.spec` "a friend answers a message from its menu…" |
| CS2 | A quote is gated exactly as the message it quotes | `services/chat.ts` `toChatQuote` (the parent's own fence, D150's `Gate`); `apps/web/src/lib/chat-model.ts` `quoteOf`/`requote` | server `chat-threads.test` "gates a quote exactly as the message it quotes…"; web `ChatPanel.test` "shows only where a gated parent opens…"; e2e `chat-threads.spec` "a quote is gated exactly as the message it quotes…" |
| CS3 | A tap on a quote goes to it; a thread on its own; "N replies"; earlier messages | `ChatPanel.tsx` (`jumpTo`, the thread view, `useListScroll`), `GET /api/chat/:id/thread`, `lib/queries.ts` `useChatThread`/`loadOlderChat`; chat-core `messages.ts` (`upsertMessage`, `removeMessage`, `refreshNewest`, `threadOf`) | chat-core `messages.test`; web `chat-cache.test`, `ChatPanel.test` "opens the thread on its own…", "opens a thread from its root’s reply count"; server `chat-threads.test` "keeps a deleted root as a placeholder…", "pushes a reply’s delete with its thread…"; e2e `chat-threads.spec` |
| CS4 | `@` autocomplete of club members in the composer | chat-core `mentions.ts` (`mentionQueryAt`, `rankMentionCandidates`, `mentionTokenFor`, `applyMention`), `composer.ts`; `apps/web/src/live/ChatComposer.tsx` (D201) | chat-core `mentions.test`, `composer.test`; web `ChatPanel.test` "offers members as you type @…", "picks with a tap, closes with Escape…", "picks with Enter as the very next key after the name…"; e2e `chat-mentions.spec` "typing @ offers club members…", "Enter picks at once when the name was put in whole…" |
| CS5 | Mentions highlighted in bubbles, a mention of you set apart; the server's parse the source of truth | chat-core `findMentions` (server: `services/chat.ts` `chatMentions`, `notifyMentions`); `ChatMessageText.tsx` (the spans as the server read them) (D201) | chat-core `mentions.test`; server `chat-threads.test` "returns mentions as spans…", "notifies whom an edit newly names, once"; web `ChatPanel.test` "highlights the mentions the server read…"; e2e `chat-mentions.spec` |
| CS6 | A mention in the bell lands on the message itself | `components/Notifications.tsx` `notificationHref`; `live/ChatPage.tsx` `?message=`; `ChatPanel.tsx` `focusMessageId` | e2e `chat-mentions.spec` "the mention in the bell lands on the message itself" |
| CS8 | Images in chat: picker, paste, drag-drop (and the iOS WebView), reusing the upload machinery and limits; EXIF/GPS stripped; thumbnails; tap for full size | migration 023 `chat_attachments`; `apps/server/src/routes/chat-attachments.ts`, `services/chat-images.ts`, `repos/chat-attachments.ts`; chat-core `attachments.ts`, the composer's pictures; `apps/web/src/live/ChatComposer.tsx`, `ChatImages.tsx` (D203) | server `chat-images.test` "strips every bit of metadata, the GPS with it…", "keeps transparency, keeps an animated GIF animated…", "claims a picture once…", "deletes a message’s pictures with it…", "sweeps uploads nobody sent…"; chat-core `attachments.test`; web `ChatPanel.test` "pictures (D203)"; e2e `chat-images.spec` "pictures picked, pasted and dropped are sent…" |
| CS9 | Pictures in a spoiler-fenced message stay hidden with it | `services/chat.ts` `toChatView` (kind only while hidden), `canReadMessage`; `routes/chat-attachments.ts` (the gate checked on every request, `private, no-store`) (D203) | server `chat-images.test` "hides a fenced message’s pictures with it…"; web `ChatPanel.test` "says only how many pictures a fenced message holds"; e2e `chat-images.spec` "a fenced message keeps its pictures hidden with it…" |
| CS7 | Shared chat core: framework-agnostic, no Book Club imports, ready to lift out | `@coletebou/chat-core`, its own repository since D206 (D202) | chat-core's own CI: `boundary.test` (no dependencies; no app, React, Node or DOM import), its unit tests, and the built package imported in plain Node |
| CS10 | Mentioning Cal in any channel gets an answer posted in the thread, as Cal, with his own brain, tools and spoiler gate for the asker | `apps/server/src/cal/in-chat.ts`, `services/chat.ts` `agentsAsked`, `services/chat-dispatch.ts`, `services/chat-agents.ts`, migration 024 (`users.agent`) (D204) | server `chat-cal.test` "answers @cal in the thread, as Cal…", "is given the thread as the asker may read it…", "never answers himself, and a reply to his answer asks him again…", "is asked only by a message being sent…"; e2e `chat-cal.spec` "a friend asks @cal in a book’s channel…" |
| CS11 | A book's channel is that book's context; General is the club's (no book's story) | `cal/store.ts` `BookScope` (in the search's SQL), `cal/search.ts`, `cal/tools.ts` `get_passage`, `cal/anthropic.ts` citations, `cal/in-chat.ts` (the channel's book; the context line) (D204) | server `chat-cal.test` "draws only on the channel’s own book…", "in General draws on no book at all…", "draws on neither his shelf nor the web in the club’s chat…"; e2e `chat-cal.spec` "in General he answers for everyone at once…" |
| CS12 | His answer is spoiler-safe in a shared channel: fenced at the asker's place, open to the asker | `cal/in-chat.ts` `fenceAt`; `services/chat.ts` `judge` (the fence's owner), migration 024 (`chat_messages.spoiler_user_id`) (D204) | server `chat-cal.test` "answers @cal… fenced at their place"; `services/chat.test` "an agent’s answer fenced at its asker’s place"; `cal/in-chat.test` `fenceAt`; e2e `chat-cal.spec` (a friend behind sees where it opens, then reads it once as far) |
| CS13 | "Cal is typing" while he works | `cal/in-chat.ts` (the heartbeat, ended at once); `apps/web/src/live/ChatPanel.tsx` (typing in the channel looked at) (D204) | server `chat-cal.test` (typing pushed, then ended); web `ChatPanel.test` "says Cal is typing in the channel he answers in…", "in a thread Cal has just answered, a follow-up goes to his answer…"; web `realtime.test` "keeps an agent’s typing to the channel it answers in…"; e2e `chat-cal.spec` |
| CS14 | What stops his answer is told to the asker alone; agents never ask agents; his row is never an account | `cal/in-chat.ts` `CAL_NOTICES`, the `chat:notice` message; `services/chat.ts` `agentsAsked`; `repos/users.ts` `countUsers`, `ensureAgentUser` (D204) | server `chat-cal.test` "says why to the asker alone…", "posts nothing for a question deleted while he works", "spends no turn on pictures alone…", "keeps Cal’s row from ever being an account…", the setup check in its `beforeAll`, "Cal in chat, when the server stops"; `services/notifications.ts` (his answer in the bell): "opens his answer in the bell of the one it answers…"; web `ChatPanel.test` "tells you, and only in this club’s chat, why Cal will not answer…" |
| CS15 | Cal offered in the @ picker with what he does, shown as an agent | `GET /api/clubs/:clubId/chat/agents`; `apps/web/src/live/ChatComposer.tsx` (the line under his name), `ChatAgent.tsx`, `ChatMessageItem.tsx`; `lib/chat-model.ts` `directoryOf` (D204) | server `chat-cal.test` "offers Cal to the club’s members…", "on a server without him…"; web `ChatPanel.test` "offers Cal as you type @…", "shows Cal’s answer as Cal…", "offers no one to mention until the club’s agents are known…"; chat-core `composer.test` "the picker offers only whom a pick would name"; e2e `chat-cal.spec` |
| CS16 | An agent of another service (@Lux), configured by env: handle, name, avatar, webhook and secret, bot token, its clubs; every token and secret its own | `config.ts` `ChatAgentConfigSchema` (`CHAT_AGENTS`, a `webhookUrl` that does not parse refused as a message), `services/chat-agents.ts`; `deploy/compose.yaml` (`BOOKCLUB_CHAT_AGENTS`); docs/DEPLOY.md "Agents in chat" (D205) | server `chat-agents.test` "CHAT_AGENTS (D205)" ("refuses what would be wrong… never what a secret was", one agent's secret as another's token, a shared secret; "refuses a webhook address that does not parse… never printing the address"), "is offered where it is in…" |
| CS17 | A message naming it is POSTed, signed, with club, channel, message, the conversation as its writer may read it, and its author; never an address in it, never redirected; retried while the message stands, then the asker told; called off when the server stops | chat-core `agents.ts` (`signAgentWebhook`, `verifyAgentWebhook`, `AgentEventV1`: `reply.path`, an image's `path`), `services/agent-webhooks.ts` (`deliveryFor`, `deliverToAgent`), migration 025 (`agent_deliveries`) (D205) | chat-core `agents.test` (golden vectors, in its repository since D206); server `chat-agents.test` "delivers a message naming it, signed…", "names no address in a delivery, whatever Host…", "tries a failed delivery again…", "stops trying a delivery once its message is deleted…", "leaves out what was deleted meanwhile, carries what its asker may read by then, and its fence rises…", "keeps the furthest fence it was given in a channel when the member… is removed for good", "calls the delivery off at once…", "limits what one person…"; e2e `chat-agents.spec` |
| CS18 | It answers through an authenticated API (its own token; post and edit its own, in its clubs; only what was delivered to it), shown as a bot; what it writes fenced by what it was given | `routes/agents.ts` (`agentFence`, `cleanAgentText`), `repos/agent-deliveries.ts`, `tools/fake-agent/server.mjs`; `apps/web/src/live/ChatAgent.tsx` (D205) | server `chat-agents.test` "answers through its own API…", "fences its answer…", "fences an answer at the furthest fence its delivery carried…", "fences a message of its own in a book’s channel…", "answers only a message delivered to it…", "refuses a request without its token…", "says it is typing… in the one channel…", "passes a message’s pictures…", the stand-in round trip; web `ChatPanel.test` "(D205)"; e2e `chat-agents.spec` |
| CS19 | A message that will go to an agent of another service says so in the composer before it is sent (naming it, or answering its message: in a thread under its own message, every reply) | `apps/web/src/lib/chat-model.ts` `sentOutsideTo` (the server's `agentsAsked`, read client-side), `possibleAgentHandles` (a draft held while the club's agents are not known), `live/ChatComposer.tsx` (`chat-outside-note`), `ChatPanel.tsx` (D205) | web `chat-model.test` "says which agents of other services a draft would be sent to…"; `ChatPanel.test` "a message that will leave Book Club says so before it goes (D205)" (with "…even when the club’s agents could not be fetched…", "holds a message that may name an agent…", "lets a held message go once the club’s agents are known…"), `chat-model.test` "while the club’s agents are not known…" (both); e2e `chat-agents.spec` |

## History, read-along, the two formats together, and iOS (2026-11-01 round, D181-D191)

Cole's request (2026-11-01): lock-screen controls for the audiobook; "an audit trail visible to the
user, line items like 'read pages 100-146, Sep 12 @ 13:30, 1hr', showing reading and listening
history; clicking an entry takes you there in the book"; read-along fixes; the audiobook and ebook
together; an optional Live Activity and iOS widgets.

| # | Requirement | Code | Test |
|---|---|---|---|
| H1 | Reading and listening sittings kept server-side: range, start, time spent, device; coalesced, noise dropped; order-independent (D191) | `apps/server/src/services/history.ts` (`fold`, `merge`, `worthShowing`, `recordHistory`, `historyFor`), migration `019_reading_history.sql`, `routes/reading.ts` (both progress routes record), shared `ReadSpanSchema` `at`/`since`/`pages` | server `history.test` "a sitting, by the rules" and "your history, kept by the server" (pages on the phone, listening and another device, offline replays out of order, a look is never history, an older client) |
| H2 | A History view per book and across books: line items by day with totals; "Read pages 100–146", "Listened 2:14:00–3:02:10 (ch. 7–8)" | `apps/web/src/pages/HistoryPage.tsx`, `apps/web/src/lib/history.ts`; links from `BookPage.tsx` and `SettingsPage.tsx`; the EPUB reader sends its page numbers (`EpubReader.tsx` `report`) | web `history.test.ts`; e2e `history.spec` "pages read and a stretch heard are lines by day…" |
| H3 | A line opens that place in its own format (a look, with Back), and the other format at the same place | `lib/history.ts` `entryHref`; the reader's and player's `?edition=…&at=` links (D58) | web `history.test.ts` "where a line takes you"; e2e `history.spec` (the reader at the first page, Back shown; the player at the same place) |
| H4 | Your history only: nobody else in the club, nor an outsider, sees or forgets it; a line or a book's history can be forgotten | `routes/history.ts`, `historyFor` (membership and soft deletes), `forgetSitting`, `forgetBookHistory` | server `history.test` "is yours only…", "across books… a club you left takes its history out of sight"; e2e `history.spec` (Ana's history is empty; a line forgotten) |
## The iOS app's widgets and Live Activity (2026-11-01 round, D188-D189)

| # | Requirement | Code | Test |
|---|---|---|---|
| W1 | What the widgets show: your current book, place and next stop, yours only | `apps/server/src/services/widget.ts`, `routes/widget.ts`, shared `WidgetSnapshotSchema` | server `widget.test` |
| W2 | The page hands the app its widgets' data and the Live Activity choice (off until turned on); nothing in a browser | `apps/web/src/lib/native-widgets.ts`, `App.tsx` (`RequireAuth`), `SettingsPage.tsx` (`LiveActivity`), `lib/outbox.ts` (`bookclub:progress-saved`) | web `native-widgets.test.ts`; e2e `widgets.spec` |
## The iOS widgets and Live Activity, native (2026-11-01 round, D189)

| # | Requirement | Code | Test |
|---|---|---|---|
| W3 | Home Screen and Lock Screen widgets: your book, the next club stop; a tap opens the book | `apps/mobile/targets/widgets` (`CurrentBookWidget`, `NextStopWidget`, `Snapshot.swift`), `modules/book-club-native` (`setWidgetSnapshot`), `src/widgets/appLink.ts` | mobile `NativeExtras.test.ts` (messages, links), `config.test.ts`; `swiftc -typecheck` (README) |
| W4 | An optional Live Activity for the audiobook with Play/Pause, working while the page sleeps | `targets/widgets/NowPlayingLiveActivity.swift`, `_shared/TogglePlaybackIntent.swift`, `modules/book-club-native` (`NowPlayingController.swift`), `src/widgets/NativeExtras.ts` (`LiveActivityDriver`), `NativeAudioEngine` (`onNowPlaying`, `toggle`) | mobile `NativeExtras.test.ts` (opt-in, iOS's switch, updates only on change, ends, the twin attribute files) |
## Read-along fixes (2026-11-01 round, D184)

| # | Requirement | Code | Test |
|---|---|---|---|
| RA1 | During the opening credits (an announcement, a track of credits) reading along is there and "Follow in the book" works; the book opens where the text begins | server `services/readalong.ts` `readAlongTrack` (`lead`, `previous`); web `reader/readalong.ts` `narrationAt`, `followTarget`; `player/ReadAlong.tsx`; `reader/EpubReader.tsx` (narration-before) | server `readalong.test` "a track of credits reads no sentence…", "serves each track’s sentences…" (lead, previous); web `readalong.test.ts` "where the narrator is in the text (D184)"; e2e `readalong.spec` "during the opening credits, reading along is there…" |
| RA2 | Following never gets stuck: following again ends a look; a link opened while listening offers to follow; the narrator reaching your page follows on; the next track's read-along is fetched ahead | `reader/EpubReader.tsx` `resumeFollowing`, the follow effect; `lib/queries.ts` `useReadAlong` | e2e `readalong.spec` "following again after a look follows…", "in the book, the narrated sentence is marked…"; web `readalong.test.ts` (`onPage` at a section's end) |

## The audiobook and the ebook together (2026-11-01 round, D186-D187)

| # | Requirement | Code | Test |
|---|---|---|---|
| TF1 | One place whichever format: the paused player catches up with reading done since; Play in a reader reads on from your page; offline-kept places converge | `lib/two-formats.ts` (`catchUpTo`, `playFrom`), `player/ListenPage.tsx`, `reader/useReaderAudio.ts`, `player/MiniPlayer.tsx` (`onPlay`, skip back) | web `two-formats.test.ts` "one place, whichever format (D186)"; e2e `two-formats.spec` "…Play in the book reads on from your page", "the paused player catches up…"; `offline.spec` (progress after reconnect) |
| PL59 | Both player links open the text at the narrator’s place while the listening report is still sending (D309) | `AudioProvider.tsx`, `ListenPage.tsx`, `MiniPlayer.tsx` | `e2e/tests/text-first.spec.ts` holds the progress PUT, opens the narrated chapter, and checks playback continues and the report can deliver |
| PL62 | Follow in the book opens the page at the selected paused audiobook seek (D312) | `ReadAlong.tsx`, `ListenPage.tsx` | `e2e/tests/readalong.spec.ts` seeks from 40 to 400 seconds and checks the EPUB page and paused audio after entering from the read-along panel |
| TF2 | The switch lands on the place: the book marks where you stopped listening (said in a toast too, and the player where you stopped reading, until D198 quietened opening) | `reader/EpubReader.tsx` (`landing`, `landing-mark`), `PdfReader.tsx` (the page), `ListenPage.tsx` | e2e `two-formats.spec` "the book page’s one Continue goes on where you were…" (the landing mark, and no toast: D198) |
| TF3 | Continue, the other format from here, or read along, from the book page (superseded by D198's one way in: OW1) | `pages/BookPage.tsx`, `lib/two-formats.ts` (`formatActions`), `ReaderPage.tsx` (`along`) | web `two-formats.test.ts` "the book page’s one way in (D198)"; e2e `two-formats.spec` "the book page’s one Continue goes on where you were…", "listening last, the book page’s one Continue starts the audiobook in that tap…" |

## Read, Listen, Both, switched in place (2026-11-01 round, D194)

| # | Requirement | Code | Test |
|---|---|---|---|
| SF1 | Format changed in place, never a page you are sent to (D194's switch, superseded by D197: the audiobook plays over the text, Listen and Stop in the footer, the full player a step aside) | `player/ListenHere.tsx`, `player/ReaderDock.tsx` (Stop, Full player), `lib/two-formats.ts` (`audiobookFor`, `textFor`), `reader/useReaderAudio.ts` (`listen`, `stop`, `openPlayer`), `player/ListenPage.tsx` (`showText`) | web `two-formats.test.ts` "the audiobook over the text (D194, D197)"; e2e `seamless.spec` "in the book, Listen starts the audiobook…", "from the full player, Show the text…" |
| SF2 | Listening keeps your place: Listen from your page, Stop with the page kept, the book from the narrator's place, the full player playing on | `reader/useReaderAudio.ts` (`placeAtPage`, `playFrom`), `ListenPage.tsx`, `EpubReader.tsx` (`landing`) | e2e `seamless.spec` (the page kept after Stop; track 2 for chapter III); `chapter-switch.spec` and `parts.spec` (Listen from chapter VI and III) |
| SF3 | Both: the audiobook docked in the reader's footer (scrubber, times, page numbers, skips, Play, speed, expand) and Now in this book over the page; the page laid out clear of it | `player/ReaderDock.tsx` (`ReaderDock`, `NowPlayingSheet`), `player/SpeedSlot.tsx`, `styles/formats.css` | e2e `seamless.spec` "Now in this book…", "on a phone, the docked player keeps every control whole…"; `polish17.spec` (page numbers on one line); `a11y.spec` (the footer's controls in every theme) |
| SF4 | Reading along starts in the tap that asks for it; where the browser refuses, one obvious Play over the page | `player/AudioProvider.tsx` (`load(…, { play })`, `blocked`, the pending seek in `currentLocator`), `pages/BookPage.tsx` (Continue's `startListening`, D198), `ReaderDock.tsx` (`AlongStart`), `lib/two-formats.ts` (`needsStartTap`, `alongStart`) | web `autoplay.test.tsx`; e2e `two-formats.spec` "listening last, the book page’s one Continue starts the audiobook in that tap…", `seamless.spec` "where the browser refuses…" |

## Your place survives closing the app (2026-11-03, D196)

| # | Requirement | Code | Test |
|---|---|---|---|
| PK1 | Read along, stop, close and reopen: the book and the player open where the narrator stopped, not where reading along began | `reader/EpubReader.tsx` (the place follows the narrator; `placeAt`), `reader/useReadingReport.ts` (`placeAt`), `reader/position.ts` (`StartPosition.at`), server `services/progress.ts` (a tie keeps the place), `lib/outbox.ts` (`rememberPosition`) | e2e `place-kept.spec` "read along a while, then stop…", "paused while reading along, the page laid out again…"; web `useReadingReport.test.tsx` "saves a place it keeps with the time you came to it…"; server `progress.test` "keeps the place it has against a report of the same moment…" |
| PK2 | A place in its own edition opens there to the millisecond (Read along from the book page plays on from the second you stopped) | `reader/position.ts` `translatePlace` | e2e `place-kept.spec` "read along from the book page…"; web `position.test.ts` "a place in its own edition (D196)" |
| PK3 | Inside the iOS app a place is saved as of when native heard it, in the track it plays, never the 0:00 native says before it has made the page's seek | `player/native-bridge.ts` (seek hold, `observedAt`), `player/AudioProvider.tsx` (`currentLocator`, `placeObservedAt`, hidden native page), mobile `NativeAudioEngine.ts` (`at`) | web `native-bridge.test.ts` "the place, as native says it…", `AudioProvider.test.tsx` "the place, kept to the second (D196)"; mobile `NativeAudioEngine.test.ts` "says when native saw the player so…" |
| PK4 | Saved often and on the device first: a paused move, going hidden (localStorage at once), native's own kept file read by the page opened again | `player/AudioProvider.tsx` (`savePausedPlace`, `saveProgressNow`, `native-kept`), mobile `BackgroundProgress.ts` (`keep`, `restore`, `kept`), `audio/keptFile.ts`, `webview/BookClubWebView.tsx` (reload) | web `AudioProvider.test.tsx` "saves a place moved to while paused…", "takes the place native kept…", "with the page hidden inside the app…"; mobile `BackgroundProgress.test.ts` "the place kept on the device (D196)", `NativeAudioEngine.test.ts` "keeps what it hears on the device…" |

## The book is its text (2026-11-03, D197)

| # | Requirement | Code | Test |
|---|---|---|---|
| TX1 | A book with a text always opens as text; the audiobook plays over it (Listen in the footer, Stop, the full player a step aside, Show the text back), and a book that is only an audiobook opens in the player | `reader/useReaderAudio.ts` (`listen`, `stop`, `openPlayer`), `player/ListenHere.tsx`, `player/ReaderDock.tsx`, `pages/BookPage.tsx`, `lib/two-formats.ts` (`formatActions`), `player/ListenPage.tsx` (`showText`), `player/MiniPlayer.tsx` | web `two-formats.test.ts` "the book page’s one way in (D198)"; e2e `seamless.spec` (all), `text-first.spec` "away from the book, the mini player opens its text…", `two-formats.spec` "listening last, the book page’s one Continue starts the audiobook in that tap…" |
| TX2 | Hide the audiobook's controls: a per-person default, each book's own choice over it, on every device; a playing audiobook never hidden | server `routes/listening.ts`, `repos/playback.ts`, migration 021; web `player/audio-controls.ts`, `player/SpeedControl.tsx` (`AudioControlsDefault`), `reader/panels.tsx` (`SettingsPanel` audio), `pages/BookPage.tsx` (Book settings since D198) | server `audio-controls.test.ts`; web `audio-controls.test.ts`; e2e `text-first.spec` "hide the audiobook…", "an audiobook playing is never hidden…" |

## One way in, Book settings, no audio-only by default (2026-11-03, D198)

| # | Requirement | Code | Test |
|---|---|---|---|
| OW1 | One way in: the book page, the home Continue banner and each book card offer one step, "Open" before you have a place and "Continue" after, into the text when the book has one, the audiobook along in the same tap if you were last listening and have not hidden it; a book that is only an audiobook opens in the player | `lib/two-formats.ts` (`formatActions`, `resolveAlong`, `ALONG_RESUME`), `pages/BookPage.tsx`, `components/BookCard.tsx` (`cardStep`), `components/ContinueBanner.tsx`, `reader/ReaderPage.tsx` (`along`) | web `two-formats.test.ts` "the book page’s one way in (D198)", `BookCard.test.tsx` "a book card’s one step (D198)", `HomePage.test.tsx`; e2e `two-formats.spec` (all), `place-kept.spec` "read along from the book page…", `library.spec` "a book you are reading opens where you stopped in one tap from its card…", "a book you have not started offers its first step on its card…", `polish.spec` "a member of two clubs reaches the place they read or heard last in one tap…", `text-first.spec` "away from the book…" (a book that is only an audiobook), `upload.spec` (Open once a format is ready) |
| OW2 | Book settings: the book's formats (each one's offline toggle and its owner's menu), "Hide the audiobook in this book" and "Add a format", in a sheet behind the book page's gear | `pages/BookPage.tsx` (`BookSettingsModal`, `EditionList`) | e2e `formats.spec` "the owner deletes one format from its menu…", "fits the screen, the owner’s format menus and buttons included", `text-first.spec` "hide the audiobook…", `offline.spec`, `readalong.spec` "from the book page: it reads along, and can stop again", `carol.spec`, `layout.spec` "the club pages, the book page and their dialogs, for the owner", `a11y.spec` "library, book page and settings", `polish17.spec` "keeps the screen on while files go up…" (Add a format) |
| OW3 | No audio-only screen by default: Settings → Listening → "Allow audio-only view", off, kept on the device (and forgotten with it at sign-out); off, `/listen` for a book with a text opens its reader with the audiobook along, keeping `at` and `comment`, and the reader's Full player keeps to the dock; on, the full player as before | `player/allow-audio-only.ts` (`allowAudioOnly`, `readAlongFromListen`), `player/ListenPage.tsx`, `player/SpeedControl.tsx` (`AllowAudioOnlySetting`), `reader/useReaderAudio.ts` (`openPlayer`), `lib/offline.ts` (`wipeDevice`) | web `allow-audio-only.test.ts` "allow audio-only view (D198)"; e2e `text-first.spec` "no audio-only screen by default (D198)…", `history.spec` (a reading line's Listen), `auth.spec` "on a shared phone the next person gets nothing of the last one…"; the full player's own tests (`audio.spec`, `live.spec` "listening together", `readalong.spec`, `polish17-epub.spec`, `polish18-audio.spec`, …) on devices that allow it (`browserAs(…, { audioOnlyView: true })`) |
| OW4 | Quieter opens: no toast for opening or resuming a book (the reader's landing, "picking up where you stopped reading", "listening from where you are reading") | `reader/EpubReader.tsx`, `reader/PdfReader.tsx`, `player/ListenPage.tsx`, `reader/useReaderAudio.ts` | e2e `two-formats.spec` "the book page’s one Continue goes on where you were…" (the landing mark without a toast) |
| OW5 | Page counts on reopen at once, with no "Counting…" flash: a same-visit memory cache in front of the per-layout store | `reader/epub/pagecount.ts` (`peek`), `reader/EpubReader.tsx` | web `pagecount.test.ts` "peeks synchronously from memory after a cache hit (D198: no Counting flash on reopen)" |

## A landing page and starting a club without an invite (2026-11-07, D210-D213)

| # | Requirement | Code | Test |
|---|---|---|---|
| LS1 | A signed-out visitor at `/`, in an ordinary browser, sees a real landing page, not a sign-in wall; signed in, or inside the installed PWA/iOS app shell, nothing changes | `apps/web/src/pages/LandingPage.tsx`; `App.tsx`'s `RequireAuth` (gated on `location.pathname === '/'` and `!runningInstalled()`) | e2e `landing.spec` "a signed-out visitor at / sees the landing page, not a sign-in wall", "a signed-in visitor at / still sees their own home page, unchanged"; web `LandingPage.test.tsx` |
| LS2 | The landing page says what the app is, how it works in three steps, that it is open source and self-hostable (with a link to the repository and its licence), and offers Start a club, Sign in and Join with a link; no pricing section | `pages/LandingPage.tsx` (`FEATURES`, `STEPS`, the OSS section, `LandingCtas`); `pages/HomePage.tsx`'s exported `JoinByLinkModal` | web `LandingPage.test.tsx` "always offers the three doors…", "describes the app without mentioning any pricing", "links to the project's own repository…"; e2e `landing.spec` "a signed-out visitor at /…", "\"Join with a link\" from the landing page…" |
| LS3 | A stranger can create an account and a first club, as its owner, with no invite at all, behind an off-by-default setting (`OPEN_SIGNUP`); off, the door explains the instance is invite-only and offers sign in or a link instead | server `config.ts` (`OPEN_SIGNUP`), `routes/auth.ts` (`POST /api/auth/start`, `startLimiter`); `packages/shared/src/api/schemas.ts` (`StartClubBodySchema`); web `pages/StartPage.tsx`, `lib/api.ts` (`startClub`) | server `open-signup.test.ts` (all); web `StartPage.test.tsx`; e2e `landing.spec` "starting a club end to end…", "flag off: /start and the landing page explain the instance is invite-only…" |
| LS4 | Starting a club this way lands signed in, in the new club, with its invite link already there and easy to copy; the account and the club are one transaction, so a failure part-way through leaves no orphan account | server `routes/auth.ts` (`POST /api/auth/start`, one transaction: `createLocalUser` + `createClub`); web `pages/StartPage.tsx` (navigates to `/clubs/:id/settings?welcome=1`), `pages/ClubSettingsPage.tsx` (`club-welcome` banner, `copy-invite` button) | server `open-signup.test.ts` "makes the account and a first club, owned, with its own invite link…", "leaves no orphan user row if creating the club fails after the account was inserted…"; e2e `landing.spec` "starting a club end to end…" |
| LS5 | Whether `OPEN_SIGNUP` is on is public, unauthenticated config the web app can read before anyone signs in | server `routes/auth.ts` (`GET /api/session`'s `openSignup`); `packages/shared/src/api/schemas.ts` (`SessionInfoSchema.openSignup`) | server `open-signup.test.ts` "says so in the public config…" (both describes) |
| LS6 | A shared link carries OpenGraph/Twitter card meta with an absolute image and url, rendered from the instance's own address, never trusting the request's `Host` header unescaped or unvalidated; crawlers are told what to index and what not to | web `index.html`; server `routes/static.ts` (`safeOrigin`, `escapeHtmlAttr`, kept compressed); `apps/web/public/robots.txt`, `apps/web/public/landing/og-image.png` | server `share-cards.test.ts` (all six, including "a crafted Host header cannot break out of the attribute…" and the `Vary: Host` pair); `static.test.ts` "serves the app shell…"; `compression.test.ts` "compresses the app shell…" |

## CarPlay (2026-11-07 round, D221)

| # | Requirement | Code | Test |
|---|---|---|---|
| CP1 | CarPlay lists Continue, your club books and the chapters, only what this phone already has of the person signed in now; signing out empties it | `apps/mobile/src/carplay/model.ts`, `keptQueues.ts`, `src/widgets/NativeExtras.ts` (`onSnapshot`), `modules/book-club-native/ios/CarPlayController.swift`, `CarPlayModel.swift` | mobile `src/carplay/carplay.test.ts` ("what CarPlay lists", "the audiobooks kept on the device"); `scripts/test-carplay-swift.sh` |
| CP2 | A tap plays the displayed book through the app's one player from the right place (the newer of the device's and the server's, in this edition; chapters when unknown), with CarPlay's Now Playing. Reopening the book or chapter already playing keeps its position and player. Selecting the current paused chapter uses its live position. Tapping a different book cancels an unconfirmed start before checking the new place | `src/carplay/model.ts`, `CarPlayDriver.ts`, `src/audio/NativeAudioEngine.ts` (`playFromCar`), `src/audio/appAudio.ts` | mobile `carplay.test.ts` (book starting place and Continue); `NativeAudioEngine.test.ts` (same playing or paused chapter, superseded source, playback confirmation) |
| CP3 | The car can start the app with no phone screen; opening the playing book on the phone takes over at the live chapter and place, including from another book, with playback, speed and sleep deadline intact. An already open player follows the live chapter on disconnect or takeover before saving its place | `plugins/carplay/BookClubCarPlaySceneDelegate.swift`, `index.ts`, `src/audio/appAudio.ts`, `NativeAudioEngine.ts` (`car`), `apps/web/src/player/AudioProvider.tsx`, `native-bridge.ts` | mobile `NativeAudioEngine.test.ts` ("obeys nothing from the page but a track of its own…", "attaches a newly opened page…", "attaches at the chapter the car advanced to…"); web `AudioProvider.test.tsx` ("uses the live handoff time…", "offers a passive open…", "adopts the car chapter…"); `e2e/tests/player-chapters.spec.ts` ("opening the playing CarPlay book from another title…", shell bridge stand-in) |
| CP4 | The CarPlay entitlement and scene because `STORE_TARGETS.carplay` is on (since build 7; `BOOKCLUB_CARPLAY=1` only where it is off), the phone's scene configuration untouched | `plugins/with-carplay.ts`, `app.config.ts` | mobile `test/carplay-plugin.test.ts` |
| CP5 | The app supports several scenes for the car's sake and still has one window: a second window closes before React Native starts in it (D232) | `plugins/with-carplay.ts` (`withCarPlayScene`, `withOneWindow`) | mobile `test/carplay-plugin.test.ts` ("keeps the app to one window…") |
| CP6 | Now Playing's buttons, its Up Next chapters, an action sheet and the voice screen are drawn from the model, and each tap is handed to whoever answers it; a model without them draws CarPlay's plain Now Playing (D232). Messages and final Cal errors close after three seconds without an OK tap (D245) | `src/carplay/model.ts`, `CarPlayDriver.ts` (`setControls`, `sheet`, `voice`, `dismiss`), `CarCal.ts`, `modules/book-club-native/ios/CarPlayController.swift`, `CarPlayModel.swift` | mobile `src/carplay/carplay.test.ts` (model, taps and stale-message timeout), `CarCal.test` (final voice status and timed message fallback); `scripts/test-carplay-swift.sh` |
| CP7 | No call to the car's interface can throw: each has a completion, and one template is presented in place of another (D232) | `modules/book-club-native/ios/CarPlayController.swift` (`present`, `follow`) | typechecked against the iOS SDK; not exercised without a car (D232, "Not verified") |
| CP8 | While a car is connected the audio session does not allow recording, and what the car says never asks the driver to use the phone (D232, Apple's CarPlay guide) | `src/audio/appAudio.ts`, `NativeAudioEngine.ts` (`CAR_AUDIO_MODE`), `src/carplay/model.ts` (`NOT_READY`), `CarPlayController.swift` (`connected`) | mobile `src/audio/NativeAudioEngine.test.ts`, `src/carplay/carplay.test.ts` ("never asks the driver to use the phone"); the session's change on a head unit is not exercised |
| CP9 | Malformed controls or navigation in a model leave its rows drawn; a sheet or a voice state the system lacks is not shown and JavaScript is told (D232) | `CarPlayModel.swift` (`init(from:)`), `CarPlayController.swift` (`follow`, `showVoice`) | `scripts/test-carplay-swift.sh`; mobile `src/carplay/carplay.test.ts` (`sheet:unavailable`) |

## The watch app (2026-11-07 round, D222)

| # | Requirement | Code | Test |
|---|---|---|---|
| AW1 | The watch shows what plays on the iPhone (book, chapter, its progress, the book's, time left), only what the lock screen shows | `apps/mobile/targets/watch` (`NowPlaying.swift`, `WatchSession.swift`, `BookClubWatchApp.swift`), `modules/book-club-native/ios/WatchBridge.swift`, `src/widgets/NativeExtras.ts` (`WatchDriver`) | mobile `NativeExtras.test.ts` ("the watch app's view of the player"), `test/watch-app.test.ts`; `scripts/test-watch-swift.sh` |
| AW2 | The watch's play/pause and 15/30-second skips act on the phone's one player | `WatchBridge.swift`, `src/audio/appAudio.ts` (`onWatchCommand`), `NativeAudioEngine.ts` (`skip`) | mobile `NativeAudioEngine.test.ts` ("a skip from the watch") |
| AW3 | A single-target watchOS app (its Info.plist keys) | `plugins/with-watch-app.ts`, `app.config.ts` | mobile `test/watch-app.test.ts` |

## Meet-ups: when, where, who is coming, and calendars (2026-11-07, D224, D207)

| # | Requirement | Code | Test |
|---|-------------|------|------|
| MU1 | The next stop can say at what time the club meets (on the setter's clock, seen on each friend's), for how long, and where: the club's voice room, a place, or a video call's link (D224) | `packages/shared/src/timeline/meetup.ts` (zones, `zonedInstant`, `localDayIn`, `formatMeetupWhen`); `packages/shared/src/api/schemas.ts` (`MeetupPlaceSchema`, `SetMeetingBodySchema`); migration 027; `apps/server/src/repos/meetings.ts`, `routes/books.ts` `PUT /api/books/:id/meeting`; `apps/web/src/components/Meeting.tsx` | server `meetups.test` ("a stop with a time…", "an offset in the time…", "a place or a video call is kept as given…", the refusals, "offers no voice room to meet in"); shared `meetup.test` (clock changes either side of UTC); web `Meeting.test` "as a meet-up (D224)"; e2e `meeting.spec` "a meet-up (D224, D207)…" |
| MU2 | Friends say whether they are coming; answers belong to the evening they were given for, and everyone sees them live (D224) | `routes/books.ts` `PUT /api/books/:id/meeting/rsvp`; `repos/meetings.ts` (`occasionOf`, `rsvpsFor`, `setRsvp`); `services/books.ts` `meetingView`; `Meeting.tsx` `MeetupRsvp`, `MeetingSummary.tsx` `MeetingLine` | server `meetups.test` ("friends answer…", "a new evening leaves the old answers behind…", "clearing the meet-up clears its answers", "a friend who leaves the club…", "is the club’s own…"); web `Meeting.test`; e2e `meeting.spec` "a meet-up (D224, D207)…" |
| MU3 | A meet-up goes into a calendar: a file for one, a private feed for every club, with reminders, never a chapter's title (D207) | `apps/server/src/services/calendar.ts`; `routes/books.ts` `GET /api/books/:id/meeting.ics`; `routes/calendar.ts`; `apps/web/src/components/CalendarFeed.tsx`, `pages/SettingsPage.tsx` | server `calendar.test` (escaping, folding, CRLF); server `meetups.test` ("downloads as a calendar file…", "a stop with only a day…", "your meet-ups in your calendar (D207)"); e2e `meeting.spec` "a meet-up (D224, D207)…" |
| MU4 | Migration numbers stay unique and in sequence, so no branch's migration is skipped where a later one already ran; so do decision numbers, and no citation points at a decision that does not exist (D226) | `apps/server/src/db/db.ts` (`migrate` by `PRAGMA user_version`); `tools/check-numbers.mjs` (run first in `check.yml`; `--next` reads the numbers open pull requests have taken) | server `unit.test` "numbers the real migrations 1, 2, 3… with no number twice and none skipped"; tools `check-numbers.test` (a number taken twice or skipped, a file the loader would never take, a D-number with two entries, a dangling citation, "this repository’s numbering is sound", the next free numbers and who else claims them) |

## Plans: free and Club Pro (2026-11-07, D208)

| # | Requirement | Code | Test |
|---|-------------|------|------|
| PL1 | A host may limit what a club stores and how many join it, per plan; unset, nothing is limited (D208) | `apps/server/src/config.ts` (`CLUB_*`); `apps/server/src/services/plans.ts`; migration 028; `routes/imports.ts` (declared size checked with the import in one transaction), `routes/auth.ts` and `routes/clubs.ts` (joins) | server `plans.test` ("a book that fits…", "one that does not fit is refused before a byte is sent…", "an upload under way holds its room…", "a book removed from the club gives its room back", "a full club takes nobody new…", "an instance whose host sets no limits…") |
| PL2 | Club Pro raises the limits until its day, after which nothing is taken away; the host sets plans from the command line (D208) | `services/plans.ts` (`planOf`, `setPlan`, `clubPlans`); `apps/server/src/cli/index.ts` (`clubs`, `club-plan`) | server `plans.test` ("Club Pro raises both limits…", "the server’s own command lists every club’s plan…") |
| PL3 | Members see the plan and its use; an owner on the free plan sees the way to Club Pro, naming the club (D208) | `packages/shared/src/api/schemas.ts` (`ClubPlanSchema`); `routes/clubs.ts` `clubDetail`; `apps/web/src/components/ClubPlanCard.tsx`, `pages/ClubSettingsPage.tsx` | server `plans.test` ("every member sees the plan…"); web `ClubPlanCard.test`; e2e `plans.spec` |

## Questions for the meet-up (2026-11-07, D209)

| # | Requirement | Code | Test |
|---|-------------|------|------|
| QU1 | Friends add, vote for and remove questions for the next stop; the most wanted first; a new stop, a new list (D209) | migration 029; `apps/server/src/repos/questions.ts`, `routes/questions.ts`; `apps/web/src/components/MeetupQuestions.tsx`, `pages/BookPage.tsx` | server `questions.test` ("votes put the most wanted first…", "only whoever wrote it, or the owner, removes a question…", "a new stop starts a new list…"); web `MeetupQuestions.test`; e2e `questions.spec` |
| QU2 | A question's words reach only friends at the stop, and as far as its writer had read; others get a count and where it opens; never voted on or removed blind (D209, D69) | `apps/server/src/services/questions.ts` (`questionAccessFor`, `questionList`) | server `questions.test` ("a question opens to a friend once they have read to the stop…", "a friend who has read further than the stop holds their question…", "a question not open to you cannot be voted for or removed…", "is the club’s own…"); e2e `questions.spec` |
| QU3 | Cal writes questions from the text up to the stop only, within the Cal budgets, rationed per stop (D209) | `apps/server/src/cal/questions.ts` (`excerptToStop`, `suggestQuestions`, `parseQuestions`, `FakeQuestionModel`) | server `questions.test` ("Cal reads only to the stop…", "Cal’s reply, read as questions") |

## Picking the next book (2026-11-07, D214-D217)

| # | Requirement | Code | Test |
|---|---|---|---|
| NB1 | Nominate a book (title required; author, a plain external link, a pitch optional); edit or withdraw your own; the owner removes any | `apps/server/src/repos/nominations.ts`, `routes/nominations.ts` (`POST /api/clubs/:clubId/nominations`, `PATCH`/`DELETE /api/nominations/:id`), `auth/access.ts` `requireNomination`, migration 030; `packages/shared/src/api/schemas.ts` `CreateNominationBodySchema`/`UpdateNominationBodySchema`; web `pages/NextBookPage.tsx`, `components/NextBook.tsx` (`NominationForm`, `NominationCard`) | server `next-book.test.ts` (nominating, editing, withdrawing, the owner removing another's, a closed round refusing all four, a non-member and a signed-out visitor refused); web `NextBook.test.tsx`; e2e `next-book.spec` (all three) |
| NB2 | Approval voting: any member backs any number of nominations, changing their mind until the round closes; the count and every voter shown | `repos/nominations.ts` (`setVote`/`clearVote`/`votersFor`), `routes/nominations.ts` `PUT`/`DELETE /api/nominations/:id/vote`; `services/next-book.ts` `toNomination`; web `NextBook.tsx` `voterSummary`, the vote toggle in `NominationCard` | server `next-book.test.ts` "approval voting…"; web `NextBook.test.tsx`; e2e `next-book.spec` "two friends nominate and vote, live…" |
| NB3 | A club has at most one open round; anyone opens one (or nominating opens it); the owner or whoever opened it closes it, picking the most-voted nomination, a tie broken by the closer among the tied | `repos/nominations.ts` (`openOrReuseRound`, `closeRound`, the partial unique index on an open round), `routes/nominations.ts` (`POST .../rounds/open`, `POST .../rounds/:roundId/close`), `packages/shared/src/clubs/next-book.ts` `topVoted` (the route's tie and the web's close control both use it); web `components/NextBook.tsx` `CloseRoundControl` | shared `next-book.test.ts` (`topVoted`); server `next-book.test.ts` ("closing with a single most-voted nomination…", "a tie is broken by whoever closes…", "only the owner or whoever opened a round may close it…", "a round with nothing nominated closes with no winner"); web `NextBook.test.tsx`; e2e `next-book.spec` "a tie is broken by whoever closes…" |
| NB4 | The winner becomes the club's Up next, on the library page with a way into the picker; cleared automatically when a matching book is added, or by the owner marking it done | `repos/nominations.ts` (`club_up_next`), `services/next-book.ts` `clearUpNextIfMatches`, `ingest/pipeline.ts` (after a brand-new book is recorded), `routes/nominations.ts` `DELETE /api/clubs/:clubId/up-next`; web `pages/LibraryPage.tsx`, `components/NextBook.tsx` `UpNextCard` | server `next-book.test.ts` ("...it becomes Up next...", "adding a book of a different title leaves Up next alone; adding a matching one clears it", "the owner marks Up next done; a member cannot"); web `NextBook.test.tsx`; e2e `next-book.spec` "Up next shows on the library page for both" |
| NB5 | Past rounds keep their result: a small history | `repos/nominations.ts` `closedRoundsFor`, folded into `GET /api/clubs/:clubId/next-book`'s `history`; web `components/NextBook.tsx` `HistoryList` | server `next-book.test.ts` (history assertions throughout); e2e `next-book.spec` (`round-history` assertions) |
| NB6 | Import a Goodreads or StoryGraph to-read shelf, parsed client-side (robust CSV: quoted fields, embedded commas and newlines, a BOM, Excel-style `="…"` ISBN cells); only the chosen books are ever sent | `apps/web/src/lib/shelf-import.ts` (`parseCsv`, `parseShelfExport`), `components/ImportShelfModal.tsx` | web `shelf-import.test.ts` (Goodreads and StoryGraph synthetic fixtures, CSV edge cases, refusals); e2e `next-book.spec` "importing a Goodreads to-read shelf…" |
| NB7 | Live: nominations, votes, a round opening or closing, and Up next reach every member at once, through the existing hub | `apps/server/src/routes/nominations.ts` (`ctx.hub.publish(clubId, () => ({ type: 'club:changed', ... }))`); web `pages/NextBookPage.tsx` (`useClubPresence`, subscribing the tab), `lib/realtime.ts` (`club:changed` invalidates `keys.nextBook`); a closed round's winner said by a toast, not the notifications table (D217) | server `next-book.test.ts` "friends with the club open hear of a new nomination at once"; e2e `next-book.spec` "two friends nominate and vote, live…" (Ben's picker open before anyone has nominated anything; Ana's and Ben's pages update without a reload) |

## The privacy policy (2026-11-10, D227)

| # | Requirement | Code | Test |
|---|-------------|------|------|
| PV1 | `/privacy` is a whole page anyone can read with no sign-in and no JavaScript, under a strict CSP, never templating a Host that is not an origin, and served even where the web app is (D227) | `apps/server/src/routes/privacy.ts`; `routes/static.ts` `safeOrigin`; `apps/web/public/privacy.css` | server `privacy.test` ("is a whole HTML document anyone can read…", "escapes the host’s wording…", "never templates a Host header…", "is the policy, not the web app’s shell…"); web `privacy-css.test` |
| PV2 | The policy lists a provider exactly when this server sends it something, with what is sent, and says the configured retention, from the same functions the server uses (D227) | `apps/server/src/services/privacy-policy.ts` (`buildPrivacyPolicy`) | server `privacy.test` ("with nothing configured…", "says a book’s text goes to the embeddings provider…", "describes Cal and each provider it uses…", "describes each way to sign in…", "says what a push carries…", "lists each chat agent…", "says how long a sign-in…") |
| PV3 | What only the host knows (operator, contact, its own services, who answers at a configured address, its retention) comes from `PRIVACY_POLICY`, refused at start-up when malformed (D227) | `apps/server/src/config.ts` (`PrivacyPolicyConfigSchema`, `PRIVACY_POLICY`); `deploy/compose.yaml`, `deploy/.env.example` | server `privacy.test` ("names the operator…", "names whoever the host says answers…", "refuses a PRIVACY_POLICY it cannot vouch for…") |
| PV4 | Every sign-in, invite and start page, Settings and the landing page link the policy as a page the browser loads (D227) | `apps/web/src/components/Form.tsx` (`AuthLayout`, `PrivacyLink`); `pages/SettingsPage.tsx`; `pages/LandingPage.tsx` | web `Form.test` ("links the privacy policy…"); web `LandingPage.test` ("links this server’s privacy policy…") |

## One person, one account (2026-11-10, D228)

| # | Requirement | Code | Test |
|---|---|---|---|
| AM1 | A first sign-in through the upstream whose verified address an account here already has joins that account, taking it over from an unverified password; it never makes a second, email-less account beside it (D228, superseding one sentence of D116) | `apps/server/src/auth/external-identity.ts` (`upsertUpstreamUser`, `takeOverFromPassword`), `repos/users.ts` (`accountForVerifiedEmail`), `routes/auth.ts` (the callback and the password form close the account's sockets) | server `upstream.test` "a verified address that an account here already has (D228)" ("joins that account instead of making a second one…", "joins an account with no password of its own…"), "but Continue with the upstream, which proves the address, joins that local account…", "the upstream’s password typed here joins an account that has no password of its own…"; `unit.test` "users: upstream identities are created once…" |
| AM2 | An address joins accounts only when a provider verified it, never when it is an Apple private-relay address, never to a disabled account or an agent's row, and never as a second upstream identity on one account (D228) | `repos/users.ts` (`accountForVerifiedEmail`, `isApplePrivateRelay`), `auth/upstream.ts` (`identityOf`: the address is there only if verified), `auth/external-identity.ts` (`takesSignIn`) | server `upstream.test` ("an address the upstream has not verified joins nothing…", "a private-relay address joins nothing…", "an account that already has another upstream identity is not joined…", "a disabled account is never joined…", "an agent’s row is never joined…"); `auth-apple.test` ("never links by a private-relay address…", "never links to a disabled account…", "never links to an agent’s row…") |
| AM3 | The admin folds one person's second account into the one they keep: a dry run by default, a checked snapshot before the first write, one transaction with a rule for every reference to a user, refusing where a reference has no rule or the merged id would be left anywhere (D228) | `apps/server/src/services/account-merge.ts` (`mergeAccounts`, `RULES`, `unruled`, `leftovers`, `snapshotBeforeMerge`); `cli/index.ts` `merge-accounts`; migration 031 | server `account-merge.test` ("has a rule for every reference to a user…", "without --apply it prints the whole plan and writes nothing", "--apply without a snapshot refuses…", "a snapshot is a whole, checked copy…", the "applied" tests table by table, "what it refuses", "the command itself") |
| AM4 | A merge is soft and loses nothing: the merged row stays, disabled, with `merged_into`; every dropped row and overwritten value is in an append-only record; a second run does nothing (D228) | migration 031 (`users.merged_into` with its check, `account_merges` and its triggers); `services/account-merge.ts` | server `account-merge.test` ("the merged row stays…", "nothing that signed the loser in is carried across; it is all in the record", "is recorded once, for good…", "asked for again, it says \"already merged\"…", "a row can only be merged if it is disabled too…") |
| AM5 | A sign-in that proves possession and still finds a merged account (its provider identity, its upstream subject, its verified address) lands in the account it was merged into; the merged account's own password signs nobody in (D228) | `repos/users.ts` `followMerge`; `auth/external-identity.ts`; `routes/auth.ts` `POST /api/auth/signin` | server `account-merge.test` ("followMerge", "nothing that signed the loser in is carried across…"); `auth-apple.test` "an account merged into another leads there…"; `upstream.test` "an account merged into another leads there…" |

## Deleting your own account (2026-11-24, D229)

| # | Requirement | Code | Test |
|---|---|---|---|
| DA1 | Settings has a Delete account action that says what happens, asks for the password (or the word DELETE where there is none), then forgets this device and goes to sign in (D229) | `apps/web/src/pages/SettingsPage.tsx` (`DeleteAccount`); `lib/api.ts` `deleteAccount` | web `SettingsPage.delete.test` (all four tests) |
| DA2 | `POST /api/me/delete` needs a signed-in person and their proof, is rate limited per person, and ends every session, socket and the cookie (D229) | `apps/server/src/routes/auth.ts`; `packages/shared` `DeleteAccountBodySchema` | server `account-deletion.test` ("needs a signed-in person, and proof of the password…", "is rate limited per person…", "an account with no password confirms with the word DELETE, typed", "removes what is personal, ends every session and socket…") |
| DA3 | What is theirs alone is deleted and the address freed; what they shared with a club stays as a Former member; every column that references a user has a decision (D229) | `apps/server/src/services/account-deletion.ts` (`ERASED`, `CLEARED`); migration 032 | server `account-deletion.test` ("removes what is personal…", "leaves their notes and messages in the club…", "has a decision for every column that references a user…") |
| DA4 | A club they own goes to its longest-standing member; one they were alone in is soft-disbanded (D179) (D229) | `services/account-deletion.ts` (`deleteAccount`, `nextOwner`); `services/removal.ts` `disbandClub` | server `account-deletion.test` ("hands a club to the member who has been in it longest…", "disbands a club they were the only member of…") |
| DA5 | A merge record loses what it archived about a deleted person and stays append-only otherwise (D229) | migration 032 (`account_merges_no_update`) | server `account-deletion.test` ("erases what a merge archived about them…") |
| DA6 | The privacy policy tells how to delete the account, what goes and what stays, and the Apple token only where Apple is configured (D229) | `apps/server/src/services/privacy-policy.ts` (`delete` section) | server `privacy.test` ("says how to delete your account in the app…") |

## Now Playing actions in CarPlay (D235)

| # | Requirement | Code | Test |
|---|-------------|------|------|
| CP8 | A car listener can react at the current audiobook position; the tap is saved before sending and retries keep its client ID | `apps/mobile/src/carplay/carActions.ts`, `reactionFile.ts`, `reactionOutbox.ts`; `apps/server/src/routes/reading.ts` | mobile `carActions.test`; server `comments.test` (reaction-only, idempotent with a client ID) |
| CP9 | A pending car reaction belongs to its original account and sign-out clears it | `apps/mobile/src/carplay/reactionOutbox.ts`; `apps/mobile/src/audio/appAudio.ts`; `apps/server/src/auth/plugin.ts` | mobile `carActions.test` (different account, sign-out during a send); server `auth.test` (changes refused after session changes) |
| CP10 | Native actions read the live audiobook position and control playback. Explicit speed choices appear in player order on the phone when it owns the same book and account. The Sleep sheet shows the remaining time or chapter end, offers Turn off first, and confirms when playback stops. The phone follows the applied sleep mode. A car timed choice can replace track-end sleep without allowing party advance. The quick Sleep control turns either active mode off. Sleep and speed also work while the next chapter loads. Expiry keeps automatic playback paused through a chapter change or a spoken answer. A chapter selection after expiry starts playback | `apps/mobile/src/audio/NativeAudioEngine.ts`; `apps/mobile/src/carplay/carActions.ts`; `apps/web/src/player/AudioProvider.tsx` | mobile `NativeAudioEngine.test` (sleep expiry, a chapter tapped after expiry, speed acknowledgements, track-end to timed in solo and party playback), `carActions.test` (active title, Off and Cancel, confirmation), `appAudio.test` (turn off chapter-end sleep without an action sheet, apply sleep and speed while the next chapter loads); web `AudioProvider.test.tsx` (capped rate, no echo, no party override, canceled and newer sleep deadlines, following a native chapter advance after changing the mode) |

## Listening actions in the reader (D236)

| # | Requirement | Code | Test |
|---|---|---|---|
| LA1 | Ask Cal is one tap from the dock or its sheet, by name and by his own sign (D369), opens the book's conversation and saves the audiobook's place first | `player/ReaderDock.tsx`, `player/ListeningActions.tsx` (`AskListeningCal`) | e2e `dock-listening.spec` "the reader dock opens book-scoped Cal and pins reactions and notes to the audiobook" |
| LA2 | Six reactions and Note here in Now Playing pin to the audiobook's place | `player/ReaderDock.tsx`, `player/ListeningActions.tsx` | e2e `dock-listening.spec` "the reader dock opens book-scoped Cal and pins reactions and notes to the audiobook" |
| LA3 | One tap in Now Playing starts a voice note at the narrator's place. Recording pauses this listener's audiobook and attaching the recording resumes it | `player/ReaderDock.tsx`, `components/NoteMediaComposer.tsx`, `components/VoiceRecorder.tsx` | e2e `dock-listening.spec` "a voice note starts recording in one tap from the reader’s Now Playing sheet" |
| LA4 | Now Playing offers capture to older shells that report no connection state. When the shell reports an active connection, the recorder shuts down and any stream returned by a pending permission request stops | `player/native-bridge.ts` (`listeningCaptureAllowed`), `components/NoteMediaComposer.tsx`, `components/VoiceRecorder.tsx` | web `NoteMediaComposer.test` "voice capture from the listening sheet" |

## The narrator's words in the player (D240)

| # | Requirement | Code | Test |
|---|---|---|---|
| LW1 | The full player and reader sheet offer a bounded, scrollable view of the narrator's words, follow the active sentence, and seek when a line is selected | `player/ReadAlong.tsx`, `styles/app.css` (`readalong-words`) | e2e `player-words.spec` "the words view follows playback and seeks in the full player and reader sheet" |
| LW2 | The active sentence remains in view after resize, the words panel respects reduced motion, and its height stays constant on the short final page | `player/ReadAlong.tsx`, `styles/app.css` (`readalong-words`) | e2e `player-words.spec` checks the viewport, the last page, and keyboard focus on returning to the narrator |
| LW3 | Playback updates in the same track reuse the prepared sentence list | `player/ReadAlong.tsx` | web `ReadAlong.test` "prepares the track once while playback updates within a sentence" |
| LW4 | Keyboard focus stays inside the words panel if playback advances to a track with no words | `player/ReadAlong.tsx` | web `ReadAlong.test` "keeps focus in the panel when the next track has no words" |

## Web performance in pull requests (D234)

| # | Requirement | Code | Test |
|---|---|---|---|
| PERF1 | Startup JavaScript and the service worker's install stay within their transfer budgets | `e2e/perf/asset-budgets.mjs` | `Web performance` builds the app and checks both budgets |
| PERF2 | The signed-in library and EPUB reader clear the mobile audit floors over three cold runs (D253) | `e2e/lighthouse/run.mjs` | `Web performance` checks the audited routes loaded, records every report, and scores the median after the browser checks run |

## Cold Home navigation (D238)

| # | Requirement | Code | Test |
|---|---|---|---|
| HOME1 | A signed-in member can open Home before the club-list refresh finishes, and receives only their own clubs | `apps/web/src/main.tsx`, `App.tsx`, `lib/queries.ts`; `apps/server/src/routes/auth.ts` | `e2e/perf/cold-home.spec.ts` ("a one-club member sees their library while the club list is still refreshing"); server `auth.test.ts` ("includes only the signed-in member's clubs…") |
| HOME2 | Home can reopen offline when the service worker started after the first session request | `apps/web/src/lib/queries.ts` | `e2e/perf/cold-home.spec.ts` ("Home can open offline after the service worker took control during the first session request"); web `queries.test.ts` ("keeps the Home session snapshot separate from its club list") |
| HOME3 | The session can seed a missing club list, including an empty one, and the app refreshes that seed. Existing club data takes precedence and a normal session waits for the club list | `apps/web/src/lib/queries.ts` (`useClubs`) | web `queries.test.ts` ("useClubs on cold Home") |

## Install payload and offline books (D239)

| # | Requirement | Code | Test |
|---|---|---|---|
| PERF3 | Install omits the public landing previews, while a downloaded book opens from a new offline tab and its queued note survives reload and reconnect | `apps/web/vite.config.ts` and the usual reader/outbox paths | `e2e/perf/offline-install.spec.ts` on the seeded production stack in `Web performance` |

## Reliable playback starts and chapter lists in CarPlay (D241)

| # | Requirement | Code | Test |
|---|-------------|------|------|
| CP11 | A car selection opens Now Playing after playback starts. A terminal failure hands playback back at the proper chapter and never counts a skipped gap as listened. Sign-out and a later phone selection cancel the next chapter's pending source lookup. A failed phone advance reports an error and Play retries that chapter | `apps/mobile/src/carplay/CarPlayDriver.ts`, `apps/mobile/src/audio/NativeAudioEngine.ts`, `apps/web/src/player/AudioProvider.tsx` | mobile `carplay.test`, `NativeAudioEngine.test` (held seek, terminal error, pending chapter lookup canceled by sign-out or a new phone source, and failed phone advance retried by Play); web `AudioProvider.test` (chapter handoff, read spans and clearing a retried track's error) |
| CP12 | The chapters follow a newly active audiobook, with no old book shown while the new queue is unavailable | `apps/mobile/src/carplay/CarPlayDriver.ts`, `model.ts` | mobile `carplay.test` (switch from book A to book B) |
| CP13 | A protected saved queue is reloaded when the car connects or the app activates | `apps/mobile/src/carplay/keptQueues.ts`, `CarPlayDriver.ts`, `apps/mobile/src/audio/appAudio.ts` | mobile `carplay.test` (failed read and successful retry on connect) |

## Prepared CarPlay questions and fallback controls (D245)

| # | Requirement | Code | Test |
|---|-------------|------|------|
| CP14 | A tap awaits the current account's progress acknowledgement. It can read and retry the saved position up to twice within the original deadline. Each retry must use the same edition and track within one second of the tap. Only an absent saved place warrants a guarded write | `apps/mobile/src/audio/BackgroundProgress.ts`, `apps/mobile/src/carplay/CarCal.ts`, `apps/server/src/routes/reading.ts`, `apps/server/src/services/progress.ts` | mobile `BackgroundProgress.test` and `CarCal.test` (later place, a second read, guarded first write, normal save deadline); server `car-cal.test` (auth, precondition and strict write ordering) |
| CP15 | Prepared spoken answers use only gated recent passages or open notes. Generation and private audio are bounded, and updated clients receive audio alone | `apps/server/src/routes/car-cal.ts`, `apps/server/src/cal/spoken-questions.ts`, `packages/shared/src/api/car-cal.ts` | server `car-cal.test` (model, speech, payload limits and old-client reply) |
| CP16 | Text, voice and car questions share the per-person allowance and monthly budget. At most four car attempts per minute can use that allowance once the saved place matches. Partial provider streams count toward the budget | `apps/server/src/routes/cal.ts`, `cal-voice.ts`, `car-cal.ts`, `apps/server/src/cal/anthropic.ts` | server `car-cal.test` (402, shared allowance, uncharged stale-place conflicts and the separate car ceiling), `anthropic.test`, `sol.test` |
| CP17 | Car speech uses the audiobook player and suspends book transport. Only a nearby return seek releases the player. A far miss preserves progress and hands back the audiobook or reports a paused error | `apps/mobile/src/carplay/CarCal.ts`, `apps/mobile/src/audio/NativeAudioEngine.ts` | mobile `CarCal.test`, `NativeAudioEngine.test` (end ordering, seek miss, page-owned restore, edition change and disconnect), `carActions.test` |
| CP18 | Car features have a path without action sheets or the voice screen, hide Ask Cal when the server disables it and remove abandoned speech clips at launch | `apps/mobile/src/carplay/carActions.ts`, `CarCal.ts`, `spokenFile.ts`, `apps/mobile/src/audio/appAudio.ts` | mobile `carActions.test`, `CarCal.test`, `spokenFile.test`, `appAudio.test` (timeout, coalescing, older server and session changes); server `car-cal.test` |

## CarPlay capture state for the iOS page (D248)

| # | Requirement | Code | Test |
|---|-------------|------|------|
| CP19 | The page receives the CarPlay state in its bootstrap and sees each new value before its change event | `apps/mobile/src/audio/appAudio.ts`, `apps/mobile/src/webview/BookClubWebView.tsx`, `injected.ts` | mobile `injected.test` |
| CP20 | A known CarPlay connection blocks new WebView streams, stops live tracks and rejects a grant requested before the connection | `apps/mobile/src/webview/injected.ts` | mobile `injected.test` (live and pending captures) |
## Word timing in the player (D244)

| # | Requirement | Code | Test |
|---|---|---|---|
| WT1 | An opt-in request serves matched word timestamps indexed by display text, with the existing read-along membership gate and private cache policy | `shared/src/timeline/forced.ts`, `services/align-worker.ts`, `repos/readalong.ts`, `routes/readalong.ts` | server `readalong.test` "returns matched word times when requested, with offsets in the displayed sentence" and "outsiders and the signed-out get nothing" |
| WT2 | The full player and the reader sheet highlight a timed word while it sounds and keep sentence-level highlighting between words | `player/ReadAlong.tsx`, `lib/queries.ts` (`useReadAlong`) | web `ReadAlong.test` "highlights a matched word while it sounds and clears it in the gap", "wakes at the word boundary between playback updates from the iOS shell" (D260); e2e `player-word-timings.spec` "the spoken word is highlighted in the full player and reader sheet" |
| WT3 | The words view keeps its sentences after a timing request fails, and can highlight a short word between native playback reports | `lib/queries.ts` (`useReadAlong`), `player/ReadAlong.tsx`, `player/native-bridge.ts` (`audioDisplayClock`) | web `queries-readalong.test` "keeps cached sentences when the optional word timing request fails" and `ReadAlong.test` "wakes at the word boundary between playback updates from the iOS shell", "resamples a playing native seek before the next playback report and re-arms at completion" (D260) |

## Note and reply capture during CarPlay (D249)

| # | Requirement | Code | Test |
|---|---|---|---|
| NC1 | The note and reply composer withholds voice and the video picker on a reported CarPlay connection. An unreported state or disconnect permits capture | `components/NoteMediaComposer.tsx`, `player/native-bridge.ts` | web `NoteMediaComposer.test` |
| NC2 | A reported connection stops a live recording in the connection event. The text draft and a completed recording preview can still be used | `components/VoiceRecorder.tsx`, `components/NoteMediaComposer.tsx` | web `NoteMediaComposer.test`; e2e `media-notes.spec` “CarPlay connection stops ordinary note capture and leaves the text draft open” |

## Dictation (D233)

| # | Requirement | Code | Test |
|---|---|---|---|
| VO1 | Dictate into an editable chat draft and send it explicitly | `components/DictationButton.tsx`, `live/ChatComposer.tsx` | e2e `chat-dictation.spec` |
| VO2 | Only a club member can transcribe a bounded recording. Count it against the voice limit and both Cal budgets. Return the text privately. | `routes/dictation.ts`, `cal/voice/dictation-audio.ts`, `cal/voice/transcription.ts` | server `dictation.test` |
| VO3 | The privacy policy describes dictation and its configured speech provider with Cal on or off | `services/privacy-policy.ts` | server `privacy.test` |
| VO4 | Dictate a written question for Cal and edit it before starting a conversation | `cal/CalPanel.tsx`, `components/DictationButton.tsx` | e2e `cal-dictation.spec` |
| VO5 | A reported CarPlay connection withholds dictation without pausing the book and discards an unfinished clip | `components/DictationButton.tsx`, `player/native-bridge.ts` | web `DictationButton.test`; e2e `chat-dictation.spec` |
| VO6 | A Cal voice connection supports silence, follow-up turns, interruption and the spoken stop command while membership is current. The player and reader dock confirm the relevant book place, and CarPlay or a hidden page cancels capture. Hands-free stops after eight provider turns or ten minutes, samples room noise and waits for reply echo to settle. In hands-free mode, except on iOS and in the native shell, the microphone stays open through the reply, and a voice over it stops the reply and the generation within 300 ms and starts the next recording; a stop that hears no one returns to listening. In push-to-talk, on the same browsers, the microphone and the socket are kept between presses of one session for 30 seconds after the release and after the reply, and let go of on every exit (D362). | `routes/cal-voice.ts`, `cal/voice/pipeline.ts`, `cal/useCalVoice.ts`, `cal/speech-end.ts`, `cal/speak-over.ts`, `player/ListeningActions.tsx` (D273, D361, D362) | server `cal-voice-turns.test`; web `useCalVoice.test`, `useCalVoice.speak-over.test`, `useCalVoice.reuse.test`, `speak-over.test` (synthetic echo and voice fixtures: silent in 30 of 30 echo runs, the voice heard in 30 of 30 within 300 ms with the player readable, over a reply of three clips on one element; without it, heard in 25 of 30 and within 300 ms in 24 of 30), `CalPanel.test`, `ListeningActions.test`; e2e `cal-voice.spec`; a real speaker, room and phone are not covered |
| VO26 | A completed spoken Cal answer refreshes the open private history, including earlier saved replies missed during a disconnect (D341) | `routes/cal-voice.ts`, `cal/useCalVoice.ts`, `cal/CalPanel.tsx` | Server `cal-voice-turns.test` matches the completion ID to gated history. Web `CalPanel.test` refuses a snapshot without the saved answer. E2E `cal-voice.spec` interrupts a committed typed reply and recovers it after push-to-talk. |
## Audiobook-only words (D250)

| # | Requirement | Code | Test |
|---|---|---|---|
| AW1 | A member can fetch timed words of the audiobook’s own transcript without a text edition. A foreign account or anonymous request receives no words. The response is private and never stored | `routes/readalong.ts`, `services/readalong.ts`, `services/align-worker.ts`, `repos/books.ts` | server `spoken-words.test` |
| AW2 | The words view follows, highlights and seeks in an audiobook with no text edition, including across transcript windows | `player/ReadAlong.tsx`, `lib/queries.ts` | e2e `spoken-words.spec` |
| AW3 | Repeated windows reuse finished work, distinct windows read one at a time, a replaced transcript is never served from the earlier cache, and the per-member route rate limit leaves other members free to read | `routes/readalong.ts`, `services/readalong.ts`, `services/aligner.ts` (D261) | server `spoken-words.test` |
| AW4 | The expanded transcript holds its height and focus while a window loads, offers a retry after the first busy response, and highlights an across-boundary word on either side | `player/ReadAlong.tsx`, `lib/queries.ts` (D250) | e2e `spoken-words.spec` |
| PL63 | Browsing audiobook words holds the chosen page during a natural window transition (D314) | `ReadAlong.tsx` | `e2e/tests/spoken-words.spec.ts` plays through five minutes while browsing an earlier page, then resumes live words on Follow |
| PL64 | Earlier and Later sentences browse adjacent transcript windows without seeking the audiobook (D316) | `ReadAlong.tsx` | `e2e/tests/spoken-words.spec.ts` holds the previous window, then checks the last and first pages and verifies the paused audio position |
| PL66 | Narrated sentence buttons only seek the audiobook shown in the full player (D317) | `ListenPage.tsx`, `ReadAlong.tsx` | `e2e/tests/spoken-words.spec.ts` holds an incoming book’s saved place, browses while the previous book plays and jumps, then seeks the incoming audiobook after it loads |
| PL73 | The raw transcript stays on the same page and clears its current marker between spoken phrases (D328) | `ReadAlong.tsx` | `e2e/tests/spoken-words.spec.ts` follows a real pause in LibriVox Alice and checks that the marker clears and returns when speech resumes |
| PL74 | A ready adjacent transcript window follows speech onset through a quiet rollover (D330) | `ReadAlong.tsx` | `e2e/tests/spoken-words.spec.ts` crosses the real 600-second boundary during a quiet interval, then seeks directly into the same interval |
| LW5 | A compact read-along preview stays empty after the printed text ends | `player/ReadAlong.tsx` | web `ReadAlong.test` “shows no compact preview when a track is past the printed text” |

## Chapters and listening controls inside the reader (D254)

| # | Requirement | Code | Test |
|---|---|---|---|
| LC1 | Now Playing has the same chapter steps as the full player, including several chapters inside one file. Choosing a chapter preserves the saved place until Play | `player/ReaderDock.tsx`, `player/ListeningChapterList.tsx`, `player/now-playing.ts` | e2e `player-chapters.spec` with a three-chapter M4B |
| LC2 | Speed and sleep remain available in Now Playing. During a chapter look Cal opens using the saved place, and Back returns the player to it | `player/ReaderDock.tsx`, `player/AudioProvider.tsx`, `player/ListeningActions.tsx` | e2e `player-chapters.spec` |
| LC3 | Confirming this book for Cal delivers its queued progress even if another book’s send needs a retry | `lib/outbox.ts`, `player/AudioProvider.tsx` | web `outbox.test` |

## Listen together from the reader (D256)

| # | Requirement | Code | Test |
|---|---|---|---|
| LP1 | Two club members can start and join listening together inside the reader, then share playback after closing their Now Playing sheets, including when the voice observer cannot load | `player/ReaderDock.tsx`, `live/PartyBar.tsx`, `player/AudioProvider.tsx` | e2e `reader-party.spec` |
| LP2 | An existing voice room can inform party playback without the sheet open, and leaving it restores volume and ends speaking reports | `player/PartyVoiceSync.tsx`, `player/AudioProvider.tsx` | web `PartyVoiceSync.test` |
| LP3 | Chat in the reader opens the existing Join voice control | `reader/EpubReader.tsx`, `live/ChatSheet.tsx` | e2e `reader-party.spec` |

## Reactions while listening (D258)

| # | Requirement | Code | Test |
|---|---|---|---|
| LR1 | A posted reaction can animate after success. A failed post can be retried. Reduced motion, an unavailable motion preference or a rejected animation leaves the accepted message visible | `player/ListeningActions.tsx` | e2e `player-reactions.spec` |
| LR2 | Friends’ standalone reactions are shown at recently heard places after server reveal. Seeking across revealed or withheld reactions does not show either. A note with a reaction still has one note cue | `player/PassingReactions.tsx`, `player/native-bridge.ts`, `player/tracks.ts`, `player/ListenPage.tsx`, `player/ReaderDock.tsx` | e2e `player-reactions.spec`; web `PassingReactions.test` |
| LR3 | Keyboard activation starts a recording directly and focus returns to the sheet after it is posted | `player/ReaderDock.tsx`, `components/NoteMediaComposer.tsx` | e2e `dock-listening.spec` |
| LR4 | Listening settings can disable passing reaction notices on this device in both player surfaces. Enabled notices use the polite Messages region | `player/SpeedControl.tsx`, `player/reaction-notices.ts`, `player/PassingReactions.tsx` (D262) | e2e `player-reactions.spec` |
| LR5 | The stored reaction preference survives sign-out. A memory-only preference made while storage failed is cleared | `lib/offline.ts`, `player/reaction-notices.ts` (D262) | web `reaction-notices.test` and `offline.test`, e2e `player-reactions.spec` |

## Car bookmarks and queue protection (D252)

| # | Requirement | Code | Test |
|---|-------------|------|------|
| CP21 | Now Playing saves a private bookmark. Chapters opens the saved track and offset after restart | `apps/mobile/src/carplay/carActions.ts`, `CarPlayDriver.ts`, `model.ts`, `keptQueues.ts` | mobile `carActions.test`, `carplay.test` (offline reopen and sign-out) |
| CP22 | A queue refresh protects saved bookmarks until the file can be read and retries failed writes on a later queue report, reconnect or foreground event. Sign-out clears the previous file before the new account saves, including when removal can fall back to overwriting it with an empty queue. Native publish throws log one warning per failure streak and can be retried | `apps/mobile/src/carplay/keptQueues.ts`, `CarPlayDriver.ts` | mobile `carplay.test` (delayed and repeated reads, refused writes, sign-out before read and across pending write, failed removal, failed publish and recovery) |
| CP23 | Canceling a pending car start restores prior page playback. If the player fails to open or seek near the saved place, report it as paused and retry the saved or scrubbed place on explicit Play. An elapsed timer or a Pause during the return seek leaves playback paused. Changing the source or account clears the pending retry | `apps/mobile/src/audio/NativeAudioEngine.ts`, `apps/web/src/player/AudioProvider.tsx`, `native-bridge.ts` | mobile `NativeAudioEngine.test` (pending lookup, setup failure, missed seeks, network fallback, sleep, Pause, scrub, source and account changes, page opening error); web `AudioProvider.test.tsx` (Seek before Play, older shell) |

## CarPlay stream startup (D255)

| # | Requirement | Code | Test |
|---|-------------|------|------|
| CP24 | Continue can request its account-bound ticket during progress lookup. Callers with the same ticket key share a request and each gets a separate 15-second wait | `apps/mobile/src/audio/NativeAudioEngine.ts`, `mediaTicket.ts`, `apps/mobile/src/carplay/CarPlayDriver.ts` | mobile `NativeAudioEngine.test`, `mediaTicket.test` (overlap, slow phone and joined request); server `media-tickets.test` (account mismatch) |

## Car reaction delivery and page takeover (D257)

| # | Requirement | Code | Test |
|---|-------------|------|------|
| CP25 | Sheet reactions have visible labels and close after selection. The quick heart confirms its save while no newer screen action is active. Full or inaccessible storage preserves previously saved taps | `apps/mobile/src/carplay/carActions.ts`, `reactionFile.ts` | mobile `carActions.test` (late feedback), `reactionFile.test` |
| CP26 | An expired session keeps its reactions. A reported signed-in account sends its own pending taps as soon as the old drain settles and holds other owners' taps on disk | `apps/mobile/src/carplay/reactionOutbox.ts`, `apps/mobile/src/widgets/NativeExtras.ts`, `apps/web/src/lib/native-widgets.ts` | mobile `carActions.test` (401, cross-account refresh, aborted send and immediate new-account drain), `NativeExtras.test`; e2e `widgets.spec` (authenticated bridge account) |
| CP27 | Page play supersedes an unfinished car tap, including a load with play intent. If a passive page load replaces the car's starting player, the car reports the failure | `apps/mobile/src/audio/NativeAudioEngine.ts`, `appAudio.ts`, `apps/mobile/src/carplay/CarPlayDriver.ts`, `apps/web/src/player/AudioProvider.tsx`, `native-bridge.ts` | web `native-bridge.test` (intent before play); mobile `NativeAudioEngine.test` (ownership), `carplay.test` (failure message) |
| CP28 | A nonzero car start holds playback until an exact or tolerant seek gets close to the requested position. A position miss preserves the downloaded file. A reported source error can still fall back | `apps/mobile/src/audio/NativeAudioEngine.ts` | mobile `NativeAudioEngine.test` (tolerant boundary, two misses, delayed source error) |
| LR4 | Listening settings can disable passing reaction notices on this device in both player surfaces. Enabled notices use the polite Messages region | `player/SpeedControl.tsx`, `player/reaction-notices.ts`, `player/PassingReactions.tsx` (D262) | e2e `player-reactions.spec` |
| LR5 | The stored reaction preference survives sign-out. A memory-only preference made while storage failed is cleared | `lib/offline.ts`, `player/reaction-notices.ts` (D262) | web `reaction-notices.test` and `offline.test`, e2e `player-reactions.spec` |
| VO9 | Spoken Cal and live voice release their microphones on a reported CarPlay connection, including pending capture. Live voice explains when a microphone disconnect ends the session | `cal/useCalVoice.ts`, `cal/CalPanel.tsx`, `live/livekit.ts`, `lib/media-capture.ts` (D243) | web `useCalVoice.test`, `CalPanel.test`; e2e `live.spec` |

## Club search (D251)

| # | Requirement | Code | Test |
|---|---|---|---|
| VO7 | One club search returns only member-visible books, read chapters, open notes and open chat messages. Hidden matches produce no hits or counts. Chat scans are bounded and requests are rate-limited by member and club. | `routes/search.ts`, `repos/chat.ts`, `services/gating.ts`, `services/chat.ts` (D251) | server `club-search.test` |
| VO8 | Club search opens with slash, keeps tab focus in the dialog, navigates hits with the arrow keys and Enter, and accepts microphone dictation with audiobook playback paused during capture | `search/SearchLauncher.tsx`, `search/SearchDialog.tsx`, `components/Modal.tsx`, `components/DictationButton.tsx` (D251) | e2e `club-search.spec` |

## PDF worker kept with a PDF (D242)

| # | Requirement | Code | Test |
|---|---|---|---|
| PERF4 | The PDF worker comes with saved PDFs, including when a device installs an update after keeping one | `apps/web/pdfjs-resources.ts`, `lib/pdf-worker.ts`, `lib/pdf.ts`, `sw.ts` | `e2e/perf/offline-pdf-install.spec.ts` on the seeded production stack in `Web performance` |

## Composer drafts (D263)

| # | Requirement | Code | Test |
|---|---|---|---|
| VO10 | On this device a member recovers unsent chat text in the same club, channel and thread and unsent Cal text in the same conversation or new-question book context. Pressing Send offline, failing to create the first conversation, or hitting a Cal rate or spending limit keeps the Cal draft. | `live/ChatPanel.tsx`, `cal/CalPanel.tsx`, `lib/composer-drafts.ts` (D263) | e2e `composer-drafts.spec` and `cal-interrupted-reply.spec`, web `CalPanel.test`, server `cal-threads.test` |
| VO11 | Chat and Cal composers fit a smaller visual viewport. At the bottom of their message history the newest item stays visible while composing. A reader scrolled back keeps their place. | `live/ChatPage.tsx`, `components/Modal.tsx`, `cal/cal.css`, `lib/scroll-viewport.ts` (D270) | e2e `composer-viewport.spec` |
| VO12 | Chat and Cal request a Send return key, keep Shift+Return for a line break, and defer to a composing input method | `live/ChatComposer.tsx`, `cal/CalPanel.tsx` (D270) | e2e `composer-viewport.spec` |
| PERF4 | The PDF worker comes with saved PDFs, including when a device installs an update after keeping one | `apps/web/pdfjs-resources.ts`, `lib/pdf-runtime.ts`, `lib/pdf.ts`, `sw.ts` | `e2e/perf/offline-pdf-install.spec.ts` on the seeded production stack in `Web performance` |
| PERF5 | The PDF library module is kept with its worker for the first offline draw and when an existing PDF installation updates (D246) | `apps/web/pdfjs-resources.ts`, `lib/pdf-runtime.ts`, `sw.ts` | `e2e/perf/offline-pdf-install.spec.ts` on the seeded production stack in `Web performance` |

## Fonts in the offline install (D247)

| # | Requirement | Code | Test |
|---|---|---|---|
| PERF6 | The app installs its reader fonts and skips unused font faces. A kept book still opens offline and its queued note syncs on reconnect | `apps/web/vite.config.ts` | `e2e/perf/offline-install.spec.ts` checks the precache and opens a downloaded EPUB in a fresh offline tab |

## Library summary reads (D271)

| # | Requirement | Code | Test |
|---|---|---|---|
| PERF8 | Opening a club library uses a bounded number of database calls and keeps the same per-book formats, member progress and meeting answers | `apps/server/src/routes/books.ts` and `apps/server/src/services/books.ts` | server `library-batch.test.ts` exercises a one- and 100-book library over HTTP. `authz.test.ts`, `removal.test.ts` and `meetups.test.ts` cover the existing boundaries |
## CarPlay build 8 (D265–D268)
## CarPlay builds 8 and 9 (D265–D268)

| # | Requirement | Code | Test |
|---|-------------|------|------|
| CP29 | Both iOS scenes use one bundle and one React Native host. An unresponsive updates controller releases the scenes on the eight-second fallback without a later restart | `apps/mobile/plugins/with-carplay.ts`, `plugins/carplay/BookClubCarPlaySceneDelegate.swift`, `modules/book-club-native/ios/CarPlayStartupGate.swift` | mobile `carplay-plugin.test` (SDK template wiring); `test-carplay-swift.sh` (no callback, late callback, timer after success); parked cold and simultaneous starts on an iPhone |
| CP30 | The current native connection is readable before the first page and precedes taps on subscribe | `apps/mobile/modules/book-club-native/ios/CarPlayConnection.swift`, `BookClubNativeModule.swift`, `apps/mobile/src/audio/appAudio.ts` | `test-carplay-swift.sh` (subscribe and tap order), mobile `appAudio.test` (early state and queued edges) |
| CP31 | CarPlay denies capture at the native edge and when queued audio modes and camera presentations run. A late file result never reaches the page's handlers | `patches/react-native-webview@14.0.1.patch`, `patches/expo-audio@58.0.10.patch`, `apps/mobile/plugins/carplay/BookClubCarPlaySceneDelegate.swift`, `apps/mobile/src/webview/injected.ts`, `apps/web/src/components/NoteMediaComposer.tsx` | portable Swift audio query, mobile `injected.test`, e2e `media-notes.spec`; parked camera and microphone checks |
| CP32 | Up Next follows the playing book while Chapters can show a different book | `apps/mobile/src/carplay/model.ts`, `apps/mobile/modules/book-club-native/ios/CarPlayModel.swift`, `CarPlayController.swift` | mobile `carplay.test`, `test-carplay-swift.sh` (older model and explicit null) |
| CP33 | A capped chapter list keeps the bookmark and the final chapter when both fit | `apps/mobile/modules/book-club-native/ios/CarPlayModel.swift` | `test-carplay-swift.sh` (one to four slots); parked long-chapter list |
| CP34 | The App Group publishes the current snapshot and bounded cover data together. A replacement invalidates the readers' caches and a late fetch cannot restore data from a cleared account | `apps/mobile/modules/book-club-native/ios/WidgetPublicationStore.swift`, `NowPlayingController.swift`, `apps/mobile/targets/widgets/Snapshot.swift`, `apps/mobile/targets/messages/API.swift`, `apps/mobile/src/widgets/NativeExtras.ts` | `test-carplay-swift.sh` (atomic replacement, cover limit, clear, reopen and stale write); mobile `NativeExtras.test` (generation API and build 7 fallback) |
| CP35 | Clean store prebuild gives the app, widget, Messages and watch their own manual distribution profiles, and preserves the workspace manifests | `apps/mobile/plugins/with-manual-signing.ts`, `app.config.ts`, `scripts/prebuild.sh` | mobile `manual-signing.test` (generated project's Debug and Release configurations and byte-identical package.json) |
| CP36 | A known account change stops the previous native playback and clears its queue and position, and aborts old Cal and media-ticket requests before the new car snapshot appears. A cold launch restores the matching queue, bookmark and publication. A confirmed account removes a foreign queue file when it can be read and preserves a current queue while stopping stale car playback. A live handoff shares the player and its place only between queues for the same book, edition and account | `apps/mobile/src/audio/appAudio.ts`, `NativeAudioEngine.ts`, `apps/mobile/src/widgets/{NativeExtras,widgetSnapshot}.ts`, `apps/mobile/src/carplay/{model,keptQueues}.ts` | mobile `appAudio.test` (active player, shared book, delayed covers, in-flight requests, same-account restart and protected file), `NativeExtras.test` (persisted snapshot owner and legacy report), `NativeAudioEngine.test` (play, seek and disconnect during a different account’s same-edition session) |
| CP37 | A car connecting to a release build starts JavaScript without unwrapping React Native's nil dev-menu default (D345) | `apps/mobile/plugins/carplay/BookClubCarPlaySceneDelegate.swift` | mobile `carplay-plugin.test` (no unwrap of the default, empty configuration fallback); build 9 TestFlight crash log symbolicated to the unwrap at the old line 37 |

## Secondary pages on demand (D275)

| ID | Requirement | Code | Verification |
|---|---|---|---|
| PERF9 | Cold Home skips the secondary page group. A kept book's details still open when that route is first visited offline | `apps/web/src/App.tsx`, `apps/web/src/pages/SecondaryPages.ts` | `e2e/perf/cold-startup.mjs` measures the first card and the first tap into details; `e2e/perf/offline-install.spec.ts` opens the details from a fresh offline tab |

## Exact EPUB pagination (D269)

| # | Requirement | Code | Test |
|---|---|---|---|
| PERF7 | Browsers without idle callbacks can continue exact EPUB pagination on the next task after a counting slice (D269) | `reader/epub/pagecount.ts` | web `pagecount.test` ("resumes on the next task…"); `e2e/perf/long-book.spec.ts` on a production build |

## PDF runtime update recovery (D274)

| # | Requirement | Code | Test |
|---|---|---|---|
| PERF14 | An app update retries a transient PDF runtime download once and stops installation if the retry also fails | `apps/web/src/sw.ts` | `e2e/perf/offline-pdf-install.spec.ts` injects one and then two failed asset responses into the production worker |
## Member safety

| # | Requirement | Implementation | Proof |
| --- | --- | --- | --- |
| S1 | Report visible chat, notes and passage reactions. Owners receive a generic alert and can review a reported item despite a block, within the same spoiler gates. A report about an owner's own content conceals the reporter from that owner. | Migrations 034 and 036, `routes/moderation.ts`, `repos/moderation.ts`, chat and note gates, `notifications.ts`, `MemberSafety.tsx` (D264) | Server `moderation.test.ts` and `club-search.test.ts`, browser `member-safety.spec.ts` |
| S2 | Cal names its recipients and needs revocable account consent for text, voice, chat, dictation, meet-up and car requests. Chat history excludes members without a current choice. Book embeddings require a current club grant. The car shows Cal only after confirmation. | Migration 035, `cal/consent.ts`, Cal and dictation routes, in-chat dispatch and indexer, `CalConsent.tsx`, `privacy-policy.ts`, `appAudio.ts` (D272) | Server `cal-consent.test.ts`, `dictation.test.ts` and `privacy.test.ts`, mobile `appAudio.test.ts`, browser `cal-consent.spec.ts`, `chat-dictation.spec.ts` and `club-search.spec.ts` |

## Home shelf covers (D277)

| ID | Requirement | Code | Verification |
|---|---|---|---|
| PERF10 | Multi-club Home lets the browser prioritize visible cover art and load later covers on scroll | `apps/web/src/pages/HomePage.tsx` | `e2e/perf/home-covers.mts` compares cover and text paint, request priorities and a scroll to the last cover |

## Browser audio recovery (D285)

| # | Requirement | Code | Test |
|---|---|---|---|
| PL48 | One Play tap after reconnect reloads the failed chapter at the selected position | `apps/web/src/player/AudioProvider.tsx` | `e2e/tests/offline.spec.ts` interrupts the chapter load, seeks while offline, and checks resumed audio time after one tap |

## Large reader note groups (D282)

| ID | Requirement | Code | Verification |
|---|---|---|---|
| PERF13 | The note sheet mounts a bounded window in a large group, preserves ongoing interactions and can show the full group for browser Find | `apps/web/src/reader/panels.tsx`, `apps/web/src/reader/note-sheet-tab-stops.ts`, `apps/web/src/components/NoteMediaView.tsx` | `e2e/perf/note-sheet.mts` checks the row budget, viewport reachability, keyboard gaps, nested confirmation focus, drafts, media and browser Find. Web performance CI runs its row-budget check. |

## Next-chapter download recovery (D287)

| # | Requirement | Code | Test |
|---|---|---|---|
| PL49 | A transient failure during next-chapter preparation can retry at five-second intervals and play the cached chapter offline | `apps/web/src/player/AudioProvider.tsx` | `e2e/tests/offline.spec.ts` runs three tracks through a real service worker, records HTTP 504 and 200, and plays the third track without a network |
| PL50 | An owner change without player stop gives the new owner a fresh prefetch attempt and discards the stale response | `apps/web/src/player/AudioProvider.tsx` | `AudioProvider.test.tsx` changes owner during a pending download and checks which response reaches the cache |
| PL54 | Playback during a short chapter can keep the next file ready for a connection drop | `apps/web/src/player/AudioProvider.tsx` | `e2e/tests/offline.spec.ts` verifies next-file cache readiness during a four-second chapter and lets playback advance while offline in Chromium and iPhone WebKit |
| PL55 | The default reader shows a failed chapter in its player controls and retries the selected chapter on Play | `apps/web/src/player/ReaderDock.tsx`, `apps/web/src/reader/useReaderAudio.ts` | `e2e/tests/dock-listening.spec.ts` fails the selected chapter offline, checks both alerts and resumes it in one tap after reconnecting |
| PL56 | The reader dock starts the selected audiobook chapter after closing Now Playing, with no saved progress change until Play | `apps/web/src/player/ReaderDock.tsx` | `e2e/tests/dock-listening.spec.ts` verifies the temporary selection, server progress and one-tap Play in Chromium and iPhone WebKit |
| PL57 | The floating mini-player shows a failed chapter while browsing and keeps Play available to retry it | `apps/web/src/player/MiniPlayer.tsx` | `e2e/tests/offline.spec.ts` blocks the next audiobook file while browsing, then verifies one-tap recovery and a cleared alert in Chromium and iPhone WebKit |
| PL67 | The full player displays the playback error only for the audiobook it has loaded | `apps/web/src/player/ListenPage.tsx` | `e2e/tests/offline.spec.ts` holds the incoming book’s saved place after the previous audio fails and then verifies playback on the first tap |
| PL68 | Both phone player surfaces name the next chapter before the listener skips to it (D320) | `apps/web/src/player/now-playing.ts`, `ListenPage.tsx`, `ReaderDock.tsx` | `e2e/tests/player-chapters.spec.ts` checks both visible and accessible titles, seeks to two chapters in a single M4B and confirms there is no preview past the last one |
| PL69 | Previous is available once the second chapter has started, including after a short in-file opening (D190) | `apps/web/src/player/now-playing.ts` | `now-playing.test.ts` checks the boundary before and after an opening chapter ends at two seconds |
| PL61 | The floating player’s Play and Close stay tappable when larger type wraps a chapter error beside Cal | `styles/app.css` (`.mini-player` with an alert) | `e2e/tests/offline.spec.ts` uses a 320px viewport and 200% text, checks Close hit-testing, and retries the same chapter through Play |

## Open at the current audiobook chapter (D310)

| # | Requirement | Code | Test |
|---|---|---|---|
| PL60 | Both chapter lists bring the current item into view and focus it on opening | `ListeningChapterList.tsx`, `ListenPage.tsx` | `e2e/tests/player-chapters.spec.ts` opens both lists at a late chapter in a phone viewport using the keyboard |

## Browser timed sleep (D289)

| # | Requirement | Code | Test |
|---|---|---|---|
| PL51 | A timed sleep deadline at a solo browser chapter boundary leaves the next chapter ready and paused. A paused seek to the boundary clears an expired timer in place. | `apps/web/src/player/AudioProvider.tsx` | `e2e/tests/audio.spec.ts` plays or seeks to a real chapter boundary in Chromium and iPhone WebKit |
| PL52 | A deliberate solo browser Play resumes at the paused position after an elapsed timed sleep deadline, while automatic interruption release leaves playback paused | `apps/web/src/player/AudioProvider.tsx` | `e2e/tests/audio.spec.ts` and `e2e/tests/dock-listening.spec.ts` advance the page clock while paused and check manual and automatic resume in both engines |
| PL70 | A timed browser sleep stays quiet through shared listening updates, and Play lets that member catch up locally (D322) | `apps/web/src/player/AudioProvider.tsx` | `e2e/tests/reader-party.spec.ts` holds the guest through a host seek and through a room-wide resume after paused expiry, then checks one-tap local catch-up |
| PL71 | End-of-track sleep keeps a listener quiet at a file boundary (D323) | `apps/web/src/player/AudioProvider.tsx` | `e2e/tests/reader-party.spec.ts` advances a real two-member party while the guest or host sleeps, checks a paused seek and a rearmed timer, and wakes the sleeper with one local Play |
| PL72 | Host-only rooms advance from the shared clock while the host sleeps (D326) | `apps/server/src/realtime/party.ts`, `apps/server/src/routes/party.ts`, `apps/web/src/player/AudioProvider.tsx` | `apps/server/test/party-manager.test.ts` verifies pauses, last-file stop, control permissions and late ended commands. `e2e/tests/reader-party.spec.ts` plays through two boundaries with the host asleep and wakes the host with one tap. |
| PL79 | The speed sheet shows the room speed and host-only controls for the loaded edition (D332) | `apps/web/src/player/AudioProvider.tsx`, `apps/web/src/player/SpeedControl.tsx` | `e2e/tests/reader-party.spec.ts` checks a held guest’s read-only picker, the server rate after host handoff and editable local speed in another edition |
| PL80 | Shared seek controls reflect host-only authority in the phone player (D333) | `AudioProvider.tsx`, `ListenPage.tsx`, `ReaderDock.tsx`, `MiniPlayer.tsx` | `e2e/tests/reader-party.spec.ts` checks both player surfaces, words and the cross-book footer, then verifies a server-acknowledged seek after host handoff |
| PL81 | A guest’s local browser wake waits for the paused host-only room to resume (D334) | `AudioProvider.tsx` | `e2e/tests/reader-party.spec.ts` wakes a sleeping guest while the room is paused, then verifies actual guest playback after the host resumes |
| PL82 | Phone Play and Pause reflect room authority and preserve local sleep wake (D335) | `AudioProvider.tsx`, `PlayPauseButton.tsx`, `ReaderDock.tsx`, `MiniPlayer.tsx` | `e2e/tests/reader-party.spec.ts` checks guest transport on both player surfaces and the footers, local wake, and a server-acknowledged Play after host handoff |
| PL83 | A browser can start local room playback in a tap after a gesture refusal (D336) | `AudioProvider.tsx`, `PlayPauseButton.tsx`, `ReaderDock.tsx`, `MiniPlayer.tsx`, `useReaderAudio.ts` | `e2e/tests/reader-party.spec.ts` refuses autoplay for a host-only guest, then verifies in-tap playback, retained keyboard focus and the absence of a shared control request |
| PL84 | A guest can retry a failed room file at the shared clock (D337) | `AudioProvider.tsx`, `party-sync.ts` | `e2e/tests/reader-party.spec.ts` aborts the guest file request, advances the host’s place, then verifies the first audio time against the projected clock and no shared command. `party-transport.test.ts` covers an error after metadata and a later room file change |
| PL85 | Local room audio waits for a playback action after gesture refusal (D338) | `AudioProvider.tsx`, `party-sync.ts` | `e2e/tests/reader-party.spec.ts` verifies that opening Speed leaves the browser quiet through sync and delayed metadata, and that a subsequent Play or sleep wake starts it. `party-transport.test.ts` checks that a room file change prepares audio while paused |
| PL86 | The reader player stays readable and usable at 200% text on a narrow phone (D339) | `apps/web/src/styles/formats.css` | `e2e/tests/reader-party.spec.ts` checks the reader sheet’s room explanation, all five transport controls and zero horizontal overflow at 320 pixels, then verifies host handoff |
| PL87 | Failed aligned words show a retry and recover at the current audio place (D340) | `apps/web/src/player/ReadAlong.tsx` | `e2e/tests/readalong.spec.ts` refuses the aligned request, queues a retry offline, then verifies recovered real sentences, stable audio position and keyboard focus |
| PL88 | Media Session Play recovers a blocked or failed local player in a playing room (D336) | `apps/web/src/player/AudioProvider.tsx`, `useMediaSession.ts` | `AudioProvider.test.tsx` invokes the registered Play handler for host-only and open rooms. It checks local file and gesture recovery, expired sleep, and shared Play in a paused room |
| PL89 | An expanded aligned words panel can close during a pending file change (D342) | `apps/web/src/player/ReadAlong.tsx` | `e2e/tests/readalong.spec.ts` holds the next aligned file’s request, closes the panel by keyboard and verifies focus and the selected audio file. `ReadAlong.test.tsx` covers a focused toggle disappearing after an empty response |

## Multi-track time skips (D292)

| # | Requirement | Code | Test |
|---|---|---|---|
| PL53 | A skip across short tracks preserves the requested distance, including during loading, and keeps a paused player paused | `apps/web/src/player/AudioProvider.tsx`, `apps/web/src/player/track-seek.ts` | `e2e/tests/audio.spec.ts` measures both directions and a second skip during a held media request in Chromium and iPhone WebKit. `party-transport.test.ts` verifies the shared transport uses the party position. |

## Shared realtime packets (D281)

| ID | Requirement | Code | Verification |
|---|---|---|---|
| PERF12 | Encode a shared club update once and send it only to its open subscribed sockets | `apps/server/src/realtime/hub.ts` | `e2e/perf/presence-broadcast.mts` measures serializations across 12 real sockets and verifies delivery scope. Server `realtime.test.ts` covers recipient-specific notes and access changes. |
## Chat voice messages (D276)

| # | Requirement | Code | Test |
|---|-------------|------|------|
| VO13 | Club members can record, review, attach, and send audio with chat's spoiler toggle. Unsent audio stays with its scoped draft while chat is open. CarPlay connection refuses new capture and stops active or pending capture. | `live/ChatComposer.tsx`, `live/ChatPanel.tsx`, `components/VoiceRecorder.tsx` | e2e `chat-voice-attachments.spec` |
| VO14 | A recording is privately playable by a current member who may read its message. Hidden views give only the attachment kind. Uploads and byte ranges obey the same membership and spoiler rules. Existing image rows survive the upgrade. | `routes/chat-attachments.ts`, `services/chat-voice.ts`, `services/chat.ts`, migration `037_chat_voice_attachments.sql` | server `chat-voice-attachments.test`, e2e `chat-voice-attachments.spec` |
| VO18 | An owner’s report preview identifies a voice message by kind. Audio access still uses the live chat gate. | `routes/moderation.ts`, `routes/chat-attachments.ts`, `components/MemberSafety.tsx` | server `chat-voice-attachments.test`, e2e `member-safety.spec` |

## Chat send confirmation (D288)

| # | Requirement | Code | Test |
|---|-------------|------|------|
| VO17 | The sender sees a saved message even while chat’s WebSocket is opening. | `live/ChatPanel.tsx` | e2e `chat-threads.spec` with the live socket withheld |
| VO24 | Chat confirms a saved message after a dropped response. Send again in the open panel reuses the ID for an unchanged draft in the same destination and account session (D329). | `apps/web/src/lib/api.ts`, `apps/web/src/live/ChatPanel.tsx`, `apps/server/src/routes/chat.ts` | e2e `chat-threads.spec` drops real responses or returns a gateway error, then verifies one stored ID. An edited draft stores a distinct message. `ChatPanel.test.tsx` checks replies across channel switches, malformed confirmation and account-session clearance. `api.test` checks the retry bound and refusal. `outbox.test` keeps offline reading progress if a separate conflict response loses its body. |
## Long chat histories (D286)

| ID | Requirement | Code | Verification |
|---|---|---|---|
| PERF15 | Long chat channels mount a bounded window with stable paging and voice playback. Show all exposes the loaded rows to browser Find and native keyboard navigation. | `apps/web/src/live/ChatChannelList.tsx`, `ChatPanel.tsx`, and `ChatMessageItem.tsx` | Web performance CI runs `e2e/perf/chat-window.mts --row-budget` and `e2e/perf/chat-voice-window.mts` on Chromium. The full chat fixture also exercises width changes, focus, active edits, reports, quotes, threads and live sends. |

## Chat mention editing (D278)

| # | Requirement | Code | Test |
|---|-------------|------|------|
| VO15 | Picking a different member from the caret inside a recognized mention replaces that full name and preserves the following prose and keyboard focus. The server resolves the new name. | `live/ChatComposer.tsx` (D278) | e2e `chat-mentions.spec` |

## OpenAI transcription (D280)

| # | Requirement | Code | Test |
|---|-------------|------|------|
| VO16 | The optional OpenAI dictation adapter sends a completed clip to the supported file model, returns the transcript and records the model and duration-based charge estimate. | `cal/voice/openai.ts`, `cal/voice/transcription.ts`, `routes/dictation.ts` | server `dictation.test` with the provider response intercepted |


## Playback speed rendering (D279)

| ID | Requirement | Code | Verification |
|---|---|---|---|
| PERF11 | The speed button and sheet follow the chosen speed independently of playhead ticks | `apps/web/src/player/AudioProvider.tsx`, `apps/web/src/player/SpeedControl.tsx` | `e2e/perf/audio-renders.spec.ts` profiles sustained playback with the sheet open. `e2e/tests/speed.spec.ts` checks speed changes and preferences. |


## Library meet-up summary (D290)

| ID | Requirement | Code | Verification |
| --- | --- | --- | --- |
| PERF16 | The library keeps its next-stop summary and RSVP count without loading the meet-up editor initially | `apps/web/src/components/MeetingSummary.tsx`, `BookCard.tsx` and `ClubBar.tsx` | `e2e/perf/cold-startup.mjs` measures first card and immediate detail navigation. `e2e/tests/meeting.spec.ts` verifies live goal changes, RSVP counts and the calendar. |

## Cal EPUB citations (D300)

| # | Requirement | Code | Test |
|---|---|---|---|
| VO19 | Cal cites the chapter's body at its original reading position, omits printed navigation and keeps genuine prefaces. Unread passages stay gated. | `apps/server/src/cal/extract.ts`, `apps/server/src/cal/indexer.ts` | `cal-epub-index.test.ts` uploads real EPUB files, checks indexed preface text and reads a citation from the HTTP chat route. |
## Live voice payload (D297)

| ID | Requirement | Code | Verification |
|---|---|---|---|
| PERF18 | The LiveKit connection loads only on join and stays out of the installed app | `apps/web/src/live/voiceStore.ts`, `apps/web/vite.config.ts` | `e2e/perf/asset-budgets.mjs` checks the production graph. `e2e/tests/live.spec.ts` exercises real voice and CarPlay release. `e2e/perf/offline-install.spec.ts` and `offline-pdf-install.spec.ts` keep the reader and outbox working offline. |

## Web shell file grouping (D301)

| ID | Requirement | Code | Verification |
|---|---|---|---|
| PERF20 | The web shell groups static application and framework imports and retains lazy and offline routes | `apps/web/vite.config.ts` | `e2e/perf/asset-budgets.mjs`, `cold-startup.mjs`, `cold-home.spec.ts`, `offline-install.spec.ts` and `offline-pdf-install.spec.ts` |

## Cold playback clock and diagnostics (D302)

| ID | Requirement | Code | Verification |
|---|---|---|---|
| PERF21 | Cold Home avoids the party state validators while keeping playback clock and bounded diagnostics intact | `packages/shared/src/live/party-clock.ts`, `party-diagnostics.ts`, `party-diagnostics-body.ts` | `e2e/perf/cold-startup.mjs` measures the full first-book path. Shared `party.test.ts` verifies the clock; server `party-diagnostics.test.ts` and web `native-bridge.test.ts` verify strict validation. `e2e/tests/live.spec.ts` exercises synchronized playback. |

## Cal and book details loading (D303)

| ID | Requirement | Code | Verification |
|---|---|---|---|
| PERF22 | Cold Home skips Cal's dialogs. Cal retains its consent and capture gates, and book details open from a dedicated cached entry. | `apps/web/src/cal/CalLauncher.tsx`, `CalDialogs.ts` and `apps/web/src/App.tsx` | `e2e/perf/cold-startup.mjs`, `e2e/tests/cal-consent.spec.ts`, `cal-voice.spec.ts` and `e2e/perf/offline-install.spec.ts` |

## Compact library progress (D304)

| ID | Requirement | Code | Verification |
|---|---|---|---|
| PERF23 | Library cards show progress and the next stop without loading interactive progress controls | `apps/web/src/components/CompactClubBar.tsx`, `ClubBar.tsx`, `BookCard.tsx` | `ClubBar.test.tsx`, `Meeting.test.tsx`, `e2e/tests/meeting.spec.ts` and `presence.spec.ts` preserve marker behaviour. `e2e/perf/cold-startup.mjs` measures the first library card and book details. |

## Mini-player rendering (D296)

| ID | Requirement | Code | Verification |
|---|---|---|---|
| PERF17 | The mini player's elapsed label changes by displayed seconds and its title and reader-footer link change at the exact chapter boundary | `apps/web/src/player/AudioProvider.tsx`, `apps/web/src/player/MiniPlayer.tsx` | `AudioProvider.test.tsx` checks both labels at a 3.5-second transition and the subsequent whole-second update |

## Library playback rendering (D298)

| ID | Requirement | Code | Verification |
|---|---|---|---|
| PERF19 | Live presence updates member places without re-rendering the whole library route | `apps/web/src/pages/LibraryPage.tsx`, `apps/web/src/lib/realtime.ts` | `e2e/perf/audio-renders.spec.ts` measures commits and checks the listener's moving marker. `realtime.test.ts` checks immutable snapshots and `e2e/tests/presence.spec.ts` checks live and saved places. |

## CarPlay embedded chapters (D324)

| # | Requirement | Code | Test |
|---|---|---|---|
| CP37 | Chapters and Up Next can show and start at embedded markers from a kept audiobook file. The selected chapter resumes its own saved place, a different chapter opens at its marker and old or malformed queues remain playable. Native Now Playing follows embedded chapters during car-owned playback | `apps/web/src/player/useNativeQueue.ts`, `apps/mobile/src/audio/{appAudio,NativeAudioEngine}.ts`, `apps/mobile/src/carplay/{model,keptQueues,CarPlayDriver}.ts` | e2e `player-chapters.spec.ts` (M4B markers over the shell protocol); mobile `carplay.test.ts` (display, active row, disk upgrade, restart, validated tap and legacy queue), `NativeAudioEngine.test.ts` (native title at start, marker crossings, remote seek and next file) |

## EPUB pagination progress rendering (D305)

| ID | Requirement | Code | Verification |
|---|---|---|---|
| PERF24 | Repeated pagination updates with the same displayed percentage avoid a reader render | `apps/web/src/reader/EpubReader.tsx` | `e2e/perf/long-book.spec.ts` records reader commits while the displayed count progresses and verifies page turns and exact counting |

## EPUB section load overlap (D307)

| ID | Requirement | Code | Verification |
|---|---|---|---|
| PERF25 | Overlap at most two hidden section loads while keeping exact counts, page-turn responsiveness and cancellation | `apps/web/src/reader/epub/pagecount.ts`, `frame.ts` | `pagecount.test.ts`, `e2e/perf/long-book.spec.ts`, `e2e/tests/reader-pages.spec.ts` and `offline.spec.ts` |

## Reader playback scope (D315)

| ID | Requirement | Code | Verification |
|---|---|---|---|
| PERF27 | Unrelated playback and live markers for another book avoid full EPUB and PDF reader renders | `apps/web/src/reader/ReaderAudioScope.tsx`, `apps/web/src/reader/{EpubReader,PdfReader,useReaderAudio,useReadingReport}`, `apps/web/src/lib/realtime.ts` | `e2e/perf/reader-audio-renders.spec.ts` in `.github/workflows/performance.yml`, `e2e/tests/readalong.spec.ts`, and `e2e/tests/dock-listening.spec.ts` |

## Cold PDF worker (D318)

| ID | Requirement | Code | Verification |
|---|---|---|---|
| PERF28 | On a cold PDF open, fetch the versioned worker during the file download and draw the saved page | `apps/web/src/reader/PdfReader.tsx`, `apps/web/src/lib/pdf-runtime.ts` | `e2e/perf/offline-pdf-install.spec.ts` holds the file while observing the worker request, then opens and turns the saved page. It also checks saving a PDF without opening it and upgrade cache warmup. |

## Book details while listening (D319)

| ID | Requirement | Code | Verification |
|---|---|---|---|
| PERF29 | Suppress full book-detail renders when another book’s live audio position changes and preserve the current book’s live marker | `apps/web/src/pages/BookPage.tsx`, `apps/web/src/lib/realtime.ts` | `e2e/perf/reader-audio-renders.spec.ts` checks recorded book-detail commits during received unrelated audiobook updates, then verifies the playing book’s own live marker moves |

## Player note markers (D321)

| ID | Requirement | Code | Verification |
|---|---|---|---|
| PERF30 | Keep the scrubber’s marker positions and spoiler placeholders stable during playback and redraw them for another track | `apps/web/src/player/ListenPage.tsx` | `e2e/perf/player-note-marks.mts` checks 501 markers, one held note, real playback, unchanged markup, the projection budget and a track change. `e2e/tests/crossformat.spec.ts` checks the same note in text and audio. |

## Media Session scrub in a listening room (D343)

| ID | Requirement | Code | Verification |
|---|---|---|---|
| PL90 | A Media Session drag keeps the local and shared room place until release. The final seek follows room permissions | `apps/web/src/player/useMediaSession.ts` | `AudioProvider.test.tsx` (registered handler, host-only refusal, one final command in an open room, solo preview after leaving) |

### Kept audiobook track lookup (D325)

| Req | Behaviour | Code | Proof |
|---|---|---|---|
| PERF31 | Offline audiobook tracks check their edition cache first and continue to work if saved under a different key. | `apps/web/src/sw.ts`, `lib/offline.ts`, `player/AudioProvider.tsx` | `e2e/perf/offline-install.spec.ts` verifies exact Range bytes with zero and 32 earlier caches, a legacy key and a query string. A duplicate in an earlier cache verifies the named edition wins. |

## Cal backend administration (D346)

| Req | Behaviour | Code | Proof |
|---|---|---|---|
| VO27 | A configured instance administrator can change Cal's speech or model choices for subsequent requests, see the effective settings and readiness, and reset an override to the environment. The server validates model switches and warns about changes to the consent disclosure. Each save is audited. | Migration 038, `auth/instance-admin.ts`, `routes/admin-cal.ts`, `cal/backend.ts`, `cal/anthropic.ts`, `cal/consent.ts`, provider callers, `CalBackendPage.tsx` | `admin-cal-backend.test.ts` checks access, live dispatch, unusable settings recovery, recipient-based consent, probe failures, cache separation, resets and audit. `CalBackendPage.test.tsx` verifies disabled options and the consent warning. `cal-backend-admin.spec.ts` checks Settings access, disabled options, a saved browser change and its audit entry. |

## Private notes and one-tap voice memos (D347)

| Req | Behaviour | Code | Proof |
|---|---|---|---|
| PL91 | A single tap records at the current reader or audiobook place. A second tap saves a private memo in the timeline without a composer. Capture stops after two minutes or cancels on car connection. | `QuickVoiceMemo.tsx` (`ReaderVoiceMemo`: the narrator's moment while the audiobook plays, else the page), the readers' header, the full and mini players (the reader's dock has none, D369), `ClubBar.tsx`, `NoteMediaView.tsx` | `private-voice-memo.spec.ts` (from the reader, and from the reader while the audiobook plays) |
| PL92 | The author alone sees a private note and its media. Club reads, delivery and Cal exclude private notes. Only the author can share, which starts voice transcription and preserves the spoiler gate. Account deletion erases private notes and their media. | Migration 039, `repos/comments.ts`, `routes/reading.ts`, `routes/media.ts`, `services/notifications.ts`, `cal/spoken-questions.ts`, `services/account-deletion.ts` | `private-notes.test.ts`, `car-cal.test.ts`, `account-deletion.test.ts` |

## Siri audiobook shortcuts (D348, D349)

| # | Requirement | Code | Test |
|---|---|---|---|
| CP38 | Siri accepts a free-form question and returns a short gated reply for the current authenticated audiobook. A cold intent without a live place fails closed | `apps/mobile/plugins/siri/BookClubSiriIntents.swift`, `apps/mobile/modules/book-club-native/ios/BookClubSiriBridge.swift`, `apps/mobile/src/carplay/SiriBroker.ts`, `apps/server/src/routes/car-cal.ts` | `SiriBroker.test.ts`, `car-cal.test.ts` (consent, expected account, exact place, bounds, spoiler range, shared and monthly limits). Siri dialog and locked CarPlay require a parked check |
| CP39 | Dictation creates an author-only text note only when the server supports private comments and the exact audiobook place is confirmed. A nearby autosave allows one retry with the same note ID | `SiriBroker.ts`, `savedAudioPlace.ts`, `apps/server/src/routes/reading.ts` (private-only path) | `SiriBroker.test.ts` (private capability, nearby autosave, text payload, cancel before submission), `car-cal.test.ts` (fail closed without visibility, author-only read and same-ID replay with it) |
| CP40 | Both release App Shortcuts ship in the app target and use Siri for input while the car remains playback-only | `apps/mobile/plugins/with-siri-intents.ts`, `apps/mobile/app.config.ts`, `apps/mobile/plugins/siri/BookClubSiriIntents.swift` | `manual-signing.test.ts` (generated Sources phase for the app only), `carplay-plugin.test.ts` (consistent Swift import access) and Swift parser. Apple SDK compilation and device invocation pending |
| CP41 | Only one audiobook stream can sound: the engine pauses a player before it lets it go on every source change (a CarPlay row over one that plays, the car over the phone, the phone over the car), and pauses a let-go player that a lock-screen or car Play still reaches (D350) | `apps/mobile/src/audio/NativeAudioEngine.ts` (`retirePlayer`, `silence`, the status listener) | `NativeAudioEngine.test.ts` "one audible stream" (players whose `remove()` does not stop them, as expo-audio 58 on iOS) |

## Build 12 CarPlay controls (D351–D353)

| # | Requirement | Code | Test |
|---|---|---|---|
| CP42 | Now Playing shows the selected speed before play, while playing and paused. Car, phone and watch speed choices update the same label | `NativeAudioEngine.ts`, `appAudio.ts`, `CarPlayDriver.ts`, `CarPlayModel.swift`, `CarPlayRateImage.swift`, watch bridge and target | `appAudio.test.ts` (rate selection before status, play, pause and watch), portable Swift (text precedence and old decode). Legibility and tint need the car |
| CP43 | Sleep, React and Ask Cal give the driver a visible exit and retain all actions at the vehicle limit. Alerts have OK, and the final voice state has Done | `CarPlayDriver.ts`, `CarPlayController.swift`, `CarPlayModel.swift` | `carActions.test.ts` and `CarCal.test.ts` (every legacy page and Cancel, list and stale close), `carplay-plugin.test.ts` (native exit controls), portable Swift (list page limits). Actual template placement and legacy More transitions need the car |
| CP44 | Ask anything is the first choice on Siri-capable builds, names the Siri phrase and preserves the three prepared questions and playback-only session | `CarCal.ts`, `carActions.ts`, `appAudio.ts` | `CarCal.test.ts` (menu order, bridge capability, instruction, no narration interruption or Cal request). Siri activation on the head unit needs the car |

## Reader polish (D366–D373)

| # | Requirement | Code | Test |
|---|---|---|---|
| RP1 | A tap turns the page only in the outer fifth of the screen at each side; anywhere between shows or hides the bars; a tap with a passage selected only puts the selection away (D366) | `reader/tap-zones.ts`, `reader/epub/view.ts`, `reader/EpubReader.tsx` (margins), `reader/PdfReader.tsx` | web `tap-zones.test`; e2e `touch.spec` "a tap at the right edge of the page turns it, at the left goes back, anywhere between shows or hides every bar" |
| RP2 | A centre tap hides the footer and the docked audiobook with the header, and the page is not laid out again (D367) | `reader/EpubReader.tsx` (`chrome`, `needsBars`), `styles/app.css` (`.chrome-hidden`) | e2e `touch.spec`, the same test (every bar at opacity 0, the page's box and page count unchanged) |
| RP3 | The way back to the narrator and a look's buttons never cover a header button; "Follow the narrator" is said for six seconds, then waits beside the audiobook's controls (D368) | `reader/panels.tsx` (`FollowChip`, `useBriefly`, `LookChip`), `reader/EpubReader.tsx`, `reader/PdfReader.tsx`, `styles/app.css` (`.reader-middle`) | web `panels.test` "the way back to the narrator"; e2e `readalong.spec` "on a phone the way back to the narrator covers none of the header’s buttons…" |
| RP4 | One microphone in the reader, for your own voice note; Cal by name and never a microphone (the talk glyph of D364 when he will listen); Play in the middle of the dock (D369) | `player/ListeningActions.tsx`, `player/ReaderDock.tsx`, `cal/CalLauncher.tsx`, `player/ListenPage.tsx`, `styles/formats.css` (`.dock-controls`) | web `ListeningActions.test` "offers Cal by voice with the talk glyph and never a microphone"; e2e `private-voice-memo.spec` "…from the reader while the audiobook plays" (one microphone, pinned to the audiobook) |
| RP5 | A group of notes at the book's first or last lines stays on the bar and on the screen (D370) | `components/ClubBar.tsx` (`keepOnTrack`, `layoutNotes`) | web `ClubBar.test` "a group of notes at the book’s first or last lines" |
| RP6 | Serif, sans, dyslexia-friendly and the publisher's faces, self-hosted, kept per device, drawn in the EPUB and in the read-along lines, the chosen one kept for offline (D371) | `lib/reading-fonts.ts`, `reader/epub/layout.ts` (`FONTS`, `readerCss`), `reader/settings.ts` (`applyReadingFont`), `reader/panels.tsx` (`SettingsPanel`), `sw.ts` (`reading-fonts`), `styles/fonts.css`, `public/fonts/` | web `reading-fonts.test`, `layout.test` "the reading faces in a section’s stylesheet", `settings.test` "the reading face outside the book’s pages", `panels.test` "the reading faces in the reading settings" |
| RP7 | On a touch screen the selection's menu is in the footer's place, clear of the passage and the system's own menu, inside the screen (D372) | `reader/panels.tsx` (`SelectionMenu`, `dockedTop`), `styles/app.css` (`.selection-menu.is-docked`) | web `panels.test` "the menu of a selected passage"; e2e `selection.spec` "on a phone the menu takes the footer’s place…" |
| RP8 | A line carries one mark: the narrator's band, not a note's underline through it (D373) | `reader/marks.ts` (`underlinesClearOf`), `reader/EpubReader.tsx`, `styles/app.css` (`.readalong-mark`, `.epub-underline`) | web `marks.test`. How soft the band and the hairline are is checked by eye, in the before and after screenshots on the pull request |

