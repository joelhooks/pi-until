import { setup, types } from "xstate";

import { wakesThatFit } from "./wake-message.ts";

interface FollowUpRequestBase {
  readonly dedupeKey: string;
  readonly id: string;
  /** Set when the first dispatch was lost and this is the one retry. */
  readonly retried?: boolean;
  readonly watchId: string;
}

export type RecurringFollowUp = FollowUpRequestBase & {
  readonly dispatchedAt?: number;
  readonly kind: "recurring";
};

export type TerminalFollowUp = FollowUpRequestBase & {
  readonly content: string;
  readonly customType: string;
  readonly details: unknown;
  readonly kind: "terminal";
};

export type FollowUpRequest = RecurringFollowUp | TerminalFollowUp;

/**
 * What one Pi message carries: a request, plus the other finished-watch wakes
 * that go in the same message. Pi knows the message by the first request's id.
 */
export type ActiveFollowUp =
  | RecurringFollowUp
  | (TerminalFollowUp & {
      readonly dispatchedAt?: number;
      /** Dedupe keys the agent read with status or cancel after dispatch. */
      readonly read?: readonly string[];
      readonly riders?: readonly TerminalFollowUp[];
    });

/** A wake pi-until wrote itself, not one another extension handed over. */
export const isOwnWake = (
  request: FollowUpRequest
): request is TerminalFollowUp =>
  request.kind === "terminal" && request.dedupeKey.startsWith("terminal:");

/** Every request in the active message, in order, as it was queued. */
export const membersOf = (
  active: ActiveFollowUp | undefined
): readonly FollowUpRequest[] => {
  if (active === undefined) return [];
  if (active.kind === "recurring") return [active];
  const { dispatchedAt: _at, read: _read, riders = [], ...first } = active;
  return [first, ...riders];
};

/** Members still worth sending if Pi never starts the active message. */
export const unreadMembersOf = (
  active: ActiveFollowUp | undefined
): readonly FollowUpRequest[] => {
  const read = active?.kind === "terminal" ? (active.read ?? []) : [];
  return membersOf(active).filter(
    (request) => !read.includes(request.dedupeKey)
  );
};

export interface FollowUpMachineInput {
  readonly sessionBusy: boolean;
  /** Sent before a reload and not started yet; Pi may still start it. */
  readonly unstarted?: ActiveFollowUp;
}

export interface FollowUpContext {
  readonly active?: ActiveFollowUp;
  /** Pi is compacting the session. Only the idle states hold on it. */
  readonly compacting: boolean;
  readonly queue: readonly FollowUpRequest[];
  readonly sessionBusy: boolean;
}

export type FollowUpEvent =
  | {
      readonly request: FollowUpRequest;
      /** Requests that came with it, queued in one step so they can go together. */
      readonly rest?: readonly FollowUpRequest[];
      readonly type: "ENQUEUE";
    }
  | { readonly dedupeKey: string; readonly type: "DROP" }
  | { readonly id: string; readonly type: "DISPATCH_FAILED" }
  | { readonly id: string; readonly type: "MESSAGE_STARTED" }
  | { readonly type: "COMPACTION_STARTED" }
  | { readonly type: "COMPACTION_ENDED" }
  | { readonly type: "SESSION_BUSY" }
  | { readonly type: "SESSION_SETTLED" };

export interface FollowUpPorts {
  readonly compactionGraceMs?: number;
  readonly dispatch: (active: ActiveFollowUp) => void;
  readonly dispatchAckMs?: number;
  readonly failed?: (active: ActiveFollowUp) => void;
  readonly isLive?: (request: FollowUpRequest) => boolean;
  /** A dispatched follow-up never started; `retrying` says whether it goes again. */
  readonly lost?: (active: ActiveFollowUp, retrying: boolean) => void;
  readonly now?: () => number;
  readonly settled: (active: ActiveFollowUp) => void;
  /** A recurring tick lost twice: skip it and keep the cadence. */
  readonly skipped?: (request: FollowUpRequest) => void;
  readonly started: (active: ActiveFollowUp) => void;
  readonly unacknowledged?: (active: ActiveFollowUp) => void;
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
  [...membersOf(context.active), ...context.queue].some(
    (item) => item.dedupeKey === request.dedupeKey
  );

interface FollowUpArgs {
  readonly context: FollowUpContext;
}

type FollowUpEnqueue = (effect: () => void) => void;

const withQueued = (
  context: FollowUpContext,
  requests: readonly FollowUpRequest[]
): readonly FollowUpRequest[] => {
  const queue = [...context.queue];
  for (const request of requests)
    if (!contains({ ...context, queue }, request)) queue.push(request);
  return queue;
};

/** XState 6 reads an undefined result as no change; on a transition it also means not handled. */
const REFUSE = undefined;

const matchesActive = (context: FollowUpContext, id: string): boolean =>
  context.active?.id === id;

/** One Pi message for these requests; only finished-watch wakes ride along. */
export const bundle = (
  requests: readonly FollowUpRequest[]
): ActiveFollowUp | undefined => {
  const [first, ...rest] = requests;
  return first?.kind === "terminal" && rest.length > 0
    ? { ...first, riders: rest.filter(isOwnWake) }
    : first;
};

/**
 * The head of the queue decides what goes next. A finished-watch wake takes
 * the other queued ones along, oldest first, as far as one message holds.
 * Ticks and other extensions' requests go alone. A wake that rides past one
 * of them costs it no turn, because the message was already going first.
 * A retry takes only what was lost with it, so repeated losses can't keep
 * later requests waiting.
 */
const nextDelivery = (
  queue: readonly FollowUpRequest[],
  now: number | undefined
): Pick<FollowUpContext, "active" | "queue"> => {
  const [head, ...rest] = queue;
  if (head === undefined || !isOwnWake(head)) {
    return { active: head, queue: rest };
  }
  const wakes = queue
    .filter(isOwnWake)
    .filter((wake) => (wake.retried === true) === (head.retried === true));
  const taken = new Set<FollowUpRequest>(
    wakes.slice(0, wakesThatFit(wakes, now ?? Date.now()))
  );
  const active = bundle([...taken]);
  return {
    active:
      active === undefined || now === undefined
        ? active
        : { ...active, dispatchedAt: now },
    queue: queue.filter((request) => !taken.has(request)),
  };
};

// One retry at the head of the queue, then give up loudly. The retry
// keeps its request id. A late MESSAGE_STARTED for the lost copy can't
// match it, because Pi starts a queued follow-up before the run holding
// it settles, and only a settle (or the idle cap) declares it lost.
const requeueLost = (
  context: FollowUpContext
): Pick<FollowUpContext, "active" | "queue"> => ({
  active: undefined,
  queue:
    context.active?.retried === true
      ? context.queue
      : [
          ...unreadMembersOf(context.active).map((request) => ({
            ...request,
            retried: true,
          })),
          ...context.queue,
        ],
});

/** A result the agent already read is not sent again if its message is lost. */
const markRead = (
  active: ActiveFollowUp | undefined,
  dedupeKey: string
): ActiveFollowUp | undefined =>
  active?.kind === "terminal" &&
  membersOf(active).some((request) => request.dedupeKey === dedupeKey)
    ? { ...active, read: [...(active.read ?? []), dedupeKey] }
    : active;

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
  const reportLost = (active: ActiveFollowUp | undefined) => {
    const lost = bundle(unreadMembersOf(active));
    if (lost === undefined) return;
    const retrying = lost.retried !== true;
    ports.lost?.(lost, retrying);
    if (retrying) return;
    // A one-shot result has nowhere else to go, so its loss is a failure.
    // A recurring tick is skipped: failing it would end the whole watch.
    if (lost.kind === "recurring") ports.skipped?.(lost);
    else ports.failed?.(lost);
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
    readonly event: {
      readonly request: FollowUpRequest;
      readonly rest?: readonly FollowUpRequest[];
    };
  }) => ({
    context: {
      queue: withQueued(context, [event.request, ...(event.rest ?? [])]),
    },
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
        ENQUEUE: types<{
          readonly request: FollowUpRequest;
          readonly rest?: readonly FollowUpRequest[];
        }>(),
        MESSAGE_STARTED: types<{ readonly id: string }>(),
        SESSION_BUSY: types<object>(),
        SESSION_SETTLED: types<object>(),
      },
      input: types<FollowUpMachineInput>(),
    },
  }).createMachine({
    context: ({ input }) => ({
      active: input.unstarted,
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
          active: markRead(context.active, event.dedupeKey),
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
          // Only a carried `unstarted` message is active here. Wait for it as
          // for any other message Pi has not started.
          if (context.active !== undefined) return { target: "startUncertain" };
          const [head, ...rest] = context.queue;
          if (head !== undefined && !(ports.isLive?.(head) ?? true)) {
            return { context: { queue: rest }, target: "routing" };
          }
          if (context.sessionBusy) return { target: "busy" };
          if (context.compacting) return { target: "compacting" };
          if (head !== undefined) {
            return {
              context: nextDelivery(context.queue, ports.now?.()),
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
