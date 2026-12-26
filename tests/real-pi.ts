import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createFauxCore } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type {
  AgentSession,
  ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";

import piUntil from "../extensions/pi-until.ts";
import type { PiUntilOptions } from "../extensions/pi-until.ts";
import type { TelemetrySink } from "../src/telemetry.ts";

const PROVIDER = "pi-until-faux";

export interface RealPi {
  readonly directory: string;
  readonly dispose: () => Promise<void>;
  /** Errors Pi caught from the extension's handlers. */
  readonly errors: readonly string[];
  readonly session: AgentSession;
}

/**
 * A real Pi AgentSession with this extension loaded and a scripted model. No
 * network, no operator settings, and an in-memory session. Use it when the
 * behavior under test belongs to Pi's agent loop rather than to pi-until.
 */
export const startRealPi = async (options: {
  /** Handlers Pi must run before pi-until's own. */
  readonly before?: (pi: ExtensionAPI) => void;
  readonly extend?: (pi: ExtensionAPI, directory: string) => void;
  readonly responses: (directory: string) => FauxResponseStep[];
  readonly until?: PiUntilOptions;
}): Promise<RealPi> => {
  const errors: string[] = [];
  const directory = mkdtempSync(join(tmpdir(), "pi-until-real-"));
  const settingsManager = SettingsManager.inMemory();
  const faux = createFauxCore({ provider: PROVIDER });
  faux.setResponses(options.responses(directory));
  const resourceLoader = new DefaultResourceLoader({
    agentDir: directory,
    cwd: directory,
    extensionFactories: [
      (pi) => {
        options.before?.(pi);
        piUntil(pi, {
          environment: {},
          handoff: false,
          telemetry: {
            enabled: false,
            filePath: "memory",
            record: vi.fn<TelemetrySink["record"]>(),
          },
          ...options.until,
        });
        options.extend?.(pi, directory);
      },
    ],
    noContextFiles: true,
    noExtensions: true,
    noPromptTemplates: true,
    noSkills: true,
    noThemes: true,
    settingsManager,
  });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({
    authPath: join(directory, "auth.json"),
    modelsPath: null,
    modelsStorePath: join(directory, "models-store.json"),
    refreshOnCreate: false,
  });
  modelRuntime.registerProvider(PROVIDER, {
    api: faux.api,
    apiKey: "faux",
    baseUrl: "http://127.0.0.1:0",
    models: faux.models.map((model) => ({ ...model })),
    streamSimple: faux.streamSimple,
  });
  const model = modelRuntime.getModel(PROVIDER, faux.getModel().id);
  if (model === undefined) throw new Error("scripted model was not registered");
  const { session } = await createAgentSession({
    agentDir: directory,
    cwd: directory,
    model,
    modelRuntime,
    noTools: "builtin",
    resourceLoader,
    sessionManager: SessionManager.inMemory(directory),
    settingsManager,
  });
  // Pi emits session_start after a reload only if the host bound something.
  await session.bindExtensions({
    mode: "rpc",
    onError: ({ error, event }) => {
      errors.push(`${event}: ${error}`);
    },
  });
  return {
    directory,
    dispose: async () => {
      await session.extensionRunner.emit({
        reason: "new",
        type: "session_shutdown",
      });
      session.dispose();
      rmSync(directory, { force: true, recursive: true });
    },
    errors,
    session,
  };
};
