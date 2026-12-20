import { describe, expect, it, vi } from "vitest";
import { createActor, SimulatedClock } from "xstate";

import { initialFacts } from "../src/domain.ts";
import type { MachineDefinition, WatchFacts } from "../src/domain.ts";
import { shortestIntervalMs } from "../src/machine-sensing.ts";
import { parseMachineWatchDef } from "../src/machine-watch.ts";
import { createWatchMachine } from "../src/machine.ts";
import type { MachineActionEmitted, RunUntilCheck } from "../src/machine.ts";
import { HOUR, fakeWorld, tripDefinition } from "./trip-fixture.ts";

const definitionOf = (
  overrides: Partial<MachineDefinition> = {}
): MachineDefinition => {
  const machine = parseMachineWatchDef(structuredClone(tripDefinition));
  return {
    checkTimeoutMs: 100,
    cwd: process.cwd(),
    intervalMs: shortestIntervalMs(machine),
    kind: "machine",
    label: "trip",
    machine,
    ...overrides,
  };
};

const startTrip = (
  runCheck: RunUntilCheck,
  options: {
    readonly definition?: MachineDefinition;
    readonly facts?: Partial<WatchFacts>;
  } = {}
) => {
  const clock = new SimulatedClock();
  const definition = options.definition ?? definitionOf();
  const actor = createActor(createWatchMachine(runCheck, clock), {
    clock,
    input: {
      definition,
      facts: {
        ...initialFacts(definition, "trip1", clock.now()),
        ...options.facts,
      },
    },
  });
  const actions: MachineActionEmitted["action"][] = [];
  actor.on("machine.action", (event) => {
    actions.push(event.action);
  });
  actor.start();
  const state = () => actor.getSnapshot().context.facts.machine?.snapshot.state;
  /** Let pending checks resolve, then wait until the actor sleeps again. */
  const settle = async () => {
    await vi.waitFor(() => {
      const snapshot = actor.getSnapshot();
      expect(
        snapshot.status === "done" || snapshot.matches({ active: "waiting" })
      ).toBe(true);
    });
  };
  return { actions, actor, clock, settle, state };
};

describe("machine watch lifecycle", () => {
  it("walks the trip end to end with a fake clock and fake checks", async () => {
    const world = fakeWorld();
    const trip = startTrip(world.runCheck);
    await trip.settle();
    expect(trip.state()).toBe("home");
    expect(trip.actions.map((action) => action.text)).toEqual([
      "Trip watch armed",
    ]);
    // Only the current state's sensor runs.
    expect(world.commands()).toEqual(["test -f trip/left"]);

    world.set("left-home");
    trip.clock.increment(30_000);
    await trip.settle();
    expect(trip.state()).toBe("left-home");

    world.set("at-airport");
    trip.clock.increment(60_000);
    await trip.settle();
    expect(trip.state()).toBe("at-airport");

    world.set("landed");
    trip.clock.increment(120_000);
    await trip.settle();
    expect(trip.state()).toBe("landed");

    world.set("arrived");
    trip.clock.increment(60_000);
    await trip.settle();

    const snapshot = trip.actor.getSnapshot();
    expect(snapshot.status).toBe("done");
    expect(snapshot.value).toBe("completed");
    expect(trip.state()).toBe("arrived");
    expect(
      trip.actions.map((action) => [action.kind, action.state, action.text])
    ).toEqual([
      ["notify", "home", "Trip watch armed"],
      ["notify", "at-airport", "At the airport"],
      ["wake", "landed", "Joel landed."],
      ["notify", "landed", "Landed"],
      ["wake", "arrived", "Joel arrived. Close out the trip."],
    ]);
    // Each state entry's actions carry distinct, stable keys.
    const keys = trip.actions.map((action) => action.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(
      snapshot.context.facts.machine?.snapshot.history.map(
        (entry) => entry.state
      )
    ).toEqual(["home", "left-home", "at-airport", "landed", "arrived"]);
  });

  it("checks no sensor more often than its interval", async () => {
    const world = fakeWorld();
    const trip = startTrip(world.runCheck);
    await trip.settle();
    trip.clock.increment(29_000);
    await trip.settle();
    expect(world.runCheck).toHaveBeenCalledTimes(1);
    trip.clock.increment(1_000);
    await trip.settle();
    expect(world.runCheck).toHaveBeenCalledTimes(2);
  });

  it("takes an after timer anchored to state entry, with no sensor firing", async () => {
    const world = fakeWorld();
    const trip = startTrip(world.runCheck);
    await trip.settle();
    world.set("left-home");
    trip.clock.increment(30_000);
    await trip.settle();
    expect(trip.state()).toBe("left-home");
    const enteredAt =
      trip.actor.getSnapshot().context.facts.machine?.snapshot.enteredAt ?? 0;
    // Entering a state checks its sensors at once, then on their interval.
    expect(trip.actor.getSnapshot().context.facts.nextDueAt).toBe(
      enteredAt + 60_000
    );

    trip.clock.increment(3 * HOUR - 1);
    await trip.settle();
    expect(trip.state()).toBe("left-home");
    // Wake well after the deadline: the transition still lands on it.
    trip.clock.increment(10 * 60_000);
    await trip.settle();
    expect(trip.state()).toBe("running-late");
    const last = trip.actor
      .getSnapshot()
      .context.facts.machine?.snapshot.history.at(-1);
    expect(last).toEqual({
      enteredAt: enteredAt + 3 * HOUR,
      state: "running-late",
      via: { kind: "after" },
    });
    expect(trip.actions.at(-1)).toMatchObject({
      kind: "wake",
      state: "running-late",
    });
  });

  it("schedules the after timer even with no sensor active", async () => {
    const machine = parseMachineWatchDef({
      id: "nap",
      initial: "asleep",
      sensors: {},
      states: {
        asleep: { after: { seconds: 90, target: "awake" } },
        awake: { entry: [{ wake: "Wake up." }], final: true },
      },
    });
    const runCheck = vi.fn<RunUntilCheck>();
    const trip = startTrip(runCheck, {
      definition: definitionOf({ intervalMs: 1_000, machine }),
    });
    await trip.settle();
    expect(trip.actor.getSnapshot().context.facts.nextDueAt).toBe(90_000);
    trip.clock.increment(89_999);
    expect(trip.state()).toBe("asleep");
    trip.clock.increment(1);
    await trip.settle();
    expect(trip.actor.getSnapshot().value).toBe("completed");
    expect(trip.actions).toMatchObject([{ kind: "wake", text: "Wake up." }]);
    expect(runCheck).not.toHaveBeenCalled();
  });

  it("cancels mid-check and aborts the running sensors", async () => {
    let aborted = false;
    const runCheck = vi.fn<RunUntilCheck>(
      async (_input, signal) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            resolve({ code: 1, killed: true });
          });
        })
    );
    const trip = startTrip(runCheck);
    await vi.waitFor(() => {
      expect(trip.actor.getSnapshot().matches({ active: "sensing" })).toBe(
        true
      );
    });
    trip.actor.send({ type: "CANCEL" });
    expect(trip.actor.getSnapshot().value).toBe("cancelled");
    expect(aborted).toBe(true);
  });

  it("expires before a final state", async () => {
    const world = fakeWorld();
    const trip = startTrip(world.runCheck, {
      definition: definitionOf({ expiresAt: 45_000 }),
    });
    await trip.settle();
    trip.clock.increment(45_000);
    await trip.settle();
    expect(trip.actor.getSnapshot().value).toBe("expired");
    expect(trip.state()).toBe("home");
  });

  it("fails loudly on a persisted snapshot its definition cannot resume", async () => {
    const world = fakeWorld();
    const trip = startTrip(world.runCheck, {
      facts: {
        machine: {
          sensorDueAt: {},
          snapshot: {
            enteredAt: 0,
            history: [],
            state: "gone",
            version: 1,
          },
        },
      },
    });
    await trip.settle();
    const snapshot = trip.actor.getSnapshot();
    expect(snapshot.value).toBe("failed");
    expect(snapshot.context.facts.failure).toEqual({
      kind: "machine",
      message: 'machine watch snapshot: unknown state "gone"',
    });
  });
});
