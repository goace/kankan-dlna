const elements = {
  sourceBadge: document.querySelector("#source-badge"),
  channelName: document.querySelector("#channel-name"),
  streamPath: document.querySelector("#stream-path"),
  rescanButton: document.querySelector("#rescan-button"),
  nativeBadge: document.querySelector("#native-badge"),
  nativeDetail: document.querySelector("#native-detail"),
  discoverButton: document.querySelector("#discover-button"),
  deviceSelect: document.querySelector("#device-select"),
  statusDot: document.querySelector("#status-dot"),
  statusText: document.querySelector("#status-text"),
  playbackPath: document.querySelector("#playback-path"),
  playbackStats: document.querySelector("#playback-stats"),
  startButton: document.querySelector("#start-button"),
  stopButton: document.querySelector("#stop-button"),
  message: document.querySelector("#message")
};

const popupId = crypto.randomUUID();
let latestState = null;
let polling = null;

async function request(type, extra = {}) {
  const response = await chrome.runtime.sendMessage({ type, popupId, ...extra });
  if (!response?.ok) {
    throw new Error(response?.error || "扩展后台未响应");
  }
  if (response.state) {
    render(response.state);
  }
  return response;
}

function render(state) {
  latestState = state;
  const observation = state.observation;
  const hasStream = Boolean(observation);
  const hasFreshStream = Boolean(observation?.fresh);
  const hasDevice = Boolean(state.selectedDeviceId);
  const active = ["playing", "starting", "stopping"].includes(state.status?.phase);

  elements.sourceBadge.textContent = hasStream
    ? (hasFreshStream ? "已捕获" : "可能过期")
    : (state.targetPageOpen ? "未捕获" : "页面未打开");
  elements.sourceBadge.classList.toggle("ready", hasFreshStream);
  elements.channelName.textContent = observation?.channelName
    || (state.targetPageOpen ? "尚未捕获频道" : "当前标签页不是看看新闻");
  elements.streamPath.textContent = hasStream
    ? (hasFreshStream
      ? observation.streamPath
      : "短签名可能已过期，请刷新页面并重新播放")
    : (state.targetPageOpen
      ? "未发现媒体请求，请播放频道后重新扫描"
      : "打开目标页面并播放频道");

  const nativeState = state.native?.state || "unknown";
  const nativeLabels = {
    unknown: "未检查",
    connecting: "连接中",
    connected: "已连接",
    disconnected: "未连接",
    error: "连接失败"
  };
  elements.nativeBadge.textContent = nativeLabels[nativeState] || "未连接";
  elements.nativeBadge.classList.toggle("ready", nativeState === "connected");
  elements.nativeBadge.classList.toggle("error", nativeState === "error");
  if (nativeState === "connected") {
    const network = state.native?.network;
    elements.nativeDetail.textContent = network?.lanAddress
      ? `${network.interfaceName || "LAN"} · ${network.lanAddress}`
      : "Native Messaging 已连接";
  } else {
    elements.nativeDetail.textContent = state.native?.error
      || (nativeState === "connecting" ? "正在执行 Native Messaging 握手" : "点击“查找”重试连接");
  }

  const selected = state.selectedDeviceId;
  elements.deviceSelect.replaceChildren();
  if (!state.devices.length) {
    elements.deviceSelect.append(new Option("尚未查找设备", ""));
  } else {
    for (const device of state.devices) {
      const label = device.priority === 1
        ? `${device.name}（优先）`
        : device.name;
      const option = new Option(label, device.id, false, device.id === selected);
      elements.deviceSelect.append(option);
    }
  }

  elements.statusText.textContent = state.status?.text || "等待操作";
  elements.playbackPath.textContent = state.status?.playbackPath || "";
  const playback = state.status?.playback;
  if (playback?.relay) {
    const readMegabytes = (playback.relay.clientBytes || 0) / 1024 / 1024;
    elements.playbackStats.textContent = [
      playback.transportState || "UNKNOWN",
      `${playback.relay.clients || 0} 个读取连接`,
      `${readMegabytes.toFixed(1)} MB`
    ].join(" · ");
  } else {
    elements.playbackStats.textContent = "";
  }
  elements.statusDot.classList.toggle("active", state.status?.phase === "playing");
  elements.statusDot.classList.toggle("error", state.status?.phase === "error");
  elements.statusDot.classList.toggle(
    "warning",
    ["no_media", "page_missing", "no_devices"].includes(state.status?.phase)
  );

  elements.deviceSelect.disabled = active || state.status?.phase === "discovering";
  elements.discoverButton.disabled = active || state.status?.phase === "discovering";
  elements.rescanButton.disabled = active || !state.targetPageOpen;
  elements.startButton.disabled = active || !hasFreshStream || !hasDevice;
  elements.stopButton.disabled = state.status?.phase !== "playing";
}

function showError(error) {
  elements.message.textContent = error instanceof Error ? error.message : String(error);
}

async function refresh() {
  try {
    await request("GET_STATE");
    elements.message.textContent = "";
  } catch (error) {
    showError(error);
  }
}

elements.discoverButton.addEventListener("click", async () => {
  try {
    await request("DISCOVER");
    elements.message.textContent = "";
  } catch (error) {
    showError(error);
  }
});

elements.rescanButton.addEventListener("click", async () => {
  try {
    await request("GET_STATE");
    elements.message.textContent = "";
  } catch (error) {
    showError(error);
  }
});

elements.deviceSelect.addEventListener("change", async () => {
  try {
    await request("SELECT_DEVICE", { deviceId: elements.deviceSelect.value });
    elements.message.textContent = "";
  } catch (error) {
    showError(error);
  }
});

elements.startButton.addEventListener("click", async () => {
  try {
    await request("START");
    elements.message.textContent = "";
  } catch (error) {
    showError(error);
  }
});

elements.stopButton.addEventListener("click", async () => {
  try {
    await request("STOP");
    elements.message.textContent = "";
  } catch (error) {
    showError(error);
  }
});

refresh();
polling = setInterval(refresh, 1800);
window.addEventListener("pagehide", () => {
  clearInterval(polling);
  chrome.runtime.sendMessage({ type: "RELEASE_POPUP", popupId }).catch(() => {});
});
