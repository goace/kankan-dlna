"use strict";

const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const STREAM_PATH = "/live.ts";
const COMPAT_STREAM_PATH = "/live.mp2ts";

function findExecutable(name, candidates, envValue = "") {
  const values = [envValue, ...candidates].filter(Boolean);
  for (const value of values) {
    try {
      fs.accessSync(value, fs.constants.X_OK);
      return value;
    } catch {
      // Check the next explicit path.
    }
  }
  for (const directory of String(process.env.PATH || "").split(path.delimiter)) {
    if (!directory) {
      continue;
    }
    const value = path.join(directory, name);
    try {
      fs.accessSync(value, fs.constants.X_OK);
      return value;
    } catch {
      // Check the next PATH entry.
    }
  }
  return "";
}

function findFfmpeg() {
  return findExecutable("ffmpeg", [
    "/opt/homebrew/bin/ffmpeg",
    "/usr/local/bin/ffmpeg",
    "/usr/bin/ffmpeg"
  ], process.env.KANKAN_FFMPEG_PATH || "");
}

function listIpv4Interfaces() {
  const interfaces = os.networkInterfaces();
  const result = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries || []) {
      if (entry.family === "IPv4" && !entry.internal) {
        result.push({
          name,
          address: entry.address,
          netmask: entry.netmask
        });
      }
    }
  }
  return result;
}

function ipv4ToInt(value) {
  const parts = String(value).split(".");
  if (parts.length !== 4) {
    return null;
  }
  let result = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const octet = Number(part);
    if (octet > 255) {
      return null;
    }
    result = (result * 256) + octet;
  }
  return result >>> 0;
}

function isIpv4Address(value) {
  return ipv4ToInt(value) !== null;
}

function addressInSubnet(address, localAddress, netmask) {
  const addressValue = ipv4ToInt(address);
  const localValue = ipv4ToInt(localAddress);
  const maskValue = ipv4ToInt(netmask);
  if (addressValue === null || localValue === null || maskValue === null) {
    return false;
  }
  return (addressValue & maskValue) === (localValue & maskValue);
}

function deviceHostname(device) {
  for (const value of [device?.controlURL, device?.location]) {
    try {
      return new URL(value).hostname;
    } catch {
      // Try the next device URL.
    }
  }
  return "";
}

function selectLanAddress({
  interfaces = listIpv4Interfaces(),
  device = null,
  explicitAddress = ""
} = {}) {
  const candidates = interfaces.filter(({ address }) => isIpv4Address(address));
  const configured = String(explicitAddress || "").trim();
  if (configured) {
    if (!isIpv4Address(configured)) {
      return {
        address: "",
        interfaceName: "",
        source: "configured",
        errorCode: "configured_lan_address_invalid",
        errorMessage: "KANKAN_LAN_ADDRESS 不是有效的 IPv4 地址"
      };
    }
    const match = candidates.find(({ address }) => address === configured);
    if (!match) {
      return {
        address: "",
        interfaceName: "",
        source: "configured",
        errorCode: "configured_lan_address_unavailable",
        errorMessage: `配置的局域网地址 ${configured} 当前不可用，请检查网络或取消 KANKAN_LAN_ADDRESS`
      };
    }
    return {
      address: match.address,
      interfaceName: match.name,
      source: "configured"
    };
  }

  const physical = candidates.filter(({ name }) => /^en\d+$/.test(name));
  const eligible = physical.length ? physical : candidates;
  const hostname = deviceHostname(device);
  if (isIpv4Address(hostname)) {
    const match = eligible.find(({ address, netmask }) => (
      addressInSubnet(hostname, address, netmask)
    ));
    if (match) {
      return {
        address: match.address,
        interfaceName: match.name,
        source: "receiver_subnet"
      };
    }
  }

  const preferred = ["en0", "en1", "en2"]
    .map((name) => eligible.find((entry) => entry.name === name))
    .find(Boolean);
  if (preferred) {
    return {
      address: preferred.address,
      interfaceName: preferred.name,
      source: "preferred_interface"
    };
  }
  return {
    address: "",
    interfaceName: "",
    source: "unavailable",
    errorCode: "lan_address_unavailable",
    errorMessage: "未找到可用的局域网 IPv4 地址"
  };
}

function getNetworkContext() {
  const interfaces = listIpv4Interfaces();
  const preferred = ["en0", "en1", "en2"];
  for (const name of preferred) {
    const entry = interfaces.find((value) => value.name === name);
    if (entry) {
      return {
        lanAddress: entry.address,
        interfaceName: entry.name,
        physicalInterfaces: interfaces.filter(
          ({ name: interfaceName }) => /^en\d+$/.test(interfaceName)
        ),
        interfaces,
        tunnelPresent: Object.keys(os.networkInterfaces()).some(
          (name) => /^(utun|tun|tap)\d+/.test(name)
        ),
        localNetworkPermission: "not_queryable"
      };
    }
  }
  const fallback = interfaces[0];
  if (fallback) {
    return {
      lanAddress: fallback.address,
      interfaceName: fallback.name,
      physicalInterfaces: interfaces,
      interfaces,
      tunnelPresent: Object.keys(os.networkInterfaces()).some(
        (name) => /^(utun|tun|tap)\d+/.test(name)
      ),
      localNetworkPermission: "not_queryable"
    };
  }
  return {
    lanAddress: "",
    interfaceName: "",
    physicalInterfaces: [],
    interfaces,
    tunnelPresent: Object.keys(os.networkInterfaces()).some(
      (name) => /^(utun|tun|tap)\d+/.test(name)
    ),
    localNetworkPermission: "not_queryable"
  };
}

function pickLanAddress() {
  return getNetworkContext().lanAddress;
}

function buildFfmpegArgs(input) {
  const headers = Object.entries(input.headers || {})
    .filter(([name]) => ["referer", "origin"].includes(name))
    .map(([name, value]) => `${name}: ${value}`)
    .join("\r\n");
  const userAgent = input.headers?.["user-agent"] || "Mozilla/5.0";
  return [
    "-hide_banner",
    "-loglevel", "error",
    "-nostdin",
    "-fflags", "+genpts",
    "-reconnect", "1",
    "-reconnect_streamed", "1",
    "-reconnect_delay_max", "2",
    "-user_agent", userAgent,
    "-headers", headers ? `${headers}\r\n` : "\r\n",
    "-i", input.url,
    "-map", "0:v:0?",
    "-map", "0:a:0?",
    "-c", "copy",
    "-f", "mpegts",
    "pipe:1"
  ];
}

class RelayServer {
  constructor({
    host = "0.0.0.0",
    port = 38991,
    ffmpegPath = findFfmpeg(),
    onStreamExit = () => {}
  } = {}) {
    this.host = host;
    const numericPort = Number(port);
    this.port = Number.isInteger(numericPort) && numericPort >= 0 ? numericPort : 38991;
    this.ffmpegPath = ffmpegPath;
    this.onStreamExit = onStreamExit;
    this.server = null;
    this.child = null;
    this.clients = new Map();
    this.input = null;
    this.stopping = false;
    this.bytesIn = 0;
    this.lastDataAt = 0;
    this.totalClientBytes = 0;
    this.lastClientWriteAt = 0;
    this.clientConnections = 0;
  }

  async ensureServer() {
    if (this.server?.listening) {
      return;
    }
    if (!this.ffmpegPath) {
      throw new Error("FFmpeg is not installed");
    }
    this.server = http.createServer((request, response) => this.handleRequest(request, response));
    this.server.keepAliveTimeout = 60_000;
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        this.server?.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        this.server?.off("error", onError);
        resolve();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(this.port, this.host);
    });
    this.port = this.server.address().port;
  }

  handleRequest(request, response) {
    const requestUrl = new URL(request.url, "http://relay.local");
    if (requestUrl.pathname === "/healthz") {
      response.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store"
      });
      response.end(JSON.stringify(this.snapshot()));
      return;
    }
    if (![STREAM_PATH, COMPAT_STREAM_PATH].includes(requestUrl.pathname)) {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      response.end("Not found");
      return;
    }
    if (!["GET", "HEAD"].includes(request.method)) {
      response.writeHead(405, { allow: "GET, HEAD" });
      response.end();
      return;
    }
    if (!this.child) {
      response.writeHead(503, {
        "content-type": "text/plain; charset=utf-8",
        "retry-after": "2"
      });
      response.end("Stream is not active");
      return;
    }

    response.writeHead(200, {
      "content-type": requestUrl.pathname === COMPAT_STREAM_PATH
        ? "video/mp2ts"
        : "video/mp2t",
      "cache-control": "no-store, no-cache, must-revalidate",
      "access-control-allow-origin": "*",
      connection: "keep-alive",
      "transfer-mode": "stream"
    });
    if (request.method === "HEAD") {
      response.end();
      return;
    }
    this.clients.set(response, {
      bytes: 0,
      connectedAt: Date.now(),
      lastDataAt: 0
    });
    this.clientConnections += 1;
    const remove = () => this.clients.delete(response);
    response.once("close", remove);
    response.once("error", remove);
  }

  async start(input) {
    if (!this.child && this.clients.size === 0) {
      this.bytesIn = 0;
      this.lastDataAt = 0;
      this.totalClientBytes = 0;
      this.lastClientWriteAt = 0;
      this.clientConnections = 0;
    }
    this.input = input;
    await this.ensureServer();
    this.stopChild();
    this.stopping = false;
    const child = spawn(this.ffmpegPath, buildFfmpegArgs(input), {
      stdio: ["ignore", "pipe", "pipe"]
    });
    this.child = child;
    child.stdout.on("data", (chunk) => {
      this.bytesIn += chunk.length;
      this.lastDataAt = Date.now();
      for (const [client, stats] of this.clients) {
        if (!client.writableEnded) {
          client.write(chunk);
          stats.bytes += chunk.length;
          stats.lastDataAt = this.lastDataAt;
          this.totalClientBytes += chunk.length;
          this.lastClientWriteAt = this.lastDataAt;
        }
      }
    });
    child.stderr.on("data", () => {
      // FFmpeg diagnostics may contain a signed URL. Do not retain or emit them.
    });
    child.on("error", () => {
      if (this.child === child) {
        this.child = null;
        this.endClients();
        this.onStreamExit("ffmpeg_start_failed");
      }
    });
    child.on("exit", (code) => {
      if (this.child !== child) {
        return;
      }
      this.child = null;
      this.endClients();
      if (!this.stopping) {
        this.onStreamExit(code === 0 ? "stream_ended" : "ffmpeg_exited");
      }
    });
  }

  stopChild() {
    if (this.child) {
      const child = this.child;
      this.child = null;
      this.stopping = true;
      child.kill("SIGTERM");
    }
  }

  endClients() {
    for (const client of this.clients.keys()) {
      if (!client.writableEnded) {
        client.end();
      }
    }
    this.clients.clear();
  }

  snapshot() {
    const clientStats = [...this.clients.values()];
    return {
      ok: Boolean(this.child),
      path: STREAM_PATH,
      clients: clientStats.length,
      bytesIn: this.bytesIn,
      clientBytes: clientStats.reduce((total, { bytes }) => total + bytes, 0),
      totalClientBytes: this.totalClientBytes,
      lastClientWriteAt: this.lastClientWriteAt,
      clientConnections: this.clientConnections,
      lastDataAt: this.lastDataAt,
      oldestClientConnectedAt: clientStats.length
        ? Math.min(...clientStats.map(({ connectedAt }) => connectedAt))
        : 0
    };
  }

  async stop({ closeServer = false } = {}) {
    this.stopChild();
    this.input = null;
    this.endClients();
    this.bytesIn = 0;
    this.lastDataAt = 0;
    this.totalClientBytes = 0;
    this.lastClientWriteAt = 0;
    this.clientConnections = 0;
    if (closeServer && this.server) {
      const server = this.server;
      this.server = null;
      await new Promise((resolve) => server.close(resolve));
    }
  }
}

module.exports = {
  COMPAT_STREAM_PATH,
  RelayServer,
  STREAM_PATH,
  buildFfmpegArgs,
  findExecutable,
  findFfmpeg,
  getNetworkContext,
  addressInSubnet,
  isIpv4Address,
  listIpv4Interfaces,
  pickLanAddress,
  selectLanAddress
};
