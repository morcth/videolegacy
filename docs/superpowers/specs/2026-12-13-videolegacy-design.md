# Family Stories — design

Date: 2026-12-13
Status: **approved** — Josh's approval message, 2026-12-13 ("fold them in
and proceed"); its five answers are folded into the sections below and
recorded in the session ledger. Delivery (final, after same-day
corrections): `main` is protected — the spec lands on `staging` (created
from `origin/main`, unprotected) and Josh merges `staging` → `main`
himself. Blocked everywhere: `production`, `release`/`release*`, and
force-push.
Repo: `videolegacy` (greenfield)

## 1. Intent

My parents and older relatives (70–85, phones and laptops, zero tolerance for
installing anything) open a personal link, tap one button, and talk to a camera
or a microphone. What they say lands in my Google Drive, organised per person
and date, and stays there for my daughter to watch decades from now. Nobody
installs an app, creates an account, picks a file, converts anything, or does
anything twice. I get told when a story arrives and when the stories stop
arriving; I never chase a file.

The app is a **capture funnel**. Google Drive is the archive and the only
viewing surface (decided 2026-12-13). The app's job is to make the funnel
impossible to fail at, for people whose failure modes are locked screens,
backgrounded tabs, weak mobile data, and phones from 2016.

## 2. Users

- ** Relatives — 15–25 people.** Phones at most 2–3 years old: iPhones on
  iOS 26/27 (27.2.1 current, Nov 2026), Androids of the same vintage,
  some laptops. English UI. They will not read instructions.
- **Josh (me) — operator.** Developer; runs Docker + Tailscale on an
  always-on Linux laptop; wants zero maintenance and no interference with his
  own work on that machine.
- **Daughter — future viewer.** Decades out. She opens Drive, not this app.

## 3. Goals / non-goals / anti-goals

**Goals**

1. Record video or voice-only from a per-person link; no login, no install.
2. 10+ minute takes survive: flat browser memory, no crash, no lost seconds.
3. Any interruption (screen lock, tab switch, tab discard, network drop, dead
   battery) ends the take cleanly and preserves everything already captured.
4. Archive lands in Google Drive as compact, universally playable MP4
   (H.264/AAC); never-transcoded originals are kept alongside (decided
   2026-12-13: keep originals in Drive).
5. Arrival notification per take; weekly digest showing who is silent.
6. Runs on the home laptop behind Cloudflare Tunnel; must not disturb dev
   work; one-afternoon migration path to a $6–12/mo VPS as the fallback.
7. After a take is confirmed in Drive, the worker creates an
   anyone-with-link reader permission (`rclone link`, or Drive API
   `permissions.create` + `webViewLink`) and stores the URL; the
   confirmation screen and the person's own page link to it. **Zero
   hosting** — Drive's player, Drive's bandwidth (decided 2026-12-13,
   superseding the earlier "Drive only, no playback at all" answer).
8. Identity: a `slug-tail` bearer link — readable slug + 60-bit
   unguessable tail — plus **once-per-device email verification with
   first-device grace and a ~1-year sliding remembered device** (not 90
   days: twice-a-year recorders are the expected pattern), so recording
   stays one tap (§6.1a). No passwords, no accounts, no SMS, no
   third-party auth vendor below the written v2 triggers.

**Non-goals (v1)**

- No video hosting, proxying, or streaming of our own. The share-link
  addition is deliberately small — **a link column, a list view, and a
  Telegram message, not a playback path**: if a request needs more than
  that (a player, comments, transcripts, search, albums), it is a new
  decision, not v1 growth.
- Editing, trimming, or retake flows. The app never deletes a take: the
  confirmation screen's "Not right? Ask Josh to delete" records a request
  and pings Josh on Telegram — deletion is his, always.
- Transcription, prompts to relatives (decided: digest only, no auto-nudge
  email), multi-family/tenant anything, public signup, mobile apps.
- User accounts, passwords, SMS OTP (A2P 10DLC — §6.1a), or third-party
  auth vendors; the revisit triggers that would reopen that decision are
  recorded in §6.1a so it stays a decision, not a dogma.

**Anti-goals (failure even if it technically works)**

- A 78-year-old is ever shown an error code, a file picker, or the word "codec".
- A recorded second is ever lost after it reached the device's network stack.
- A re-encode ever destroys the only copy of an original.
- ffmpeg makes my laptop fans spin during my own work.

## 4. Verified constraints (all checked 2026-12-13; sources in Appendix B)

| # | Constraint | Consequence for the design |
|---|---|---|
| C1 | `getUserMedia` requires a secure context (HTTPS or localhost); `navigator.mediaDevices` is `undefined` otherwise (MDN). | Public hostname with valid cert. Family is not on the tailnet → Cloudflare Tunnel. |
| C2 | Cloudflare-proxied requests (Tunnels are always proxied) cap request bodies at **100 MB on Free/Pro**. | A 10-min take (~112 MB) CANNOT be one request. Uploads must be chunked ≤ ~15 MB. Chunking is a correctness requirement, not an optimization. |
| C3 | iOS Safari ends/mutes camera capture when the tab hides or the screen locks (WebKit bug 172200 behaviour; still true on iOS 26). Wake Lock exists iOS 16.4+ (standalone fixed 18.4) but never survives app/tab switching. | Interruptions must *end takes and save*, never try to resume capture. Wake lock is best-effort for the happy path — and at the iOS 18+ floor every supported device has it, standalone included. |
| C4 | MediaRecorder codecs: Safari = MP4/H.264/AAC (only, until 18.4). Chrome 126+ (Jun 2024) records MP4/H.264/AAC **when asked**; default is WebM VP8/VP9+Opus. Firefox: WebM/Opus only. | Request `video/mp4;codecs="avc1,mp4a.40.2"` with `isTypeSupported` fallback to WebM. Transcode becomes a rare fallback path, not the norm. |
| C5 | Default bitrates: Chrome 2.5 Mbps, Safari 10 Mbps, Firefox 2.5 Mbps. Explicit `videoBitsPerSecond` is honoured (incl. iOS). | Cap at capture: 720p @ 1.5 Mbps + audio 96k. Space is won at record time, not in post. |
| C6 | Timeslice chunks are not independently playable (only the first carries the WebM init segment / MP4 init data). Chunk sizes are irregular (Safari camera-pause can emit 15× blobs; Chrome-on-Android screen lock emits one huge chunk on unlock). | Server reassembles one continuous file per take; client treats chunks as an ordered byte stream, never as files. Batch POSTs; never trust chunk sizes. |
| C7 | rclone's shared Google Drive `client_id` "is being retired and will stop working during 2026" (rclone docs). Drive upload cap 750 GiB/day (rclone docs) — irrelevant here. `drive.file`-scope files are invisible to rclone after a client_id change. | Own OAuth client, published (not "Testing" mode — grants expire weekly in Testing), unverified-but-published is fine for personal use. Use `drive` scope pinned to a root folder. |
| C8 | Storage at target volume ≈ 4.5–5 GB/yr (≈ 9 GB/yr worst case if every take needed an original kept). Free tier 15 GB; 100 GB = $1.99/mo. Archive lives in the daughter's dedicated account — created recently, no space used, so the runway is clean (set at approval); the inactive-account liability that offsets this is handled in §6.5. | Compactness at capture yes; storage-driven deletions no. Originals kept. |
| C9 | x264 720p veryfast encodes at 43–100+ fps on ordinary CPUs. | 3-min clip ≈ under a minute on 2 capped threads. CPU containment: `nice 19`, `-threads 2`, container `--cpus 1.5`. |

## 5. Approaches considered

**A — Self-hosted single service on the home laptop, Docker, Cloudflare Tunnel
(picked; matches the brief).** Zero marginal cost, data stays home, you already
run Docker + Tailscale. Trade: availability = laptop uptime (see §7 row "host
down"; the migration path in §6.9 is part of the design, not a rewrite).

**B — Same stack on a VPS from day one.** Buys uptime and nothing else — the
stack is identical on both hosts (C1/C2 apply anywhere). Costs $72–144/yr and
puts family video in a datacenter. Your brief makes it the fallback; the spec
keeps it one `docker compose up` + DNS repoint away.

**C — Tailscale Funnel as ingress.** No domain needed, HTTPS via `ts.net`, no
port forwarding — but Funnel traffic relays through DERP with
**non-configurable bandwidth limits** (Tailscale docs). Fine for admin, wrong
for 100 MB uploads. Rejected for the media path; Tailscale stays for admin and
ops access.

**D — Adopt/adapt RecordMint (self-hosted, browser capture, "own your
data").** Closest in spirit, but its own README/roadmap (checked 2026-12-13)
marks recording, sharing and playback as *still being built*; it targets
S3-style buckets, not Drive, and has no per-person invite or elderly flow.
Re-evaluate if it matures; not a base for this.

**E — Commercial recorder widget (addPipe et al.).** Mature capture client —
but recordings transit their cloud, subscription pricing, and the whole point
here is a family-owned archive. Rejected.

**Stack (my calls, one line each — you talk outcomes, I pick how):**

- **One TypeScript service on Node.js.** Single process, ~100–150 MB RAM idle;
  you read TS; the recorder page and server share a language.
- **SQLite** (single-writer is fine at tens of takes/yr) for people, takes,
  chunk journal, event log.
- **ffmpeg and rclone as child processes.** Never re-implement muxers or the
  Drive API.
- **Vanilla-TS recording page, no framework, no build step** (esbuild only if
  it ever needs one). One page, three states.
- **No queue/job infra.** An in-process worker with a lock handles normalize →
  upload → notify sequentially. At this volume a queue would be decoration.

## 6. The design

### 6.1 People and links

- Each person: `{name, email?, token, created, revoked?}` in SQLite
  (email is optional — a person without one recovers via the Josh channel,
  §6.1a).
- Link: `https://stories.example.com/r/grandma-k7x2m9q4tb3n` — a
  `slug-tail` token: readable slug (UX only, zero security value,
  collisions allowed) + 12 characters from a 32-symbol unambiguous
  alphabet (no 0/O, 1/l/I) = 60 bits of entropy. Unguessable without
  leaning on the rate limiter; stored hashed (sha256) so a DB leak leaks
  no links; revocation is instant; rotation keeps the slug, mints a fresh
  tail, and enforces one active token per person. Shape and rationale:
  §6.1a.
- No login of any kind for relatives. Rate limits per token (60 req/min,
  20 takes/day, 2 GB/day) blunt brute force and runaway tabs.
- Links never expire until revoked — a bookmark from 2027 must still work.
- Take watch-links (§6.5) are bearer secrets of the same grade as the
  personal link: the link *is* the permission. Revoking one is a permission
  removal (admin action), never a code path the app takes on its own.
- Take IDs are unguessable random values of the same grade as tokens
  (builder-check hardening, my call 2026-12-13): `GET /api/takes/:id`
  hands out the watch URL, so a guessable id leaks a recording.

### 6.1a — Identity, verification, and recovery (owner requests, 2026-12-13)

**The requests.** (1) Magic-link or OTP auth against email or SMS, "so we
know it is actually them, and so their page can show their own video
links." (2) Follow-up: the link is a bearer credential and must not be a
long number — cover token shape, the forwarding problem, and a
verification ladder, and recommend where to stop. (3) Follow-up
(2026-12-13, pre-merge): an alternative — **email login as the primary
door** — assessed on its merits below.

Corrections of the record first: the current design has no printed
card/QR (links are texted from the admin page), and the person's page
already shows their own takes and watch links — possession of the link is
what shows them. So the honest shape of request (1) is **lost-link
recovery and leak containment**, not a videos page, and only weakly
"knowing it is actually them": a video take shows a face, a voice take
shows a voice, and an email code proves control of an inbox — often
serviced by an adult child — not personhood.

**What a relative actually types — read this before objecting to
"codes": nothing, on the primary path.** The 12-character tail lives
inside the URL they tap; no human ever types it. The only typed string
in the entire relative experience is a 6-digit email code — once, on a
*second* device only, never on the first, never per session, never per
take — and even that sits behind a flag (below). An implementation that
makes a relative type the tail, or a code before the record button, is
simply wrong per this spec.

**Alternative evaluated on its merits: email login as the primary door
(owner proposal, 2026-12-13).** One public page, a login box, type your
email, receive a magic link, land in your session (your takes, the
record button); the roster is the list of ~8–20 known emails.

- *What it buys:* one identity mechanism instead of two — no token
  table, no rotation, no device registry; a login pattern everyone has
  seen; admin collapses to a list of emails.
- *What it costs — the owner's own four, plus two more:*
  1. Typing an email on a phone keyboard (the @, autocorrect) is among
     the hardest common mobile tasks for this audience. The hybrid's
     primary path is a **tap** on a link Josh already texted.
  2. A magic link opens on whichever device holds the mail — so
     recording-on-phone / mail-on-iPad is a dead end, and the only fix
     is a typed code… the exact thing this proposal removes.
  3. Spam folders block the **core flow**, not just recovery. The
     hybrid's core path has zero email dependency; deliverability only
     ever gates the rare recovery path.
  4. Session expiry becomes a login ceremony unless the cookie is
     long-lived — which is the same remembered-device machinery the
     proposal hoped to delete, now load-bearing for every visit.
  5. New: every cookie loss (device reset, storage eviction, new phone)
     restores the full type-email → await-link ritual, where the
     hybrid's recovery is tapping a link in Josh's text — which is still
     sitting in their messages.
  6. New: a public login box is a familiar attack surface, and mail
     scanners pre-fetching one-time links add silent rot.
- *Verdict:* **declined as the primary door.** It is simpler for the
  codebase and harder for exactly this audience; all six costs land on
  the common path, where the hybrid pays them only on rare paths. The
  idea is not discarded — it is already the design's **recovery
  channel** ("email me my link"), which is where an email-gated flow
  belongs: rare-path, optional, with the Josh channel behind it.
- *Concession adopted from the proposal:* the once-per-second-device
  wall is now a runtime flag — `identity.device_wall`, default **on**.
  If pilot or digest evidence says the wall buys nothing for this family
  (codes sent vs completed; codes blocking first recordings), it flips
  off without a redesign, and the design drops to v0 (possession +
  recovery) by configuration.

**1) Token shape — what is generated, how it is stored.** The token is
`slug-tail` (see §6.1):

- `slug` — a human-chosen readable name ("grandma", "uncle-ray"). UX
  only, zero security value, collisions allowed; never relied upon.
- `tail` — 12 characters from a 32-symbol unambiguous alphabet (no
  0/O, 1/l/I), e.g. `grandma-k7x2m9q4tb3n` = **60 bits of entropy**: a
  botnet guessing a million candidates per second averages ~36,000 years
  per link, so unguessability does not lean on the rate limiter. The
  owner's instinct is right that a long number is unnecessary — 8 base36
  characters (41 bits) is defensible *under* the rate limits, but 12
  lookalike-free characters cost nothing extra to read aloud and make the
  secret unconditionally robust.

Stored: the full token string is hashed (sha256) and indexed — a DB leak
leaks no links; the slug is stored in the clear (public by nature);
rotation keeps the slug and mints a fresh tail. Rate limits key on the
token hash + source IP. If a presented token's slug matches but the tail
does not, the page says "this link looks mistyped — ask Josh to re-send
it," revealing nothing else (the slug is guessable by design; the tail is
the secret, so the hint costs nothing).

**2) The forwarding problem — mitigations and what they are worth.**
Inherent to bearer URLs: a forwarded link *is* the credential.

- **Worth it — one-person-one-token** (already the rule): rotation on
  suspicion or recovery is instant containment; there is never a second
  live link for the same person.
- **Worth it — no share affordance:** no share or copy-link control
  anywhere in the UI, and deliberately neutral link-preview metadata
  (`og:title` "Family Stories") so pasting the URL into a family chat
  does not render an enticing card. The browser's URL bar is unavoidable;
  the page simply never advertises sharing.
- **Worth it — new-device flag:** the arrival email and digest note when
  a take came from a device not seen before — the anomaly signal that
  makes forwarding *visible*.
- **Worth it — once-per-device verification (the ladder below):** the
  only structural mitigation, because a forwarded link lands on a device
  the owner has never used.
- **Not worth it:** origin-bound WebCrypto device keys (v2 machinery —
  key-loss and rotation flows multiply, elderly device churn breaks
  them); scheduled capture windows (kills spontaneity); per-session
  codes (violates one-tap recording).
- **Accepted residual:** whoever gets the link *before the owner ever
  opens it* becomes the "first device" (see grace below) — bounded by the
  new-device flag and by the medium itself showing faces.

**3) The verification ladder.**

- **v0 — possession only.** Identity = holds the link. Frictionless;
  forwarding = full access. (What this spec said before the follow-up.)
- **v1 — possession + once-per-device email code. Recommended stop,
  with first-device grace** (the whole wall is `identity.device_wall`,
  default on — see Alternatives above):
  - The **first device** to open a fresh or rotated link registers
    silently — no code, recording one tap. This protects the
    highest-stakes moment, the twice-a-year relative opening the texted
    link for the first time, from the spam-folder dead end.
  - **Every other device** gets one 6-digit email code (15-minute TTL,
    stored hashed, ≤5 attempts, per-email lockout, no-enumeration
    responses), then is remembered. One wall; record and history both sit
    behind it on non-remembered devices.
  - **Remembered-device cookie:** server-set, HttpOnly, Secure,
    SameSite=Lax, opaque 128-bit id stored hashed with (person,
    first-seen, last-seen). Life **~1 year with sliding renewal on every
    visit — not the owner's 90 days.** At 90 days, a twice-a-year
    recorder — the *expected* usage pattern — codes at every visit; at
    one year sliding they never code. The owner's own requirement,
    "recording stays one tap," is better served by the longer sliding
    window; 90 days quietly taxes exactly the intended audience.
  - The code is **typed on the recording device, never a magic link**
    (owner's position, confirmed: a link opens on whichever device reads
    the email — the wrong device, for someone recording on a phone while
    reading mail on a laptop — and mail-scanner pre-fetches consume
    one-time URLs).
  - Rotation (recovery or suspicion) resets the device registry; the
    registry is person-scoped, so a couple sharing one iPad each code
    once, separately, then are remembered.
  - The Josh channel (admin re-sends the link by text) remains the
    zero-tech fallback for people whose email is a spam folder or a
    memory.
  - Verification never appears per session, per take, or on the
    just-recorded confirmation screen (Watch it and the delete request
    included); an implementation that codes the confirmation screen
    violates this spec.
- **v2 — accounts (Clerk or equivalent).** Only on evidence, below.

**Recommendation: build v1 exactly as above and stop.** First-device
grace buys nearly all the forwarding containment of full per-device
gating — the threat is a *second* device, not the first — at a cost of one
code per genuinely new device, amortized to zero for anyone who visits
more than once a year.

**Evidence that would justify moving up (v1 → v2):** the roster passes
~100 people, or public signup is requested; observed misuse of a
forwarded link (a take that is not the person — caught by the new-device
flag or by the video itself; a delete-request storm; watch-link access
from outside the family); recovery failures becoming routine (codes sent
but not completed, Josh-channel rescues dominating); password,
portability, or separate-family-branch requests.

**Evidence that would justify moving down (v1 → v0):** code prompts
blocking first recordings — the log knows ("code sent, no take within
24 h," repeated) — or a year of digests showing re-codes with zero
anomalies, meaning the friction is buying nothing.

**No SMS in any rung.** Owner-verified and vendor-confirmed: Twilio
requires A2P 10DLC registration for anyone, hobbyists included, and
unregistered US-bound 10DLC traffic has been fully blocked since
September 2023 — weeks of paperwork and per-message fees to reach numbers
this audience also keeps changing.

**No Clerk below v2.** 4–20 known people, no public signup, one flow. The
honest comparison: ~40 lines on SMTP this design already runs, versus an
external availability dependency for a private family app, PII to a SaaS,
React-first integration into a deliberately framework-free page, and one
more vendor that must outlive a decades-long archive. (Clerk does support
email magic links, email OTP, and SMS OTP, and its free tier is far
beyond family scale — owner-verified; none of that changes the calculus
below the triggers.)

**A printed card/QR is distribution, not identity.** A card carrying the
personal link (QR plus the URL in print — now a *short*, readable URL) is
a good possession artifact for this audience: fridge-grade persistence,
survives phone replacement, needs no email. Optional nicety; the link
remains the credential either way.

**Residual risks, stated honestly.** Deliverability (the code lands in a
spam folder for exactly the demographic least able to recover from that)
— mitigated by sender-side SPF/DKIM and the Josh channel. The
first-device grace is spoofable by whoever opens the link first —
bounded by the new-device flag and by faces. And the ladder is
instrumented: the digest reports codes sent vs completed, so rung
movements stay evidence-driven rather than vibes-driven.

### 6.2 The recording page (what the relative experiences)

One page, three states. Big type (≥18pt), high contrast, one primary action
visible at a time. Works one-handed. English.

**State 1 — greeting.**

```
        Hi Mom. 💜

   Tell Ella a story she can watch
   when she's grown up.

   [ ⏺  Record a video ]      (big, red)
   [ 🎙  Just use my voice ]   (big, outline)

   It's saved as you talk.
   Nothing for you to send.
```

Below the buttons, the person's own history — plain rows, no media of ours
(each row's link is a Drive share link, §6.5):

```
   Your stories so far:

   Dec 13 · a story for Ella · 7 min · [ ▶ Watch ]
   Dec 01 · a voice message  · 4 min · [ ▶ Watch ]
```

The middle column is the take's label — auto-generated in v1 (kind +
duration), it is the column where a prompt would land if prompts ever
become a thing. Takes appear once their Drive copy (and link) is confirmed.

At the very bottom of the greeting, one quiet line:

```
   Lost your link? We can email you a code.
```

→ enter the email Josh has for you → a 6-digit code arrives → typed right
here, on this device → the page is yours again (a fresh link; the old one
retires). No magic link anywhere; §6.1a explains why. The same code —
typed on this device — is also the one wall a *second* device sees (a
forwarded link, a new iPad): once, then that device is remembered
(§6.1a, the ladder). On the first device of a fresh link and on
remembered devices, verification never appears at all.

**State 2 — recording.** After the browser's own camera prompt: live preview
(selfie), the person's own face large, a pulsing red border, elapsed time in
huge digits, and one line: *"Your story is saving as you go."* A small
"keeping your screen awake" badge while wake lock is held. One button:

```
   [ ⏹  I'm finished ]
```

**State 3 — saved.**

```
   ✔  Saved, Mom.

   7 minutes of story are safe.
   You can close this page now —
   or record another.

   [ ▶  Watch it ]                 (appears a few seconds after "Saved",
                                    once the Drive copy is confirmed)

   [ ⏺  Record another ]   [ Done ]
```

"Saved" shows the moment the take is durable server-side; the Watch button
fades in when the pipeline finishes (the page is already polling take
status). Beside it, one quiet secondary control:

```
   [ Not right? Ask Josh to delete ]
```

which records a delete request and answers plainly — "Josh will take care
of it. Nothing is deleted by this page." (§6.6). No destructive control
exists anywhere else in the UI.

If the person's phone interrupts (call, lock, app switch), when they return —
same tab or a fresh load of their link — they see:

```
   Your recording stopped early —
   but 4 minutes of story were saved.

   [ ⏺  Record another ]   [ That's enough for today ]
```

The line "Nothing was lost" is added only when it is true — when the queue
flushed completely before the take ended. In the rarer case where a frozen
page outlived the server's finalize backstop (§6.3), the screen says how
many minutes were saved, full stop, without the claim.

Voice-only is State 2 with a waveform and no preview; everything else
identical. No retake/delete flow in v1: what's recorded is the keepsake, and
no destructive control beyond the delete-*request* button exists for a
78-year-old to tap by accident.

The watch links and the history list are the entire playback surface. Scope
guard (Josh, 2026-12-13): this is a small addition, not a playback path —
if growing it needs more than a link column, a list view, and a Telegram
message, it is out of scope for v1 and comes back as a new decision.

### 6.3 Capture and upload (the engineering core)

**Supported floor (set at approval, 2026-12-13): iOS 18+ Safari and
current Chrome on Android/desktop.** Family phones are 2–3 years old (iOS
26/27 today), so this floor is generous, and it buys a real simplification:
no fallback design for older devices — **no file-upload path, no legacy
capture mode** — a device below the floor gets the plain-language "please
use another device" page (§6.7). At this floor every supported iOS has
Wake Lock (16.4+) including standalone mode (fixed in 18.4).

**Order of operations while recording:**

1. `getUserMedia({video: {width: ideal 1280, height: ideal 720, frameRate:
   ideal 30, facingMode: "user"}, audio: {echoCancellation, noiseSuppression}})`
   (voice-only: `audio` only).
2. `mimeType`: first supported of
   `video/mp4;codecs="avc1.42E01E,mp4a.40.2"` → `video/mp4` →
   `video/webm;codecs=vp8,opus` (voice: `audio/mp4;codecs=mp4a.40.2` →
   `audio/webm;codecs=opus`). The probe (`isTypeSupported`) is a **runtime
   capability check, never an assumption** — Chromium only exposes MP4
   recording where the OS actually has an H.264 encoder (some Linux builds
   without proprietary codec support answer `false`) — so the page discovers
   what the device can do, prefers MP4 where possible, and falls back to
   WebM, which makes the transcode path a rare fallback rather than the norm.
   Report the chosen string to the server with the first chunk; the server
   trusts only its own `ffprobe`, never the client.
3. `new MediaRecorder(stream, {mimeType, videoBitsPerSecond: 1_500_000,
   audioBitsPerSecond: 96_000})` (voice: `audioBitsPerSecond: 64_000`),
   `start(1000)` — 1 s timeslice.
4. Every `dataavailable` chunk goes into an ordered upload queue; it is
   **never** accumulated into a Blob beyond the queue cap. POSTs batch queue
   items up to **15 MB per request** (C2: hard ceiling 100 MB; 15 MB leaves
   6× margin for big anomalous chunks, which are `Blob.slice()`d if oversized).
5. Wake lock is requested at record start, released at stop, re-requested on
   `visibilitychange → visible`; while held, a badge says so (C3: it only
   protects the screen-lock-while-foreground case).
6. `track.onended`, `recorder.onerror`, `pagehide` → flush queue, call
   `finish`, transition to State 3 (interrupted variant).
7. A 15 s heartbeat while recording lets the server auto-finalize a take
   that has gone **silent for 30 minutes** (dead battery, discarded tab —
   C3/C6). The backstop is deliberately long: silence also describes an
   Android screen lock (audio keeps recording, chunks flush on unlock —
   §6.7) and a mid-take network drop whose queue hasn't hit its cap, and
   both of those must be allowed to *continue*. Thirty minutes only ends
   takes whose owners are truly gone; an arrival email half an hour late
   harms nothing. The client-side queue cap (below), not this backstop, is
   what actually ends a network-drop take.

**Upload protocol (custom sequential append; tus was considered and set
aside — we control both ends, and tus's unknown-length/termination extensions
buy nothing here that 80 lines of offset-journal code don't):**

```
POST /api/takes                      {token}        → {takeId, nextOffset}
PUT  /api/takes/:id/chunk?offset=N   [raw bytes]    → 200 {nextOffset}
                                                      409 {nextOffset}   (resync)
POST /api/takes/:id/finish           {durationMs…}  → 202
GET  /api/takes/:id                                  → {status, watchUrl?}
```

Each request carries `X-SHA256` of its bytes; the server appends **only if**
`offset == currentSize`, and journals the last few accepted (offset, length,
sha256) records per take so a retry of an already-acked request is an
idempotent 200. A 409 response tells the client the server's true offset and
the client resyncs (drops acked prefix). Appending to a take the server has
already finalized returns **410 Gone** with the take's final state — the
client then stops and shows the interrupted-saved screen. Retries:
exponential backoff to 30 s, for as long as the take is **live** — live
means the recorder is still running AND the server has not finalized. (A
410 collision is rare — it needs a frozen tab whose queue outlives the
30-minute backstop — but the contract defines it so no byte is ever
silently dropped: the screen states exactly how many minutes were saved.)
**Queue cap: ~30 MB (~2.5 min of video).**
When the cap is hit (sustained offline), the page stops recording politely
and finalizes — the interruption UX above, with "your internet paused."

Take hard cap: 60 min (configurable), gentle "two minutes left" warning at 58.

**Why one recorder + chunked append, not a recorder restarted every 2 min:**
restarting drops ~100–300 ms at every boundary (a word, a breath), churns the
iOS recorder lifecycle five times per take, and buys nothing the queue doesn't
— memory is flat either way because chunks leave the page as they POST, and
requests are small either way because of C2. "Segments" exist only as batches
on the wire, never as capture boundaries. (The segment-restart approach is
workable and remains the documented fallback if a device misbehaves with
timeslice; see §7.)

### 6.4 Server pipeline (per take, in-process worker)

```
finish (or auto-finalize)
  → close file; ffprobe
  → UPLOAD ORIGINAL FIRST: rclone copy → Drive (verbatim bytes, untouched)
  → if already MP4/avc1/AAC:  remux only   -c copy -movflags +faststart
    else (WebM/VP8/Opus):     transcode    x264 veryfast, 1.5M, 96k AAC,
                               nice 19, threads 2, container --cpus 1.5
  → rclone copy derived MP4 → Drive; rclone check (size + MD5)
  → create share link: rclone link  (anyone-with-link reader; the Drive-API
    equivalent is permissions.create type=anyone role=reader, then store
    webViewLink); store the URL against the take
  → best-effort: files.update copyRequiresWriterPermission=true
    (see §6.5 caveat — attempted, never depended on; executed as a
    runbook step with evidence, §8)
  → mark take saved; email arrival (with the watch link); **retain the
    local copy as the second archive location (§6.5 — never pruned)**
```

Notes:

- `-movflags +faststart` matters: live-written MP4/WebM lack duration and a
  seek index; the remux (seconds, no re-encode) makes the archive file
  well-formed and streamable.
- The **original uploads before any re-encode runs** — the invariant below.
- Transcode failure: the original is already archived; email Josh; retry
  normalize later; the take is still "saved."
- Verification before deletion is `rclone check`-grade (byte size + MD5;
  Drive computes MD5 on upload). The staging directory is append-only and
  survives container restarts (Docker volume).
- **Conversion is not a space lever.** The space lever is the capture bitrate
  cap (C5). A re-encode of an already-good file saves nothing — it only
  costs a generation — so MP4-native takes are remuxed (`-c copy`) and never
  re-encoded, and the transcode branch exists solely to make WebM fallbacks
  universally playable.

**Data-safety invariants (the spec's hard rules):**

- **I1** — Memory held in the browser never exceeds the queue cap (~30 MB),
  whatever the take length.
- **I2** — Every accepted chunk is durable on the laptop before the page
  discards it (append + journal; fsync strategy is builder's latitude, but an
  app crash may never lose more than the single in-flight request).
- **I3** — No local byte is deleted until its Drive copy is verified.
- **I4** — A re-encode never precedes the original's verified archive copy.
  The original always reaches Drive: as the take file itself (MP4-native), or
  in `originals/` (transcoded takes).
- **I5** — Every public request body is ≤ 15 MB (C2 hard cap 100 MB).
- **I6** — The local mirror is the second location of record: takes are
  retained locally after Drive verification (never pruned for space at
  current volumes), and Drive↔mirror drift is reconciled weekly with an
  alert (§6.5).

### 6.5 Where the video ends up (formats, layout, retention)

```
Google Drive — "Family Stories/"
  <Person Name>/
    2026/
      2026-12-13 1420 — video.mp4      ← the archive copy (H.264 + AAC, faststart)
      2026-12-13 1420 — video.json     ← sidecar: sha256, duration, device, take id
      originals/
        2026-12-13 1420 — video.webm   ← only when transcoded (Firefox / old Chrome)
```

- Archive format: MP4, H.264 (constrained baseline), AAC — plays in
  QuickTime, Windows, TVs, browsers, Google Photos, and everything
  granddaughter-era. Voice takes: `.m4a` (AAC).
- `originals/` holds **only takes that actually needed a re-encode** (WebM
  sources). Where capture already produced H.264/AAC MP4 — Safari, and
  Chromium where `isTypeSupported('video/mp4')` says yes — that file *is*
  the archive: never a second identical copy (refined by Josh, 2026-12-13).
  The majority of takes (Safari + Chrome 126+) therefore have exactly one
  Drive copy, with zero quality lost anywhere.
- Worst case (all-Firefox family): ~2× the C8 volume. Accepted.
- **Share links (added 2026-12-13, superseding "no playback at all").**
  After verification the worker creates the link with `rclone link`
  (rclone's own link command: "create, retrieve or remove a public link to
  the given file or folder"; `--unlink` revokes) or the Drive API
  (`permissions.create` type=anyone role=reader, then store `webViewLink`).
  Caveats, written in as hard notes:
  - **Viewers can download by default.** The per-file "viewers can't
    download/print/copy" setting exists in the API as
    `copyRequiresWriterPermission` (`files.update`, Google's
    content-restrictions guide) — but Google's help marks the UI toggle as
    available for work/school accounts, and reports from personal accounts
    are mixed. So the pipeline sets it **best-effort** and the security
    posture never depends on it; verify actual behaviour on the real
    account at build time, do not assume.
  - **The link is permanent until revoked — it is the secret.** A leaked
    watch link is a leaked recording (grade-equal to the personal recording
    link); revocation is a permission removal, an admin action.
  - **Anonymous viewing is Drive's player, not ours** — subject to Google's
    player, sign-in prompts, and abuse heuristics, none of which this app
    controls or can promise around.
- Daughter's access: the archive already lives in **her** dedicated
  account (decided at approval: created recently, no space used) — she
  inherits by owning it. Josh holds the account's credentials until she
  is old enough to take custody, and the Inactive Account Manager plus the
  yearly sign-in discipline (next bullet) are configured on that account.
  (A two-minute task, flagged here because "decades" is the actual
  requirement.)
- **Durability: two locations, deliberately (set at approval, 2026-12-13).
  Not a footnote, a rule.** The owning account is the daughter's, and
  Google's inactive-account policy (owner-verified and confirmed against
  Google's own policy pages: an account unused for **two years** may be
  deleted together with its data) makes an archive nobody signs into a
  decade-scale liability. Therefore:
  - **Yearly sign-in discipline.** Either the archive lives in an account
    Josh signs into routinely, or — as chosen, the daughter's — the digest
    carries a once-a-year reminder: "sign into the archive account and
    use Drive for a few minutes." The requirement is Josh's to honor; the
    app makes it impossible to forget.
  - **The local copy is the second location, not a convenience.** Nothing
    is pruned after Drive verification: the staging directory becomes a
    durable local mirror of the archive (≈5 GB/yr growth, decades of
    headroom on any laptop disk). A weekly reconcile (`rclone check`
    mirror vs Drive) alerts on drift; the digest reports mirror size and
    any drift. Invariant I6 encodes this.
- Laptop retention: the mirror above, plus SQLite (metadata + per-take
  event log) with a nightly tiny backup (DB + logs) to
  `Family Stories/_system/`.

### 6.6 What Josh experiences

- **On arrival:** one email — "Mom recorded 7 minutes — Family
  Stories/Mom/2026/2026-12-13 1420" — plus the take's watch link.
- **Delete requests:** the "Not right? Ask Josh to delete" button records
  the request in the DB, shows the relative a plain "Josh will take care of
  it" confirmation, and pings Josh on Telegram (bot API — one HTTP call,
  one env token; a channel that works even when email is the thing that
  broke). Deletion itself is Josh's, always: the app has no delete path for
  takes. Requests also surface in the digest and the admin page.
- **Weekly digest (Monday):** per person — takes this week, minutes, days
  since last take (a gentle "60+ days" marker on the silent ones); system
  section — anything stuck in staging, open delete requests, recovery
  codes sent vs completed, mirror size and drift, storage used, tunnel
  incidents, and the **once-a-year archive-account sign-in reminder
  (§6.5)**. Digest only: you do the nudging yourself, by phone (decided
  2026-12-13).
- **Admin page** (served only on the Tailscale interface, never through the
  tunnel): add a person (returns the link to paste into a text message),
  revoke/reissue, **re-send a link to a person — the zero-tech recovery
  channel #2 (§6.1a)**, record a person's email, browse takes and their
  pipeline status, see staging, see failed recovery attempts, resend
  digest, edit config. A table and three forms; no framework.
- **When it breaks:** email within 5 minutes (external uptime monitor pinging
  `/api/health` through the public hostname — a dead tunnel is the failure
  you can't see from inside the house).

### 6.7 Failure modes

| What happens | What the relative sees | What the data does | What Josh sees |
|---|---|---|---|
| Screen locks / tab hides (iOS) | On return: "stopped early — N minutes saved, nothing lost" | Capture ends (C3); queue flushed; take finalized | Arrival email as normal (shorter take) |
| Screen locks (Android Chrome) | Nothing — audio may keep recording, video resumes on unlock | Take continues; valid file with mixed sections (verified addPipe finding) | — |
| Phone call / app switch (iOS) | Same as lock | Same | — |
| Tab discarded by iOS memory pressure; link re-opened | "We saved 4 minutes from earlier" banner + choices | Uploaded bytes were durable server-side; server-side auto-finalize on heartbeat loss (30 min). If the person returns before that, the take is still open; if after, the banner shows the finalized take with its watch link | — |
| Network drops mid-take | "Your story is still saving… (it will wait)" | Chunks queue (≤30 MB); retry w/ backoff; reconnect resumes append at server offset while the take is live; a 410 marks server-side finalization (§6.3) | — |
| Network down > queue cap | "Your internet paused — we saved N minutes" | Take finalized with what's uploaded | — |
| Laptop off / crashed / tunnel down | Cloudflare error page (nothing we can render) | Nothing lost; takes already in Drive stay | **Alert within 5 min** (external monitor) + auto-restart (`restart: unless-stopped`) |
| Drive upload fails (quota / auth) | Nothing — take already showed "saved" | Staging retained; retry queue; invariant I3 holds | Email + digest flag |
| rclone OAuth refresh fails | Nothing | Same | Email; re-auth is one `rclone config reconnect` |
| Transcode fails | Nothing | Original already archived (I4); derived retried | Email |
| Safari's own pause-camera UI used | Recording continues (audio; known WebKit quirk adds silent-ish audio) | File valid; quirk documented (WebKit bug 279432) | — |
| Ancient browser (no MediaRecorder / no supported mime) | Plain-language page: "please use another device, or ask <Josh>" | Nothing recorded | — |
| Camera permission denied | Plain-language re-allow instructions | Nothing recorded yet | — |
| Battery dies mid-take | On next link open: saved-so-far banner | Everything uploaded is safe (I2/I3) | — |
| Take exceeds 60 min | "Let's continue in a new video" at 58 min | Second take file | — |
| Recovery code never arrives (spam folder, or no email at all) | "Ask Josh to re-send your link" (channel #2, §6.1a) | Nothing at risk; admin re-issues the link | Recovery attempts logged; failed ones visible in admin + digest |
| Link opened on a second/new device (forwarded link, new iPad) | One-time email code, then remembered (§6.1a ladder) | First device of a fresh/rotated token registers silently; rotation resets the registry | Arrival email + digest flag "first time on a new device" |

### 6.8 Laptop politeness (the dev-machine constraint)

- Server container: `--cpus 1.5`, `mem_limit 1g`; ffmpeg additionally
  `nice -n 19`, `ionice -c3`, `-threads 2`. A transcode of a 3-min clip is
  < 1 min of 1.5 capped cores (C9) — and rare (C4). Arrival traffic itself is
  trivial I/O. Idle cost ≈ 100–150 MB RAM.
- Uploads consume home **downlink** (a few hundred KB/s) — not the uplink
  Josh works on. The Drive push (uplink) happens after the relative hangs up,
  throttled by `--drive-chunk-size 8M` and `--transfers 1`.
- Nothing here preempts anything: chunk journal and SQLite are single-writer;
  no background CPU beyond the worker.

### 6.9 Deployment, monitoring, migration

- `docker compose` — two containers: `server` (Node + ffmpeg + rclone, two
  volumes: `data` staging/mirror, `db`), `cloudflared` (tunnel →
  `server:8080`). Public hostname routes only `/r/*`, `/api/*`,
  `/api/health`.
- **Cloudflare account and domains already exist (decided at approval):
  the hostname is a configuration value, not a purchase.** The named
  tunnel and DNS record are runbook steps with verification (§8); the
  builder develops and pilots over an ephemeral Cloudflare quick tunnel,
  which needs no account.
- Admin at `server:8081`, bound to the host's Tailscale IP, never routed
  through the tunnel.
- Laptop prerequisites: auto-boot after power loss (BIOS), sleep disabled
  while on AC, Docker enabled on boot, both containers
  `restart: unless-stopped`.
- External uptime monitor (healthchecks.io-style free tier, provider is
  builder's call) → email on 2 consecutive missed pings.
- Nightly: SQLite backup + event log → `Family Stories/_system/` via rclone.
- **VPS migration (the designed fallback):** `docker compose up` on the VPS
  with the same two volumes (the data volume now carries the mirror, so it
  moves with the stack; the DB file is portable), re-point DNS (or move
  the tunnel token). An afternoon, by design — the stack has no
  home-laptop coupling beyond the volumes.

### 6.10 Repository layout (outline; not built here)

```
videolegacy/
├── web/                      # the recording page — vanilla TS, no framework
│   ├── index.html            #   served at /r/:token
│   └── recorder.js           #   capture, queue, chunk client, state machine
├── server/                   # one Node/TS process
│   └── src/
│       ├── http.ts           #   routes: /r, /api/takes, /api/health; admin port
│       ├── ingest.ts         #   take lifecycle, append+journal, heartbeat watch
│       ├── pipeline.ts       #   ffprobe → upload → normalize → verify → prune
│       ├── drive.ts          #   rclone wrapper (own client_id, drive scope)
│       ├── notify.ts         #   arrival email, weekly digest, Telegram ping
│       ├── db.ts             #   SQLite: people, takes, journal, events,
│       │                     #   delete requests, watch links
│       └── admin.ts          #   tailnet-only admin page
│   └── Dockerfile            #   node + ffmpeg + rclone
├── deploy/
│   ├── docker-compose.yml
│   ├── cloudflared.yml
│   └── RUNBOOK.md            # Josh-executed production wiring + evidence
└── docs/
    ├── PILOT.md              # real-device pilot matrix + acceptance criteria
    └── superpowers/specs/    # this document
```

### 6.11 What it costs to run

| Item | Cost |
|---|---|
| Cloudflare Tunnel + DNS | $0 (account and domain already owned — hostname is config) |
| Tailscale (admin/ops) | $0 personal tier |
| Google One storage | $0 until ~15 GB (~3 yr at 4.5–5 GB/yr, daughter's clean account) → $1.99/mo for 100 GB (~20 yr) |
| SMTP (arrival + digest) | $0 (Gmail app-password or Brevo free tier) |
| Telegram bot (delete-request pings) | $0 (bot API) |
| Uptime monitor | $0 free tier |
| Electricity (incremental on an always-on laptop) | ≈ $2–5/yr |
| Local mirror disk (second archive location, §6.5) | ≈ 5 GB/yr — no cost at laptop scale |
| **Total** | **≈ $2–5/yr now → ≈ $30/yr once a storage tier is needed** |
| VPS fallback (if invoked) | + $72–144/yr |
| Build effort | ≈ a weekend for v1; minutes/month to run |

## 7. Pushback — where the brief is the wrong shape

1. **The storage fear is mis-scaled and nearly costless to satisfy.** At
   4.5 GB/yr the constraint is ~$1.99/month *eventually*. The right
   optimizations are the free ones (cap at capture C5, request MP4 natively
   C4). Deleting originals or recompressing would trade an irreplaceable
   archive for pennies — the spec keeps originals (your call, refined
   2026-12-13), and "compact" is defined at capture time only:
   **conversion is not a space lever; a re-encode of an already-good file
   saves nothing and only loses a generation.**
2. **"Notice when it stops arriving" without anything that makes it arrive is
   the halfway version.** The binding constraint on this archive's value is
   recording *volume*, not bytes — that's the actual product Remento sells
   (weekly prompts). You chose digest-only; the spec obeys, but the risk is
   real that a year from now Drive holds 11 videos and the digest is a
   guilt list. Nudging-by-phone works precisely because it's you — but it
   only works if you actually make the calls. The digest makes silence
   visible; nothing in v1 makes it stop.
3. **The always-on laptop is the weakest link, not the design.** A relative
   who visits their link twice a year and once hits a dead tunnel may never
   come back — no engineering inside the house fixes that; only monitoring
   (to know) and the VPS migration (to cure) address it. Budget your
   willingness to migrate honestly.
4. **Chunked upload is mandatory, not clever.** C2 (100 MB/request) makes any
   single-file upload of a 10-min take fail outright. The spec treats request
   size as a correctness invariant (I5).
5. **The transcode pipeline is nearly dead code in 2026** — keep it (Firefox
   relatives exist; laptops exist), but do not build job-queue scaffolding
   around it. It's a rarely-taken branch with `nice` on it.
6. **"10-minute takes on iPhone" must be designed as survive-interruption,
   not prevent-interruption.** Wake lock is a happy-path assist (C3). The
   spec's contract is: every interruption ends the take and saves; nothing
   ever resumes in place. Any design that promises "resume" on iOS is lying
   to you.

## 8. What's left to the builder (plan-level latitude)

**Builder rules (decided at approval, 2026-12-13 — these are constraints,
not latitude):**

- **No production credentials, ever.** The builder builds and verifies
  against throwaway accounts only (test Google account, Cloudflare quick
  tunnel, test Telegram bot, disposable SMTP). Every step that needs
  Josh's real assets — the Google OAuth client, the domain and named
  tunnel, the production bot token, production SMTP, the
  `copyRequiresWriterPermission` verification on the real account — is a
  runbook step Josh executes, each with a verification check and evidence
  handed back (e.g. `rclone lsjson` of the archive root, a successful
  healthcheck ping, a received test email, a test Telegram message, a
  `files.get` showing the field set).
- **Delivery (final, after same-day corrections — local-only →
  feature-branch + PR → direct-to-main → this): `main` is protected and
  is never pushed by the builder.** Work lands on `staging` — created
  from `origin/main`, unprotected — and Josh merges `staging` → `main`
  himself; a feature branch pushed for Josh's merge is equally valid.
  Blocked everywhere: `production`, `release`/`release*` — and **no
  force-push, ever**. The spec session's local-only rule applied to the
  design phase only.

- HTTP framework (fastify/hono/express), SQLite driver, SMTP library — all
  equivalent here; pick and go.
- Exact admin authentication on the tailnet port (bind-only vs bind+token).
- fsync/journal details of the append path (must satisfy I2).
- Chunk batch constants (15 MB, 30 MB queue cap, backoff curve) — tunables.
- Drive naming-collision handling (same person, same minute) — timestamp
  disambiguation.
- Wake-lock reacquire edge cases; `pagehide` vs `visibilitychange` ordering.
- Uptime-monitor and SMTP providers.
- The VPS migration script (§6.9).
- Test approach: unit tests for the journal; synthetic chunk-stream
  integration tests; Playwright smoke with Chromium's fake media device;
  and the **real-device pilot matrix (set at approval): iOS 26/27 Safari
  on an actual family phone, plus one Android of the same vintage** —
  documented as acceptance criteria in `docs/PILOT.md`, because iOS
  Safari is not honestly testable headless.

## 9. Open item for approval

None blocking. (The builder check ran clean; its minor items were settled as
builder latitude or my calls, recorded in the session ledger.)

## Appendix A — Claim-by-claim verdicts

Verdicts: **CONFIRMED / REFUTED / PARTLY**. All checked 2026-12-13 against
the cited sources; MDN/WebKit/Chromium/vendor docs preferred over blogs.

1. **CONFIRMED** — getUserMedia + MediaRecorder is the right primitive for
   URL-only capture; OBS or server-side recording requires software install
   and setup on the relative's device — a non-starter for this audience.
   Versions: Chrome 47/49+ (BCD), Safari 14.1+ (macOS), iOS 14.x+ (BCD says
   iOS 14; WebKit enabled by default in iOS 14.3 betas; "14.5+" is the
   commonly-cited, conservative floor — all iOS 15+ devices are covered).
   Sources: MDN BCD `api/MediaRecorder.json`; WebKit blog "MediaRecorder API".

2. **PARTLY** — Safari records MP4/H.264/AAC: ✓ (WebKit blog; strictly the
   only option from Safari 14.1–18.3, per testmuai's testing). Chrome/Android
   default to WebM VP8/VP9 + Opus: ✓. "Needs conversion for long-term
   compatibility": **stale** — Chrome 126 (June 2024) added MP4/H.264+AAC
   recording when the page requests it; Firefox remains WebM-only. What
   actually happens: with an explicit mimeType request, ~all 2026 Chromium +
   Safari captures are already MP4/H.264/AAC and need only remux; conversion
   is the Firefox/old-Chrome fallback. Sources: Chrome 126 release notes
   (developer.chrome.com), Intent-to-Ship blink-dev, WebKit blog, testmuai
   codec matrix, dev.to Chrome 158 measurement.

3. **PARTLY** — Three sub-claims, each true, but the framing is not the best
   shape. (a) Timeslice chunks are not independently playable: ✓ — only the
   first chunk carries the WebM EBML/init segment (MP4 init data), so later
   chunks are unplayable alone (multiple SO answers; resumable-recorder
   README). (b) Closing a segment ~every 2 min keeps memory flat and enables
   10+ min takes: ✓ — but streaming timeslice chunks out immediately also
   keeps memory flat (chunks leave the page as they POST; addPipe runs this
   in production), without the recorder-restart boundary gaps and iOS
   lifecycle churn. (c) Segments join losslessly server-side: ✓ — ffmpeg
   concat demuxer with `-c copy` remuxes same-codec files without
   re-encoding (ffmpeg wiki). What the framing missed: the binding constraint
   is Cloudflare's 100 MB/request cap (C2) — *any* design must chunk
   requests; and a single continuous take + server-side reassembly (chosen)
   needs no join at all. The tus attribution is misdirected: tus carries
   chunk bodies fine; the real issue is treating chunks as media files.
   Sources: ffmpeg wiki (Concatenate), addPipe (huge-chunks article), SO
   threads, resumable-recorder project, Cloudflare community/docs.

4. **PARTLY** — iOS stops capture when the tab is backgrounded or the screen
   locks: ✓ (WebKit bug 172200 behaviour — iOS mutes the video source by
   document visibility; observed still on iOS Safari 26; the mute event
   fires ~0.8 s *before* visibilitychange; reopening after background can
   fail with NotAllowedError). Wake Lock: Safari 16.4+ ✓ (MDN BCD).
   Standalone broken (WebKit bug 254545): ✓ **for iOS 16.4–18.3 only —
   fixed in iOS 18.4 (March 2025)** per MDN BCD ("Does not work in
   standalone Home Screen Web Apps… version_removed 18.4"). So "the link must
   open in a normal tab" was right practice and remains the safe default
   (relatives' iOS floors vary), but it is no longer strictly true on
   current iOS. What wake lock never fixes: tab/app switching — only keeping
   the screen on while foregrounded. Sources: MDN BCD `api/WakeLock.json`,
   WebKit bug 254545, WebKit bug 172200, samvyo iOS 26 test report, MDN
   dataavailable notes.

5. **CONFIRMED** — Chrome's default video bitrate is 2.5 Mbps (measured:
   `videoBitsPerSecond` reads 2500000; dev.to Chrome 158 test; SO), Safari's
   is 10 Mbps (addPipe real-device testing across macOS/iOS; SO corroboration),
   Firefox's 2.5 Mbps (addPipe). The conclusion is right and verified:
   explicit bitrates are honoured (including iOS Safari), so the space saving
   is won at capture (≈720p, ~1.5 Mbps); post-hoc conversion is then
   normalisation (remux), not compression. Sources: addPipe bitrate article,
   dev.to, SO "Safari produces giant videos".

6. **CONFIRMED (with a design-shaping caveat)** — HTTPS is mandatory for
   camera access (MDN secure-context rule). Public hostname + valid cert:
   required (family is not on the tailnet). Cloudflare Tunnel is the right
   ingress for a home host (free, no port forwarding) **but** proxied
   requests cap bodies at 100 MB on Free/Pro (Cloudflare community answers
   citing the plan table: Free 100 MB / Pro 100 MB / Business 200 MB /
   Enterprise 500 MB; tunnels are always proxied, DNS-only is impossible).
   The VPS buys availability (uptime, no home uplink), not capability — the
   identical stack runs on either. Tailscale Funnel (HTTPS, no port
   forwarding) exists but applies non-configurable relay bandwidth limits
   (Tailscale docs) — fine for admin, rejected for media. Sources: MDN
   getUserMedia, Cloudflare community + limits docs, Tailscale Funnel docs.

7. **CONFIRMED** — rclone's own docs: "The shared client_id is being retired
   and will stop working during 2026… creating one is now required rather
   than merely recommended." Operational detail from the same docs: create a
   Desktop-app OAuth client, **publish** it (leaving it in "Testing" makes
   grants expire weekly — fatal for an unattended uploader); personal-use
   apps under 100 users skip verification (one click-through warning at
   setup). The 750 GiB/day Drive upload cap is documented by rclone and
   irrelevant at ≤10 GB/yr. One nuance the claim missed: `drive.file`-scope
   files are tied to the client_id (invisible to rclone if it changes) — this
   design uses `drive` scope + root-folder pinning so files stay reachable
   across client changes. Sources: rclone.org/drive (configuration prompt,
   `--drive-client-id`, `--drive-stop-on-upload-limit`, "Making your own
   client_id").

8. **CONFIRMED (estimate)** — x264 720p veryfast runs at 43–100+ fps on
   ordinary CPUs (x264-devel: 43 fps with zerolatency+sliced-threads, 81 fps
   without, "100fps or more" expected at veryfast; HandBrake docs: 72.6 fps
   at 1080p veryfast on a reference desktop). A 3-min 720p clip is 5,400
   frames → comfortably under a minute on 2 capped threads; `nice`,
   `-threads`, and container CPU quotas are standard containment. In this
   design the transcode is also the rare path (C4), so the claim understates
   its own comfort. Sources: x264-devel list, HandBrake performance docs,
   cmoore1776/x264-benchmark.

9. **PARTLY** — Video: **CONFIRMED exactly** — 1.5 Mbps × 600 s = 112.5 MB
   per 10-min take (≈120 MB with 96k audio); 20 people × 2 × 10 min/yr =
   40 takes ≈ **4.5–4.8 GB/yr**. Voice: **conservative by 2–4×** — "about
   10 MB" implies ~133 kbps, i.e. 128 kbps AAC; this design records voice at
   64 kbps (≈4.8 MB per 10 min), and Opus at 24–32 kbps (1.8–2.4 MB) is
   broadcast-clear for speech. Sources: arithmetic; Google One plan pricing
   (one.google.com + 2026 price trackers: $1.99/100 GB, $2.99/200 GB,
   $9.99/2 TB).

10. **CONFIRMED** — No self-hosted project found that does invite-link
    capture + normalisation + Drive archiving. RecordMint (self-hosted,
    browser capture, "own your data") — its own README states the record →
    share → play flow "arrive[s] alongside recording, sharing and playback
    themselves, **which are still being built** — see the roadmap" (checked
    2026-12-13); no Drive target, no invite model. Remento: recordings are
    hosted on Remento's servers (QR codes in printed books link back to
    Remento-hosted media) — downloadable individually, bulk backup on
    request (their FAQ/help pages). StoryWorth: stories and audio live in
    their cloud; MP3/audiobook download available (their help pages; Vox
    review). Kinnect: invite-only family app, cloud-hosted content
    (TechCrunch, May 2024). Nuance: "keep the recordings in their own cloud"
    is right, but Remento/StoryWorth are not lock-in walls — export exists,
    one file at a time. Sources: github.com/aniklavida/recordmint (README +
    roadmap PRs), remento.co/faq + help center, help.storyworth.com,
    TechCrunch.

## Appendix B — Pinned artefacts and where each was verified (2026-12-13)

| Pinned fact | Verified against |
|---|---|
| MediaRecorder support matrix & versions | MDN browser-compat-data (`api/MediaRecorder.json`), fetched raw |
| Safari records MP4/H.264/AAC only ≤ 18.3 | WebKit blog "MediaRecorder API"; testmuai codec matrix |
| Chrome 126+ MP4 recording | Chrome for Developers release notes 126; blink-dev Intent-to-Ship |
| Default bitrates 2.5 / 10 Mbps | addPipe real-device article; dev.to Chrome 158; SO |
| Wake Lock 16.4+, standalone fixed 18.4 | MDN BCD `api/WakeLock.json` (cites WebKit bug 254545) |
| iOS mutes capture on hidden tab | WebKit bug 172200; samvyo iOS-26 test; MDN dataavailable notes |
| HTTPS / secure context | MDN getUserMedia |
| Cloudflare 100 MB/request on Free/Pro | Cloudflare community answers (plan table); Cloudflare Workers limits page |
| Tailscale Funnel bandwidth limits | Tailscale docs (Funnel) |
| rclone shared client_id retirement; publish-not-testing; 750 GiB/day | rclone.org/drive (full page, incl. "Making your own client_id") |
| ffmpeg concat `-c copy` (remux) | FFmpeg wiki (Concatenate) |
| x264 720p veryfast throughput | x264-devel; HandBrake performance docs |
| WebM timeslice chunks not standalone | SO threads; resumable-recorder README; addPipe |
| Google One pricing | one.google.com/about/plans + 2026 trackers |
| rclone `link` (create/retrieve/remove public link, `--unlink`, `--expire`) | rclone.org/commands/rclone_link |
| Drive download restriction: `copyRequiresWriterPermission`; consumer-account availability ambiguous | Google Drive API "Protect file content" guide; Drive Help "share and manage access" (toggle marked "available for work/school accounts"); community threads mixed on personal accounts — treated as best-effort, never load-bearing |
| A2P 10DLC: registration required for anyone incl. hobbyists; unregistered US-bound traffic fully blocked since Sep 2023 | Owner-verified; independently confirmed against Twilio docs/changelog (error 30034, "full blocking" announcement) |
| Clerk: email magic link / email OTP / SMS OTP; free tier far beyond family scale | Owner-verified; not load-bearing (recommendation is against adoption; revisit triggers in §6.1a) |
| Google inactive-account policy: an account unused for 2 years may be deleted with its data | Owner-verified; confirmed against Google Account Help ("Inactive Google Account Policy") and blog.google ("we may delete the account and its contents") |
| Prior art (RecordMint/Remento/StoryWorth/Kinnect) | GitHub READMEs/PRs; product FAQ/help pages; TechCrunch |

*Approved by: Josh — 2026-12-13. Approval message: answers to the five
gate questions ("fold them in and proceed"); all five folded in (device
floor, Cloudflare, owning account + durability rules, credentials
boundary, delivery mode — itself superseded same-day to direct-to-main).
Basis recorded in the session ledger and the commit history. Next step
per the Superpowers flow: `superpowers:writing-plans`.*
