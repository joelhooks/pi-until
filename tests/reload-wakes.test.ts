import {
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";

import { receiptOf } from "./fake-pi.ts";
import type { SentMessage } from "./fake-pi.ts";
import { startRealPi } from "./real-pi.ts";
import { closeWakeSessions, lose, setUp } from "./wake-session.ts";

afterEach(closeWakeSessions);

type WakeSession = Awaited<ReturnType<typeof setUp>>;

/** `/reload`: the old instance shuts down and a new one starts on the session. */
const reload = async (
  old: WakeSession,
  { acknowledge = true, between = () => {} } = {}
) => {
  await old.extension.shutdown("reload", old.ctx);
  between();
  return setUp({ acknowledgeMessages: acknowledge }, old.session, {
    idle: true,
    reason: "reload",
  });
};

const labelsIn = (messages: readonly SentMessage[]) =>
  messages.map(({ message }) =>
    [...message.content.matchAll(/^Label: (?<label>.*)$/gmu)].map(
      (match) => match.groups?.label
    )
  );

/** An instance whose combined message Pi took but has not started. */
const sentButNotStarted = async () => {
  const old = await setUp({ acknowledgeMessages: false });
  const first = await old.finish("first");
  const second = await old.finish("second");
  await old.settle();
  const [copy] = old.extension.messages;
  if (copy === undefined) throw new Error("expected a sent message");
  return { copy, first, old, second };
};

const WAIT = 120_000;

describe("a wake that was queued at /reload", () => {
  it("is delivered by the new instance, with the others", async () => {
    const old = await setUp();
    await old.finish("first");
    await old.finish("second");
    const next = await reload(old);
    expect(labelsIn(next.extension.messages)).toEqual([["first", "second"]]);
    await next.settle();
    next.clock.increment(WAIT);
    expect(next.extension.messages).toHaveLength(1);
  });
});

describe("a wake that was sent but not started at /reload", () => {
  it("is delivered once when Pi starts the old copy late", async () => {
    const { copy, old } = await sentButNotStarted();
    const next = await reload(old);
    next.clock.increment(WAIT - 1);
    await next.extension.startMessage(copy, next.ctx);
    await next.settle();
    next.clock.increment(WAIT);
    await next.settle();
    expect(next.extension.messages).toEqual([]);
    const listed = await next.call({ action: "list" });
    expect(listed.content[0]?.text).not.toContain("arbiter:");
  });

  it("is delivered once, after the wait, when the old copy never starts", async () => {
    const { old } = await sentButNotStarted();
    const next = await reload(old);
    next.clock.increment(WAIT - 1);
    expect(next.extension.messages).toEqual([]);
    next.clock.increment(1);
    expect(labelsIn(next.extension.messages)).toEqual([["first", "second"]]);
    await next.settle();
    next.clock.increment(WAIT);
    expect(next.extension.messages).toHaveLength(1);
  });

  it("is sent again as soon as a run settles without it", async () => {
    const { old } = await sentButNotStarted();
    const next = await reload(old);
    await next.extension.agentStart(next.ctx);
    await next.settle();
    expect(labelsIn(next.extension.messages)).toEqual([["first", "second"]]);
  });

  it("keeps the normal retry limit", async () => {
    const { old } = await sentButNotStarted();
    const next = await reload(old, { acknowledge: false });
    await lose(next);
    expect(next.extension.messages).toHaveLength(1);
    const last = await reload(next, { acknowledge: false });
    await lose(last);
    last.clock.increment(WAIT);
    expect(last.extension.messages).toEqual([]);
    expect(last.notify).toHaveBeenCalledWith(
      expect.stringContaining("was lost twice"),
      "error"
    );
  });

  it("is not sent again if Pi started it while no instance was listening", async () => {
    const { copy, old } = await sentButNotStarted();
    const next = await reload(old, {
      between: () => old.session.appendCustomMessage(copy.message),
    });
    next.clock.increment(WAIT);
    await next.settle();
    expect(next.extension.messages).toEqual([]);
  });

  it("matches the old copy even if the agent read its first watch before the reload", async () => {
    const { copy, first, old } = await sentButNotStarted();
    await old.call({ action: "status", id: first });
    const next = await reload(old);
    await next.extension.startMessage(copy, next.ctx);
    await next.settle();
    next.clock.increment(WAIT);
    expect(next.extension.messages).toEqual([]);
  });

  it("holds newer results until that is settled", async () => {
    const { copy, old } = await sentButNotStarted();
    await old.finish("third");
    const next = await reload(old);
    expect(next.extension.messages).toEqual([]);
    await next.extension.startMessage(copy, next.ctx);
    await next.settle();
    expect(labelsIn(next.extension.messages)).toEqual([["third"]]);
  });
});

it.each(["status", "cancel"] as const)(
  "drops a carried wake the agent reads with %s after the reload",
  async (action) => {
    const { first, old } = await sentButNotStarted();
    const queued = await old.finish("queued");
    const kept = await old.finish("kept");
    const next = await reload(old);
    await Promise.all(
      [first, queued].map(async (id) => {
        const read = receiptOf(await next.call({ action, id }));
        expect(read).toMatchObject({ id, status: "succeeded" });
      })
    );
    next.clock.increment(WAIT);
    await next.settle();
    await next.settle();
    expect(labelsIn(next.extension.messages)).toEqual([["second"], ["kept"]]);
    expect(next.text(1)).toContain(kept);
  }
);

it("loses and doubles nothing over two reloads in a row", async () => {
  const { copy, old } = await sentButNotStarted();
  await old.finish("third");
  const middle = await reload(old);
  await middle.finish("fourth");
  expect(middle.extension.messages).toEqual([]);

  const late = await reload(middle);
  await late.extension.startMessage(copy, late.ctx);
  await late.settle();
  expect(labelsIn(late.extension.messages)).toEqual([["third", "fourth"]]);
  await late.settle();
  late.clock.increment(WAIT);

  // Everything was delivered, so a third reload has nothing left to carry.
  const last = await reload(late);
  last.clock.increment(WAIT);
  await last.settle();
  expect(last.extension.messages).toEqual([]);
});

it("resends a message once when two reloads pass and Pi never starts it", async () => {
  const { old } = await sentButNotStarted();
  const middle = await reload(old);
  middle.clock.increment(WAIT - 1);
  const last = await reload(middle);
  expect(last.extension.messages).toEqual([]);
  last.clock.increment(WAIT);
  await last.settle();
  last.clock.increment(WAIT);
  expect(labelsIn(last.extension.messages)).toEqual([["first", "second"]]);
});

const startWatch = (label: string) =>
  fauxToolCall("until", { action: "start", condition: "true", label });

it("carries queued wakes through a real Pi reload, into one message", async () => {
  let finishRun: (() => void) | undefined;
  const running = new Promise<void>((resolve) => {
    finishRun = resolve;
  });
  const pi = await startRealPi({
    extend: (api) => {
      api.registerTool({
        description: "A long run",
        execute: async () => {
          await running;
          return { content: [{ text: "done", type: "text" }], details: {} };
        },
        label: "Long run",
        name: "long_run",
        parameters: Type.Object({}),
      });
    },
    responses: () => [
      fauxAssistantMessage(
        [
          startWatch("first"),
          startWatch("second"),
          fauxToolCall("long_run", {}),
        ],
        { stopReason: "toolUse" }
      ),
      fauxAssistantMessage("The long run finished."),
      fauxAssistantMessage("Looked at both."),
    ],
  });
  try {
    const entries = (customType: string) =>
      pi.session.sessionManager
        .getBranch()
        .filter(
          (entry) =>
            (entry.type === "custom" || entry.type === "custom_message") &&
            entry.customType === customType
        );
    const run = pi.session.prompt("Start.");
    await vi.waitFor(() =>
      expect(entries("pi-until-finished")).toHaveLength(2)
    );
    await pi.session.reload();
    finishRun?.();
    await run;
    await vi.waitFor(() => expect(entries("pi-until")).toHaveLength(1));
    await pi.session.waitForIdle();
    expect(entries("pi-until")).toMatchObject([
      { details: { receipts: [{ label: "first" }, { label: "second" }] } },
    ]);
    expect(pi.errors).toEqual([]);
  } finally {
    await pi.dispose();
  }
});
