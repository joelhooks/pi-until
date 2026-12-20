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
            always: ({ context }) => {
              if (expired(context)) {
                return {
                  context: { facts: coalesceAtExpiry(context, now()) },
                  target: "#watch.expired",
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
