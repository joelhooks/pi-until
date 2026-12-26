import { expect, vi } from "vitest";
import { SimulatedClock } from "xstate";

import { FakeSession, loadExtension, receiptOf } from "./fake-pi.ts";
import type { FakeExtension, StartReason, UntilToolParams } from "./fake-pi.ts";

export const START = Date.parse("2026-12-26T10:00:00.000Z");

const live: FakeExtension[] = [];
export const closeWakeSessions = async () => {
  await Promise.all(
    live.splice(0).map((extension) => extension.shutdown("new"))
  );
};

interface SessionStartOptions {
  readonly idle?: boolean;
  /** Runs while Pi's session_start is still being handled. */
  readonly interrupt?: (extension: FakeExtension) => Promise<void>;
  readonly reason?: StartReason;
}

/**
 * A busy fake session on a simulated clock. The condition `true` passes at
 * once and any other one never does.
 */
export const setUp = async (
  options: Parameters<typeof loadExtension>[1] = {},
  session = new FakeSession(),
  { idle = false, interrupt, reason = "startup" }: SessionStartOptions = {}
) => {
  const clock = new SimulatedClock();
  clock.set(START);
  const extension = loadExtension(session, {
    clock,
    runCheck: async ({ command }) => ({
      code: command === "true" ? 0 : 1,
      killed: false,
    }),
    ...options,
  });
  live.push(extension);
  const { ctx, notify } = session.context({ idle });
  const starting = extension.sessionStart(reason, ctx);
  await interrupt?.(extension);
  await starting;
  const call = async (params: UntilToolParams) =>
    extension.tool(
      "call",
      params,
      new AbortController().signal,
      undefined,
      ctx
    );
  /** Start a watch and wait until its receipt says it finished. */
  const finish = async (
    label: string,
    params: Partial<UntilToolParams> = {}
  ) => {
    const { id } = receiptOf(
      await call({ action: "start", condition: "true", label, ...params })
    );
    await vi.waitFor(() =>
      expect(extension.entries).toContainEqual({
        customType: "pi-until-finished",
        data: expect.objectContaining({ id }),
      })
    );
    return id;
  };
  const settle = async () => {
    await extension.agentSettled(ctx);
    // The fake acknowledges a sent message on the next microtask.
    await Promise.resolve();
  };
  const text = (index: number) =>
    extension.messages[index]?.message.content ?? "";
  return { call, clock, ctx, extension, finish, notify, session, settle, text };
};

/** A trip that wakes the agent as it starts and again a minute later. */
export const landing = {
  id: "landing",
  initial: "landed",
  sensors: {},
  states: {
    arrived: {
      entry: [{ wake: "Joel arrived. Close out the trip." }],
      final: true,
      progress: "Arrived",
    },
    landed: {
      after: { seconds: 60, target: "arrived" },
      entry: [{ wake: "Joel landed. Check the gate." }],
      progress: "Landed",
    },
  },
};

export const startLanding = async (
  pi: Awaited<ReturnType<typeof setUp>>
): Promise<string> =>
  receiptOf(
    await pi.call({
      action: "machine",
      definition: structuredClone(landing),
      label: "trip",
      timeoutSeconds: 3_600,
    })
  ).id;

/** The numbered section titles of a combined message. */
export const titlesIn = (text: string) =>
  [...text.matchAll(/^## (?<title>\d+\. .*)$/gmu)].map(
    (match) => match.groups?.title
  );

/** Pi takes the message, runs something else, and settles without it. */
export const lose = async (pi: Awaited<ReturnType<typeof setUp>>) => {
  pi.clock.increment(5_000);
  await pi.extension.agentStart(pi.ctx);
  await pi.settle();
};
