# Runbook

## The stack

The app is one container (`compose.yaml`, project `bookclubv2`) running one Node process: the web app, the
API, the WebSocket and the media files on one origin. Four more run beside it for the demo: a dev
LiveKit, and stand-ins for the upstream, Google and a chat agent. The app's data is one directory (`/data`, the
`data` volume): `bookclub.db` (SQLite, WAL), `blobs/` (uploaded files, each content once),
`pubs/` (normalised EPUBs with their compressed copies), `derived/` (cover thumbnails, safe to
delete), `uploads/` (unfinished uploads, expired after a week).

```sh
docker compose up -d --build --wait   # build and start (the demo target, seeded)
docker compose logs -f app            # logs (pino JSON)
docker compose exec app bookclub ...  # the admin CLI (below)
docker compose down                   # stop (data kept); down -v deletes the data
```

The ports are published on 127.0.0.1 only: 47100 for Book Club, 47101 for the upstream identity stand-in
(D116), 47102 for the Google stand-in (D178), 47103 for the stand-in chat agent (D205), and LiveKit's
47180 (signalling), 47181 (media over TCP) and 47182 (over UDP). To reach them from a laptop, tunnel
the ones a browser uses:
`ssh -N -L 47100:127.0.0.1:47100 -L 47101:127.0.0.1:47101 -L 47102:127.0.0.1:47102 -L 47180:127.0.0.1:47180 -L 47181:127.0.0.1:47181 <host>`,
then <http://127.0.0.1:47100> (Google's stand-in sends the browser back to that name, not `localhost`).

The runtime image carries `ffmpeg` (D141), for media notes: a voice recording and a video are made
web-safe with it (AAC/m4a; H.264/AAC mp4 plus a poster frame), and its absence is checked once at
first use, not a setting. A voice note still works without it (served as its own bytes); a video
note is refused outright, with a reason, until the image is rebuilt with it.

### A real deployment

Once migration 039 has run, keep rollback images at or above the release that added the newer-schema
startup guard. Earlier releases can expose private notes to the club.

The deploy kit does all of this on one host, with HTTPS, daily backups, a speech recogniser for
reading along and a rehearsed restore: see [DEPLOY.md](DEPLOY.md) (`deploy/compose.yaml`,
`scripts/deploy-drill.sh`) and "Reading along" below. By hand, build the `runtime` target (no demo
data; with `TRANSCRIBER_MODEL` for the recogniser, without it for none) and give it a public
address behind a TLS proxy:

```yaml
services:
  app:
    build: { context: ., target: runtime, args: { TRANSCRIBER_MODEL: base.en } }
    environment:
      PUBLIC_ORIGIN: https://books.example.org   # links in invites and reset links; Secure cookies
      TRUST_PROXY: "uniquelocal"                  # the proxy's address: a container on this host's Docker network
    ports: ["127.0.0.1:47100:8080"]
    volumes: [data:/data]
```

Then create the first owner before sharing the address (otherwise the first visitor to `/setup`
becomes the owner):

```sh
docker compose exec -T app bookclub create-owner --email you@example.org --name You --club 'Our club' --password-stdin < ~/.bookclub-owner
```

### Reading along: the recogniser in the image

The deploy kit builds its image with a speech recogniser (`TRANSCRIBER_MODEL=base.en`): faster-whisper
with the packages locked by hash in `tools/align/requirements.txt`, on Debian's Python, and the
base.en model, fetched at build time and checked file by file against its SHA-256
(`tools/align/fetch_model.py`). The image sets `TRANSCRIBE_COMMAND` to it, so the server transcribes
each audiobook uploaded, one at a time, and lines it up with the book sentence by sentence: notes
between readers and listeners then open at their sentence, without the cross-format margin of a
chapter map (D46, D63). The recogniser runs as the server's own user, at the lowest priority
(`nice -n 19`), with no network (the model is a directory in the image and `--offline` forbids a
download), on ten-minute windows of each track (`--window`), and within the server's limits
(below, `TRANSCRIBE_COMMAND`).

What it costs, measured on this host (docs/ALIGNMENT.md, "The recogniser in the deploy image"):

| | |
|---|---|
| image | 561 MB more unpacked (532 MB to 1.35 GB in `docker image ls`), 260 MB more to download |
| build | its stages build beside the app's: from scratch 58 s against 51 s here, plus 300 MB of wheels and model downloaded the first time (20 s here); added to an image already built, 64 s; later builds reuse its layers |
| CPU | base.en with 2 threads: 8× faster than the audio on one core's two hyperthreads (a 2-vCPU host), the 3-hour Alice in 22 minutes; 13× on two cores (a 4-vCPU host), 13 minutes |
| memory | about 1 GB while it runs (0.97 GB at most for the Alice chapters), nothing when idle |

Settings (`deploy/.env`; the build ones take effect with `up --build`):

- `BOOKCLUB_TRANSCRIBER_MODEL=` (empty): no recogniser in the image, which is then the plain
  `runtime` image, and nothing is transcribed; owners can still upload transcripts.
- `BOOKCLUB_TRANSCRIBE_COMMAND=` (empty): the recogniser stays in the image but never runs. Set to
  a command, that command runs instead (it is split on spaces, with "quotes" for one argument).
  Unset, the image's own runs. A deploy/.env from before this kit carried an empty line for it,
  which now turns transcription off: delete the line.
- `BOOKCLUB_TRANSCRIBER_THREADS`: 2 by default. On 4 vCPUs (two cores) 2 threads already run as
  fast as 4 (13.4× against 12.9×); more help only with more cores, and more threads than vCPUs
  run slower.
- `BOOKCLUB_TRANSCRIBER_MODEL=small.en`: 338 MB more, 2.5 to 2.7 times slower (Alice in an hour
  on 2 vCPUs), a little closer: 97.6 % of the words matched against 97.2 %, sentence starts
  within 0.56 s against 1.08 s at the 95th percentile.
- `BOOKCLUB_TRANSCRIBE_REMOTE_URL` and `BOOKCLUB_TRANSCRIBE_REMOTE_TOKEN`: a GPU recogniser
  elsewhere that takes each run when it answers (small.en on a GPU, the 3-hour Alice in under two
  minutes); this host's recogniser runs when it does not, or fails, or goes away midway. Set up in
  docs/GPU-TRANSCRIPTION.md.

### Configuration

The variables the server itself reads. Left out: `NODE_ENV`, which the image sets to `production`;
`APNS_AUTHORITY`, for tests only; and `GOOGLE_AUTH_URL`, `GOOGLE_TOKEN_URL`, `GOOGLE_JWKS_URL` and
`GOOGLE_ISSUERS`, Google's own unless the demo or a test points them at a stand-in. The GPU
recogniser's settings are above. The deploy kit passes on only those `deploy/compose.yaml`
lists, most of them set in `deploy/.env` with a `BOOKCLUB_` prefix; any other needs a compose override
(docs/DEPLOY.md, "This host's own settings"). Cal (all but its embedding
models), agents in chat, push and the privacy policy have their settings in docs/DEPLOY.md.

| Variable | Default | Meaning |
|----------|---------|---------|
| `HOST`, `PORT` | `127.0.0.1`, `47100` (`0.0.0.0:8080` in the image) | where to listen |
| `DATA_DIR` | `.data` (`/data` in the image) | everything the app keeps |
| `WEB_DIST` | empty (`/app/web` in the image) | the directory of the built web app to serve; empty, the server serves no web app |
| `PUBLIC_ORIGIN` | the request's origin | the address friends use; https makes cookies Secure. Set it explicitly behind a shared cache or CDN: unset, the app shell's share-card meta (D213) follows the request's `Host`, so its response varies by `Host` (marked `Vary: Host`) — a cache that pools several names behind one address could otherwise serve one visitor's copy of the page to another |
| `ALLOWED_ORIGINS` | none | extra origins allowed to make state-changing requests |
| `TRUST_PROXY` | `false` | which proxies may report the client's address and scheme (`X-Forwarded-*`): their addresses, ranges or `loopback` / `uniquelocal` / `linklocal`. Never every hop: a client could then choose its own address and walk past the sign-in limits |
| `TRUST_PROXY_KEY` | unset | a secret (32 characters or more) the trusted proxy sends in `X-Bookclub-Proxy-Key`; when set, a request's `X-Forwarded-*` count only if it carries it, and the header goes no further. Set it wherever other people have accounts on the host: Docker relays their connections to the app from the same address as the proxy's. The deploy kit's `BOOKCLUB_TRUST_PROXY_KEY`, which Caddy sends; nginx sends it from a root-only include (docs/DEPLOY.md). Needs `TRUST_PROXY` |
| `COOKIE_SECURE` | `auto` | force the session cookie's Secure flag on or off |
| `SESSION_DAYS` | `180` | sessions slide forward with use |
| `MAX_UPLOAD_BYTES` | 4 GiB | largest single file |
| `CLUB_FREE_STORAGE_GB`, `CLUB_PRO_STORAGE_GB` | unset (unlimited) | what a club on each plan may store (D208): its books' files and covers and its notes' media, each content once, plus what its uploads under way have declared; fractions allowed. A new book or format that would not fit is refused before a byte is sent (413 `storage_full`); nothing already there is ever taken away |
| `CLUB_FREE_MEMBERS_MAX`, `CLUB_PRO_MEMBERS_MAX` | unset (unlimited) | how many may be in a club on each plan (D208); a full club takes nobody new (409 `club_full`, before an account is made for a signup) |
| `CLUB_PRO_URL` | unset | where a club's owner takes Club Pro, shown on the club's settings while it is on the free plan, with `client_reference_id=<club id>` added (a payment link says which club paid). Unset: no offer. Put the club on Pro with `bookclub club-plan` (below) |
| `UPLOAD_EXPIRY_HOURS` | 168 | unfinished uploads are dropped after this |
| `SIGNIN_ATTEMPTS` | `10` | per 15 minutes, per address and email (5× that per address); also the upstream's codes that sign nobody in, per address, before the rest are not redeemed (D116) |
| `SCRYPT_LOG_N` | `17` | password hashing cost |
| `WEB_SETUP` | `true` (`false` in the deploy kit) | whether the first visitor to `/setup` may create the owner on an empty instance. Off, the owner comes only from `bookclub create-owner` |
| `CLUBS_OWNED_MAX` | `5` | how many clubs one account may own at once (D176); the next is refused (409 `club_limit`) |
| `OPEN_SIGNUP` | `false` | lets a stranger create an account and a club with no invite at all, from the landing page's "Start a club" and `POST /api/auth/start` (D211). Off by default: an instance stays invite-only to join either way (D176), and self-hosters opt in to also starting one without a link from an existing member. Rate-limited per address, more tightly than joining with an invite |
| `UPSTREAM_START_URL`, `UPSTREAM_EXCHANGE_URL`, `UPSTREAM_NAME` | unset | friends continue with an upstream account through its sign-in grant (client `book-club`; D14, D116). The sign-in and invite pages offer "Continue with `UPSTREAM_NAME`": the browser goes to `UPSTREAM_START_URL` with a state and a PKCE challenge (S256), the sign-in under way kept in a ten-minute cookie of this host's, and comes back to `/api/auth/upstream/callback` with a one-time code, which this server redeems at `UPSTREAM_EXCHANGE_URL` (JSON, 10 s, no redirects) for the person's id, name and verified address. Both http(s) addresses or neither: two, because the browser and the server may reach the upstream by different names (the demo stack's are the stand-in's published port and its compose name). The cookie adapter's `UPSTREAM_JWT_SECRET`, `UPSTREAM_JWT_ISSUER`, `UPSTREAM_JWT_AUDIENCE`, `UPSTREAM_COOKIE` and `UPSTREAM_LOGIN_URL` are gone: with any of them set, the server will not start. A session here, once started, stands on its own (an account deactivated upstream keeps its open sessions until an owner removes it); signing out here signs out here only, and Continue brings the person back through the upstream, without a form while they are signed in there. An upstream account joins clubs by invite before it can start one. Local accounts keep working beside it |
| `UPSTREAM_PASSWORD_URL`, `UPSTREAM_PASSWORD_SECRET` | unset | an upstream account's password typed into this app's own sign-in form, checked at the upstream (D173; docs/DEPLOY.md, "One identity"). Both or neither, the secret 16 characters or more, and only with the two addresses above |
| `APPLE_AUDIENCES` | unset | Sign in with Apple in the iOS app (D178): the `aud` values accepted, comma-separated, i.e. the app's bundle id |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI` | unset | "Continue with Google" (D178). All three or none; the redirect address, `https://<your host>/api/auth/google/callback`, is registered with Google exactly |
| `TRANSCRIBE_COMMAND` | unset; in an image built with a recogniser (the deploy kit's), that recogniser | a speech recogniser run on each new audiobook for reading along (D46): it is given `--out FILE` and the track files and writes a `bookclub-transcript/1` document (tools/align/transcribe.py). An image built with `TRANSCRIBER_MODEL` carries one and sets this to `/opt/align/venv/bin/python -I /opt/align/transcribe_remote.py nice -n 19 /opt/align/venv/bin/python -I /opt/align/transcribe.py --model /opt/align/models/base.en --offline --threads 2` (above, "Reading along"; `transcribe_remote.py` only runs the rest unless a GPU recogniser is set); from source, `scripts/dev-stack.sh` points it at the venv of docs/ALIGNMENT.md when this host has it. Empty is off. It gets only PATH, HOME, the locale, TMPDIR, HF_HOME, XDG_CACHE_HOME and `TRANSCRIBE_*` from the environment (no secrets); one recogniser runs at a time, in a process group of its own (stopping it stops what it started), and is stopped at twice the audio's length (at least an hour). An audiobook gets two runs at most, counted across restarts (one more at a later start after a failure), and none once its owner removed its transcript; a run the server stops as it shuts down is given back, and shutting down never waits for the queue. A recogniser's transcript over 32 MiB, or with more words than the audio can hold (eight a second, plus 10,000), is refused, as an upload is; both are read and lined up in worker threads with time and memory limits (SA60). An owner uploads at most 10 transcripts an hour, one at a time (429 for a second at once); the server reads two at once (a third is told it is busy, 503, and tries again), and a transcript's body must arrive within the longer of 60 s and its length at 64 KiB/s (408 after). Every request must come in whole within ten minutes (D71). Limit its memory by wrapping the command (`prlimit`, `systemd-run --scope -p MemoryMax=`) or the container. Without it, the club owner uploads a transcript made elsewhere |
| `TRANSCRIBE_MAX_HOURS` | 100 | the longest audiobook, in hours, the recogniser reads by itself (War and Peace is 61 h): a run may take twice the audio's length, so a longer upload would hold every other audiobook's for days; its owner can still give it a transcript. A transcript the owner gives or removes while the recogniser reads that audiobook stops the run (D79) |
| `OPENAI_EMBEDDING_MODEL`, `GOOGLE_EMBEDDING_MODEL` | `text-embedding-3-small`, `gemini-embedding-001` | the model Cal's embeddings come from when `CAL_EMBEDDING_PROVIDER` (docs/DEPLOY.md) is `openai` or `gemini` |
| `SEED_DEMO`, `DEMO_ASSETS` | off | seed the demo club from the books baked into the demo image |
| `LOG_LEVEL` | `info` | pino level |
| `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | unset | voice channels and listening together (D153), self-hosted LiveKit. All three or none; voice is absent from the UI (`GET /api/livekit/config` says `enabled: false`) until they are all set. `LIVEKIT_URL` is the address the *browser* dials (its own wss or, in dev, `ws://127.0.0.1:<port>`); this server never connects to it, only mints tokens and verifies its optional webhook (docs/DEPLOY.md, "Voice and listening together") |

### Voice, chat and listening together

`scripts/dev-livekit.sh` runs a local LiveKit dev server (no TLS, a fixed demo key) alongside
`scripts/dev-stack.sh`: export the three `LIVEKIT_*` variables it prints before starting the dev
stack (or before `pnpm e2e`), and chat, voice channels and listening parties all work against it.
The Docker demo (`compose.yaml`) already runs its own dev LiveKit unconditionally — `docker
compose up` demos all three with no extra setup. Chat is plain REST plus the existing hub (no
LiveKit involved); only voice and listening-together need it.

### The admin CLI

```sh
bookclub create-owner --email E --name N (--password P | --password-stdin) [--club NAME]
                                                 # stdin: from a pipe or a file, never the command line
bookclub reset-link --email E [--origin URL]     # a one-time, 24-hour password reset link
bookclub backup [--out FILE]                     # SQLite snapshot (VACUUM INTO) + files, one .tar.gz
bookclub backup --set DIR [--keep N]             # incremental: a dated snapshot, pruned to the newest N (D125)
bookclub restore --from FILE [--force]           # single-file restore; stop the server first
bookclub restore --from-set DIR [--at TS] [--force]  # restore a set's newest snapshot, or its newest at/before TS
bookclub prune --set DIR [--keep N]              # prune an incremental set on its own
bookclub seed                                    # the demo club, into an empty database
bookclub deleted                                 # disbanded clubs and removed books, still recoverable (D179)
bookclub undelete (--club ID | --book ID)        # bring one back, as it was
bookclub purge (--club ID | --book ID)           # remove a disbanded club or a removed book for good, with its files
bookclub narrator-voice <show|design|set|calibrate|say|remove> [--book ID] ...   # the voice Cal answers a book's listeners in (D223, docs/DEPLOY.md)
bookclub reports [--club ID]                     # members' reports, one JSON line each (D264)
bookclub clubs                                   # every club: its plan, members and what it stores (D208)
bookclub club-plan --club ID --plan pro [--until YYYY-MM-DD]   # Club Pro, for good or through a day (UTC)
bookclub club-plan --club ID --plan free         # back on the free plan; nothing is taken away
bookclub accounts                                # every account: id, name, address, how it signs in, clubs
bookclub merge-accounts --from ID --into ID --reason TEXT   # dry run: what merging one person's two accounts would do (D228)
bookclub merge-accounts --from ID --into ID --reason TEXT --apply --backup-dir DIR   # the merge, after a snapshot in DIR
```

Owners can make reset links from the club settings for members whose every club they run;
for anyone else, use the CLI.

### Backups

`bookclub backup --set DIR` is safe while the server runs (a consistent SQLite snapshot plus the
stored files it needs; caches and unfinished uploads are left out) and bounded: each run copies
only the blobs and publication files its snapshot needs that are not already in the set, by
content hash, then prunes anything no kept snapshot still needs (D125, docs/DECISIONS.md). Keep
the set off the machine (rsync, a cloud drive, S3 — docs/DEPLOY.md "Offsite copy (S3)"):

```sh
docker compose exec app bookclub backup --set /data/backups --keep 14
docker compose cp app:/data/backups ./backups
```

Restore into a stopped stack: the chosen snapshot's database is unpacked and checked
(`PRAGMA integrity_check`) beside the data first, every blob and publication file it names must be
in the set, and the current data is replaced only if all of that holds.

```sh
docker compose stop app
docker compose run --rm app bookclub restore --from-set /data/backups --force
docker compose start app
```

A single, portable file (`backup --out` / `restore --from FILE`) still works exactly as before —
for a drill, or to carry one backup to a new host as one artifact (D127).

### One person with two accounts

New sign-ins no longer make a second account when the provider proves an address an account
already has (D228). Two accounts that exist already (the same person signed in with Apple's Hide My
Email and again with Google, say) are folded into one by hand, with `bookclub merge-accounts`.
`--from` is the account merged away, `--into` the one kept, both by id (an account may have no
address); `--reason` is recorded with the merge. `bookclub accounts` lists every account with its
id, name, address, how it signs in and its clubs.

The commands below are for the deploy kit, in its `backup` service, which has the data and the
backup directory both, as the app's user (docs/DEPLOY.md, "Backups"). In the demo stack, use
`docker compose exec app bookclub …` and a `--backup-dir` under `/data`.

```sh
docker compose -f deploy/compose.yaml --env-file deploy/.env exec --user node backup bookclub accounts
```

Always start with the dry run. It runs the whole merge in a transaction and rolls it back, so what
it prints is exactly what applying would do, and it writes nothing:

```sh
docker compose -f deploy/compose.yaml --env-file deploy/.env exec --user node backup \
  bookclub merge-accounts --from LOSER_ID --into KEPT_ID --reason 'the same person: Apple, then Google'
```

Read the plan: both accounts and how each signs in, the rows of each table that move, are folded
in or are dropped, how the kept account signs in afterwards, and the notes. A merge is refused,
with nothing written, when the two ids are the same, either is missing or an agent's row, the kept
account is disabled or was itself merged, the other was already merged elsewhere, or the database
holds a reference to a user that the command has no rule for.

Then apply. A snapshot of the database is taken first (`VACUUM INTO`, `PRAGMA integrity_check`,
mode 0600) into `--backup-dir`, and its path is printed; without one the merge is refused:

```sh
docker compose -f deploy/compose.yaml --env-file deploy/.env exec --user node backup \
  sh -c 'umask 077 && bookclub merge-accounts --from LOSER_ID --into KEPT_ID --reason "the same person: Apple, then Google" --apply --backup-dir /backups/merge-snapshots'
```

What to know:

- **Nothing is lost, and nothing is hard-deleted.** The merged account's row stays, disabled, with
  `merged_into` naming the kept one. Every row dropped instead of moved (a reaction both had made,
  the losing side of a setting or a read marker, the merged account's sessions, codes and reset
  links), every value overwritten on the kept account, and the key of every row moved are in the
  merge's `account_merges` row (`archive_json`), which the app never changes or deletes. Undoing a
  merge is manual: restore the snapshot into a stopped stack, or put rows back from that record.
- **The snapshot is the whole database** (every account, every session hash). It is not part of
  the backup set, is never pruned and is not copied offsite. Delete it once the merge has been
  checked.
- **Signing in afterwards.** The merged account's sessions end at once and its own password stops
  working. Its Apple and Google identities, and its upstream identity if the kept account had none,
  now sign in as the kept account. An address left on the merged row still leads there: a provider
  that proves it signs in as the kept account. So merge only accounts you know are one person's,
  and heed the plan's note when that address was never verified by a provider.
- **Open connections.** The command is a second process beside the running server, so it cannot
  close the merged account's live WebSockets itself. The server does, at its next heartbeat (every
  20 seconds), because their sessions are gone. A voice call that account is in goes on until they
  leave it; restart `app` if that matters.
- **Run it again** and it prints `already merged` and exits 0, changing nothing.

## Tests

| Command | What runs |
|---------|-----------|
| `pnpm test` | vitest in `packages/shared`, `packages/epub`, `apps/web` (jsdom), `apps/mobile`, `apps/server` (real HTTP, sockets, SQLite and files in temp dirs) |
| `pnpm test:coverage` | the same with line coverage (text summary per package) |
| `pnpm typecheck`, `pnpm lint` | `tsrs` per package; oxlint with type-aware rules, zero warnings allowed |
| `pnpm e2e` | Playwright against `BOOKCLUB_URL` (default `http://127.0.0.1:47100`): `chromium-desktop` and `webkit-iphone` (iPhone 15), 4 workers, no retries |
| `node e2e/lighthouse/run.mjs` | Lighthouse mobile on the demo club's library and reader pages |

The E2E suite needs the stack running with the demo club (it signs in as the demo owner to make
fresh clubs for each test), the Playwright browsers (`pnpm --filter @bookclub/e2e exec playwright
install chromium webkit`), and the LibriVox tracks (`scripts/fetch-librivox.sh`, copied out of the
demo container). Its 1 GiB upload fixtures are generated under `e2e/.tmp` and deleted by the
tests. `scripts/dev-stack.sh [port]` runs a faster stack from source (default port 47120); point
the suite at it with `BOOKCLUB_URL`.

### A failure is a regression only once it fails alone

Some tests keep a wall-clock budget (a note kept within 1.5 s offline, a listener shown within 2 s,
a party joined within the default timeout) or run axe while toasts are still settling. On a busy
host at 4 workers a full run can miss a few of these. A different few each time; on cole-pc
2026-11-02: `presence:62`, `live:235`, `offline:32`, `polish:122`, `moments:71`, `audio:168`,
`notes-further:46`, `polish15:334`, `polish16:97`. All passed again run alone. Before treating one as a
regression, run it alone (`--workers=1 --retries=0`), and repeat it (`--repeat-each=8`) if it
might be a race. Never run two suites against one stack at once: they share its clubs' server and
the checkout it was built from.

### Tests left out of the WebKit project

The WebKit iPhone project runs every test except those tagged `@chromium-only` (collected out
with `grepInvert`, so they are never "skipped"). Each is there for an engine limitation of the
test environment, not of the app:

| Test | Why it cannot run in Playwright's WebKit | What covers the same behaviour there |
|------|------------------------------------------|--------------------------------------|
| `audio.spec` "seeking uses HTTP range requests answered with 206" | Playwright's Linux WebKit plays media through GStreamer, which fetches a track whole, with no `Range` header (Safari on iOS does send ranges) | "tracks answer byte-range requests with 206, as iOS Safari asks for them" runs in both projects |
| `touch.spec` "a swipe turns the page, and the next tap still works" | Playwright can send a moving touch only through Chromium's DevTools protocol; in WebKit it can only tap | "a tap on the right of the page turns it…" runs with real touch in both projects |
| `live.spec` "voice channels (D153-D154)" and "auto-pause on interruption pauses the party for everyone…" | They need a microphone that is heard: Chromium's fake audio device plays a tone (`e2e/playwright.config.ts`), and Playwright's Linux WebKit has no microphone to give | nothing in WebKit; `apps/server/test/livekit.test.ts` and `packages/shared/src/live/autopause.test.ts` cover the server's side and the auto-pause rules |

## Troubleshooting

- **Image build fails downloading packages ("error (23)")**: the host's bridge network drops
  long downloads. Retry the build; BuildKit caches the pnpm store (D36) and cached layers make it
  quick. If it keeps failing, build with the host's network (`build.network: host`) from an override
  of your own: `compose.yaml` says how, beside `build:`. For the deploy kit, build as
  `deploy/auto-deploy.sh` does, with the compose files your host uses:
  `docker compose -f deploy/compose.yaml -f <your override> --env-file deploy/.env build --print --build-arg "BOOKCLUB_REVISION=$(git rev-parse HEAD)" | docker buildx bake --file - --allow=network.host --progress=quiet`,
  then start it with the same files and `up -d --no-build --wait`.
- **A book stays "Preparing…"**: ingest runs one job at a time in the background; a restart
  re-queues interrupted ones. `docker compose logs app` shows `ingest failed` with the reason for
  a file that could not be read (it is shown on the book page too).
- **An audiobook does not read along yet**: with the recogniser in the image it is transcribed
  once it is ready, one audiobook at a time (the 3-hour Alice in some 20 minutes on two vCPUs), and
  lined up right after. `docker compose logs app | grep transcri` shows each run: `job done` with
  its time in ms, or `transcription failed` with the recogniser's last line. An audiobook gets two
  runs at most (D59); its owner can still upload a transcript.
- **Signed out everywhere unexpectedly**: a password change or a reset ends every other session,
  and their live connections, on purpose.
- **Disk**: identical uploads are stored once; deleting a book removes its files once nothing
  else uses them; orphaned files are swept hourly.
- **A phone with the app does not get a push**: check `docker compose logs app | grep -i apns`;
  `services/push.ts` logs `push to a device failed` with the error, never the key. First rule out
  the obvious: `APNS_*` unset (push is off by design; the in-app bell still works), the app not
  signed in yet at the time it tried to register (it retries on every foreground), or
  `BOOKCLUB_APNS_PRODUCTION` not matching the build's own `BOOKCLUB_APS_ENVIRONMENT`
  (`docs/DEPLOY.md`, "Push to the iOS app") — Apple answers `BadDeviceToken` for that mismatch,
  which the server already turns into forgetting the token, so a device stuck on the wrong
  environment simply has to reopen the app to register again once the mismatch is fixed.
- **Building or running the iOS app** (`apps/mobile`): needs Xcode, so it happens only on a build
  Mac (`apps/mobile/README.md`). On a shared one, `pgrep -x xcodebuild` first — every script there
  waits for another project's build to clear.
