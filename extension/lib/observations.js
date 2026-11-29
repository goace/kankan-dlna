export const TARGET_PAGE_HOST = "live.kankanews.com";
export const TARGET_PAGE_PATH = "/huikan/";
export const HLS_HOST = "kksmg.com";
export const OBSERVATION_TTL_MS = 15 * 60 * 1000;

const CHANNEL_NAMES = new Map(Object.entries({
  dfws: "东方卫视",
  dfws4k: "东方卫视 4K",
  jsbc: "江苏卫视",
  zjws: "浙江卫视",
  hnws: "湖南卫视",
  smgnews: "看看新闻"
}));

export function isTargetPageUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:"
      && url.hostname === TARGET_PAGE_HOST
      && url.pathname.startsWith(TARGET_PAGE_PATH);
  } catch {
    return false;
  }
}

export function isAllowedHlsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:"
      && (url.hostname === HLS_HOST || url.hostname.endsWith(`.${HLS_HOST}`))
      && /\.m3u8$/i.test(url.pathname);
  } catch {
    return false;
  }
}

export function sanitizeHeaders(headers = {}, fallbackUserAgent = "") {
  const output = {};
  for (const [name, value] of Object.entries(headers)) {
    const normalized = name.toLowerCase();
    if (!["user-agent", "referer", "origin"].includes(normalized)) {
      continue;
    }
    if (typeof value === "string" && value.length > 0 && !/[\r\n]/.test(value)) {
      output[normalized] = value.slice(0, 2048);
    }
  }
  if (!output["user-agent"] && fallbackUserAgent) {
    const value = String(fallbackUserAgent);
    if (value && !/[\r\n]/.test(value)) {
      output["user-agent"] = value.slice(0, 2048);
    }
  }
  return output;
}

export function channelFromUrl(value) {
  try {
    const url = new URL(value);
    const match = url.pathname.match(/\/live\/([^/]+)/i);
    const id = (match?.[1] || url.pathname.split("/").filter(Boolean).at(-2) || "live")
      .replace(/[^a-z0-9_-]/gi, "")
      .toLowerCase();
    return {
      id,
      name: CHANNEL_NAMES.get(id) || (id === "live" ? "看看新闻直播" : id)
    };
  } catch {
    return { id: "live", name: "看看新闻直播" };
  }
}

export function safeStreamPath(value) {
  try {
    const url = new URL(value);
    return `${url.host}${url.pathname}`;
  } catch {
    return "未捕获";
  }
}

export function createObservation({
  url,
  pageUrl,
  headers,
  fallbackUserAgent,
  capturedAt = Date.now()
}) {
  if (!isAllowedHlsUrl(url)) {
    throw new Error("HLS URL is outside the allowed kksmg.com scope");
  }
  if (!isTargetPageUrl(pageUrl)) {
    throw new Error("HLS observation is not from the Kankan target page");
  }

  const channel = channelFromUrl(url);
  return {
    url,
    pageUrl,
    channelId: channel.id,
    channelName: channel.name,
    headers: sanitizeHeaders(headers, fallbackUserAgent),
    capturedAt,
    streamPath: safeStreamPath(url)
  };
}

export function publicObservation(observation) {
  if (!observation) {
    return null;
  }
  return {
    channelId: observation.channelId,
    channelName: observation.channelName,
    capturedAt: observation.capturedAt,
    streamPath: observation.streamPath,
    fresh: observationIsFresh(observation)
  };
}

export function observationIsFresh(observation, now = Date.now()) {
  return Boolean(observation)
    && Number.isFinite(observation.capturedAt)
    && now - observation.capturedAt <= OBSERVATION_TTL_MS;
}

export function observationRank(value) {
  try {
    const url = new URL(value);
    if (/\/live\/[^/]+\/index\.m3u8$/i.test(url.pathname)) {
      return 0;
    }
    if (/\/live\//i.test(url.pathname)) {
      return 1;
    }
    return 2;
  } catch {
    return 99;
  }
}
