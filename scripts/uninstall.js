#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  BROWSER_ORDER,
  EXPECTED_EXTENSION_ID,
  browserTargets,
  ensureSafeInstallRoot,
  isExpectedNativeManifest,
  parseBrowserSelection,
  readJson,
  resolveInstallRoot
} = require("./lib/native-messaging");

function main() {
  const browserSelection = parseBrowserSelection(process.argv.slice(2));
  const stableRoot = resolveInstallRoot();
  const runHostPath = path.join(stableRoot, "native", "run-host.sh");
  ensureSafeInstallRoot(stableRoot);

  const targets = browserTargets(browserSelection);
  const removed = [];
  const skipped = [];
  const absent = [];
  for (const target of targets) {
    if (!fs.existsSync(target.nativeManifestPath)) {
      absent.push(target.nativeManifestPath);
      continue;
    }
    const current = readJson(target.nativeManifestPath);
    if (!isExpectedNativeManifest(current, runHostPath, EXPECTED_EXTENSION_ID)) {
      skipped.push({
        browser: target.browser,
        nativeManifestPath: target.nativeManifestPath,
        reason: "The manifest does not point to this shared native host."
      });
      continue;
    }
    fs.rmSync(target.nativeManifestPath);
    removed.push({
      browser: target.browser,
      nativeManifestPath: target.nativeManifestPath
    });
  }

  const remaining = [];
  for (const target of browserTargets(BROWSER_ORDER)) {
    const current = readJson(target.nativeManifestPath);
    if (isExpectedNativeManifest(current, runHostPath, EXPECTED_EXTENSION_ID)) {
      remaining.push({
        browser: target.browser,
        nativeManifestPath: target.nativeManifestPath
      });
    }
  }

  const installRootExists = fs.existsSync(stableRoot);
  const canRemoveInstallRoot = installRootExists && remaining.length === 0;
  if (canRemoveInstallRoot) {
    fs.rmSync(stableRoot, { recursive: true, force: true });
  }

  process.stdout.write(`${JSON.stringify({
    ok: true,
    browsers: browserSelection,
    removedNativeManifests: removed.map(({ nativeManifestPath }) => nativeManifestPath),
    removedNativeManifest: removed[0]?.nativeManifestPath || null,
    absentNativeManifests: absent,
    skippedNativeManifests: skipped,
    remainingNativeManifests: remaining.map(({ nativeManifestPath }) => nativeManifestPath),
    removedInstallRoot: canRemoveInstallRoot ? stableRoot : null,
    installRootPreserved: installRootExists && !canRemoveInstallRoot ? stableRoot : null,
    extensionEntryRequiresManualRemoval: true
  }, null, 2)}\n`);
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
