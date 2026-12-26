import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { createActor, SimulatedClock } from "xstate";

import { FOLLOW_UP_REQUEST_EVENT } from "../extensions/pi-until.ts";
import { planCompletion } from "../src/completion.ts";
import { createFollowUpMachine } from "../src/follow-up.ts";
import type { FollowUpPorts, TerminalFollowUp } from "../src/follow-up.ts";
import { newestSuspension } from "../src/suspension.ts";
import {
  agoText,
  MAX_COMBINED_CHARS,
  renderWakes,
  wakesThatFit,
} from "../src/wake-message.ts";
import { FakeSession } from "./fake-pi.ts";
import type { FakeExtension, UntilToolParams } from "./fake-pi.ts";
import {
  closeWakeSessions,
  lose,
  setUp,
  START,
  startLanding,
  titlesIn,
} from "./wake-session.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const SHARED = "The condition was true when checked.";

const directories: string[] = [];
afterEach(async () => {
  await closeWakeSessions();
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { force: true, recursive: true }))
  );
});

const occurrences = (text: string, part: string) => text.split(part).length - 1;

const followUpIds = (extension: FakeExtension, index = 0) =>
  extension.messages[index]?.message.details as {
    followUpId: string;
    followUpIds?: string[];
    receipts?: { id: string }[];
  };

const finishedIn = (extension: FakeExtension) =>
  extension.entries.filter(
    ({ customType }) => customType === "pi-until-finished"
  );

/** A machine that stays in its first state until `condition` passes. */
const waiting = (condition: string) => ({
  id: "waiting",
  initial: "waiting",
  sensors: { done: { condition, intervalSeconds: 30 } },
  states: { done: { final: true }, waiting: { on: { done: "done" } } },
});

const external = (id: string) => ({
  accept: () => {},
  content: `external follow-up ${id}`,
  customType: "bellwether-herdr-watch",
  details: { watch: id },
  id,
  source: "bellwether",
  version: 1,
});

describe("finished watches that waited together", () => {
  it("arrive as one message, in order, with the shared text once", async () => {
    const { extension, finish, settle, text } = await setUp();
    const ids = [
      await finish("build"),
      await finish("deploy"),
      await finish("tests"),
    ];
    expect(extension.messages).toHaveLength(0);

    await settle();
    await settle();
    await settle();
    expect(extension.messages).toHaveLength(1);
    expect(occurrences(text(0), SHARED)).toBe(1);
    expect(text(0)).toContain(`For 1, 2 and 3: ${SHARED}`);
    expect(text(0)).toContain("every watch listed below needs its own look");
    expect(
      [...text(0).matchAll(/^## (?<title>.*)$/gmu)].map(
        (match) => match.groups?.title
      )
    ).toEqual([
      `1. build (${ids[0]}): succeeded`,
      `2. deploy (${ids[1]}): succeeded`,
      `3. tests (${ids[2]}): succeeded`,
    ]);
    expect(followUpIds(extension).receipts?.map(({ id }) => id)).toEqual(ids);
  });

  it("keeps each watch's own instruction when their endings differ", async () => {
    const { clock, extension, finish, call, settle, text } = await setUp();
    await finish("build");
    await call({
      action: "start",
      condition: "false",
      label: "slow",
      timeoutSeconds: 60,
    });
    await call({
      action: "repeat",
      instruction: "Check the release.",
      intervalSeconds: 3_600,
      label: "release",
      quickRef: "Release 42",
      timeoutSeconds: 60,
    });
    await finish("tests");
    clock.increment(MINUTE);

    await settle();
    expect(extension.messages).toHaveLength(1);
    expect(text(0)).toContain(`For 1 and 2: ${SHARED}`);
    expect(text(0)).toMatch(
      /## 3\. slow \(\w+\): timedOut\n\nThe watch timed out\./u
    );
    expect(text(0)).toMatch(
      /## 4\. release \(\w+\): expired\n\n# Recurring follow-up expired\n\nThis recurrence is no longer active\./u
    );
    expect(text(0)).toContain("Release 42");
  });

  it("looks as before for one watch, plus the time it finished", async () => {
    const { extension, finish, settle, text } = await setUp();
    const id = await finish("build");
    await settle();
    const plan = planCompletion("succeeded", "agent");
    expect(text(0)).toBe(
      [
        plan.kind === "agent" ? plan.instruction : "",
        "",
        `pi-until watch ${id}: succeeded`,
        "Kind: until",
        "Label: build",
        "Checks: 1",
        "Last exit code: 0",
        "",
        "Finished: 2026-12-26T10:00:00.000Z",
      ].join("\n")
    );
    expect(extension.messages[0]?.message).toMatchObject({
      customType: "pi-until",
      details: { followUpId: expect.any(String), receipt: { id } },
    });
    expect(followUpIds(extension)).not.toHaveProperty("followUpIds");
  });

  it("works out each age at delivery, not when the watch finished", async () => {
    const { clock, finish, settle, text } = await setUp();
    await finish("old");
    clock.increment(3 * HOUR);
    await finish("recent");
    clock.increment(MINUTE);
    await settle();
    expect(text(0)).toContain(
      "Finished: 2026-12-26T10:00:00.000Z (3 hours 1 minute ago)"
    );
    // Exactly a minute is not "more than a minute".
    expect(text(0)).toMatch(/Finished: 2026-12-26T13:00:00\.000Z$/u);
  });

  it("does not combine ticks or other extensions' requests, and starves neither", async () => {
    const { call, clock, extension, finish, settle, text } = await setUp();
    await finish("first");
    await call({
      action: "repeat",
      immediate: true,
      instruction: "Check the release.",
      intervalSeconds: 3_600,
      quickRef: "Release 42",
      timeoutSeconds: 86_400,
    });
    extension.emitToExtension(FOLLOW_UP_REQUEST_EVENT, external("a"));
    extension.emitToExtension(FOLLOW_UP_REQUEST_EVENT, external("b"));
    await finish("second");

    await settle();
    expect(text(0)).toContain("## 1. first");
    expect(text(0)).toContain("## 2. second");
    // Results that keep arriving queue behind what already waited.
    await finish("late");
    await settle();
    expect(text(1)).toContain("# Recurring follow-up");
    clock.increment(1);
    await finish("later");
    await settle();
    expect(extension.messages[2]?.message).toEqual({
      content: "external follow-up a",
      customType: "bellwether-herdr-watch",
      details: { followUpId: expect.any(String), receipt: { watch: "a" } },
      display: true,
    });
    await settle();
    expect(text(3)).toBe("external follow-up b");
    await settle();
    expect(text(4)).toContain("## 1. late");
    expect(text(4)).toContain("## 2. later");
    await settle();
    expect(extension.messages).toHaveLength(5);
  });

  it.each(["status", "cancel"] as const)(
    "leaves out a watch the agent read with %s",
    async (action) => {
      const { call, extension, finish, settle, text } = await setUp();
      await finish("first");
      const read = await finish("read");
      await finish("last");
      await call({ action, id: read });
      await settle();
      expect(extension.messages).toHaveLength(1);
      expect(text(0)).toContain("## 2. last");
      expect(text(0)).not.toContain(read);
    }
  );

  it("still lists how many results are queued", async () => {
    const { call, finish } = await setUp();
    await finish("first");
    await finish("second");
    await finish("third");
    const listed = await call({ action: "list" });
    expect(listed.content[0]?.text).toMatch(
      /arbiter: busy since .*, 3 queued/u
    );
  });

  it("holds the whole message while Pi compacts", async () => {
    const { clock, ctx, extension, finish, session, settle } = await setUp({
      compactionGraceMs: 2_000,
    });
    await settle();
    const idle = session.context().ctx;
    await extension.compactionStart(ctx);
    await finish("first");
    await finish("second");
    clock.increment(MINUTE);
    expect(extension.messages).toHaveLength(0);
    await extension.compactionEnd(idle);
    clock.increment(1_999);
    expect(extension.messages).toHaveLength(0);
    clock.increment(1);
    expect(extension.messages).toHaveLength(1);
    expect(followUpIds(extension).followUpIds).toHaveLength(2);
  });
});

describe("a machine watch's state wakes", () => {
  it("say when the state was entered, not that the watch finished", async () => {
    const pi = await setUp();
    const id = await startLanding(pi);
    pi.clock.increment(MINUTE - 1);
    await pi.settle();
    expect(pi.extension.messages).toHaveLength(1);
    expect(pi.text(0)).toContain("Joel landed. Check the gate.");
    expect(pi.text(0)).toMatch(
      /\n\nState entered: 2026-12-26T10:00:00\.000Z$/u
    );
    expect(pi.text(0)).not.toContain("Finished:");
    expect(pi.extension.messages[0]?.message).toMatchObject({
      customType: "pi-until-machine",
      details: { receipt: { id, state: "landed" } },
    });
  });

  it("ride with a finished watch, each with its own instruction", async () => {
    const pi = await setUp();
    const trip = await startLanding(pi);
    const build = await pi.finish("build");
    pi.clock.increment(MINUTE - 1);
    await pi.settle();
    expect(pi.extension.messages).toHaveLength(1);
    expect(titlesIn(pi.text(0))).toEqual([
      `1. trip (${trip}): landed`,
      `2. build (${build}): succeeded`,
    ]);
    const [, landed, finished] = pi.text(0).split("\n---\n");
    expect(landed).toContain("# Machine watch\n\nJoel landed. Check the gate.");
    expect(landed).toContain("State entered: 2026-12-26T10:00:00.000Z");
    expect(landed).toContain("The watch keeps running.");
    expect(landed).not.toContain(SHARED);
    expect(finished).toContain(SHARED);
    expect(finished).toContain("Finished: 2026-12-26T10:00:00.000Z");
  });

  it("keep their order when one watch has two", async () => {
    const pi = await setUp();
    const trip = await startLanding(pi);
    pi.clock.increment(MINUTE);
    pi.clock.increment(2 * MINUTE);
    await pi.settle();
    await pi.settle();
    expect(pi.extension.messages).toHaveLength(1);
    expect(titlesIn(pi.text(0))).toEqual([
      `1. trip (${trip}): landed`,
      `2. trip (${trip}): arrived`,
    ]);
    const [, landed, arrived] = pi.text(0).split("\n---\n");
    expect(landed).toContain("Joel landed. Check the gate.");
    expect(landed).toContain(
      "State entered: 2026-12-26T10:00:00.000Z (3 minutes ago)"
    );
    expect(arrived).toContain("Joel arrived. Close out the trip.");
    expect(arrived).toContain(
      "Finished: 2026-12-26T10:01:00.000Z (2 minutes ago)"
    );
  });
});

/** Every ending with advice of its own, spelled out as the agent reads it. */
const endings: readonly {
  readonly advice: string;
  readonly name: string;
  readonly start: Partial<UntilToolParams> & Pick<UntilToolParams, "action">;
}[] = [
  {
    advice: "The watch timed out.",
    name: "timed out",
    start: { action: "start", condition: "false" },
  },
  {
    advice: "The watch failed.",
    name: "failed",
    start: { action: "start", condition: "broken" },
  },
  {
    advice: "This recurrence is no longer active.",
    name: "expired recurring",
    start: {
      action: "repeat",
      condition: "false",
      instruction: "Check the release.",
      quickRef: "Release 42",
    },
  },
  {
    advice: "The recurring watch failed.",
    name: "failed recurring",
    start: {
      action: "repeat",
      condition: "broken",
      immediate: true,
      instruction: "Check the release.",
      quickRef: "Release 42",
    },
  },
  {
    advice: "The machine watch expired before reaching a final state.",
    name: "expired machine",
    start: { action: "machine", definition: waiting("false") },
  },
  {
    advice: "The machine watch failed.",
    name: "failed machine",
    start: { action: "machine", definition: waiting("broken") },
  },
];

it.each(endings)(
  "says the advice for two $name watches once",
  async ({ advice, start }) => {
    const pi = await setUp({
      runCheck: async ({ command }) => {
        if (command === "broken") throw new Error("shell failed to start");
        return { code: 1, killed: false };
      },
    });
    for (const label of ["one", "two"])
      // oxlint-disable-next-line no-await-in-loop -- The order is under test.
      await pi.call({ ...start, label, timeoutSeconds: 60 });
    // Let a broken check fail before the clock reaches the expiry.
    await vi.waitFor(() => {
      if (JSON.stringify(start).includes("broken"))
        expect(finishedIn(pi.extension)).toHaveLength(2);
    });
    pi.clock.increment(MINUTE);
    expect(finishedIn(pi.extension)).toHaveLength(2);

    await pi.settle();
    await pi.settle();
    expect(pi.extension.messages).toHaveLength(1);
    expect(titlesIn(pi.text(0))).toEqual([
      expect.stringMatching(/^1\. one /u),
      expect.stringMatching(/^2\. two /u),
    ]);
    expect(pi.text(0)).toContain(`For 1 and 2: ${advice}`);
    expect(occurrences(pi.text(0), advice)).toBe(1);
  }
);

describe("a combined message Pi never starts", () => {
  it("goes again once with all its watches, then reports each one", async () => {
    const pi = await setUp({ acknowledgeMessages: false });
    const ids = [await pi.finish("first"), await pi.finish("second")];
    await pi.settle();
    expect(pi.extension.messages).toHaveLength(1);
    await lose(pi);
    expect(pi.extension.messages).toHaveLength(2);
    expect(followUpIds(pi.extension, 1).followUpIds).toEqual(
      followUpIds(pi.extension, 0).followUpIds
    );
    await lose(pi);
    expect(pi.extension.messages).toHaveLength(2);
    for (const id of ids) {
      expect(pi.notify).toHaveBeenCalledWith(
        expect.stringMatching(new RegExp(`${id}.*lost twice`, "u")),
        "error"
      );
      expect(pi.notify).toHaveBeenCalledWith(
        expect.stringMatching(new RegExp(`could not deliver.*${id}`, "u")),
        "error"
      );
    }
    await pi.settle();
    expect(pi.extension.messages).toHaveLength(2);
  });

  it("retries only what was lost, so newer results can't hold up a tick", async () => {
    const pi = await setUp({ acknowledgeMessages: false });
    const first = await pi.finish("first");
    await pi.settle();
    await pi.call({
      action: "repeat",
      immediate: true,
      instruction: "Check the release.",
      intervalSeconds: 3600,
      quickRef: "Release 42",
      timeoutSeconds: 86_400,
    });
    const later = await pi.finish("later");
    await lose(pi);
    expect(pi.extension.messages[1]?.message.details).toMatchObject({
      receipt: { id: first },
    });
    await lose(pi);
    expect(pi.text(2)).toContain("# Recurring follow-up");
    await pi.extension.acknowledgeMessage(2, pi.ctx);
    await pi.settle();
    expect(pi.extension.messages[3]?.message.details).toMatchObject({
      receipt: { id: later },
    });
  });

  it("does not send a result again after the agent read it", async () => {
    const pi = await setUp({ acknowledgeMessages: false });
    const read = await pi.finish("read");
    const unread = await pi.finish("unread");
    await pi.settle();
    await pi.call({ action: "status", id: read });
    await lose(pi);
    expect(pi.extension.messages[1]?.message.details).toMatchObject({
      receipt: { id: unread },
    });
  });

  it("marks every watch delivered once Pi starts it, late or not", async () => {
    const pi = await setUp({ acknowledgeMessages: false });
    await pi.finish("first");
    await pi.finish("second");
    await pi.settle();
    pi.clock.increment(5_000);
    await pi.extension.acknowledgeMessage(0, pi.ctx);
    expect(
      pi.extension.entries
        .filter(({ customType }) => customType === "pi-until-wake-handled")
        .map(({ data }) => data)
    ).toEqual(
      followUpIds(pi.extension).followUpIds?.map((followUpId) => ({
        disposition: "delivered",
        followUpId,
      }))
    );
    await pi.settle();
    await pi.settle();
    expect(pi.extension.messages).toHaveLength(1);
  });
});

describe("combined wakes across processes", () => {
  it.each(["queued", "unacknowledged", "started"] as const)(
    "hands every %s wake to the next process only if Pi has not started it",
    async (state) => {
      const directory = await mkdtemp(join(tmpdir(), "pi-until-combined-"));
      directories.push(directory);
      const parent = await setUp({
        acknowledgeMessages: false,
        handoff: { directory },
      });
      await parent.finish("first");
      await parent.finish("second");
      if (state !== "queued") await parent.settle();
      if (state === "started")
        await parent.extension.acknowledgeMessage(0, parent.ctx);
      await parent.finish("third");
      await parent.extension.shutdown("quit", parent.ctx);
      expect(
        newestSuspension(parent.session.entries)?.terminalFollowUps
      ).toHaveLength(state === "started" ? 1 : 3);

      const child = new FakeSession();
      const next = await setUp(
        {
          handoff: {
            directory,
            predecessorId: parent.session.id,
            successorId: child.id,
          },
        },
        child
      );
      const expected =
        state === "started" ? ["third"] : ["first", "second", "third"];
      await vi.waitFor(() =>
        expect(
          child.entries.some(
            (entry) =>
              entry.type === "custom" && entry.customType === "pi-until-resumed"
          )
        ).toBe(true)
      );
      await next.settle();
      await next.settle();
      expect(next.extension.messages).toHaveLength(1);
      for (const label of ["first", "second", "third"])
        expect(next.text(0).includes(`Label: ${label}`)).toBe(
          expected.includes(label)
        );
    }
  );

  it("reopens an idle session with one message for everything it carried", async () => {
    const parent = await setUp();
    await parent.finish("first");
    await parent.finish("second");
    await parent.extension.shutdown("quit", parent.ctx);
    const next = await setUp({}, parent.session, { idle: true });
    expect(followUpIds(next.extension).followUpIds).toHaveLength(2);
    await next.settle();
    expect(next.extension.messages).toHaveLength(1);
  });

  it("does not replay a combined message through /until-resume", async () => {
    const parent = await setUp({ acknowledgeMessages: false });
    await parent.finish("first");
    await parent.finish("second");
    await parent.settle();
    await parent.extension.shutdown("quit", parent.ctx);

    const next = await setUp({}, parent.session);
    const resume = next.extension.commands.get("until-resume");
    await resume?.("", next.ctx);
    await next.settle();
    await resume?.("", next.ctx);
    await next.settle();
    await resume?.("", next.ctx);
    await next.settle();
    expect(next.extension.messages).toHaveLength(1);
  });
});

const wake = (index: number, size: number): TerminalFollowUp => ({
  content: `${index}:${"x".repeat(size)}`,
  customType: "pi-until",
  dedupeKey: `terminal:w${index}:succeeded`,
  details: { finishedAt: new Date(START).toISOString(), label: `w${index}` },
  id: `wake-${index}`,
  kind: "terminal",
  watchId: `w${index}`,
});

it("refuses a second copy of any wake in the active message", () => {
  const dispatch = vi.fn<FollowUpPorts["dispatch"]>();
  const actor = createActor(
    createFollowUpMachine({ dispatch, settled: () => {}, started: () => {} }),
    { clock: new SimulatedClock(), input: { sessionBusy: true } }
  );
  actor.start();
  const again = () => {
    for (const index of [1, 2])
      actor.send({
        request: { ...wake(index, 1), id: `copy-${index}` },
        type: "ENQUEUE",
      });
  };
  actor.send({ request: wake(1, 1), type: "ENQUEUE" });
  actor.send({ request: wake(2, 1), type: "ENQUEUE" });
  actor.send({ type: "SESSION_SETTLED" });
  again();
  actor.send({ id: "wake-1", type: "MESSAGE_STARTED" });
  again();
  expect(actor.getSnapshot().context.queue).toEqual([]);
  actor.send({ type: "SESSION_SETTLED" });
  expect(dispatch).toHaveBeenCalledOnce();
});

describe("the size limit", () => {
  it("fills up to the limit exactly and never cuts a wake", () => {
    const fits = (last: number) =>
      wakesThatFit([wake(1, 10_000), wake(2, 10_000), wake(3, last)], START);
    const room =
      MAX_COMBINED_CHARS -
      renderWakes([wake(1, 10_000), wake(2, 10_000), wake(3, 0)], START).content
        .length;
    expect(fits(room)).toBe(3);
    expect(fits(room + 1)).toBe(2);
  });

  it("sends one wake that is over the limit alone", () => {
    expect(wakesThatFit([wake(1, 40_000), wake(2, 1)], START)).toBe(1);
  });

  it("leaves the rest queued, in order, for the next messages", async () => {
    const { call, extension, finish, settle, text } = await setUp();
    const labels = Array.from(
      { length: 12 },
      (_, index) => `w${index}-${"x".repeat(5_000)}`
    );
    await Promise.all(labels.map((label) => finish(label)));
    await settle();
    const listed = await call({ action: "list" });
    expect(listed.content[0]?.text).toMatch(/arbiter: .*, [1-9]\d* queued/u);
    // oxlint-disable-next-line no-await-in-loop -- Turns settle one after another.
    for (let turn = 0; turn < 12; turn += 1) await settle();

    const seen = extension.messages.flatMap(({ message }) =>
      [...message.content.matchAll(/Label: (?<name>w\d+)-x{5000}\n/gu)].map(
        (match) => match.groups?.name
      )
    );
    expect(seen).toEqual(labels.map((label) => label.split("-")[0]));
    expect(extension.messages.length).toBeGreaterThan(1);
    for (const [index] of extension.messages.entries())
      expect(text(index).length).toBeLessThanOrEqual(MAX_COMBINED_CHARS);
  });
});

it.each([
  [MINUTE, undefined],
  [MINUTE + 1, "1 minute ago"],
  [59 * MINUTE, "59 minutes ago"],
  [90 * MINUTE, "1 hour 30 minutes ago"],
  [2 * HOUR, "2 hours ago"],
  [27 * HOUR, "1 day 3 hours ago"],
  [48 * HOUR, "2 days ago"],
  [-HOUR, undefined],
  [Number.NaN, undefined],
])("says how old %s ms is", (age, words) => {
  expect(agoText(age)).toBe(words);
});
