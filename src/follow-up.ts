import { setup, types } from "xstate";

interface FollowUpRequestBase {
  readonly dedupeKey: string;
  readonly id: string;
  /** Set when the first dispatch was lost and this is the one retry. */
  readonly retried?: boolean;
  readonly watchId: string;
}

export type FollowUpRequest =
  | (FollowUpRequestBase & {
      readonly dispatchedAt?: number;
      readonly kind: "recurring";
    })
  | (FollowUpRequestBase & {
      readonly content: string;
      readonly customType: string;
      readonly details: unknown;
      readonly kind: "terminal";
    });

export interface FollowUpMachineInput {
  readonly sessionBusy: boolean;
}

export interface FollowUpContext {
  readonly active?: FollowUpRequest;
  /** Pi is compacting the session. Only the idle states hold on it. */
  readonly compacting: boolean;
  readonly queue: readonly FollowUpRequest[];
  readonly sessionBusy: boolean;
}

export type FollowUpEvent =
  | { readonly request: FollowUpRequest; readonly type: "ENQUEUE" }
  | { readonly dedupeKey: string; readonly type: "DROP" }
  | { readonly id: string; readonly type: "DISPATCH_FAILED" }
  | { readonly id: string; readonly type: "MESSAGE_STARTED" }
  | { readonly type: "COMPACTION_STARTED" }
  | { readonly type: "COMPACTION_ENDED" }
  | { readonly type: "SESSION_BUSY" }
  | { readonly type: "SESSION_SETTLED" };

export interface FollowUpPorts {
  readonly compactionGraceMs?: number;
  readonly dispatch: (request: FollowUpRequest) => void;
  readonly dispatchAckMs?: number;
  readonly failed?: (request: FollowUpRequest) => void;
  readonly isLive?: (request: FollowUpRequest) => boolean;
  /** A dispatched follow-up never started; `retrying` says whether it goes again. */
  readonly lost?: (request: FollowUpRequest, retrying: boolean) => void;
  readonly now?: () => number;
  readonly settled: (request: FollowUpRequest) => void;
  /** A recurring tick lost twice: skip it and keep the cadence. */
  readonly skipped?: (request: FollowUpRequest) => void;
  readonly started: (request: FollowUpRequest) => void;
  readonly unacknowledged?: (request: FollowUpRequest) => void;
  readonly uncertainMaxMs?: number;
}

const DEFAULT_DISPATCH_ACK_MS = 5_000;
/**
 * Pi starts an accepted follow-up before the run that holds it settles. So a
 * session that settles while a dispatch is still unacknowledged has dropped
 * it, for example when the dispatch raced a compaction. An idle session may
 * never settle again, so an unacknowledged dispatch on an idle session is
 * also treated as lost after this long.
 */
const DEFAULT_UNCERTAIN_MAX_MS = 120_000;
/**
 * After compaction outside an agent run, Pi usually starts the prompt that
 * waited behind it: a queued operator message, or the prompt whose
 * pre-flight check compacted after an aborted run. The grace window lets
 * that run claim the session before a held wake starts its own.
 */
const DEFAULT_COMPACTION_GRACE_MS = 5_000;

const contains = (
  context: FollowUpContext,
  request: FollowUpRequest
): boolean =>
  context.active?.dedupeKey === request.dedupeKey ||
  context.queue.some((item) => item.dedupeKey === request.dedupeKey);

interface FollowUpArgs {
  readonly context: FollowUpContext;
}

type FollowUpEnqueue = (effect: () => void) => void;

const withQueued = (
  context: FollowUpContext,
  request: FollowUpRequest
): readonly FollowUpRequest[] =>
  contains(context, request) ? context.queue : [...context.queue, request];

/** XState 6 reads an undefined result as no change; on a transition it also means not handled. */
const REFUSE = undefined;

const matchesActive = (context: FollowUpContext, id: string): boolean =>
  context.active?.id === id;

// One retry at the head of the queue, then give up loudly. The retry
// keeps its request id. A late MESSAGE_STARTED for the lost copy can't
// match it, because Pi starts a queued follow-up before the run holding
// it settles, and only a settle (or the idle cap) declares it lost.
const requeueLost = (
  context: FollowUpContext
): Pick<FollowUpContext, "active" | "queue"> => {
  const { active } = context;
  if (active === undefined || active.retried === true) {
    return { active: undefined, queue: context.queue };
  }
  return {
    active: undefined,
    queue: [{ ...active, retried: true }, ...context.queue],
  };
};

const markSessionBusy = () => ({ context: { sessionBusy: true } });

const settleIdle = () => ({
  context: { compacting: false, sessionBusy: false },
  target: "routing" as const,
});

/**
 * XState 6: every transition is a function that returns a target and a
 * shallow context patch, or undefined to refuse. Port calls are queued with
 * `enq` against the values this transition read, so a later patch never
 * changes what a port receives.
 */
export const createFollowUpMachine = (ports: FollowUpPorts) => {
  const reportLost = (active: FollowUpRequest | undefined) => {
    if (active === undefined) return;
    const retrying = active.retried !== true;
    ports.lost?.(active, retrying);
    if (retrying) return;
    // A one-shot result has nowhere else to go, so its loss is a failure.
    // A recurring tick is skipped: failing it would end the whole watch.
    if (active.kind === "recurring") ports.skipped?.(active);
    else ports.failed?.(active);
  };
  const lostToRouting = (
    { context }: FollowUpArgs,
    enq: FollowUpEnqueue,
    idle: boolean
  ) => {
    const { active } = context;
    enq(() => reportLost(active));
    return {
      context: {
        ...requeueLost(context),
        ...(idle ? { compacting: false, sessionBusy: false } : {}),
      },
      target: "routing" as const,
    };
  };
  const enqueue = ({
    context,
    event,
  }: FollowUpArgs & {
    readonly event: { readonly request: FollowUpRequest };
  }) => ({
    context: { queue: withQueued(context, event.request) },
  });
  const failActive = (
    {
      context,
      event,
    }: FollowUpArgs & { readonly event: { readonly id: string } },
    enq: FollowUpEnqueue
  ) => {
    const { active } = context;
    if (active === undefined || !matchesActive(context, event.id)) {
      return REFUSE;
    }
    enq(() => ports.failed?.(active));
    return { context: { active: undefined }, target: "routing" as const };
  };
  const startActive = (
    {
      context,
      event,
    }: FollowUpArgs & { readonly event: { readonly id: string } },
    enq: FollowUpEnqueue
  ) => {
    const { active } = context;
    if (active === undefined || !matchesActive(context, event.id)) {
      return REFUSE;
    }
    enq(() => ports.started(active));
    return { target: "awaitingSettlement" as const };
  };

  return setup({
    delays: {
      compactionGrace: ports.compactionGraceMs ?? DEFAULT_COMPACTION_GRACE_MS,
      dispatchAck: ports.dispatchAckMs ?? DEFAULT_DISPATCH_ACK_MS,
      uncertainMax: ports.uncertainMaxMs ?? DEFAULT_UNCERTAIN_MAX_MS,
    },
    schemas: {
      context: types<FollowUpContext>(),
      events: {
        COMPACTION_ENDED: types<object>(),
        COMPACTION_STARTED: types<object>(),
        DISPATCH_FAILED: types<{ readonly id: string }>(),
        DROP: types<{ readonly dedupeKey: string }>(),
        ENQUEUE: types<{ readonly request: FollowUpRequest }>(),
        MESSAGE_STARTED: types<{ readonly id: string }>(),
        SESSION_BUSY: types<object>(),
        SESSION_SETTLED: types<object>(),
      },
      input: types<FollowUpMachineInput>(),
    },
  }).createMachine({
    context: ({ input }) => ({
      compacting: false,
      queue: [],
      sessionBusy: input.sessionBusy,
    }),
    id: "sessionFollowUps",
    initial: "routing",
    on: {
      // An agent run owns the session through its own compaction, so outside
      // the idle states compaction is only a fact for the next routing pass.
      COMPACTION_ENDED: () => ({ context: { compacting: false } }),
      COMPACTION_STARTED: () => ({ context: { compacting: true } }),
      DROP: ({ context, event }) => ({
        context: {
          queue: context.queue.filter(
            (request) => request.dedupeKey !== event.dedupeKey
          ),
        },
      }),
    },
    states: {
      awaitingSettlement: {
        on: {
          ENQUEUE: enqueue,
          SESSION_BUSY: markSessionBusy,
          SESSION_SETTLED: ({ context }, enq) => {
            const { active } = context;
            if (active !== undefined) enq(() => ports.settled(active));
            return {
              context: {
                active: undefined,
                compacting: false,
                sessionBusy: false,
              },
              target: "routing",
            };
          },
        },
      },
      awaitingStart: {
        after: {
          dispatchAck: ({ context }, enq) => {
            const { active } = context;
            if (active !== undefined) {
              enq(() => ports.unacknowledged?.(active));
            }
            return { target: "startUncertain" };
          },
        },
        entry: ({ context }, enq) => {
          const { active } = context;
          if (active === undefined) return REFUSE;
          const dispatched =
            active.kind === "recurring" && ports.now !== undefined
              ? { ...active, dispatchedAt: ports.now() }
              : active;
          enq(() => ports.dispatch(dispatched));
          if (dispatched === active) return REFUSE;
          return { context: { active: dispatched } };
        },
        on: {
          DISPATCH_FAILED: failActive,
          ENQUEUE: enqueue,
          MESSAGE_STARTED: startActive,
          SESSION_BUSY: markSessionBusy,
        },
      },
      startUncertain: {
        // The cap fires once. If the session is busy then, its run will
        // settle (every run emits agent_settled), and SESSION_SETTLED below
        // decides. Don't turn this into a polling loop.
        after: {
          uncertainMax: (args, enq) => {
            if (args.context.sessionBusy) return REFUSE;
            return lostToRouting(args, enq, false);
          },
        },
        on: {
          DISPATCH_FAILED: failActive,
          ENQUEUE: enqueue,
          MESSAGE_STARTED: startActive,
          SESSION_BUSY: markSessionBusy,
          SESSION_SETTLED: (args, enq) => lostToRouting(args, enq, true),
        },
      },
      compacting: {
        on: {
          COMPACTION_ENDED: () => ({
            context: { compacting: false },
            target: "compactionGrace",
          }),
          ENQUEUE: enqueue,
          SESSION_BUSY: () => ({
            context: { sessionBusy: true },
            target: "busy",
          }),
          // Pi settles only after compaction finishes; a missed end event
          // must not strand the queue.
          SESSION_SETTLED: settleIdle,
        },
      },
      compactionGrace: {
        after: {
          compactionGrace: { target: "routing" },
        },
        on: {
          COMPACTION_STARTED: () => ({
            context: { compacting: true },
            target: "compacting",
          }),
          ENQUEUE: enqueue,
          SESSION_BUSY: () => ({
            context: { sessionBusy: true },
            target: "busy",
          }),
          SESSION_SETTLED: settleIdle,
        },
      },
      busy: {
        on: {
          ENQUEUE: enqueue,
          SESSION_SETTLED: settleIdle,
        },
      },
      routing: {
        always: ({ context }) => {
          const [head, ...rest] = context.queue;
          if (head !== undefined && !(ports.isLive?.(head) ?? true)) {
            return { context: { queue: rest }, target: "routing" };
          }
          if (context.sessionBusy) return { target: "busy" };
          if (context.compacting) return { target: "compacting" };
          if (head !== undefined) {
            return {
              context: { active: head, queue: rest },
              target: "awaitingStart",
            };
          }
          return { target: "ready" };
        },
      },
      ready: {
        on: {
          COMPACTION_STARTED: () => ({
            context: { compacting: true },
            target: "compacting",
          }),
          ENQUEUE: (args) => ({ ...enqueue(args), target: "routing" }),
          SESSION_BUSY: () => ({
            context: { sessionBusy: true },
            target: "busy",
          }),
        },
      },
    },
  });
};

/**
 * Version 1 request from another extension to share this session's arbiter.
 * The caller learns the outcome only through `accept()`: a synchronous call
 * means the request is queued here and the caller must not deliver it itself.
 */
export interface ExternalFollowUpRequest {
  readonly accept: () => void;
  readonly content: string;
  readonly customType: string;
  readonly details: unknown;
  readonly id: string;
  readonly source: string;
}

const nonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

export const parseExternalFollowUpRequest = (
  value: unknown
): ExternalFollowUpRequest | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (
    record.version !== 1 ||
    typeof record.accept !== "function" ||
    !nonEmptyString(record.content) ||
    !nonEmptyString(record.customType) ||
    !nonEmptyString(record.id) ||
    !nonEmptyString(record.source)
  ) {
    return undefined;
  }
  const accept = record.accept as () => void;
  return {
    accept: () => accept(),
    content: record.content,
    customType: record.customType,
    details: record.details,
    id: record.id,
    source: record.source,
  };
};
