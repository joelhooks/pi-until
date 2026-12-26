// Real Pi over RPC, with a scripted model on loopback. No operator settings,
// credentials, sessions or paid calls.
// Run: node tests/live-combined.mjs <pi-launcher>
// Proves two things: a first check sees what the bash call before it did, and
// three watches that finish while the agent is busy arrive as one message.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const launcher = process.argv[2];
assert.ok(launcher, "Pass the Pi launcher path");
const root = await mkdtemp(join(tmpdir(), "pi-until-live-combined-"));
const home = join(root, "home");
const work = join(root, "work");
const sessions = join(root, "sessions");
await mkdir(join(home, ".pi", "agent"), { recursive: true });
await mkdir(work);
await writeFile(join(work, ".done"), "from the last run\n");

const call = (name, args) => ({ args: JSON.stringify(args), name });
const watch = (label, condition) =>
  call("until", { action: "start", condition, intervalSeconds: 300, label });
/** One entry per model request, in order. */
const script = [
  {
    calls: [
      call("bash", { command: "sleep 1; rm .done" }),
      watch("fresh", "test -e .done"),
    ],
  },
  {
    calls: [
      watch("alpha", "true"),
      watch("beta", "true"),
      watch("gamma", "true"),
    ],
  },
  { calls: [call("bash", { command: "sleep 2" })] },
  { text: "Long run finished." },
  { text: "Looked at each one." },
];

/** @type {{messages: unknown[]}[]} */
const requests = [];
/** @param {import("node:http").IncomingMessage} request @param {import("node:http").ServerResponse} response */
const reply = async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  const step = script[requests.length] ?? { text: "Unexpected extra turn." };
  requests.push(JSON.parse(body));
  const chunk = (delta, finish = null) =>
    response.write(
      `data: ${JSON.stringify({
        choices: [{ delta, finish_reason: finish, index: 0 }],
        created: 0,
        id: `reply-${requests.length}`,
        model: "scripted",
        object: "chat.completion.chunk",
      })}\n\n`
    );
  response.writeHead(200, { "content-type": "text/event-stream" });
  chunk({ content: step.text ?? "", role: "assistant" });
  for (const [index, item] of (step.calls ?? []).entries())
    chunk({
      tool_calls: [
        {
          function: { arguments: item.args, name: item.name },
          id: `call-${requests.length}-${index}`,
          index,
          type: "function",
        },
      ],
    });
  chunk({}, step.calls === undefined ? "stop" : "tool_calls");
  response.end("data: [DONE]\n\n");
};
const server = createServer((request, response) => {
  void reply(request, response);
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const { port } = server.address();
await writeFile(
  join(home, ".pi", "agent", "models.json"),
  JSON.stringify({
    providers: {
      loopback: {
        api: "openai-completions",
        apiKey: "none",
        baseUrl: `http://127.0.0.1:${port}/v1`,
        models: [{ id: "scripted" }],
      },
    },
  })
);

const pi = spawn(
  launcher,
  [
    "--mode",
    "rpc",
    "--model",
    "loopback/scripted",
    "--session-dir",
    sessions,
    "-e",
    resolve(import.meta.dirname, "../extensions/pi-until.ts"),
    "--offline",
    "--approve",
    "--no-extensions",
    "--no-mcp",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
  ],
  {
    cwd: work,
    env: {
      HOME: home,
      PATH: process.env.PATH,
      PI_UNTIL_TELEMETRY: "0",
      TMPDIR: tmpdir(),
    },
    stdio: ["pipe", "ignore", "pipe"],
  }
);
let errors = "";
pi.stderr.on("data", (chunk) => {
  errors += chunk;
});
try {
  pi.stdin.write(
    `${JSON.stringify({ id: "go", message: "Start the long run.", type: "prompt" })}\n`
  );
  const deadline = Date.now() + 60_000;
  while (requests.length < script.length) {
    assert.ok(
      Date.now() < deadline && pi.exitCode === null,
      `Pi made ${requests.length} of ${script.length} requests: ${errors}`
    );
    // oxlint-disable-next-line no-await-in-loop -- Waiting for another process.
    await delay(50);
  }
  // Long enough for a second wake to start a turn if one were still queued.
  await delay(3_000);
} finally {
  pi.stdin.end();
  if (pi.exitCode === null) await once(pi, "exit");
  server.close();
}

const files = await readdir(sessions, { recursive: true });
const file = files.find((name) => name.endsWith(".jsonl"));
assert.ok(file, "Pi saved the session");
const text = await readFile(join(sessions, file), "utf-8");
/** @type {{type: string, customType?: string, content: string, data: {label: string}, details: {receipts: {label: string}[]}}[]} */
const entries = text
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));
const wakes = entries.filter(
  (entry) =>
    entry.type === "custom_message" && entry.customType?.startsWith("pi-until")
);
const finished = entries
  .filter((entry) => entry.customType === "pi-until-finished")
  .map((entry) => entry.data.label);

assert.equal(requests.length, script.length, "one turn for all three results");
assert.deepEqual(
  finished,
  ["alpha", "beta", "gamma"],
  "fresh is still waiting"
);
assert.equal(wakes.length, 1);
const [wake] = wakes;
assert.deepEqual(
  wake.details.receipts.map((receipt) => receipt.label),
  ["alpha", "beta", "gamma"]
);
assert.equal(
  wake.content.split("The condition was true when checked.").length,
  2
);
const lastRequest = JSON.stringify(requests.at(-1).messages);
for (const label of ["alpha", "beta", "gamma"])
  assert.ok(lastRequest.includes(`Label: ${label}`), "the model saw it");
console.log(
  JSON.stringify(
    { finished, message: wake.content, modelTurns: requests.length, root },
    null,
    2
  )
);
