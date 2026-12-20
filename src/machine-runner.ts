/**
 * One tick of a machine watch outside Pi, for a durable scheduler such as
 * host_watch. The tick loads a definition and a persisted runner state, runs
 * the due sensors through pi-until's bounded shell runner, steps the pure
 * interpreter, writes the new state atomically, and returns the lines to print
 * and the exit code. Output carries state names and the definition's own text
 * only: never sensor commands, sensor output or stderr, because the scheduler
 * mails it.
 */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

import {
  MachineWatchDefError,
  parseMachineWatchDef,
  parseMachineWatchSnapshot,
  step,
} from "./machine-watch.ts";
import type {
  MachineWatchAction,
  MachineWatchDef,
  MachineWatchHistoryEntry,
  MachineWatchSnapshot,
} from "./machine-watch.ts";
import type { RunUntilCheck } from "./machine.ts";

/** Lives beside host_watch's own definition.json and state.json; never those names. */
export const RUNNER_STATE_FILE = "until-machine.json";

/** Same default and bounds as the `until` tool's `checkTimeoutSeconds`. */
export const RUNNER_CHECK_TIMEOUT = {
  defaultSeconds: 30,
  maxSeconds: 3600,
  minSeconds: 1,
} as const;

/**
 * A sensor is due when this share of its interval has passed. A systemd timer
 * may fire a little early; without slack such a tick would skip a whole cycle.
 */
const DUE_SLACK = 0.1;

/** Exit codes. host_watch with `fire: success` mails only on `transition`. */
export const RUNNER_EXIT = {
  error: 2,
  quiet: 1,
  transition: 0,
} as const;

export class RunnerError extends Error {
  override readonly name = "RunnerError";
}

/** What the runner persists between ticks. Plain JSON. */
export interface RunnerState {
  /** The definition `id` this state belongs to. A different def is refused. */
  readonly defId: string;
  /** The final state has been reported with `DONE` and exit 0. */
  readonly doneReported: boolean;
  /** When each sensor last ran, epoch ms. */
  readonly lastRun: Readonly<Record<string, number>>;
  /** The current state's progress text, so `status` needs no definition. */
  readonly progress?: string;
  readonly snapshot: MachineWatchSnapshot;
  readonly version: 1;
}

export interface RunnerResult {
  readonly exitCode: number;
  readonly lines: readonly string[];
}

/** Test seam for the crash-between-write-and-rename case. */
export interface AtomicWriteHooks {
  readonly afterTempWrite?: (tempPath: string) => void;
}

/**
 * Write a file atomically: a unique temp file in the same directory, fsync,
 * rename over the target, then fsync the directory. A crash at any point
 * leaves either the old file or the new one, never a torn one.
 */
export const writeFileAtomic = (
  path: string,
  data: string,
  hooks: AtomicWriteHooks = {}
): void => {
  const temp = join(
    dirname(path),
    `.${RUNNER_STATE_FILE}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
  );
  const fd = openSync(temp, "wx", 0o600);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  hooks.afterTempWrite?.(temp);
  renameSync(temp, path);
  try {
    const dir = openSync(dirname(path), "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  } catch {
    // Some filesystems refuse a directory fsync. The rename already happened.
  }
};

const codeOf = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
};

/** Read and parse a definition file. Messages never quote file contents. */
export const loadDefinition = (path: string): MachineWatchDef => {
  let source: string;
  try {
    source = readFileSync(path, "utf-8");
  } catch (error) {
    throw new RunnerError(
      `cannot read definition ${path} (${codeOf(error) ?? "read failed"})`
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    // JSON.parse quotes the source around the fault, which may hold a command.
    throw new RunnerError(`definition ${path} is not valid JSON`);
  }
  return parseMachineWatchDef(value);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseLastRun = (value: unknown): Record<string, number> => {
  if (!isRecord(value))
    throw new RunnerError("runner state lastRun is malformed");
  const out: Record<string, number> = {};
  for (const [name, at] of Object.entries(value)) {
    if (typeof at !== "number" || !Number.isFinite(at)) {
      throw new RunnerError("runner state lastRun is malformed");
    }
    out[name] = at;
  }
  return out;
};

/** Parse persisted runner state. With `def`, the snapshot is checked against it. */
export const parseRunnerState = (
  value: unknown,
  def?: MachineWatchDef
): RunnerState => {
  if (!isRecord(value) || value.version !== 1) {
    throw new RunnerError("runner state is not a version 1 object");
  }
  if (typeof value.defId !== "string") {
    throw new RunnerError("runner state defId is missing");
  }
  if (def !== undefined && value.defId !== def.id) {
    throw new RunnerError(
      `state dir belongs to definition "${value.defId}", not "${def.id}"; use a fresh state dir`
    );
  }
  if (typeof value.doneReported !== "boolean") {
    throw new RunnerError("runner state doneReported is missing");
  }
  const snapshot =
    def === undefined
      ? parseLooseSnapshot(value.snapshot)
      : parseMachineWatchSnapshot(def, value.snapshot);
  return {
    defId: value.defId,
    doneReported: value.doneReported,
    lastRun: parseLastRun(value.lastRun),
    ...(typeof value.progress === "string" ? { progress: value.progress } : {}),
    snapshot,
    version: 1,
  };
};

/** Without a definition, any state name is accepted; `status` only prints it. */
const parseLooseSnapshot = (value: unknown): MachineWatchSnapshot => {
  if (!isRecord(value) || typeof value.state !== "string") {
    throw new RunnerError("runner state snapshot is malformed");
  }
  const name = value.state;
  const loose = {
    id: "status",
    initial: name,
    sensors: {},
    states: { [name]: { final: true as const } },
  };
  // The state set is unknown, so validate the shape against a one-state stand-in.
  const stand = parseMachineWatchDef(loose);
  return parseMachineWatchSnapshot(stand, value);
};

/** Read runner state; `null` when this state dir has never ticked. */
export const loadRunnerState = (
  stateDir: string,
  def?: MachineWatchDef
): RunnerState | null => {
  const path = join(stateDir, RUNNER_STATE_FILE);
  let source: string;
  try {
    source = readFileSync(path, "utf-8");
  } catch (error) {
    if (codeOf(error) === "ENOENT") return null;
    throw new RunnerError(
      `cannot read ${path} (${codeOf(error) ?? "read failed"})`
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    throw new RunnerError(
      `${path} is not valid JSON; refusing to restart the machine from its initial state`
    );
  }
  return parseRunnerState(value, def);
};

const isDue = (
  def: MachineWatchDef,
  lastRun: Readonly<Record<string, number>>,
  name: string,
  now: number
): boolean => {
  const last = lastRun[name];
  const sensor = def.sensors[name];
  if (last === undefined || sensor === undefined) return true;
  const interval = sensor.intervalSeconds * 1000;
  return now - last >= interval * (1 - DUE_SLACK);
};

/** One line per action, then where the machine stands. Definition text only. */
const actionLine = (action: MachineWatchAction): string =>
  `${action.kind === "wake" ? "WAKE" : "NOTIFY"}: ${action.text}`;

const stateLine = (state: string, progress: string | undefined): string =>
  progress === undefined || progress === ""
    ? `STATE: ${state}`
    : `STATE: ${state} (${progress})`;

export interface TickInput {
  readonly checkTimeoutMs: number;
  /** Working directory for sensor conditions. */
  readonly cwd: string;
  readonly def: MachineWatchDef;
  readonly now: () => number;
  readonly runSensor: RunUntilCheck;
  readonly stateDir: string;
  readonly writeHooks?: AtomicWriteHooks;
}

const runDueSensors = async (
  input: TickInput,
  active: readonly string[],
  lastRun: Readonly<Record<string, number>>,
  now: number
): Promise<{ fired: string[]; ran: string[] }> => {
  const { def } = input;
  // Definition order, so a tick that sees two sensors fire is deterministic.
  const due = Object.keys(def.sensors).filter(
    (name) => active.includes(name) && isDue(def, lastRun, name, now)
  );
  const controller = new AbortController();
  const results = await Promise.all(
    due.map(async (name) => {
      const sensor = def.sensors[name];
      if (sensor === undefined) return false;
      try {
        const result = await input.runSensor(
          {
            checkTimeoutMs: input.checkTimeoutMs,
            command: sensor.condition,
            cwd: input.cwd,
          },
          controller.signal
        );
        return result.code === 0 && !result.killed;
      } catch {
        // A sensor that cannot start has not passed. Its error stays private.
        return false;
      }
    })
  );
  return { fired: due.filter((_, index) => results[index] === true), ran: due };
};

/**
 * Run one tick. Exit 0 only when this tick entered a state with entry actions,
 * or first reached a final state. Every other tick exits 1.
 */
export const runTick = async (input: TickInput): Promise<RunnerResult> => {
  const { def, stateDir } = input;
  const saved = loadRunnerState(stateDir, def);
  const progressOf = (state: string) => def.states[state]?.progress;

  if (saved?.doneReported === true) {
    return {
      exitCode: RUNNER_EXIT.quiet,
      lines: [
        stateLine(saved.snapshot.state, progressOf(saved.snapshot.state)),
      ],
    };
  }

  const startedAt = input.now();
  // Timers first, and the initial entry on a first tick. No sensors yet.
  const before = step(def, saved?.snapshot ?? null, {
    fired: [],
    now: startedAt,
  });
  const lastRun: Record<string, number> = { ...saved?.lastRun };
  const { fired, ran } = before.done
    ? { fired: [], ran: [] }
    : await runDueSensors(input, before.active, lastRun, startedAt);
  for (const name of ran) lastRun[name] = startedAt;
  const after = step(def, before.snapshot, { fired, now: startedAt });
  const actions = [...before.actions, ...after.actions];
  const reportDone = after.done;
  const current = after.snapshot.state;
  const progress = progressOf(current);

  const next: RunnerState = {
    defId: def.id,
    doneReported: reportDone,
    lastRun,
    ...(progress === undefined ? {} : { progress }),
    snapshot: after.snapshot,
    version: 1,
  };
  // Persist before printing: a host_watch mail must never describe a
  // transition the next tick would not see.
  writeFileAtomic(
    join(stateDir, RUNNER_STATE_FILE),
    `${JSON.stringify(next, null, 2)}\n`,
    input.writeHooks
  );

  const lines = [...actions.map(actionLine), stateLine(current, progress)];
  if (reportDone) lines.push("DONE");
  return {
    exitCode:
      actions.length > 0 || reportDone
        ? RUNNER_EXIT.transition
        : RUNNER_EXIT.quiet,
    lines,
  };
};

const formatVia = (entry: MachineWatchHistoryEntry): string => {
  if (entry.via.kind === "sensor") return `sensor ${entry.via.sensor}`;
  return entry.via.kind === "after" ? "timer" : "initial";
};

/** Human status for a state dir. `null` state prints a not-started line. */
export const statusLines = (state: RunnerState | null): readonly string[] => {
  if (state === null) return ["NOT STARTED: no tick has run in this state dir"];
  const lines = [
    `MACHINE: ${state.defId}`,
    stateLine(state.snapshot.state, state.progress),
    `SINCE: ${new Date(state.snapshot.enteredAt).toISOString()}`,
  ];
  if (state.doneReported) lines.push("DONE");
  lines.push("HISTORY:");
  for (const entry of state.snapshot.history) {
    lines.push(
      `  ${new Date(entry.enteredAt).toISOString()} ${entry.state} (${formatVia(entry)})`
    );
  }
  return lines;
};

/** Safe one-line text for an error. Never a stack, sensor command or stderr. */
export const errorLine = (error: unknown): string => {
  if (error instanceof RunnerError || error instanceof MachineWatchDefError) {
    return `ERROR: ${error.message}`;
  }
  const code = codeOf(error);
  return `ERROR: tick failed (${code ?? (error instanceof Error ? error.name : "unknown")})`;
};
