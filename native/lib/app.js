"use strict";

const { discoverDevices } = require("./ssdp");
const dlna = require("./dlna");
const {
  STREAM_PATH,
  RelayServer,
  getNetworkContext,
  selectLanAddress
} = require("./relay");
const {
  safePlaybackPath,
  validateObservation
} = require("./validation");

class KankanHostApp {
  constructor({
    send,
    discover = discoverDevices,
    relayFactory = null,
    isolated = false,
    mockDescriptionUrls = [],
    relayPort = 38991,
    lanAddress = "",
    networkContextProvider = getNetworkContext,
    monitorIntervalMs = 5000,
    onFatal = () => {}
  }) {
    this.send = send;
    this.discover = discover;
    this.isolated = isolated;
    this.mockDescriptionUrls = mockDescriptionUrls;
    this.relayPort = relayPort;
    this.configuredLanAddress = String(lanAddress || "").trim();
    this.networkContextProvider = networkContextProvider;
    this.lanAddress = isolated ? "127.0.0.1" : "";
    this.networkInfo = isolated
      ? {
        lanAddress: "127.0.0.1",
        interfaceName: "loopback",
        physicalInterfaces: [],
        tunnelPresent: false,
        localNetworkPermission: "not_queryable"
      }
      : this.networkContextProvider();
    if (!isolated) {
      this.refreshNetworkContext();
    }
    this.devices = new Map();
    this.currentDevice = null;
    this.currentObservation = null;
    this.active = false;
    this.playbackUri = "";
    this.busy = false;
    this.monitorIntervalMs = monitorIntervalMs;
    this.monitorTimer = null;
    this.monitorBusy = false;
    this.monitorGeneration = 0;
    this.playback = null;
    this.onFatal = onFatal;
    this.relay = relayFactory
      ? relayFactory({
        host: isolated ? "127.0.0.1" : "0.0.0.0",
        port: relayPort,
        onStreamExit: (reason) => this.handleStreamExit(reason)
      })
      : new RelayServer({
        host: isolated ? "127.0.0.1" : "0.0.0.0",
        port: relayPort,
        onStreamExit: (reason) => this.handleStreamExit(reason)
      });
  }

  status(phase, text, code = "") {
    this.send({
      event: "status",
      state: {
        phase,
        code,
        text,
        playbackPath: safePlaybackPath(this.playbackUri),
        playback: this.playback
      }
    });
  }

  refreshNetworkContext(device = null, { strict = false } = {}) {
    if (this.isolated) {
      this.lanAddress = "127.0.0.1";
      this.networkInfo = {
        ...this.networkInfo,
        lanAddress: this.lanAddress,
        interfaceName: "loopback",
        addressSource: "loopback"
      };
      return this.lanAddress;
    }

    const context = this.networkContextProvider();
    const interfaces = context?.interfaces || context?.physicalInterfaces || [];
    const selection = selectLanAddress({
      interfaces,
      device,
      explicitAddress: this.configuredLanAddress
    });
    this.lanAddress = selection.address || "";
    this.networkInfo = {
      ...context,
      lanAddress: this.lanAddress,
      interfaceName: selection.interfaceName || "",
      addressSource: selection.source,
      addressError: selection.errorMessage || ""
    };
    if (strict && !this.lanAddress) {
      const error = new Error(selection.errorMessage || "No LAN IPv4 address is available");
      error.code = selection.errorCode || "lan_address_unavailable";
      error.userMessage = selection.errorMessage || "未找到可用的局域网 IPv4 地址";
      throw error;
    }
    return this.lanAddress;
  }

  buildPlaybackUri() {
    if (!this.lanAddress) {
      const error = new Error("No LAN IPv4 address is available");
      error.code = "lan_address_unavailable";
      error.userMessage = "未找到可用的局域网 IPv4 地址";
      throw error;
    }
    return `http://${this.lanAddress}:${this.relay.port}${STREAM_PATH}`;
  }

  handleStreamExit(reason) {
    if (!this.active) {
      return;
    }
    this.send({ event: "needs_input", reason: String(reason || "stream_ended") });
    this.status("needs_input", "上游媒体已中断，请在目标页刷新播放", "stream_input_ended");
  }

  async handle(message) {
    if (this.busy && !["hello", "status"].includes(message?.type)) {
      throw new Error("Native host is busy");
    }
    this.busy = true;
    try {
      switch (message?.type) {
        case "hello":
          this.refreshNetworkContext();
          this.send({
            event: "hello",
            version: 1,
            network: this.networkInfo
          });
          this.status(
            this.active ? "playing" : "idle",
            this.active ? "投屏中" : "本地程序已就绪",
            "native_connected"
          );
          return;
        case "discover":
          await this.discoverDevices(message.timeoutMs);
          return;
        case "start":
          await this.start(message.deviceId, message.observation);
          return;
        case "update_input":
          await this.updateInput(message.observation);
          return;
        case "stop":
          await this.stop();
          return;
        default:
          throw new Error("Unknown native command");
      }
    } finally {
      this.busy = false;
    }
  }

  async discoverDevices(timeoutMs = 2600) {
    if (this.active) {
      throw new Error("Stop casting before finding devices");
    }
    this.refreshNetworkContext();
    this.status("discovering", "正在查找媒体接收器", "discovery_running");
    let found;
    try {
      found = await this.discover({
        isolated: this.isolated,
        mockDescriptionUrls: this.mockDescriptionUrls,
        timeoutMs
      });
    } catch (error) {
      this.devices.clear();
      this.send({ event: "devices", devices: [] });
      this.status(
        "error",
        error.userMessage || "DLNA 发现失败",
        error.code || "discovery_failed"
      );
      throw error;
    }
    this.devices.clear();
    for (const device of found) {
      this.devices.set(device.id, device);
    }
    this.refreshNetworkContext(found[0] || null);
    this.send({ event: "network", network: this.networkInfo });
    this.send({
      event: "devices",
      devices: found.map(({ id, name, modelName, priority }) => ({
        id,
        name,
        modelName,
        priority
      }))
    });
    if (found.length) {
      this.status("idle", "已发现接收器，请选择后开始投屏", "devices_found");
    } else {
      const vpnHint = this.networkInfo.tunnelPresent
        ? "；检测到 VPN 接口，请确认未被 VPN 隔离"
        : "";
      this.status(
        "no_devices",
        `本地程序已连接，但未收到 DLNA 响应${vpnHint}`,
        "discovery_no_response"
      );
    }
  }

  async start(deviceId, rawObservation) {
    if (this.active) {
      throw new Error("Casting is already active");
    }
    const device = this.devices.get(String(deviceId || ""));
    if (!device) {
      throw new Error("Selected device is not in the current discovery result");
    }
    this.refreshNetworkContext(device, { strict: true });
    this.send({ event: "network", network: this.networkInfo });
    const observation = validateObservation(rawObservation, { isolated: this.isolated });
    this.status("starting", `正在连接 ${device.name}`, "playback_starting");

    try {
      await this.relay.start(observation);
      const playbackUri = this.buildPlaybackUri();
      this.playbackUri = playbackUri;
      await dlna.setAvTransportUri(device, playbackUri, `看看新闻 · ${observation.channelName}`);
      await dlna.play(device);
    } catch (error) {
      await this.relay.stop({ closeServer: true }).catch(() => {});
      this.playbackUri = "";
      this.status("error", "启动投屏失败", "playback_start_failed");
      throw error;
    }

    this.active = true;
    this.currentDevice = device;
    this.currentObservation = observation;
    this.status("playing", `正在投送到 ${device.name}`, "playback_active");
    this.startMonitor();
  }

  async updateInput(rawObservation) {
    if (!this.active) {
      return;
    }
    const observation = validateObservation(rawObservation, { isolated: this.isolated });
    const channelChanged = observation.channelId !== this.currentObservation.channelId;
    const previousAddress = this.lanAddress;
    this.refreshNetworkContext(this.currentDevice, { strict: true });
    const addressChanged = this.lanAddress !== previousAddress;
    await this.relay.start(observation);
    this.currentObservation = observation;
    if (channelChanged || addressChanged) {
      const playbackUri = this.buildPlaybackUri();
      this.playbackUri = playbackUri;
      if (addressChanged) {
        this.send({ event: "network", network: this.networkInfo });
      }
      await dlna.setAvTransportUri(
        this.currentDevice,
        playbackUri,
        `看看新闻 · ${observation.channelName}`
      );
      await dlna.play(this.currentDevice);
      this.status(
        "playing",
        addressChanged ? `已切换到本机地址 ${this.lanAddress}` : `已切换到 ${observation.channelName}`,
        addressChanged ? "network_changed" : "channel_changed"
      );
      return;
    }
    this.status("playing", "已刷新上游短签名", "input_refreshed");
  }

  async stop() {
    this.stopMonitor();
    let remoteError = null;
    if (this.active && this.currentDevice) {
      try {
        await dlna.stop(this.currentDevice);
      } catch (error) {
        remoteError = error;
      }
    }
    await this.relay.stop({ closeServer: true });
    this.active = false;
    this.currentDevice = null;
    this.currentObservation = null;
    this.playbackUri = "";
    this.playback = null;
    this.status("idle", "已停止投屏", "playback_stopped");
    if (remoteError) {
      this.send({ event: "error", message: "电视停止命令失败，本机中转已关闭" });
    }
  }

  async close() {
    this.stopMonitor();
    await this.relay.stop({ closeServer: true }).catch((error) => this.onFatal(error));
    this.active = false;
  }

  startMonitor() {
    this.stopMonitor();
    if (!this.monitorIntervalMs) {
      return;
    }
    const generation = this.monitorGeneration;
    this.monitorTimer = setInterval(() => {
      this.refreshPlaybackDiagnostics(generation).catch(() => {});
    }, this.monitorIntervalMs);
    this.monitorTimer.unref?.();
    this.refreshPlaybackDiagnostics(generation).catch(() => {});
  }

  stopMonitor() {
    this.monitorGeneration += 1;
    if (this.monitorTimer) {
      clearInterval(this.monitorTimer);
      this.monitorTimer = null;
    }
    this.monitorBusy = false;
  }

  async refreshPlaybackDiagnostics(generation = this.monitorGeneration) {
    if (!this.active || !this.currentDevice || this.monitorBusy) {
      return;
    }
    this.monitorBusy = true;
    try {
      let transport = {
        transportState: "UNKNOWN",
        transportStatus: "UNKNOWN",
        speed: ""
      };
      try {
        transport = await dlna.getTransportInfo(this.currentDevice, { timeoutMs: 3500 });
      } catch {
        // Some renderers do not implement GetTransportInfo.
      }
      let position = null;
      try {
        position = await dlna.getPositionInfo(this.currentDevice, { timeoutMs: 3500 });
      } catch {
        // Live renderers commonly omit GetPositionInfo support.
      }
      const relay = this.relay.snapshot?.() || null;
      if (generation !== this.monitorGeneration || !this.active) {
        return;
      }
      this.playback = {
        ...transport,
        position,
        relay,
        updatedAt: Date.now()
      };
      const playing = transport.transportState === "PLAYING";
      const readBytes = relay?.clientBytes || 0;
      const readText = readBytes > 0
        ? `，电视已读取 ${(readBytes / 1024 / 1024).toFixed(1)} MB`
        : "";
      this.status(
        "playing",
        playing
          ? `接收端 PLAYING${readText}`
          : `接收端状态 ${transport.transportState}${readText}`,
        playing ? "receiver_playing" : "receiver_not_playing"
      );
    } finally {
      this.monitorBusy = false;
    }
  }
}

module.exports = { KankanHostApp };
