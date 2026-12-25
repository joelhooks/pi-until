import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";
import { SimulatedClock } from "xstate";

import { newestSuspension, SUSPENDED_ENTRY_TYPE } from "../src/suspension.ts";
import { FakeSession, loadExtension, receiptOf, sleep } from "./fake-pi.ts";
import type { FakeExtension } from "./fake-pi.ts";

const directories: string[] = [];
const extensions: FakeExtension[] = [];
afterEach(async () => {
  await Promise.all(
    extensions.splice(0).map((extension) => extension.shutdown("quit"))
  );
  vi.restoreAllMocks();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
const processListeners = () => [
  process.listeners("exit"),
  process.listeners("SIGHUP"),
  process.listeners("SIGTERM"),
];
const fixture = () => {
  const directory = mkdtempSync(join(tmpdir(), "until-exit-"));
  directories.push(directory);
  const session = new FakeSession();
  const extension = loadExtension(session, { handoff: { directory } });
  extensions.push(extension);
  const { ctx } = session.context();
  return { session, extension, ctx, directory };
};
const arm = async (
  extension: FakeExtension,
  session: FakeSession,
  condition?: string
) =>
  receiptOf(
    await extension.tool(
      "repeat",
      {
        action: "repeat",
        intervalSeconds: 300,
        timeoutSeconds: 3600,
        // Equal lifetimes cover the drift only when the phases also match.
        ...(condition === undefined ? {} : { condition, jitter: false }),
        instruction: "Inspect fresh fixtures",
        quickRef: "fixture",
        label: "pending fixture",
      },
      new AbortController().signal,
      undefined,
      session.context().ctx
    )
  );

it.each(["exit", "SIGHUP", "SIGTERM"] as const)(
  "journals and publishes synchronously on %s, once across shutdown",
  async (event) => {
    const { session, extension, ctx, directory } = fixture();
    const listeners = () =>
      event === "exit" ? process.listeners("exit") : process.listeners(event);
    const before = new Set<unknown>(listeners());
    await extension.sessionStart("startup", ctx);
    const receipt = await arm(extension, session);
    const hook = listeners().find((listener) => !before.has(listener));
    expect(hook).toBeDefined();
    // Invoke only this fixture's listener. Never send a signal to the test host.
    vi.spyOn(process, "kill").mockReturnValue(true);
    if (hook !== undefined) Reflect.apply(hook, process, [0]);
    const path = join(directory, `${session.id}.json`);
    const published = readFileSync(path, "utf-8");
    expect(
      newestSuspension(session.entries)?.watches.map((watch) => watch.facts.id)
    ).toEqual([receipt.id]);
    if (hook !== undefined) Reflect.apply(hook, process, [0]);
    await extension.shutdown("quit", ctx);
    expect(
      session.entries.filter(
        (entry) =>
          entry.type === "custom" && entry.customType === SUSPENDED_ENTRY_TYPE
      )
    ).toHaveLength(1);
    // A second publication would replace the transfer id and permit replay.
    expect(readFileSync(path, "utf-8")).toBe(published);
    expect(listeners()).not.toContain(hook);
  }
);

it("journals on a caught signal but waits for host settlement to publish", async () => {
  const { session, extension, ctx, directory } = fixture();
  const host = vi.fn<() => void>();
  vi.useFakeTimers();
  process.on("SIGTERM", host);
  try {
    const before = new Set(process.listeners("SIGTERM"));
    await extension.sessionStart("startup", ctx);
    const receipt = await arm(extension, session);
    const hook = process
      .listeners("SIGTERM")
      .find((listener) => !before.has(listener));
    expect(hook).toBeDefined();
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    if (hook !== undefined) Reflect.apply(hook, process, []);
    expect(kill).not.toHaveBeenCalled();
    expect(
      newestSuspension(session.entries)?.watches.map((watch) => watch.facts.id)
    ).toEqual([receipt.id]);
    expect(existsSync(join(directory, `${session.id}.json`))).toBe(false);
    const manager = ctx.sessionManager;
    try {
      Object.defineProperty(ctx, "sessionManager", {
        configurable: true,
        get: () => {
          throw new Error("This extension ctx is stale");
        },
      });
      await vi.advanceTimersByTimeAsync(5_000);
    } finally {
      Object.defineProperty(ctx, "sessionManager", {
        configurable: true,
        value: manager,
      });
    }
    expect(
      extension.telemetry.filter((event) => event.event === "signal-held")
    ).toEqual([{ event: "signal-held", signal: "SIGTERM", delayMs: 5_000 }]);
    if (hook !== undefined) Reflect.apply(hook, process, []);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(
      extension.telemetry.filter((event) => event.event === "signal-held")
    ).toHaveLength(1);
    await extension.shutdown("quit", ctx);
    expect(existsSync(join(directory, `${session.id}.json`))).toBe(true);
  } finally {
    process.off("SIGTERM", host);
    vi.useRealTimers();
  }
});

it("detaches process clients even when a non-quit shutdown journal fails", async () => {
  const { session, extension, ctx } = fixture();
  const before = processListeners();
  await extension.sessionStart("startup", ctx);
  await arm(extension, session);
  extension.appendEntry.mockImplementationOnce(() => {
    throw new Error("reload journal unavailable");
  });
  await expect(extension.shutdown("reload", ctx)).rejects.toThrow(
    "reload journal unavailable"
  );
  expect(processListeners()).toEqual(before);
});

it("keeps an interrupted reload as reload work, not a quit handoff", async () => {
  const { session, extension, ctx, directory } = fixture();
  const before = new Set(process.listeners("exit"));
  await extension.sessionStart("startup", ctx);
  const receipt = await arm(extension, session);
  const hook = process
    .listeners("exit")
    .find((listener) => !before.has(listener));
  const stopping = extension.shutdown("reload", ctx);
  hook?.(129);
  expect(newestSuspension(session.entries)?.reason).toBe("reload");
  expect(existsSync(join(directory, `${session.id}.json`))).toBe(false);
  await stopping;
  const next = loadExtension(session, { handoff: { directory } });
  extensions.push(next);
  await next.sessionStart("reload", ctx);
  const result = await next.tool(
    "list",
    { action: "list" },
    new AbortController().signal,
    undefined,
    ctx
  );
  expect(result.details).toMatchObject({ watches: [{ id: receipt.id }] });
});

it("cancels actors on journal failure and retries frozen values without restarting shutdown", async () => {
  const { session, extension, ctx, directory } = fixture();
  const before = new Set(process.listeners("exit"));
  await extension.sessionStart("startup", ctx);
  const receipt = await arm(extension, session);
  const hook = process
    .listeners("exit")
    .find((listener) => !before.has(listener));
  expect(hook).toBeDefined();
  const append = extension.appendEntry.getMockImplementation();
  if (append === undefined) throw new Error("missing append implementation");
  let full = true;
  let attempts = 0;
  extension.appendEntry.mockImplementation((type, data) => {
    if (type === SUSPENDED_ENTRY_TYPE) {
      attempts += 1;
      if (full)
        throw Object.assign(new Error("private journal failure"), {
          code: "ENOSPC",
        });
    }
    append(type, data);
  });
  try {
    hook?.(129);
    const list = await extension.tool(
      "list",
      { action: "list" },
      new AbortController().signal,
      undefined,
      ctx
    );
    expect(list.details).toMatchObject({
      watches: [{ id: receipt.id, status: "cancelled" }],
    });
    hook?.(129);
    expect(newestSuspension(session.entries)).toBeUndefined();
    full = false;
    hook?.(129);
    expect(attempts).toBe(3);
    expect(
      newestSuspension(session.entries)?.watches.map((watch) => watch.facts.id)
    ).toEqual([receipt.id]);
    expect(existsSync(join(directory, `${session.id}.json`))).toBe(true);
  } finally {
    full = false;
  }
});

it("does not create quit authority for an unrelated crash exit", async () => {
  const { session, extension, ctx } = fixture();
  const before = new Set(process.listeners("exit"));
  await extension.sessionStart("startup", ctx);
  await arm(extension, session);
  const hook = process
    .listeners("exit")
    .find((listener) => !before.has(listener));
  expect(hook).toBeDefined();
  if (hook !== undefined) Reflect.apply(hook, process, [1]);
  expect(newestSuspension(session.entries)).toBeUndefined();
});

it("lists pending inherited ids, labels, and deadlines without activating them", async () => {
  const { session, extension, directory } = fixture();
  const receipt = await arm(extension, session);
  const successor = session.fork();
  const next = loadExtension(successor, {
    handoff: {
      directory,
      predecessorId: session.id,
      successorId: successor.id,
    },
  });
  extensions.push(next);
  const { ctx } = successor.context();
  await next.sessionStart("startup", ctx);
  const result = await next.tool(
    "list",
    { action: "list" },
    new AbortController().signal,
    undefined,
    ctx
  );
  expect(result.details).toMatchObject({
    watches: [],
    handoffPending: {
      predecessorId: session.id,
      phase: "waiting",
      overdue: false,
      rearm: "wait",
      watches: [
        {
          id: receipt.id,
          label: "pending fixture",
          expiresAt: receipt.expiresAt,
        },
      ],
    },
  });
  expect(result.content[0]?.text).toContain(receipt.id);
  expect(result.content[0]?.text).toContain("handoff deadline");
  expect(result.content[0]?.text).toContain(
    "Handoff pending; do not re-arm these watches. Snapshot inventory (not active here):"
  );
});

it.each(["none", "same", "different gate"])(
  "explains an overdue handoff and adopts late work with re-arm: %s",
  async (replacement) => {
    const { session, extension, directory } = fixture();
    const gate = "false # private-gate";
    const original = await arm(extension, session, gate);
    const successor = session.fork();
    const clock = new SimulatedClock();
    clock.set(Date.now() + 1000);
    const next = loadExtension(successor, {
      clock,
      handoff: {
        directory,
        predecessorId: session.id,
        successorId: successor.id,
        waitMs: 10,
      },
    });
    extensions.push(next);
    const { ctx, notify } = successor.context();
    const list = () =>
      next.tool(
        "list",
        { action: "list" },
        new AbortController().signal,
        undefined,
        ctx
      );
    await next.sessionStart("startup", ctx);
    clock.increment(10);
    const deadline = new Date(clock.now()).toISOString();
    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledWith(
        expect.stringContaining("nothing to adopt"),
        "warning"
      )
    );
    const view = await list();
    expect(view.details).toMatchObject({
      watches: [],
      handoffPending: {
        deadline,
        phase: "watching",
        overdue: true,
        activeHere: false,
        rearm: "confirm-predecessor-gone",
        watches: [{ id: original.id }],
      },
    });
    for (const text of [
      view.content[0]?.text,
      JSON.stringify(notify.mock.calls),
    ]) {
      expect(text).toContain(`overdue (due ${deadline})`);
      expect(text).toContain("not running");
      expect(text).toContain("may re-arm");
      expect(text).toContain("confirm the old Pi is gone");
      expect(text).not.toContain("do not re-arm");
    }
    const local =
      replacement === "none"
        ? undefined
        : await arm(
            next,
            successor,
            replacement === "same" ? gate : "false # other-gate"
          );
    await extension.shutdown("quit");
    await vi.waitFor(async () => {
      const result = await list();
      expect(result.details).not.toHaveProperty("handoffPending");
      const ids =
        result.details && "watches" in result.details
          ? result.details.watches.map((w) => w.id)
          : [];
      expect(ids.sort()).toEqual(
        [
          ...(replacement === "same" ? [] : [original.id]),
          ...(local ? [local.id] : []),
        ].sort()
      );
    });
    const notices = JSON.stringify(notify.mock.calls);
    if (replacement === "same")
      expect(notices).toContain(`Skipped ${original.id}`);
    if (replacement === "different gate")
      expect(notices).toContain("kept both");
    expect(notices).not.toMatch(
      /private-gate|other-gate|Inspect fresh fixtures/u
    );
  }
);

it("writes before awaiting an in-flight shell check's descendant cleanup", async () => {
  const { session, extension, ctx } = fixture();
  await extension.sessionStart("startup", ctx);
  const receipt = receiptOf(
    await extension.tool(
      "start",
      {
        action: "start",
        condition: "sleep 30",
        intervalSeconds: 300,
        timeoutSeconds: 3600,
      },
      new AbortController().signal,
      undefined,
      ctx
    )
  );
  await sleep(40);
  const stopping = extension.shutdown("quit", ctx);
  expect(
    newestSuspension(session.entries)?.watches.map((watch) => watch.facts.id)
  ).toEqual([receipt.id]);
  await stopping;
});

it("writes pending same-session restoration before its filesystem awaits settle", async () => {
  const { session, extension, ctx, directory } = fixture();
  const receipt = await arm(extension, session);
  await extension.shutdown("quit", ctx);
  const next = loadExtension(session, { handoff: { directory } });
  extensions.push(next);
  const starting = next.sessionStart("startup", ctx);
  const stopping = next.shutdown("quit", ctx);
  // session_start is still consuming its old mailbox. No active actor exists yet.
  expect(
    newestSuspension(session.entries)?.watches.map((watch) => watch.facts.id)
  ).toEqual([receipt.id]);
  expect(
    next.entries.filter((entry) => entry.customType === SUSPENDED_ENTRY_TYPE)
  ).toHaveLength(1);
  await Promise.all([starting, stopping]);
  expect(
    newestSuspension(session.entries)?.watches.map((watch) => watch.facts.id)
  ).toEqual([receipt.id]);
});
