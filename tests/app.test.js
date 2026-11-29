"use strict";

const http = require("node:http");
const os = require("node:os");
const test = require("node:test");
const assert = require("node:assert/strict");
const { KankanHostApp } = require("../native/lib/app");

function close(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  });
}

test("native app starts, refreshes and stops against loopback mocks", async () => {
  const actions = [];
  const server = http.createServer((request, response) => {
    if (request.method === "POST" && request.url === "/control") {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        actions.push(String(request.headers.soapaction));
        response.writeHead(200, { "content-type": "text/xml" });
        response.end("<s:Envelope><s:Body><u:Response/></s:Body></s:Envelope>");
      });
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const messages = [];
  let relayRunning = false;
  const fakeRelay = {
    port: 38991,
    async start(input) {
      relayRunning = true;
      this.input = input;
    },
    async stop() {
      relayRunning = false;
    }
  };
  const app = new KankanHostApp({
    send: (message) => messages.push(message),
    isolated: true,
    monitorIntervalMs: 0,
    relayPort: 38991,
    discover: async () => [{
      id: "uuid:offline",
      name: "LeanCast Loopback Mock",
      modelName: "Mock",
      priority: 1,
      location: `http://127.0.0.1:${port}/description.xml`,
      serviceType: "urn:schemas-upnp-org:service:AVTransport:1",
      controlURL: `http://127.0.0.1:${port}/control`
    }],
    relayFactory: () => fakeRelay
  });

  await app.handle({ type: "discover" });
  assert.equal(messages.some(({ event }) => event === "devices"), true);

  const observation = {
    url: "http://127.0.0.1:40000/live/dfws4k/index.m3u8?token=a",
    pageUrl: "https://live.kankanews.com/huikan/",
    channelId: "dfws4k",
    channelName: "东方卫视 4K",
    headers: {
      "user-agent": "Browser UA",
      referer: "https://live.kankanews.com/huikan/",
      origin: "https://live.kankanews.com"
    }
  };
  await app.handle({ type: "start", deviceId: "uuid:offline", observation });
  assert.equal(relayRunning, true);
  assert.deepEqual(actions.map((value) => value.match(/#(\w+)/)?.[1]), [
    "SetAVTransportURI",
    "Play"
  ]);

  await app.handle({
    type: "update_input",
    observation: { ...observation, url: "http://127.0.0.1:40000/live/dfws4k/index.m3u8?token=b" }
  });
  assert.equal(actions.length, 2);
  assert.equal(messages.at(-1).state.text, "已刷新上游短签名");

  await app.handle({ type: "stop" });
  assert.match(actions.at(-1), /#Stop/);
  assert.equal(relayRunning, false);
  assert.equal(messages.at(-1).state.phase, "idle");
  await close(server);
});

test("native app reports connected-but-no-device distinctly", async () => {
  const messages = [];
  const app = new KankanHostApp({
    send: (message) => messages.push(message),
    isolated: true,
    monitorIntervalMs: 0,
    discover: async () => [],
    relayFactory: () => ({
      port: 38991,
      async start() {},
      async stop() {}
    })
  });

  await app.handle({ type: "hello" });
  assert.equal(messages[0].event, "hello");
  assert.equal(messages[0].network.localNetworkPermission, "not_queryable");

  await app.handle({ type: "discover" });
  const lastStatus = messages.filter(({ event }) => event === "status").at(-1);
  assert.equal(lastStatus.state.phase, "no_devices");
  assert.equal(lastStatus.state.code, "discovery_no_response");
  assert.match(lastStatus.state.text, /未收到 DLNA 响应/);
});

test("native app preserves discovery permission error code", async () => {
  const messages = [];
  const error = Object.assign(new Error("denied"), {
    code: "local_network_permission",
    userMessage: "macOS 阻止本地网络访问"
  });
  const app = new KankanHostApp({
    send: (message) => messages.push(message),
    isolated: true,
    monitorIntervalMs: 0,
    discover: async () => {
      throw error;
    },
    relayFactory: () => ({
      port: 38991,
      async start() {},
      async stop() {}
    })
  });

  await assert.rejects(
    app.handle({ type: "discover" }),
    (error) => error.code === "local_network_permission"
  );
  const lastStatus = messages.filter(({ event }) => event === "status").at(-1);
  assert.equal(lastStatus.state.phase, "error");
  assert.equal(lastStatus.state.code, "local_network_permission");
});

test("native app refreshes the LAN address after a network switch", async () => {
  const actions = [];
  const server = http.createServer((request, response) => {
    if (request.method === "POST" && request.url === "/control") {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        actions.push({
          soapAction: String(request.headers.soapaction),
          body: Buffer.concat(chunks).toString("utf8")
        });
        response.writeHead(200, { "content-type": "text/xml" });
        response.end("<s:Envelope><s:Body><u:Response/></s:Body></s:Envelope>");
      });
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const originalNetworkInterfaces = os.networkInterfaces;
  let currentAddress = "192.0.2.10";
  os.networkInterfaces = () => ({
    en0: [{
      address: currentAddress,
      netmask: "255.255.255.0",
      family: "IPv4",
      internal: false
    }]
  });

  const messages = [];
  const app = new KankanHostApp({
    send: (message) => messages.push(message),
    isolated: false,
    monitorIntervalMs: 0,
    discover: async () => [{
      id: "uuid:network-switch",
      name: "LeanCast Network Switch Mock",
      modelName: "Mock",
      priority: 1,
      location: `http://127.0.0.1:${port}/description.xml`,
      serviceType: "urn:schemas-upnp-org:service:AVTransport:1",
      controlURL: `http://127.0.0.1:${port}/control`
    }],
    relayFactory: () => ({
      port: 38991,
      async start() {},
      async stop() {}
    })
  });

  const observation = {
    url: "https://volc-stream.kksmg.com/live/dfws4k/index.m3u8?token=redacted",
    pageUrl: "https://live.kankanews.com/huikan/",
    channelId: "dfws4k",
    channelName: "东方卫视 4K",
    headers: {
      "user-agent": "Browser UA",
      referer: "https://live.kankanews.com/huikan/",
      origin: "https://live.kankanews.com"
    }
  };

  try {
    await app.handle({ type: "discover" });
    await app.handle({ type: "start", deviceId: "uuid:network-switch", observation });
    const firstSetUri = actions.find(({ soapAction }) => soapAction.includes("SetAVTransportURI"));
    assert.match(firstSetUri.body, /192\.0\.2\.10/);

    await app.handle({ type: "stop" });
    currentAddress = "192.168.2.11";
    await app.handle({ type: "start", deviceId: "uuid:network-switch", observation });
    const secondSetUri = actions.filter(
      ({ soapAction }) => soapAction.includes("SetAVTransportURI")
    ).at(-1);
    assert.match(secondSetUri.body, /192\.168\.2\.11/);
    assert.doesNotMatch(secondSetUri.body, /192\.168\.43\.243/);
    assert.equal(messages.at(-1).state.playbackPath, "http://192.168.2.11:38991/live.ts");
  } finally {
    os.networkInterfaces = originalNetworkInterfaces;
    await app.close().catch(() => {});
    await close(server).catch(() => {});
  }
});

test("native app rejects stale playback URI when the current address is unavailable", async () => {
  const actions = [];
  const server = http.createServer((request, response) => {
    if (request.method === "POST" && request.url === "/control") {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        actions.push({
          soapAction: String(request.headers.soapaction),
          body: Buffer.concat(chunks).toString("utf8")
        });
        response.writeHead(200, { "content-type": "text/xml" });
        response.end("<s:Envelope><s:Body><u:Response/></s:Body></s:Envelope>");
      });
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const originalNetworkInterfaces = os.networkInterfaces;
  let currentAddress = "192.0.2.10";
  os.networkInterfaces = () => ({
    en0: [{
      address: currentAddress,
      netmask: "255.255.255.0",
      family: "IPv4",
      internal: false
    }]
  });

  const app = new KankanHostApp({
    send: () => {},
    isolated: false,
    monitorIntervalMs: 0,
    discover: async () => [{
      id: "uuid:stale-uri",
      name: "LeanCast Stale URI Mock",
      modelName: "Mock",
      priority: 1,
      location: `http://127.0.0.1:${port}/description.xml`,
      serviceType: "urn:schemas-upnp-org:service:AVTransport:1",
      controlURL: `http://127.0.0.1:${port}/control`
    }],
    relayFactory: () => ({
      port: 38991,
      async start() {},
      async stop() {}
    })
  });

  const observation = {
    url: "https://volc-stream.kksmg.com/live/dfws4k/index.m3u8?token=redacted",
    pageUrl: "https://live.kankanews.com/huikan/",
    channelId: "dfws4k",
    channelName: "东方卫视 4K",
    headers: {
      "user-agent": "Browser UA",
      referer: "https://live.kankanews.com/huikan/",
      origin: "https://live.kankanews.com"
    }
  };
  const refreshedObservation = {
    ...observation,
    url: "https://volc-stream.kksmg.com/live/dfws4k/index.m3u8?token=refreshed"
  };
  const changedObservation = {
    ...refreshedObservation,
    url: "https://volc-stream.kksmg.com/live/jsbc/index.m3u8?token=redacted",
    channelId: "jsbc",
    channelName: "江苏卫视"
  };

  try {
    await app.handle({ type: "discover" });
    await app.handle({ type: "start", deviceId: "uuid:stale-uri", observation });
    assert.equal(
      actions.filter(({ soapAction }) => soapAction.includes("SetAVTransportURI")).length,
      1
    );

    currentAddress = "";
    await assert.rejects(
      app.handle({ type: "update_input", observation: refreshedObservation }),
      (error) => error.code === "lan_address_unavailable"
    );
    assert.equal(
      actions.filter(({ soapAction }) => soapAction.includes("SetAVTransportURI")).length,
      1
    );

    currentAddress = "192.168.2.11";
    await app.handle({ type: "update_input", observation: refreshedObservation });
    await app.handle({ type: "update_input", observation: changedObservation });
    const setUris = actions.filter(
      ({ soapAction }) => soapAction.includes("SetAVTransportURI")
    );
    assert.equal(setUris.length, 3);
    assert.match(setUris[1].body, /192\.168\.2\.11/);
    assert.doesNotMatch(setUris[1].body, /192\.0\.2\.10/);
    assert.match(setUris[2].body, /192\.168\.2\.11/);
    assert.doesNotMatch(setUris[2].body, /192\.0\.2\.10/);
  } finally {
    os.networkInterfaces = originalNetworkInterfaces;
    await app.close().catch(() => {});
    await close(server).catch(() => {});
  }
});
