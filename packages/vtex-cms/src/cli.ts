#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { Command } from "commander";
import { DESCRIPTION, registerCommands } from "./register.ts";

const { version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

await registerCommands(
  new Command("vtex-cms").description(DESCRIPTION).version(version),
).parseAsync();
