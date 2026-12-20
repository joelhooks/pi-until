import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SimulatedClock } from "xstate";

import type { UntilParameters } from "../src/command.ts";
import { newestSuspension } from "../src/suspension.ts";
import { FakeSession, loadExtension, receiptOf } from "./fake-pi.ts";
import type { FakeExtension } from "./fake-pi.ts";
import { HOUR, fakeWorld, tripDefinition } from "./trip-fixture.ts";

const live: FakeExtension[] = [];
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    live.splice(0).map((extension) => extension.shutdown("new"))
  );
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { force: true, recursive: true }))
  );
});

const mailbox = async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-until-machine-"));
  directories.push(directory);
  return directory;
};

/** A simulated clock that starts at wall time, so handoff timestamps order. */
const wallClock = () => {
  const clock = new SimulatedClock();
  clock.set(Date.now());
  return clock;
};

const call = async (
  extension: FakeExtension,
  ctx: ExtensionContext,
  params: UntilParameters
) =>
  extension.tool(
    params.action,
    params,
    new AbortController().signal,
    undefined,
    ctx
  );

const armTrip = async (
  extension: FakeExtension,
  ctx: ExtensionContext,
  extra: Partial<UntilParameters> = {}
) =>
  receiptOf(
    await call(extension, ctx, {
      action: "machine",
      definition: structuredClone(tripDefinition),
      label: "Airport trip",
      timeoutSeconds: 2 * 86_400,
      ...extra,
    })
  );

const statusOf = async (
  extension: FakeExtension,
  ctx: ExtensionContext,
  id: string
) => receiptOf(await call(extension, ctx, { action: "status", id }));

const waitForState = async (
  extension: FakeExtension,
  ctx: ExtensionContext,
  id: string,
  state: string
) => {
  await vi.waitFor(async () => {
    const receipt = await statusOf(extension, ctx, id);
    expect(receipt.state).toBe(state);
  });
};

const machineWakes = (extension: FakeExtension) =>
  extension.messages.filter(
    (sent) => sent.message.customType === "pi-until-machine"
  );

/** Drive the trip from home to landed. Returns when Joel's landing woke the agent. */
const flyToLanded = async (
  extension: FakeExtension,
  ctx: ExtensionContext,
  clock: SimulatedClock,
  world: ReturnType<typeof fakeWorld>,
  id: string
) => {
  world.set("left-home");
  clock.increment(30_000);
  await waitForState(extension, ctx, id, "left-home");
  world.set("at-airport");
  clock.increment(60_000);
  await waitForState(extension, ctx, id, "at-airport");
  world.set("landed");
  clock.increment(120_000);
  await waitForState(extension, ctx, id, "landed");
};

describe("until action=machine", () => {
  it("runs the trip: notify goes to the UI, wake goes through the arbiter, final completes", async () => {
    const clock = wallClock();
    const world = fakeWorld();
    const session = new FakeSession();
    const extension = loadExtension(session, {
      clock,
      runCheck: world.runCheck,
    });
    live.push(extension);
    const { ctx, notify } = session.context({ idle: true });
    await extension.sessionStart("startup", ctx);

    const started = await call(extension, ctx, {
      action: "machine",
      definition: structuredClone(tripDefinition),
      label: "Airport trip",
      timeoutSeconds: 2 * 86_400,
    });
    const receipt = receiptOf(started);
    expect(receipt).toMatchObject({
      kind: "machine",
      label: "Airport trip",
      progress: "Home",
      state: "home",
      status: "running",
    });
    expect(started.content[0]?.text).toContain("in state home (Home)");
    expect(started.content[0]?.text).toContain("A crash or reboot ends it");
    expect(notify).toHaveBeenCalledWith(
      "Airport trip: Trip watch armed",
      "info"
    );

    await flyToLanded(extension, ctx, clock, world, receipt.id);
    expect(notify).toHaveBeenCalledWith("Airport trip: At the airport", "info");
    expect(notify).toHaveBeenCalledWith("Airport trip: Landed", "info");
    await vi.waitFor(() => {
      expect(machineWakes(extension)).toHaveLength(1);
    });
    const [landed] = machineWakes(extension);
    expect(landed?.options).toEqual({
      deliverAs: "followUp",
      triggerTurn: true,
    });
    expect(landed?.message.content).toContain("Joel landed.");
    expect(landed?.message.content).toContain("- State: landed (Landed)");
    // Notify-only actions never start a turn.
    expect(extension.messages).toHaveLength(1);

    const list = await call(extension, ctx, { action: "list" });
    expect(list.content[0]?.text).toContain("state=landed (Landed)");
    const status = await call(extension, ctx, {
      action: "status",
      id: receipt.id,
    });
    expect(status.content[0]?.text).toContain("State: landed (Landed)");
    expect(status.content[0]?.text).toContain("History:");
    expect(status.content[0]?.text).toMatch(/left-home \(via left-home\)/u);

    await extension.agentSettled(ctx);
    world.set("arrived");
    clock.increment(60_000);
    await vi.waitFor(() => {
      expect(machineWakes(extension)).toHaveLength(2);
    });
    expect(machineWakes(extension)[1]?.message.content).toContain(
      "Joel arrived. Close out the trip."
    );
    expect(machineWakes(extension)[1]?.message.content).toContain(
      "This is a final state; the watch is complete."
    );
    const done = await statusOf(extension, ctx, receipt.id);
    expect(done).toMatchObject({ state: "arrived", status: "completed" });

    // Telemetry keeps hashes only.
    const startedEvent = extension.telemetry.find(
      (event) => event.event === "started"
    );
    expect(startedEvent).toMatchObject({ watchKind: "machine" });
    expect(JSON.stringify(extension.telemetry)).not.toContain("trip/");
    expect(extension.telemetry).toContainEqual(
      expect.objectContaining({ event: "finished", status: "completed" })
    );
  });

  it("holds a machine wake while Pi compacts", async () => {
    const clock = wallClock();
    const world = fakeWorld();
    const session = new FakeSession();
    const extension = loadExtension(session, {
      clock,
      compactionGraceMs: 1_000,
      runCheck: world.runCheck,
    });
    live.push(extension);
    const { ctx } = session.context({ idle: true });
    await extension.sessionStart("startup", ctx);
    const { id } = await armTrip(extension, ctx);

    await extension.compactionStart(ctx);
    await flyToLanded(extension, ctx, clock, world, id);
    expect(machineWakes(extension)).toHaveLength(0);

    await extension.compactionEnd(ctx);
    clock.increment(1_000);
    await vi.waitFor(() => {
      expect(machineWakes(extension)).toHaveLength(1);
    });
  });

  it("refuses a bad definition with the parser's message", async () => {
    const session = new FakeSession();
    const extension = loadExtension(session, {
      runCheck: fakeWorld().runCheck,
    });
    live.push(extension);
    const { ctx } = session.context({ idle: true });
    const broken = structuredClone(tripDefinition);
    broken.states.home.on["left-home"] = "nowhere";

    await expect(
      call(extension, ctx, { action: "machine", definition: broken })
    ).rejects.toThrow(
      'machine watch states.home.on.left-home: unknown target state "nowhere"'
    );
    await expect(call(extension, ctx, { action: "machine" })).rejects.toThrow(
      "definition is required for action=machine"
    );
    await expect(
      call(extension, ctx, {
        action: "machine",
        condition: "true",
        definition: structuredClone(tripDefinition),
      })
    ).rejects.toThrow("remove condition");
    const list = await call(extension, ctx, { action: "list" });
    expect(list.content[0]?.text).toBe("No pi-until watches.");
  });

  it("cancels mid-trip and drops its queued wake", async () => {
    const clock = wallClock();
    const world = fakeWorld();
    const session = new FakeSession();
    const extension = loadExtension(session, {
      clock,
      runCheck: world.runCheck,
    });
    live.push(extension);
    const { ctx } = session.context({ idle: true });
    await extension.sessionStart("startup", ctx);
    const { id } = await armTrip(extension, ctx);

    // An agent run owns the session, so the landing wake waits in the queue.
    await extension.agentStart(ctx);
    await flyToLanded(extension, ctx, clock, world, id);
    const queued = await call(extension, ctx, { action: "list" });
    expect(queued.content[0]?.text).toMatch(/arbiter: .* 1 queued/u);
    const cancelled = receiptOf(
      await call(extension, ctx, { action: "cancel", id })
    );
    expect(cancelled).toMatchObject({ state: "landed", status: "cancelled" });

    await extension.agentSettled(ctx);
    clock.increment(5_000);
    expect(machineWakes(extension)).toHaveLength(0);
    const checks = world.runCheck.mock.calls.length;
    world.set("arrived");
    clock.increment(3 * HOUR);
    // No sensor runs and no timer fires after cancellation.
    expect(world.runCheck.mock.calls.length).toBe(checks);
    expect(machineWakes(extension)).toHaveLength(0);
  });

  it("wakes the agent once when the trip expires short of a final state", async () => {
    const clock = wallClock();
    const world = fakeWorld();
    const session = new FakeSession();
    const extension = loadExtension(session, {
      clock,
      runCheck: world.runCheck,
    });
    live.push(extension);
    const { ctx } = session.context({ idle: true });
    await extension.sessionStart("startup", ctx);
    const { id } = await armTrip(extension, ctx, { timeoutSeconds: 120 });

    clock.increment(120_000);
    await vi.waitFor(() => {
      expect(machineWakes(extension)).toHaveLength(1);
    });
    expect(machineWakes(extension)[0]?.message.content).toContain(
      "The machine watch expired before reaching a final state."
    );
    expect(await statusOf(extension, ctx, id)).toMatchObject({
      state: "home",
      status: "expired",
    });
  });
});

describe("machine watch survival", () => {
  it("survives /reload mid-trip in the same state with its timer anchored", async () => {
    const clock = wallClock();
    const world = fakeWorld();
    const session = new FakeSession();
    const first = loadExtension(session, { clock, runCheck: world.runCheck });
    const { ctx } = session.context({ idle: true });
    await first.sessionStart("startup", ctx);
    const { id } = await armTrip(first, ctx);
    await flyToLanded(first, ctx, clock, world, id);
    const landedReceipt = await statusOf(first, ctx, id);
    const landedAt = Date.parse(
      landedReceipt.machineHistory?.at(-1)?.enteredAt ?? ""
    );
    await vi.waitFor(() => {
      expect(machineWakes(first)).toHaveLength(1);
    });
    await first.agentSettled(ctx);
    await first.shutdown("reload", ctx);
    expect(newestSuspension(session.entries)).toMatchObject({
      reason: "reload",
      watches: [
        {
          definition: { kind: "machine" },
          facts: { id, machine: { snapshot: { state: "landed" } } },
        },
      ],
    });

    const second = loadExtension(session, { clock, runCheck: world.runCheck });
    live.push(second);
    await second.sessionStart("reload", ctx);
    const restored = await statusOf(second, ctx, id);
    expect(restored).toMatchObject({
      reloads: 1,
      state: "landed",
      status: "running",
    });
    expect(restored.machineHistory?.map((entry) => entry.state)).toEqual([
      "home",
      "left-home",
      "at-airport",
      "landed",
    ]);
    // Resuming re-enters nothing, so the landing wake does not repeat.
    expect(machineWakes(second)).toHaveLength(0);

    clock.increment(landedAt + 2 * HOUR - clock.now());
    await vi.waitFor(() => {
      expect(machineWakes(second)).toHaveLength(1);
    });
    expect(machineWakes(second)[0]?.message.content).toContain(
      `- Entered: ${new Date(landedAt + 2 * HOUR).toISOString()}`
    );
    expect(await statusOf(second, ctx, id)).toMatchObject({ state: "overdue" });
  });

  it("survives quit and reopening the same session, firing a timer that fell due while closed", async () => {
    const directory = await mailbox();
    const clock = wallClock();
    const world = fakeWorld();
    const session = new FakeSession();
    const first = loadExtension(session, {
      clock,
      handoff: { directory },
      runCheck: world.runCheck,
    });
    const { ctx } = session.context({ idle: true });
    await first.sessionStart("startup", ctx);
    const { id } = await armTrip(first, ctx);
    await flyToLanded(first, ctx, clock, world, id);
    const landedReceipt = await statusOf(first, ctx, id);
    const landedAt = Date.parse(
      landedReceipt.machineHistory?.at(-1)?.enteredAt ?? ""
    );
    await vi.waitFor(() => {
      expect(machineWakes(first)).toHaveLength(1);
    });
    await first.agentSettled(ctx);
    await first.shutdown("quit", ctx);

    // Pi stays closed past the landing deadline.
    clock.increment(3 * HOUR);
    const second = loadExtension(session, {
      clock,
      handoff: { directory },
      runCheck: world.runCheck,
    });
    live.push(second);
    const reopened = session.context({ idle: true });
    await second.sessionStart("startup", reopened.ctx);
    expect(reopened.notify).toHaveBeenCalledWith(
      "pi-until resumed 1 watch after Pi restarted this session",
      "info"
    );
    await vi.waitFor(() => {
      expect(machineWakes(second)).toHaveLength(1);
    });
    expect(machineWakes(second)[0]?.message.content).toContain(
      "Landed two hours ago and not arrived."
    );
    expect(machineWakes(second)[0]?.message.content).toContain(
      `- Entered: ${new Date(landedAt + 2 * HOUR).toISOString()}`
    );
    const restored = await statusOf(second, reopened.ctx, id);
    expect(restored).toMatchObject({ state: "overdue", status: "running" });
    expect(restored.machineHistory?.at(-1)).toMatchObject({
      state: "overdue",
      via: "after",
    });
  });

  it("hands a mid-trip watch to a declared successor session", async () => {
    const directory = await mailbox();
    const clock = wallClock();
    const world = fakeWorld();
    const parent = new FakeSession();
    const first = loadExtension(parent, {
      clock,
      handoff: { directory },
      runCheck: world.runCheck,
    });
    const { ctx } = parent.context({ idle: true });
    await first.sessionStart("startup", ctx);
    const { id } = await armTrip(first, ctx);
    world.set("left-home");
    clock.increment(30_000);
    await waitForState(first, ctx, id, "left-home");
    await first.shutdown("quit", ctx);

    const child = new FakeSession();
    const second = loadExtension(child, {
      clock,
      handoff: { directory, predecessorId: parent.id, successorId: child.id },
      runCheck: world.runCheck,
    });
    live.push(second);
    const childContext = child.context({ idle: true });
    await second.sessionStart("startup", childContext.ctx);
    await waitForState(second, childContext.ctx, id, "left-home");

    world.set("at-airport");
    clock.increment(60_000);
    await waitForState(second, childContext.ctx, id, "at-airport");
    expect(childContext.notify).toHaveBeenCalledWith(
      "Airport trip: At the airport",
      "info"
    );
  });
});
