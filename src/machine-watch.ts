/**
 * A machine watch is data: states, sensor events, a timer per state, and three
 * kinds of entry action. This module parses a definition at the boundary and
 * steps it purely with XState 6 `transition()`. It never starts an actor, runs
 * a sensor, schedules a timer, or touches the session; the caller does those
 * and feeds the results back in as `fired` sensor names and `now`.
 */
import { Type } from "typebox";
import type { Static } from "typebox";
import { Value } from "typebox/value";
import { createMachine, initialTransition, transition } from "xstate";
import type { AnyStateMachine } from "xstate";

export const MACHINE_WATCH_LIMITS = {
  /** Entries kept in `snapshot.history`; older entries drop off the front. */
  historyEntries: 64,
  maxEntryActions: 8,
  maxSensors: 16,
  maxStates: 32,
  /** Timer transitions one step may take; a timer cycle catches up over later steps. */
  maxTimerTransitionsPerStep: 1024,
  maxSeconds: 366 * 24 * 60 * 60,
  minAfterSeconds: 1,
  minSensorIntervalSeconds: 1,
} as const;

const NAME_PATTERN = "^[A-Za-z0-9_-]{1,64}$";
const nameRegex = new RegExp(NAME_PATTERN, "u");
const text = Type.String({ minLength: 1 });

const entryActionSchema = Type.Union([
  Type.Object({ wake: text }, { additionalProperties: false }),
  Type.Object({ notify: text }, { additionalProperties: false }),
]);

const stateSchema = Type.Object(
  {
    after: Type.Optional(
      Type.Object(
        { seconds: Type.Number(), target: Type.String() },
        { additionalProperties: false }
      )
    ),
    entry: Type.Optional(Type.Array(entryActionSchema)),
    final: Type.Optional(Type.Literal(true)),
    on: Type.Optional(Type.Record(Type.String(), Type.String())),
    progress: Type.Optional(Type.String()),
  },
  { additionalProperties: false }
);

const sensorSchema = Type.Object(
  { condition: text, intervalSeconds: Type.Number() },
  { additionalProperties: false }
);

/** Shape of a definition. `parseMachineWatchDef` adds the graph checks. */
export const machineWatchDefSchema = Type.Object(
  {
    id: text,
    initial: Type.String(),
    sensors: Type.Record(Type.String(), sensorSchema),
    states: Type.Record(Type.String(), stateSchema),
  },
  { additionalProperties: false }
);

type DeepReadonly<T> = T extends readonly (infer Item)[]
  ? readonly DeepReadonly<Item>[]
  : T extends object
    ? { readonly [Key in keyof T]: DeepReadonly<T[Key]> }
    : T;

export type MachineWatchDef = DeepReadonly<
  Static<typeof machineWatchDefSchema>
>;
export type MachineWatchStateDef = MachineWatchDef["states"][string];
export type MachineWatchEntryAction = DeepReadonly<
  Static<typeof entryActionSchema>
>;

/** How a state was entered: the initial state, a sensor name, or its timer. */
export type MachineWatchVia =
  | { readonly kind: "initial" }
  | { readonly kind: "sensor"; readonly sensor: string }
  | { readonly kind: "after" };

export interface MachineWatchHistoryEntry {
  readonly enteredAt: number;
  readonly state: string;
  readonly via: MachineWatchVia;
}

/** Plain JSON. It survives `JSON.stringify` and `JSON.parse` unchanged. */
export interface MachineWatchSnapshot {
  readonly enteredAt: number;
  readonly history: readonly MachineWatchHistoryEntry[];
  readonly state: string;
  readonly version: 1;
}

/** An entry action, resolved: which state raised it and when. */
export interface MachineWatchAction {
  readonly at: number;
  readonly kind: "wake" | "notify";
  readonly state: string;
  readonly text: string;
}

export interface MachineWatchStepInput {
  /** Sensor names whose condition exited 0, in the order they were observed. */
  readonly fired: readonly string[];
  readonly now: number;
}

export interface MachineWatchStep {
  /** Entry actions of every state entered this step, in entry order. */
  readonly actions: readonly MachineWatchAction[];
  /** Sensors the current state listens to. Run only these. Empty when done. */
  readonly active: readonly string[];
  /** The current state is final. Nothing further will happen. */
  readonly done: boolean;
  readonly snapshot: MachineWatchSnapshot;
  /** When the current state's timer is due, if it has one. Step again then. */
  readonly timerDueAt?: number;
}

export class MachineWatchDefError extends Error {
  override readonly name = "MachineWatchDefError";
}

const fieldOf = (instancePath: string): string =>
  instancePath === ""
    ? "definition"
    : instancePath.slice(1).replaceAll("/", ".");

const refuse = (field: string, problem: string): never => {
  throw new MachineWatchDefError(`machine watch ${field}: ${problem}`);
};

const shapeError = (value: unknown): string | undefined => {
  const [error] = [...Value.Errors(machineWatchDefSchema, value)];
  if (error === undefined) return undefined;
  const extra = (error.params as { additionalProperties?: unknown })
    .additionalProperties;
  const detail = Array.isArray(extra) ? ` (${extra.join(", ")})` : "";
  return `machine watch ${fieldOf(error.instancePath)}: ${error.message}${detail}`;
};

const checkName = (field: string, name: string): void => {
  if (!nameRegex.test(name)) {
    refuse(field, `name must match ${NAME_PATTERN}`);
  }
};

const checkCounts = (def: MachineWatchDef): void => {
  const states = Object.keys(def.states).length;
  const sensors = Object.keys(def.sensors).length;
  if (states === 0) refuse("states", "needs at least one state");
  if (states > MACHINE_WATCH_LIMITS.maxStates) {
    refuse(
      "states",
      `has ${states} states; at most ${MACHINE_WATCH_LIMITS.maxStates}`
    );
  }
  if (sensors > MACHINE_WATCH_LIMITS.maxSensors) {
    refuse(
      "sensors",
      `has ${sensors} sensors; at most ${MACHINE_WATCH_LIMITS.maxSensors}`
    );
  }
};

const checkSensors = (def: MachineWatchDef): void => {
  for (const [name, sensor] of Object.entries(def.sensors)) {
    checkName(`sensors.${name}`, name);
    if (
      !Number.isFinite(sensor.intervalSeconds) ||
      sensor.intervalSeconds < MACHINE_WATCH_LIMITS.minSensorIntervalSeconds ||
      sensor.intervalSeconds > MACHINE_WATCH_LIMITS.maxSeconds
    ) {
      refuse(
        `sensors.${name}.intervalSeconds`,
        `must be between ${MACHINE_WATCH_LIMITS.minSensorIntervalSeconds} and ${MACHINE_WATCH_LIMITS.maxSeconds}`
      );
    }
  }
};

const checkAfter = (
  def: MachineWatchDef,
  field: string,
  after: NonNullable<MachineWatchStateDef["after"]>
): void => {
  if (
    !Number.isFinite(after.seconds) ||
    after.seconds < MACHINE_WATCH_LIMITS.minAfterSeconds ||
    after.seconds > MACHINE_WATCH_LIMITS.maxSeconds
  ) {
    refuse(
      `${field}.after.seconds`,
      `must be between ${MACHINE_WATCH_LIMITS.minAfterSeconds} and ${MACHINE_WATCH_LIMITS.maxSeconds}`
    );
  }
  if (!Object.hasOwn(def.states, after.target)) {
    refuse(`${field}.after.target`, `unknown target state "${after.target}"`);
  }
};

const checkState = (
  def: MachineWatchDef,
  name: string,
  state: MachineWatchStateDef
): void => {
  const field = `states.${name}`;
  checkName(field, name);
  if (
    state.final === true &&
    (state.on !== undefined || state.after !== undefined)
  ) {
    refuse(field, "a final state takes no transitions (on, after)");
  }
  for (const [sensor, target] of Object.entries(state.on ?? {})) {
    if (!Object.hasOwn(def.sensors, sensor)) {
      refuse(`${field}.on.${sensor}`, `unknown sensor "${sensor}"`);
    }
    if (!Object.hasOwn(def.states, target)) {
      refuse(`${field}.on.${sensor}`, `unknown target state "${target}"`);
    }
  }
  if (state.after !== undefined) checkAfter(def, field, state.after);
  const actions = state.entry?.length ?? 0;
  if (actions > MACHINE_WATCH_LIMITS.maxEntryActions) {
    refuse(
      `${field}.entry`,
      `has ${actions} actions; at most ${MACHINE_WATCH_LIMITS.maxEntryActions}`
    );
  }
};

const checkGraph = (def: MachineWatchDef): void => {
  checkCounts(def);
  checkSensors(def);
  if (!Object.hasOwn(def.states, def.initial)) {
    refuse("initial", `unknown state "${def.initial}"`);
  }
  for (const [name, state] of Object.entries(def.states)) {
    checkState(def, name, state);
  }
  if (!Object.values(def.states).some((state) => state.final === true)) {
    refuse("states", "needs at least one final state");
  }
  const seen = new Set<string>([def.initial]);
  const queue = [def.initial];
  for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
    const state = def.states[name];
    if (state?.final === true) return;
    const targets = [
      ...Object.values(state?.on ?? {}),
      ...(state?.after ? [state.after.target] : []),
    ];
    for (const target of targets) {
      if (!seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  refuse("states", `no final state is reachable from "${def.initial}"`);
};

/**
 * Parse an untrusted definition. Throws `MachineWatchDefError` naming the bad
 * field: shape errors, unknown targets, sensors or initial state, no final
 * state, an `after` under 1 s, or more than 32 states or 16 sensors.
 */
const deepFreeze = <T>(value: T): T => {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
};

export const parseMachineWatchDef = (value: unknown): MachineWatchDef => {
  const problem = shapeError(value);
  if (problem !== undefined) throw new MachineWatchDefError(problem);
  // SAFETY: Value.Errors found no mismatch against machineWatchDefSchema.
  const def = deepFreeze(structuredClone(value) as MachineWatchDef);
  checkGraph(def);
  return def;
};

const isVia = (value: unknown): value is MachineWatchVia => {
  if (typeof value !== "object" || value === null) return false;
  const via = value as Record<string, unknown>;
  if (via.kind === "initial" || via.kind === "after") return true;
  return via.kind === "sensor" && typeof via.sensor === "string";
};

/**
 * Parse a persisted snapshot against its definition. Throws when the shape is
 * wrong or the state no longer exists in `def`.
 */
export const parseMachineWatchSnapshot = (
  def: MachineWatchDef,
  value: unknown
): MachineWatchSnapshot => {
  const bad = (problem: string): never => {
    throw new MachineWatchDefError(`machine watch snapshot: ${problem}`);
  };
  if (typeof value !== "object" || value === null) return bad("not an object");
  const record = value as Record<string, unknown>;
  if (record.version !== 1) return bad("version must be 1");
  if (
    typeof record.state !== "string" ||
    !Object.hasOwn(def.states, record.state)
  ) {
    return bad(`unknown state "${String(record.state)}"`);
  }
  if (
    typeof record.enteredAt !== "number" ||
    !Number.isFinite(record.enteredAt)
  ) {
    return bad("enteredAt must be a finite number");
  }
  if (!Array.isArray(record.history)) return bad("history must be an array");
  const history = record.history.map((entry: unknown, index) => {
    const item = entry as Record<string, unknown> | null;
    if (
      typeof item !== "object" ||
      item === null ||
      typeof item.state !== "string" ||
      typeof item.enteredAt !== "number" ||
      !isVia(item.via)
    ) {
      return bad(`history.${index} is malformed`);
    }
    return { enteredAt: item.enteredAt, state: item.state, via: item.via };
  });
  return {
    enteredAt: record.enteredAt,
    history,
    state: record.state,
    version: 1,
  };
};

interface MachineContext {
  readonly enteredAt: number;
  readonly history: readonly MachineWatchHistoryEntry[];
}

interface MachineEvent {
  readonly at: number;
  readonly type: string;
}

/** XState 6 reads an undefined transition result as not handled. */
const REFUSE = undefined;

/** Timer event type. Sensor names cannot contain `$`, so it never collides. */
const AFTER_EVENT = "$after";

interface EmittedAction {
  readonly at: number;
  readonly kind: "wake" | "notify";
  readonly state: string;
  readonly text: string;
  readonly type: "machine-watch.action";
}

const appendHistory = (
  history: readonly MachineWatchHistoryEntry[],
  entry: MachineWatchHistoryEntry
): readonly MachineWatchHistoryEntry[] =>
  [...history, entry].slice(-MACHINE_WATCH_LIMITS.historyEntries);

const enter = (
  context: MachineContext,
  state: string,
  at: number,
  via: MachineWatchVia
) => ({
  context: {
    enteredAt: at,
    history: appendHistory(context.history, { enteredAt: at, state, via }),
  },
  reenter: true,
  target: state,
});

interface Enqueue {
  readonly emit: (event: EmittedAction) => void;
}

/**
 * Build the XState 6 machine for a definition. Each transition re-enters its
 * target, so a self-transition reruns entry actions and restarts the timer.
 */
const buildMachine = (def: MachineWatchDef): AnyStateMachine => {
  const states: Record<string, unknown> = {};
  for (const [name, state] of Object.entries(def.states)) {
    const on: Record<string, unknown> = {};
    for (const [sensor, target] of Object.entries(state.on ?? {})) {
      on[sensor] = ({
        context,
        event,
      }: {
        context: MachineContext;
        event: MachineEvent;
      }) => enter(context, target, event.at, { kind: "sensor", sensor });
    }
    const { after } = state;
    if (after !== undefined) {
      on[AFTER_EVENT] = ({
        context,
        event,
      }: {
        context: MachineContext;
        event: MachineEvent;
      }) => {
        const dueAt = context.enteredAt + after.seconds * 1000;
        if (event.at < dueAt) return REFUSE;
        return enter(context, after.target, dueAt, { kind: "after" });
      };
    }
    const entry = state.entry ?? [];
    states[name] = {
      ...(state.final === true ? { type: "final" } : { on }),
      ...(entry.length > 0
        ? {
            entry: ({ context }: { context: MachineContext }, enq: Enqueue) => {
              for (const action of entry) {
                enq.emit({
                  at: context.enteredAt,
                  kind: "wake" in action ? "wake" : "notify",
                  state: name,
                  text: "wake" in action ? action.wake : action.notify,
                  type: "machine-watch.action",
                });
              }
            },
          }
        : {}),
    };
  }
  // SAFETY: the config is built from a parsed definition; XState's literal
  // typing cannot follow a runtime-shaped state map.
  return createMachine({
    context: ({ input }: { input: { readonly at: number } }) => ({
      enteredAt: input.at,
      history: [
        { enteredAt: input.at, state: def.initial, via: { kind: "initial" } },
      ],
    }),
    id: "machineWatch",
    initial: def.initial,
    states,
  } as never);
};

const machines = new WeakMap<MachineWatchDef, AnyStateMachine>();
const machineFor = (def: MachineWatchDef): AnyStateMachine => {
  const cached = machines.get(def);
  if (cached !== undefined) return cached;
  const machine = buildMachine(def);
  machines.set(def, machine);
  return machine;
};

const actionsFrom = (effects: readonly unknown[]): MachineWatchAction[] => {
  const actions: MachineWatchAction[] = [];
  for (const effect of effects) {
    const record = effect as {
      readonly event?: Partial<EmittedAction>;
      readonly kind?: string;
    };
    const event = record.event;
    if (
      record.kind === "emit" &&
      event?.type === "machine-watch.action" &&
      (event.kind === "wake" || event.kind === "notify") &&
      typeof event.text === "string" &&
      typeof event.state === "string" &&
      typeof event.at === "number"
    ) {
      actions.push({
        at: event.at,
        kind: event.kind,
        state: event.state,
        text: event.text,
      });
    }
  }
  return actions;
};

const timerDueAtOf = (
  def: MachineWatchDef,
  snapshot: MachineWatchSnapshot
): number | undefined => {
  const after = def.states[snapshot.state]?.after;
  return after === undefined
    ? undefined
    : snapshot.enteredAt + after.seconds * 1000;
};

const activeOf = (def: MachineWatchDef, state: string): readonly string[] =>
  Object.keys(def.states[state]?.on ?? {});

type XStateSnapshot = Parameters<typeof transition>[1];

const toSnapshot = (value: XStateSnapshot): MachineWatchSnapshot => {
  const context = value.context as MachineContext;
  return {
    enteredAt: context.enteredAt,
    history: context.history,
    state: String(value.value),
    version: 1,
  };
};

/**
 * Advance a machine watch to `now`. Pure: the same arguments give the same
 * result, and no sensor, timer or session is touched.
 *
 * - `snapshot === null` enters `def.initial` at `now` and runs its entry actions.
 * - Timers first: a state whose `after` deadline is at or before `now` moves at
 *   its deadline, and chained timers follow from there. The deadline passed
 *   before the sensors were read at `now`.
 * - Then each `fired` sensor applies in order. A sensor the current state does
 *   not listen to is ignored; a name missing from `def.sensors` throws.
 * - A final state ignores everything.
 */
export const step = (
  def: MachineWatchDef,
  snapshot: MachineWatchSnapshot | null,
  input: MachineWatchStepInput
): MachineWatchStep => {
  for (const name of input.fired) {
    if (!Object.hasOwn(def.sensors, name)) {
      throw new MachineWatchDefError(
        `machine watch fired: unknown sensor "${name}"`
      );
    }
  }
  const machine = machineFor(def);
  const actions: MachineWatchAction[] = [];
  let current: XStateSnapshot;
  if (snapshot === null) {
    const [initial, effects] = initialTransition(machine, { at: input.now });
    current = initial;
    actions.push(...actionsFrom(effects));
  } else {
    if (!Object.hasOwn(def.states, snapshot.state)) {
      throw new MachineWatchDefError(
        `machine watch snapshot: unknown state "${snapshot.state}"`
      );
    }
    current = machine.resolveState({
      context: { enteredAt: snapshot.enteredAt, history: snapshot.history },
      value: snapshot.state,
    });
  }
  const send = (event: MachineEvent): void => {
    const [next, effects] = transition(machine, current, event);
    current = next;
    actions.push(...actionsFrom(effects));
  };
  let timersCaughtUp = false;
  for (
    let fired = 0;
    fired < MACHINE_WATCH_LIMITS.maxTimerTransitionsPerStep;
    fired += 1
  ) {
    const dueAt = timerDueAtOf(def, toSnapshot(current));
    if (dueAt === undefined || dueAt > input.now) {
      timersCaughtUp = true;
      break;
    }
    send({ at: dueAt, type: AFTER_EVENT });
  }
  for (const name of timersCaughtUp ? input.fired : []) {
    if (def.states[toSnapshot(current).state]?.final === true) break;
    send({ at: input.now, type: name });
  }
  const next = toSnapshot(current);
  const done = def.states[next.state]?.final === true;
  const timerDueAt = done ? undefined : timerDueAtOf(def, next);
  return {
    actions,
    active: done ? [] : activeOf(def, next.state),
    done,
    snapshot: next,
    ...(timerDueAt === undefined ? {} : { timerDueAt }),
  };
};
