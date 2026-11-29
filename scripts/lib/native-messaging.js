"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..", "..");
const NATIVE_NAME = "com.kankan.dlna";
const EXPECTED_EXTENSION_ID = "ahpleepfjabpoplhokoedppjmjblkonp";
const BROWSER_ORDER = ["edge", "chrome"];
const INSTALL_ROOT_NAMES = new Set(["KankanEdgeDLNA", "KankanDLNA"]);

function extensionIdFromKey(key) {
  const hash = crypto.createHash("sha256").update(Buffer.from(key, "base64")).digest("hex");
  return [...hash.slice(0, 32)]
    .map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)))
    .join("");
}

function defaultInstallRoot(homeDirectory = os.homedir()) {
  return path.join(homeDirectory, "Library", "Application Support", "KankanEdgeDLNA");
}

function resolveInstallRoot(environment = process.env, homeDirectory = os.homedir()) {
  return path.resolve(
    environment.KANKAN_INSTALL_ROOT || defaultInstallRoot(homeDirectory)
  );
}

function browserTarget(browser, environment = process.env, homeDirectory = os.homedir()) {
  const applicationSupport = path.join(homeDirectory, "Library", "Application Support");
  if (browser === "edge") {
    const directory = path.resolve(
      environment.KANKAN_EDGE_NATIVE_HOSTS_DIR
        || path.join(applicationSupport, "Microsoft Edge", "NativeMessagingHosts")
    );
    return {
      browser,
      label: "Edge",
      manifestDirectory: directory,
      nativeManifestPath: path.join(directory, `${NATIVE_NAME}.json`)
    };
  }
  if (browser === "chrome") {
    const directory = path.resolve(
      environment.KANKAN_CHROME_NATIVE_HOSTS_DIR
        || path.join(applicationSupport, "Google", "Chrome", "NativeMessagingHosts")
    );
    return {
      browser,
      label: "Chrome",
      manifestDirectory: directory,
      nativeManifestPath: path.join(directory, `${NATIVE_NAME}.json`)
    };
  }
  throw new Error(`Unsupported browser: ${browser}`);
}

function browserTargets(browsers, environment = process.env, homeDirectory = os.homedir()) {
  return browsers.map((browser) => browserTarget(browser, environment, homeDirectory));
}

function parseBrowserSelection(args) {
  let value = "edge";
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--browser") {
      value = args[index + 1] || "";
      index += 1;
      continue;
    }
    if (argument.startsWith("--browser=")) {
      value = argument.slice("--browser=".length);
      continue;
    }
    if (argument === "--edge") {
      value = "edge";
      continue;
    }
    if (argument === "--chrome") {
      value = "chrome";
      continue;
    }
    if (argument === "--all") {
      value = "all";
    }
  }

  const normalized = String(value).trim().toLowerCase();
  if (normalized === "all") {
    return [...BROWSER_ORDER];
  }
  if (!BROWSER_ORDER.includes(normalized)) {
    throw new Error("Browser must be edge, chrome, or all");
  }
  return [normalized];
}

function nativeManifest(runHostPath, extensionId = EXPECTED_EXTENSION_ID) {
  return {
    name: NATIVE_NAME,
    description: "看看新闻 DLNA 本地中转",
    path: runHostPath,
    type: "stdio",
    allowed_origins: [`chrome-extension://${extensionId}/`]
  };
}

function isExpectedNativeManifest(value, runHostPath, extensionId = EXPECTED_EXTENSION_ID) {
  return value?.name === NATIVE_NAME
    && path.resolve(String(value?.path || "")) === path.resolve(runHostPath)
    && value?.type === "stdio"
    && Array.isArray(value?.allowed_origins)
    && value.allowed_origins.length === 1
    && value.allowed_origins[0] === `chrome-extension://${extensionId}/`;
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, {
      mode: 0o644
    });
    fs.renameSync(temporaryPath, filePath);
  } finally {
    fs.rmSync(temporaryPath, { force: true });
  }
}

function ensureSafeInstallRoot(installRoot) {
  if (!INSTALL_ROOT_NAMES.has(path.basename(installRoot))) {
    throw new Error(`Refusing to modify unexpected install root: ${installRoot}`);
  }
}

function assertExpectedExtensionId(extensionId) {
  if (extensionId !== EXPECTED_EXTENSION_ID) {
    throw new Error(`Extension ID mismatch: ${extensionId}`);
  }
}

module.exports = {
  BROWSER_ORDER,
  EXPECTED_EXTENSION_ID,
  NATIVE_NAME,
  ROOT,
  assertExpectedExtensionId,
  browserTarget,
  browserTargets,
  defaultInstallRoot,
  ensureSafeInstallRoot,
  extensionIdFromKey,
  isExpectedNativeManifest,
  nativeManifest,
  parseBrowserSelection,
  readJson,
  resolveInstallRoot,
  writeJsonAtomic
};
