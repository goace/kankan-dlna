"use strict";

const dgram = require("node:dgram");
const http = require("node:http");
const https = require("node:https");
const os = require("node:os");
const { isLoopbackUrl } = require("./validation");

const SSDP_ADDRESS = "239.255.255.250";
const SSDP_PORT = 1900;
const SEARCH_TARGET = "urn:schemas-upnp-org:device:MediaRenderer:1";
const DESCRIPTION_TIMEOUT_MS = 3500;
const MAX_DESCRIPTION_BYTES = 1024 * 1024;

class DiscoveryError extends Error {
  constructor(code, userMessage, details = {}) {
    super(userMessage);
    this.name = "DiscoveryError";
    this.code = code;
    this.userMessage = userMessage;
    this.details = details;
  }
}

class DeviceDescriptionError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "DeviceDescriptionError";
    this.code = code;
    this.details = details;
  }
}

function classifyDiscoveryError(error) {
  if (error instanceof DiscoveryError) {
    return error;
  }
  if (["EACCES", "EPERM"].includes(error?.code)) {
    return new DiscoveryError(
      "local_network_permission",
      "macOS 阻止本地网络访问，请允许使用的浏览器访问本地网络后重试",
      { networkCode: error?.code || "" }
    );
  }
  if (["ENETUNREACH", "EHOSTUNREACH", "ENETDOWN", "EHOSTDOWN"].includes(error?.code)) {
    return new DiscoveryError(
      "network_unreachable",
      "局域网不可达，请检查 Wi-Fi、VPN 或网络接口",
      { networkCode: error?.code || "" }
    );
  }
  return new DiscoveryError(
    "discovery_socket_error",
    "DLNA 发现无法启动，请检查 macOS 本地网络权限",
    { networkCode: error?.code || "" }
  );
}

function physicalLanAddresses() {
  const result = [];
  for (const [name, entries] of Object.entries(os.networkInterfaces())) {
    if (!/^en\d+$/.test(name)) {
      continue;
    }
    for (const entry of entries || []) {
      if (entry.family === "IPv4" && !entry.internal) {
        result.push({ name, address: entry.address });
      }
    }
  }
  return result;
}

function decodeXml(value) {
  return String(value)
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", "\"")
    .replaceAll("&apos;", "'");
}

function tagText(xml, name) {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = String(xml).match(new RegExp(
    `<(?:[A-Za-z_][\\w.-]*:)?${escapedName}\\b[^>]*>([\\s\\S]*?)<\\/(?:[A-Za-z_][\\w.-]*:)?${escapedName}>`,
    "i"
  ));
  return match ? decodeXml(match[1].trim()) : "";
}

function matchingBlocks(xml, name) {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const expression = new RegExp(
    `<(?:[A-Za-z_][\\w.-]*:)?${escapedName}\\b[^>]*>[\\s\\S]*?<\\/(?:[A-Za-z_][\\w.-]*:)?${escapedName}>`,
    "gi"
  );
  return [...String(xml).matchAll(expression)].map((match) => match[0]);
}

function extractSsdpLocation(message) {
  const text = Buffer.isBuffer(message) ? message.toString("utf8") : String(message);
  return text.match(/^location:\s*(https?:\/\/\S+)/im)?.[1]?.trim() || "";
}

function isLocalDeviceHostname(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "0.0.0.0" || !host) {
    return false;
  }
  if (/^f[cd][0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)) {
    return true;
  }
  if (host.endsWith(".local")) {
    return true;
  }
  const match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) {
    return false;
  }
  const octets = match.slice(1).map(Number);
  if (octets.some((value) => value > 255)) {
    return false;
  }
  return octets[0] === 10
    || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
    || (octets[0] === 192 && octets[1] === 168)
    || (octets[0] === 169 && octets[1] === 254);
}

function normalizeDescriptionUrl(value, { allowLoopback = false } = {}) {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new DeviceDescriptionError(
      "description_location_invalid",
      "LOCATION is not a supported HTTP URL"
    );
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname);
  if (!(allowLoopback && loopback) && !isLocalDeviceHostname(url.hostname)) {
    throw new DeviceDescriptionError(
      "description_location_invalid",
      "LOCATION is outside the local network"
    );
  }
  url.hash = "";
  return url;
}

function resolveControlUrl(controlUrl, baseUrl) {
  try {
    return new URL(controlUrl.trim(), baseUrl).href;
  } catch {
    throw new DeviceDescriptionError(
      "description_control_url_missing",
      "AVTransport controlURL is not a valid URL"
    );
  }
}

function parseDeviceDescriptions(xml, location) {
  const text = String(xml || "").replace(/^\uFEFF/, "");
  if (!/<(?:[A-Za-z_][\w.-]*:)?root\b/i.test(text)) {
    throw new DeviceDescriptionError(
      "description_xml_invalid",
      "Device description is not a UPnP root XML document"
    );
  }

  const urlBaseValue = tagText(text, "URLBase");
  const baseUrl = urlBaseValue ? new URL(urlBaseValue, location).href : location;
  const deviceBlocks = matchingBlocks(text, "device");
  const candidateBlocks = deviceBlocks.length ? deviceBlocks : [text];
  const devices = [];
  let sawAvTransportWithoutControl = false;

  for (const block of candidateBlocks) {
    const services = matchingBlocks(block, "service");
    const avTransport = services.find((service) => (
      /urn:schemas-upnp-org:service:AVTransport:\d+/i.test(
        tagText(service, "serviceType")
      )
    ));
    const controlValue = tagText(avTransport || "", "controlURL");
    if (avTransport && !controlValue) {
      sawAvTransportWithoutControl = true;
      continue;
    }
    if (!avTransport) {
      continue;
    }

    const friendlyName = tagText(block, "friendlyName") || "DLNA 接收器";
    const udn = tagText(block, "UDN") || "";
    const modelName = tagText(block, "modelName") || "";
    const controlURL = resolveControlUrl(controlValue, baseUrl);
    devices.push({
      id: udn || `${location}#${controlURL}`,
      name: friendlyName,
      modelName,
      location,
      serviceType: tagText(avTransport, "serviceType"),
      controlURL,
      priority: /leancast/i.test(friendlyName) ? 1 : (/xiaomi|小米/i.test(friendlyName) ? 2 : 3)
    });
  }

  if (!devices.length && deviceBlocks.length) {
    const allServices = matchingBlocks(text, "service");
    const hasAvTransport = allServices.some((service) => (
      /urn:schemas-upnp-org:service:AVTransport:\d+/i.test(
        tagText(service, "serviceType")
      )
    ));
    if (!hasAvTransport) {
      return [];
    }
    if (sawAvTransportWithoutControl) {
      throw new DeviceDescriptionError(
        "description_control_url_missing",
        "AVTransport service has no usable controlURL"
      );
    }
  }
  return deduplicateAndSort(devices);
}

function parseDeviceDescription(xml, location) {
  return parseDeviceDescriptions(xml, location)[0] || null;
}

function requestDescription(
  location,
  timeoutMs,
  { redirectCount = 0, allowLoopback = false } = {}
) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = normalizeDescriptionUrl(location, { allowLoopback });
    } catch (error) {
      reject(error);
      return;
    }
    const client = url.protocol === "https:" ? https : http;
    const request = client.get(url, {
      agent: false,
      headers: {
        accept: "text/xml, application/xml, */*",
        "accept-encoding": "identity",
        "user-agent": "KankanDLNA/0.2.3 UPnP/1.1",
        connection: "close"
      }
    }, (response) => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
        response.resume();
        if (redirectCount >= 3) {
          reject(new DeviceDescriptionError(
            "description_redirect_limit",
            "Device description redirected too many times"
          ));
          return;
        }
        resolve(requestDescription(
          new URL(response.headers.location, url).href,
          timeoutMs,
          { redirectCount: redirectCount + 1, allowLoopback }
        ));
        return;
      }
      if (response.statusCode < 200 || response.statusCode >= 300) {
        response.resume();
        reject(new DeviceDescriptionError(
          "description_http_status",
          `Device description HTTP ${response.statusCode}`,
          { statusCode: response.statusCode }
        ));
        return;
      }

      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_DESCRIPTION_BYTES) {
          request.destroy(new DeviceDescriptionError(
            "description_too_large",
            "Device description is too large"
          ));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        resolve({
          body: Buffer.concat(chunks).toString("utf8"),
          finalUrl: url.href
        });
      });
      response.on("error", (error) => {
        reject(new DeviceDescriptionError(
          "description_network",
          error.message,
          { networkCode: error.code || "" }
        ));
      });
    });
    request.setTimeout(timeoutMs, () => {
      request.destroy(new DeviceDescriptionError(
        "description_timeout",
        `Device description timed out after ${timeoutMs} ms`
      ));
    });
    request.on("error", (error) => {
      if (error instanceof DeviceDescriptionError) {
        reject(error);
      } else {
        reject(new DeviceDescriptionError(
          error.code === "ETIMEDOUT" ? "description_timeout" : "description_network",
          error.message,
          { networkCode: error.code || "" }
        ));
      }
    });
  });
}

async function fetchDevicesFromDescription(
  location,
  timeoutMs = DESCRIPTION_TIMEOUT_MS,
  options = {}
) {
  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await requestDescription(location, timeoutMs, options);
      const devices = parseDeviceDescriptions(response.body, response.finalUrl);
      if (devices.length) {
        return devices;
      }
      lastError = null;
    } catch (error) {
      lastError = error;
      if (error?.code === "description_http_status" && error.details?.statusCode < 500) {
        break;
      }
      if (error?.code === "description_location_invalid") {
        break;
      }
    }
  }
  if (!lastError) {
    return [];
  }
  throw lastError;
}

async function fetchDescription(location, timeoutMs = DESCRIPTION_TIMEOUT_MS, options = {}) {
  return (await fetchDevicesFromDescription(location, timeoutMs, options))[0] || null;
}

function descriptionFailureSummary(locations, results) {
  const counts = {
    timeout: 0,
    http: 0,
    network: 0,
    xml: 0,
    noAvTransport: 0,
    avTransportUrl: 0
  };
  for (const result of results) {
    if (result.status === "rejected") {
      const code = result.reason?.code;
      if (code === "description_timeout") {
        counts.timeout += 1;
      } else if (code === "description_http_status") {
        counts.http += 1;
      } else if (code === "description_xml_invalid") {
        counts.xml += 1;
      } else if (code === "description_control_url_missing") {
        counts.avTransportUrl += 1;
      } else {
        counts.network += 1;
      }
    } else if (!result.value?.length) {
      counts.noAvTransport += 1;
    }
  }

  const rejected = results.filter(({ status }) => status === "rejected").length;
  const empty = results.filter(
    ({ status, value }) => status === "fulfilled" && !value?.length
  ).length;
  const details = { locations: locations.length, rejected, empty, ...counts };
  const summary = [
    counts.timeout ? `超时 ${counts.timeout}` : "",
    counts.http ? `HTTP 状态 ${counts.http}` : "",
    counts.network ? `网络 ${counts.network}` : "",
    counts.xml ? `XML ${counts.xml}` : "",
    counts.avTransportUrl ? `AVTransport URL ${counts.avTransportUrl}` : "",
    counts.noAvTransport ? `无 AVTransport ${counts.noAvTransport}` : ""
  ].filter(Boolean).join("，");

  if (rejected === locations.length) {
    return new DiscoveryError(
      "device_description_failed",
      `设备响应了发现请求，但设备描述均读取失败（${summary || "未知错误"}）`,
      details
    );
  }
  if (empty === locations.length) {
    return new DiscoveryError(
      "device_description_no_avtransport",
      `设备描述可读取，但未找到 AVTransport 服务（${summary || "无匹配服务"}）`,
      details
    );
  }
  return new DiscoveryError(
    "device_description_partial",
    `部分设备描述读取失败（${summary || "无可用接收器"}）`,
    details
  );
}

async function discoverIsolated(descriptionUrls, timeoutMs) {
  const urls = [...new Set(descriptionUrls)].filter(isLoopbackUrl);
  if (urls.length !== descriptionUrls.length || urls.length === 0) {
    throw new Error("Isolated discovery requires loopback description URLs only");
  }
  const settled = await Promise.allSettled(
    urls.slice(0, 8).map((url) => fetchDevicesFromDescription(
      url,
      timeoutMs,
      { allowLoopback: true }
    ))
  );
  const devices = settled.flatMap(
    (result) => result.status === "fulfilled" ? result.value : []
  );
  if (!devices.length) {
    throw descriptionFailureSummary(urls, settled);
  }
  return deduplicateAndSort(devices);
}

function searchLocations(timeoutMs) {
  return new Promise((resolve, reject) => {
    const locations = new Set();
    const socket = dgram.createSocket("udp4");
    const sendErrors = [];
    let successfulSends = 0;
    let finished = false;

    function finish(error = null) {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // The socket may already be closed.
      }
      if (error) {
        reject(error);
      } else {
        resolve([...locations]);
      }
    }

    const timer = setTimeout(() => finish(), timeoutMs);
    socket.on("error", (error) => finish(classifyDiscoveryError(error)));
    socket.on("message", (message) => {
      const location = extractSsdpLocation(message);
      if (location) {
        locations.add(location);
      }
    });
    socket.bind(0, "0.0.0.0", () => {
      const addresses = physicalLanAddresses();
      const targets = [SEARCH_TARGET, "ssdp:all"];
      const sends = addresses.length ? addresses : [{ name: "default", address: "" }];
      let pending = sends.length * targets.length;
      for (const { address } of sends) {
        for (const searchTarget of targets) {
          const query = [
            "M-SEARCH * HTTP/1.1",
            `HOST: ${SSDP_ADDRESS}:${SSDP_PORT}`,
            'MAN: "ssdp:discover"',
            "MX: 2",
            `ST: ${searchTarget}`,
            "",
            ""
          ].join("\r\n");
          try {
            if (address) {
              socket.setMulticastInterface(address);
            }
            socket.send(query, SSDP_PORT, SSDP_ADDRESS, (error) => {
              if (error) {
                sendErrors.push(error);
              } else {
                successfulSends += 1;
              }
              pending -= 1;
              if (pending === 0 && successfulSends === 0 && !finished) {
                finish(classifyDiscoveryError(sendErrors[0] || new Error("No send succeeded")));
              }
            });
          } catch (error) {
            sendErrors.push(error);
            pending -= 1;
            if (pending === 0 && successfulSends === 0 && !finished) {
              finish(classifyDiscoveryError(error));
            }
          }
        }
      }
    });
  });
}

function deduplicateAndSort(devices) {
  const unique = new Map();
  for (const device of devices) {
    if (!device?.id) {
      continue;
    }
    const previous = unique.get(device.id);
    if (!previous || device.priority < previous.priority) {
      unique.set(device.id, device);
    }
  }
  return [...unique.values()].sort(
    (left, right) => left.priority - right.priority || left.name.localeCompare(right.name)
  );
}

async function discoverDevices({
  isolated = false,
  mockDescriptionUrls = [],
  timeoutMs = 2600
} = {}) {
  if (isolated) {
    return discoverIsolated(mockDescriptionUrls, timeoutMs);
  }
  const locations = await searchLocations(timeoutMs);
  if (!locations.length) {
    return [];
  }
  const settled = await Promise.allSettled(
    locations.slice(0, 12).map((location) => fetchDevicesFromDescription(location))
  );
  const devices = settled.flatMap(
    (result) => result.status === "fulfilled" ? result.value : []
  );
  if (!devices.length) {
    throw descriptionFailureSummary(locations, settled);
  }
  return deduplicateAndSort(devices);
}

module.exports = {
  DESCRIPTION_TIMEOUT_MS,
  DeviceDescriptionError,
  DiscoveryError,
  SEARCH_TARGET,
  classifyDiscoveryError,
  deduplicateAndSort,
  descriptionFailureSummary,
  discoverDevices,
  extractSsdpLocation,
  fetchDescription,
  fetchDevicesFromDescription,
  matchingBlocks,
  parseDeviceDescription,
  parseDeviceDescriptions,
  physicalLanAddresses,
  isLocalDeviceHostname,
  requestDescription,
  searchLocations
};
