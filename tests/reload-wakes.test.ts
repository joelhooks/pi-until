import {
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type {
  ExtensionAPI,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";

import { receiptOf } from "./fake-pi.ts";
import type { SentMessage } from "./fake-pi.ts";
import { startRealPi } from "./real-pi.ts";
import {
  closeWakeSessions,
  lose,
  setUp,
  startLanding,
  titlesIn,
} from "./wake-session.ts";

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

const machineSession = async () => {
  const old = await setUp({ acknowledgeMessages: false });
  const trip = await startLanding(old);
  return { old, trip };
};

describe("a machine watch's state wakes at /reload", () => {
  it("are delivered by the new instance, and the watch goes on", async () => {
    const { old, trip } = await machineSession();
    const next = await reload(old);
    expect(next.extension.messages).toHaveLength(1);
    expect(next.text(0)).toContain("Joel landed. Check the gate.");
    expect(next.text(0)).toContain("State entered: ");
    await next.settle();
    next.clock.increment(60_000);
    expect(next.extension.messages).toHaveLength(2);
    expect(next.text(1)).toContain("Joel arrived. Close out the trip.");
    expect(receiptOf(await next.call({ action: "status", id: trip }))).toEqual(
      expect.objectContaining({ state: "arrived", status: "completed" })
    );
  });

  it("wait for the old copy, then go again in order", async () => {
    const { old, trip } = await machineSession();
    old.clock.increment(60_000);
    await old.settle();
    expect(old.extension.messages).toHaveLength(1);
    const next = await reload(old);
    next.clock.increment(WAIT - 1);
    expect(next.extension.messages).toEqual([]);
    next.clock.increment(1);
    expect(titlesIn(next.text(0))).toEqual([
      `1. trip (${trip}): landed`,
      `2. trip (${trip}): arrived`,
    ]);
  });

  it.each(["queued", "sent"])(
    "are dropped when the agent cancels the watch while one is %s",
    async (state) => {
      const { old, trip } = await machineSession();
      if (state === "sent") await old.settle();
      expect(old.extension.messages).toHaveLength(state === "sent" ? 1 : 0);
      await old.extension.shutdown("reload", old.ctx);
      const next = await setUp({}, old.session, { reason: "reload" });
      await next.call({ action: "cancel", id: trip });
      await next.settle();
      next.clock.increment(WAIT);
      expect(next.extension.messages).toEqual([]);
    }
  );
});

const startWatch = (label: string) =>
  fauxToolCall("until", { action: "start", condition: "true", label });

/** A tool call that lasts until `run` ends. */
const registerLongRun = (api: ExtensionAPI, run: () => Promise<void>) =>
  api.registerTool({
    description: "A long run",
    execute: async () => {
      await run();
      return { content: [{ text: "done", type: "text" }], details: {} };
    },
    label: "Long run",
    name: "long_run",
    parameters: Type.Object({}),
  });

// The next two reload during a run, which the pinned Pi's session allows and
// Pi 1.11 refuses. The last one reloads between runs, which both allow.
it("carries queued wakes through a real Pi reload, into one message", async () => {
  let finishRun: (() => void) | undefined;
  const running = new Promise<void>((resolve) => {
    finishRun = resolve;
  });
  const pi = await startRealPi({
    extend: (api) => {
      registerLongRun(api, async () => running);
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
    // Two real shells can finish in either order.
    until: { runCheck: async () => ({ code: 0, killed: false }) },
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

const gate = () => {
  let open: (() => void) | undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open: () => open?.(), opened };
};

const finished = (branch: readonly SessionEntry[]) =>
  branch.filter(
    (entry) =>
      entry.type === "custom" && entry.customType === "pi-until-finished"
  );

it("lets a real Pi start the message it was sent before the reload, once", async () => {
  const checks = gate();
  const longRun = gate();
  const running = gate();
  let runs = 0;
  const pi = await startRealPi({
    // Pi marks a run active before it tells extensions. Watches that finish in
    // that gap send into the run: pi-until still thinks the session is idle.
    before: (api) => {
      api.on("agent_start", async (_event, ctx) => {
        runs += 1;
        if (runs !== 2) return;
        checks.open();
        await vi.waitFor(() =>
          expect(finished(ctx.sessionManager.getBranch())).toHaveLength(2)
        );
      });
    },
    extend: (api) => {
      registerLongRun(api, async () => {
        running.open();
        await longRun.opened;
      });
    },
    responses: () => [
      fauxAssistantMessage([startWatch("sent"), startWatch("queued")], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Armed."),
      fauxAssistantMessage([fauxToolCall("long_run", {})], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("The long run finished."),
      fauxAssistantMessage("Looked at the first."),
      fauxAssistantMessage("Looked at the second."),
      fauxAssistantMessage("An extra turn nobody needed."),
    ],
    until: {
      runCheck: async () => {
        await checks.opened;
        return { code: 0, killed: false };
      },
    },
  });
  try {
    const branch = () => pi.session.sessionManager.getBranch();
    const messages = () =>
      branch().flatMap((entry) =>
        entry.type === "custom_message" ? [entry.details] : []
      );
    await pi.session.prompt("Arm two watches.");
    const run = pi.session.prompt("Start the long run.");
    await running.opened;
    // Pi holds the first wake in its own queue; it has not started it.
    expect(pi.session.agent.hasQueuedMessages()).toBe(true);
    await pi.session.reload();
    const sent = branch().flatMap((entry) =>
      entry.type === "custom" && entry.customType === "pi-until-wakes-sent"
        ? [entry.data]
        : []
    );
    expect(sent).toEqual([
      { followUpIds: [expect.any(String)], from: expect.any(String) },
    ]);
    expect(pi.session.agent.hasQueuedMessages()).toBe(true);
    expect(messages()).toEqual([]);

    longRun.open();
    await run;
    await vi.waitFor(() => expect(messages()).toHaveLength(2));
    await pi.session.waitForIdle();
    expect(messages()).toMatchObject([
      { receipt: { label: "sent" } },
      { receipt: { label: "queued" } },
    ]);
    // The copy Pi started is the one the old instance sent, not a second send.
    expect(sent).toMatchObject([
      {
        followUpIds: messages()
          .slice(0, 1)
          .map((details) =>
            details !== null &&
            typeof details === "object" &&
            "followUpId" in details
              ? details.followUpId
              : undefined
          ),
      },
    ]);
    expect(pi.errors).toEqual([]);
  } finally {
    checks.open();
    longRun.open();
    await pi.dispose();
  }
});

it("delivers once when a real Pi reloads between sending a wake and starting it", async () => {
  let reloads = 0;
  const host: { reload?: () => Promise<void> } = {};
  const pi = await startRealPi({
    // Runs after pi-until's own handler. Pi starts what that one sent only
    // when every agent_settled handler is done.
    extend: (api) => {
      api.on("agent_settled", async () => {
        if (reloads > 0) return;
        reloads += 1;
        await host.reload?.();
      });
      registerLongRun(api, async () => {
        await vi.waitFor(() => expect(finished(branch())).toHaveLength(2));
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
      fauxAssistantMessage("An extra turn nobody needed."),
    ],
    until: { runCheck: async () => ({ code: 0, killed: false }) },
  });
  const branch = () => pi.session.sessionManager.getBranch();
  host.reload = async () => pi.session.reload();
  try {
    await pi.session.prompt("Start.");
    await pi.session.waitForIdle();
    expect(reloads).toBe(1);
    const entries = branch();
    expect(
      entries.filter(
        (entry) =>
          entry.type === "custom" && entry.customType === "pi-until-wakes-sent"
      )
    ).toMatchObject([
      { data: { followUpIds: [expect.any(String), expect.any(String)] } },
    ]);
    expect(
      entries.filter((entry) => entry.type === "custom_message")
    ).toMatchObject([
      { details: { receipts: [{ label: "first" }, { label: "second" }] } },
    ]);
    expect(pi.errors).toEqual([]);
  } finally {
    await pi.dispose();
  }
});
