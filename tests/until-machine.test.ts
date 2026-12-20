import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { RUNNER_STATE_FILE, writeFileAtomic } from "../src/machine-runner.ts";
import type { RunUntilCheck, UntilCheckInput } from "../src/machine.ts";
import { main } from "../src/until-machine-cli.ts";
import type { CliDeps } from "../src/until-machine-cli.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const T0 = Date.UTC(2026, 11, 20, 14, 0, 0);
const BIN = fileURLToPath(new URL("../bin/until-machine.mjs", import.meta.url));
const RUNNER_URL = pathToFileURL(
  fileURLToPath(new URL("../src/machine-runner.ts", import.meta.url))
).href;

const condition = (name: string) => `test -f /run/trip/${name}`;

/** Joel's trip, the same shape as the interpreter's fixture. */
const tripDef = {
  id: "trip",
  initial: "home",
  sensors: {
    arrived: { condition: condition("arrived"), intervalSeconds: 60 },
    "at-airport": { condition: condition("airport"), intervalSeconds: 60 },
    landed: { condition: condition("landed"), intervalSeconds: 120 },
    "left-home": { condition: condition("left"), intervalSeconds: 30 },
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
      progress: "Through security",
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

const scratch = (): string =>
  mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "until-machine-"));

const writeDef = (dir: string, def: unknown = tripDef): string => {
  const path = join(dir, "def.json");
  writeFileSync(path, JSON.stringify(def));
  return path;
};

/** A fake world: a clock, sensors that pass when their condition is in `passing`. */
const harness = () => {
  const dir = scratch();
  const defPath = writeDef(dir);
  const world = {
    calls: [] as string[],
    now: T0,
    passing: new Set<string>(),
  };
  const runSensor: RunUntilCheck = async (input: UntilCheckInput) => {
    world.calls.push(input.command);
    return { code: world.passing.has(input.command) ? 0 : 1, killed: false };
  };
  const tick = async (deps: Partial<CliDeps> = {}) => {
    const lines: string[] = [];
    world.calls = [];
    const exitCode = await main(
      ["step", "--def", defPath, "--state-dir", dir],
      {
        cwd: dir,
        env: {},
        now: () => world.now,
        print: (line) => {
          lines.push(line);
        },
        runSensor,
        ...deps,
      }
    );
    return { calls: [...world.calls], exitCode, lines };
  };
  return { defPath, dir, tick, world };
};

const cli = async (argv: string[], env: Record<string, string> = {}) => {
  const lines: string[] = [];
  const exitCode = await main(argv, {
    cwd: process.cwd(),
    env,
    now: () => T0,
    print: (line) => {
      lines.push(line);
    },
    runSensor: async () => ({ code: 1, killed: false }),
  });
  return { exitCode, lines };
};

describe("until-machine step", () => {
  it("walks the trip tick by tick, exiting 0 only on transitions with entry actions", async () => {
    const { tick, world } = harness();

    expect(await tick()).toEqual({
      calls: [condition("left")],
      exitCode: 0,
      lines: ["NOTIFY: Trip watch armed", "STATE: home (Home)"],
    });

    world.now += MINUTE;
    expect(await tick()).toEqual({
      calls: [condition("left")],
      exitCode: 1,
      lines: ["STATE: home (Home)"],
    });

    // left-home has no entry actions: the transition happens, quietly.
    world.passing.add(condition("left"));
    world.now += MINUTE;
    expect(await tick()).toEqual({
      calls: [condition("left")],
      exitCode: 1,
      lines: ["STATE: left-home (On the way to the airport)"],
    });

    world.passing.add(condition("airport"));
    world.now += MINUTE;
    expect(await tick()).toEqual({
      calls: [condition("airport")],
      exitCode: 0,
      lines: ["NOTIFY: At the airport", "STATE: at-airport (Through security)"],
    });

    // landed runs every 120 s: first tick runs it, the next one skips it.
    world.now += MINUTE;
    expect(await tick()).toHaveProperty("calls", [condition("landed")]);
    world.passing.add(condition("landed"));
    world.now += MINUTE;
    expect(await tick()).toEqual({
      calls: [],
      exitCode: 1,
      lines: ["STATE: at-airport (Through security)"],
    });
    world.now += MINUTE;
    expect(await tick()).toEqual({
      calls: [condition("landed")],
      exitCode: 0,
      lines: ["WAKE: Joel landed.", "NOTIFY: Landed", "STATE: landed (Landed)"],
    });

    // The landed timer fires between ticks; the tick sees it at its deadline.
    world.now += 2 * HOUR + 30_000;
    expect(await tick()).toEqual({
      calls: [condition("arrived")],
      exitCode: 0,
      lines: [
        "WAKE: Landed two hours ago and not arrived. Check in.",
        "STATE: overdue (Overdue)",
      ],
    });

    world.passing.add(condition("arrived"));
    world.now += MINUTE;
    expect(await tick()).toEqual({
      calls: [condition("arrived")],
      exitCode: 0,
      lines: [
        "WAKE: Joel arrived. Close out the trip.",
        "STATE: arrived (Arrived)",
        "DONE",
      ],
    });

    // Final: no sensors, no DONE again, exit 1 forever.
    for (let index = 0; index < 3; index += 1) {
      world.now += MINUTE;
      // oxlint-disable-next-line eslint/no-await-in-loop -- Each tick must settle before the clock moves.
      expect(await tick()).toEqual({
        calls: [],
        exitCode: 1,
        lines: ["STATE: arrived (Arrived)"],
      });
    }
  });

  it("runs a sensor a little early rather than skip a cycle", async () => {
    const { tick, world } = harness();
    await tick();
    world.now += 55_000;
    expect(await tick()).toHaveProperty("calls", [condition("left")]);
    world.now += 20_000;
    expect(await tick()).toHaveProperty("calls", []);
  });

  it("treats a sensor that throws or is killed as not passed", async () => {
    const { tick, world } = harness();
    await tick();
    world.now += MINUTE;
    expect(
      await tick({
        runSensor: async () => {
          throw new Error(`spawn failed: ${condition("left")}`);
        },
      })
    ).toEqual({ calls: [], exitCode: 1, lines: ["STATE: home (Home)"] });
    world.now += MINUTE;
    expect(
      await tick({ runSensor: async () => ({ code: 0, killed: true }) })
    ).toEqual({ calls: [], exitCode: 1, lines: ["STATE: home (Home)"] });
  });

  it("reports DONE once when a timer reaches a final state", async () => {
    const dir = scratch();
    const defPath = writeDef(dir, {
      id: "egg",
      initial: "boiling",
      sensors: {},
      states: {
        boiling: { after: { seconds: 60, target: "ready" } },
        ready: { final: true },
      },
    });
    const run = async (now: number) => {
      const lines: string[] = [];
      const exitCode = await main(
        ["step", "--def", defPath, "--state-dir", dir],
        {
          cwd: dir,
          env: {},
          now: () => now,
          print: (line) => {
            lines.push(line);
          },
          runSensor: async () => ({ code: 1, killed: false }),
        }
      );
      return { exitCode, lines };
    };
    expect(await run(T0)).toEqual({ exitCode: 1, lines: ["STATE: boiling"] });
    expect(await run(T0 + MINUTE)).toEqual({
      exitCode: 0,
      lines: ["STATE: ready", "DONE"],
    });
    expect(await run(T0 + 2 * MINUTE)).toEqual({
      exitCode: 1,
      lines: ["STATE: ready"],
    });
  });

  it("defaults the state dir to $HOSTWATCH_STATE_DIR and needs one", async () => {
    const dir = scratch();
    const defPath = writeDef(dir);
    expect(
      await cli(["step", "--def", defPath], { HOSTWATCH_STATE_DIR: dir })
    ).toEqual({
      exitCode: 0,
      lines: ["NOTIFY: Trip watch armed", "STATE: home (Home)"],
    });
    expect(readdirSync(dir)).toContain(RUNNER_STATE_FILE);
    const missing = await cli(["step", "--def", defPath]);
    expect(missing.exitCode).toBe(2);
    expect(missing.lines[0]).toBe(
      "ERROR: --state-dir is required outside host_watch"
    );
  });
});

describe("until-machine state file", () => {
  it("keeps the last good snapshot when a tick dies between temp write and rename", async () => {
    const { dir, tick, world } = harness();
    await tick();
    const good = readFileSync(join(dir, RUNNER_STATE_FILE), "utf-8");

    world.passing.add(condition("left"));
    world.now += MINUTE;
    const crashed = await tick({
      writeHooks: {
        afterTempWrite: () => {
          throw Object.assign(new Error("crash"), { code: "ECRASH" });
        },
      },
    });
    expect(crashed).toMatchObject({
      exitCode: 2,
      lines: ["ERROR: tick failed (ECRASH)"],
    });
    expect(readFileSync(join(dir, RUNNER_STATE_FILE), "utf-8")).toBe(good);

    // The next tick reads the good snapshot and makes the same transition.
    world.now += MINUTE;
    expect(await tick()).toMatchObject({
      exitCode: 1,
      lines: ["STATE: left-home (On the way to the airport)"],
    });
  });

  it("survives a real SIGKILL after the temp write", async () => {
    const { dir, tick, world } = harness();
    await tick();
    const target = join(dir, RUNNER_STATE_FILE);
    const good = readFileSync(target, "utf-8");
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const { writeFileAtomic } = await import(${JSON.stringify(RUNNER_URL)});
         writeFileAtomic(process.argv[1], "{ torn", {
           afterTempWrite: () => process.kill(process.pid, "SIGKILL"),
         });`,
        target,
      ],
      { encoding: "utf-8" }
    );
    expect(child.signal).toBe("SIGKILL");
    expect(readFileSync(target, "utf-8")).toBe(good);
    expect(readdirSync(dir).some((name) => name.endsWith(".tmp"))).toBe(true);

    world.now += MINUTE;
    expect(await tick()).toMatchObject({
      exitCode: 1,
      lines: ["STATE: home (Home)"],
    });
  });

  it("writes through a temp file and leaves none behind", () => {
    const dir = scratch();
    const target = join(dir, "x.json");
    writeFileAtomic(target, "one");
    writeFileAtomic(target, "two");
    expect(readFileSync(target, "utf-8")).toBe("two");
    expect(readdirSync(dir)).toEqual(["x.json"]);
  });

  it("refuses a corrupt state file instead of restarting from the initial state", async () => {
    const { dir, tick } = harness();
    writeFileSync(join(dir, RUNNER_STATE_FILE), "{ not json");
    const result = await tick();
    expect(result.exitCode).toBe(2);
    expect(result.lines[0]).toMatch(/is not valid JSON; refusing to restart/u);
    expect(result.calls).toEqual([]);
  });

  it("refuses a state dir that belongs to another definition", async () => {
    const { dir, tick } = harness();
    await tick();
    const other = writeDef(scratch(), { ...tripDef, id: "other-trip" });
    const result = await cli(["step", "--def", other, "--state-dir", dir]);
    expect(result).toEqual({
      exitCode: 2,
      lines: [
        'ERROR: state dir belongs to definition "trip", not "other-trip"; use a fresh state dir',
      ],
    });
    expect(await tick()).toHaveProperty("exitCode", 1);
  });
});

describe("until-machine validate and status", () => {
  it("accepts the README's airport trip example", async () => {
    const path = fileURLToPath(
      new URL("../examples/airport-trip.json", import.meta.url)
    );
    expect(await cli(["validate", "--def", path])).toEqual({
      exitCode: 0,
      lines: ["VALID: airport-trip (7 states, 4 sensors)"],
    });
  });

  it("accepts the trip", async () => {
    const path = writeDef(scratch());
    expect(await cli(["validate", "--def", path])).toEqual({
      exitCode: 0,
      lines: ["VALID: trip (7 states, 4 sensors)"],
    });
  });

  it("refuses a bad definition by field, and step refuses it before running anything", async () => {
    const dir = scratch();
    const path = writeDef(dir, {
      ...tripDef,
      states: {
        ...tripDef.states,
        home: { on: { "left-home": "nowhere" } },
      },
    });
    const refused = await cli(["validate", "--def", path]);
    expect(refused).toEqual({
      exitCode: 2,
      lines: [
        'ERROR: machine watch states.home.on.left-home: unknown target state "nowhere"',
      ],
    });
    const stepped = await cli(["step", "--def", path, "--state-dir", dir]);
    expect(stepped.exitCode).toBe(2);
    expect(readdirSync(dir)).toEqual(["def.json"]);
  });

  it("never quotes definition source when the JSON is broken", async () => {
    const dir = scratch();
    const path = join(dir, "def.json");
    writeFileSync(path, '{"sensors":{"x":{"condition":"curl -H secret-abc"');
    const result = await cli(["validate", "--def", path]);
    expect(result).toEqual({
      exitCode: 2,
      lines: [`ERROR: definition ${path} is not valid JSON`],
    });
  });

  it("refuses unknown commands and flags with usage", async () => {
    const results = await Promise.all(
      [[], ["fly"], ["step", "--bogus", "x"], ["step"]].map(async (argv) =>
        cli(argv)
      )
    );
    for (const result of results) {
      expect(result.exitCode).toBe(2);
      expect(result.lines[0]).toMatch(/^ERROR: /u);
      expect(result.lines).toContain("usage:");
    }
  });

  it("prints state, progress and history", async () => {
    const { dir, tick, world } = harness();
    expect(await cli(["status", "--state-dir", dir])).toEqual({
      exitCode: 0,
      lines: ["NOT STARTED: no tick has run in this state dir"],
    });
    await tick();
    world.passing.add(condition("left"));
    world.now += MINUTE;
    await tick();
    expect(await cli(["status"], { HOSTWATCH_STATE_DIR: dir })).toEqual({
      exitCode: 0,
      lines: [
        "MACHINE: trip",
        "STATE: left-home (On the way to the airport)",
        `SINCE: ${new Date(T0 + MINUTE).toISOString()}`,
        "HISTORY:",
        `  ${new Date(T0).toISOString()} home (initial)`,
        `  ${new Date(T0 + MINUTE).toISOString()} left-home (sensor left-home)`,
      ],
    });
  });
});

describe("until-machine process", () => {
  const SECRET = "sk-live-do-not-mail";
  const secretDef = (dir: string) => ({
    id: "secrets",
    initial: "waiting",
    sensors: {
      hung: {
        condition: `sleep 30 # ${SECRET}`,
        intervalSeconds: 60,
      },
      passes: {
        condition: `echo ${SECRET}; echo ${SECRET} >&2; test -f ${dir}/go`,
        intervalSeconds: 60,
      },
    },
    states: {
      done: { entry: [{ wake: "Went." }], final: true },
      waiting: {
        entry: [{ notify: "Armed." }],
        on: { hung: "done", passes: "done" },
        progress: "Waiting",
      },
    },
  });

  const run = (args: string[], env: Record<string, string> = {}) =>
    spawnSync(process.execPath, [BIN, ...args], {
      encoding: "utf-8",
      env: { ...process.env, ...env },
      timeout: 20_000,
    });

  it("runs real sensors under the check timeout and never prints commands or their output", () => {
    const dir = scratch();
    const defPath = writeDef(dir, secretDef(dir));
    const outputs: string[] = [];
    const record = (result: ReturnType<typeof run>) => {
      outputs.push(result.stdout, result.stderr);
      return result;
    };

    const first = record(
      run(["step", "--def", defPath, "--check-timeout", "1"], {
        HOSTWATCH_STATE_DIR: dir,
      })
    );
    expect(first.status).toBe(0);
    expect(first.stdout).toBe("NOTIFY: Armed.\nSTATE: waiting (Waiting)\n");
    expect(first.stderr).toBe("");

    writeFileSync(join(dir, "go"), "");
    // Make both sensors due again.
    const statePath = join(dir, RUNNER_STATE_FILE);
    const saved = JSON.parse(readFileSync(statePath, "utf-8"));
    saved.lastRun = {};
    writeFileSync(statePath, JSON.stringify(saved));

    const second = record(
      run([
        "step",
        "--def",
        defPath,
        "--state-dir",
        dir,
        "--check-timeout",
        "1",
      ])
    );
    expect(second.status).toBe(0);
    expect(second.stdout).toBe("WAKE: Went.\nSTATE: done\nDONE\n");

    const third = record(run(["step", "--def", defPath, "--state-dir", dir]));
    expect(third.status).toBe(1);
    record(run(["status", "--state-dir", dir]));
    record(run(["validate", "--def", defPath]));

    for (const output of outputs) {
      expect(output).not.toContain(SECRET);
      expect(output).not.toContain("sleep 30");
      expect(output).not.toContain("test -f");
    }
  }, 30_000);
});
