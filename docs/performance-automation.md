# Performance automation

Status: web, iOS, home-list and Hermes-profile lanes implemented, 2026-12-07.
The performance-optimization work itself is deliberately deferred; this document
is the durable method and tool index.

## Tooling at a glance

| Tool | Command | Answers |
| --- | --- | --- |
| Web lane | `node scripts/dev-loop.mjs --perf` | cold/warm open, cache, paging, JS frames, heap, budgets |
| iOS lane | `node scripts/ios-sim-loop.mjs --perf` | native phase timings, JS + UI frame probes, cache save |
| Hermes CPU profile | `node scripts/ios-hermes-profile.mjs` | which functions own the JS self-time during a scripted scroll |
| Frame Probe | Settings → Developer Tools → Frame Probe | live `frameProbe` / `uiFrameProbe` lines in Metro |
| Baseline | `packages/happy-app/e2e/dev-loop/perf-baseline.json` | same-machine regression; `HAPPY_PERF_UPDATE_BASELINE=1` rewrites |

The method is: reproduce with a lane, read the phase split (work vs yield, JS vs
UI), profile before changing code, and re-run the same lane plus the profile to
prove the change. A probe must not sort/copy a growing cumulative array; the
Hermes profile caught exactly that in the frame probe itself.

Performance work in this repository is a measured loop, not a manual log read:
one command seeds the isolated fixtures, drives the real App, records the
App's own phase timings and the browser's frame/heap numbers, writes a report,
and fails on a budget or a same-machine regression.

## Run it

```bash
# seed the 2,000-message fixture, run the perf lane, tear down
node scripts/dev-loop.mjs --perf

# same, but leave the server + web App running for inspection
node scripts/dev-loop.mjs --perf --keep

# against a loop that is already running
cd packages/happy-app
HAPPY_DEV_LOOP_ACCOUNT=../../.dev-loop/account.json \
HAPPY_DEV_LOOP_ARTIFACTS=../../.dev-loop/artifacts \
yarn test:e2e:perf
```

`--perf` implies `HAPPY_DEV_LOOP_LARGE=1` and runs only
`e2e/dev-loop/perf.test.ts`; the normal dev-loop suite is unchanged. The perf
test skips itself when the large fixture is not requested, so the default
suite stays light.

## What is measured

The lane opens the seeded `happy-dev-large` session (2,000 messages), scrolls
it back through older pages, and reports:

| Metric | What it answers |
| --- | --- |
| Cold open | tap → composer + first message, with no cache in this browser context |
| Warm open | tap → first message after a reload, i.e. the hot-window path |
| Cache hydrate source/time | hot window (MMKV/localStorage) vs SQLite row/messages/reducer state |
| Message read | `fetchMessages` total and its hydrate portion, from the App's own log |
| Older pages | how many scroll rounds advanced toward the older edge, the estimated pages loaded, and the oldest visible index |
| Frame p50/p95/dropped | frame intervals sampled with `requestAnimationFrame` during the paging scroll |
| JS heap before/after | Chromium `JSHeapUsedSize` via CDP |
| `fetchSessions` breakdown | total / network / parse / decrypt / apply for the session-list fetch |

The App-side numbers are the existing phase logs (`⏱️ fetchSessions`,
`📦 messageCache`, `💬 fetchMessages`). They are parsed rather than retyped, so
the report and the device log agree. New phase logs added for this lane:
`fetchMessages completed ... in Xms (hydrate Yms)` on both the server and
daemon paths.

## iOS lane

```bash
# prerequisite: the isolated server with the large fixture, and a built simulator app
HAPPY_DEV_LOOP_LARGE=1 node scripts/dev-loop.mjs --keep
node scripts/ios-sim-loop.mjs --perf
```

The iOS lane uninstalls and reinstalls the app (the only way to clear its caches
on the simulator), restores the isolated account, switches the App to the
server-only channel, and runs `.maestro/perf-open-large.yml` twice:

- **cold**: the first open of the seeded 2,000-message session after the clean
  install;
- **warm**: relaunch and open again, so the hot window answers.

It captures a Metro-log segment around each run and parses the App's own phase
lines: `fetchMessages ... in Xms (hydrate Yms)`, the hot window, the SQLite
cache read/save, `fetchSessions` (work + yield), the session-list cache save,
and `frameProbe` lines. Reports land at
`.dev-loop/artifacts/ios-perf-latest.{json,md}`; screenshots at
`ios-perf-large-{cold,warm}-{open,scrolled}.png`.

The frame signal is the dev-only **Frame Probe** (Settings → Developer Tools →
Frame Probe; the prep flow turns it on). It reports two cumulative windows
every 3 s:

- **JS rAF** (`frameProbe`): a `requestAnimationFrame` loop, showing how the JS
  thread schedules frames — the work scroll handlers and row rendering compete
  for;
- **UI thread** (`uiFrameProbe`): Reanimated's `useFrameCallback`, which runs on
  the UI thread's frame registry and keeps sampling while JS is blocked.

One run (numbers vary by run; the report is the record):

| Run | JS rAF | UI thread |
| --- | --- | --- |
| cold | p50 16.7 / p95 16.9 ms, max 69.7 @24.5 s, 0/600 dropped | p50 16.7 / p95 16.7 ms, max 128.6 @39.6 s, 2/600 dropped |
| warm | p50 16.7 / p95 16.7 ms, max **280.7 @5.6 s**, 0/600 dropped | p50 16.7 / p95 16.7 ms, max **89.9 @0.7 s**, 0/600 dropped |

The warm JS max (~250–280 ms) lands a few seconds after the chat mounts, during
the swipe to the old edge, not at the initial open. Dev-only React Profilers log
commits over 25 ms; the worst observed were ~51 ms (chat) and ~83 ms (screen).
The UI signal is lower (tens of ms, up to ~130 ms cold) but not always
negligible. The long block is **JS work around the scroll/render**, not a single
React commit; a Hermes profile attributes it further (below).

The lane also fixed a real cold-start bug it exposed: a session opened before
the key batch lands used to skip its message fetch permanently
(`Session encryption not ready`). `fetchMessages` now records the session and
the key-batch completion retries it, so the conversation leaves its spinner.

Limits:

- **Two frame signals, not a trace.** The UI probe catches UI-thread pacing and
  the JS probe catches JS scheduling, but neither attributes work to a
  component. Use an Instruments trace or a React/Reanimated profile once the
  report says which side moved.
- It requires the Metro that `ios-sim-loop.mjs` manages (or one whose log is
  `.dev-loop/logs/metro-ios.log`); a hand-started Metro prints to a terminal and
  the parser sees nothing.
- The build is a dev bundle on the simulator, not a release device build.

## Home-list lane

The message lane opens one conversation; this lane fills the home with 240
project-grouped sessions (every eighth session archived) and scrolls from the
top to the archive divider. It shares the web harness and writes its own report
instead of stretching the message scenario. The count is deliberately above the
server's 200-row page cap, so the lane also exercises session-list pagination.

```bash
# seed the home fixtures (and the normal small fixtures) against the kept loop
HAPPY_DEV_LOOP_HOME_LARGE=1 node scripts/dev-loop.mjs --server-only

cd packages/happy-app
HAPPY_DEV_LOOP_HOME_LARGE=1 \
HAPPY_DEV_LOOP_ACCOUNT=../../.dev-loop/account.json \
HAPPY_DEV_LOOP_ARTIFACTS=../../.dev-loop/artifacts \
npx playwright test -c playwright.dev-loop.config.ts \
  e2e/dev-loop/perf.test.ts -g "large home list"
```

The fixtures carry January 2025 activity and are removed on every normal or
`--perf` seed, so they never compete with `happy-dev-large` for the App's
session page. The test measures the warm reload's first rendered row (the cold
navigation pays the dev bundle boot), samples frames while the list scrolls,
and checks that a home project group, an archived row, and the **oldest**
fixture are reachable. The oldest fixture (`session-0`) sorts past the first
200-row page, so reaching it proves the App followed the server's cursor rather
than silently truncating the account.

First run on this machine with 240 fixtures:

| Metric | Value |
| --- | ---: |
| cold boot (first navigation) | 1250 ms |
| home render (warm reload) | 832 ms |
| frame p50 / p95 | 20.6 / 31.3 ms |
| dropped frames | 26 / 564 (4.6%) |
| project groups reached | yes |
| archive divider revealed | yes |
| oldest fixture reached | yes |

The lane exposed a real limit: the App requested one `GET /v2/sessions?limit=200`
page and the server caps that page at 200. With 240 home fixtures, the sessions
beyond that page — including `happy-dev-large` — disappeared from the list.
`sync.fetchSessions` now follows `nextCursor` until `hasNext` is false (up to 50
pages), accumulates the rows, and applies them once; the App log reports
`250 sessions (full, 2 pages)`. The lane's oldest-fixture assertion keeps the
truncation from returning.

## Artifacts

Every run writes:

- `.dev-loop/artifacts/perf-latest.json` — the full report, including every
  parsed cache load/save and message read;
- `.dev-loop/artifacts/perf-latest.md` — the same summary a human reads;
- `.dev-loop/artifacts/perf-large-open.png` — the opened session;
- `.dev-loop/artifacts/perf-home-latest.{json,md}` — the home-list lane's render,
  frame and reach results.

Most numbers are also printed to the Playwright console.

## Budgets and baseline

Hard ceilings live in `e2e/dev-loop/perf.test.ts` (`BUDGET`): a catastrophic
regression turns the lane red even on a new machine. The tighter check is the
same-machine baseline at `e2e/dev-loop/perf-baseline.json`:

- a metric fails when it is more than **1.5× the baseline + 30 ms** (dropped
  frame ratio uses a floor of 5%);
- `HAPPY_PERF_UPDATE_BASELINE=1` rewrites the baseline from the current run;
- `HAPPY_PERF_BASELINE=off` disables the baseline comparison.

Regenerate the baseline when the machine changes or after an intentional
trade-off; commit the new file with the change that moved the number.

## Limits

- **RN Web is not iOS.** Chromium's renderer, the dev (unminified) bundle and
  localhost networking are not the device. The lane is reliable for the shared
  work — cache, reducer, list windowing, paging — and for catching cliffs. It
  does not replace a native frame-pacing lane.
- **Frame and heap numbers are sampled**, not traced. The lane reads frame
  intervals and Chromium's heap; it does not produce a flame graph or attribute
  work to a component. Use a Playwright trace or React Profiler for attribution
  once the report says which scenario moved.
- **Long-task timing is not used.** The `longtask` observer reports no entries
  in the Playwright Chrome configuration even when a 120 ms busy loop runs, and
  CDP's `TaskDuration`/`ScriptDuration` read 0 in this setup. Frame pacing and
  the App's phase logs are the signals that currently work. Do not add a
  long-task budget until the probe is proven.
- **One fixture shape per lane.** The message lane covers a long conversation;
  the home-list lane below covers a large grouped list. Streaming-while-scrolling
  and background tasks are still separate scenarios, not seeded here.

## Hermes CPU profile (iOS)

The frame probes say *when* the JS thread stalled; the Hermes sampling profile says *where*:

```bash
# app installed on the loop simulator, Metro on 8083, chat reachable
node scripts/ios-hermes-profile.mjs
```

It connects to the inspector target at `http://127.0.0.1:8083/json/list`, starts `Profiler` on
the Hermes runtime, runs `.maestro/perf-scroll-large.yml`, stops the profiler and writes
`.dev-loop/artifacts/hermes-profile.{json,md}` with the top self-time functions. It is a separate
command because a profile is an investigation, not a pass/fail budget.

First profile (a ~57 s scroll run, so absolute self-times include a lot of idle/wait):

| Self time | Function |
| ---: | --- |
| 782 ms | `completeRoot` (Fabric commit) |
| 398 ms | `propagateParentContextChanges` |
| 343 ms | `createTask` |
| 184 ms | `GC Young Gen` |
| 134 ms | `link` |
| 99 ms | `appendChild` |

The first profile also put **`arrayPrototypeSort` at 515 ms** — and the caller stack showed
`reportFrameWindow`, i.e. the frame probe itself. It was copying and sorting the cumulative
interval array every 3 s for the life of the chat. The probe now keeps a **600-frame rolling
window** (~10 s); the re-profile removed that hotspot. Lesson: a probe has to be outside the
budget it measures.

After the fix the JS max is still ~250–276 ms, so it is real, not probe overhead: a cluster of
Fabric commits, context propagation and young-gen GC during the scroll. The next optimization is
the list/row update path (window recycling), not a crypto or cache change.

## What the lane has found

The first run reported `fetchSessions` at **67 ms** for seven sessions, with
**63 ms** labelled decrypt. Splitting it showed keys **21 ms** + metadata
**41 ms** — more than the actual crypto. The cost was the per-session
`yieldTask()`: on web it is a timer turn, so seven fast sessions spent more
time yielding than decrypting. `fetchSessions` now yields on an **8 ms work
budget** and skips re-unwrapping keys the cold-start restore already
registered. The same fetch is **6 ms** (keys 0 + meta 2) with the same
fixture. The chunking still bounds a tap's wait to one chunk.

This is the intended loop: a report names the phase, an optimization changes
one phase, and the next run (and the baseline) proves whether it moved.

The first iOS/large-session run (simulator, dev bundle):

| Run | Message read | Cache | fetchSessions |
| --- | ---: | --- | ---: |
| cold | 134 ms (hydrate 55 ms, 100 msgs) | SQLite hydrate | 20 ms (work 3, yield 1; apply 0) |
| warm | 165 ms (hydrate 0) | hot window 60 msgs, 3 ms | 71 ms (work 12, yield 34) |

The first version of the timing log folded the cooperative yield into the
"metadata decrypt" number, which made the native fetch look like 74 ms of
crypto. The lane now separates **work** from **yield wait**: the warm fetch is
**71 ms wall, 12 ms work, 34 ms yield** — the wait is the main thread doing
other work (hot window, render), not decryption. The same split was applied to
the web report.

The session-list cache save measured **1.1–1.3 s** in both runs. That is wall
time waiting behind the SQLite preload/queue (the preload itself is ~1.2 s on
the simulator), not the 7-session JSON write; it is still worth tracing, but it
is not a crypto cost.

## Next slices

1. Reduce the scroll-time Fabric commit/row-update cost — the Hermes profile
   puts `completeRoot` at ~782 ms and context propagation at ~398 ms over the
   run. Window recycling (the `FlashList`/`LegendList` swap already in the
   dependency tree) is the first candidate; re-run the profile to prove it.
2. Trace the native session-list cache save (**1.1–1.3 s**): it waits on the
   SQLite preload/queue, not the 7-session write.
3. A streaming-while-scrolling scenario; this is the interaction the native
   performance assessment calls the ceiling.
4. A production-bundle web run, so the budget is not measured only against the
   dev bundle.
