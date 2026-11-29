"use strict";

const path = require("node:path");
const { spawn } = require("node:child_process");
const test = require("node:test");
const assert = require("node:assert/strict");
const { createMessageReader, encodeMessage } = require("../native/lib/protocol");

test("native host handshake uses framed stdio without network startup", {
  timeout: 10_000
}, async () => {
  const hostPath = path.resolve(__dirname, "..", "native", "run-host.sh");
  const child = spawn(hostPath, [], {
    env: {
      ...process.env,
      KANKAN_DLNA_ISOLATED: "1",
      KANKAN_MOCK_DEVICE_URLS: "",
      KANKAN_RELAY_PORT: "0"
    },
    stdio: ["pipe", "pipe", "pipe"]
  });
  const messages = [];
  const reader = createMessageReader((message) => messages.push(message));
  child.stdout.on("data", (chunk) => reader.push(chunk));
  child.stderr.on("data", () => {});
  child.stdin.end(encodeMessage({ type: "hello" }));

  const exitCode = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Native host did not exit"));
    }, 8000);
    child.once("error", reject);
    child.once("exit", (code) => {
      clearTimeout(timeout);
      resolve(code);
    });
  });

  assert.equal(exitCode, 0);
  assert.equal(messages.some(({ event }) => event === "hello"), true);
  assert.equal(messages.some(({ event }) => event === "status"), true);
});
