# Real-device pilot matrix and acceptance criteria

Headless Chromium cannot honestly test iOS Safari capture or mobile
screen-lock behaviour, so the final pilot is on real family devices
(spec §6.7, §8; device floor iOS 18+ / current Android Chrome, matrix set
at approval: **iOS 26/27 Safari on an actual family phone + one
same-vintage Android**).

**Amendment 2026-12-13 (owner ruling, supersedes the original iOS lock
row):** on the tested iOS versions (iOS 26/27 Safari), capture
**continues** through screen lock and backgrounding — stop-and-save is
the fallback, not the normal path. Source evidence: the 2026-12-13 pilot
take — client elapsed clock **64.8 s == media duration 64.8 s**, with
speech present in every 10 s window, measured from the take itself (see
spec §6.7 and C3, amended in kind). The pilot re-checks this on the
actual family phone and records the finding.

## Matrix

Fill one row per device. Record OS/browser build exactly (Settings →
General → About on iOS; Settings → About phone / Chrome version on
Android).

| Device role | Hardware / OS | Browser | Owner fills result | Evidence to capture |
|---|---|---|---|---|
| Primary family phone | iOS 26/27 (actual family phone) | Safari | ☐ pass ☐ fail ☐ fallback observed | OS build, Safari version, recordings' elapsed vs server duration, screenshot of banner if fell back |
| Same-vintage Android | Android (current Chrome; same vintage as the iOS phone) | Chrome | ☐ pass ☐ fail ☐ fallback observed | Android version, Chrome version, recordings' elapsed vs server duration |
| Second device (any family laptop/tablet/phone already in the household) | fresh browser profile not previously used for the link | any supported | ☐ pass ☐ fail | screenshot of code screen + email code + remembered re-open |
| Anonymous viewer | any browser logged out / incognito, not signed into Google | any | ☐ pass ☐ fail | watch link opened incognito; player state observed |

## Acceptance criteria (per spec §6.7 rows, as amended 2026-12-13)

### A. iOS screen lock / backgrounding (primary family phone)

**Expected (amended):** normally nothing happens — capture continues
through the lock and backgrounding on the tested versions (iOS 26/27
Safari; pilot evidence 2026-12-13: client elapsed 64.8 s == media
duration 64.8 s, speech in every 10 s window). **Fallback contract**
(for any device or version that does end capture instead): on return the
person sees the honest stop-and-save screen `"stopped early — N minutes
saved, nothing lost"`; the queue is flushed and the take finalized; never
a resume attempt.

**Pilot steps:** start a video take (~60 s), lock the phone for ~20–30 s,
unlock, then stop and save. Repeat once with a tab switch/app switch
(same as lock per §6.7).

**Acceptance:**
- On iOS 26/27: stopped take has duration ≈ full wall-clock take
  (client elapsed clock == server/ffprobe media duration within rounding);
  speech/audio is present throughout (check every 10 s window — no
  silent gap), video audio is not lost through the lock; OR
- if that device/version ends capture instead: the stop-and-save screen
  with `"stopped early — N minutes saved, nothing lost"` appears on
  return, the saved-so-far bytes are durable/finalized, and no data is
  lost. Record which path was observed (this is the fallback, not a
  failure of the pilot).
- Phone call / app switch on iOS: same expectation as lock.

### B. Android screen lock

**Expected:** nothing — audio may keep recording; video resumes on
unlock; the resulting take is a valid file with mixed sections (spec
C3/addPipe finding).

**Pilot steps:** same 60 s video take; lock ~20–30 s; unlock; stop;
play saved file.

**Acceptance:** capture continues (audio uninterrupted, video continues
on unlock); ffprobe/player accepts the file; duration reflects the full
take. No stop-and-save banner is expected on Android.

### C. iOS tab discarded by memory pressure; link re-opened — **UNTESTED BY CHOICE**

**Disposition:** **untested by choice in the pilot** — iOS memory-pressure
tab eviction cannot be induced reliably on demand on a real family phone
without risking other tabs/data, and the resulting UX is the banner
contract for a death whose finish never lands, covered by the Playwright
offline-close spec and item D below. It is documented here so the untested
item is explicit, not silently assumed.

**Contract if it happens:** the tab dies before `finish` lands (memory
pressure, network down at close, battery death). If the take is still
open and uploaded bytes are durable server-side, re-opening the link shows
`"We saved N minutes from earlier"` banner + choices; once the 30-minute
backstop has finalized it, the finalized take appears in **history** with
its watch link (no banner). Every byte that reached the server is safe.

### D. Banner for a death whose finish never lands (all devices)

This is the banner trigger: a death whose **finish never lands** — the
page dies offline at close, the tab is killed while network is down, or
the battery dies before the finalize request can succeed. A healthy
literal reload is a different acceptance (D2 below).

**Pilot steps:** start a take, record ≥ 10 s so bytes are uploaded, then
make the finish fail to land: e.g. put the device offline at the moment
the page closes/is killed (or in Playwright the offline context-close
spec). Re-open the same link in the same browser context. Try **Keep** on
one take and **Not now** on another.

**Acceptance:**
- `"We saved N minutes from earlier"` banner appears with the open take's
  saved-so-far time (0-byte takes deliberately hide it).
- **Keep** finishes the take now: saved screen + Watch link polling;
  server records the take finalized with saved bytes (a 410/backstop race
  lands on the same saved screen).
- **Not now** hides the banner and deletes nothing; the take eventually
  finalizes via the 30-minute backstop — a later open shows it as a
  finalized **history** row with its watch link, not as a banner.
- Never says "Nothing was lost" unless the queue actually flushed (UI
  rule).

### D2. Literal reload mid-recording (healthy) — **NEW, post-final-review acceptance**

A literal reload (reload button / bookmark, network healthy) must not
depend on the banner. The unload path runs the same bounded conclude core
as a normal stop: stop recorder → await the final chunk (bounded) →
flush the upload queue; the keepalive `finish` is sent only after the
flush resolves. If the flush cannot complete before the page dies, **no
finish is sent** — the take stays open and the reload banner / backstop
finalizes the intact stream from whatever landed.

**Pilot steps:** start a take, record ≥ 10 s, then literally reload the
page mid-recording (do not go offline, do not click Keep afterwards).

**Acceptance:**
- The take reaches a terminal **saved** state (either the unload path's
  flush+finish landed, or the backstop finalized it after the reload).
- The take file is ffprobe-valid with a real closing moov (not a
  truncated, moov-less MP4) and the saved take appears in history with its
  watch link.
- No banner is required on a healthy literal reload; if the page does
  show one briefly before finalization, that is the D contract, not a
  failure.
- Every captured second in the uploaded stream survives (no queue bytes
  left behind by a finish racing the unload).

### E. Second-device code (identity ladder, §6.1a)

**Pilot steps:** open a person's live link on a device/browser profile
that has never opened it (second device); then re-open it on that same
device.

**Acceptance:**
- First device of a fresh/rotated link: grace — registers silently, no
  code.
- Second/new device: one 6-digit email code screen (no enumeration /
  plain language); code arrives by email (Brevo); enter it → the wall is
  passed, the **current** `/r/:token` reloads to the greeting, and this
  device is remembered (cookie HttpOnly, Secure, SameSite=Lax, ~1-year
  sliding). The wall verification does **not** rotate the link or clear
  the device registry: device A's link and cookie keep working.
- Re-opening on that remembered device: no code (remembered rung).
- Wrong code / expired code / 5 attempts and lockout follow §6.1a
  (plain "That code didn't work" copy; honest lockout; known and unknown
  emails share the same bad×5→locked sequence).
- Tokenless "Lost your link?" recovery (no live token presented) rotates
  the tail and clears the device registry per §6.1a.
- Rotating/reissuing from admin resets the registry (old device codes
  again).

### F. 10-minute take — memory flat (devtools)

**Pilot steps:** on each primary device (iOS Safari via Mac Web Inspector
/ Xcode devtools; Android Chrome via `chrome://inspect` remote devtools),
start a video take and record ~10 minutes; watch the memory timeline/JSC
heap and the network chunk PUTs; stop and save.

**Acceptance:**
- Memory stays flat/bounded (no linear growth with elapsed time): the
  upload queue caps at ~30 MB and batches/chunks flush as uploads
  succeed; JS heap and media memory do not climb unconstrained after
  reaching steady state.
- Take completes to saved; media duration ≈ 10 min; server accepted
  chunks ≤ 15 MB each; no queue-cap stop triggered on a normal connection.
- Record peak memory readings at ~0/2/5/8/10 min as evidence; note any
  device memory pressure.

### G. Watch link opens anonymously

**Pilot steps:** after a saved take, copy the watch link from the arrival
email (or saved-screen Watch button); open it in a **logged-out /
incognito** browser not signed into Google.

**Acceptance:** Google Drive's player opens and plays the recording
anonymously (subject to Google's player/sign-in prompts/abuse heuristics
— outside our control, record what is shown). Record whether download/
print/copy was available and the result of the Step-7
`copyRequiresWriterPermission` check; security posture treats the watch
link as a secret bearer URL, never relies on download restriction.
Viewers can download by default; revocation is a Drive permission removal
(admin/operator action).

### H. Network drop / queue overflow (§6.7 rows)

**Pilot steps (one device):** start a take, turn on airplane mode for
~20 s, restore network; separately, simulate sustained upload failure
until the queue cap is hit (or use Playwright's overflow spec for the
cap; at minimum verify the message on device if practical).

**Acceptance:**
- Mid-drop: `"Your story is still saving… (it will wait)"`; chunks queue
  (≤30 MB); retry with backoff 1→2→5→10→30 s; reconnect resumes append
  at server offset while the take is live; a 410 marks server-side
  finalization.
- Over cap: `"Your internet paused — we saved N minutes"`; take
  finalizes with what is uploaded; nothing lost.

### I. Other §6.7 rows (device smoke)

- **iOS Safari camera-pause UI** (WebKit bug 279432): recording
  continues (audio; known quirk adds silent-ish audio) — file valid,
  quirk recorded.
- **Permission denied / camera unavailable:** plain-language re-allow
  instructions; no take created (permission asked before take create);
  no empty take left behind.
- **Ancient browser (no MediaRecorder / no supported mime):** below-floor
  page `"please use another device, or ask <Josh>"`; nothing recorded.
- **Battery dies mid-take:** next link open shows the saved-so-far
  banner (same path as D/E).
- **Take exceeds 60 min:** `"Let's continue in a new video"` at 58 min;
  second take file. (Optional long-run check — skip if impractical and
  note it; the cap is unit-tested.)
- **Safari/portrait layout and voice waveform regressions:** from the
  earlier pilot: portrait face preview large, recording state centered,
  stop button on-screen; second voice take's waveform keeps drawing.
  Check on the real family phone during the pilot.

### J. Delivery-side checks (from the pilot/runbook)

- Arrival email to Josh within minutes of save, subject includes
  `<Name> recorded N minutes — Family Stories/<Person>/<YYYY>/…`, body
  carries the watch link and the new-device note only when flagged.
- Weekly digest (Monday local from 08:00) renders takes/minutes/days
  since last take (60+ marker), stuck staging, open delete requests,
  recovery-codes sent/completed, mirror size/drift, storage, incidents,
  and the once-a-year archive-account sign-in reminder when due.
- Delete request (`"Not right? Ask Josh to delete"`) shows the exact
  plain confirmation `Josh will take care of it. Nothing is deleted by
  this page.`; Telegram receives the delete-request ping; the request
  appears in admin/digest; nothing is deleted by the app.
- Admin page: tailnet-only; reachable with header-capable client; add
  person returns link; reissue/revoke/re-send; tunable
  `identity.device_wall` flips behavior.

## Sign-off

| Item | iOS family phone | Same-vintage Android | Second device | Anonymous viewer |
|---|---|---|---|---|
| A iOS lock/background (continuation or fallback recorded) | ☐ | n/a | — | — |
| B Android lock continues | n/a | ☐ | — | — |
| C iOS tab discard — **untested by choice** | ☑ acknowledged | n/a | — | — |
| D Banner for finish-never-lands (keep / not now) | ☐ | ☐ | — | — |
| D2 Literal reload mid-recording (completes valid, no banner needed) | ☐ | ☐ | — | — |
| E Second-device code + remembered re-open | ☐ | ☐ | ☐ | — |
| F 10-minute take memory flat (devtools readings recorded) | ☐ | ☐ | — | — |
| G Watch link opens anonymously | ☐ | ☐ | — | ☐ |

Pilot verdict (all applicable rows pass or have documented fallback /
untested-by-choice disposition): ____________________  Date: __________

Pilot lead: Josh. Attach: device builds, memory screenshots, take
durations, arrival email/watch URL, and any observed fallback banner.
