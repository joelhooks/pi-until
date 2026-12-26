import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";

import { startRealPi } from "./real-pi.ts";
import type { RealPi } from "./real-pi.ts";

const live: RealPi[] = [];
afterEach(async () => {
  await Promise.all(live.splice(0).map((pi) => pi.dispose()));
});

const untilArguments = {
  action: "start",
  condition: "test -e .done",
  intervalSeconds: 60,
};

/**
 * One assistant message with both calls, through Pi's own agent loop. The
 * slow tool clears a stale `.done`, as `rm -f .done; start-job` would.
 */
const runBatch = async (
  order: readonly ("clear_done" | "until")[],
  slowMs: number
) => {
  const checks: string[] = [];
  const pi = await startRealPi({
    extend: (api, directory) => {
      writeFileSync(join(directory, ".done"), "from the last run\n");
      api.registerTool({
        description: "Clear the old marker slowly",
        execute: async () => {
          await new Promise((resolve) => {
            setTimeout(resolve, slowMs);
          });
          rmSync(join(directory, ".done"));
          return { content: [{ text: "cleared", type: "text" }], details: {} };
        },
        label: "Clear",
        name: "clear_done",
        parameters: Type.Object({}),
      });
    },
    responses: () => [
      fauxAssistantMessage(
        order.map((name) =>
          fauxToolCall(name, name === "until" ? untilArguments : {})
        ),
        { stopReason: "toolUse" }
      ),
      fauxAssistantMessage("Waiting."),
      fauxAssistantMessage("Saw the wake."),
    ],
    until: {
      runCheck: async (input) => {
        const present = existsSync(join(input.cwd, ".done"));
        checks.push(present ? "stale" : "clear");
        return { code: present ? 0 : 1, killed: false };
      },
    },
  });
  live.push(pi);
  await pi.session.prompt("Start the job and watch it.");
  await vi.waitFor(() => expect(checks).toHaveLength(1));
  const finished = pi.session.sessionManager
    .getBranch()
    .filter(
      (entry) =>
        entry.type === "custom" && entry.customType === "pi-until-finished"
    );
  return { checks, finished };
};

it("runs the first check after a slower call written before until in the same message", async () => {
  const { checks, finished } = await runBatch(["clear_done", "until"], 150);
  expect(checks).toEqual(["clear"]);
  expect(finished).toHaveLength(0);
});

it("cannot protect a first check when until is written before the other call", async () => {
  const { checks, finished } = await runBatch(["until", "clear_done"], 150);
  expect(checks).toEqual(["stale"]);
  expect(finished).toHaveLength(1);
});
