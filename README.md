# pi-until

A Pi extension for non-blocking shell-condition watches and recurring follow-ups owned by one live Pi session.

For shell watches, **exit code 0 means true**. Pi checks immediately, then polls in the background. When the condition succeeds, the extension can wake the agent with a receipt or only show a notification.

For recurring follow-ups, Pi wakes the same agent every fixed interval with an immutable Markdown task packet. The agent must explicitly complete or cancel the recurrence.

## Why

Long-running work should not pin a tool call, burn model turns, or depend on someone remembering to check a terminal later.

`pi-until` turns this:

```sh
while ! ssh host 'test -f /tmp/done'; do sleep 30; done
```

into a session-owned watch that leaves Pi free for other work.

## Choose the primitive

| Need | Use |
| --- | --- |
| Resume when a cheap fact becomes true | `action: "start"` |
| Ask the same agent to do work on a fixed cadence with ±10% jitter and a stable per-watch phase | `action: "repeat"` |
| Follow a sequence of facts (left home, at the airport, landed) with timeouts between them | `action: "machine"` |
| Survive Pi exit, session replacement, or reboot | Use a durable scheduler instead, such as `host_watch` or `watch_arm` from [peons](https://github.com/joelhooks/peons) when installed; both take `fromUntil` to move a live watch |
| Follow a multi-step plan (a trip, a rollout) that must survive a crash | `until-machine step` under `host_watch`; see [Durable machine watches](#durable-machine-watches-with-host_watch) |

A shell condition is a predicate, not a job. If the command changes the system, it does not belong in `pi-until`.

## Install

```bash
pi install git:github.com/joelhooks/pi-until@main
```

Then restart Pi or run `/reload`.

For local development:

```bash
pi install /Users/joel/Code/joelhooks/pi-until
```

## Agent tool

The extension registers `until` with seven actions:

- `start` — begin a background shell-condition watch.
- `repeat` — begin a recurring agent follow-up.
- `machine` — begin a state-machine watch: named states, shell sensors, and per-state timeouts.
- `list` — list watches in this Pi session. While a successor waits for handoff, it also shows pending ids, labels, watch deadlines, and the handoff deadline from its fork snapshot. While `handoffPending.phase` is `waiting`, do not re-arm them. After the deadline (30 minutes by default), `watching` means the handoff is overdue. The listed ids are not running here. The overdue list omits expired ids and known cancellations, but the snapshot may still include watches cancelled or finished after the fork or in an older Pi. Check local watches, confirm the old Pi is gone, then re-arm only the missing work you still need. If the snapshot has no inventory, the predecessor and deadline remain visible.
- `status` — inspect one watch by ID.
- `complete` — mark a recurring watch complete.
- `cancel` — stop a watch without marking it complete.

A `start` call accepts:

- `condition` — side-effect-free shell command; exit 0 means true.
- `label` — short safe name.
- `cwd` — working directory; defaults to Pi's current directory.
- `intervalSeconds` — polling interval; defaults to 30. After the immediate first check, each check runs within ±10% of one interval after the last.
- `checkTimeoutSeconds` — limit for one check; defaults to 30.
- `timeoutSeconds` — optional overall deadline.
- `wake` — `agent` or `notify`; defaults to `agent`.
- `jitter` — `false` to check on exact intervals; defaults to `true`.

Example intent:

```text
Watch until the remote verification receipt exists, then continue the migration review.
```

Equivalent condition:

```sh
ssh host 'test -f ~/migration/verify.done'
```

Write conditions that fail closed. Exit 0 must prove the thing happened, not that nothing went wrong. pi-until checks immediately, so a condition that exits 0 on missing input wakes the agent with a false success on check 1:

- An empty or missing script can exit 0. Gate on the evidence it produces instead: `grep -qx READY out.txt`, `test -s result.json`.
- A pipeline exits with its last command's status, so a pipeline ending in a command that always succeeds proves nothing: `grep done log | wc -l` exits 0 even when it counts zero. Gate on the test itself: `grep -q done log`.
- A negation such as `! pgrep -f job` is true before the job starts. Pair it with positive evidence that the job ran, such as its output file.
- Prove the evidence is fresh. A previous run's `results.txt` or a dead process's pid file makes `test -s results.txt` or `! kill -0 $(cat pid)` true before this run does anything. Clear old output first, or check for a marker unique to this run.
- Do not arm a watch in the same message that writes, moves, or resets anything its condition reads. When one message holds several tool calls, Pi normally runs them in parallel. `until` is a sequential tool, so Pi runs every call of its message one at a time, in the order written, and the first check sees what the earlier calls did. That does not help when `until` is written first, or when an earlier call returns before its work is done, such as a job started in the background. A separate message is always safe.
- For result streams, persist consumed item IDs or a source cursor before re-arming. The new predicate must reject handled results. A new watch ID or a later timestamp does not make an old item unhandled. Use a stable item identity or source sequence; an update timestamp can change on an already-handled item.

A `repeat` call accepts:

- `instruction` — the task given to the agent on every wake.
- `quickRef` — a short human reference for the recurring task.
- `contextRefs` — optional `{ label, target }` pointers. The extension passes them through without resolving them.
- `intervalSeconds` — the fixed cadence, with ±10% jitter and a stable per-watch phase.
- `timeoutSeconds` — required absolute lifetime of the recurrence.
- `immediate` — `true` to wake after the current agent turn; otherwise the first wake follows one interval plus the watch's phase.
- `jitter` — `false` for exact cadence with no phase or jitter; defaults to `true`.
- `condition` — optional side-effect-free shell gate. Exit 0 permits that tick to wake the agent. It never completes the recurrence.
- `label` — optional safe display and telemetry label. It defaults to `recurring follow-up`, never to task text.
- `cwd` and `checkTimeoutSeconds` — settings for the optional gate.

```ts
until({
  action: "repeat",
  intervalSeconds: 21_600,
  timeoutSeconds: 86_400,
  instruction: "Review the deployment and fix remaining failures.",
  quickRef: "Release 42 verification",
  contextRefs: [{ label: "Runbook", target: "docs/release.md" }],
  condition: "test -f .deploy-finished",
  immediate: false,
});
```

The extension snapshots `instruction`, `quickRef`, `contextRefs`, and the origin session entry at start. Change the intent by completing or cancelling the old recurrence and starting another one.

Cadence stays anchored to the original schedule. Watches started together would otherwise stay aligned and fire on the same second, so the schedule spreads them two ways. Each recurrence gets a stable phase from its watch ID, between 0 and 20% of the interval, added to the first wake: `start + interval + phase`. Every later tick then moves by up to ±10% of the interval around its anchor. Jitter never accumulates: the anchor advances by exactly one interval, missed-tick counts use the anchor, and a resumed watch recomputes the same due time. `immediate: true` still wakes after the current turn. `jitter: false` restores exact times. Watches saved before jitter existed resume with jitter on.

One session-wide arbiter sends only one `pi-until` follow-up into Pi at a time. It waits for Pi to start that exact message and for the resulting agent turn to settle before it sends another. Missed ticks increase `missedTicks` instead of stacking agent turns. If acknowledgement takes more than five seconds, the arbiter pauses and warns instead of guessing that Pi discarded an accepted message. A late `message_start` resumes the lifecycle safely. A synchronous dispatch rejection fails the recurring watch.

Finished watches that are waiting go out together. When the arbiter delivers one finished watch, it takes the other finished watches in the queue along, oldest first, so ten results cost one agent turn instead of ten. The message says shared advice once, and gives each watch its own section with its label, id, status and receipt. A message holds up to 32,000 characters; results that don't fit wait for the next one, whole. Recurring ticks and other extensions' requests always go alone, and results that arrive later can't push them back.

Every wake says when the watch finished, and how long ago if that was more than a minute, worked out when the message is sent. If Pi never starts a message, the arbiter sends it once more with the same watches, minus any the agent has since read with `status` or `cancel`. After a second loss it names each watch in an error notice. In an idle session the arbiter waits up to 120 seconds for a message to start before it sends it again; running a command in that time does not cut the wait short.

A combined message has `details: { followUpId, followUpIds, receipts }`; a single one keeps `details: { followUpId, receipt }`.

The arbiter never sends a follow-up while Pi compacts the session outside an agent run, such as a manual `/compact`. Pi starts an extension-triggered turn even while it compacts, and that turn races the summarizer on the uncompacted context. Checks keep running during compaction; a wake that comes due waits. When compaction ends or fails, the arbiter waits five more seconds so a prompt queued behind compaction starts first, then delivers. Compaction inside an agent run needs no hold because the run already owns the session.

## Machine watches

A `machine` call takes a `definition`, an optional `timeoutSeconds`, and an optional `label` (defaults to the definition's `id`). The definition names shell sensors and states. Each state lists the sensors that move it on, at most one `after` timeout, entry actions, and an optional `progress` label. A state with `final: true` ends the watch. The definition is parsed once at the boundary; an unknown target, sensor, or field is refused with its path.

```ts
until({
  action: "machine",
  label: "Airport trip",
  timeoutSeconds: 172_800,
  definition: {
    id: "trip",
    initial: "home",
    sensors: {
      "left-home": { condition: "test -f ~/trip/left", intervalSeconds: 30 },
      "at-airport": {
        condition: "test -f ~/trip/airport",
        intervalSeconds: 60,
      },
      landed: { condition: "test -f ~/trip/landed", intervalSeconds: 120 },
      arrived: { condition: "test -f ~/trip/arrived", intervalSeconds: 60 },
    },
    states: {
      home: {
        progress: "Home",
        entry: [{ notify: "Trip watch armed" }],
        on: { "left-home": "left-home" },
      },
      "left-home": {
        progress: "On the way to the airport",
        on: { "at-airport": "at-airport" },
        after: { seconds: 10_800, target: "running-late" },
      },
      "running-late": {
        progress: "Running late",
        entry: [{ wake: "Left home three hours ago, not at the airport yet." }],
        on: { "at-airport": "at-airport" },
      },
      "at-airport": {
        progress: "At the airport",
        entry: [{ notify: "At the airport" }],
        on: { landed: "landed" },
      },
      landed: {
        progress: "Landed",
        entry: [{ wake: "Joel landed." }, { notify: "Landed" }],
        on: { arrived: "arrived" },
        after: { seconds: 7_200, target: "overdue" },
      },
      overdue: {
        progress: "Overdue",
        entry: [{ wake: "Landed two hours ago and not arrived. Check in." }],
        on: { arrived: "arrived" },
      },
      arrived: {
        progress: "Arrived",
        final: true,
        entry: [{ wake: "Joel arrived. Close out the trip." }],
      },
    },
  },
});
```

How it runs:

- Only the current state's sensors run, each on its own interval, through the same bounded runner as `start`. Sensors never overlap themselves. Entering a state checks its sensors at once. Machine watches never jitter.
- An `after` timeout counts from state entry, and its transition is stamped at the deadline even when the check that notices it runs later. A state with a timeout and no sensors still gets a tick at the deadline.
- A `wake` entry action goes through the session arbiter like any other wake: compaction hold, dedupe, and settlement. A `notify` action only shows a UI notification and never starts a turn.
- A final state completes the watch; its own entry actions are the closing wake. `timeoutSeconds` expiry wakes the agent once with the receipt. `cancel` stops sensors and drops the watch's queued wakes. `complete` is refused; only a final state completes a machine.
- `list` shows `state=<state> (<progress>)`. `status` adds the next check, the deadline, and the last five state entries with what caused each.
- Telemetry records a hash of the sensor names and conditions, never the conditions themselves.

A machine watch survives `/reload` and a graceful quit followed by reopening the same session, or a declared successor. It resumes in the same state with its timer anchored to the original entry, so a deadline that passed while Pi was closed fires on resume. Entry actions of the current state do not repeat. A crash, SIGKILL, or reboot ends the watch. For a trip or anything else that must outlive Pi, run the same definition with this package's `until-machine` command under `host_watch` (see [Durable machine watches with host_watch](#durable-machine-watches-with-host_watch)), which keeps state on disk and survives a crash or reboot.

## Agent contract

Reading a finished watch with `status` or `cancel` drops only that watch's queued terminal wake; `list` does not consume wakes, and already dispatched wakes still settle normally. A machine watch that finished is the exception: both leave its queued state wakes in place, because each holds an instruction that the receipt doesn't show.

- A message with several finished watches is several results. Look at each one.
- Treat `contextRefs` as opaque pointers. Read a target only when the instruction requires it.
- Call `complete` only when the recurring goal is achieved. A finished turn is not a finished recurrence.
- Call `cancel` when the recurrence should stop without success.
- An expired or failed receipt is terminal. Do not continue its instruction unless the user asks.
- A successful shell receipt proves the condition was true when checked, not that work remains when the wake arrives. Check whether the task is finished or the matching result was already handled. Skip handled results; re-arm only when the monitoring task continues, after recording consumption and excluding those results.

## Session display

Active watches appear in a compact card above the editor. Shell watches show check attempts. Recurring watches show deliveries, missed ticks, and whether a follow-up is pending or running. The card disappears when the session has no active watches.

```text
╭─ UNTIL · deploy verification ─────────────────────────╮
│ ◷ next 12s · 2m14s elapsed · 5 checks                 │
╰─ 8f2c1a7d · wakes agent · /until-list ────────────────╯
```

The footer is not used. `/until-list` opens a scrollable session panel with active and finished watches. Set `PI_UNTIL_WIDGET=0` to hide the card, for example when another extension shows watches from `pi-until:watches`.

Other extensions can follow active watches on `pi.events`. Whenever the visible list changes (a watch starts, ticks, finishes, or is cancelled), the full list is emitted on `pi-until:watches`, including an empty list when the last watch finishes. Refreshes that change nothing do not emit.

```ts
pi.events.on("pi-until:watches", (watches) => {
  // [{ id, label, kind, status, wake, startedAt, nextDueAt, attempts, ... }]
});
```

## Sharing the follow-up queue

Another extension can hand an agent wake to the same session arbiter, so only one follow-up from either extension is submitted or running at a time. Emit a version 1 request on `pi-until:follow-up`:

```ts
let accepted = false;
pi.events.emit("pi-until:follow-up", {
  version: 1,
  source: "bellwether",       // non-empty; namespaces the dedupe key
  id: "batch-7",              // non-empty and unique per request from this source
  customType: "bellwether-wakes",
  content: "2 Bellwether waits settled. ...",
  details: { wakes: [...] },   // delivered as details.receipt
  accept: () => { accepted = true; },
});
if (!accepted) pi.sendMessage(/* deliver it yourself */);
```

`accept()` runs synchronously when pi-until queued the request. The caller must then not deliver it again. pi-until does not accept before `session_start`, during or after `session_shutdown`, or when the request is malformed; the caller keeps ownership in those cases. Pi receives the message with `details: { followUpId, receipt: details }` and `triggerTurn: true`, and the arbiter waits for that turn to settle before the next follow-up. It never merges a request with another one. An acknowledgement timeout pauses the queue exactly as it does for pi-until's own follow-ups.

## Commands

```text
/until <side-effect-free shell condition>
/until-list
/until-complete <id>
/until-cancel <id>
/until-stats
/until-resume
```

`/until` uses the defaults and wakes the agent when the condition succeeds. `/until-stats` summarizes the local telemetry file.

## Lifecycle

A watch belongs to one live Pi session/process.

- It survives normal agent turns.
- It does not block Pi.
- It survives `/reload`. Pi keeps the process and session alive across a reload and only replaces the extension instance. On `session_shutdown { reason: "reload" }` the extension terminates the in-flight check and writes a versioned watch value to a `pi-until-suspended` session entry. The new instance restores it only on `session_start { reason: "reload" }`. Definitions, task snapshots, counts, the next due time, and the absolute expiry carry over. So do finished watches the agent has not heard about. If Pi had been sent one but not started it, the new instance waits for Pi to start that copy, and sends it again only if a run settles without it or 120 seconds pass.
- It survives a graceful quit and relaunch of the same session. On `session_shutdown { reason: "quit" }` (Ctrl+D, `/quit`, SIGTERM, SIGHUP) the extension writes the same entry and records `reason: "quit"` and the owning session id. When a long-lived Pi process opens that session file again (`pi -c`, `pi --session <file>`, or `/resume` to it), `session_start` with reason `startup` or `resume` restores the watches with no command. Watches whose absolute expiry passed while Pi was closed, watches that later wrote a finished receipt, duplicate ids, and ids already active are skipped. A recurring watch whose tick came due while Pi was closed fires once with `missedTicks` counted and stays on its original cadence. The extension then appends a `pi-until-resumed` entry, so no later start can replay the same quit entry.
- It stops on `/new`, fork, or switching away from the session. Session replacement writes no entry, and an undeclared new or forked session inherits nothing, including a fork that copied the parent's quit entry. Explicit successor startup is the exception below. Graceful shutdown waits for process-tree cleanup before Pi exits.
- It also saves quit work on SIGHUP, SIGTERM, and Pi's dead-terminal exit (129), even when the terminal disappears before `session_shutdown` can run. Suspension is synchronous and precedes cleanup awaits. Signal hooks journal and kill this extension's running shell process groups. If Pi handles the signal, publication waits for its shutdown settlement or exit hook. Without a host handler, one process-wide hook publishes all loaded instances before re-raising the signal. Normal shutdown can append a corrective suspension after a pending claim or ownership check settles; the newest entry wins, and the handoff is published once.
- Exit hooks synchronously inspect completed claims and foreign ownership receipts. They cannot await a filesystem rename still in flight when the process exits. That emergency window remains a limit, not a durability guarantee. An emergency exit during `/reload` retains the reload entry; it does not promote it to automatic quit recovery. Use `/until-resume` when reopening that session if needed.
- If a host catches a signal and keeps running, pi-until stays stopped until reload. After five seconds it records one `signal-held` telemetry event per stopped session; `/until-stats` reports that the host held the signal for ≥5 s, even if it subsequently exits. The callback never writes to a possibly dead terminal. The process registry distinguishes real host handlers from signal-exit's v3/v4 default-exit observers, so those observers cannot swallow an otherwise unhandled signal.
- A failed graceful-quit journal has no guaranteed exit-time retry: Pi makes its extension context stale before process exit. Inspect the shutdown and published-or-not notices and the private error log. Reopen the session and use `/until-resume` for available saved work; it cannot recover a suspension that was never written.
- Persistence failures in exit hooks append a private `persistence-errors.jsonl` file in the handoff directory when storage allows. It contains only the time, session id and error code, never commands or error messages. Startup maintenance removes it after the handoff retention period (seven days by default) or above 64 KiB. A successful mailbox rename is a committed publication even if directory fsync fails; the notice distinguishes that uncertainty from a failed publication, and the mailbox is never published twice.
- It does not survive an unrelated crash, SIGKILL, or a machine reboot. Those create no new quit authority. A reload entry is never treated as quit work.
- `/until-resume` is the manual path when automatic recovery did not apply, for example after a crash that left only a reload entry. It reads the newest suspension entry with the same skips and marks it consumed. Manual wake recovery is at-least-once: delivered/consumed request ids recorded on the current branch are skipped, but an unacknowledged start may duplicate.
- Print and JSON modes reject new watches because those processes are not durable owners. A print or JSON run of a session neither restores its watches nor writes a quit entry, so it cannot bury a pending one.
- Entries written by `0.5.0` carry no reason. A `0.5.0` quit entry is restored only when it is newer than the session header and no conversation message follows it.

This boundary is intentional. `pi-until` is a session primitive, not another scheduler or daemon.

## Successor handoff

A graceful successor needs `PI_UNTIL_SUCCESSOR_ID` matching its session id; `PI_UNTIL_SUCCEEDS` (or `RATKING_SUCCEEDS`) only names the predecessor. Without a target there is no adoption; re-arm manually. Even undeclared sessions write a bounded private file per graceful quit, perform asynchronous filesystem work before restoration, gate reopen on mailbox ownership, recover pending wakes, and journal handled wake ids; quit does not increment reload counts. Stale own files are cleared and journalled, freshness uses only pi-until's causal markers, and restart chains follow up to three predecessors. A refused reopen durably consumes its own quit entry. After the visible wait, a passive filesystem watcher remains until shutdown. Status and `until list` show it. `until list` includes a separate `handoffPending` detail with the predecessor, deadline, phase, and advisory watch inventory from the fork snapshot. `activeHere` is false for that inventory. At timeout `overdue` becomes true and `rearm` changes from `wait` to `confirm-predecessor-gone`. Only a claimed handoff can restore inherited watches.

When adopting a handoff, Pi checks every active watch, including those restored after a reload or another restart. Only one-shot and recurring watches can cover an inherited watch with a different id. Pi always keeps both machine watches: matching the next sensor check says nothing about the other sensors or state timers.

Each local watch can cover one inherited watch. It must match the command, working directory, check timeout, cadence, wake mode, instruction and context as applicable. It must last at least as long. Its next check or tick must fall before its own expiry and no more than 30 minutes after the inherited one. Overdue work counts as due now. If a recurring watch ticks later, it must also live that much longer. For example, a 20-minute delay requires 20 extra minutes before expiry.

After matching, Pi warns about unmatched watches of the same kind that share a label, command or instruction. It remembers covered ids only in memory, not as finished work. Ordinary reloads and reopens without a handoff preserve distinct watch ids.

Uncertain and manual wake recovery is at-least-once. V3 watch journals remain rollback-readable; wakes and transfer metadata have separate entries. See [the durable lifecycle contract](.brain/projects/pi-until-reload-survival.svx) for the shutdown and signal rules.

| Setting | Default | What it controls |
| --- | --- | --- |
| `PI_UNTIL_HANDOFF_WAIT_MS` | 30 minutes | How long a successor visibly waits before it only watches the directory |
| `PI_UNTIL_HANDOFF_RETENTION_MS` | 7 days | How long an unclaimed handoff file is kept |
| `PI_UNTIL_HANDOFF_RECEIPT_RETENTION_MS` | 180 days | How long an ownership receipt is kept when its watches have no expiry |

## Telemetry

The extension appends one JSON line per event to `~/.pi/agent/pi-until/events.jsonl`. Nothing leaves the machine. Events: `started`, `finished`, `suspended`, `resumed`, and `action` (tool or command use). A condition is recorded only as a 12-character hash; no command fragment is written. Recurring instructions, quick references, and context pointers are never written to telemetry. Labels are written, so keep them safe.

- `PI_UNTIL_TELEMETRY=0` disables it.
- `PI_UNTIL_TELEMETRY_FILE=/path/events.jsonl` moves it.
- `/until-stats` prints counts by status and wake mode, median attempts and duration, and reload suspend/resume counts.
- `/until-resume` resumes watches from the newest suspension entry when automatic restart recovery did not apply.

## Durable machine watches with host_watch

A machine watch is a JSON definition: states, sensors (shell conditions with an interval), one `after` timer per state, and `wake` or `notify` entry actions. `src/machine-watch.ts` parses and steps it. The `until-machine` command runs it one tick per call, so a durable scheduler such as `host_watch` can own the cadence. Nothing in Pi has to stay alive; a crash, restart or reboot loses at most one tick.

```text
until-machine step --def <file.json> [--state-dir <dir>] [--check-timeout <seconds>]
until-machine status [--state-dir <dir>]
until-machine validate --def <file.json>
```

`--state-dir` defaults to `$HOSTWATCH_STATE_DIR`. The runner keeps its state in `until-machine.json` there, beside host_watch's own files.

One `step` call:

1. Loads the definition and the saved snapshot. No snapshot means the initial state, and its entry actions run. A corrupt state file or one from a different definition `id` is refused; the runner never quietly restarts a trip from `home`.
2. Fires any `after` timer whose deadline has passed, at its deadline.
3. Runs the current state's sensors whose interval is due (within 10%, so an early timer tick does not skip a cycle), in parallel, through pi-until's bounded shell runner. `--check-timeout` defaults to 30 seconds, as in the `until` tool; a timed-out sensor kills its process group and counts as not passed.
4. Steps the interpreter and writes the new state atomically (temp file, fsync, rename) before printing anything.
5. Prints one line per entry action, then the state:

```text
NOTIFY: At the airport
STATE: at-airport (Through security)
```

Exit codes:

| Exit | When |
| --- | --- |
| 0 | This tick entered a state with entry actions, or first reached a final state (prints `DONE`) |
| 1 | Nothing to report: no transition, a transition into a state without entry actions, or any tick after `DONE` |
| 2 | Refused: bad arguments, bad definition, unreadable or foreign state |

Output carries state names and the definition's own text only. Sensor commands, their stdout and their stderr never reach it, because host_watch mails the output. Keep secrets out of `wake`, `notify` and `progress` text.

Validate first, then arm. `examples/airport-trip.json` is the trip; its sensors test marker files under `~/.trip/`, so swap in real checks (or `touch` the markers) before you fly.

```bash
until-machine validate --def ~/Code/joelhooks/pi-until/examples/airport-trip.json
```

The `host_watch` arm call:

```json
{
  "action": "arm",
  "id": "airport-trip",
  "label": "Airport trip",
  "summary": "Airport trip: state changed",
  "message": "The airport trip machine moved. The evidence lines say where Joel is.",
  "condition": "until-machine step --def /home/joel/Code/joelhooks/pi-until/examples/airport-trip.json",
  "fire": "success",
  "dedupe": false,
  "kind": "repeat",
  "intervalSeconds": 60,
  "checkTimeoutSeconds": 60,
  "timeoutSeconds": 259200
}
```

With `fire: "success"` host_watch mails only when `step` exits 0, and `dedupe: false` lets two transitions in a row with the same output both go out. Each transition then arrives as Rat King mail to the watch's owner, with the printed lines as its evidence. `intervalSeconds` is the shortest sensor interval; host_watch accepts 60 seconds or more and only intervals that divide an hour or a day, so round a shorter sensor interval up to 60. Sensors run in parallel, so keep `checkTimeoutSeconds` above `--check-timeout` plus a few seconds. Check progress with `until-machine status --state-dir ~/.local/state/host-watch/airport-trip`.

`until-machine` must be on the PATH host_watch gives its checks. From a checkout, `npm install && npm link` puts it there; otherwise use `node /home/joel/Code/joelhooks/pi-until/bin/until-machine.mjs step --def …` as the condition. It needs `typebox`, which a checkout's `npm install` provides; an npm-installed copy without it prints one `ERROR:` line and exits 2.

host_watch serializes ticks for one watch, so two `step` calls never share a state dir. Run it under host_watch or by hand, never both at once on one state dir.

## Safety

Conditions run through the inherited shell with the same permissions as Pi. The extension discards stdout and stderr. Cancellation and timeouts terminate the condition's process group on macOS and Linux.

Use side-effect-free, idempotent checks. A condition string is arbitrary shell access; installing this extension grants that capability even when Pi's normal bash tool is disabled. Do not put secrets in commands, labels, task snapshots, or context pointers. Recurring task packets remain in the private Pi session, but they are still persisted session data. If the thing needs a durable cross-process owner, use the real workload scheduler instead.

## Development

```bash
npm install
npm run check
npm run pack:dry
```

One XState 6 machine owns each watch:

```text
active.routing -> waiting -> checking -----------------> satisfied
       |            |          |                            (shell)
       |            |          +-> duePending
       |            +------------> duePending -> awaitingSettlement
       |                                      -> routing  (recurring)
       +-> completed | expired | cancelled | failed
```

A second XState 6 machine owns the session delivery queue:

```text
ready -> queued -> awaiting message_start -> awaiting agent_settled -> ready
```

`src/command.ts` parses the flat provider schema once into an internal command. The watch machine owns cadence, expiry, checks, delivery counts, missed ticks, and terminal state. The session queue owns cross-watch serialization, message correlation, deduplication, dispatch acknowledgement, and the compaction hold. The extension only adapts these parts to Pi lifecycle events, receipts, and UI.
