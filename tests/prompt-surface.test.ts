import { createHash } from "node:crypto";

import { expect, it } from "vitest";

import { FakeSession, loadExtension } from "./fake-pi.ts";

const sha256 = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

/**
 * Every session that loads this extension sends these four values to the
 * model. Changing one byte costs each session a prompt-cache rebuild, so a
 * change here must be deliberate: update the hash in the same commit and say
 * why. Values are from release commit 2494d96.
 */
it("keeps the until prompt surface byte-identical", () => {
  const { definition } = loadExtension(new FakeSession());
  expect({
    description: sha256(definition.description),
    parameters: sha256(definition.parameters),
    promptGuidelines: sha256(definition.promptGuidelines),
    promptSnippet: sha256(definition.promptSnippet),
  }).toEqual({
    description:
      "71bd94eef91addeebdd07dcb6e05d82cac61593675e7c3d76da15fcb47db1334",
    parameters:
      "b01ca7a2e8bd51b5e9016af15bbb546b4f0b68d5adb2487ba81726469f2937e4",
    promptGuidelines:
      "d5a05beed456f402e4383a3ec61a4732452934ba4c7964dd843225e5961ed181",
    promptSnippet:
      "452c15b21277b0899091858b16ddb1082aa0e3e96c11dcb53866921c37747223",
  });
});
