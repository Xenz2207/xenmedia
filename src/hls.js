const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { findToolBinary } = require('./tools');

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function buildHeaders(customHeaders = {}, fallbackUrl = '') {
  const out = {
    'User-Agent': DEFAULT_UA,
    Accept: '*/*',
    'Accept-Language': 'th-TH,th;q=0.9,en-US;q=0.8,en;q=0.7',
  };
  if (customHeaders && typeof customHeaders === 'object') {
    for (const [k, v] of Object.entries(customHeaders)) {
      if (!k || v === undefined || v === null || String(v).trim() === '') continue;
      out[k.trim()] = String(v).trim();
    }
  }
  if (!out.Referer && !out.referer && fallbackUrl) {
    try {
      const u = new URL(fallbackUrl);
      out.Referer = `${u.origin}/`;
    } catch {}
  }
  return out;
}

function resolveUrl(uri, baseUrl) {
  if (!uri) return '';
  try {
    return new URL(uri.trim(), baseUrl).href;
  } catch {
    return uri.trim();
  }
}

function parseAttributes(attrStr = '') {
  const attrs = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/gi;
  let m;
  while ((m = re.exec(attrStr)) !== null) {
    const key = m[1].toUpperCase();
    const val = m[3] !== undefined ? m[3] : m[2];
    attrs[key] = val;
  }
  return attrs;
}

async function fetchWithRetry(url, { headers = {}, binary = false, timeoutMs = 25000, retries = 3, signal } = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    if (signal?.aborted) throw new Error('ถูกยกเลิก');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const res = await fetch(url, {
        headers,
        redirect: 'follow',
        signal: controller.signal,
      });
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      if (binary) {
        const buf = Buffer.from(await res.arrayBuffer());
        return { buffer: buf, finalUrl: res.url, contentType: res.headers.get('content-type') || '' };
      }
      const text = await res.text();
      return { text, finalUrl: res.url, contentType: res.headers.get('content-type') || '' };
    } catch (err) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) throw new Error('ถูกยกเลิก');
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 450 * attempt));
      }
    }
  }
  throw lastErr;
}

/**
 * Parse an M3U8 playlist (Master or Media) into structured info (FetchV-style variant & audio/subtitle detection).
 */
function parseM3u8Text(text, baseUrl) {
  const lines = String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((l) => l.trim());

  const isMaster = lines.some((l) => l.startsWith('#EXT-X-STREAM-INF:'));
  const variants = [];
  const audioTracks = [];
  const subtitleTracks = [];
  const segments = [];

  let targetDuration = 0;
  let mediaSequence = 0;
  let hasEndList = false;
  let currentKey = null;
  let currentMap = null;
  let pendingDuration = 0;
  let pendingVariant = null;
  let pendingByteRange = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;

    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = parseFloat(line.split(':')[1]) || 0;
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = parseInt(line.split(':')[1], 10) || 0;
    } else if (line === '#EXT-X-ENDLIST') {
      hasEndList = true;
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
      const uri = attrs.URI ? resolveUrl(attrs.URI, baseUrl) : '';
      const entry = {
        type: attrs.TYPE || '',
        groupId: attrs['GROUP-ID'] || '',
        name: attrs.NAME || attrs.LANGUAGE || 'Track',
        language: attrs.LANGUAGE || '',
        default: attrs.DEFAULT === 'YES',
        uri,
      };
      if (attrs.TYPE === 'AUDIO' && uri) audioTracks.push(entry);
      else if (attrs.TYPE === 'SUBTITLES' && uri) subtitleTracks.push(entry);
    } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      const resStr = attrs.RESOLUTION || '';
      const [wStr, hStr] = resStr.split('x');
      const width = parseInt(wStr, 10) || 0;
      const height = parseInt(hStr, 10) || 0;
      const bandwidth = parseInt(attrs.BANDWIDTH || attrs['AVERAGE-BANDWIDTH'] || '0', 10) || 0;
      pendingVariant = {
        width,
        height,
        resolution: resStr || (height ? `${height}p` : ''),
        bandwidth,
        codecs: attrs.CODECS || '',
        audioGroup: attrs.AUDIO || '',
        frameRate: attrs['FRAME-RATE'] ? parseFloat(attrs['FRAME-RATE']) : null,
      };
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-KEY:'.length));
      const method = (attrs.METHOD || 'NONE').toUpperCase();
      if (method === 'NONE') {
        currentKey = null;
      } else {
        currentKey = {
          method,
          uri: attrs.URI ? resolveUrl(attrs.URI, baseUrl) : '',
          iv: attrs.IV || null,
        };
      }
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-MAP:'.length));
      if (attrs.URI) {
        currentMap = {
          uri: resolveUrl(attrs.URI, baseUrl),
          byteRange: attrs.BYTERANGE || null,
        };
      }
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingByteRange = line.slice('#EXT-X-BYTERANGE:'.length).trim();
    } else if (line.startsWith('#EXTINF:')) {
      const raw = line.slice('#EXTINF:'.length).split(',')[0];
      pendingDuration = parseFloat(raw) || 0;
    } else if (!line.startsWith('#')) {
      const absUrl = resolveUrl(line, baseUrl);
      if (pendingVariant) {
        variants.push({
          ...pendingVariant,
          url: absUrl,
          label:
            pendingVariant.height > 0
              ? `${pendingVariant.height}p${pendingVariant.bandwidth ? ` (${Math.round(pendingVariant.bandwidth / 1000)} kbps)` : ''}`
              : pendingVariant.bandwidth
              ? `${Math.round(pendingVariant.bandwidth / 1000)} kbps`
              : `Stream ${variants.length + 1}`,
        });
        pendingVariant = null;
      } else {
        segments.push({
          index: segments.length,
          sequence: mediaSequence + segments.length,
          url: absUrl,
          duration: pendingDuration,
          key: currentKey ? { ...currentKey } : null,
          map: currentMap ? { ...currentMap } : null,
          byteRange: pendingByteRange,
        });
        pendingDuration = 0;
        pendingByteRange = null;
      }
    }
  }

  variants.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));

  const totalDuration = segments.reduce((acc, s) => acc + (s.duration || 0), 0);
  const encrypted = segments.some((s) => s.key && s.key.method !== 'NONE');
  const encryptionMethod = encrypted ? segments.find((s) => s.key)?.key?.method : null;

  return {
    isMaster,
    baseUrl,
    variants,
    audioTracks,
    subtitleTracks,
    segments,
    segmentCount: segments.length,
    totalDuration: Math.round(totalDuration),
    targetDuration,
    isLive: !isMaster && segments.length > 0 && !hasEndList,
    encrypted,
    encryptionMethod,
  };
}

async function analyzeM3u8(url, customHeaders = {}) {
  const headers = buildHeaders(customHeaders, url);
  const { text, finalUrl } = await fetchWithRetry(url, { headers, timeoutMs: 20000, retries: 2 });
  if (!text.includes('#EXTM3U')) {
    throw new Error('ลิงก์นี้ไม่ใช่ไฟล์ M3U8/HLS Playlist ที่ถูกต้อง (ไม่พบ #EXTM3U)');
  }
  const parsed = parseM3u8Text(text, finalUrl);

  // If Master playlist, inspect highest-quality variant to estimate duration & segment count
  if (parsed.isMaster && parsed.variants.length > 0) {
    try {
      const top = parsed.variants[0];
      const subRes = await fetchWithRetry(top.url, { headers, timeoutMs: 15000, retries: 1 });
      const subParsed = parseM3u8Text(subRes.text, subRes.finalUrl);
      parsed.totalDuration = subParsed.totalDuration;
      parsed.segmentCount = subParsed.segmentCount;
      parsed.isLive = subParsed.isLive;
      parsed.encrypted = subParsed.encrypted;
      parsed.encryptionMethod = subParsed.encryptionMethod;
    } catch {}
  }

  return {
    ...parsed,
    finalUrl,
  };
}

function parseIvBuffer(ivHex, sequenceNumber) {
  if (ivHex) {
    const clean = ivHex.replace(/^0x/i, '').padStart(32, '0');
    return Buffer.from(clean, 'hex');
  }
  const buf = Buffer.alloc(16);
  buf.writeUInt32BE(Math.floor(sequenceNumber / 0x100000000), 8);
  buf.writeUInt32BE(sequenceNumber >>> 0, 12);
  return buf;
}

function runFfmpeg(args, { onStderr, signal } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(findToolBinary('ffmpeg'), args, { windowsHide: true });
    let stderrTail = '';
    const onAbort = () => {
      try {
        proc.kill('SIGTERM');
      } catch {}
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    proc.stderr?.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      stderrTail = (stderrTail + s).slice(-2500);
      onStderr?.(s);
    });
    proc.on('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    proc.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) return reject(new Error('ถูกยกเลิก'));
      if (code === 0) return resolve();
      reject(new Error(`ffmpeg exited with code ${code}: ${stderrTail.slice(-300)}`));
    });
  });
}

/**
 * FetchV-style concurrent HLS segment downloader with AES-128 decryption, retry,
 * separate audio track support, and FFmpeg faststart MP4 remux.
 */
async function downloadM3u8ToMp4({
  m3u8Url,
  variantUrl = null,
  audioUrl = null,
  headers: customHeaders = {},
  outputMp4Path,
  workDir,
  concurrency = 4,
  signal,
  onProgress,
}) {
  const headers = buildHeaders(customHeaders, m3u8Url);
  fs.mkdirSync(workDir, { recursive: true });
  const segDir = path.join(workDir, 'segs');
  fs.mkdirSync(segDir, { recursive: true });

  const targetPlaylistUrl = variantUrl || m3u8Url;
  onProgress?.({ stage: 'กำลังดึงรายการ M3U8 Playlist...', percent: 1 });

  let { text, finalUrl } = await fetchWithRetry(targetPlaylistUrl, { headers, timeoutMs: 25000, retries: 3, signal });
  let parsed = parseM3u8Text(text, finalUrl);

  // Auto-select highest variant if a master playlist was passed directly
  if (parsed.isMaster) {
    if (parsed.variants.length === 0) throw new Error('Master M3U8 ไม่มี stream variant');
    const chosen = parsed.variants[0];
    if (!audioUrl && chosen.audioGroup) {
      const matchedAudio =
        parsed.audioTracks.find((a) => a.groupId === chosen.audioGroup && a.default) ||
        parsed.audioTracks.find((a) => a.groupId === chosen.audioGroup);
      if (matchedAudio?.uri) audioUrl = matchedAudio.uri;
    }
    const sub = await fetchWithRetry(chosen.url, { headers, timeoutMs: 25000, retries: 3, signal });
    parsed = parseM3u8Text(sub.text, sub.finalUrl);
  }

  if (parsed.segments.length === 0) {
    throw new Error('ไม่พบ segment วิดีโอในไฟล์ M3U8 นี้');
  }

  // Check for unsupported DRM (SAMPLE-AES / Widevine)
  if (parsed.encryptionMethod && parsed.encryptionMethod !== 'AES-128') {
    throw new Error(`สตรีมนี้เข้ารหัสแบบ ${parsed.encryptionMethod} (DRM) ซึ่งไม่รองรับการถอดรหัสโดยตรง`);
  }

  const downloadTrackSegments = async (trackParsed, trackDir, labelPrefix) => {
    fs.mkdirSync(trackDir, { recursive: true });
    const keyCache = new Map();
    const mapCache = new Map();
    const total = trackParsed.segments.length;
    const files = new Array(total);
    let done = 0;
    let failed = 0;
    let totalBytes = 0;
    let nextIdx = 0;
    const startMs = Date.now();
    let hasInitMap = false;

    const getKeyBuffer = async (keyUri) => {
      if (keyCache.has(keyUri)) return keyCache.get(keyUri);
      const { buffer } = await fetchWithRetry(keyUri, { headers, binary: true, timeoutMs: 20000, retries: 3, signal });
      keyCache.set(keyUri, buffer);
      return buffer;
    };

    const getInitMap = async (mapObj) => {
      const cacheKey = `${mapObj.uri}|${mapObj.byteRange || ''}`;
      if (mapCache.has(cacheKey)) return mapCache.get(cacheKey);
      const reqHeaders = { ...headers };
      if (mapObj.byteRange) {
        const [lenStr, offStr] = mapObj.byteRange.split('@');
        const len = parseInt(lenStr, 10);
        const off = parseInt(offStr || '0', 10);
        if (Number.isFinite(len) && Number.isFinite(off)) {
          reqHeaders.Range = `bytes=${off}-${off + len - 1}`;
        }
      }
      const { buffer } = await fetchWithRetry(mapObj.uri, {
        headers: reqHeaders,
        binary: true,
        timeoutMs: 25000,
        retries: 3,
        signal,
      });
      mapCache.set(cacheKey, buffer);
      return buffer;
    };

    const worker = async () => {
      while (nextIdx < total) {
        if (signal?.aborted) return;
        const idx = nextIdx++;
        const seg = trackParsed.segments[idx];
        const segHeaders = { ...headers };
        if (seg.byteRange) {
          const [lenStr, offStr] = seg.byteRange.split('@');
          const len = parseInt(lenStr, 10);
          const off = parseInt(offStr || '0', 10);
          if (Number.isFinite(len) && Number.isFinite(off)) {
            segHeaders.Range = `bytes=${off}-${off + len - 1}`;
          }
        }

        try {
          const { buffer: rawBuf } = await fetchWithRetry(seg.url, {
            headers: segHeaders,
            binary: true,
            timeoutMs: 30000,
            retries: 3,
            signal,
          });
          let dataBuf = rawBuf;

          // AES-128 CBC decryption
          if (seg.key && seg.key.method === 'AES-128' && seg.key.uri) {
            const keyBuf = await getKeyBuffer(seg.key.uri);
            const ivBuf = parseIvBuffer(seg.key.iv, seg.sequence);
            const decipher = crypto.createDecipheriv('aes-128-cbc', keyBuf, ivBuf);
            dataBuf = Buffer.concat([decipher.update(dataBuf), decipher.final()]);
          }

          // Strip PNG/JPEG/GIF fake header disguise if present on TS streams (common anti-leech trick on HLS sites)
          if (!seg.map && dataBuf.length > 188 && dataBuf[0] !== 0x47) {
            const syncIdx = dataBuf.indexOf(0x47);
            if (syncIdx > 0 && syncIdx < 1024 && dataBuf[syncIdx + 188] === 0x47) {
              dataBuf = dataBuf.subarray(syncIdx);
            }
          }

          const ext = seg.map ? '.m4s' : '.ts';
          const outFile = path.join(trackDir, `${String(idx).padStart(6, '0')}${ext}`);
          fs.writeFileSync(outFile, dataBuf);
          files[idx] = outFile;
          if (seg.map) {
            hasInitMap = true;
            await getInitMap(seg.map);
          }
          totalBytes += dataBuf.length;
        } catch {
          failed++;
          files[idx] = null;
        }

        done++;
        const elapsedSec = Math.max(0.2, (Date.now() - startMs) / 1000);
        const speedBps = Math.round(totalBytes / elapsedSec);
        const pct = Math.min(92, Math.round((done / total) * 90));
        onProgress?.({
          stage: `${labelPrefix} ${done}/${total} ชิ้น${failed ? ` (พลาด ${failed})` : ''}`,
          percent: pct,
          segmentsDone: done,
          segmentsTotal: total,
          downloadedBytes: totalBytes,
          speedBps,
        });
      }
    };

    const threads = Math.min(Math.max(1, Number(concurrency) || 4), total);
    await Promise.all(Array.from({ length: threads }, () => worker()));

    if (signal?.aborted) throw new Error('ถูกยกเลิก');
    const validFiles = files.filter(Boolean);
    if (validFiles.length === 0) throw new Error('ดาวน์โหลด segment ไม่สำเร็จเลย (อาจต้องใส่ Referer หรือ Cookie)');

    // Assemble track into single binary file (fast byte concat for TS or init+m4s for fMP4)
    const combinedPath = path.join(workDir, hasInitMap ? `${labelPrefix}-combined.mp4` : `${labelPrefix}-combined.ts`);
    const ws = fs.createWriteStream(combinedPath);
    if (hasInitMap) {
      const firstInit = Array.from(mapCache.values())[0];
      if (firstInit) ws.write(firstInit);
    }
    for (const f of validFiles) {
      ws.write(fs.readFileSync(f));
    }
    await new Promise((resolve, reject) => {
      ws.on('finish', resolve);
      ws.on('error', reject);
      ws.end();
    });

    return { combinedPath, totalBytes, downloadedCount: validFiles.length, failedCount: failed };
  };

  const videoTrack = await downloadTrackSegments(parsed, segDir, 'วิดีโอ');

  let audioTrack = null;
  if (audioUrl) {
    try {
      const aRes = await fetchWithRetry(audioUrl, { headers, timeoutMs: 25000, retries: 2, signal });
      const aParsed = parseM3u8Text(aRes.text, aRes.finalUrl);
      if (aParsed.segments.length > 0) {
        audioTrack = await downloadTrackSegments(aParsed, path.join(workDir, 'audio-segs'), 'เสียง');
      }
    } catch {
      // Proceed with video track only if separate audio fails
    }
  }

  onProgress?.({
    stage: 'กำลังรวมไฟล์เป็น MP4 (FFmpeg)...',
    percent: 95,
    downloadedBytes: videoTrack.totalBytes + (audioTrack?.totalBytes || 0),
  });

  const ffArgs = ['-y', '-i', videoTrack.combinedPath];
  if (audioTrack) {
    ffArgs.push('-i', audioTrack.combinedPath, '-map', '0:v:0', '-map', '1:a:0');
  }
  ffArgs.push('-c', 'copy', '-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart', outputMp4Path);

  try {
    await runFfmpeg(ffArgs, { signal });
  } catch {
    // Fallback without aac_adtstoasc (needed when input is fMP4/Opus/MP3 or has no audio)
    const fallbackArgs = ['-y', '-i', videoTrack.combinedPath];
    if (audioTrack) {
      fallbackArgs.push('-i', audioTrack.combinedPath, '-map', '0:v:0', '-map', '1:a:0');
    }
    fallbackArgs.push('-c', 'copy', '-movflags', '+faststart', outputMp4Path);
    await runFfmpeg(fallbackArgs, { signal });
  }

  return {
    outputPath: outputMp4Path,
    duration: parsed.totalDuration,
    segmentsDownloaded: videoTrack.downloadedCount,
    segmentsFailed: videoTrack.failedCount,
  };
}

module.exports = {
  DEFAULT_UA,
  buildHeaders,
  parseM3u8Text,
  analyzeM3u8,
  downloadM3u8ToMp4,
  runFfmpeg,
};
