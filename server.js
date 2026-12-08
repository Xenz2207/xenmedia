const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { spawn, spawnSync } = require('child_process');
const storage = require('./src/storage');
const { analyzeUrl } = require('./src/analyzer');
const downloader = require('./src/downloader');
const browserSniffer = require('./src/browser-sniffer');
const { buildHeaders } = require('./src/hls');
const { findToolBinary, getCookiesFilePath, getYtAuthStatus } = require('./src/tools');

storage.ensureDataDir();
// Always ensure hidden video folders are hidden on disk (+H +S) when server starts
storage.syncHiddenFoldersOnDisk(true);
const fileConfig = storage.loadAppConfig();
const PORT = Number(process.env.PORT) || fileConfig.port || 3457;
const HOST = process.env.HOST || fileConfig.host || '0.0.0.0';
const ACCESS_PASSWORD = process.env.XENMEDIA_PASSWORD !== undefined ? process.env.XENMEDIA_PASSWORD : fileConfig.password || '';
// Same Admin PIN as XenHwa server ('286650')
const ADMIN_PIN = process.env.XENMEDIA_ADMIN_PIN || fileConfig.adminPin || '286650';
const AUTO_TUNNEL =
  process.env.XENMEDIA_NO_TUNNEL === '1'
    ? false
    : process.env.XENMEDIA_AUTO_TUNNEL === '1'
    ? true
    : Boolean(fileConfig.autoTunnel);
let currentTunnelUrl = null;
let lastSyncedTunnelUrl = null;
let tunnelProc = null;
let tunnelWatchdogTimer = null;
let tunnelRestartTimer = null;
let isShuttingDown = false;
let syncInFlight = false;
let pendingSyncUrl = null;

function isAdminRequest(req) {
  const headerPin = req.headers['x-admin-pin'];
  const queryPin = req.query?.pin;
  const bodyPin = req.body?.pin;
  return String(headerPin || queryPin || bodyPin || '') === String(ADMIN_PIN);
}

function checkBinary(cmd, flag = '--version') {
  try {
    const res = spawnSync(findToolBinary(cmd), [flag], { windowsHide: true, timeout: 6000 });
    return res.status === 0 || (res.stdout && res.stdout.length > 0);
  } catch {
    return false;
  }
}

// Cache binary checks so /api/config never blocks the event loop with synchronous spawnSync calls.
let cachedTools = null;
function getCachedTools() {
  if (!cachedTools) {
    cachedTools = {
      ytDlp: checkBinary('yt-dlp', '--version'),
      ffmpeg: checkBinary('ffmpeg', '-version'),
      ffprobe: checkBinary('ffprobe', '-version'),
    };
  }
  return cachedTools;
}

const MIME_MAP = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.ts': 'video/mp2t',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.opus': 'audio/opus',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.vtt': 'text/vtt; charset=utf-8',
};

// Captured streams sent from companion Brave/Chrome extension
const extensionInbox = [];
const sseClients = new Set();
const uploadJobs = new Map();
const activeUploadCancels = new Map();

function formatBytesShort(bytes) {
  const b = Number(bytes) || 0;
  if (!b) return '';
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / 1024 / 1024).toFixed(1)} MB`;
  return `${(b / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function formatEtaShort(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (!Number.isFinite(s) || s <= 0) return '';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

function trackUploadJob(job) {
  uploadJobs.set(job.id, job);
  if (uploadJobs.size > 20) {
    for (const [id, entry] of uploadJobs) {
      if (uploadJobs.size <= 20) break;
      if (entry.status !== 'running' && entry.status !== 'queued') uploadJobs.delete(id);
    }
  }
  broadcastSse({ type: 'update', job: { ...job } });
}

function listAllJobs() {
  const all = [...Array.from(uploadJobs.values()).map((j) => ({ ...j })), ...downloader.listJobs()];
  return all.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

function broadcastSse(payload) {
  const msg = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(msg);
    } catch {}
  }
}

downloader.on('update', (job) => {
  broadcastSse({ type: 'update', job });
});

browserSniffer.on('status', (sniffer) => {
  broadcastSse({ type: 'sniffer', sniffer });
});

const app = express();
app.use(express.json({ limit: '15mb' }));

// CORS support (for hosted frontend / companion browser extension)
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Admin-Pin,Range');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range,Accept-Ranges,Content-Length');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// Optional Basic Auth if password is set in config.json
if (ACCESS_PASSWORD) {
  app.use((req, res, next) => {
    const auth = req.headers.authorization || '';
    if (auth.startsWith('Basic ')) {
      const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
      const idx = decoded.indexOf(':');
      const pass = idx >= 0 ? decoded.slice(idx + 1) : decoded;
      if (pass === ACCESS_PASSWORD) return next();
    }
    res.setHeader('WWW-Authenticate', 'Basic realm="XenMedia Private Server"');
    return res.status(401).send('Authentication required');
  });
}

// Serve static UI (from embedded SEA assets when compiled as server.exe, or from ./public in dev mode)
let seaAssets = null;
if (storage.isRunningAsSea()) {
  try {
    const sea = require('node:sea');
    const types = {
      '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
      '.svg': 'image/svg+xml', '.png': 'image/png',
    };
    seaAssets = {};
    for (const key of sea.getAssetKeys().filter((key) => key.startsWith('public/'))) {
      seaAssets[`/${key.slice(7)}`] = {
        body: Buffer.from(sea.getAsset(key)),
        type: key === 'public/manifest.json' ? 'application/manifest+json; charset=utf-8'
          : types[path.extname(key)] || 'application/octet-stream',
      };
    }
    seaAssets['/'] = seaAssets['/index.html'];
  } catch (err) {
    console.error('Failed to load embedded SEA assets:', err.message);
  }
}

if (seaAssets) {
  app.get(
    Object.keys(seaAssets),
    (req, res) => {
      const asset = seaAssets[req.path];
      res.setHeader('Content-Type', asset.type);
      res.send(asset.body);
    }
  );
} else {
  app.use(express.static(path.join(__dirname, 'public')));
}

// Serve local video/audio/poster files with HTTP 206 Byte-Range Streaming + Hidden Admin guard
app.get('/media/:slug/*', (req, res) => {
  try {
    const slug = storage.sanitizeSlug(req.params.slug);
    const relPath = req.params[0];
    if (!relPath) return res.status(400).send('Missing file path');

    const videoMeta = storage.getVideo(slug);
    if (videoMeta && videoMeta.hidden && !isAdminRequest(req)) {
      return res.status(403).send('Admin PIN required for hidden media');
    }

    const fullPath = storage.safeResolveInDataDir(slug, ...relPath.split('/'));
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      return res.status(404).send('Not found');
    }

    const stat = fs.statSync(fullPath);
    const fileSize = stat.size;
    const ext = path.extname(fullPath).toLowerCase();
    const contentType = MIME_MAP[ext] || 'application/octet-stream';

    if (req.query.download === '1') {
      const safeName = (videoMeta?.title || slug).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') + ext;
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(safeName)}`);
    }

    const isImage = storage.IMAGE_EXTS.has(ext);
    if (isImage) {
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.sendFile(fullPath);
    }

    const range = req.headers.range;
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', contentType);

    if (range) {
      const m = range.match(/bytes=(\d*)-(\d*)/);
      if (!m) {
        res.setHeader('Content-Range', `bytes */${fileSize}`);
        return res.status(416).end();
      }
      let start = m[1] ? parseInt(m[1], 10) : 0;
      let end = m[2] ? parseInt(m[2], 10) : Math.min(start + 4 * 1024 * 1024 - 1, fileSize - 1);
      if (!m[1] && m[2]) {
        const suffix = parseInt(m[2], 10);
        start = Math.max(0, fileSize - suffix);
        end = fileSize - 1;
      }
      if (start >= fileSize || end >= fileSize || start > end) {
        res.setHeader('Content-Range', `bytes */${fileSize}`);
        return res.status(416).end();
      }
      const chunkSize = end - start + 1;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
      res.setHeader('Content-Length', chunkSize);
      const stream = fs.createReadStream(fullPath, { start, end });
      stream.on('error', () => res.end());
      return stream.pipe(res);
    }

    res.setHeader('Content-Length', fileSize);
    const stream = fs.createReadStream(fullPath);
    stream.on('error', () => res.end());
    return stream.pipe(res);
  } catch {
    res.status(403).send('Forbidden');
  }
});

// Live HLS M3U8 Proxy for online preview inside the Cinema Player (injects Referer/Origin headers & rewrites URLs)
app.get('/api/hls-proxy', async (req, res) => {
  try {
    const targetUrl = String(req.query.url || '').trim();
    if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
      return res.status(400).send('Invalid URL');
    }
    const parsedTarget = new URL(targetUrl);
    if (['localhost', '127.0.0.1', '::1'].includes(parsedTarget.hostname)) {
      return res.status(403).send('Loopback URL not allowed');
    }

    const customHeaders = {};
    if (req.query.referer) customHeaders.Referer = String(req.query.referer);
    if (req.query.origin) customHeaders.Origin = String(req.query.origin);
    if (req.query.ua) customHeaders['User-Agent'] = String(req.query.ua);
    if (req.query.cookie) customHeaders.Cookie = String(req.query.cookie);

    const headers = buildHeaders(customHeaders, targetUrl);
    const upstream = await fetch(targetUrl, { headers, redirect: 'follow' });
    if (!upstream.ok) {
      return res.status(upstream.status).send(`Upstream HTTP ${upstream.status}`);
    }

    const ct = (upstream.headers.get('content-type') || '').toLowerCase();
    const isPlaylist = ct.includes('mpegurl') || /\.m3u8(\?|$)/i.test(parsedTarget.pathname);

    if (isPlaylist) {
      const text = await upstream.text();
      const baseFinal = upstream.url || targetUrl;
      const makeProxyHref = (rawUri) => {
        try {
          const abs = new URL(rawUri.trim(), baseFinal).href;
          const p = new URLSearchParams({ url: abs });
          if (req.query.referer) p.set('referer', String(req.query.referer));
          if (req.query.origin) p.set('origin', String(req.query.origin));
          if (req.query.ua) p.set('ua', String(req.query.ua));
          if (req.query.cookie) p.set('cookie', String(req.query.cookie));
          return `/api/hls-proxy?${p.toString()}`;
        } catch {
          return rawUri;
        }
      };

      const rewritten = text
        .split(/\r?\n/)
        .map((line) => {
          const trimmed = line.trim();
          if (!trimmed) return line;
          if (trimmed.startsWith('#')) {
            return line.replace(/URI="([^"]+)"/g, (_, uri) => `URI="${makeProxyHref(uri)}"`);
          }
          return makeProxyHref(trimmed);
        })
        .join('\n');

      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      return res.send(rewritten);
    }

    const buf = Buffer.from(await upstream.arrayBuffer());
    res.setHeader('Content-Type', ct || 'application/octet-stream');
    res.setHeader('Content-Length', buf.length);
    return res.send(buf);
  } catch (err) {
    res.status(502).send(`Proxy error: ${err.message}`);
  }
});

// App Config & Tooling Status
app.get('/api/config', (req, res) => {
  const ytAuth = getYtAuthStatus();
  res.json({
    appName: 'XenMedia',
    dataDir: storage.DATA_DIR,
    port: PORT,
    portable: storage.isRunningAsSea(),
    tunnelUrl: currentTunnelUrl,
    tunnelSynced: Boolean(currentTunnelUrl && lastSyncedTunnelUrl === currentTunnelUrl),
    hlsConcurrency: fileConfig.hlsConcurrency || 4,
    passwordProtected: Boolean(ACCESS_PASSWORD),
    ytAuth: {
      hasCookiesFile: ytAuth.hasCookiesFile,
      cookiesBrowser: ytAuth.cookiesBrowser,
    },
    tools: getCachedTools(),
  });
});

// Admin YouTube Authentication Config (save user's own cookies.txt or browser profile for yt-dlp)
app.post('/api/admin/yt-cookies', (req, res) => {
  try {
    if (!isAdminRequest(req)) {
      return res.status(403).json({ error: 'ต้องยืนยันรหัส Admin' });
    }
    const { cookiesText, browser } = req.body || {};
    if (typeof cookiesText === 'string' && cookiesText.trim()) {
      const cleaned = cookiesText.replace(/\r\n/g, '\n').trim() + '\n';
      if (cleaned.length > 2 * 1024 * 1024) {
        return res.status(413).json({ error: 'ไฟล์ cookies.txt ใหญ่เกินไป' });
      }
      const hasTabLine = cleaned.split('\n').some((l) => l && !l.startsWith('#') && l.split('\t').length >= 6);
      if (!hasTabLine) {
        return res.status(400).json({ error: 'รูปแบบ cookies.txt ไม่ถูกต้อง (ต้องเป็นรูปแบบ Netscape cookies.txt)' });
      }
      const target = getCookiesFilePath();
      fs.writeFileSync(target, cleaned, 'utf8');
    }
    if (browser !== undefined) {
      const allowed = new Set(['', 'chrome', 'brave', 'edge', 'firefox', 'opera', 'vivaldi']);
      const cleanBrowser = String(browser || '').trim().toLowerCase();
      if (!allowed.has(cleanBrowser)) {
        return res.status(400).json({ error: 'ไม่รองรับเบราว์เซอร์ที่เลือก' });
      }
      storage.updateAppConfig({ ytCookiesFromBrowser: cleanBrowser });
    }
    const status = getYtAuthStatus();
    res.json({ ok: true, ytAuth: { hasCookiesFile: status.hasCookiesFile, cookiesBrowser: status.cookiesBrowser } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/yt-cookies', (req, res) => {
  try {
    if (!isAdminRequest(req)) {
      return res.status(403).json({ error: 'ต้องยืนยันรหัส Admin' });
    }
    const target = getCookiesFilePath();
    if (fs.existsSync(target)) fs.rmSync(target, { force: true });
    storage.updateAppConfig({ ytCookiesFromBrowser: '' });
    const status = getYtAuthStatus();
    res.json({ ok: true, ytAuth: { hasCookiesFile: status.hasCookiesFile, cookiesBrowser: status.cookiesBrowser } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin PIN Verify (same PIN as XenHwa) — also reveals hidden video folders on disk while unlocked
app.post('/api/admin/verify', (req, res) => {
  const pin = String(req.body?.pin || '');
  if (pin !== String(ADMIN_PIN)) {
    return res.status(403).json({ ok: false, error: 'รหัส Admin ไม่ถูกต้อง' });
  }
  const revealDisk = req.body?.revealDisk !== false;
  let disk = { locked: storage.isDiskHiddenVaultLocked(), hiddenFolderCount: 0 };
  if (revealDisk) {
    disk = storage.syncHiddenFoldersOnDisk(false);
  }
  res.json({ ok: true, diskUnlocked: !disk.locked, hiddenFolderCount: disk.hiddenFolderCount });
});

// Lock Admin — immediately re-hides all hidden video folders on disk (+H +S)
app.post('/api/admin/lock', (req, res) => {
  const disk = storage.syncHiddenFoldersOnDisk(true);
  res.json({ ok: true, diskUnlocked: false, hiddenFolderCount: disk.hiddenFolderCount });
});

// Stream local media to the main server; authorize before reading or writing bytes.
app.post('/api/upload', async (req, res) => {
  if (!isAdminRequest(req)) return res.status(403).json({ error: 'ต้องยืนยันรหัส Admin ก่อนอัปโหลด' });
  if (!req.is('application/octet-stream')) return res.status(415).json({ error: 'ต้องส่งไฟล์แบบ application/octet-stream' });
  const name = typeof req.query.name === 'string' ? req.query.name : '';
  const ext = path.extname(name).toLowerCase();
  if (!name || name.length > 255 || /[\\/\x00-\x1f]/.test(name) || !storage.MEDIA_EXTS.has(ext)) {
    return res.status(400).json({ error: 'รองรับเฉพาะไฟล์วิดีโอและเสียง' });
  }
  const maxBytes = 10 * 1024 * 1024 * 1024;
  const contentLengthHeader = Number(req.headers['content-length']);
  const expectedBytes = Number.isFinite(contentLengthHeader) && contentLengthHeader > 0 ? contentLengthHeader : 0;
  if (expectedBytes > maxBytes) return res.status(413).json({ error: 'ไฟล์ต้องไม่เกิน 10 GB' });

  const rawUploadId = typeof req.query.uploadId === 'string' ? req.query.uploadId.trim() : '';
  const uploadId = /^[a-zA-Z0-9_-]{4,64}$/.test(rawUploadId)
    ? rawUploadId
    : `upload_${Date.now()}_${randomUUID().slice(0, 6)}`;
  const slug = `${storage.sanitizeSlug(path.basename(name, ext)).slice(0, 40)}-${randomUUID()}`;
  const dir = storage.getVideoDir(slug);
  const title = path.basename(name, ext);
  let received = 0;
  let cancelled = false;
  let jobTracked = false;
  const startedAt = Date.now();
  let lastEmitAt = 0;

  const uploadJob = {
    id: uploadId,
    slug,
    title,
    sourceType: 'upload',
    qualityLabel: expectedBytes ? `อัปโหลด • ${formatBytesShort(expectedBytes)}` : 'อัปโหลดจากเครื่อง',
    status: 'running',
    stage: 'กำลังอัปโหลดไฟล์ไปยัง Server...',
    percent: 0,
    speedText: '',
    etaText: '',
    downloadedBytes: 0,
    totalBytes: expectedBytes,
    totalItems: 1,
    completedItems: 0,
    failedItems: 0,
    segmentsDone: 0,
    segmentsTotal: 0,
    hidden: false,
    error: null,
    createdAt: new Date().toISOString(),
    finishedAt: null,
  };

  const emitJob = () => {
    jobTracked = true;
    trackUploadJob(uploadJob);
  };

  if (expectedBytes > 0) emitJob();
  activeUploadCancels.set(uploadId, () => {
    cancelled = true;
    req.destroy(new Error('ยกเลิกการอัปโหลดแล้ว'));
  });
  const onAborted = () => { cancelled = true; };
  req.on('aborted', onAborted);

  try {
    fs.mkdirSync(dir);
    const limiter = new Transform({
      transform(chunk, encoding, callback) {
        received += chunk.length;
        if (received > maxBytes) {
          callback(new Error('ไฟล์ต้องไม่เกิน 10 GB'));
          return;
        }
        const now = Date.now();
        if (!jobTracked || now - lastEmitAt >= 250) {
          lastEmitAt = now;
          const elapsedSec = Math.max(0.15, (now - startedAt) / 1000);
          const speedBps = received / elapsedSec;
          uploadJob.downloadedBytes = received;
          uploadJob.speedText = `${formatBytesShort(speedBps)}/s`;
          if (expectedBytes > 0) {
            uploadJob.percent = Math.min(95, Math.round((received / expectedBytes) * 95));
            const remaining = Math.max(0, expectedBytes - received);
            uploadJob.etaText = speedBps > 0 ? formatEtaShort(remaining / speedBps) : '';
          }
          emitJob();
        }
        callback(null, chunk);
      },
    });
    await pipeline(req, limiter, fs.createWriteStream(path.join(dir, `media${ext}`), { flags: 'wx' }));
    if (!received) throw new Error('ไฟล์ว่างเปล่า');

    uploadJob.downloadedBytes = received;
    uploadJob.totalBytes = expectedBytes || received;
    uploadJob.qualityLabel = `อัปโหลด • ${formatBytesShort(uploadJob.totalBytes)}`;
    uploadJob.percent = 96;
    uploadJob.speedText = '';
    uploadJob.etaText = '';
    uploadJob.stage = 'กำลังวิเคราะห์ไฟล์และสร้างภาพปก...';
    emitJob();

    const audioOnly = storage.AUDIO_EXTS.has(ext);
    const mediaPath = path.join(dir, `media${ext}`);
    const probe = await downloader.probeMedia(mediaPath);
    const posterFile = audioOnly ? null : await downloader.generatePosterFromVideo(mediaPath, dir, probe?.duration || 0);
    const video = storage.saveVideo({
      slug, title, mediaFile: `media${ext}`,
      sourceType: 'direct', audioOnly, posterFile,
      duration: probe?.duration || 0, resolution: probe?.resolution || '',
      videoCodec: probe?.videoCodec || '', audioCodec: probe?.audioCodec || '',
    });

    uploadJob.status = 'completed';
    uploadJob.percent = 100;
    uploadJob.completedItems = 1;
    uploadJob.stage = 'อัปโหลดเสร็จสิ้น พร้อมดูแล้ว!';
    uploadJob.finishedAt = new Date().toISOString();
    emitJob();
    broadcastSse({ type: 'library_updated', slug: video.slug });
    res.status(201).json({ ok: true, video, jobId: uploadId });
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    if (jobTracked) {
      uploadJob.speedText = '';
      uploadJob.etaText = '';
      uploadJob.finishedAt = new Date().toISOString();
      if (cancelled || err?.code === 'ERR_STREAM_PREMATURE_CLOSE') {
        uploadJob.status = 'cancelled';
        uploadJob.stage = 'ยกเลิกการอัปโหลดแล้ว';
      } else {
        uploadJob.status = 'error';
        uploadJob.failedItems = 1;
        uploadJob.stage = 'อัปโหลดล้มเหลว';
        uploadJob.error = err.message;
      }
      emitJob();
    }
    if (!res.destroyed && !res.headersSent) res.status(received > maxBytes ? 413 : 400).json({ error: err.message });
  } finally {
    req.off('aborted', onAborted);
    activeUploadCancels.delete(uploadId);
  }
});

// Save fallback/custom poster image for an uploaded video (Admin PIN required)
app.post(
  '/api/videos/:slug/poster',
  express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '5mb' }),
  (req, res) => {
    try {
      if (!isAdminRequest(req)) {
        return res.status(403).json({ error: 'ต้องยืนยันรหัส Admin' });
      }
      const existing = storage.getVideo(req.params.slug);
      if (!existing) return res.status(404).json({ error: 'ไม่พบวิดีโอนี้ในคลัง' });
      if (!Buffer.isBuffer(req.body) || req.body.length < 100) {
        return res.status(400).json({ error: 'ไฟล์ภาพปกไม่ถูกต้อง' });
      }
      const buf = req.body;
      let ext = null;
      if (buf[0] === 0xff && buf[1] === 0xd8) ext = '.jpg';
      else if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) ext = '.png';
      else if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') ext = '.webp';
      if (!ext) {
        return res.status(415).json({ error: 'รองรับเฉพาะไฟล์ภาพ JPEG, PNG หรือ WebP' });
      }

      const dir = storage.getVideoDir(existing.slug);
      const posterFile = `poster${ext}`;
      const posterPath = path.join(dir, posterFile);
      if (fs.existsSync(posterPath)) storage.setWinFileVisibility(posterPath, false);
      fs.writeFileSync(posterPath, buf);
      const updated = storage.saveVideo({ slug: existing.slug, posterFile });
      broadcastSse({ type: 'library_updated', slug: existing.slug });
      res.json({ ok: true, video: updated });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }
);

// Toggle video hidden state (Admin PIN required)
app.post('/api/videos/:slug/hidden', (req, res) => {
  try {
    if (!isAdminRequest(req)) {
      return res.status(403).json({ error: 'รหัส Admin ไม่ถูกต้อง' });
    }
    const hidden = Boolean(req.body?.hidden);
    const updated = storage.setVideoHidden(req.params.slug, hidden);
    if (!updated) return res.status(404).json({ error: 'ไม่พบวิดีโอนี้ในคลัง' });
    res.json({ ok: true, video: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Library List (filters hidden videos unless Admin PIN is provided)
app.get('/api/library', (req, res) => {
  try {
    const allVideos = storage.listAllVideos();
    const progress = storage.getAllProgress();
    const admin = isAdminRequest(req);
    const mode = req.query.mode || 'public'; // public | hidden | all

    let filtered;
    if (mode === 'hidden') {
      if (!admin) return res.status(403).json({ error: 'ต้องยืนยันรหัส Admin' });
      filtered = allVideos.filter((v) => Boolean(v.hidden));
    } else if (mode === 'all' && admin) {
      filtered = allVideos;
    } else {
      filtered = allVideos.filter((v) => !v.hidden);
    }

    const enriched = filtered.map((v) => ({
      ...v,
      progress: progress[v.slug] || null,
    }));

    res.json({
      dataDir: storage.DATA_DIR,
      hiddenCount: admin ? allVideos.filter((v) => Boolean(v.hidden)).length : undefined,
      videos: enriched,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Video Detail
app.get('/api/videos/:slug', (req, res) => {
  try {
    const video = storage.getVideo(req.params.slug);
    if (!video) return res.status(404).json({ error: 'ไม่พบวิดีโอนี้ในคลัง' });
    if (video.hidden && !isAdminRequest(req)) {
      return res.status(403).json({ error: 'ต้องยืนยันรหัสผู้ดูแลระบบ' });
    }
    const progress = storage.getVideoProgress(video.slug);
    res.json({ video, progress });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update Video Metadata (title, description, category, channel, tags)
app.patch('/api/videos/:slug', (req, res) => {
  try {
    const existing = storage.getVideo(req.params.slug);
    if (!existing) return res.status(404).json({ error: 'ไม่พบวิดีโอนี้ในคลัง' });
    if (existing.hidden && !isAdminRequest(req)) {
      return res.status(403).json({ error: 'ต้องยืนยันรหัส Admin' });
    }
    const updated = storage.updateVideoMeta(req.params.slug, req.body || {});
    res.json({ ok: true, video: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete Video
app.delete('/api/videos/:slug', (req, res) => {
  try {
    const existing = storage.getVideo(req.params.slug);
    if (existing && existing.hidden && !isAdminRequest(req)) {
      return res.status(403).json({ error: 'ต้องยืนยันรหัสผู้ดูแลระบบ' });
    }
    storage.deleteVideo(req.params.slug);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Upload a local video/audio file directly into a specific playlist episode slot (Admin PIN required)
app.post('/api/videos/:slug/episodes/:episodeId/upload', async (req, res) => {
  if (!isAdminRequest(req)) return res.status(403).json({ error: 'ต้องยืนยันรหัส Admin ก่อนอัปโหลด' });
  if (!req.is('application/octet-stream')) return res.status(415).json({ error: 'ต้องส่งไฟล์แบบ application/octet-stream' });
  const existing = storage.getVideo(req.params.slug);
  if (!existing || !Array.isArray(existing.episodes)) return res.status(404).json({ error: 'ไม่พบเพลย์ลิสต์นี้ในคลัง' });
  const ep = existing.episodes.find((e) => String(e.id) === String(req.params.episodeId));
  if (!ep) return res.status(404).json({ error: 'ไม่พบตอนนี้ในเพลย์ลิสต์' });

  const name = typeof req.query.name === 'string' ? req.query.name : 'episode.mp4';
  const ext = path.extname(name).toLowerCase();
  if (!name || name.length > 255 || /[\\/\x00-\x1f]/.test(name) || !storage.MEDIA_EXTS.has(ext)) {
    return res.status(400).json({ error: 'รองรับเฉพาะไฟล์วิดีโอและเสียง' });
  }
  const maxBytes = 10 * 1024 * 1024 * 1024;
  const contentLengthHeader = Number(req.headers['content-length']);
  const expectedBytes = Number.isFinite(contentLengthHeader) && contentLengthHeader > 0 ? contentLengthHeader : 0;
  if (expectedBytes > maxBytes) return res.status(413).json({ error: 'ไฟล์ต้องไม่เกิน 10 GB' });

  const epDir = storage.getEpisodesDir(existing.slug);
  storage.ensureDir(epDir);
  const baseName = `${String(ep.index || 1).padStart(3, '0')}_${storage.sanitizeSlug(ep.title, `ep-${ep.index || 1}`).slice(0, 42)}`;
  const fileName = `${baseName}${ext}`;
  const mediaPath = path.join(epDir, fileName);
  const tmpPath = `${mediaPath}.upload_${randomUUID().slice(0, 8)}`;

  const rawUploadId = typeof req.query.uploadId === 'string' ? req.query.uploadId.trim() : '';
  const uploadId = /^[a-zA-Z0-9_-]{4,64}$/.test(rawUploadId)
    ? rawUploadId
    : `upload_${Date.now()}_${randomUUID().slice(0, 6)}`;
  let received = 0;
  let cancelled = false;
  let jobTracked = false;
  const startedAt = Date.now();
  let lastEmitAt = 0;

  const uploadJob = {
    id: uploadId,
    slug: existing.slug,
    title: `#${ep.index} ${ep.title}`,
    sourceType: 'upload',
    qualityLabel: expectedBytes ? `อัปโหลดตอน • ${formatBytesShort(expectedBytes)}` : 'อัปโหลดตอน',
    status: 'running',
    stage: 'กำลังอัปโหลดไฟล์เข้าเพลย์ลิสต์...',
    percent: 0,
    speedText: '',
    etaText: '',
    downloadedBytes: 0,
    totalBytes: expectedBytes,
    totalItems: 1,
    completedItems: 0,
    failedItems: 0,
    segmentsDone: 0,
    segmentsTotal: 0,
    hidden: Boolean(existing.hidden),
    error: null,
    createdAt: new Date().toISOString(),
    finishedAt: null,
  };
  const emitJob = () => {
    jobTracked = true;
    trackUploadJob(uploadJob);
  };
  if (expectedBytes > 0) emitJob();
  activeUploadCancels.set(uploadId, () => {
    cancelled = true;
    req.destroy(new Error('ยกเลิกการอัปโหลดแล้ว'));
  });
  const onAborted = () => { cancelled = true; };
  req.on('aborted', onAborted);

  try {
    const limiter = new Transform({
      transform(chunk, encoding, callback) {
        received += chunk.length;
        if (received > maxBytes) {
          callback(new Error('ไฟล์ต้องไม่เกิน 10 GB'));
          return;
        }
        const now = Date.now();
        if (!jobTracked || now - lastEmitAt >= 250) {
          lastEmitAt = now;
          const elapsedSec = Math.max(0.15, (now - startedAt) / 1000);
          const speedBps = received / elapsedSec;
          uploadJob.downloadedBytes = received;
          uploadJob.speedText = `${formatBytesShort(speedBps)}/s`;
          if (expectedBytes > 0) {
            uploadJob.percent = Math.min(95, Math.round((received / expectedBytes) * 95));
            const remaining = Math.max(0, expectedBytes - received);
            uploadJob.etaText = speedBps > 0 ? formatEtaShort(remaining / speedBps) : '';
          }
          emitJob();
        }
        callback(null, chunk);
      },
    });
    await pipeline(req, limiter, fs.createWriteStream(tmpPath, { flags: 'wx' }));
    if (!received) throw new Error('ไฟล์ว่างเปล่า');
    if (fs.existsSync(mediaPath)) fs.rmSync(mediaPath, { force: true });
    fs.renameSync(tmpPath, mediaPath);

    uploadJob.downloadedBytes = received;
    uploadJob.totalBytes = expectedBytes || received;
    uploadJob.percent = 96;
    uploadJob.speedText = '';
    uploadJob.etaText = '';
    uploadJob.stage = 'กำลังตรวจสอบไฟล์ตอนและอัปเดตเพลย์ลิสต์...';
    emitJob();

    const probe = await downloader.probeMedia(mediaPath);
    const updatedEps = existing.episodes.map((item) =>
      String(item.id) === String(ep.id)
        ? {
            ...item,
            fileName,
            downloaded: true,
            duration: probe?.duration || item.duration || 0,
            resolution: probe?.resolution || item.resolution || '',
          }
        : item
    );
    const updatedVideo = storage.saveVideo({ ...existing, episodes: updatedEps });

    uploadJob.status = 'completed';
    uploadJob.percent = 100;
    uploadJob.completedItems = 1;
    uploadJob.stage = 'อัปโหลดตอนเสร็จสิ้น พร้อมดูแล้ว!';
    uploadJob.finishedAt = new Date().toISOString();
    emitJob();
    broadcastSse({ type: 'library_updated', slug: existing.slug });
    res.status(201).json({ ok: true, video: updatedVideo, jobId: uploadId });
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true }); } catch {}
    if (jobTracked) {
      uploadJob.speedText = '';
      uploadJob.etaText = '';
      uploadJob.finishedAt = new Date().toISOString();
      if (cancelled || err?.code === 'ERR_STREAM_PREMATURE_CLOSE') {
        uploadJob.status = 'cancelled';
        uploadJob.stage = 'ยกเลิกการอัปโหลดแล้ว';
      } else {
        uploadJob.status = 'error';
        uploadJob.failedItems = 1;
        uploadJob.stage = 'อัปโหลดล้มเหลว';
        uploadJob.error = err.message;
      }
      emitJob();
    }
    if (!res.destroyed && !res.headersSent) res.status(received > maxBytes ? 413 : 400).json({ error: err.message });
  } finally {
    req.off('aborted', onAborted);
    activeUploadCancels.delete(uploadId);
  }
});

// Delete Single Episode
app.delete('/api/videos/:slug/episodes/:episodeId', (req, res) => {
  try {
    const existing = storage.getVideo(req.params.slug);
    if (!existing) return res.status(404).json({ error: 'ไม่พบวิดีโอนี้' });
    if (existing.hidden && !isAdminRequest(req)) {
      return res.status(403).json({ error: 'ต้องยืนยันรหัส Admin' });
    }
    const updated = storage.deleteEpisode(req.params.slug, req.params.episodeId);
    res.json({ ok: true, video: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Save Watch Progress
app.post('/api/progress/:slug', (req, res) => {
  try {
    const progress = storage.saveVideoProgress(req.params.slug, req.body || {});
    res.json({ progress });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Analyze URL (YouTube, M3U8/HLS, Direct MP4, Web Page)
app.post('/api/analyze', async (req, res) => {
  try {
    const { url, headers = {}, title = '', posterUrl = '' } = req.body || {};
    const result = await analyzeUrl({ url, headers, title, posterUrl });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Start Download Job
app.post('/api/download', async (req, res) => {
  try {
    const body = req.body || {};
    if (body.hidden && !isAdminRequest(req)) {
      return res.status(403).json({ error: 'ต้องยืนยันรหัสผู้ดูแลระบบ' });
    }
    const job = await downloader.enqueue({
      url: body.url,
      analyzedData: body.analyzedData,
      title: body.title,
      quality: body.quality || 'best',
      qualityLabel: body.qualityLabel || '',
      variantUrl: body.variantUrl || null,
      audioUrl: body.audioUrl || null,
      headers: body.headers || {},
      concurrency: body.concurrency || fileConfig.hlsConcurrency || 4,
      selectedEpisodeIds: body.selectedEpisodeIds || null,
      category: body.category || '',
      hidden: Boolean(body.hidden),
    });
    res.json({ job });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// List Download & Upload Jobs
app.get('/api/downloads', (req, res) => {
  res.json({ jobs: listAllJobs() });
});

// Cancel Download or Upload Job
app.post('/api/downloads/:jobId/cancel', (req, res) => {
  const cancelUpload = activeUploadCancels.get(req.params.jobId);
  if (cancelUpload) {
    cancelUpload();
    return res.json({ ok: true });
  }
  const ok = downloader.cancelJob(req.params.jobId);
  if (!ok) return res.status(404).json({ error: 'ไม่พบงานนี้ในคิว' });
  res.json({ ok: true });
});

// SSE Live Progress & Extension Inbox Stream
app.get('/api/downloads/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  sseClients.add(res);
  res.write(
    `data: ${JSON.stringify({
      type: 'init',
      jobs: listAllJobs(),
      inbox: extensionInbox,
      sniffer: browserSniffer.getStatus(),
    })}\n\n`
  );

  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {}
  }, 20000);

  req.on('close', () => {
    clearInterval(heartbeat);
    sseClients.delete(res);
  });
});

// Companion Browser Extension API (FetchV-style captured stream handoff)
app.post('/api/extension/send', async (req, res) => {
  try {
    const {
      url,
      title = '',
      sourceType = '',
      headers = {},
      posterUrl = '',
      pageUrl = '',
      autoDownload = false,
      quality = 'best',
      hidden = false,
    } = req.body || {};

    if (!url || !/^https?:\/\//i.test(String(url).trim())) {
      return res.status(400).json({ error: 'URL ไม่ถูกต้อง' });
    }

    const cleanUrl = String(url).trim();
    const mergedHeaders = { ...headers };
    if (pageUrl && !mergedHeaders.Referer) mergedHeaders.Referer = pageUrl;

    if (autoDownload) {
      if (hidden && !isAdminRequest(req)) {
        return res.status(403).json({ error: 'ต้องยืนยันรหัส Admin' });
      }
      const job = await downloader.enqueue({
        url: cleanUrl,
        title: title || undefined,
        analyzedData: {
          sourceUrl: cleanUrl,
          sourceType: sourceType || undefined,
          title: title || undefined,
          posterUrl,
          headers: mergedHeaders,
        },
        quality,
        headers: mergedHeaders,
        hidden: Boolean(hidden),
      });
      return res.json({ ok: true, mode: 'download', job });
    }

    const item = {
      id: `ext_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      url: cleanUrl,
      title: title || '',
      sourceType: sourceType || (/\.m3u8(\?|$)/i.test(cleanUrl) ? 'hls' : /(youtube\.com|youtu\.be)/i.test(cleanUrl) ? 'youtube' : 'direct'),
      headers: mergedHeaders,
      posterUrl,
      pageUrl,
      receivedAt: new Date().toISOString(),
    };
    extensionInbox.unshift(item);
    if (extensionInbox.length > 25) extensionInbox.length = 25;
    broadcastSse({ type: 'extension_stream', item });
    res.json({ ok: true, mode: 'inbox', item });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/extension/inbox', (req, res) => {
  res.json({ inbox: extensionInbox });
});

app.delete('/api/extension/inbox/:id', (req, res) => {
  const idx = extensionInbox.findIndex((x) => x.id === req.params.id);
  if (idx >= 0) extensionInbox.splice(idx, 1);
  res.json({ ok: true });
});

// Built-in In-App Embedded Browser Sniffer API (headless CDP screencast + mouse/key input + iframe M3U8 capture)
app.get('/api/sniffer/status', (req, res) => {
  res.json({ sniffer: browserSniffer.getStatus() });
});

app.get('/api/sniffer/screen', (req, res) => {
  if (!browserSniffer.getStatus().active) {
    return res.status(404).send('In-app browser is not active');
  }
  browserSniffer.attachMjpegClient(res);
});

app.get('/api/sniffer/frame.jpg', async (req, res) => {
  try {
    const buf = browserSniffer.lastFrameJpeg || (await browserSniffer.captureSnapshot());
    if (!buf) return res.status(404).send('No frame yet');
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'no-store');
    res.send(buf);
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.post('/api/sniffer/open', async (req, res) => {
  try {
    const { url, blockPopups = true, headless = false } = req.body || {};
    const sniffer = await browserSniffer.open({ url, blockPopups, headless });
    res.json({ ok: true, sniffer });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/sniffer/input', async (req, res) => {
  try {
    const result = await browserSniffer.dispatchInput(req.body || {});
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/sniffer/action', async (req, res) => {
  try {
    const sniffer = await browserSniffer.performAction(req.body || {});
    res.json({ ok: true, sniffer });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/sniffer/clear', (req, res) => {
  res.json({ ok: true, sniffer: browserSniffer.clearStreams() });
});

app.post('/api/sniffer/close', async (req, res) => {
  const sniffer = await browserSniffer.close();
  res.json({ ok: true, sniffer });
});

// SPA Fallback
app.get('*', (req, res) => {
  if (seaAssets) {
    res.setHeader('Content-Type', seaAssets['/'].type);
    return res.send(seaAssets['/'].body);
  }
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

function findVercelProjectDir() {
  const candidates = [
    process.env.XENMEDIA_VERCEL_DIR,
    fileConfig.vercelProjectDir,
    path.join(storage.DATA_DIR, 'web'),
    storage.isRunningAsSea() ? null : __dirname,
    path.join(os.homedir(), 'Desktop', 'xenmedia'),
  ].filter(Boolean);
  for (const dir of candidates) {
    try {
      if (
        fs.existsSync(path.join(dir, '.vercel', 'project.json')) &&
        fs.existsSync(path.join(dir, 'public'))
      ) {
        return dir;
      }
    } catch {}
  }
  return null;
}

function findVercelCli() {
  const portableCli = path.join(storage.DATA_DIR, 'bin', process.platform === 'win32' ? 'vercel.exe' : 'vercel');
  if (fs.existsSync(portableCli)) return portableCli;
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || '';
    const npmCmd = appData ? path.join(appData, 'npm', 'vercel.cmd') : '';
    if (npmCmd && fs.existsSync(npmCmd)) return npmCmd;
    try {
      const res = spawnSync('where', ['vercel.cmd'], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
      const first = (res.stdout || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      if (first && fs.existsSync(first)) return first;
    } catch {}
  } else {
    try {
      const res = spawnSync('which', ['vercel'], { encoding: 'utf8', timeout: 4000 });
      const first = (res.stdout || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      if (first && fs.existsSync(first)) return first;
    } catch {}
  }
  return null;
}

function syncTunnelUrlToVercel(url, attempt = 1) {
  if (isShuttingDown || !/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/i.test(url || '')) return;
  if (syncInFlight) {
    pendingSyncUrl = url;
    return;
  }
  const projectDir = findVercelProjectDir();
  if (!projectDir) {
    console.log('  [Auto-Sync] Vercel project folder not found; skipping xenmedia.vercel.app sync.');
    return;
  }
  const configPath = path.join(projectDir, 'public', 'server-config.json');
  try {
    fs.writeFileSync(configPath, `${JSON.stringify({ serverUrl: url }, null, 2)}\n`, 'utf8');
  } catch (err) {
    console.log(`  [Auto-Sync] Could not write ${configPath}: ${err.message}`);
    return;
  }

  const vercelCli = findVercelCli();
  if (!vercelCli) {
    console.log('  [Auto-Sync] Updated server-config.json, but Vercel CLI was not found.');
    return;
  }

  syncInFlight = true;
  console.log(`  [Auto-Sync] Updating https://xenmedia.vercel.app -> ${url} (attempt ${attempt})...`);
  const proc =
    process.platform === 'win32' && /\.cmd$/i.test(vercelCli)
      ? spawn('cmd.exe', ['/c', vercelCli, '--prod', '--yes'], {
          cwd: projectDir,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        })
      : spawn(vercelCli, ['--prod', '--yes'], {
          cwd: projectDir,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });

  let stderrTail = '';
  proc.stderr?.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-400);
  });

  proc.on('error', (err) => {
    syncInFlight = false;
    console.log(`  [Auto-Sync] Failed to launch Vercel CLI: ${err.message}`);
  });

  proc.on('exit', (code) => {
    syncInFlight = false;
    if (code === 0) {
      lastSyncedTunnelUrl = url;
      console.log(`  [Auto-Sync] https://xenmedia.vercel.app is now synced to ${url}\n`);
    } else {
      console.log(`  [Auto-Sync] Vercel deploy exited with code ${code}. ${stderrTail.trim()}`);
      if (!isShuttingDown && currentTunnelUrl === url && attempt < 4) {
        setTimeout(() => syncTunnelUrlToVercel(url, attempt + 1), 15000);
      }
    }
    if (pendingSyncUrl && pendingSyncUrl !== url && !isShuttingDown) {
      const nextUrl = pendingSyncUrl;
      pendingSyncUrl = null;
      syncTunnelUrlToVercel(nextUrl, 1);
    } else {
      pendingSyncUrl = null;
    }
  });
}

async function resolveTunnelOriginUrl(port) {
  for (const addr of ['127.0.0.1', '127.0.0.2']) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 2500);
    try {
      const res = await fetch(`http://${addr}:${port}/api/config`, { signal: ctrl.signal });
      if (res.ok) {
        const data = await res.json();
        if (data?.appName === 'XenMedia') return `http://${addr}:${port}`;
      }
    } catch {} finally {
      clearTimeout(t);
    }
  }
  return `http://127.0.0.2:${port}`;
}

function startTunnelWatchdog(port) {
  if (tunnelWatchdogTimer) clearInterval(tunnelWatchdogTimer);
  let consecutiveFailures = 0;
  tunnelWatchdogTimer = setInterval(async () => {
    if (isShuttingDown || !currentTunnelUrl) return;
    const urlToCheck = currentTunnelUrl;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 10000);
    try {
      const res = await fetch(`${urlToCheck}/api/config`, { cache: 'no-store', signal: ctrl.signal });
      const ok = res.ok && (await res.json())?.appName === 'XenMedia';
      if (ok) {
        consecutiveFailures = 0;
        if (lastSyncedTunnelUrl !== urlToCheck) {
          syncTunnelUrlToVercel(urlToCheck, 1);
        }
        return;
      }
    } catch {} finally {
      clearTimeout(t);
    }
    consecutiveFailures++;
    if (consecutiveFailures >= 3 && currentTunnelUrl === urlToCheck) {
      consecutiveFailures = 0;
      console.log('  [Tunnel] Health check failed 3 times. Restarting Cloudflare Tunnel...');
      if (tunnelProc && !tunnelProc.killed) {
        try {
          tunnelProc.kill();
        } catch {}
      } else {
        startAutoTunnel(port, 1);
      }
    }
  }, 60000);
}

async function startAutoTunnel(port, attempt = 1) {
  if (!AUTO_TUNNEL || isShuttingDown) return;
  if (tunnelRestartTimer) {
    clearTimeout(tunnelRestartTimer);
    tunnelRestartTimer = null;
  }
  const bin = findToolBinary('cloudflared');
  if (attempt === 1) {
    console.log('  Starting Cloudflare Tunnel (getting Online Server URL)...');
  } else {
    console.log(`  [Tunnel] Retrying Cloudflare Tunnel (attempt ${attempt})...`);
  }
  const originUrl = await resolveTunnelOriginUrl(port);
  if (isShuttingDown) return;
  try {
    tunnelProc = spawn(bin, ['tunnel', '--url', originUrl, '--no-autoupdate'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (err) {
    console.log(`  [Tunnel] Skipped (${err.message}). Local/LAN mode still active.\n`);
    return;
  }

  const activeProc = tunnelProc;
  let printed = false;
  let sawRateLimit = false;
  const handleChunk = (chunk) => {
    const text = chunk.toString('utf8');
    if (text.includes('429') || text.includes('Tunnelstore request failed')) sawRateLimit = true;
    const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
    if (m && !printed) {
      printed = true;
      currentTunnelUrl = m[0];
      console.log('\n**************************************************************');
      console.log('  ONLINE SERVER URL (auto-synced to https://xenmedia.vercel.app)');
      console.log(`  Server URL : ${currentTunnelUrl}`);
      console.log('**************************************************************\n');
      syncTunnelUrlToVercel(currentTunnelUrl, 1);
      startTunnelWatchdog(port);
    }
  };
  activeProc.stdout?.on('data', handleChunk);
  activeProc.stderr?.on('data', handleChunk);
  activeProc.on('error', () => {
    if (!printed) console.log('  [Tunnel] cloudflared not found. Local/LAN mode is active.\n');
  });
  activeProc.on('exit', (code) => {
    if (tunnelProc === activeProc) {
      tunnelProc = null;
      currentTunnelUrl = null;
    }
    if (isShuttingDown) return;
    const nextAttempt = printed ? 1 : attempt + 1;
    const waitSec = sawRateLimit ? 30 : printed ? 5 : Math.min(30, attempt * 5);
    console.log(`  [Tunnel] ${sawRateLimit ? 'Rate-limit (429)' : `Exited (${code})`}. Reconnecting in ${waitSec}s...`);
    tunnelRestartTimer = setTimeout(() => startAutoTunnel(port, nextAttempt), waitSec * 1000);
  });
}

function cleanupTunnel() {
  isShuttingDown = true;
  if (tunnelWatchdogTimer) {
    clearInterval(tunnelWatchdogTimer);
    tunnelWatchdogTimer = null;
  }
  if (tunnelRestartTimer) {
    clearTimeout(tunnelRestartTimer);
    tunnelRestartTimer = null;
  }
  if (tunnelProc && !tunnelProc.killed) {
    try {
      tunnelProc.kill();
    } catch {}
  }
}

function getNetworkAddresses() {
  const results = [];
  const ifaces = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const addr of addrs || []) {
      if (addr.family === 'IPv4' && !addr.internal) {
        results.push({ name, ip: addr.address });
      }
    }
  }
  return results;
}

if (require.main === module) {
  const server = app.listen(PORT, HOST, () => {
    console.log('\n==============================================================');
    console.log('  XenMedia — Offline Video Streaming & YouTube/M3U8 Server');
    console.log('==============================================================');
    console.log(`  Storage   : ${storage.DATA_DIR}`);
    console.log(`  Config    : ${storage.CONFIG_FILE}`);
    console.log(`  Admin PIN : Same as XenHwa (configured via config.json)`);
    console.log('--------------------------------------------------------------');
    console.log(`  Local     : http://localhost:${PORT}`);
    for (const n of getNetworkAddresses()) {
      const label = n.ip.startsWith('100.') ? 'Tailscale/VPN' : 'LAN';
      console.log(`  ${label.padEnd(9)} : http://${n.ip}:${PORT}  (${n.name})`);
    }
    console.log('--------------------------------------------------------------');
    console.log('  Keep this window open to run as server. Press Ctrl+C to stop.');
    console.log('==============================================================\n');
    startAutoTunnel(PORT);
    downloader
      .ensureMissingPosters()
      .then((res) => {
        if (res.created > 0) {
          console.log(`  [Posters] Generated ${res.created} missing poster(s) automatically.`);
          broadcastSse({ type: 'library_updated' });
        }
      })
      .catch(() => {});
  });

  server.on('error', (err) => {
    console.error('\n[ERROR] Cannot start XenMedia server:', err.message);
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${PORT} is already in use. Change "port" in ${storage.CONFIG_FILE}.`);
    }
    if (storage.isRunningAsSea()) {
      console.log('\nPress Enter to exit...');
      process.stdin.resume();
      process.stdin.once('data', () => process.exit(1));
    } else {
      process.exit(1);
    }
  });

  const gracefulStop = () => {
    cleanupTunnel();
    // Re-hide hidden video folders on disk before server exits
    try {
      storage.syncHiddenFoldersOnDisk(true);
    } catch {}
    browserSniffer.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', gracefulStop);
  process.on('SIGTERM', gracefulStop);
  process.on('exit', () => {
    cleanupTunnel();
    try {
      storage.syncHiddenFoldersOnDisk(true);
    } catch {}
  });
}

module.exports = { app };
