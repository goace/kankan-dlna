"use strict";

function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&apos;");
}

function buildEnvelope(serviceType, action, values) {
  const argumentsXml = Object.entries(values)
    .map(([name, value]) => `<${name}>${escapeXml(value)}</${name}>`)
    .join("");
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"',
    ' s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">',
    "<s:Body>",
    `<u:${action} xmlns:u="${serviceType}">${argumentsXml}</u:${action}>`,
    "</s:Body>",
    "</s:Envelope>"
  ].join("");
}

function buildMetadata(title, uri) {
  return [
    '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/"',
    ' xmlns:dc="http://purl.org/dc/elements/1.1/"',
    ' xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">',
    '<item id="kankan-live" parentID="0" restricted="1">',
    `<dc:title>${escapeXml(title)}</dc:title>`,
    "<upnp:class>object.item.videoItem</upnp:class>",
    `<res protocolInfo="http-get:*:video/mp2t:*">${escapeXml(uri)}</res>`,
    "</item>",
    "</DIDL-Lite>"
  ].join("");
}

async function invokeAction(device, action, values, { timeoutMs = 5000 } = {}) {
  if (!device?.controlURL || !device?.serviceType) {
    throw new Error("DLNA AVTransport service is missing");
  }
  const envelope = buildEnvelope(device.serviceType, action, values);
  const response = await fetch(device.controlURL, {
    method: "POST",
    headers: {
      "content-type": 'text/xml; charset="utf-8"',
      soapaction: `"${device.serviceType}#${action}"`
    },
    body: envelope,
    signal: AbortSignal.timeout(timeoutMs)
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`DLNA ${action} failed with HTTP ${response.status}`);
  }
  if (/<(?:\w+:)?Fault[\s>]/i.test(body)) {
    throw new Error(`DLNA ${action} returned SOAP Fault`);
  }
  return { status: response.status, body };
}

async function setAvTransportUri(device, uri, title, options) {
  return invokeAction(device, "SetAVTransportURI", {
    InstanceID: 0,
    CurrentURI: uri,
    CurrentURIMetaData: buildMetadata(title, uri)
  }, options);
}

async function play(device, options) {
  return invokeAction(device, "Play", {
    InstanceID: 0,
    Speed: 1
  }, options);
}

async function stop(device, options) {
  return invokeAction(device, "Stop", {
    InstanceID: 0
  }, options);
}

function responseValue(body, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = String(body).match(
    new RegExp(`<(?:[A-Za-z_][\\w.-]*:)?${escaped}\\b[^>]*>([\\s\\S]*?)<\\/(?:[A-Za-z_][\\w.-]*:)?${escaped}>`, "i")
  );
  return match ? match[1].trim() : "";
}

async function getTransportInfo(device, options) {
  const response = await invokeAction(device, "GetTransportInfo", {
    InstanceID: 0
  }, options);
  return {
    transportState: responseValue(response.body, "CurrentTransportState") || "UNKNOWN",
    transportStatus: responseValue(response.body, "CurrentTransportStatus") || "UNKNOWN",
    speed: responseValue(response.body, "CurrentSpeed") || ""
  };
}

async function getPositionInfo(device, options) {
  const response = await invokeAction(device, "GetPositionInfo", {
    InstanceID: 0
  }, options);
  return {
    duration: responseValue(response.body, "TrackDuration") || "",
    relativeTime: responseValue(response.body, "RelTime") || "",
    track: responseValue(response.body, "Track") || ""
  };
}

module.exports = {
  buildEnvelope,
  buildMetadata,
  getPositionInfo,
  getTransportInfo,
  invokeAction,
  play,
  setAvTransportUri,
  stop
};
