#!/usr/bin/env node
"use strict";

const { discoverDevices } = require("../native/lib/ssdp");

async function main() {
  const devices = await discoverDevices({ timeoutMs: 2600 });
  process.stdout.write(`${JSON.stringify({
    ok: true,
    devices: devices.map(({ name, modelName, priority, serviceType }) => ({
      name,
      modelName,
      priority,
      serviceType
    }))
  }, null, 2)}\n`);
}

main().catch((error) => {
  process.stdout.write(`${JSON.stringify({
    ok: false,
    code: error.code || "discovery_failed",
    message: error.userMessage || error.message,
    details: error.details || {}
  }, null, 2)}\n`);
  process.exitCode = 1;
});
