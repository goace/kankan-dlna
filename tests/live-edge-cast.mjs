import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EDGE_BINARY = process.env.KANKAN_EDGE_BINARY
  || "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
const EXTENSION_ID = "ahpleepfjabpoplhokoedppjmjblkonp";
const EXTENSION_DIR = process.env.KANKAN_EDGE_EXTENSION_DIR
  || path.join(ROOT, "extension");
const NATIVE_SOURCE_DIR = process.env.KANKAN_EDGE_NATIVE_SOURCE_DIR
  || path.join(ROOT, "native");
const TARGET_URL = "https://live.kankanews.com/huikan/";
const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function waitForFile(filePath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      return;
    }
    await delay(100);
  }
  throw new Error("Timed out waiting for DevToolsActivePort");
}

async function cdpEvaluate(webSocketUrl, expression) {
  const socket = new WebSocket(webSocketUrl);
  return new Promise((resolve, reject) => {
    let settled = false;
    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.close();
        reject(new Error("CDP evaluation timed out"));
      }
    }, 12_000);
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== 1 || settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      socket.close();
      if (message.error) {
        reject(new Error(message.error.message));
      } else {
        resolve(message.result?.result?.value);
      }
    });
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({
        id: 1,
        method: "Runtime.evaluate",
        params: {
          expression,
          awaitPromise: true,
          returnByValue: true,
          userGesture: true
        }
      }));
    });
    socket.addEventListener("error", () => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(new Error("CDP websocket failed"));
      }
    });
  });
}

async function waitForValue(label, webSocketUrl, expression, predicate, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  let lastValue;
  while (Date.now() < deadline) {
    lastValue = await cdpEvaluate(webSocketUrl, expression);
    if (predicate(lastValue)) {
      return lastValue;
    }
    await delay(400);
  }
  throw new Error(`Timed out waiting for ${label}; last=${JSON.stringify(lastValue)}`);
}

async function createTarget(port, url) {
  const response = await fetch(
    `http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`,
    { method: "PUT" }
  );
  if (!response.ok) {
    throw new Error(`Failed to create isolated Edge target: HTTP ${response.status}`);
  }
  return response.json();
}

async function relayHealth() {
  const response = await fetch("http://127.0.0.1:38991/healthz", {
    signal: AbortSignal.timeout(2000)
  });
  if (!response.ok) {
    throw new Error(`Relay health HTTP ${response.status}`);
  }
  return response.json();
}

async function main() {
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "kankan-edge-live-"));
  const nativeDirectory = path.join(temporaryDirectory, "NativeMessagingHosts");
  const hostDirectory = path.join(temporaryDirectory, "native-host");
  fs.cpSync(NATIVE_SOURCE_DIR, hostDirectory, { recursive: true, force: true });
  fs.chmodSync(path.join(hostDirectory, "run-host.sh"), 0o755);
  fs.chmodSync(path.join(hostDirectory, "kankan-dlna-host.js"), 0o755);
  fs.mkdirSync(nativeDirectory, { recursive: true });
  fs.writeFileSync(
    path.join(nativeDirectory, "com.kankan.dlna.json"),
    `${JSON.stringify({
      name: "com.kankan.dlna",
      description: "Kankan isolated Edge live cast",
      path: path.join(hostDirectory, "run-host.sh"),
      type: "stdio",
      allowed_origins: [`chrome-extension://${EXTENSION_ID}/`]
    }, null, 2)}\n`
  );

  const edge = spawn(EDGE_BINARY, [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    `--user-data-dir=${temporaryDirectory}`,
    `--disable-extensions-except=${EXTENSION_DIR}`,
    `--load-extension=${EXTENSION_DIR}`,
    "--remote-debugging-port=0",
    "about:blank"
  ], {
    stdio: ["ignore", "ignore", "pipe"]
  });
  edge.stderr.on("data", () => {
    // Never emit Chromium diagnostics: they can include unrelated account data.
  });

  let popup = null;
  let startAttempted = false;
  try {
    const activePortFile = path.join(temporaryDirectory, "DevToolsActivePort");
    await waitForFile(activePortFile, 10_000);
    const port = Number(fs.readFileSync(activePortFile, "utf8").split("\n")[0]);
    const page = await createTarget(port, TARGET_URL);
    await waitForValue(
      "public-hls-resource",
      page.webSocketDebuggerUrl,
      `[...performance.getEntriesByType("resource")].some(entry => /\\.m3u8(?:$|\\?)/i.test(entry.name))`,
      Boolean,
      25_000
    );

    popup = await createTarget(port, `chrome-extension://${EXTENSION_ID}/popup.html`);
    await fetch(`http://127.0.0.1:${port}/json/activate/${page.id}`);
    await waitForValue(
      "popup-capture-and-native-ready",
      popup.webSocketDebuggerUrl,
      `({
        ready: document.readyState,
        source: document.querySelector("#source-badge")?.textContent,
        channel: document.querySelector("#channel-name")?.textContent,
        native: document.querySelector("#native-badge")?.textContent
      })`,
      (value) => value?.ready === "complete"
        && value?.source === "已捕获"
        && value?.native === "已连接"
    );
    await cdpEvaluate(popup.webSocketDebuggerUrl, `document.querySelector("#rescan-button")?.click()`);
    await cdpEvaluate(popup.webSocketDebuggerUrl, `document.querySelector("#discover-button")?.click()`);

    const discovery = await waitForValue(
      "live-device-discovery",
      popup.webSocketDebuggerUrl,
      `({
        native: document.querySelector("#native-badge")?.textContent,
        status: document.querySelector("#status-text")?.textContent,
        devices: [...document.querySelectorAll("#device-select option")]
          .map(option => ({ text: option.textContent, value: option.value }))
      })`,
      (value) => value?.devices?.some(({ text }) => /LeanCast/i.test(text))
        || value?.status?.includes("读取失败")
        || value?.status?.includes("未收到"),
      25_000
    );

    const leanCast = discovery.devices.find(({ text }) => /LeanCast/i.test(text));
    if (!leanCast) {
      throw new Error(`LeanCast not found. Visible devices: ${JSON.stringify(
        discovery.devices.map(({ text }) => text)
      )}; status=${discovery.status}`);
    }

    await cdpEvaluate(
      popup.webSocketDebuggerUrl,
      `(() => {
        const select = document.querySelector("#device-select");
        select.value = ${JSON.stringify(leanCast.value)};
        select.dispatchEvent(new Event("change", { bubbles: true }));
        return select.value === ${JSON.stringify(leanCast.value)};
      })()`
    );
    await delay(500);
    startAttempted = true;
    await cdpEvaluate(popup.webSocketDebuggerUrl, `document.querySelector("#start-button")?.click()`);

    const playing = await waitForValue(
      "receiver-playing-and-relay-read",
      popup.webSocketDebuggerUrl,
      `({
        status: document.querySelector("#status-text")?.textContent,
        stats: document.querySelector("#playback-stats")?.textContent,
        message: document.querySelector("#message")?.textContent
      })`,
      (value) => value?.stats?.includes("PLAYING")
        && !value.stats.includes("0.0 MB"),
      30_000
    );

    const samples = [];
    const deadline = Date.now() + 33_000;
    while (Date.now() < deadline) {
      const health = await relayHealth();
      samples.push({
        at: Date.now(),
        clients: health.clients,
        bytesIn: health.bytesIn,
        clientBytes: health.clientBytes,
        totalClientBytes: health.totalClientBytes,
        lastClientWriteAt: health.lastClientWriteAt,
        clientConnections: health.clientConnections
      });
      await delay(3000);
    }
    if (samples.length < 2) {
      throw new Error("Insufficient relay samples");
    }
    const first = samples[0];
    const last = samples.at(-1);
    if (last.at - first.at < 30_000) {
      throw new Error(`Relay observation window is too short: ${last.at - first.at} ms`);
    }
    if (last.totalClientBytes <= first.totalClientBytes
      || last.lastClientWriteAt <= first.lastClientWriteAt
      || last.clientConnections < 1) {
      throw new Error(`TV did not keep reading relay: ${JSON.stringify({
        playing,
        first,
        last,
        samples
      })}`);
    }

    const result = {
      ok: true,
      extensionId: EXTENSION_ID,
      receiver: leanCast.text.replace(/（优先）$/, ""),
      discoveredDevices: discovery.devices.map(({ text }) => text),
      popupStatus: playing.status,
      playbackStats: playing.stats,
      relaySamples: samples.map(({
        clients,
        bytesIn,
        clientBytes,
        totalClientBytes,
        lastClientWriteAt,
        clientConnections
      }) => ({
        clients,
        bytesIn,
        clientBytes,
        totalClientBytes,
        lastClientWriteAt,
        clientConnections
      })),
      durationSeconds: Math.round((last.at - first.at) / 1000),
      stillPlaying: true
    };

    await cdpEvaluate(popup.webSocketDebuggerUrl, `document.querySelector("#stop-button")?.click()`);
    await delay(1200);
    result.stillPlaying = false;
    result.stoppedAfterVerification = true;
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    if (startAttempted && popup && edge.exitCode === null) {
      await cdpEvaluate(
        popup.webSocketDebuggerUrl,
        `document.querySelector("#stop-button")?.click()`
      ).catch(() => {});
      await delay(800);
    }
    if (edge.exitCode === null) {
      edge.kill("SIGTERM");
      await Promise.race([
        new Promise((resolve) => edge.once("exit", resolve)),
        delay(1500)
      ]);
    }
    if (edge.exitCode === null) {
      edge.kill("SIGKILL");
      await Promise.race([
        new Promise((resolve) => edge.once("exit", resolve)),
        delay(1500)
      ]);
    }
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

main().then(() => {
  setTimeout(() => process.exit(0), 50);
}).catch((error) => {
  process.stderr.write(`${error.message}\n`);
  setTimeout(() => process.exit(1), 50);
});
