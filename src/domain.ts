import { Type } from "typebox";
import type { Static } from "typebox";

import { systemJitter } from "./jitter.ts";
import type { UntilJitter } from "./jitter.ts";
import { machineWatchDefSchema } from "./machine-watch.ts";

type DeepReadonly<Value> = Value extends readonly unknown[]
  ? readonly DeepReadonly<Value[number]>[]
  : Value extends object
    ? { readonly [Key in keyof Value]: DeepReadonly<Value[Key]> }
    : Value;

export const contextRefSchema = Type.Object(
  {
    label: Type.String({ minLength: 1, maxLength: 120 }),
    target: Type.String({ minLength: 1, maxLength: 2_048 }),
  },
  { additionalProperties: false }
);

export type ContextRef = DeepReadonly<Static<typeof contextRefSchema>>;

export const shellGateSchema = Type.Object(
  {
    checkTimeoutMs: Type.Number({ minimum: 1 }),
    command: Type.String({ minLength: 1 }),
    cwd: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false }
);

export type ShellGate = DeepReadonly<Static<typeof shellGateSchema>>;

const untilDefinitionSchema = Type.Object(
  {
    expiresAt: Type.Optional(Type.Number()),
    gate: shellGateSchema,
    intervalMs: Type.Number({ minimum: 1 }),
    /** Absent means jittered; watches saved before jitter existed resume jittered. */
    jitter: Type.Optional(Type.Boolean()),
    kind: Type.Literal("until"),
    label: Type.String({ minLength: 1 }),
    wake: Type.Union([Type.Literal("agent"), Type.Literal("notify")]),
  },
  { additionalProperties: false }
);

export const followUpSnapshotSchema = Type.Object(
  {
    capturedAt: Type.Number(),
    contextRefs: Type.Array(contextRefSchema, { maxItems: 16 }),
    instruction: Type.String({ minLength: 1, maxLength: 20_000 }),
    origin: Type.Object(
      {
        entryId: Type.Optional(Type.String()),
        sessionId: Type.String(),
      },
      { additionalProperties: false }
    ),
    quickRef: Type.String({ minLength: 1, maxLength: 500 }),
  },
  { additionalProperties: false }
);

export type FollowUpSnapshot = DeepReadonly<
  Static<typeof followUpSnapshotSchema>
>;

const recurringDefinitionSchema = Type.Object(
  {
    expiresAt: Type.Number(),
    first: Type.Union([Type.Literal("afterInterval"), Type.Literal("now")]),
    gate: Type.Optional(shellGateSchema),
    intervalMs: Type.Number({ minimum: 1 }),
    /** Absent means jittered; watches saved before jitter existed resume jittered. */
    jitter: Type.Optional(Type.Boolean()),
    kind: Type.Literal("recurring"),
    label: Type.String({ minLength: 1 }),
    snapshot: followUpSnapshotSchema,
  },
  { additionalProperties: false }
);

/**
 * A state machine over shell sensors. Every sensor shares one working
 * directory and per-check timeout. `intervalMs` is the shortest sensor
 * interval; it only feeds displays, since each sensor keeps its own cadence.
 */
const machineDefinitionSchema = Type.Object(
  {
    checkTimeoutMs: Type.Number({ minimum: 1 }),
    cwd: Type.String({ minLength: 1 }),
    expiresAt: Type.Optional(Type.Number()),
    intervalMs: Type.Number({ minimum: 1 }),
    kind: Type.Literal("machine"),
    label: Type.String({ minLength: 1 }),
    machine: machineWatchDefSchema,
  },
  { additionalProperties: false }
);

export const watchDefinitionSchema = Type.Union([
  untilDefinitionSchema,
  recurringDefinitionSchema,
  machineDefinitionSchema,
]);

export type WatchDefinition = DeepReadonly<
  Static<typeof watchDefinitionSchema>
>;
export type UntilDefinition = Extract<WatchDefinition, { kind: "until" }>;
export type RecurringDefinition = Extract<
  WatchDefinition,
  { kind: "recurring" }
>;
export type MachineDefinition = Extract<WatchDefinition, { kind: "machine" }>;

export const checkResultSchema = Type.Object(
  {
    code: Type.Number(),
    killed: Type.Boolean(),
  },
  { additionalProperties: false }
);

export type CheckResult = DeepReadonly<Static<typeof checkResultSchema>>;

export const watchFailureSchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("gate"),
      message: Type.String({ minLength: 1 }),
    },
    { additionalProperties: false }
  ),
  Type.Object(
    {
      kind: Type.Literal("delivery"),
      message: Type.String({ minLength: 1 }),
    },
    { additionalProperties: false }
  ),
  Type.Object(
    {
      kind: Type.Literal("machine"),
      message: Type.String({ minLength: 1 }),
    },
    { additionalProperties: false }
  ),
]);

export type WatchFailure = DeepReadonly<Static<typeof watchFailureSchema>>;

const machineViaSchema = Type.Union([
  Type.Object(
    { kind: Type.Literal("initial") },
    { additionalProperties: false }
  ),
  Type.Object(
    { kind: Type.Literal("sensor"), sensor: Type.String() },
    { additionalProperties: false }
  ),
  Type.Object({ kind: Type.Literal("after") }, { additionalProperties: false }),
]);

/** The step interpreter's JSON snapshot, as persisted in watch facts. */
const machineSnapshotSchema = Type.Object(
  {
    enteredAt: Type.Number(),
    history: Type.Array(
      Type.Object(
        {
          enteredAt: Type.Number(),
          state: Type.String(),
          via: machineViaSchema,
        },
        { additionalProperties: false }
      )
    ),
    state: Type.String(),
    version: Type.Literal(1),
  },
  { additionalProperties: false }
);

/**
 * Runtime facts of a machine watch. `sensorDueAt` holds one due time per
 * sensor the current state listens to; a resumed watch checks overdue
 * sensors at once.
 */
export const machineFactsSchema = Type.Object(
  {
    sensorDueAt: Type.Record(Type.String(), Type.Number()),
    snapshot: machineSnapshotSchema,
  },
  { additionalProperties: false }
);

export type MachineFacts = DeepReadonly<Static<typeof machineFactsSchema>>;

export const watchFactsSchema = Type.Object(
  {
    attempts: Type.Number({ minimum: 0 }),
    deliveries: Type.Number({ minimum: 0 }),
    deliveryPending: Type.Boolean(),
    failure: Type.Optional(watchFailureSchema),
    finishedAt: Type.Optional(Type.Number()),
    id: Type.String({ minLength: 1 }),
    lastCheckedAt: Type.Optional(Type.Number()),
    lastResult: Type.Optional(checkResultSchema),
    /** Present only on machine watches, after their first step. */
    machine: Type.Optional(machineFactsSchema),
    missedTicks: Type.Number({ minimum: 0 }),
    nextDueAt: Type.Number(),
    reloads: Type.Number({ minimum: 0 }),
    startedAt: Type.Number(),
  },
  { additionalProperties: false }
);

export type WatchFacts = DeepReadonly<Static<typeof watchFactsSchema>>;

export interface WatchActorInput {
  readonly definition: WatchDefinition;
  readonly facts: WatchFacts;
}

export type WatchContext = WatchActorInput;

/** The single shell gate of an until or recurring watch. Machine sensors are not gates. */
export const gateOf = (definition: WatchDefinition): ShellGate | undefined =>
  definition.kind === "machine" ? undefined : definition.gate;

/** Machine watches route each entry action on its own; the receipt reports agent. */
export const wakeOf = (definition: WatchDefinition): "agent" | "notify" =>
  definition.kind === "until" ? definition.wake : "agent";

/**
 * The text telemetry hashes for a watch. Machine watches hash their sensor
 * conditions in definition order, so the hash groups identical machines.
 */
export const conditionTextOf = (definition: WatchDefinition): string =>
  definition.kind === "machine"
    ? Object.entries(definition.machine.sensors)
        .map(([name, sensor]) => `${name}\u0000${sensor.condition}`)
        .join("\u0001")
    : (definition.gate?.command ?? "");

export const expiresAtOf = (definition: WatchDefinition): number | undefined =>
  definition.expiresAt;

/** A recurring watch's stable phase: up to this share of its interval. */
export const PHASE_SHARE = 0.2;
/** Each due time moves by up to this share of the interval either way. */
export const TICK_JITTER_SHARE = 0.1;

/** Machine watches never jitter: their sensors and timers keep exact times. */
const jittered = (definition: WatchDefinition): boolean =>
  definition.kind !== "machine" && definition.jitter !== false;

/** Stable per-watch offset in [0, 20%) of the interval, from the watch id. */
export const phaseOffsetMs = (
  definition: WatchDefinition,
  id: string,
  jitter: UntilJitter = systemJitter
): number =>
  jittered(definition)
    ? Math.floor(
        jitter.unit(`phase:${id}`) * PHASE_SHARE * definition.intervalMs
      )
    : 0;

/** The first cadence anchor. Immediate starts and `until` checks run at once. */
export const firstDueAt = (
  definition: WatchDefinition,
  id: string,
  startedAt: number,
  jitter: UntilJitter = systemJitter
): number =>
  definition.kind !== "recurring" || definition.first === "now"
    ? startedAt
    : startedAt + definition.intervalMs + phaseOffsetMs(definition, id, jitter);

/**
 * When the watch actually runs next. `facts.nextDueAt` stays the un-jittered
 * anchor, so cadence and missed-tick math never drift; jitter of up to ±10% of
 * the interval sits on top of each anchor. The first anchor runs exactly.
 */
export const dueAt = (
  definition: WatchDefinition,
  facts: WatchFacts,
  jitter: UntilJitter = systemJitter
): number => {
  if (!jittered(definition)) return facts.nextDueAt;
  if (
    facts.nextDueAt ===
    firstDueAt(definition, facts.id, facts.startedAt, jitter)
  ) {
    return facts.nextDueAt;
  }
  const unit = jitter.unit(`tick:${facts.id}:${facts.nextDueAt}`);
  return (
    facts.nextDueAt +
    Math.round((unit * 2 - 1) * TICK_JITTER_SHARE * definition.intervalMs)
  );
};

export const initialFacts = (
  definition: WatchDefinition,
  id: string,
  startedAt: number,
  jitter: UntilJitter = systemJitter
): WatchFacts => ({
  attempts: 0,
  deliveries: 0,
  deliveryPending: false,
  id,
  missedTicks: 0,
  nextDueAt: firstDueAt(definition, id, startedAt, jitter),
  reloads: 0,
  startedAt,
});

const ticksDueThrough = (
  nextDueAt: number,
  intervalMs: number,
  now: number
): number =>
  nextDueAt > now ? 0 : Math.floor((now - nextDueAt) / intervalMs) + 1;

/** Consume the current recurring tick and coalesce any later ticks already due. */
export const advanceAfterTick = (
  facts: WatchFacts,
  intervalMs: number,
  now: number
): WatchFacts => {
  const next = facts.nextDueAt + intervalMs;
  const missed = ticksDueThrough(next, intervalMs, now);
  return {
    ...facts,
    missedTicks: facts.missedTicks + missed,
    nextDueAt: next + missed * intervalMs,
  };
};

/** Coalesce ticks that became due while a delivered follow-up was running. */
export const coalescePastDue = (
  facts: WatchFacts,
  intervalMs: number,
  now: number
): WatchFacts => {
  const missed = ticksDueThrough(facts.nextDueAt, intervalMs, now);
  return missed === 0
    ? facts
    : {
        ...facts,
        missedTicks: facts.missedTicks + missed,
        nextDueAt: facts.nextDueAt + missed * intervalMs,
      };
};
