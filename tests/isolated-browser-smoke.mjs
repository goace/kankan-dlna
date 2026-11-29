import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BROWSER = String(
  process.argv[2] || process.env.KANKAN_SMOKE_BROWSER || "edge"
).toLowerCase();
const BROWSER_DEFINITIONS = {
  edge: {
    label: "Edge",
    binary: process.env.KANKAN_EDGE_BINARY
      || process.env.KANKAN_BROWSER_BINARY
      || "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"
  },
  chrome: {
    label: "Chrome",
    binary: process.env.KANKAN_CHROME_BINARY
      || process.env.KANKAN_BROWSER_BINARY
      || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  }
};
const BROWSER_DEFINITION = BROWSER_DEFINITIONS[BROWSER];
if (!BROWSER_DEFINITION) {
  throw new Error("Browser smoke test accepts edge or chrome");
}
const EXTENSION_ID = "ahpleepfjabpoplhokoedppjmjblkonp";
const TARGET_URL = "https://live.kankanews.com/huikan/";
const HEADLESS = process.env.KANKAN_SMOKE_HEADLESS !== "0";

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  });
}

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

async function cdpCommand(webSocketUrl, method, params = {}) {
  const socket = new WebSocket(webSocketUrl);
  return new Promise((resolve, reject) => {
    const id = 1;
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error(`CDP command timed out: ${method}`));
    }, 10_000);
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== id) {
        return;
      }
      clearTimeout(timeout);
      socket.close();
      if (message.error) {
        reject(new Error(`${method}: ${message.error.message}`));
      } else {
        resolve(message.result);
      }
    });
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({
        id,
        method,
        params
      }));
    });
    socket.addEventListener("error", () => {
      clearTimeout(timeout);
      reject(new Error("CDP websocket failed"));
    });
  });
}

async function cdpEvaluate(webSocketUrl, expression) {
  const result = await cdpCommand(webSocketUrl, "Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true
  });
  return result?.result?.value;
}

async function waitForValue(
  label,
  driver,
  targetId,
  expression,
  predicate,
  timeoutMs = 20_000
) {
  const deadline = Date.now() + timeoutMs;
  let lastValue;
  while (Date.now() < deadline) {
    lastValue = await driver.evaluate(targetId, expression);
    if (predicate(lastValue)) {
      return lastValue;
    }
    await delay(350);
  }
  throw new Error(
    `Timed out waiting for isolated ${BROWSER_DEFINITION.label} state: ${label}; last=${JSON.stringify(lastValue)}`
  );
}

async function createTarget(port, url) {
  const response = await fetch(
    `http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`,
    { method: "PUT" }
  );
  if (!response.ok) {
    throw new Error(
      `Failed to create isolated ${BROWSER_DEFINITION.label} target: HTTP ${response.status}`
    );
  }
  return response.json();
}

function webSocketDriver(port) {
  const targets = new Map();
  return {
    async createTarget(url) {
      const target = await createTarget(port, url);
      targets.set(target.id, target);
      return target;
    },
    async activate(targetId) {
      await fetch(`http://127.0.0.1:${port}/json/activate/${targetId}`);
    },
    evaluate(targetId, expression) {
      const target = targets.get(targetId);
      if (!target?.webSocketDebuggerUrl) {
        throw new Error(`Missing DevTools target: ${targetId}`);
      }
      return cdpEvaluate(target.webSocketDebuggerUrl, expression);
    }
  };
}

function cdpPipeClient(child) {
  const pending = new Map();
  let nextId = 1;
  let buffer = Buffer.alloc(0);

  function rejectAll(error) {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    pending.clear();
  }

  child.stdio[4].on("data", (chunk) => {
    buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
    let separator = buffer.indexOf(0);
    while (separator >= 0) {
      const payload = buffer.subarray(0, separator).toString("utf8");
      buffer = buffer.subarray(separator + 1);
      separator = buffer.indexOf(0);
      if (!payload) {
        continue;
      }
      let message;
      try {
        message = JSON.parse(payload);
      } catch {
        continue;
      }
      const request = pending.get(message.id);
      if (!request) {
        continue;
      }
      pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) {
        request.reject(new Error(`${request.method}: ${message.error.message}`));
      } else {
        request.resolve(message.result);
      }
    }
  });
  child.stdio[4].on("error", rejectAll);
  child.once("exit", () => rejectAll(new Error("Chrome DevTools pipe closed")));

  return {
    send(method, params = {}, { sessionId = "", timeoutMs = 10_000 } = {}) {
      const id = nextId;
      nextId += 1;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Chrome DevTools pipe timed out: ${method}`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer, method });
        child.stdio[3].write(`${JSON.stringify({
          id,
          method,
          params,
          ...(sessionId ? { sessionId } : {})
        })}\0`);
      });
    }
  };
}

function chromePipeDriver(client) {
  const sessions = new Map();
  return {
    async createTarget(url) {
      const target = await client.send("Target.createTarget", { url });
      return { id: target.targetId };
    },
    async activate(targetId) {
      await client.send("Target.activateTarget", { targetId });
    },
    async evaluate(targetId, expression) {
      let sessionId = sessions.get(targetId);
      if (!sessionId) {
        const attached = await client.send("Target.attachToTarget", {
          targetId,
          flatten: true
        });
        sessionId = attached.sessionId;
        sessions.set(targetId, sessionId);
      }
      const result = await client.send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true
      }, { sessionId });
      return result?.result?.value;
    }
  };
}

async function startChromeWithLoadedExtension(
  extensionDirectory,
  temporaryDirectory,
  receiverPort
) {
  const argumentsList = [
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--remote-debugging-pipe",
    "--enable-unsafe-extension-debugging",
    `--user-data-dir=${temporaryDirectory}`,
    "about:blank"
  ];
  if (HEADLESS) {
    argumentsList.unshift("--headless=new");
  }
  const browserProcess = spawn(BROWSER_DEFINITION.binary, argumentsList, {
    env: {
      ...process.env,
      KANKAN_DLNA_ISOLATED: "1",
      KANKAN_MOCK_DEVICE_URLS: `http://127.0.0.1:${receiverPort}/description.xml`,
      KANKAN_RELAY_PORT: "0"
    },
    stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"]
  });
  browserProcess.stderr.on("data", () => {
    // Never print Chromium diagnostics because they can contain profile data.
  });
  const client = cdpPipeClient(browserProcess);
  const loaded = await client.send("Extensions.loadUnpacked", {
    path: extensionDirectory
  });
  if (!loaded?.id) {
    throw new Error("Chrome did not return an extension ID");
  }
  if (loaded.id !== EXTENSION_ID) {
    throw new Error(`Loaded extension ID mismatch: ${loaded.id}`);
  }
  return { browserProcess, client };
}

async function startPortChromeOrEdge(extensionDirectory, temporaryDirectory, receiverPort) {
  const browserArguments = [
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    `--user-data-dir=${temporaryDirectory}`,
    "--remote-debugging-port=0",
    "about:blank"
  ];
  if (BROWSER !== "chrome") {
    browserArguments.push(
      `--disable-extensions-except=${extensionDirectory}`,
      `--load-extension=${extensionDirectory}`
    );
  }
  if (HEADLESS) {
    browserArguments.unshift("--headless=new");
  }
  const browserProcess = spawn(BROWSER_DEFINITION.binary, browserArguments, {
    env: {
      ...process.env,
      KANKAN_DLNA_ISOLATED: "1",
      KANKAN_MOCK_DEVICE_URLS: `http://127.0.0.1:${receiverPort}/description.xml`,
      KANKAN_RELAY_PORT: "0"
    },
    stdio: ["ignore", "ignore", "pipe"]
  });
  browserProcess.stderr.on("data", () => {
    // Chromium diagnostics can include account tokens. Never print stderr.
  });
  const activePortFile = path.join(temporaryDirectory, "DevToolsActivePort");
  await waitForFile(activePortFile, 10_000);
  const port = Number(fs.readFileSync(activePortFile, "utf8").split("\n")[0]);
  return { browserProcess, driver: webSocketDriver(port) };
}

async function stopBrowser(browserProcess) {
  if (browserProcess.exitCode !== null) {
    return;
  }
  browserProcess.kill("SIGTERM");
  await Promise.race([
    new Promise((resolve) => browserProcess.once("exit", resolve)),
    delay(1500)
  ]);
  if (browserProcess.exitCode === null) {
    browserProcess.kill("SIGKILL");
    await Promise.race([
      new Promise((resolve) => browserProcess.once("exit", resolve)),
      delay(1500)
    ]);
  }
}

function mockReceiverServer() {
  let broken = false;
  const server = http.createServer((request, response) => {
    if (request.url === "/description.xml") {
      if (broken) {
        response.writeHead(503, { "content-type": "text/plain" });
        response.end("temporarily unavailable");
        return;
      }
      response.writeHead(200, { "content-type": "text/xml" });
      response.end(`<?xml version="1.0"?>
        <root><device>
          <deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType>
          <friendlyName>LeanCast Loopback Mock</friendlyName>
          <modelName>Isolated Browser Test</modelName>
          <UDN>uuid:kankan-isolated-browser</UDN>
          <serviceList><service>
            <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
            <controlURL>/control</controlURL>
          </service></serviceList>
        </device></root>`);
      return;
    }
    if (request.url === "/control" && request.method === "POST") {
      response.writeHead(503, { "content-type": "text/xml" });
      response.end("<s:Envelope><s:Body><s:Fault/></s:Body></s:Envelope>");
      return;
    }
    response.writeHead(404);
    response.end();
  });
  return {
    server,
    setBroken(value) {
      broken = Boolean(value);
    }
  };
}

async function main() {
  const temporaryDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), `kankan-${BROWSER}-smoke-`)
  );
  const nativeDirectory = path.join(temporaryDirectory, "NativeMessagingHosts");
  const installRoot = path.join(temporaryDirectory, "KankanEdgeDLNA");
  const install = spawnSync(process.execPath, [
    path.join(ROOT, "scripts", "install.js"),
    "--browser",
    BROWSER
  ], {
    cwd: ROOT,
    env: {
      ...process.env,
      KANKAN_INSTALL_ROOT: installRoot,
      KANKAN_EDGE_NATIVE_HOSTS_DIR: nativeDirectory,
      KANKAN_CHROME_NATIVE_HOSTS_DIR: nativeDirectory
    },
    encoding: "utf8"
  });
  if (install.status !== 0) {
    throw new Error(install.stderr.trim() || `Failed to install ${BROWSER_DEFINITION.label} host`);
  }
  const installation = JSON.parse(install.stdout);
  const extensionDirectory = installation.extensionPath;

  const receiverHarness = mockReceiverServer();
  const receiver = receiverHarness.server;
  const receiverPort = await listen(receiver);
  let browserProcess;
  let client = null;
  let driver;
  let extensionLoadMode = "command-line";
  if (BROWSER === "chrome") {
    ({ browserProcess, client } = await startChromeWithLoadedExtension(
      extensionDirectory,
      temporaryDirectory,
      receiverPort
    ));
    driver = chromePipeDriver(client);
    extensionLoadMode = "cdp-pipe-extensions-load-unpacked";
  } else {
    ({ browserProcess, driver } = await startPortChromeOrEdge(
      extensionDirectory,
      temporaryDirectory,
      receiverPort
    ));
  }

  try {
    const page = await driver.createTarget(TARGET_URL);
    await waitForValue(
      "hls-resource",
      driver,
      page.id,
      `[...performance.getEntriesByType("resource")].some(entry => /\\.m3u8(?:$|\\?)/i.test(entry.name))`,
      Boolean,
      25_000
    );

    const popup = await driver.createTarget(`chrome-extension://${EXTENSION_ID}/popup.html`);
    await driver.activate(page.id);
    await driver.evaluate(
      popup.id,
      `document.querySelector("#rescan-button")?.click()`
    );
    const captureState = await waitForValue(
      "extension-capture-and-native",
      driver,
      popup.id,
      `({
        source: document.querySelector("#source-badge")?.textContent,
        channel: document.querySelector("#channel-name")?.textContent,
        native: document.querySelector("#native-badge")?.textContent,
        nativeDetail: document.querySelector("#native-detail")?.textContent
      })`,
      (value) => value?.source === "已捕获" && value?.native === "已连接"
    );

    await driver.evaluate(
      popup.id,
      `document.querySelector("#discover-button")?.click()`
    );
    const discoveryState = await waitForValue(
      "mock-device-discovery",
      driver,
      popup.id,
      `({
        source: document.querySelector("#source-badge")?.textContent,
        channel: document.querySelector("#channel-name")?.textContent,
        native: document.querySelector("#native-badge")?.textContent,
        nativeDetail: document.querySelector("#native-detail")?.textContent,
        status: document.querySelector("#status-text")?.textContent,
        devices: [...document.querySelectorAll("#device-select option")].map(option => option.textContent)
      })`,
      (value) => value?.devices?.some((name) => name.includes("LeanCast Loopback Mock"))
    );

    let recoveredState;
    if (BROWSER === "chrome") {
      recoveredState = {
        skipped: "Chrome CDP debug loading does not preserve the active popup target after runtime.reload()."
      };
    } else {
      await driver.evaluate(
        popup.id,
        "setTimeout(() => chrome.runtime.reload(), 50); true"
      );
      await delay(1800);
      const reloadedPopup = await driver.createTarget(
        `chrome-extension://${EXTENSION_ID}/popup.html`
      );
      await driver.activate(page.id);
      await driver.evaluate(
        reloadedPopup.id,
        `document.querySelector("#rescan-button")?.click()`
      );
      recoveredState = await waitForValue(
        "reload-capture-and-native-recovery",
        driver,
        reloadedPopup.id,
        `({
          source: document.querySelector("#source-badge")?.textContent,
          channel: document.querySelector("#channel-name")?.textContent,
          native: document.querySelector("#native-badge")?.textContent
        })`,
        (value) => value?.source === "已捕获" && value?.native === "已连接"
      );
    }

    await driver.createTarget("about:blank");
    const noSourcePopup = await driver.createTarget(
      `chrome-extension://${EXTENSION_ID}/popup.html`
    );
    await waitForValue(
      "no-source-popup-ready",
      driver,
      noSourcePopup.id,
      `({
        ready: document.readyState,
        source: document.querySelector("#source-badge")?.textContent,
        discoverDisabled: document.querySelector("#discover-button")?.disabled
      })`,
      (value) => value?.ready === "complete"
        && value?.source === "页面未打开"
        && value?.discoverDisabled === false
    );
    await driver.evaluate(
      noSourcePopup.id,
      `document.querySelector("#discover-button")?.click()`
    );
    const noSourceDiscoverySuccess = await waitForValue(
      "no-source-discovery-success",
      driver,
      noSourcePopup.id,
      `({
        source: document.querySelector("#source-badge")?.textContent,
        status: document.querySelector("#status-text")?.textContent,
        devices: [...document.querySelectorAll("#device-select option")].map(option => option.textContent),
        discoverDisabled: document.querySelector("#discover-button")?.disabled
      })`,
      (value) => value?.source === "页面未打开"
        && value?.devices?.some((name) => name.includes("LeanCast Loopback Mock"))
        && value?.discoverDisabled === false
    );

    receiverHarness.setBroken(true);
    await delay(500);
    await driver.evaluate(
      noSourcePopup.id,
      `document.querySelector("#discover-button")?.click()`
    );
    const noSourceFailure = await waitForValue(
      "no-source-discovery-failure",
      driver,
      noSourcePopup.id,
      `({
        source: document.querySelector("#source-badge")?.textContent,
        channel: document.querySelector("#channel-name")?.textContent,
        status: document.querySelector("#status-text")?.textContent,
        native: document.querySelector("#native-badge")?.textContent
      })`,
      (value) => value?.source === "页面未打开"
        && value?.status?.includes("设备描述均读取失败")
    );
    await delay(2200);
    const noSourceFailurePersisted = await driver.evaluate(
      noSourcePopup.id,
      `({
        source: document.querySelector("#source-badge")?.textContent,
        channel: document.querySelector("#channel-name")?.textContent,
        status: document.querySelector("#status-text")?.textContent,
        native: document.querySelector("#native-badge")?.textContent
      })`
    );

    process.stdout.write(`${JSON.stringify({
      ok: true,
      browser: BROWSER,
      extensionId: EXTENSION_ID,
      browserBinary: BROWSER_DEFINITION.binary,
      nativeRegistration: installation.browsers[0],
      extensionLoadMode,
      targetLoaded: true,
      capture: captureState,
      discovery: discoveryState,
      recoveredAfterRuntimeReload: recoveredState,
      noSourceDiscoverySuccess,
      noSourceDiscoveryFailure: noSourceFailure,
      noSourceFailurePersisted,
      realDiscoveryFramesSent: false,
      playbackStarted: false
    }, null, 2)}\n`);
  } finally {
    await client?.send("Browser.close").catch(() => {});
    await stopBrowser(browserProcess);
    await Promise.race([
      closeServer(receiver).catch(() => {}),
      delay(1500)
    ]);
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

main().then(() => {
  setTimeout(() => process.exit(0), 50);
}).catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  setTimeout(() => process.exit(1), 50);
});
