#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const DIST_ROOT = path.join(ROOT, "dist", "kankan-dlna");

fs.rmSync(path.join(ROOT, "dist"), { recursive: true, force: true });
fs.mkdirSync(DIST_ROOT, { recursive: true });

for (const entry of ["extension", "native", "scripts", "docs", "tests"]) {
  fs.cpSync(path.join(ROOT, entry), path.join(DIST_ROOT, entry), {
    recursive: true,
    force: true,
    errorOnExist: false
  });
}
for (const file of [
  "LICENSE",
  "NOTICE",
  "README.md",
  "THIRD_PARTY_NOTICES.md",
  "package.json"
]) {
  fs.copyFileSync(path.join(ROOT, file), path.join(DIST_ROOT, file));
}
for (const file of [
  "native/run-host.sh",
  "native/kankan-dlna-host.js",
  "scripts/install.command",
  "scripts/install.js"
]) {
  fs.chmodSync(path.join(DIST_ROOT, file), 0o755);
}

process.stdout.write(`${DIST_ROOT}\n`);
