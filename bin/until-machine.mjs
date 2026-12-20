#!/usr/bin/env node
// until-machine: one tick of a machine watch per call, for host_watch.
// The sources are TypeScript. Node strips types natively, except under
// node_modules, so an installed copy registers a hook that strips this
// package's own .ts files and nothing else.
import { readFileSync } from "node:fs";
import module from "node:module";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const rootPath = fileURLToPath(root);

const ignoreWarning = () => {
  // Held back on purpose; see strip.
};

const strip = (source) => {
  // stripTypeScriptTypes warns once as experimental; that warning would land
  // in the host_watch mail, so hold it back.
  const original = process.emitWarning.bind(process);
  process.emitWarning = ignoreWarning;
  try {
    return module.stripTypeScriptTypes(source);
  } finally {
    process.emitWarning = original;
  }
};

if (rootPath.split(/[/\\]/u).includes("node_modules")) {
  module.registerHooks({
    load(url, context, nextLoad) {
      if (url.startsWith(root.href) && url.endsWith(".ts")) {
        const source = readFileSync(fileURLToPath(url), "utf-8");
        return { format: "module", shortCircuit: true, source: strip(source) };
      }
      return nextLoad(url, context);
    },
  });
}

/** @type {{ runProcess: () => Promise<void> }} */
let cli;
try {
  cli = await import(new URL("src/until-machine-cli.ts", root).href);
} catch (error) {
  // One safe line: host_watch mails this output, so no stack or paths.
  const missing =
    error?.code === "ERR_MODULE_NOT_FOUND"
      ? /Cannot find package '(?<name>[^']+)'/u.exec(String(error.message))
          ?.groups?.name
      : undefined;
  process.stdout.write(
    missing === undefined
      ? `ERROR: until-machine failed to load (${error?.code ?? error?.name ?? "unknown"})\n`
      : `ERROR: until-machine needs the ${missing} package; run npm install in the pi-until checkout, or install ${missing} beside it\n`
  );
  process.exit(2);
}
await cli.runProcess();
