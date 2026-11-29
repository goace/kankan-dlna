#!/usr/bin/env node
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const {
  browserTarget,
  parseBrowserSelection
} = require("./lib/native-messaging");

const ROOT = path.resolve(__dirname, "..");
const EXPECTED_ID = "ahpleepfjabpoplhokoedppjmjblkonp";
const manifest = JSON.parse(
  fs.readFileSync(path.join(ROOT, "extension", "manifest.json"), "utf8")
);
const packageJson = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const hash = crypto.createHash("sha256").update(Buffer.from(manifest.key, "base64")).digest("hex");
const extensionId = [...hash.slice(0, 32)]
  .map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)))
  .join("");
const edgeTarget = browserTarget("edge", {}, "/Users/test");
const chromeTarget = browserTarget("chrome", {}, "/Users/test");
const nativeTemplate = JSON.parse(
  fs.readFileSync(path.join(ROOT, "native", "com.kankan.dlna.json.template"), "utf8")
);

const checks = {
  packageNameBrowserNeutral: packageJson.name === "kankan-dlna",
  extensionIdMatches: extensionId === EXPECTED_ID,
  manifestV3: manifest.manifest_version === 3,
  nativeMessagingPermission: manifest.permissions.includes("nativeMessaging"),
  scriptingPermission: manifest.permissions.includes("scripting"),
  tabsPermission: manifest.permissions.includes("tabs"),
  webRequestPermission: manifest.permissions.includes("webRequest"),
  noPersistentStoragePermission: !manifest.permissions.includes("storage"),
  noCookiePermission: !manifest.permissions.includes("cookies"),
  targetHostRestricted: manifest.host_permissions.every(
    (value) => value === "https://live.kankanews.com/*" || value === "https://*.kksmg.com/*"
  ),
  nativeAllowedOrigin: nativeTemplate.allowed_origins?.length === 1
    && nativeTemplate.allowed_origins[0] === `chrome-extension://${EXPECTED_ID}/`,
  nativeTemplateIsHostPlaceholder: nativeTemplate.path === "__HOST_PATH__"
    && nativeTemplate.type === "stdio",
  edgeInstallRemainsDefault: parseBrowserSelection([]).join(",") === "edge",
  chromeAndEdgeUseDistinctHostDirectories:
    edgeTarget.manifestDirectory !== chromeTarget.manifestDirectory,
  chromeAndEdgeUseSameManifestName:
    path.basename(edgeTarget.nativeManifestPath)
      === path.basename(chromeTarget.nativeManifestPath)
};

const health = spawnSync(process.execPath, [
  path.join(ROOT, "native", "kankan-dlna-host.js"),
  "--health"
], {
  encoding: "utf8",
  timeout: 10_000
});
const healthJson = health.status === 0 ? JSON.parse(health.stdout) : null;
checks.healthCommandSucceeded = health.status === 0;
checks.healthNoNetwork = healthJson?.networkProbePerformed === false
  && healthJson?.relayStarted === false;
checks.healthFfmpegFound = Boolean(healthJson?.ffmpegPath);
checks.healthVersionMatches = healthJson?.version === packageJson.version
  && manifest.version === packageJson.version;

const result = {
  ok: Object.values(checks).every(Boolean),
  checks,
  extensionId,
  health: healthJson,
  stderr: health.stderr.trim()
};
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
if (!result.ok) {
  process.exitCode = 1;
}
