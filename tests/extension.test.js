"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

test("extension URL and observation rules", async () => {
  const observations = await import("../extension/lib/observations.js");
  const page = "https://live.kankanews.com/huikan/";
  const hls = "https://volc-stream.kksmg.com/live/dfws4k/index.m3u8?token=short-lived";

  assert.equal(observations.isTargetPageUrl(page), true);
  assert.equal(observations.isTargetPageUrl("https://live.kankanews.com/other/"), false);
  assert.equal(observations.isTargetPageUrl("http://live.kankanews.com/huikan/"), false);
  assert.equal(observations.isAllowedHlsUrl(hls), true);
  assert.equal(
    observations.isAllowedHlsUrl("https://example.com/live/dfws4k/index.m3u8"),
    false
  );
  assert.equal(
    observations.isAllowedHlsUrl("https://volc-stream.kksmg.com/video.mp4"),
    false
  );

  const result = observations.createObservation({
    url: hls,
    pageUrl: page,
    headers: {
      "User-Agent": "Browser UA",
      Referer: page,
      Origin: "https://live.kankanews.com",
      Cookie: "must-not-pass"
    }
  });
  assert.equal(result.channelId, "dfws4k");
  assert.equal(result.channelName, "东方卫视 4K");
  assert.equal(result.headers["user-agent"], "Browser UA");
  assert.equal(result.headers.cookie, undefined);
  assert.equal(result.streamPath.includes("token="), false);

  const publicValue = observations.publicObservation(result);
  assert.equal(publicValue.streamPath.includes("token="), false);
  assert.equal(Object.hasOwn(publicValue, "url"), false);
  assert.equal(publicValue.fresh, true);
  assert.equal(observations.observationRank(hls), 0);
  assert.equal(
    observations.observationIsFresh({ capturedAt: Date.now() - 16 * 60_000 }),
    false
  );
});

test("manifest limits scripting and native permissions to the extension scope", async () => {
  const manifest = require("../extension/manifest.json");
  assert.equal(manifest.version, "0.2.3");
  assert.equal(manifest.permissions.includes("scripting"), true);
  assert.equal(manifest.permissions.includes("storage"), false);
  assert.deepEqual(manifest.host_permissions, [
    "https://live.kankanews.com/*",
    "https://*.kksmg.com/*"
  ]);
});

test("header extraction ignores cookie and authorization", async () => {
  const { sanitizeHeaders } = await import("../extension/lib/observations.js");
  const headers = sanitizeHeaders({
    "user-agent": "UA",
    cookie: "private",
    authorization: "Bearer private",
    referer: "https://live.kankanews.com/huikan/",
    origin: "https://live.kankanews.com\r\nX-Injected: 1"
  });
  assert.deepEqual(headers, {
    "user-agent": "UA",
    referer: "https://live.kankanews.com/huikan/"
  });
});
