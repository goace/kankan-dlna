import {
  createObservation,
  isAllowedHlsUrl,
  isTargetPageUrl,
  observationIsFresh,
  publicObservation,
  sanitizeHeaders
} from "./lib/observations.js";

const NATIVE_HOST = "com.kankan.dlna";
const targetPages = new Map();
const observations = new Map();
const targetUserAgents = new Map();
const popupTargets = new Map();

let nativePort = null;
let nativeState = "unknown";
let nativeError = "";
let nativeNetwork = null;
let nativeAttempted = false;
let nativeConnectPromise = null;
let settleNativeConnect = null;

let devices = [];
let selectedDeviceId = "";
let activeStatus = {
  phase: "idle",
  code: "",
  text: "等待操作"
};
let lastNativeUpdate = 0;

function currentTargetTab() {
  return chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
    rememberTargetTab(tab);
    return tab?.url && isTargetPageUrl(tab.url) ? tab : null;
  });
}

async function targetTabForPopup(popupId, bindCurrent = true) {
  const boundTabId = popupTargets.get(String(popupId || ""));
  if (typeof boundTabId === "number") {
    const tab = await chrome.tabs.get(boundTabId).catch(() => null);
    if (tab?.url && isTargetPageUrl(tab.url)) {
      rememberTargetTab(tab);
      return tab;
    }
    popupTargets.delete(String(popupId || ""));
  }
  if (!bindCurrent) {
    return null;
  }
  const tab = await currentTargetTab();
  if (tab?.id && popupId) {
    popupTargets.set(String(popupId), tab.id);
  }
  return tab;
}

function rememberTargetTab(tab) {
  if (!tab?.id) {
    return;
  }
  if (tab.url && isTargetPageUrl(tab.url)) {
    targetPages.set(tab.id, tab.url);
  } else {
    targetPages.delete(tab.id);
    observations.delete(tab.id);
    targetUserAgents.delete(tab.id);
  }
}

chrome.tabs.query({ url: "https://live.kankanews.com/huikan/*" }).then((tabs) => {
  for (const tab of tabs) {
    rememberTargetTab(tab);
  }
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (changeInfo.url || changeInfo.status === "complete") {
    rememberTargetTab(tab);
  }
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
  chrome.tabs.get(tabId).then(rememberTargetTab).catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  targetPages.delete(tabId);
  observations.delete(tabId);
  targetUserAgents.delete(tabId);
});

function headerValue(requestHeaders, wantedName) {
  const found = requestHeaders?.find(
    ({ name }) => name?.toLowerCase() === wantedName.toLowerCase()
  );
  return found?.value || "";
}

function saveObservation(tabId, details, fallbackUserAgent = "", knownPageUrl = "") {
  if (typeof tabId !== "number" || tabId < 0 || !isAllowedHlsUrl(details.url)) {
    return;
  }
  const pageUrl = knownPageUrl || targetPages.get(tabId) || details.documentUrl || "";
  if (!isTargetPageUrl(pageUrl)) {
    return;
  }
  targetPages.set(tabId, pageUrl);

  const incomingHeaders = sanitizeHeaders({
    "user-agent": headerValue(details.requestHeaders, "user-agent"),
    referer: headerValue(details.requestHeaders, "referer") || pageUrl,
    origin: headerValue(details.requestHeaders, "origin") || new URL(pageUrl).origin
  }, fallbackUserAgent);

  let observation;
  try {
    observation = createObservation({
      url: details.url,
      pageUrl,
      headers: incomingHeaders,
      fallbackUserAgent
    });
  } catch {
    return;
  }

  const previous = observations.get(tabId);
  if (previous?.url === observation.url) {
    observation.capturedAt = previous.capturedAt;
  }
  observations.set(tabId, observation);

  if (nativeState === "connected"
    && activeStatus.phase === "playing"
    && previous?.channelId === observation.channelId
    && previous?.streamPath === observation.streamPath
    && Date.now() - lastNativeUpdate > 60_000) {
    sendNative({
      type: "update_input",
      observation: observationPayload(observation)
    });
    lastNativeUpdate = Date.now();
  }
}

function handleObservedRequest(details, fallbackUserAgent = "") {
  if (!isAllowedHlsUrl(details.url)) {
    return;
  }
  const knownPage = targetPages.get(details.tabId)
    || (isTargetPageUrl(details.documentUrl) ? details.documentUrl : "");
  if (knownPage) {
    saveObservation(details.tabId, details, fallbackUserAgent, knownPage);
    return;
  }
  if (details.tabId >= 0) {
    chrome.tabs.get(details.tabId).then((tab) => {
      rememberTargetTab(tab);
      if (targetPages.has(details.tabId)) {
        saveObservation(
          details.tabId,
          details,
          targetUserAgents.get(details.tabId) || fallbackUserAgent,
          targetPages.get(details.tabId)
        );
      }
    }).catch(() => {});
  }
}

function registerHeaderListener(extraInfoSpec) {
  chrome.webRequest.onBeforeSendHeaders.addListener(
    (details) => handleObservedRequest(
      details,
      targetUserAgents.get(details.tabId) || ""
    ),
    {
      urls: ["https://*.kksmg.com/*"],
      types: ["xmlhttprequest", "media", "other"]
    },
    extraInfoSpec
  );
}

try {
  registerHeaderListener(["requestHeaders", "extraHeaders"]);
} catch {
  registerHeaderListener(["requestHeaders"]);
}

function pageMediaProbe() {
  const values = [];
  const resourceCandidates = [];
  for (const video of document.querySelectorAll("video")) {
    values.push(video.currentSrc, video.src);
    for (const source of video.querySelectorAll("source")) {
      values.push(source.src);
    }
  }
  for (const entry of performance.getEntriesByType("resource")) {
    if (/\.m3u8(?:$|\?)/i.test(entry.name)) {
      resourceCandidates.push({
        url: entry.name,
        startedAt: entry.startTime || 0
      });
    }
  }
  resourceCandidates.sort((left, right) => right.startedAt - left.startedAt);
  return {
    pageUrl: location.href,
    userAgent: navigator.userAgent,
    urls: [...new Set([
      ...resourceCandidates.map(({ url }) => url),
      ...values.filter(Boolean)
    ])].slice(0, 80)
  };
}

async function recoverTargetObservation(tab) {
  if (!tab?.id || !isTargetPageUrl(tab.url)) {
    return null;
  }
  targetPages.set(tab.id, tab.url);
  const probes = await Promise.allSettled([
    chrome.tabs.sendMessage(tab.id, { type: "SCAN_NOW" }),
    chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: "MAIN",
      func: pageMediaProbe
    })
  ]);

  const scriptResult = probes[1].status === "fulfilled"
    ? probes[1].value?.[0]?.result
    : null;
  if (scriptResult?.userAgent) {
    targetUserAgents.set(tab.id, String(scriptResult.userAgent));
  }
  const candidates = Array.isArray(scriptResult?.urls)
    ? scriptResult.urls.filter(isAllowedHlsUrl)
    : [];
  if (candidates[0]) {
    saveObservation(tab.id, {
      url: candidates[0],
      documentUrl: tab.url,
      requestHeaders: [{
        name: "user-agent",
        value: scriptResult.userAgent || targetUserAgents.get(tab.id) || ""
      }]
    }, scriptResult.userAgent || "", tab.url);
  }

  return observations.get(tab.id) || null;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "CONTENT_READY") {
    const tabId = sender.tab?.id;
    if (typeof tabId === "number" && isTargetPageUrl(sender.tab?.url || message.pageUrl)) {
      targetPages.set(tabId, sender.tab?.url || message.pageUrl);
      targetUserAgents.set(tabId, String(message.userAgent || ""));
    }
    return false;
  }

  if (message?.type === "CONTENT_HLS_CANDIDATE") {
    const tabId = sender.tab?.id;
    const pageUrl = sender.tab?.url || message.pageUrl;
    if (typeof tabId === "number" && isTargetPageUrl(pageUrl)) {
      targetPages.set(tabId, pageUrl);
      targetUserAgents.set(tabId, String(message.userAgent || ""));
      saveObservation(tabId, {
        url: message.url,
        requestHeaders: sanitizeHeaders({
          "user-agent": message.userAgent,
          referer: message.referer,
          origin: message.origin
        })
      }, message.userAgent, pageUrl);
    }
    return false;
  }

  if (!/^(GET_STATE|DISCOVER|SELECT_DEVICE|START|STOP|RELEASE_POPUP)$/.test(String(message?.type || ""))) {
    return false;
  }

  handlePopupMessage(message)
    .then(sendResponse)
    .catch(async (error) => {
      const tab = await targetTabForPopup(message.popupId, false);
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        state: buildPublicState(tab?.id ?? -1)
      });
    });
  return true;
});

async function handlePopupMessage(message) {
  if (message.type === "GET_STATE") {
    const tab = await targetTabForPopup(message.popupId);
    if (tab) {
      await recoverTargetObservation(tab);
    }
    if (!nativeAttempted) {
      await ensureNativePort();
    }
    return { ok: true, state: buildPublicState(tab?.id ?? -1) };
  }

  if (message.type === "DISCOVER") {
    const connected = await ensureNativePort({ force: true });
    if (!connected) {
      throw new Error(`本地程序未连接：${nativeError || "Native Messaging host 不可用"}`);
    }
    setStatus("discovering", "本地程序已连接，正在查找 DLNA 接收器", "discovery_running");
    sendNative({ type: "discover", timeoutMs: 2600 });
    const tab = await targetTabForPopup(message.popupId, false);
    return { ok: true, state: buildPublicState(tab?.id ?? -1) };
  }

  if (message.type === "RELEASE_POPUP") {
    popupTargets.delete(String(message.popupId || ""));
    return { ok: true, state: buildPublicState(-1) };
  }

  if (message.type === "SELECT_DEVICE") {
    if (!devices.some(({ id }) => id === message.deviceId)) {
      throw new Error("接收器不在当前设备列表中");
    }
    selectedDeviceId = message.deviceId;
    const tab = await targetTabForPopup(message.popupId, false);
    return { ok: true, state: buildPublicState(tab?.id ?? -1) };
  }

  if (message.type === "START") {
    const tab = await targetTabForPopup(message.popupId);
    if (!tab) {
      throw new Error("请先打开看看新闻回看页面");
    }
    const observation = await recoverTargetObservation(tab);
    if (!observation) {
      throw new Error("未发现媒体请求，请确认频道正在播放");
    }
    if (!observationIsFresh(observation)) {
      throw new Error("媒体地址可能已过期，请刷新目标页并重新播放频道");
    }
    if (!selectedDeviceId) {
      throw new Error("请先查找并选择接收器");
    }
    const connected = await ensureNativePort({ force: nativeState !== "connected" });
    if (!connected) {
      throw new Error(`本地程序未连接：${nativeError || "Native Messaging host 不可用"}`);
    }
    setStatus("starting", `正在连接 ${deviceName(selectedDeviceId)}`, "playback_starting");
    sendNative({
      type: "start",
      deviceId: selectedDeviceId,
      observation: observationPayload(observation)
    });
    lastNativeUpdate = Date.now();
    return { ok: true, state: buildPublicState(tab.id) };
  }

  if (message.type === "STOP") {
    if (!nativePort || nativeState !== "connected") {
      throw new Error("本地程序未连接，无法发送停止命令");
    }
    setStatus("stopping", "正在停止投屏", "playback_stopping");
    sendNative({ type: "stop" });
    const tab = await targetTabForPopup(message.popupId, false);
    return { ok: true, state: buildPublicState(tab?.id ?? -1) };
  }

  throw new Error("Unknown message");
}

function observationPayload(observation) {
  return {
    url: observation.url,
    pageUrl: observation.pageUrl,
    channelId: observation.channelId,
    channelName: observation.channelName,
    headers: observation.headers,
    capturedAt: observation.capturedAt
  };
}

function deviceName(deviceId) {
  return devices.find(({ id }) => id === deviceId)?.name || "接收器";
}

function buildPublicState(tabId = -1) {
  const observation = tabId >= 0 ? observations.get(tabId) : null;
  return {
    extension: {
      id: chrome.runtime.id,
      version: chrome.runtime.getManifest().version
    },
    targetPageOpen: tabId >= 0,
    observation: publicObservation(observation),
    diagnostic: observation
      ? "media_captured"
      : (tabId >= 0 ? "media_request_missing" : "target_page_missing"),
    devices: devices.map(({ id, name, modelName, priority }) => ({
      id,
      name,
      modelName,
      priority
    })),
    selectedDeviceId,
    native: {
      state: nativeState,
      error: nativeError,
      network: nativeNetwork
    },
    nativeConnected: nativeState === "connected",
    status: activeStatus
  };
}

function setStatus(phase, text, code = "") {
  activeStatus = { phase, code, text };
}

function sendNative(message) {
  if (!nativePort || nativeState !== "connected") {
    throw new Error("本地投屏程序未连接");
  }
  nativePort.postMessage(message);
}

function settleConnection(connected) {
  if (settleNativeConnect) {
    const resolve = settleNativeConnect;
    settleNativeConnect = null;
    nativeConnectPromise = null;
    resolve(connected);
  }
}

function disconnectNative(errorMessage = "") {
  if (nativePort) {
    try {
      nativePort.disconnect();
    } catch {
      // The port can already be disconnected.
    }
  }
  nativePort = null;
  nativeState = errorMessage ? "error" : "disconnected";
  nativeError = errorMessage;
  nativeNetwork = null;
  devices = [];
  selectedDeviceId = "";
  settleConnection(false);
}

function ensureNativePort({ force = false } = {}) {
  if (nativePort && nativeState === "connected") {
    return Promise.resolve(true);
  }
  if (nativeConnectPromise) {
    return nativeConnectPromise;
  }
  if (!force && nativeAttempted && nativeState !== "unknown") {
    return Promise.resolve(false);
  }
  if (force) {
    disconnectNative("");
  }

  nativeAttempted = true;
  nativeState = "connecting";
  nativeError = "";
  try {
    nativePort = chrome.runtime.connectNative(NATIVE_HOST);
  } catch (error) {
    nativeState = "error";
    nativeError = error instanceof Error ? error.message : String(error);
    return Promise.resolve(false);
  }

  nativeConnectPromise = new Promise((resolve) => {
    settleNativeConnect = resolve;
  });
  const port = nativePort;
  const timeout = setTimeout(() => {
    if (nativePort === port && nativeState === "connecting") {
      disconnectNative("Native Messaging 握手超时");
    }
  }, 1800);

  port.onMessage.addListener((message) => {
    if (nativePort !== port) {
      return;
    }
    if (message?.event === "hello") {
      clearTimeout(timeout);
      nativeState = "connected";
      nativeError = "";
      nativeNetwork = message.network || null;
      settleConnection(true);
      return;
    }
    if (message?.event === "devices" && Array.isArray(message.devices)) {
      devices = message.devices;
      if (!devices.some(({ id }) => id === selectedDeviceId)) {
        selectedDeviceId = devices[0]?.id || "";
      }
      if (devices.length) {
        setStatus("idle", "已发现接收器，请选择后开始投屏", "devices_found");
      } else {
        setStatus(
          "no_devices",
          "本地程序已连接；真实局域网未收到 DLNA 响应",
          "discovery_no_response"
        );
      }
      return;
    }
    if (message?.event === "network" && message.network) {
      nativeNetwork = message.network;
      return;
    }
    if (message?.event === "status" && message.state) {
      activeStatus = {
        phase: String(message.state.phase || "idle"),
        code: String(message.state.code || ""),
        text: String(message.state.text || ""),
        playbackPath: String(message.state.playbackPath || ""),
        playback: message.state.playback || null
      };
      if (activeStatus.phase === "discovering") {
        devices = [];
        selectedDeviceId = "";
      }
      return;
    }
    if (message?.event === "error") {
      nativeError = String(message.message || "本地程序返回错误");
      setStatus(
        "error",
        nativeError,
        String(message.code || "native_error")
      );
    }
  });
  port.onDisconnect.addListener(() => {
    if (nativePort !== port) {
      return;
    }
    clearTimeout(timeout);
    const message = chrome.runtime.lastError?.message || "本地程序已断开";
    nativePort = null;
    nativeState = "error";
    nativeError = message;
    nativeNetwork = null;
    devices = [];
    selectedDeviceId = "";
    settleConnection(false);
    setStatus("native_disconnected", "本地程序未连接", "native_host_not_found");
  });
  port.postMessage({ type: "hello" });
  return nativeConnectPromise;
}
