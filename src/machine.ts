import { createAsyncLogic, createCallbackLogic, setup, types } from "xstate";

import { systemClock } from "./clock.ts";
import type { UntilClock } from "./clock.ts";
import {
  advanceAfterTick,
  coalescePastDue,
  dueAt,
  expiresAtOf,
  gateOf,
} from "./domain.ts";
import type {
  CheckResult,
  ShellGate,
  WatchActorInput,
  WatchContext,
  WatchFacts,
  WatchFailure,
} from "./domain.ts";
import { systemJitter } from "./jitter.ts";
import type { UntilJitter } from "./jitter.ts";
import { advanceMachine, dueSensors, needsAdvance } from "./machine-sensing.ts";
import type {
  MachineAction,
  MachineSensorCheck,
  MachineTick,
} from "./machine-sensing.ts";

/** Emitted for each entry action of a state a machine watch enters. */
export interface MachineActionEmitted {
  readonly action: MachineAction;
  readonly type: "machine.action";
  readonly watchId: string;
}

export interface SensorResults {
  readonly checked: readonly string[];
  readonly fired: readonly string[];
  readonly last?: CheckResult;
}

export interface UntilCheckInput {
  readonly command: string;
  readonly cwd: string;
  readonly checkTimeoutMs: number;
}

export type UntilCheckResult = CheckResult;

export type WatchEvent =
  | { readonly type: "CANCEL" }
  | { readonly type: "COMPLETE" }
  | { readonly at: number; readonly type: "DELIVERY_STARTED" }
  | { readonly at: number; readonly type: "DELIVERY_SETTLED" }
  | { readonly failure: WatchFailure; readonly type: "DELIVERY_FAILED" }
  | { readonly at: number; readonly type: "DELIVERY_SKIPPED" }
  | { readonly at: number; readonly type: "EXPIRE" };

export type WatchTerminalState =
  | "satisfied"
  | "completed"
  | "expired"
  | "cancelled"
  | "failed";

export type RunUntilCheck = (
  input: UntilCheckInput,
  signal: AbortSignal
) => Promise<UntilCheckResult>;

const passed = (result: UntilCheckResult): boolean =>
  result.code === 0 && !result.killed;

const withCheckResult = (
  facts: WatchFacts,
  result: UntilCheckResult,
  checkedAt: number
): WatchFacts => ({
  ...facts,
  lastCheckedAt: checkedAt,
  lastResult: result,
});

const afterNoMatch = (
  context: WatchContext,
  result: UntilCheckResult,
  checkedAt: number
): WatchFacts => {
  const checked = {
    ...withCheckResult(context.facts, result, checkedAt),
    deliveryPending: false,
  };
  return context.definition.kind === "until"
    ? {
        ...checked,
        nextDueAt: checkedAt + context.definition.intervalMs,
      }
    : advanceAfterTick(checked, context.definition.intervalMs, checkedAt);
};

const afterDeliveryRequested = (
  context: WatchContext,
  requestedAt: number,
  result?: UntilCheckResult
): WatchFacts => {
  const checked =
    result === undefined
      ? context.facts
      : withCheckResult(context.facts, result, requestedAt);
  return advanceAfterTick(
    {
      ...checked,
      deliveries: checked.deliveries + 1,
      deliveryPending: false,
    },
    context.definition.intervalMs,
    requestedAt
  );
};

const coalesceAtExpiry = (context: WatchContext, at: number): WatchFacts =>
  context.definition.kind === "recurring"
    ? coalescePastDue(context.facts, context.definition.intervalMs, at)
    : context.facts;

/** XState 6 reads an undefined result as no change; on a transition it also means not handled. */
const REFUSE = undefined;

const failureMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

interface EmitActions {
  readonly emit: (event: MachineActionEmitted) => void;
}

/** Emit a tick's entry actions; the host routes wake and notify. */
const emitTick = (enq: EmitActions, id: string, tick: MachineTick): void => {
  for (const action of tick.actions) {
    enq.emit({ action, type: "machine.action", watchId: id });
  }
};

/**
 * XState 6: transitions are functions that return a target and a shallow
 * context patch, or undefined to refuse. Guards are plain conditions inside
 * them, and there are no action creators.
 */
export function createWatchMachine(
  runCheck: RunUntilCheck,
  clock: UntilClock = systemClock,
  jitter: UntilJitter = systemJitter
) {
  const now = () => clock.now();
  const due = (context: WatchContext) =>
    dueAt(context.definition, context.facts, jitter);
  const finish = ({ context }: { readonly context: WatchContext }) => ({
    context: {
      facts: {
        ...context.facts,
        finishedAt: context.facts.finishedAt ?? now(),
      },
    },
  });
  const expired = (context: WatchContext): boolean => {
    const expiresAt = expiresAtOf(context.definition);
    return expiresAt !== undefined && expiresAt <= now();
  };
  return setup({
    actors: {
      checkCondition: createAsyncLogic<UntilCheckResult, ShellGate>({
        run: async ({ input, signal }) => runCheck(input, signal),
      }),
      // Each due sensor runs once per tick, so one sensor never overlaps itself.
      checkSensors: createAsyncLogic<
        SensorResults,
        { readonly sensors: readonly MachineSensorCheck[] }
      >({
        run: async ({ input, signal }) => {
          const results = await Promise.all(
            input.sensors.map(async (sensor) => ({
              name: sensor.name,
              result: await runCheck(sensor.gate, signal),
            }))
          );
          return {
            checked: results.map((item) => item.name),
            fired: results
              .filter((item) => passed(item.result))
              .map((item) => item.name),
            last: results.at(-1)?.result,
          };
        },
      }),
      expiryTimer: createCallbackLogic<
        WatchEvent,
        { readonly expiresAt?: number }
      >(({ input, sendBack }) => {
        const expiresAt = input.expiresAt;
        const timer =
          expiresAt === undefined
            ? undefined
            : clock.setTimeout(
                () => sendBack({ at: expiresAt, type: "EXPIRE" }),
                Math.max(0, expiresAt - now())
              );
        return () => {
          if (timer !== undefined) clock.clearTimeout(timer);
        };
      }),
    },
    delays: {
      untilDue: ({ context }: { readonly context: WatchContext }) =>
        Math.max(0, due(context) - now()),
    },
    schemas: {
      context: types<WatchContext>(),
      emitted: {
        "machine.action": types<MachineActionEmitted>(),
      },
      events: {
        CANCEL: types<object>(),
        COMPLETE: types<object>(),
        DELIVERY_FAILED: types<{ readonly failure: WatchFailure }>(),
        DELIVERY_SETTLED: types<{ readonly at: number }>(),
        DELIVERY_SKIPPED: types<{ readonly at: number }>(),
        DELIVERY_STARTED: types<{ readonly at: number }>(),
        EXPIRE: types<{ readonly at: number }>(),
      },
      input: types<WatchActorInput>(),
    },
  }).createMachine({
    context: ({ input }) => input,
    id: "watch",
    initial: "active",
    states: {
      active: {
        initial: "routing",
        invoke: {
          id: "expiryTimer",
          input: ({ context }) => ({
            expiresAt: expiresAtOf(context.definition),
          }),
          src: "expiryTimer",
        },
        on: {
          CANCEL: { target: "cancelled" },
          COMPLETE: ({ context }) => {
            if (context.definition.kind !== "recurring") return REFUSE;
            return { target: "completed" };
          },
          DELIVERY_FAILED: ({ context, event }) => ({
            context: { facts: { ...context.facts, failure: event.failure } },
            target: "failed",
          }),
          EXPIRE: ({ context, event }) => ({
            context: { facts: coalesceAtExpiry(context, event.at) },
            target: "expired",
          }),
        },
        states: {
          awaitingSettlement: {
            on: {
              DELIVERY_SETTLED: ({ context, event }) => ({
                context: {
                  facts:
                    context.definition.kind === "recurring"
                      ? coalescePastDue(
                          context.facts,
                          context.definition.intervalMs,
                          event.at
                        )
                      : context.facts,
                },
                target: "routing",
              }),
            },
          },
          checking: {
            entry: ({ context }) => ({
              context: {
                facts: {
                  ...context.facts,
                  attempts: context.facts.attempts + 1,
                },
              },
            }),
            invoke: {
              id: "checkCondition",
              input: ({ context }) => {
                const gate = gateOf(context.definition);
                if (gate === undefined) {
                  throw new Error("checking requires a shell gate");
                }
                return gate;
              },
              onDone: ({ context, event }) => {
                const result = event.output;
                const checkedAt = now();
                if (context.definition.kind === "until" && passed(result)) {
                  return {
                    context: {
                      facts: withCheckResult(context.facts, result, checkedAt),
                    },
                    target: "#watch.satisfied",
                  };
                }
                if (context.definition.kind === "recurring" && passed(result)) {
                  return {
                    context: {
                      facts: {
                        ...withCheckResult(context.facts, result, checkedAt),
                        deliveryPending: true,
                      },
                    },
                    target: "duePending",
                  };
                }
                return {
                  context: { facts: afterNoMatch(context, result, checkedAt) },
                  target: "routing",
                };
              },
              onError: ({ context, event }) => ({
                context: {
                  facts: {
                    ...context.facts,
                    failure: {
                      kind: "gate" as const,
                      message: failureMessage(event.error),
                    },
                  },
                },
                target: "#watch.failed",
              }),
              src: "checkCondition",
            },
          },
          sensing: {
            entry: ({ context }) => ({
              context: {
                facts: {
                  ...context.facts,
                  attempts: context.facts.attempts + 1,
                },
              },
            }),
            invoke: {
              id: "checkSensors",
              input: ({ context }) => {
                if (context.definition.kind !== "machine") {
                  throw new Error("sensing requires a machine watch");
                }
                return {
                  sensors: dueSensors(context.definition, context.facts, now()),
                };
              },
              onDone: ({ context, event }, enq) => {
                const { definition } = context;
                if (definition.kind !== "machine") return REFUSE;
                const checkedAt = now();
                const { checked, fired, last } = event.output;
                const facts = {
                  ...context.facts,
                  lastCheckedAt: checkedAt,
                  ...(last === undefined ? {} : { lastResult: last }),
                };
                let tick: MachineTick;
                try {
                  tick = advanceMachine(
                    definition,
                    facts,
                    checkedAt,
                    fired,
                    checked
                  );
                } catch (error) {
                  return {
                    context: {
                      facts: {
                        ...facts,
                        failure: {
                          kind: "machine" as const,
                          message: failureMessage(error),
                        },
                      },
                    },
                    target: "#watch.failed",
                  };
                }
                emitTick(enq, facts.id, tick);
                return {
                  context: { facts: tick.facts },
                  target: tick.done ? "#watch.completed" : "routing",
                };
              },
              onError: ({ context, event }) => ({
                context: {
                  facts: {
                    ...context.facts,
                    failure: {
                      kind: "gate" as const,
                      message: failureMessage(event.error),
                    },
                  },
                },
                target: "#watch.failed",
              }),
              src: "checkSensors",
            },
          },
          duePending: {
            on: {
              DELIVERY_STARTED: ({ context, event }) => ({
                context: { facts: afterDeliveryRequested(context, event.at) },
                target: "awaitingSettlement",
              }),
              // A recurring tick Pi never started counts as missed; the cadence goes on.
              DELIVERY_SKIPPED: ({ context, event }) => ({
                context: {
                  facts:
                    context.definition.kind === "recurring"
                      ? advanceAfterTick(
                          {
                            ...context.facts,
                            deliveryPending: false,
                            missedTicks: context.facts.missedTicks + 1,
                          },
                          context.definition.intervalMs,
                          event.at
                        )
                      : context.facts,
                },
                target: "routing",
              }),
            },
          },
          routing: {
            always: ({ context }, enq) => {
              if (expired(context)) {
                return {
                  context: { facts: coalesceAtExpiry(context, now()) },
                  target: "#watch.expired",
                };
              }
              const { definition } = context;
              if (definition.kind === "machine") {
                const at = now();
                let { facts } = context;
                if (needsAdvance(definition, facts, at)) {
                  let tick: MachineTick;
                  try {
                    tick = advanceMachine(definition, facts, at);
                  } catch (error) {
                    return {
                      context: {
                        facts: {
                          ...facts,
                          failure: {
                            kind: "machine" as const,
                            message: failureMessage(error),
                          },
                        },
                      },
                      target: "#watch.failed",
                    };
                  }
                  emitTick(enq, facts.id, tick);
                  ({ facts } = tick);
                  if (tick.done) {
                    return { context: { facts }, target: "#watch.completed" };
                  }
                }
                return {
                  context: { facts },
                  target:
                    dueSensors(definition, facts, at).length > 0
                      ? "sensing"
                      : "waiting",
                };
              }
              if (context.facts.deliveryPending) {
                return { target: "duePending" };
              }
              const gate = gateOf(context.definition);
              const isDue = due(context) <= now();
              if (gate !== undefined && isDue) return { target: "checking" };
              if (
                context.definition.kind === "recurring" &&
                gate === undefined &&
                isDue
              ) {
                return {
                  context: {
                    facts: { ...context.facts, deliveryPending: true },
                  },
                  target: "duePending",
                };
              }
              return { target: "waiting" };
            },
          },
          waiting: {
            after: { untilDue: { target: "routing" } },
          },
        },
      },
      cancelled: { entry: finish, type: "final" },
      completed: { entry: finish, type: "final" },
      expired: { entry: finish, type: "final" },
      failed: { entry: finish, type: "final" },
      satisfied: { entry: finish, type: "final" },
    },
  });
}
