"use strict";

const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const test = require("node:test");
const assert = require("node:assert/strict");
const { createMessageReader, encodeMessage } = require("../native/lib/protocol");
const { safePlaybackPath, validateObservation } = require("../native/lib/validation");

const SYNTHETIC_QUERY = [
  "token=synthetic-token-marker-7d4f",
  "signature=synthetic-signature-marker-19a2",
  "expires=synthetic-expiry-marker-a8c1"
].join("&");

function close(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  });
}

function waitFor(predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
        return;
      }
      if (Date.now() - startedAt >= timeoutMs) {
        clearInterval(timer);
        reject(new Error("Timed out waiting for privacy test event"));
      }
    }, 20);
  });
}

function assertNoSyntheticQuery(text, label) {
  assert.doesNotMatch(text, /synthetic-(?:token|signature|expiry)-marker-/i, label);
  assert.doesNotMatch(text, /\?(?:[^"\s]*&)?token=/i, label);
  assert.doesNotMatch(text, /(?:token|signature|expires)=/i, label);
}

test("public extension state and validation errors omit synthetic signature parameters", async () => {
  const observations = await import("../extension/lib/observations.js");
  const pageUrl = "https://live.kankanews.com/huikan/";
  const signedUrl = `https://fixture-stream.kksmg.com/live/dfws4k/index.m3u8?${SYNTHETIC_QUERY}`;
  const observation = observations.createObservation({
    url: signedUrl,
    pageUrl,
    headers: {
      "user-agent": "Synthetic Browser UA",
      referer: pageUrl,
      cookie: "synthetic-cookie-marker"
    }
  });

  const publicState = JSON.stringify({
    observation: observations.publicObservation(observation),
    playbackPath: safePlaybackPath(`http://192.0.2.10:38991/live.ts?${SYNTHETIC_QUERY}`)
  });
  assertNoSyntheticQuery(publicState, "public state leaked a synthetic query value");
  assert.equal(observation.streamPath, "fixture-stream.kksmg.com/live/dfws4k/index.m3u8");
  assert.equal(observation.headers.cookie, undefined);

  let extensionError;
  try {
    observations.createObservation({
      url: signedUrl,
      pageUrl: "https://example.com/"
    });
  } catch (error) {
    extensionError = error;
  }
  assert.ok(extensionError instanceof Error);
  assertNoSyntheticQuery(extensionError.message, "extension error leaked a synthetic query value");

  let nativeError;
  try {
    validateObservation({
      url: `http://127.0.0.1:40000/index.m3u8?${SYNTHETIC_QUERY}`,
      pageUrl: "https://example.com/"
    }, { isolated: true });
  } catch (error) {
    nativeError = error;
  }
  assert.ok(nativeError instanceof Error);
  assertNoSyntheticQuery(nativeError.message, "native validation error leaked a synthetic query value");
});

test("native host output, error events and suppressed FFmpeg logs omit synthetic signature parameters", {
  timeout: 15_000
}, async () => {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "kankan-privacy-test-"));
  const ffmpegCapturePath = path.join(temporaryDirectory, "ffmpeg-arguments.txt");
  const ffmpegFixturePath = path.join(temporaryDirectory, "ffmpeg-fixture.sh");
  fs.writeFileSync(ffmpegFixturePath, [
    "#!/bin/sh",
    "printf '%s\\n' \"$*\" > \"$KANKAN_TEST_FFMPEG_CAPTURE\"",
    "printf '%s\\n' \"synthetic ffmpeg diagnostic: $*\" >&2",
    "exit 1",
    ""
  ].join("\n"), { mode: 0o755 });

  const receiver = http.createServer((request, response) => {
    if (request.url === "/description.xml") {
      response.writeHead(200, { "content-type": "text/xml" });
      response.end(`<root><device>
        <friendlyName>Fixture Renderer</friendlyName>
        <modelName>Offline Mock</modelName>
        <UDN>uuid:privacy-fixture</UDN>
        <serviceList><service>
          <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
          <controlURL>/control</controlURL>
        </service></serviceList>
      </device></root>`);
      return;
    }
    if (request.url === "/control" && request.method === "POST") {
      request.resume();
      request.on("end", () => {
        response.writeHead(200, { "content-type": "text/xml" });
        response.end("<s:Envelope><s:Body><u:Response/></s:Body></s:Envelope>");
      });
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  const receiverPort = receiver.address().port;
  const hostPath = path.resolve(__dirname, "..", "native", "run-host.sh");
  const child = spawn(hostPath, [], {
    env: {
      ...process.env,
      KANKAN_DLNA_ISOLATED: "1",
      KANKAN_FFMPEG_PATH: ffmpegFixturePath,
      KANKAN_TEST_FFMPEG_CAPTURE: ffmpegCapturePath,
      KANKAN_MOCK_DEVICE_URLS: `http://127.0.0.1:${receiverPort}/description.xml`,
      KANKAN_RELAY_PORT: "0"
    },
    stdio: ["pipe", "pipe", "pipe"]
  });
  const messages = [];
  const stdoutChunks = [];
  const stderrChunks = [];
  const reader = createMessageReader((message) => messages.push(message));
  child.stdout.on("data", (chunk) => {
    stdoutChunks.push(Buffer.from(chunk));
    reader.push(chunk);
  });
  child.stderr.on("data", (chunk) => stderrChunks.push(Buffer.from(chunk)));
  const exitPromise = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolve(code));
  });

  try {
    child.stdin.write(encodeMessage({ type: "hello" }));
    await waitFor(() => messages.some(({ event }) => event === "hello"));

    child.stdin.write(encodeMessage({ type: "discover", timeoutMs: 500 }));
    await waitFor(() => messages.some(({ event }) => event === "devices"));
    const devices = messages.find(({ event }) => event === "devices").devices;
    assert.equal(devices.length, 1);

    const syntheticObservedUrl = `http://127.0.0.1:9/live/dfws4k/index.m3u8?${SYNTHETIC_QUERY}`;
    child.stdin.write(encodeMessage({
      type: "start",
      deviceId: devices[0].id,
      observation: {
        url: syntheticObservedUrl,
        pageUrl: "https://live.kankanews.com/huikan/",
        channelId: "dfws4k",
        channelName: "Fixture Channel",
        headers: {
          "user-agent": "Synthetic Browser UA",
          referer: "https://live.kankanews.com/huikan/",
          origin: "https://live.kankanews.com"
        }
      }
    }));
    await waitFor(() => messages.some(
      ({ event, state }) => event === "status" && state?.code === "playback_active"
    ));
    await waitFor(() => fs.existsSync(ffmpegCapturePath));
    assert.match(fs.readFileSync(ffmpegCapturePath, "utf8"), /synthetic-signature-marker-19a2/);

    child.stdin.write(encodeMessage({
      type: "update_input",
      observation: {
        url: syntheticObservedUrl,
        pageUrl: "https://example.com/",
        channelId: "dfws4k",
        channelName: "Fixture Channel",
        headers: {}
      }
    }));
    await waitFor(() => messages.some(
      ({ event, code }) => event === "error" && code === "native_error"
    ));

    child.stdin.write(encodeMessage({ type: "stop" }));
    await waitFor(() => messages.some(
      ({ event, state }) => event === "status" && state?.code === "playback_stopped"
    ));
    child.stdin.end();
    assert.equal(await exitPromise, 0);

    assertNoSyntheticQuery(Buffer.concat(stdoutChunks).toString("utf8"), "native stdout leaked a query");
    assertNoSyntheticQuery(Buffer.concat(stderrChunks).toString("utf8"), "native stderr leaked a query");
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exitPromise.catch(() => {});
    }
    await close(receiver).catch(() => {});
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});
