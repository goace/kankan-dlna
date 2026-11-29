(() => {
  const HLS_HOST = "kksmg.com";
  let lastSentUrl = "";
  let lastSentAt = 0;

  function isAllowedHls(value) {
    try {
      const url = new URL(value, location.href);
      return url.protocol === "https:"
        && (url.hostname === HLS_HOST || url.hostname.endsWith(`.${HLS_HOST}`))
        && /\.m3u8$/i.test(url.pathname);
    } catch {
      return false;
    }
  }

  function candidates() {
    const values = [];
    for (const video of document.querySelectorAll("video")) {
      values.push(video.currentSrc, video.src);
      for (const source of video.querySelectorAll("source")) {
        values.push(source.src);
      }
    }
    const resources = [];
    for (const entry of performance.getEntriesByType("resource")) {
      if (/\.m3u8(?:$|\?)/i.test(entry.name)) {
        resources.push(entry);
      }
    }
    resources.sort((left, right) => (right.startTime || 0) - (left.startTime || 0));
    return [...resources.map((entry) => entry.name), ...values];
  }

  function scan() {
    const url = candidates().find(isAllowedHls);
    if (!url || (url === lastSentUrl && Date.now() - lastSentAt < 30_000)) {
      return;
    }
    lastSentUrl = url;
    lastSentAt = Date.now();
    chrome.runtime.sendMessage({
      type: "CONTENT_HLS_CANDIDATE",
      url,
      pageUrl: location.href,
      userAgent: navigator.userAgent,
      referer: location.href,
      origin: location.origin
    }).catch(() => {});
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === "SCAN_NOW") {
      lastSentUrl = "";
      scan();
    }
  });

  chrome.runtime.sendMessage({
    type: "CONTENT_READY",
    pageUrl: location.href,
    userAgent: navigator.userAgent
  }).catch(() => {});
  scan();
  setInterval(scan, 1500);
  new MutationObserver(scan).observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["src"]
  });
})();
