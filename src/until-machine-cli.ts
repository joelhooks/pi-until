/**
 * `until-machine`: run a machine watch one tick at a time under a durable
 * scheduler. See README "Durable machine watches with host_watch".
 */
import { createShellConditionRunner } from "./check.ts";
import {
  RUNNER_CHECK_TIMEOUT,
  RUNNER_EXIT,
  errorLine,
  loadDefinition,
  loadRunnerState,
  runTick,
  statusLines,
} from "./machine-runner.ts";
import type { AtomicWriteHooks } from "./machine-runner.ts";
import type { RunUntilCheck } from "./machine.ts";

export const USAGE = [
  "usage:",
  "  until-machine step --def <file.json> [--state-dir <dir>] [--check-timeout <seconds>]",
  "  until-machine status [--state-dir <dir>]",
  "  until-machine validate --def <file.json>",
  "",
  "--state-dir defaults to $HOSTWATCH_STATE_DIR.",
  "step exits 0 only on a transition with entry actions, or the first tick in a final state.",
] as const;

export interface CliDeps {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly now: () => number;
  readonly print: (line: string) => void;
  readonly runSensor: RunUntilCheck;
  readonly writeHooks?: AtomicWriteHooks;
}

class UsageError extends Error {
  override readonly name = "UsageError";
}

const parseFlags = (
  args: readonly string[],
  allowed: readonly string[]
): Map<string, string> => {
  const flags = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index] ?? "";
    const value = args[index + 1];
    if (!allowed.includes(flag))
      throw new UsageError(`unknown argument ${flag}`);
    if (value === undefined || value.startsWith("--")) {
      throw new UsageError(`${flag} needs a value`);
    }
    flags.set(flag, value);
  }
  return flags;
};

const required = (flags: Map<string, string>, flag: string): string => {
  const value = flags.get(flag);
  if (value === undefined) throw new UsageError(`${flag} is required`);
  return value;
};

const stateDirOf = (flags: Map<string, string>, deps: CliDeps): string => {
  const dir = flags.get("--state-dir") ?? deps.env.HOSTWATCH_STATE_DIR;
  if (dir === undefined || dir === "") {
    throw new UsageError("--state-dir is required outside host_watch");
  }
  return dir;
};

const checkTimeoutMsOf = (flags: Map<string, string>): number => {
  const raw = flags.get("--check-timeout");
  if (raw === undefined) return RUNNER_CHECK_TIMEOUT.defaultSeconds * 1000;
  const seconds = Number(raw);
  if (
    !Number.isFinite(seconds) ||
    seconds < RUNNER_CHECK_TIMEOUT.minSeconds ||
    seconds > RUNNER_CHECK_TIMEOUT.maxSeconds
  ) {
    throw new UsageError(
      `--check-timeout must be ${RUNNER_CHECK_TIMEOUT.minSeconds} to ${RUNNER_CHECK_TIMEOUT.maxSeconds} seconds`
    );
  }
  return seconds * 1000;
};

const run = async (argv: readonly string[], deps: CliDeps): Promise<number> => {
  const [command, ...args] = argv;
  if (command === "step") {
    const flags = parseFlags(args, ["--def", "--state-dir", "--check-timeout"]);
    const result = await runTick({
      checkTimeoutMs: checkTimeoutMsOf(flags),
      cwd: deps.cwd,
      def: loadDefinition(required(flags, "--def")),
      now: deps.now,
      runSensor: deps.runSensor,
      stateDir: stateDirOf(flags, deps),
      ...(deps.writeHooks === undefined ? {} : { writeHooks: deps.writeHooks }),
    });
    for (const line of result.lines) deps.print(line);
    return result.exitCode;
  }
  if (command === "status") {
    const flags = parseFlags(args, ["--state-dir"]);
    for (const line of statusLines(loadRunnerState(stateDirOf(flags, deps)))) {
      deps.print(line);
    }
    return 0;
  }
  if (command === "validate") {
    const flags = parseFlags(args, ["--def"]);
    const def = loadDefinition(required(flags, "--def"));
    deps.print(
      `VALID: ${def.id} (${Object.keys(def.states).length} states, ${Object.keys(def.sensors).length} sensors)`
    );
    return 0;
  }
  throw new UsageError(
    command === undefined ? "missing command" : `unknown command ${command}`
  );
};

/** Run the CLI. Never throws; every failure is one safe `ERROR:` line and exit 2. */
export const main = async (
  argv: readonly string[],
  deps: CliDeps
): Promise<number> => {
  try {
    return await run(argv, deps);
  } catch (error) {
    if (error instanceof UsageError) {
      deps.print(`ERROR: ${error.message}`);
      for (const line of USAGE) deps.print(line);
      return RUNNER_EXIT.error;
    }
    deps.print(errorLine(error));
    return RUNNER_EXIT.error;
  }
};

/** Process entry for `bin/until-machine.mjs`. */
export const runProcess = async (): Promise<void> => {
  const runner = createShellConditionRunner();
  const lines: string[] = [];
  const code = await main(process.argv.slice(2), {
    cwd: process.cwd(),
    env: process.env,
    now: Date.now,
    print: (line) => {
      lines.push(line);
    },
    runSensor: runner.run,
  });
  await runner.drain();
  process.stdout.write(lines.length > 0 ? `${lines.join("\n")}\n` : "");
  process.exitCode = code;
};
