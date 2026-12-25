import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";
import { SimulatedClock } from "xstate";

import { initialFacts } from "../src/domain.ts";
import type { WatchDefinition, WatchFacts } from "../src/domain.ts";
import { publishHandoff } from "../src/handoff.ts";
import { suspensionData } from "../src/suspension.ts";
import type { PersistedWatch } from "../src/suspension.ts";
import { FakeSession, loadExtension, receiptOf } from "./fake-pi.ts";
import type { FakeExtension, UntilToolParams } from "./fake-pi.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const roots: string[] = [];
const extensions: FakeExtension[] = [];
afterEach(async () => {
  await Promise.all(extensions.splice(0).map((e) => e.shutdown("new")));
  await Promise.all(
    roots.splice(0).map((p) => rm(p, { recursive: true, force: true }))
  );
});

const dir = async () => {
  const d = await mkdtemp(join(tmpdir(), "until-coverage-"));
  roots.push(d);
  return d;
};

const call = async (
  ext: FakeExtension,
  session: FakeSession,
  params: UntilToolParams
) =>
  ext.tool(
    "t",
    params,
    new AbortController().signal,
    undefined,
    session.context().ctx
  );

const list = async (ext: FakeExtension, session: FakeSession) => {
  const { details } = await call(ext, session, { action: "list" });
  if (!details || !("watches" in details)) throw new Error("expected list");
  return {
    details,
    running: details.watches
      .filter((w) => w.status === "running")
      .map((w) => w.id)
      .sort(),
  };
};
const never = async () => ({ code: 1, killed: false });

const until = (
  over: Partial<Extract<WatchDefinition, { kind: "until" }>> = {}
): WatchDefinition => ({
  kind: "until",
  label: "inert",
  intervalMs: MIN,
  gate: { command: "secret-cmd", cwd: tmpdir(), checkTimeoutMs: 30_000 },
  wake: "agent",
  ...over,
});
const recurring = (
  startedAt: number,
  intervalMs: number,
  expiresAt: number
): WatchDefinition => ({
  kind: "recurring",
  label: "digest",
  first: "afterInterval",
  jitter: false,
  intervalMs,
  expiresAt,
  snapshot: {
    capturedAt: startedAt,
    contextRefs: [],
    instruction: "secret-instruction",
    origin: { sessionId: "parent" },
    quickRef: "q",
  },
});
const watchOf = (
  definition: WatchDefinition,
  id: string,
  startedAt: number,
  facts: Partial<WatchFacts> = {}
): PersistedWatch => ({
  definition,
  facts: { ...initialFacts(definition, id, startedAt), ...facts },
});

const load = (
  session: FakeSession,
  clock: SimulatedClock,
  directory: string,
  predecessorId?: string
) => {
  const ext = loadExtension(session, {
    clock,
    runCheck: never,
    handoff: {
      directory,
      waitMs: 20,
      ...(predecessorId ? { predecessorId, successorId: session.id } : {}),
    },
  });
  extensions.push(ext);
  return { ext, session, clock, directory, ...session.context() };
};
type Owner = ReturnType<typeof load>;
const watching = async (s: Owner, predecessorId = "parent") => {
  await vi.waitFor(async () => {
    const { details } = await list(s.ext, s.session);
    expect(details).toMatchObject({
      handoffPending: { phase: "watching", predecessorId },
    });
  });
};
const overdue = async (session = new FakeSession()) => {
  const clock = new SimulatedClock();
  clock.set(Date.now());
  const s = load(session, clock, await dir(), "parent");
  await s.ext.sessionStart("startup", s.ctx);
  await watching(s);
  return s;
};
const arm = async (
  s: Owner,
  condition = "secret-cmd",
  timeoutSeconds?: number
) =>
  receiptOf(
    await call(s.ext, s.session, {
      action: "start",
      condition,
      cwd: tmpdir(),
      intervalSeconds: 60,
      ...(timeoutSeconds ? { timeoutSeconds } : {}),
    })
  );
const publish = async (
  s: Owner,
  watches: PersistedWatch[] = [watchOf(until(), "old", s.clock.now())],
  chain = false
) => {
  await publishHandoff(
    s.directory,
    suspensionData(watches, s.clock.now(), "quit", "parent"),
    chain
      ? { predecessorId: "grandparent", notBefore: new Date(0).toISOString() }
      : undefined
  );
};
const settled = async (s: Owner) => {
  await vi.waitFor(async () => {
    const { details } = await list(s.ext, s.session);
    expect(details).not.toHaveProperty("handoffPending");
  });
  return list(s.ext, s.session);
};
it("keeps the inherited machine alarm at its original state deadline", async () => {
  const s = await overdue();
  const def = {
    id: "trip",
    initial: "home",
    sensors: { left: { condition: "secret-left", intervalSeconds: 60 } },
    states: {
      home: {
        on: { left: "airport" },
        after: { seconds: 7200, target: "late" },
      },
      airport: { final: true as const },
      late: { final: true as const, entry: [{ wake: "you are late" }] },
    },
  };
  // The inherited alarm has only ten minutes left.
  const t0 = s.clock.now() - 110 * MIN;
  const definition: WatchDefinition = {
    kind: "machine",
    label: "trip",
    checkTimeoutMs: 30_000,
    cwd: tmpdir(),
    intervalMs: MIN,
    machine: def,
  };
  const inherited = watchOf(definition, "oldmach", t0, {
    machine: {
      sensorDueAt: { left: s.clock.now() },
      snapshot: {
        enteredAt: t0,
        history: [{ enteredAt: t0, state: "home", via: { kind: "initial" } }],
        state: "home",
        version: 1,
      },
    },
  });
  const local = receiptOf(
    await call(s.ext, s.session, {
      action: "machine",
      definition: structuredClone(def),
      cwd: tmpdir(),
    })
  );

  await publish(s, [inherited]);
  const { running } = await settled(s);
  expect(running).toEqual([local.id, "oldmach"].sort());
  s.clock.increment(10 * MIN);
  await vi.waitFor(() =>
    expect(s.ext.messages[0]?.message.content).toContain("you are late")
  );
});

it.each([
  {
    name: "last tick before expiry",
    interval: 6 * HOUR,
    delay: 30 * MIN,
    life: 36 * MIN,
    pending: false,
  },
  {
    name: "owed daily tick",
    interval: 24 * HOUR,
    delay: -5 * MIN,
    life: 6 * 24 * HOUR,
    pending: true,
  },
  {
    name: "tick exactly at replacement expiry",
    interval: HOUR,
    delay: 45 * MIN,
    life: HOUR,
    pending: false,
  },
  {
    name: "tick more than 30 minutes earlier",
    interval: HOUR,
    delay: 29 * MIN,
    life: 2 * HOUR,
    pending: false,
  },
])(
  "preserves the inherited $name",
  async ({ interval, delay, life, pending }) => {
    const s = await overdue();
    const now = s.clock.now();
    const started = now + delay - interval;
    const definition = recurring(started, interval, now + life);
    await call(s.ext, s.session, {
      action: "repeat",
      instruction: "secret-instruction",
      quickRef: "q",
      jitter: false,
      intervalSeconds: interval / 1000,
      timeoutSeconds: life / 1000,
    });
    await publish(s, [
      watchOf(definition, "old", started, {
        deliveryPending: pending,
        nextDueAt: now + delay,
      }),
    ]);
    const { running } = await settled(s);
    expect(running).toContain("old");
    if (delay > 0) s.clock.increment(delay);
    await vi.waitFor(() => expect(s.ext.messages).toHaveLength(1));
  }
);

it("allows exactly 30 minutes of recurring drift even with a shorter test wait", async () => {
  const s = await overdue();
  const now = s.clock.now();
  const started = now - 30 * MIN;
  const local = receiptOf(
    await call(s.ext, s.session, {
      action: "repeat",
      instruction: "secret-instruction",
      quickRef: "q",
      jitter: false,
      intervalSeconds: 3600,
      timeoutSeconds: 7200,
    })
  );
  await publish(s, [
    watchOf(recurring(started, HOUR, now + 2 * HOUR), "old", started),
  ]);
  const { running } = await settled(s);
  expect(running).toEqual([local.id]);
});

it("only warns about unmatched watches sharing a task, after all matches", async () => {
  const s = await overdue();
  const local = await arm(s);
  const unrelated = await arm(s, "independent");
  const now = s.clock.now();
  const other = until({
    gate: { command: "other", cwd: tmpdir(), checkTimeoutMs: 30000 },
  });
  await publish(s, [
    watchOf(other, "other", now),
    watchOf(until({ wake: "notify" }), "near", now),
    watchOf(until(), "old", now),
  ]);
  const { running } = await settled(s);
  expect(running).toEqual([local.id, unrelated.id, "near", "other"].sort());
  expect(s.notify).not.toHaveBeenCalledWith(
    expect.stringContaining("kept both"),
    "warning"
  );
});

it("matches active work on a second link even before its wait expires", async () => {
  const s = await overdue();
  const parent = await arm(s);
  const grand = await arm(s, "grand");
  const now = s.clock.now();
  const definition = until({
    gate: { command: "grand", cwd: tmpdir(), checkTimeoutMs: 30000 },
  });
  await publishHandoff(
    s.directory,
    suspensionData(
      [watchOf(definition, "grandold", now)],
      now,
      "quit",
      "grandparent"
    )
  );
  await publish(s, [watchOf(until(), "old", now)], true);
  const { running } = await settled(s);
  expect(running).toEqual([parent.id, grand.id].sort());
});

it("omits covered ids from the next link's overdue inventory", async () => {
  const s = await overdue();
  await arm(s);
  await publish(s, [watchOf(until(), "old", s.clock.now())], true);
  await watching(s, "grandparent");
  const { details } = await list(s.ext, s.session);
  expect(details).toMatchObject({ handoffPending: { watches: [] } });
});

it.each(["reload", "restart"] as const)(
  "matches a replacement carried through a second %s",
  async (mode) => {
    const s = await overdue();
    const local = await arm(s);
    const reload = mode === "reload";
    await s.ext.shutdown(reload ? "reload" : "quit");
    const next = load(
      reload ? s.session : s.session.fork(),
      s.clock,
      s.directory,
      reload ? undefined : s.session.id
    );
    await next.ext.sessionStart(reload ? "reload" : "startup", next.ctx);
    await watching(next);
    const before = await list(next.ext, next.session);
    expect(before.running).toEqual([local.id]);
    await publish(next);
    const { running } = await settled(next);
    expect(running).toEqual([local.id]);
  }
);

it("does not revive a covered id on manual resume or mark it finished", async () => {
  const s = await overdue();
  const local = await arm(s);
  await publish(s);
  await settled(s);
  const resume = s.ext.commands.get("until-resume");
  if (!resume) throw new Error("missing command");
  await resume("", s.ctx);
  const { running } = await list(s.ext, s.session);
  expect(running).toEqual([local.id]);
  expect(s.ext.appendEntry).not.toHaveBeenCalledWith(
    "pi-until-finished",
    expect.anything()
  );
});

it("does not report covered work as missing after claim cleanup fails", async () => {
  const s = await overdue();
  await arm(s);
  await writeFile(join(s.directory, "receipts"), "not a directory");
  await publish(s);
  await vi.waitFor(() =>
    expect(s.notify).toHaveBeenCalledWith(
      expect.stringContaining("Needs re-arming: none"),
      "error"
    )
  );
});

it("removes cancelled ids and filters expired fork inventory while overdue", async () => {
  const clock = new SimulatedClock();
  clock.set(Date.now());
  const parent = load(new FakeSession(), clock, await dir());
  const cancelled = await arm(parent);
  const expiring = await arm(parent, "expiring", 5);
  await call(parent.ext, parent.session, {
    action: "cancel",
    id: cancelled.id,
  });
  const s = await overdue(parent.session.fork());
  const before = await list(s.ext, s.session);
  expect(before.details).toMatchObject({
    handoffPending: { watches: [{ id: expiring.id }] },
  });
  s.clock.increment(10000);
  const after = await list(s.ext, s.session);
  expect(after.details).toMatchObject({ handoffPending: { watches: [] } });
  expect(parent.ext.appendEntry).toHaveBeenCalledWith("pi-until-cancelled", {
    id: cancelled.id,
  });
});

it("does not offer a cancelled local replacement for re-arming", async () => {
  const s = await overdue();
  const local = await arm(s);
  await call(s.ext, s.session, { action: "cancel", id: local.id });
  const { details } = await list(s.ext, s.session);
  expect(details).toMatchObject({ handoffPending: { watches: [] } });
});

it.each(["reload", "quit"] as const)(
  "ordinary %s without a handoff preserves deliberately identical watches",
  async (reason) => {
    const clock = new SimulatedClock();
    clock.set(Date.now());
    const s = load(new FakeSession(), clock, await dir());
    await s.ext.sessionStart("startup", s.ctx);
    const first = await arm(s);
    const second = await arm(s);
    await s.ext.shutdown(reason);
    const next = load(s.session, clock, s.directory);
    // Exercise the match pool even if a local actor precedes restoration.
    const local = await arm(next);
    await next.ext.sessionStart(
      reason === "reload" ? "reload" : "startup",
      next.ctx
    );
    const { running } = await settled(next);
    expect(running).toEqual([first.id, second.id, local.id].sort());
  }
);
