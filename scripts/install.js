#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  ROOT,
  assertExpectedExtensionId,
  browserTargets,
  extensionIdFromKey,
  isExpectedNativeManifest,
  nativeManifest,
  parseBrowserSelection,
  readJson,
  resolveInstallRoot,
  writeJsonAtomic
} = require("./lib/native-messaging");

function copyDirectory(source, destination) {
  fs.mkdirSync(destination, { recursive: true });
  fs.cpSync(source, destination, {
    recursive: true,
    force: true,
    errorOnExist: false
  });
}

function sharedProgramIsComplete(stableRoot, extensionId) {
  const extensionManifestPath = path.join(stableRoot, "extension", "manifest.json");
  const runHostPath = path.join(stableRoot, "native", "run-host.sh");
  const hostPath = path.join(stableRoot, "native", "kankan-dlna-host.js");
  const installedManifest = readJson(extensionManifestPath);
  return Boolean(
    installedManifest?.key
    && extensionIdFromKey(installedManifest.key) === extensionId
    && fs.existsSync(runHostPath)
    && fs.existsSync(hostPath)
  );
}

function installSharedProgram(stableRoot) {
  const extensionDestination = path.join(stableRoot, "extension");
  const nativeDestination = path.join(stableRoot, "native");
  copyDirectory(path.join(ROOT, "extension"), extensionDestination);
  copyDirectory(path.join(ROOT, "native"), nativeDestination);
  fs.chmodSync(path.join(nativeDestination, "run-host.sh"), 0o755);
  fs.chmodSync(path.join(nativeDestination, "kankan-dlna-host.js"), 0o755);
  return { extensionDestination, nativeDestination };
}

function nextSteps(browsers, extensionDestination) {
  const steps = [];
  for (const browser of browsers) {
    const scheme = browser.browser === "edge" ? "edge" : "chrome";
    steps.push(`Open ${scheme}://extensions in the intended ${browser.label} profile.`);
    steps.push(`If the Kankan extension is loaded, click Reload on its card.`);
    steps.push(
      `If it is not loaded, enable Developer mode and choose Load unpacked with ${extensionDestination}.`
    );
  }
  steps.push("Close and reopen the extension popup, then click Rescan on the existing Kankan page.");
  steps.push("Open the Kankan Huikan page and use the extension only when ready.");
  return [...new Set(steps)];
}

function main() {
  const force = process.argv.includes("--force");
  const stageOnly = process.argv.includes("--stage-only");
  const browserSelection = parseBrowserSelection(process.argv.slice(2));
  const stableRoot = resolveInstallRoot();
  const targets = browserTargets(browserSelection);

  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "extension", "manifest.json"), "utf8"));
  const extensionId = extensionIdFromKey(manifest.key);
  assertExpectedExtensionId(extensionId);

  const rootExists = fs.existsSync(stableRoot);
  const canReuseExistingProgram = rootExists
    && !force
    && sharedProgramIsComplete(stableRoot, extensionId);

  if (rootExists && !force && !canReuseExistingProgram) {
    throw new Error(`Install root already exists or is incomplete: ${stableRoot}. Use --force to update.`);
  }

  const extensionDestination = path.join(stableRoot, "extension");
  const nativeDestination = path.join(stableRoot, "native");
  if (!canReuseExistingProgram) {
    installSharedProgram(stableRoot);
  }
  const runHostPath = path.join(nativeDestination, "run-host.sh");
  const desiredManifest = nativeManifest(runHostPath, extensionId);

  const browserResults = [];
  if (!stageOnly) {
    const plans = targets.map((target) => {
      const exists = fs.existsSync(target.nativeManifestPath);
      const current = exists ? readJson(target.nativeManifestPath) : null;
      if (exists && !current && !force) {
        throw new Error(`Cannot read native manifest without --force: ${target.nativeManifestPath}`);
      }
      if (exists && current
        && !isExpectedNativeManifest(current, runHostPath, extensionId)
        && !force) {
        throw new Error(
          `Different native manifest already exists: ${target.nativeManifestPath}. Use --force to replace it.`
        );
      }
      return {
        ...target,
        status: exists
          && isExpectedNativeManifest(current, runHostPath, extensionId)
          ? "already-installed"
          : "registered"
      };
    });
    for (const plan of plans) {
      if (plan.status === "registered") {
        writeJsonAtomic(plan.nativeManifestPath, desiredManifest);
      }
      browserResults.push({
        browser: plan.browser,
        label: plan.label,
        status: plan.status,
        nativeManifestPath: plan.nativeManifestPath
      });
    }
  }

  const result = {
    ok: true,
    stageOnly,
    extensionId,
    stableRoot,
    extensionPath: extensionDestination,
    nativePath: nativeDestination,
    nativeHostPath: runHostPath,
    browsers: browserResults,
    nativeManifestPath: browserResults[0]?.nativeManifestPath || null,
    nextSteps: nextSteps(targets, extensionDestination)
  };

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
