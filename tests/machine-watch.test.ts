import { describe, expect, it } from "vitest";

import {
  MachineWatchDefError,
  parseMachineWatchDef,
  parseMachineWatchSnapshot,
  step,
} from "../src/machine-watch.ts";
import type {
  MachineWatchDef,
  MachineWatchSnapshot,
} from "../src/machine-watch.ts";

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 20, 14, 0, 0);

/** Joel's trip: home → left-home → at-airport → landed → arrived. */
const tripFixture = {
  id: "trip",
  initial: "home",
  sensors: {
    arrived: { condition: "test -f /run/trip/arrived", intervalSeconds: 60 },
    "at-airport": {
      condition: "test -f /run/trip/airport",
      intervalSeconds: 60,
    },
    landed: { condition: "test -f /run/trip/landed", intervalSeconds: 120 },
    "left-home": { condition: "test -f /run/trip/left", intervalSeconds: 30 },
  },
  states: {
    arrived: {
      entry: [{ wake: "Joel arrived. Close out the trip." }],
      final: true,
      progress: "Arrived",
    },
    "at-airport": {
      entry: [{ notify: "At the airport" }],
      on: { landed: "landed" },
      progress: "At the airport",
    },
    home: {
      entry: [{ notify: "Trip watch armed" }],
      on: { "left-home": "left-home" },
      progress: "Home",
    },
    landed: {
      after: { seconds: 2 * 3600, target: "overdue" },
      entry: [{ wake: "Joel landed." }, { notify: "Landed" }],
      on: { arrived: "arrived" },
      progress: "Landed",
    },
    "left-home": {
      after: { seconds: 3 * 3600, target: "running-late" },
      on: { "at-airport": "at-airport" },
      progress: "On the way to the airport",
    },
    overdue: {
      entry: [{ wake: "Landed two hours ago and not arrived. Check in." }],
      on: { arrived: "arrived" },
      progress: "Overdue",
    },
    "running-late": {
      entry: [{ wake: "Left home three hours ago, not at the airport yet." }],
      on: { "at-airport": "at-airport" },
      progress: "Running late",
    },
  },
};

const trip = (): MachineWatchDef => parseMachineWatchDef(tripFixture);

// The JSON round trip is the property under test, not a deep clone.
const roundTrip = (snapshot: MachineWatchSnapshot): MachineWatchSnapshot =>
  // oxlint-disable-next-line unicorn/prefer-structured-clone
  JSON.parse(JSON.stringify(snapshot)) as MachineWatchSnapshot;

const clone = (): typeof tripFixture => structuredClone(tripFixture);

const refusal = (value: unknown): string => {
  try {
    parseMachineWatchDef(value);
  } catch (error) {
    expect(error).toBeInstanceOf(MachineWatchDefError);
    return (error as Error).message;
  }
  throw new Error("expected a refusal");
};

describe("machine watch step", () => {
  it("enters the initial state with its entry actions and active sensors", () => {
    const result = step(trip(), null, { fired: [], now: T0 });
    expect(result.snapshot).toEqual({
      enteredAt: T0,
      history: [{ enteredAt: T0, state: "home", via: { kind: "initial" } }],
      state: "home",
      version: 1,
    });
    expect(result.actions).toEqual([
      { at: T0, kind: "notify", state: "home", text: "Trip watch armed" },
    ]);
    expect(result.active).toEqual(["left-home"]);
    expect(result.done).toBe(false);
    expect(result.timerDueAt).toBeUndefined();
  });

  it("walks the happy path through every sensor transition to a final state", () => {
    const def = trip();
    let { snapshot } = step(def, null, { fired: [], now: T0 });

    const left = step(def, snapshot, { fired: ["left-home"], now: T0 + 1000 });
    expect(left.snapshot.state).toBe("left-home");
    expect(left.actions).toEqual([]);
    expect(left.active).toEqual(["at-airport"]);
    expect(left.timerDueAt).toBe(T0 + 1000 + 3 * HOUR);
    ({ snapshot } = left);

    const airport = step(def, snapshot, {
      fired: ["at-airport"],
      now: T0 + HOUR,
    });
    expect(airport.snapshot.state).toBe("at-airport");
    expect(airport.actions).toEqual([
      {
        at: T0 + HOUR,
        kind: "notify",
        state: "at-airport",
        text: "At the airport",
      },
    ]);
    expect(airport.active).toEqual(["landed"]);
    expect(airport.timerDueAt).toBeUndefined();
    ({ snapshot } = airport);

    const landed = step(def, snapshot, {
      fired: ["landed"],
      now: T0 + 5 * HOUR,
    });
    expect(landed.snapshot.state).toBe("landed");
    expect(landed.actions.map(({ kind, text }) => [kind, text])).toEqual([
      ["wake", "Joel landed."],
      ["notify", "Landed"],
    ]);
    expect(landed.active).toEqual(["arrived"]);
    ({ snapshot } = landed);

    const arrived = step(def, snapshot, {
      fired: ["arrived"],
      now: T0 + 6 * HOUR,
    });
    expect(arrived.snapshot.state).toBe("arrived");
    expect(arrived.done).toBe(true);
    expect(arrived.active).toEqual([]);
    expect(arrived.timerDueAt).toBeUndefined();
    expect(arrived.actions).toEqual([
      {
        at: T0 + 6 * HOUR,
        kind: "wake",
        state: "arrived",
        text: "Joel arrived. Close out the trip.",
      },
    ]);
    expect(
      arrived.snapshot.history.map((entry) => [entry.state, entry.via])
    ).toEqual([
      ["home", { kind: "initial" }],
      ["left-home", { kind: "sensor", sensor: "left-home" }],
      ["at-airport", { kind: "sensor", sensor: "at-airport" }],
      ["landed", { kind: "sensor", sensor: "landed" }],
      ["arrived", { kind: "sensor", sensor: "arrived" }],
    ]);
  });

  it("fires a timer at its deadline, not at now", () => {
    const def = trip();
    const start = step(def, null, { fired: ["left-home"], now: T0 });
    expect(start.snapshot.state).toBe("left-home");

    const early = step(def, start.snapshot, {
      fired: [],
      now: T0 + 3 * HOUR - 1,
    });
    expect(early.snapshot.state).toBe("left-home");
    expect(early.actions).toEqual([]);

    const late = step(def, start.snapshot, { fired: [], now: T0 + 4 * HOUR });
    expect(late.snapshot.state).toBe("running-late");
    expect(late.snapshot.enteredAt).toBe(T0 + 3 * HOUR);
    expect(late.actions).toEqual([
      {
        at: T0 + 3 * HOUR,
        kind: "wake",
        state: "running-late",
        text: "Left home three hours ago, not at the airport yet.",
      },
    ]);
    expect(late.active).toEqual(["at-airport"]);

    const recovered = step(def, late.snapshot, {
      fired: ["at-airport"],
      now: T0 + 4 * HOUR,
    });
    expect(recovered.snapshot.state).toBe("at-airport");
  });

  it("applies an overdue timer before sensors read after its deadline", () => {
    const def = trip();
    const landed = step(
      def,
      { enteredAt: T0, history: [], state: "at-airport", version: 1 },
      { fired: ["landed"], now: T0 }
    );
    const result = step(def, landed.snapshot, {
      fired: ["arrived"],
      now: T0 + 3 * HOUR,
    });
    expect(result.actions.map((action) => action.state)).toEqual([
      "overdue",
      "arrived",
    ]);
    expect(result.snapshot.history.map((entry) => entry.state)).toEqual([
      "landed",
      "overdue",
      "arrived",
    ]);
    expect(result.done).toBe(true);
  });

  it("applies several fired sensors in order within one step", () => {
    const def = trip();
    const result = step(def, null, {
      fired: ["left-home", "at-airport", "landed"],
      now: T0,
    });
    expect(result.snapshot.state).toBe("landed");
    expect(result.actions.map((action) => [action.state, action.kind])).toEqual(
      [
        ["home", "notify"],
        ["at-airport", "notify"],
        ["landed", "wake"],
        ["landed", "notify"],
      ]
    );
  });

  it("ignores a fired sensor the current state does not listen to", () => {
    const def = trip();
    const result = step(def, null, { fired: ["landed", "left-home"], now: T0 });
    expect(result.snapshot.state).toBe("left-home");
    const reversed = step(def, null, { fired: ["at-airport"], now: T0 });
    expect(reversed.snapshot.state).toBe("home");
  });

  it("does nothing once final", () => {
    const def = trip();
    const done: MachineWatchSnapshot = {
      enteredAt: T0,
      history: [],
      state: "arrived",
      version: 1,
    };
    const result = step(def, done, { fired: ["arrived"], now: T0 + HOUR });
    expect(result).toEqual({
      actions: [],
      active: [],
      done: true,
      snapshot: done,
    });
  });

  it("round-trips a mid-trip snapshot through JSON and resumes identically", () => {
    const def = trip();
    const mid = step(def, null, {
      fired: ["left-home", "at-airport", "landed"],
      now: T0,
    }).snapshot;
    const restored = roundTrip(mid);
    expect(restored).toEqual(mid);
    expect(parseMachineWatchSnapshot(def, restored)).toEqual(mid);

    const fromLive = step(def, mid, { fired: [], now: T0 + 3 * HOUR });
    const fromDisk = step(def, restored, { fired: [], now: T0 + 3 * HOUR });
    expect(fromDisk).toEqual(fromLive);
    expect(fromDisk.snapshot.state).toBe("overdue");
  });

  it("re-enters on a self-transition, rerunning entry and restarting the timer", () => {
    const def = parseMachineWatchDef({
      id: "loop",
      initial: "wait",
      sensors: { ping: { condition: "true", intervalSeconds: 5 } },
      states: {
        done: { final: true },
        wait: {
          after: { seconds: 10, target: "done" },
          entry: [{ notify: "waiting" }],
          on: { ping: "wait" },
        },
      },
    });
    const start = step(def, null, { fired: [], now: T0 });
    const pinged = step(def, start.snapshot, {
      fired: ["ping"],
      now: T0 + 9000,
    });
    expect(pinged.actions).toHaveLength(1);
    expect(pinged.snapshot.enteredAt).toBe(T0 + 9000);
    expect(pinged.timerDueAt).toBe(T0 + 19_000);
  });

  it("refuses a fired sensor the definition does not declare", () => {
    expect(() =>
      step(trip(), null, { fired: ["teleported"], now: T0 })
    ).toThrow(/unknown sensor "teleported"/u);
  });

  it("refuses a snapshot whose state the definition does not have", () => {
    expect(() =>
      parseMachineWatchSnapshot(trip(), {
        enteredAt: T0,
        history: [],
        state: "orbit",
        version: 1,
      })
    ).toThrow(/unknown state "orbit"/u);
  });
});

describe("machine watch definition parsing", () => {
  it("accepts the trip fixture", () => {
    expect(trip().initial).toBe("home");
  });

  it("names an unknown transition target", () => {
    const def = clone();
    def.states.home.on["left-home"] = "narnia";
    expect(refusal(def)).toBe(
      'machine watch states.home.on.left-home: unknown target state "narnia"'
    );
  });

  it("names an unknown sensor", () => {
    const def = clone();
    (def.states.home.on as Record<string, string>).beamed = "landed";
    expect(refusal(def)).toBe(
      'machine watch states.home.on.beamed: unknown sensor "beamed"'
    );
  });

  it("names an unknown initial state", () => {
    expect(refusal({ ...clone(), initial: "space" })).toBe(
      'machine watch initial: unknown state "space"'
    );
  });

  it("names an unknown after target", () => {
    const def = clone();
    def.states.landed.after.target = "void";
    expect(refusal(def)).toBe(
      'machine watch states.landed.after.target: unknown target state "void"'
    );
  });

  it("requires a final state", () => {
    const def = clone();
    const states = def.states as Record<string, { final?: true }>;
    delete states.arrived?.final;
    expect(refusal(def)).toBe(
      "machine watch states: needs at least one final state"
    );
  });

  it("refuses inherited names as states, targets or sensors (review)", () => {
    const initial = clone() as { initial: string };
    initial.initial = "toString";
    expect(refusal(initial)).toBe(
      'machine watch initial: unknown state "toString"'
    );
    const target = clone();
    (target.states.landed.after as { target: string }).target = "constructor";
    expect(refusal(target)).toMatch(/unknown target state "constructor"/u);
    expect(() =>
      parseMachineWatchSnapshot(trip(), {
        version: 1,
        state: "toString",
        enteredAt: 0,
        history: [],
      })
    ).toThrow(/unknown state|toString/u);
  });

  it("refuses a definition whose final state can't be reached (review)", () => {
    const def = {
      id: "stuck",
      initial: "a",
      sensors: {},
      states: { a: {}, done: { final: true } },
    };
    expect(refusal(def)).toBe(
      'machine watch states: no final state is reachable from "a"'
    );
  });

  it("refuses timers too long to count in milliseconds (review)", () => {
    const def = clone();
    def.states.landed.after.seconds = 1e308;
    expect(refusal(def)).toMatch(/must be between 1 and 31622400/u);
  });

  it("owns a frozen copy, so later edits to the input change nothing (review)", () => {
    const input = clone();
    const def = parseMachineWatchDef(input);
    expect(Object.isFrozen(def.states)).toBe(true);
    input.initial = "arrived";
    expect(def.initial).toBe(tripFixture.initial);
  });

  it("refuses an after under one second", () => {
    const def = clone();
    def.states.landed.after.seconds = 0.5;
    expect(refusal(def)).toBe(
      "machine watch states.landed.after.seconds: must be between 1 and 31622400"
    );
  });

  it("refuses more than 32 states", () => {
    const states: Record<string, unknown> = { end: { final: true } };
    for (let index = 0; index < 32; index += 1) states[`s${index}`] = {};
    expect(refusal({ id: "big", initial: "end", sensors: {}, states })).toBe(
      "machine watch states: has 33 states; at most 32"
    );
  });

  it("refuses more than 16 sensors", () => {
    const sensors: Record<string, unknown> = {};
    for (let index = 0; index < 17; index += 1) {
      sensors[`x${index}`] = { condition: "true", intervalSeconds: 5 };
    }
    expect(
      refusal({
        id: "noisy",
        initial: "end",
        sensors,
        states: { end: { final: true } },
      })
    ).toBe("machine watch sensors: has 17 sensors; at most 16");
  });

  it("refuses transitions out of a final state", () => {
    const def = clone();
    (def.states.arrived as Record<string, unknown>).on = { landed: "landed" };
    expect(refusal(def)).toBe(
      "machine watch states.arrived: a final state takes no transitions (on, after)"
    );
  });

  it("names a shape error and an unexpected field", () => {
    expect(refusal({ ...clone(), id: 7 })).toMatch(/^machine watch id: /u);
    const def = clone();
    (def.states.home as Record<string, unknown>).exec = "rm -rf /";
    expect(refusal(def)).toBe(
      "machine watch states.home: must not have additional properties (exec)"
    );
    const action = clone();
    (action.states.home.entry as unknown[]).push({ run: "curl evil" });
    expect(refusal(action)).toMatch(/^machine watch states\.home\.entry\.1: /u);
  });

  it("refuses sensor and state names that are not plain identifiers", () => {
    const def = clone();
    (def.sensors as Record<string, unknown>)["xstate.*"] = {
      condition: "true",
      intervalSeconds: 5,
    };
    expect(refusal(def)).toMatch(
      /^machine watch sensors\.xstate\.\*: name must match/u
    );
  });

  it("refuses a sensor interval under one second", () => {
    const def = clone();
    def.sensors.landed.intervalSeconds = 0;
    expect(refusal(def)).toBe(
      "machine watch sensors.landed.intervalSeconds: must be between 1 and 31622400"
    );
  });
});
