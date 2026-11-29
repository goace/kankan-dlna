"use strict";

const http = require("node:http");
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  getPositionInfo,
  getTransportInfo,
  play,
  setAvTransportUri,
  stop
} = require("../native/lib/dlna");
const {
  classifyDiscoveryError,
  discoverDevices,
  extractSsdpLocation,
  fetchDescription,
  isLocalDeviceHostname,
  parseDeviceDescription,
  parseDeviceDescriptions
} = require("../native/lib/ssdp");

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  });
}

test("loopback mock receiver parses discovery and handles AVTransport SOAP", async () => {
  const actions = [];
  let baseUrl = "";
  const server = http.createServer((request, response) => {
    if (request.url === "/description.xml") {
      response.writeHead(200, { "content-type": "text/xml" });
      response.end(`<?xml version="1.0"?>
        <root>
          <device>
            <deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType>
            <friendlyName>LeanCast Loopback Mock</friendlyName>
            <modelName>Offline Renderer</modelName>
            <UDN>uuid:kankan-offline</UDN>
            <serviceList>
              <service>
                <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
                <controlURL>/control</controlURL>
              </service>
            </serviceList>
          </device>
        </root>`);
      return;
    }
    if (request.url === "/control" && request.method === "POST") {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        actions.push({
          action: request.headers.soapaction,
          body
        });
        response.writeHead(200, { "content-type": "text/xml" });
        if (request.headers.soapaction?.includes("#GetTransportInfo")) {
          response.end(`<s:Envelope><s:Body><u:GetTransportInfoResponse>
            <CurrentTransportState>PLAYING</CurrentTransportState>
            <CurrentTransportStatus>OK</CurrentTransportStatus>
            <CurrentSpeed>1</CurrentSpeed>
          </u:GetTransportInfoResponse></s:Body></s:Envelope>`);
        } else if (request.headers.soapaction?.includes("#GetPositionInfo")) {
          response.end(`<s:Envelope><s:Body><u:GetPositionInfoResponse>
            <TrackDuration>00:12:34</TrackDuration>
            <RelTime>00:00:12</RelTime>
            <Track>1</Track>
          </u:GetPositionInfoResponse></s:Body></s:Envelope>`);
        } else {
          response.end("<s:Envelope><s:Body><u:Response/></s:Body></s:Envelope>");
        }
      });
      return;
    }
    response.writeHead(404);
    response.end();
  });

  const port = await listen(server);
  baseUrl = `http://127.0.0.1:${port}`;
  const devices = await discoverDevices({
    isolated: true,
    mockDescriptionUrls: [`${baseUrl}/description.xml`],
    timeoutMs: 1000
  });
  assert.equal(devices.length, 1);
  assert.equal(devices[0].name, "LeanCast Loopback Mock");
  assert.equal(devices[0].priority, 1);
  assert.equal(devices[0].controlURL, `${baseUrl}/control`);

  const playbackUri = "http://127.0.0.1:38991/live.ts";
  await setAvTransportUri(devices[0], playbackUri, "看看新闻 · 东方卫视 4K");
  await play(devices[0]);
  const transport = await getTransportInfo(devices[0]);
  const position = await getPositionInfo(devices[0]);
  assert.equal(transport.transportState, "PLAYING");
  assert.equal(transport.transportStatus, "OK");
  assert.equal(position.relativeTime, "00:00:12");
  await stop(devices[0]);

  assert.equal(actions.length, 5);
  assert.match(actions[0].action, /#SetAVTransportURI/);
  assert.match(actions[0].body, /http:\/\/127\.0\.0\.1:38991\/live\.ts/);
  assert.match(actions[0].body, /video\/mp2t/);
  assert.match(actions[1].action, /#Play/);
  assert.match(actions[2].action, /#GetTransportInfo/);
  assert.match(actions[3].action, /#GetPositionInfo/);
  assert.match(actions[4].action, /#Stop/);
  await close(server);
});

test("discovery errors distinguish Local Network denial and VPN routing", () => {
  const denied = classifyDiscoveryError(Object.assign(new Error("denied"), { code: "EPERM" }));
  assert.equal(denied.code, "local_network_permission");
  assert.match(denied.userMessage, /本地网络/);

  const unreachable = classifyDiscoveryError(
    Object.assign(new Error("unreachable"), { code: "ENETUNREACH" })
  );
  assert.equal(unreachable.code, "network_unreachable");
  assert.match(unreachable.userMessage, /VPN/);
});

test("SSDP response parsing handles casing and description filtering", () => {
  assert.equal(isLocalDeviceHostname("192.168.2.20"), true);
  assert.equal(isLocalDeviceHostname("living-room.local"), true);
  assert.equal(isLocalDeviceHostname("203.0.113.10"), false);
  assert.equal(isLocalDeviceHostname("localhost"), false);
  assert.equal(
    extractSsdpLocation("HTTP/1.1 200 OK\r\nLoCaTiOn: http://192.0.2.1:8080/device.xml\r\n"),
    "http://192.0.2.1:8080/device.xml"
  );
  assert.equal(extractSsdpLocation("HTTP/1.1 200 OK\r\nST: ssdp:all\r\n"), "");

  const nonRenderer = parseDeviceDescription(`
    <root><device>
      <friendlyName>Router</friendlyName>
      <serviceList><service>
        <serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType>
        <controlURL>/wan</controlURL>
      </service></serviceList>
    </device></root>
  `, "http://192.0.2.1/device.xml");
  assert.equal(nonRenderer, null);
});

test("isolated discovery reports failed device descriptions", async () => {
  await assert.rejects(
    discoverDevices({
      isolated: true,
      mockDescriptionUrls: ["http://127.0.0.1:9/description.xml"],
      timeoutMs: 200
    }),
    (error) => error.code === "device_description_failed"
  );
});

test("description parser handles namespaces, URLBase and multiple AVTransport devices", () => {
  const devices = parseDeviceDescriptions(`
    <?xml version="1.0"?>
    <r:root xmlns:r="urn:schemas-upnp-org:device-1-0">
      <r:URLBase>http://127.0.0.1:4567/base/</r:URLBase>
      <r:device>
        <r:friendlyName>LeanCast Namespaced</r:friendlyName>
        <r:UDN>uuid:lean-ns</r:UDN>
        <r:serviceList>
          <r:service>
            <r:serviceType>urn:schemas-upnp-org:service:ConnectionManager:1</r:serviceType>
            <r:controlURL>connection</r:controlURL>
          </r:service>
          <r:service>
            <r:serviceType>urn:schemas-upnp-org:service:AVTransport:1</r:serviceType>
            <r:controlURL>avtransport</r:controlURL>
          </r:service>
        </r:serviceList>
      </r:device>
      <r:device>
        <r:friendlyName>Fixture Renderer B</r:friendlyName>
        <r:UDN>uuid:xiaomi-ns</r:UDN>
        <r:serviceList>
          <r:service>
            <r:serviceType>urn:schemas-upnp-org:service:AVTransport:1</r:serviceType>
            <r:controlURL>upnp/control/AVTransport1</r:controlURL>
          </r:service>
        </r:serviceList>
      </r:device>
    </r:root>
  `, "http://127.0.0.1:4567/device.xml");

  assert.equal(devices.length, 2);
  assert.equal(devices[0].name, "LeanCast Namespaced");
  assert.equal(devices[0].controlURL, "http://127.0.0.1:4567/base/avtransport");
  assert.equal(devices[1].name, "Fixture Renderer B");
  assert.equal(devices[1].priority, 3);

  assert.throws(
    () => parseDeviceDescriptions(
      "<root><device><friendlyName>Broken</friendlyName><serviceList><service>"
      + "<serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>"
      + "</service></serviceList></device></root>",
      "http://127.0.0.1/device.xml"
    ),
    (error) => error.code === "description_control_url_missing"
  );
});

test("description HTTP, redirect and missing AVTransport failures stay distinguishable", async () => {
  const server = http.createServer((request, response) => {
    if (request.url === "/redirect") {
      response.writeHead(302, { location: "/description.xml" });
      response.end();
      return;
    }
    if (request.url === "/description.xml") {
      response.writeHead(200, { "content-type": "text/xml" });
      response.end(`<root><device><friendlyName>Redirected</friendlyName><UDN>uuid:redirected</UDN>
        <serviceList><service>
          <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
          <controlURL>/control</controlURL>
        </service></serviceList></device></root>`);
      return;
    }
    if (request.url === "/no-av") {
      response.writeHead(200, { "content-type": "text/xml" });
      response.end("<root><device><friendlyName>Router</friendlyName></device></root>");
      return;
    }
    if (request.url === "/invalid-xml") {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("not xml");
      return;
    }
    if (request.url === "/slow") {
      setTimeout(() => {
        if (!response.destroyed) {
          response.writeHead(200, { "content-type": "text/xml" });
          response.end("<root/>");
        }
      }, 300);
      return;
    }
    response.writeHead(503, { "content-type": "text/plain" });
    response.end("unavailable");
  });
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;

  const redirected = await fetchDescription(`${base}/redirect`, 500, { allowLoopback: true });
  assert.equal(redirected.name, "Redirected");

  await assert.rejects(
    discoverDevices({
      isolated: true,
      mockDescriptionUrls: [`${base}/status`],
      timeoutMs: 500
    }),
    (error) => error.code === "device_description_failed"
      && error.userMessage.includes("HTTP 状态")
  );

  await assert.rejects(
    discoverDevices({
      isolated: true,
      mockDescriptionUrls: [`${base}/no-av`],
      timeoutMs: 500
    }),
    (error) => error.code === "device_description_no_avtransport"
      && error.userMessage.includes("AVTransport")
  );

  await assert.rejects(
    discoverDevices({
      isolated: true,
      mockDescriptionUrls: [`${base}/invalid-xml`],
      timeoutMs: 500
    }),
    (error) => error.code === "device_description_failed"
      && error.userMessage.includes("XML")
  );

  await assert.rejects(
    discoverDevices({
      isolated: true,
      mockDescriptionUrls: [`${base}/slow`],
      timeoutMs: 80
    }),
    (error) => error.code === "device_description_failed"
      && error.userMessage.includes("超时")
  );
  await close(server);
});

test("same loopback source host with different LOCATION ports keeps both devices", async () => {
  function deviceServer(name, udn) {
    return http.createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/xml" });
      response.end(`<root><device>
        <friendlyName>${name}</friendlyName><UDN>${udn}</UDN>
        <serviceList><service>
          <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
          <controlURL>/control</controlURL>
        </service></serviceList>
      </device></root>`);
    });
  }

  const lean = deviceServer("LeanCast Same IP", "uuid:lean-same-ip");
  const secondary = deviceServer("Fixture Renderer B", "uuid:fixture-renderer-b");
  const [leanPort, secondaryPort] = await Promise.all([listen(lean), listen(secondary)]);
  const devices = await discoverDevices({
    isolated: true,
    mockDescriptionUrls: [
      `http://127.0.0.1:${leanPort}/description.xml`,
      `http://127.0.0.1:${secondaryPort}/description.xml`
    ],
    timeoutMs: 500
  });
  assert.deepEqual(devices.map(({ name }) => name), [
    "LeanCast Same IP",
    "Fixture Renderer B"
  ]);
  await Promise.all([close(lean), close(secondary)]);
});
