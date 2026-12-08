// XenMedia Stream Sniffer Background Service Worker (FetchV-inspired M3U8/Media detector)
const tabStreams = new Map(); // tabId -> Map<url, streamInfo>
const requestHeadersCache = new Map(); // requestId -> { Referer, Origin, 'User-Agent', Cookie }
const MAX_PER_TAB = 30;

const M3U8_RE = /\.m3u8(\?|$|#)/i;
const MPD_RE = /\.mpd(\?|$|#)/i;
const DIRECT_MEDIA_RE = /\.(mp4|webm|mkv|mov)(\?|$|#)/i;
const IGNORED_RE = /\.(ts|m4s|jpg|jpeg|png|webp|gif|svg|css|js|woff2?|ico)(\?|$|#)/i;
const AD_URL_RE = /(doubleclick\.net|googlesyndication\.com|imasdk\.googleapis\.com|popads|exoclick|juicyads|adsterra|propellerads|\/(vast|vpaid|preroll|adserver|adsystem|advert|commercial)[/_.-])/i;

function classifyByUrl(url) {
  if (M3U8_RE.test(url)) return 'hls';
  if (MPD_RE.test(url)) return 'mpd';
  if (DIRECT_MEDIA_RE.test(url)) return 'direct';
  return null;
}

function classifyByContentType(ct = '') {
  const lower = ct.toLowerCase();
  if (lower.includes('mpegurl') || lower.includes('application/vnd.apple.mpegurl')) return 'hls';
  if (lower.includes('dash+xml')) return 'mpd';
  if (lower.startsWith('video/mp4') || lower.startsWith('video/webm')) return 'direct';
  return null;
}

function updateBadge(tabId) {
  const map = tabStreams.get(tabId);
  const count = map ? map.size : 0;
  chrome.action.setBadgeText({ tabId, text: count > 0 ? String(count) : '' }).catch(() => {});
  if (count > 0) {
    chrome.action.setBadgeBackgroundColor({ tabId, color: '#7c5cff' }).catch(() => {});
  }
}

function recordStream(tabId, { url, type, headers = {}, size = 0 }) {
  if (tabId < 0 || !url || !/^https?:\/\//i.test(url)) return;
  if (IGNORED_RE.test(url) && type !== 'hls') return;
  if (AD_URL_RE.test(url)) return;

  let map = tabStreams.get(tabId);
  if (!map) {
    map = new Map();
    tabStreams.set(tabId, map);
  }
  if (!map.has(url) && map.size >= MAX_PER_TAB) return;

  const prev = map.get(url) || {};
  let host = '';
  try {
    host = new URL(url).host;
  } catch {}

  map.set(url, {
    url,
    host,
    type: type || prev.type || 'direct',
    headers: { ...(prev.headers || {}), ...headers },
    size: size || prev.size || 0,
    detectedAt: prev.detectedAt || Date.now(),
  });
  updateBadge(tabId);
}

// Capture outgoing headers (Referer, Origin, Cookie, User-Agent)
chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const picked = {};
    for (const h of details.requestHeaders || []) {
      const name = h.name.toLowerCase();
      if (name === 'referer') picked.Referer = h.value;
      else if (name === 'origin') picked.Origin = h.value;
      else if (name === 'user-agent') picked['User-Agent'] = h.value;
      else if (name === 'cookie') picked.Cookie = h.value;
    }
    if (Object.keys(picked).length > 0) {
      requestHeadersCache.set(details.requestId, picked);
      if (requestHeadersCache.size > 400) {
        const oldest = requestHeadersCache.keys().next().value;
        requestHeadersCache.delete(oldest);
      }
    }

    const type = classifyByUrl(details.url);
    if (type) {
      recordStream(details.tabId, { url: details.url, type, headers: picked });
    }
  },
  { urls: ['<all_urls>'] },
  ['requestHeaders', 'extraHeaders']
);

// Also inspect response Content-Type (catches extensionless M3U8 URLs!)
chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;
    let ct = '';
    let len = 0;
    for (const h of details.responseHeaders || []) {
      const name = h.name.toLowerCase();
      if (name === 'content-type') ct = h.value || '';
      else if (name === 'content-length') len = parseInt(h.value || '0', 10) || 0;
    }

    const type = classifyByContentType(ct) || classifyByUrl(details.url);
    if (type) {
      // Ignore tiny video ads/previews under 250KB for direct MP4/WebM (keep all HLS/MPD)
      if (type === 'direct' && len > 0 && len < 250 * 1024) return;
      const headers = requestHeadersCache.get(details.requestId) || {};
      recordStream(details.tabId, { url: details.url, type, headers, size: len });
    }
    requestHeadersCache.delete(details.requestId);
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders']
);

// Clear streams when tab navigates to a new URL or closes
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading' && changeInfo.url) {
    tabStreams.delete(tabId);
    updateBadge(tabId);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabStreams.delete(tabId);
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.cmd === 'get_streams') {
    const map = tabStreams.get(msg.tabId);
    const list = map ? Array.from(map.values()).sort((a, b) => (a.type === 'hls' ? -1 : 1) - (b.type === 'hls' ? -1 : 1)) : [];
    sendResponse({ streams: list });
    return true;
  }
  if (msg?.cmd === 'clear_streams') {
    tabStreams.delete(msg.tabId);
    updateBadge(msg.tabId);
    sendResponse({ ok: true });
    return true;
  }
});
