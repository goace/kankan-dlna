"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");
const assert = require("node:assert/strict");

const ROOT = path.resolve(__dirname, "..");
const EXPECTED_ID = "ahpleepfjabpoplhokoedppjmjblkonp";

function fixture() {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "kankan-install-test-"));
  const installRoot = path.join(temporaryDirectory, "KankanEdgeDLNA");
  const edgeDirectory = path.join(temporaryDirectory, "edge-hosts");
  const chromeDirectory = path.join(temporaryDirectory, "chrome-hosts");
  const environment = {
    ...process.env,
    KANKAN_INSTALL_ROOT: installRoot,
    KANKAN_EDGE_NATIVE_HOSTS_DIR: edgeDirectory,
    KANKAN_CHROME_NATIVE_HOSTS_DIR: chromeDirectory
  };
  return {
    temporaryDirectory,
    installRoot,
    edgeManifestPath: path.join(edgeDirectory, "com.kankan.dlna.json"),
    chromeManifestPath: path.join(chromeDirectory, "com.kankan.dlna.json"),
    environment
  };
}

function run(script, args, environment) {
  const result = spawnSync(process.execPath, [path.join(ROOT, "scripts", script), ...args], {
    cwd: ROOT,
    env: environment,
    encoding: "utf8"
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function readManifest(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

test("default install remains Edge and duplicate install is idempotent", (t) => {
  const current = fixture();
  t.after(() => fs.rmSync(current.temporaryDirectory, { recursive: true, force: true }));

  const first = run("install.js", [], current.environment);
  assert.equal(first.browsers.length, 1);
  assert.equal(first.browsers[0].browser, "edge");
  assert.equal(first.browsers[0].status, "registered");
  assert.equal(fs.existsSync(current.edgeManifestPath), true);
  assert.equal(fs.existsSync(current.chromeManifestPath), false);

  const edgeManifest = readManifest(current.edgeManifestPath);
  assert.equal(edgeManifest.path, path.join(current.installRoot, "native", "run-host.sh"));
  assert.deepEqual(edgeManifest.allowed_origins, [`chrome-extension://${EXPECTED_ID}/`]);
  assert.equal(fs.statSync(edgeManifest.path).mode & 0o111, 0o111);

  edgeManifest.description = "看看新闻 Edge DLNA 本地中转";
  fs.writeFileSync(current.edgeManifestPath, `${JSON.stringify(edgeManifest, null, 2)}\n`);
  const before = fs.readFileSync(current.edgeManifestPath, "utf8");
  const repeated = run("install.js", [], current.environment);
  assert.equal(repeated.browsers[0].status, "already-installed");
  assert.equal(fs.readFileSync(current.edgeManifestPath, "utf8"), before);
});

test("Chrome reuses the shared host and uninstalling one browser preserves the other", (t) => {
  const current = fixture();
  t.after(() => fs.rmSync(current.temporaryDirectory, { recursive: true, force: true }));

  run("install.js", [], current.environment);
  const chromeInstall = run("install.js", ["--browser", "chrome"], current.environment);
  assert.equal(chromeInstall.browsers[0].status, "registered");

  const edgeManifest = readManifest(current.edgeManifestPath);
  const chromeManifest = readManifest(current.chromeManifestPath);
  assert.equal(chromeManifest.path, edgeManifest.path);
  assert.deepEqual(chromeManifest.allowed_origins, edgeManifest.allowed_origins);

  const duplicateChrome = run("install.js", ["--browser=chrome"], current.environment);
  assert.equal(duplicateChrome.browsers[0].status, "already-installed");

  const removeEdge = run("uninstall.js", ["--browser", "edge"], current.environment);
  assert.equal(fs.existsSync(current.edgeManifestPath), false);
  assert.equal(fs.existsSync(current.chromeManifestPath), true);
  assert.equal(fs.existsSync(current.installRoot), true);
  assert.equal(removeEdge.installRootPreserved, current.installRoot);
  assert.deepEqual(removeEdge.remainingNativeManifests, [current.chromeManifestPath]);

  const reinstallEdge = run("install.js", [], current.environment);
  assert.equal(reinstallEdge.browsers[0].status, "registered");
  assert.equal(fs.existsSync(current.edgeManifestPath), true);

  const removeChrome = run("uninstall.js", ["--browser", "chrome"], current.environment);
  assert.equal(fs.existsSync(current.chromeManifestPath), false);
  assert.equal(fs.existsSync(current.edgeManifestPath), true);
  assert.equal(fs.existsSync(current.installRoot), true);
  assert.equal(removeChrome.installRootPreserved, current.installRoot);
});

test("all-browser install and uninstall remove the shared host only after both manifests", (t) => {
  const current = fixture();
  t.after(() => fs.rmSync(current.temporaryDirectory, { recursive: true, force: true }));

  const installed = run("install.js", ["--browser", "all"], current.environment);
  assert.deepEqual(installed.browsers.map(({ browser }) => browser), ["edge", "chrome"]);
  assert.equal(fs.existsSync(current.edgeManifestPath), true);
  assert.equal(fs.existsSync(current.chromeManifestPath), true);

  const removed = run("uninstall.js", ["--browser", "all"], current.environment);
  assert.equal(fs.existsSync(current.edgeManifestPath), false);
  assert.equal(fs.existsSync(current.chromeManifestPath), false);
  assert.equal(fs.existsSync(current.installRoot), false);
  assert.equal(removed.removedInstallRoot, current.installRoot);

  const repeated = run("uninstall.js", ["--browser", "all"], current.environment);
  assert.deepEqual(repeated.removedNativeManifests, []);
  assert.equal(repeated.removedInstallRoot, null);
});
