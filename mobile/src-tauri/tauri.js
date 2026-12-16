#!/usr/bin/env node
// The generated Android Gradle plugin runs `node tauri android android-studio-script` with this folder as the
// working directory, but the CLI lives in the repo's node_modules. Forward to it.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const here = fileURLToPath(new URL(".", import.meta.url));
const bin = join(here, "..", "..", "node_modules", "@tauri-apps", "cli", "tauri.js");
const r = spawnSync(process.execPath, [bin, ...process.argv.slice(2)], { stdio: "inherit" });
process.exit(r.status ?? 1);
