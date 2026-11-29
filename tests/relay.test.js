"use strict";

const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  RelayServer,
  buildFfmpegArgs,
  findFfmpeg,
  selectLanAddress
} = require("../native/lib/relay");

function close(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  });
}

test("FFmpeg relay command copies without transcoding", () => {
  const args = buildFfmpegArgs({
    url: "https://volc-stream.kksmg.com/live/dfws4k/index.m3u8?token=temporary",
    headers: {
      "user-agent": "Browser UA",
      referer: "https://live.kankanews.com/huikan/",
      origin: "https://live.kankanews.com"
    }
  });
  const copyIndex = args.indexOf("-c");
  assert.equal(args[copyIndex + 1], "copy");
  assert.equal(args.includes("-vf"), false);
  assert.equal(args.includes("-crf"), false);
  assert.equal(args.at(-1), "pipe:1");
});

test("LAN address selection follows the receiver subnet and explicit configuration", () => {
  const interfaces = [
    { name: "en0", address: "192.168.2.11", netmask: "255.255.255.0" },
    { name: "en1", address: "10.0.0.5", netmask: "255.255.255.0" }
  ];

  assert.equal(selectLanAddress({
    interfaces,
    device: { controlURL: "http://10.0.0.8:49152/control" }
  }).address, "10.0.0.5");
  assert.equal(selectLanAddress({
    interfaces,
    device: { controlURL: "http://192.168.2.8:49152/control" }
  }).address, "192.168.2.11");
  assert.equal(selectLanAddress({
    interfaces,
    explicitAddress: "10.0.0.5"
  }).address, "10.0.0.5");
  assert.equal(selectLanAddress({
    interfaces,
    explicitAddress: "198.51.100.23"
  }).errorCode, "configured_lan_address_unavailable");
});

test("loopback relay streams MPEG-TS at a fixed path", {
  timeout: 20_000
}, async (context) => {
  const ffmpegPath = findFfmpeg();
  if (!ffmpegPath) {
    context.skip("FFmpeg is not installed");
    return;
  }
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "kankan-relay-test-"));
  const samplePath = path.join(temporaryDirectory, "sample.ts");
  const generated = spawnSync(ffmpegPath, [
    "-hide_banner",
    "-loglevel", "error",
    "-f", "lavfi",
    "-i", "testsrc2=size=160x90:rate=10",
    "-f", "lavfi",
    "-i", "sine=frequency=1000:sample_rate=44100",
    "-t", "3",
    "-c:v", "libx264",
    "-preset", "ultrafast",
    "-pix_fmt", "yuv420p",
    "-c:a", "aac",
    "-f", "mpegts",
    samplePath
  ], {
    encoding: "utf8",
    timeout: 15_000
  });
  assert.equal(generated.status, 0, generated.stderr);
  const data = fs.readFileSync(samplePath);

  let inputServer;
  try {
    inputServer = http.createServer((_request, response) => {
      response.writeHead(200, {
        "content-type": "video/mp2t",
        "content-length": data.length
      });
      let offset = 0;
      const timer = setInterval(() => {
        if (offset >= data.length || response.destroyed) {
          clearInterval(timer);
          response.end();
          return;
        }
        const end = Math.min(offset + 4096, data.length);
        response.write(data.subarray(offset, end));
        offset = end;
      }, 20);
      response.once("close", () => clearInterval(timer));
    });
    await new Promise((resolve) => inputServer.listen(0, "127.0.0.1", resolve));
    const inputPort = inputServer.address().port;
    const relay = new RelayServer({
      host: "127.0.0.1",
      port: 0,
      ffmpegPath
    });
    await relay.start({
      url: `http://127.0.0.1:${inputPort}/sample.ts`,
      headers: {
        "user-agent": "kankan-offline-test"
      }
    });

    const body = await new Promise((resolve, reject) => {
      const request = http.get({
        host: "127.0.0.1",
        port: relay.port,
        path: "/live.ts"
      }, (response) => {
        assert.equal(response.statusCode, 200);
        assert.equal(response.headers["content-type"], "video/mp2t");
        const chunks = [];
        const timeout = setTimeout(() => {
          request.destroy();
          reject(new Error("Timed out waiting for MPEG-TS bytes"));
        }, 8000);
        response.on("data", (chunk) => {
          chunks.push(chunk);
          if (Buffer.concat(chunks).length >= 188 * 4) {
            clearTimeout(timeout);
            response.destroy();
            resolve(Buffer.concat(chunks));
          }
        });
        response.once("error", (error) => {
          clearTimeout(timeout);
          reject(error);
        });
      });
      request.once("error", reject);
    });
    assert.equal(body[0], 0x47);
    assert.ok(body.includes(0x47));
    await relay.stop({ closeServer: true });
  } finally {
    if (inputServer) {
      await close(inputServer).catch(() => {});
    }
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});
