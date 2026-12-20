/**
 * Glue between the watch lifecycle and the pure machine-watch interpreter.
 * It decides which sensors are due, feeds their results and `now` to
 * `step()`, and keeps per-sensor due times in the watch facts. It runs no
 * check and schedules no timer.
 */
import type {
  MachineDefinition,
  MachineFacts,
  ShellGate,
  WatchFacts,
} from "./domain.ts";
import { parseMachineWatchSnapshot, step } from "./machine-watch.ts";
import type { MachineWatchAction } from "./machine-watch.ts";

/** A state with no due sensor and no timer re-routes at most this often. */
const IDLE_RECHECK_MS = 86_400_000;

export interface MachineAction extends MachineWatchAction {
  /** Stable across resume: the state entry and the action's place in it. */
  readonly key: string;
}

export interface MachineTick {
  readonly actions: readonly MachineAction[];
  readonly done: boolean;
  readonly facts: WatchFacts;
}

export interface MachineSensorCheck {
  readonly gate: ShellGate;
  readonly name: string;
}

const intervalMsOf = (definition: MachineDefinition, sensor: string): number =>
  (definition.machine.sensors[sensor]?.intervalSeconds ?? 1) * 1_000;

/** The shortest sensor interval, or the idle recheck when there are no sensors. */
export const shortestIntervalMs = (
  machine: MachineDefinition["machine"]
): number => {
  const intervals = Object.values(machine.sensors).map(
    (sensor) => sensor.intervalSeconds * 1_000
  );
  return intervals.length === 0 ? IDLE_RECHECK_MS : Math.min(...intervals);
};

const timerDueAtOf = (
  definition: MachineDefinition,
  machine: MachineFacts
): number | undefined => {
  const after = definition.machine.states[machine.snapshot.state]?.after;
  return after === undefined
    ? undefined
    : machine.snapshot.enteredAt + after.seconds * 1_000;
};

const keyed = (actions: readonly MachineWatchAction[]): MachineAction[] => {
  const seen = new Map<string, number>();
  return actions.map((action) => {
    const entry = `${action.state}@${action.at}`;
    const index = seen.get(entry) ?? 0;
    seen.set(entry, index + 1);
    return { ...action, key: `${entry}:${index}` };
  });
};

const nextDueAtOf = (
  definition: MachineDefinition,
  machine: MachineFacts,
  now: number
): number => {
  const candidates = Object.values(machine.sensorDueAt);
  const timer = timerDueAtOf(definition, machine);
  if (timer !== undefined) candidates.push(timer);
  return candidates.length === 0
    ? now + IDLE_RECHECK_MS
    : Math.min(...candidates);
};

/**
 * Step the machine to `now` with the sensors that fired. `checked` names every
 * sensor that ran this tick; each gets its next due time one interval out.
 * Sensors of a newly entered state that did not run are due at once.
 */
export const advanceMachine = (
  definition: MachineDefinition,
  facts: WatchFacts,
  now: number,
  fired: readonly string[] = [],
  checked: readonly string[] = []
): MachineTick => {
  const previous = facts.machine;
  const snapshot =
    previous === undefined
      ? null
      : parseMachineWatchSnapshot(definition.machine, previous.snapshot);
  const result = step(definition.machine, snapshot, { fired, now });
  const entered =
    snapshot === null ||
    result.snapshot.state !== snapshot.state ||
    result.snapshot.enteredAt !== snapshot.enteredAt;
  const sensorDueAt: Record<string, number> = {};
  for (const name of result.active) {
    const prior = previous?.sensorDueAt[name];
    if (checked.includes(name)) {
      sensorDueAt[name] = now + intervalMsOf(definition, name);
    } else if (entered || prior === undefined) {
      sensorDueAt[name] = now;
    } else {
      sensorDueAt[name] = prior;
    }
  }
  const machine: MachineFacts = { sensorDueAt, snapshot: result.snapshot };
  return {
    actions: keyed(result.actions),
    done: result.done,
    facts: {
      ...facts,
      machine,
      nextDueAt: nextDueAtOf(definition, machine, now),
    },
  };
};

/**
 * The machine has not taken its first step, its state timer is due, or its
 * restored state is not in the definition (the step then refuses it).
 */
export const needsAdvance = (
  definition: MachineDefinition,
  facts: WatchFacts,
  now: number
): boolean => {
  if (facts.machine === undefined) return true;
  if (definition.machine.states[facts.machine.snapshot.state] === undefined) {
    return true;
  }
  const timer = timerDueAtOf(definition, facts.machine);
  return timer !== undefined && timer <= now;
};

/** Due sensors of the current state, in definition order, with their gates. */
export const dueSensors = (
  definition: MachineDefinition,
  facts: WatchFacts,
  now: number
): readonly MachineSensorCheck[] => {
  const due = facts.machine?.sensorDueAt ?? {};
  return Object.entries(definition.machine.sensors)
    .filter(([name]) => {
      const at = due[name];
      return at !== undefined && at <= now;
    })
    .map(([name, sensor]) => ({
      gate: {
        checkTimeoutMs: definition.checkTimeoutMs,
        command: sensor.condition,
        cwd: definition.cwd,
      },
      name,
    }));
};

/** The current state's progress label, or its name when it has none. */
export const progressOf = (
  definition: MachineDefinition,
  facts: WatchFacts
): { readonly progress: string; readonly state: string } | undefined => {
  const state = facts.machine?.snapshot.state;
  if (state === undefined) return undefined;
  return {
    progress: definition.machine.states[state]?.progress ?? state,
    state,
  };
};
