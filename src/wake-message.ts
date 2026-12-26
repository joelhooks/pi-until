import { Type } from "typebox";
import type { Static } from "typebox";
import { Value } from "typebox/value";

import { planCompletion } from "./completion.ts";
import type { CompletionStatus } from "./completion.ts";
import type { TerminalFollowUp } from "./follow-up.ts";
import {
  RECURRING_EXPIRED_GUIDANCE,
  RECURRING_EXPIRED_HEADING,
} from "./packet.ts";

/** A combined message never passes this; the rest waits for the next one. */
export const MAX_COMBINED_CHARS = 32_000;

export const RECURRING_FAILED_GUIDANCE =
  "The recurring watch failed. Inspect this receipt before deciding what to do.";
export const MACHINE_EXPIRED_GUIDANCE =
  "The machine watch expired before reaching a final state. It is no longer running; do not re-arm it unless the user asks.";
export const MACHINE_FAILED_GUIDANCE =
  "The machine watch failed. Inspect this receipt before deciding what to do.";

const completionGuidance = (status: CompletionStatus): string => {
  const plan = planCompletion(status, "agent");
  return plan.kind === "agent" ? plan.instruction : plan.summary;
};

/** Text every wake of one kind opens with, so a combined message says it once. */
const OPENINGS: readonly {
  readonly guidance: string;
  readonly heading: string;
}[] = [
  { guidance: completionGuidance("succeeded"), heading: "" },
  { guidance: completionGuidance("timedOut"), heading: "" },
  { guidance: completionGuidance("failed"), heading: "" },
  { guidance: RECURRING_FAILED_GUIDANCE, heading: "" },
  { guidance: MACHINE_EXPIRED_GUIDANCE, heading: "" },
  { guidance: MACHINE_FAILED_GUIDANCE, heading: "" },
  {
    guidance: RECURRING_EXPIRED_GUIDANCE,
    heading: `${RECURRING_EXPIRED_HEADING}\n\n`,
  },
];

/** The parts of a wake's receipt this module prints. A wake can come from another version. */
const wakeFactsSchema = Type.Object(
  {
    enteredAt: Type.Optional(Type.String()),
    finishedAt: Type.Optional(Type.String()),
    label: Type.Optional(Type.String()),
    state: Type.Optional(Type.String()),
    status: Type.Optional(Type.String()),
  },
  { additionalProperties: true }
);

const factsOf = (wake: TerminalFollowUp): Static<typeof wakeFactsSchema> =>
  Value.Check(wakeFactsSchema, wake.details) ? wake.details : {};

const count = (value: number, unit: string): string =>
  `${value} ${unit}${value === 1 ? "" : "s"}`;

/** Plain words for an age over a minute, rounded down; undefined for less. */
export const agoText = (ageMs: number): string | undefined => {
  if (!(ageMs > 60_000)) return undefined;
  const minutes = Math.floor(ageMs / 60_000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  const parts: readonly (readonly [number, string])[] =
    days > 0
      ? [
          [days, "day"],
          [hours % 24, "hour"],
        ]
      : [
          [hours, "hour"],
          [minutes % 60, "minute"],
        ];
  const words = parts
    .filter(([value]) => value > 0)
    .map(([value, unit]) => count(value, unit));
  return `${words.join(" ")} ago`;
};

/** When the result came in and how old it is now, so a stale wake says so. */
const timeLine = (wake: TerminalFollowUp, now: number): string => {
  const { enteredAt, finishedAt } = factsOf(wake);
  const time = finishedAt ?? enteredAt;
  if (time === undefined) return "";
  const ago = agoText(now - Date.parse(time));
  const name = finishedAt === undefined ? "State entered" : "Finished";
  return `\n\n${name}: ${time}${ago === undefined ? "" : ` (${ago})`}`;
};

const openingOf = (wake: TerminalFollowUp) =>
  OPENINGS.find(({ guidance, heading }) =>
    wake.content.startsWith(`${heading}${guidance}\n\n`)
  );

/** `1`, `1 and 2`, `1, 2 and 4`. */
const numberList = (numbers: readonly number[]): string => {
  const last = numbers.at(-1);
  return numbers.length < 2
    ? `${last}`
    : `${numbers.slice(0, -1).join(", ")} and ${last}`;
};

const titleOf = (wake: TerminalFollowUp): string => {
  const { label, state, status } = factsOf(wake);
  const name =
    label === undefined
      ? wake.watchId
      : `${label.replaceAll(/\s+/gu, " ")} (${wake.watchId})`;
  const outcome = status ?? state;
  return outcome === undefined ? name : `${name}: ${outcome}`;
};

const combinedText = (
  wakes: readonly TerminalFollowUp[],
  now: number
): string => {
  const users = new Map<string, number[]>();
  for (const [index, wake] of wakes.entries()) {
    const guidance = openingOf(wake)?.guidance;
    if (guidance === undefined) continue;
    users.set(guidance, [...(users.get(guidance) ?? []), index + 1]);
  }
  const shared = new Map(
    [...users].filter(([, numbers]) => numbers.length > 1)
  );
  const sections = wakes.map((wake, index) => {
    const opening = openingOf(wake);
    const body =
      opening !== undefined && shared.has(opening.guidance)
        ? `${opening.heading}${wake.content.slice(
            `${opening.heading}${opening.guidance}\n\n`.length
          )}`
        : wake.content;
    return `---\n\n## ${index + 1}. ${titleOf(wake)}\n\n${body}${timeLine(wake, now)}`;
  });
  return [
    `${wakes.length} pi-until results are waiting. They are separate: every watch listed below needs its own look, so go through them one by one.`,
    ...[...shared].map(
      ([guidance, numbers]) => `For ${numberList(numbers)}: ${guidance}`
    ),
    ...sections,
  ].join("\n\n");
};

export interface WakeMessage {
  readonly content: string;
  readonly customType: string;
  readonly details: {
    readonly followUpId: string;
    /** Combined messages only: every wake inside, the first one included. */
    readonly followUpIds?: readonly string[];
    readonly receipt?: unknown;
    /** Combined messages only, in the same order as `followUpIds`. */
    readonly receipts?: readonly unknown[];
  };
}

/** One Pi message for one or more finished watches, worded as of `now`. */
export const renderWakes = (
  wakes: readonly [TerminalFollowUp, ...TerminalFollowUp[]],
  now: number
): WakeMessage => {
  const [first, ...rest] = wakes;
  if (rest.length === 0) {
    return {
      content: `${first.content}${timeLine(first, now)}`,
      customType: first.customType,
      details: { followUpId: first.id, receipt: first.details },
    };
  }
  return {
    content: combinedText(wakes, now),
    customType: "pi-until",
    details: {
      followUpId: first.id,
      followUpIds: wakes.map((wake) => wake.id),
      receipts: wakes.map((wake) => wake.details),
    },
  };
};

/**
 * How many wakes from the front fit one message. The first always goes, even
 * if it is over the limit alone: a wake is never cut and never held back.
 */
export const wakesThatFit = (
  wakes: readonly TerminalFollowUp[],
  now: number
): number => {
  let fitting = Math.min(1, wakes.length);
  while (
    fitting < wakes.length &&
    combinedText(wakes.slice(0, fitting + 1), now).length <= MAX_COMBINED_CHARS
  ) {
    fitting += 1;
  }
  return fitting;
};
