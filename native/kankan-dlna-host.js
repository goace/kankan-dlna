#!/usr/bin/env node
"use strict";

const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { KankanHostApp } = require("./lib/app");
const { createMessageReader, encodeMessage } = require("./lib/protocol");
const { findFfmpeg } = require("./lib/relay");

const VERSION = "0.2.3";
const EXTENSION_ID = "ahpleepfjabpoplhokoedppjmjblkonp";

function health() {
  const ffmpegPath = findFfmpeg();
  let ffmpegVersion = "";
  if (ffmpegPath) {
    const check = spawnSync(ffmpegPath, ["-version"], {
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 512 * 1024
    });
    ffmpegVersion = String(check.stdout || "").split("\n")[0];
  }
  return {
    ok: Boolean(ffmpegPath) && checkNodeVersion(),
    name: "Kankan DLNA Native Host",
    version: VERSION,
    nativeManifestName: "com.kankan.dlna",
    extensionId: EXTENSION_ID,
    node: process.version,
    ffmpegPath,
    ffmpegVersion,
    networkProbePerformed: false,
    relayStarted: false
  };
}

function checkNodeVersion() {
  const major = Number(process.versions.node.split(".")[0]);
  return major >= 18;
}

function parseList(value) {
  return String(value || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function startNativeHost() {
  let closing = false;
  let queue = Promise.resolve();
  const isolated = process.env.KANKAN_DLNA_ISOLATED === "1";
  const send = (message) => {
    process.stdout.write(encodeMessage(message));
  };
  const app = new KankanHostApp({
    send,
    isolated,
    mockDescriptionUrls: parseList(process.env.KANKAN_MOCK_DEVICE_URLS),
    relayPort: Number(process.env.KANKAN_RELAY_PORT || 38991),
    lanAddress: process.env.KANKAN_LAN_ADDRESS || ""
  });

  const reader = createMessageReader((message) => {
    queue = queue
      .then(() => app.handle(message))
      .catch((error) => {
        const code = String(error?.code || "native_error");
        const userMessage = String(error?.userMessage || error?.message || "本地程序操作失败");
        send({
          event: "error",
          code,
          message: userMessage
        });
        app.status("error", userMessage, code);
      });
  });

  async function shutdown(exitCode = 0) {
    if (closing) {
      return;
    }
    closing = true;
    await queue.catch(() => {});
    await app.close().catch(() => {});
    process.exitCode = exitCode;
  }

  process.stdin.on("data", (chunk) => {
    try {
      reader.push(chunk);
    } catch {
      shutdown(1);
    }
  });
  process.stdin.on("end", () => {
    try {
      reader.finish();
      shutdown(0);
    } catch {
      shutdown(1);
    }
  });
  process.once("SIGTERM", () => shutdown(0));
  process.once("SIGINT", () => shutdown(0));
}

if (process.argv.includes("--health")) {
  process.stdout.write(`${JSON.stringify(health())}\n`);
} else if (process.argv.includes("--version")) {
  process.stdout.write(`${VERSION}\n`);
} else {
  startNativeHost();
}
