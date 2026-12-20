import { vi } from "vitest";

import type { RunUntilCheck } from "../src/machine.ts";

export const HOUR = 3_600_000;

/** The airport trip from the README: home → left home → airport → landed → arrived. */
export const tripDefinition = {
  id: "trip",
  initial: "home",
  sensors: {
    arrived: { condition: "test -f trip/arrived", intervalSeconds: 60 },
    "at-airport": { condition: "test -f trip/airport", intervalSeconds: 60 },
    landed: { condition: "test -f trip/landed", intervalSeconds: 120 },
    "left-home": { condition: "test -f trip/left", intervalSeconds: 30 },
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

/** Sensor name → its condition, so tests flip the world by sensor name. */
export const conditionOf = (
  sensor: keyof typeof tripDefinition.sensors
): string => tripDefinition.sensors[sensor].condition;

/**
 * A fake world: a condition exits 0 once its sensor is set. Every call is
 * recorded, so tests can assert which sensors ran.
 */
export const fakeWorld = () => {
  const facts = new Set<string>();
  const runCheck = vi.fn<RunUntilCheck>(async (input) => ({
    code: facts.has(input.command) ? 0 : 1,
    killed: false,
  }));
  return {
    commands: () => runCheck.mock.calls.map(([input]) => input.command),
    runCheck,
    set: (sensor: keyof typeof tripDefinition.sensors) => {
      facts.add(conditionOf(sensor));
    },
  };
};
