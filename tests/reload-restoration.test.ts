import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";

import * as handoff from "../src/handoff.ts";
import { newestSuspension, SUSPENDED_ENTRY_TYPE } from "../src/suspension.ts";
import { FakeSession } from "./fake-pi.ts";
import type { FakeExtension, SentMessage } from "./fake-pi.ts";
import { closeWakeSessions, setUp } from "./wake-session.ts";

vi.mock("../src/handoff.ts", { spy: true });
const actual = await vi.importActual<typeof handoff>("../src/handoff.ts");

const directories: string[] = [];
const releases: (() => void)[] = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  await closeWakeSessions();
  vi.resetAllMocks();
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { force: true, recursive: true }))
  );
});

type WakeSession = Awaited<ReturnType<typeof setUp>>;

const mailbox = async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-until-restoration-"));
  directories.push(directory);
  return directory;
};

const signal = () => {
  let send: (() => void) | undefined;
  const sent = new Promise<void>((resolve) => {
    send = resolve;
  });
  releases.push(() => send?.());
  return { send: () => send?.(), sent };
};

/**
 * Stop the next call of one mailbox step, before or after its own work, until
 * `release` runs. Later calls go through.
 */
const hold = <Args extends unknown[], Result>(
  step: MockInstance<(...args: Args) => Promise<Result>>,
  original: (...args: Args) => Promise<Result>,
  { after = false } = {}
) => {
  const entered = signal();
  const release = signal();
  step.mockImplementationOnce(async (...args) => {
    const done = after ? { result: await original(...args) } : undefined;
    entered.send();
    await release.sent;
    return done === undefined ? original(...args) : done.result;
  });
  return { entered: entered.sent, release: release.send };
};

/** A session with an unfinished watch and one wake nobody saw, then quit. */
const quitWithWork = async (directory: string) => {
  const parent = await setUp({ handoff: { directory } });
  await parent.finish("finished");
  await parent.call({ action: "start", condition: "false", label: "waiting" });
  await parent.extension.shutdown("quit", parent.ctx);
  return parent;
};

const labels = (messages: readonly SentMessage[]) =>
  messages.map(
    ({ message }) => /^Label: (?<label>.*)$/mu.exec(message.content)?.[1]
  );

const watching = async (pi: WakeSession) => {
  const listed = await pi.call({ action: "list" });
  return listed.details !== undefined && "watches" in listed.details
    ? listed.details.watches
        .filter((watch) => watch.status === "running")
        .map((watch) => watch.label)
    : [];
};

const suspensions = (session: FakeSession) =>
  session.entries.filter(
    (entry) =>
      entry.type === "custom" && entry.customType === SUSPENDED_ENTRY_TYPE
  ).length;

/** Every chance to send again: the wait runs out and runs settle. */
const letItRepeat = async (pi: WakeSession) => {
  await pi.settle();
  pi.clock.increment(120_000);
  await pi.settle();
};

/** Reload in the middle of the held step, then let that step finish. */
const reloadDuring =
  (step: ReturnType<typeof hold>) => async (extension: FakeExtension) => {
    await step.entered;
    const stopping = extension.shutdown("reload");
    step.release();
    await stopping;
  };

const reopen = async () => {
  const directory = await mailbox();
  const { session } = await quitWithWork(directory);
  return { options: { handoff: { directory } }, session };
};

describe("a /reload that interrupts a reopened session's restoration", () => {
  it.each([false, true])(
    "leaves the quit entry in charge while nothing is restored (mailbox consumed: %s)",
    async (after) => {
      const { options, session } = await reopen();
      const written = suspensions(session);
      const first = await setUp(options, session, {
        idle: true,
        interrupt: reloadDuring(
          hold(vi.mocked(handoff.consumeOwnHandoff), actual.consumeOwnHandoff, {
            after,
          })
        ),
      });
      expect(first.extension.messages).toEqual([]);
      expect(suspensions(session)).toBe(written);
      expect(newestSuspension(session.entries)).toMatchObject({
        reason: "quit",
        terminalFollowUps: [expect.anything()],
      });

      const next = await setUp(options, session, {
        idle: true,
        reason: "reload",
      });
      expect(labels(next.extension.messages)).toEqual(["finished"]);
      expect(await watching(next)).toEqual(["waiting"]);
      await letItRepeat(next);
      expect(next.extension.messages).toHaveLength(1);
    }
  );

  it.each([
    ["late", []],
    ["never", ["finished"]],
  ])(
    "carries a wake it had just sent, when Pi starts that copy %s",
    async (start, sentAgain) => {
      const { options, session } = await reopen();
      const first = await setUp(
        { ...options, acknowledgeMessages: false },
        session,
        {
          idle: true,
          interrupt: reloadDuring(
            hold(
              vi.mocked(handoff.completeOwnHandoff),
              actual.completeOwnHandoff
            )
          ),
        }
      );
      const [copy] = first.extension.messages;
      if (copy === undefined) throw new Error("expected a sent message");
      expect(newestSuspension(session.entries)).toMatchObject({
        reason: "reload",
        terminalFollowUps: [expect.anything()],
      });

      const next = await setUp(options, session, {
        idle: true,
        reason: "reload",
      });
      expect(await watching(next)).toEqual(["waiting"]);
      expect(next.extension.messages).toEqual([]);
      if (start === "late") await next.extension.startMessage(copy, next.ctx);
      await letItRepeat(next);
      await letItRepeat(next);
      expect(labels(next.extension.messages)).toEqual(sentAgain);
    }
  );
});

describe("a /reload that interrupts a successor taking over", () => {
  /** Reload the successor during one mailbox step, then start it again. */
  const takeOver = async (step: ReturnType<typeof hold>) => {
    const directory = await mailbox();
    const parent = await quitWithWork(directory);
    const session = new FakeSession();
    const options = {
      handoff: {
        directory,
        predecessorId: parent.session.id,
        successorId: session.id,
      },
    };
    const successor = await setUp(options, session, {
      interrupt: reloadDuring(step),
    });
    expect(successor.extension.messages).toEqual([]);
    const reloaded = newestSuspension(session.entries);
    const next = await setUp(options, session, {
      idle: true,
      reason: "reload",
    });
    await vi.waitFor(async () =>
      expect(await watching(next)).toEqual(["waiting"])
    );
    await letItRepeat(next);
    expect(labels(next.extension.messages)).toEqual(["finished"]);
    return reloaded;
  };

  it("leaves a claimed handoff to the next instance, not the reload entry", async () => {
    // Only a quit forwards a captured claim. After a reload the claim file is
    // still this session's, and the next instance adopts from it.
    const reloaded = await takeOver(
      hold(vi.mocked(handoff.claimHandoff), actual.claimHandoff, {
        after: true,
      })
    );
    expect(reloaded).toMatchObject({ reason: "reload", watches: [] });
    expect(reloaded?.terminalFollowUps).toBeUndefined();
    expect(reloaded?.handoff).toBeUndefined();
  });

  it("carries the wakes it had just adopted", async () => {
    const reloaded = await takeOver(
      hold(vi.mocked(handoff.completeHandoff), actual.completeHandoff)
    );
    expect(reloaded).toMatchObject({
      reason: "reload",
      terminalFollowUps: [expect.anything()],
      watches: [expect.anything()],
    });
  });
});
