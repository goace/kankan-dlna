import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE_DIRECTORY = path.join(ROOT, "dist", "kankan-dlna");
const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "kankan-package-smoke-"));
const installRoot = path.join(temporaryDirectory, "KankanEdgeDLNA");
const edgeHostDirectory = path.join(temporaryDirectory, "edge-hosts");
const chromeHostDirectory = path.join(temporaryDirectory, "chrome-hosts");
const edgeManifestPath = path.join(edgeHostDirectory, "com.kankan.dlna.json");
const chromeManifestPath = path.join(chromeHostDirectory, "com.kankan.dlna.json");
const environment = {
  ...process.env,
  KANKAN_INSTALL_ROOT: installRoot,
  KANKAN_EDGE_NATIVE_HOSTS_DIR: edgeHostDirectory,
  KANKAN_CHROME_NATIVE_HOSTS_DIR: chromeHostDirectory
};

function run(command, args, { json = true } = {}) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    env: environment,
    encoding: "utf8"
  });
  if (result.status !== 0) {
    throw new Error(result.stderr.trim() || `${command} failed`);
  }
  if (!json) {
    return result.stdout.trim();
  }
  return result.stdout.trim() ? JSON.parse(result.stdout) : null;
}

function readManifest(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

try {
  run(process.execPath, [path.join(ROOT, "scripts", "package.js")], { json: false });

  const installed = run(process.execPath, [
    path.join(PACKAGE_DIRECTORY, "scripts", "install.js"),
    "--browser",
    "all"
  ]);
  assert.deepEqual(installed.browsers.map(({ browser }) => browser), ["edge", "chrome"]);
  assert.equal(fs.existsSync(edgeManifestPath), true);
  assert.equal(fs.existsSync(chromeManifestPath), true);
  assert.equal(readManifest(edgeManifestPath).path, installed.nativeHostPath);
  assert.equal(readManifest(chromeManifestPath).path, installed.nativeHostPath);

  const repeated = run(process.execPath, [
    path.join(PACKAGE_DIRECTORY, "scripts", "install.js"),
    "--browser",
    "all"
  ]);
  assert.deepEqual(
    repeated.browsers.map(({ status }) => status),
    ["already-installed", "already-installed"]
  );

  const removedEdge = run(process.execPath, [
    path.join(PACKAGE_DIRECTORY, "scripts", "uninstall.js"),
    "--browser",
    "edge"
  ]);
  assert.equal(fs.existsSync(edgeManifestPath), false);
  assert.equal(fs.existsSync(chromeManifestPath), true);
  assert.equal(removedEdge.installRootPreserved, installRoot);

  run(process.execPath, [
    path.join(PACKAGE_DIRECTORY, "scripts", "install.js"),
    "--browser",
    "edge"
  ]);
  const removedChrome = run(process.execPath, [
    path.join(PACKAGE_DIRECTORY, "scripts", "uninstall.js"),
    "--browser",
    "chrome"
  ]);
  assert.equal(fs.existsSync(edgeManifestPath), true);
  assert.equal(fs.existsSync(chromeManifestPath), false);
  assert.equal(removedChrome.installRootPreserved, installRoot);

  const removedAll = run(process.execPath, [
    path.join(PACKAGE_DIRECTORY, "scripts", "uninstall.js"),
    "--browser",
    "all"
  ]);
  assert.equal(fs.existsSync(edgeManifestPath), false);
  assert.equal(fs.existsSync(chromeManifestPath), false);
  assert.equal(fs.existsSync(installRoot), false);
  assert.equal(removedAll.removedInstallRoot, installRoot);

  process.stdout.write(`${JSON.stringify({
    ok: true,
    packageDirectory: PACKAGE_DIRECTORY,
    browsersRegistered: ["edge", "chrome"],
    duplicateInstall: "already-installed",
    uninstallPreservedOtherBrowser: true,
    finalInstallRootRemoved: true
  }, null, 2)}\n`);
} finally {
  fs.rmSync(temporaryDirectory, { recursive: true, force: true });
}
