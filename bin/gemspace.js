#!/usr/bin/env node
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const distEntryUrl = new URL("../dist/cli.js", import.meta.url);
const distEntryPath = fileURLToPath(distEntryUrl);

if (!existsSync(distEntryPath)) {
  process.stderr.write(
    "gemspace is not built yet. Run `pnpm build` before invoking bin/gemspace.js.\n",
  );
  process.exit(1);
}

const { runCli } = await import(distEntryUrl.href);

runCli(process.argv.slice(2))
  .then((code) => {
    process.exit(code);
  })
  .catch((error) => {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
