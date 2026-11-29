"use strict";

const TARGET_PAGE_HOST = "live.kankanews.com";
const TARGET_PAGE_PATH = "/huikan/";
const HLS_HOST = "kksmg.com";

function isTargetPageUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:"
      && url.hostname === TARGET_PAGE_HOST
      && url.pathname.startsWith(TARGET_PAGE_PATH);
  } catch {
    return false;
  }
}

function isAllowedHlsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:"
      && (url.hostname === HLS_HOST || url.hostname.endsWith(`.${HLS_HOST}`))
      && /\.m3u8$/i.test(url.pathname);
  } catch {
    return false;
  }
}

function isLoopbackHostname(hostname) {
  return hostname === "localhost"
    || hostname === "127.0.0.1"
    || hostname === "[::1]"
    || hostname === "::1";
}

function isLoopbackUrl(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && isLoopbackHostname(url.hostname);
  } catch {
    return false;
  }
}

function sanitizeHeaders(headers = {}) {
  const result = {};
  if (!headers || typeof headers !== "object") {
    return result;
  }
  for (const [name, value] of Object.entries(headers)) {
    const normalized = String(name).toLowerCase();
    if (!["user-agent", "referer", "origin"].includes(normalized)) {
      continue;
    }
    if (typeof value === "string"
      && value.length > 0
      && value.length <= 2048
      && !/[\r\n]/.test(value)) {
      result[normalized] = value;
    }
  }
  return result;
}

function validateObservation(observation, { isolated = false } = {}) {
  if (!observation || typeof observation !== "object") {
    throw new Error("Missing stream observation");
  }
  if (!isTargetPageUrl(observation.pageUrl)) {
    throw new Error("Observation page is outside the allowed target");
  }
  const validSource = isolated
    ? isLoopbackUrl(observation.url)
    : isAllowedHlsUrl(observation.url);
  if (!validSource) {
    throw new Error(isolated
      ? "Isolated test input must use a loopback URL"
      : "Stream URL is outside the allowed kksmg.com scope");
  }
  const channelId = String(observation.channelId || "").slice(0, 80);
  const channelName = String(observation.channelName || "看看新闻").slice(0, 120);
  return {
    url: observation.url,
    pageUrl: observation.pageUrl,
    channelId,
    channelName,
    headers: sanitizeHeaders(observation.headers)
  };
}

function safePlaybackPath(uri) {
  try {
    const url = new URL(uri);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return "";
  }
}

module.exports = {
  isAllowedHlsUrl,
  isLoopbackHostname,
  isLoopbackUrl,
  isTargetPageUrl,
  safePlaybackPath,
  sanitizeHeaders,
  validateObservation
};
