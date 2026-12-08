const { spawn } = require('child_process');
const path = require('path');
const { analyzeM3u8, buildHeaders } = require('./hls');
const storage = require('./storage');
const { findToolBinary, getYtDlpExtraArgs } = require('./tools');

const YOUTUBE_HOST_RE = /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i;
const M3U8_URL_RE = /\.m3u8(\?|$|#)/i;
const DIRECT_VIDEO_RE = /\.(mp4|webm|mkv|mov|m4v|mp3|m4a)(\?|$|#)/i;

function isYouTubeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return YOUTUBE_HOST_RE.test(u.hostname);
  } catch {
    return false;
  }
}

function isM3u8Url(rawUrl) {
  return M3U8_URL_RE.test(String(rawUrl || ''));
}

function isDirectMediaUrl(rawUrl) {
  return DIRECT_VIDEO_RE.test(String(rawUrl || ''));
}

function runYtDlpJson(url, headers = {}, extraArgs = []) {
  return new Promise((resolve, reject) => {
    const args = ['--dump-single-json', '--no-warnings', '--skip-download', ...getYtDlpExtraArgs(), ...extraArgs];
    for (const [k, v] of Object.entries(headers || {})) {
      if (k && v) args.push('--add-header', `${k}:${v}`);
    }
    args.push(url);

    const proc = spawn(findToolBinary('yt-dlp'), args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGTERM');
      } catch {}
      reject(new Error('หมดเวลาการวิเคราะห์ลิงก์ (yt-dlp timeout)'));
    }, 45000);

    proc.stdout.on('data', (d) => (stdout += d.toString('utf8')));
    proc.stderr.on('data', (d) => (stderr += d.toString('utf8')));
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`ไม่พบโปรแกรม yt-dlp หรือรันไม่สำเร็จ: ${err.message}`));
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const cleanErr = stderr.trim().split('\n').filter(Boolean).slice(-2).join(' | ');
        return reject(new Error(cleanErr || `yt-dlp exit code ${code}`));
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (err) {
        reject(new Error(`ไม่สามารถอ่านข้อมูล JSON จาก yt-dlp ได้: ${err.message}`));
      }
    });
  });
}

function deriveTitleFromUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const segs = u.pathname.split('/').filter(Boolean);
    const last = decodeURIComponent(segs[segs.length - 1] || '');
    const stripped = last.replace(/\.(m3u8|mp4|webm|mkv|mov|mpd|ts)$/i, '');
    if (stripped && !/^(index|master|playlist|chunklist|manifest|video|stream)$/i.test(stripped)) {
      return stripped.replace(/[-_]+/g, ' ').trim();
    }
    if (segs.length >= 2) {
      const parent = decodeURIComponent(segs[segs.length - 2]).replace(/[-_]+/g, ' ').trim();
      if (parent && parent.length > 2) return `${parent} (${u.hostname})`;
    }
    return `Stream from ${u.hostname}`;
  } catch {
    return 'Untitled Video';
  }
}

function buildYouTubeQualities(info) {
  const heights = new Set();
  const sizeByHeight = new Map();
  let bestAudioSize = 0;

  if (Array.isArray(info.formats)) {
    for (const f of info.formats) {
      if (f.vcodec === 'none' && f.acodec && f.acodec !== 'none') {
        const sz = f.filesize || f.filesize_approx || 0;
        if (sz > bestAudioSize) bestAudioSize = sz;
      }
      if (f.height && f.vcodec && f.vcodec !== 'none') {
        const h = Number(f.height);
        if (h >= 144) {
          heights.add(h);
          const sz = f.filesize || f.filesize_approx || 0;
          if (sz > (sizeByHeight.get(h) || 0)) sizeByHeight.set(h, sz);
        }
      }
    }
  }

  const standard = [2160, 1440, 1080, 720, 480, 360];
  const available = heights.size > 0 ? Array.from(heights).sort((a, b) => b - a) : standard;
  const filtered = available.filter((h) => [2160, 1440, 1080, 720, 480, 360, 240].includes(h));
  const finalHeights = filtered.length > 0 ? filtered : available.slice(0, 6);

  const qualities = [
    {
      id: 'best',
      label: finalHeights[0] ? `สูงสุด (${finalHeights[0]}p)` : 'สูงสุด (Best)',
      height: finalHeights[0] || 0,
      audioOnly: false,
    },
  ];

  for (const h of finalHeights) {
    const tag = h >= 2160 ? '4K' : h >= 1440 ? '2K' : h >= 1080 ? 'Full HD' : h >= 720 ? 'HD' : '';
    const estBytes = (sizeByHeight.get(h) || 0) + bestAudioSize;
    qualities.push({
      id: String(h),
      label: tag ? `${h}p ${tag}` : `${h}p`,
      height: h,
      estimatedBytes: estBytes > 0 ? estBytes : null,
      audioOnly: false,
    });
  }

  qualities.push({
    id: 'audio',
    label: 'เสียงอย่างเดียว (MP3)',
    height: 0,
    estimatedBytes: bestAudioSize > 0 ? bestAudioSize : null,
    audioOnly: true,
  });

  return qualities;
}

async function analyzeYouTube(url, customTitle = '') {
  const isPlaylistUrl = /[?&]list=/i.test(url) && !/[?&]v=/i.test(url);
  const extraArgs = isPlaylistUrl ? ['--flat-playlist'] : ['--no-playlist'];
  const info = await runYtDlpJson(url, {}, extraArgs);
  const u = new URL(url);

  if (info._type === 'playlist' && Array.isArray(info.entries) && info.entries.length > 0) {
    const episodes = info.entries
      .filter((e) => e && (e.url || e.id))
      .map((e, idx) => {
        const vidId = e.id || '';
        const epUrl = e.url && /^https?:\/\//i.test(e.url) ? e.url : `https://www.youtube.com/watch?v=${vidId}`;
        const thumb =
          (Array.isArray(e.thumbnails) && e.thumbnails[e.thumbnails.length - 1]?.url) ||
          (vidId ? `https://i.ytimg.com/vi/${vidId}/hqdefault.jpg` : '');
        return {
          id: vidId || `ep-${idx + 1}`,
          index: idx + 1,
          title: e.title || `ตอนที่ ${idx + 1}`,
          duration: Number(e.duration) || 0,
          sourceUrl: epUrl,
          thumbUrl: thumb,
          downloaded: false,
        };
      });

    const title = customTitle || info.title || 'YouTube Playlist';
    const matched = storage.findMatchingVideo({ sourceUrl: url, sourceId: info.id || '', title });
    const downloadedIds = new Set((matched?.episodes || []).filter((e) => e.downloaded).map((e) => String(e.id)));

    const mergedEpisodes = episodes.map((ep) => ({
      ...ep,
      downloaded: downloadedIds.has(String(ep.id)),
    }));

    return {
      sourceType: 'youtube',
      isPlaylist: true,
      sourceId: info.id || '',
      sourceUrl: url,
      sourceHost: u.host,
      slug: matched ? matched.slug : storage.sanitizeSlug(title),
      title,
      description: info.description || '',
      channel: info.uploader || info.channel || '',
      posterUrl:
        info.thumbnail ||
        (Array.isArray(info.thumbnails) && info.thumbnails[info.thumbnails.length - 1]?.url) ||
        mergedEpisodes[0]?.thumbUrl ||
        '',
      duration: mergedEpisodes.reduce((a, b) => a + (b.duration || 0), 0),
      resolution: '',
      qualities: [
        { id: 'best', label: 'สูงสุด (Best)', height: 0, audioOnly: false },
        { id: '1080', label: '1080p Full HD', height: 1080, audioOnly: false },
        { id: '720', label: '720p HD', height: 720, audioOnly: false },
        { id: '480', label: '480p', height: 480, audioOnly: false },
        { id: 'audio', label: 'เสียงอย่างเดียว (MP3)', height: 0, audioOnly: true },
      ],
      episodes: mergedEpisodes,
      alreadyInLibrary: Boolean(matched),
      matchedSlug: matched?.slug || null,
    };
  }

  // Single YouTube Video
  const title = customTitle || info.title || 'YouTube Video';
  const matched = storage.findMatchingVideo({ sourceUrl: info.webpage_url || url, sourceId: info.id || '', title });
  const qualities = buildYouTubeQualities(info);
  const topHeight = qualities.find((q) => q.height > 0)?.height || info.height || 0;

  return {
    sourceType: 'youtube',
    isPlaylist: false,
    sourceId: info.id || '',
    sourceUrl: info.webpage_url || url,
    sourceHost: u.host,
    slug: matched ? matched.slug : storage.sanitizeSlug(title),
    title,
    description: info.description || '',
    channel: info.uploader || info.channel || '',
    category: Array.isArray(info.categories) && info.categories[0] ? info.categories[0] : 'YouTube',
    tags: Array.isArray(info.tags) ? info.tags.slice(0, 10) : [],
    posterUrl:
      info.thumbnail || (info.id ? `https://i.ytimg.com/vi/${info.id}/maxresdefault.jpg` : ''),
    duration: Number(info.duration) || 0,
    resolution: topHeight ? `${topHeight}p` : '',
    viewCount: Number(info.view_count) || 0,
    uploadDate: info.upload_date || '',
    qualities,
    episodes: [],
    alreadyInLibrary: Boolean(matched),
    matchedSlug: matched?.slug || null,
  };
}

async function analyzeHlsStream(url, customHeaders = {}, customTitle = '', customPoster = '') {
  const parsed = await analyzeM3u8(url, customHeaders);
  const u = new URL(parsed.finalUrl || url);
  const title = customTitle || deriveTitleFromUrl(parsed.finalUrl || url);
  const matched = storage.findMatchingVideo({ sourceUrl: url, title });

  let qualities = [];
  if (parsed.isMaster && parsed.variants.length > 0) {
    qualities = parsed.variants.map((v, i) => ({
      id: v.url,
      variantUrl: v.url,
      label: v.label,
      height: v.height,
      width: v.width,
      bandwidth: v.bandwidth,
      codecs: v.codecs,
      audioGroup: v.audioGroup,
      isDefault: i === 0,
    }));
  } else {
    qualities = [
      {
        id: parsed.finalUrl || url,
        variantUrl: parsed.finalUrl || url,
        label: parsed.isLive ? 'Live HLS Stream' : `HLS Stream (${parsed.segmentCount} segments)`,
        height: 0,
        isDefault: true,
      },
    ];
  }

  const topHeight = parsed.variants[0]?.height || 0;

  return {
    sourceType: 'hls',
    isPlaylist: false,
    sourceId: '',
    sourceUrl: parsed.finalUrl || url,
    sourceHost: u.host,
    slug: matched ? matched.slug : storage.sanitizeSlug(title),
    title,
    description: parsed.encrypted
      ? `HLS M3U8 Stream (${parsed.encryptionMethod}) • ${parsed.segmentCount} segments`
      : `HLS M3U8 Stream • ${parsed.segmentCount || parsed.variants.length} ${parsed.segmentCount ? 'segments' : 'qualities'}`,
    channel: u.host,
    category: 'HLS / M3U8',
    tags: ['m3u8', 'hls'],
    posterUrl: customPoster || '',
    duration: parsed.totalDuration || 0,
    resolution: topHeight ? `${topHeight}p` : '',
    isMaster: parsed.isMaster,
    isLive: parsed.isLive,
    segmentCount: parsed.segmentCount,
    encrypted: parsed.encrypted,
    encryptionMethod: parsed.encryptionMethod,
    qualities,
    audioTracks: parsed.audioTracks || [],
    subtitleTracks: parsed.subtitleTracks || [],
    headers: customHeaders || {},
    episodes: [],
    alreadyInLibrary: Boolean(matched),
    matchedSlug: matched?.slug || null,
  };
}

async function analyzeDirectMedia(url, customHeaders = {}, customTitle = '', customPoster = '') {
  const u = new URL(url);
  const headers = buildHeaders(customHeaders, url);
  let sizeBytes = 0;
  let contentType = '';
  try {
    const res = await fetch(url, { method: 'HEAD', headers, redirect: 'follow' });
    sizeBytes = parseInt(res.headers.get('content-length') || '0', 10) || 0;
    contentType = res.headers.get('content-type') || '';
  } catch {}

  const title = customTitle || deriveTitleFromUrl(url);
  const matched = storage.findMatchingVideo({ sourceUrl: url, title });
  const ext = path.extname(u.pathname).toLowerCase() || '.mp4';

  return {
    sourceType: 'direct',
    isPlaylist: false,
    sourceId: '',
    sourceUrl: url,
    sourceHost: u.host,
    slug: matched ? matched.slug : storage.sanitizeSlug(title),
    title,
    description: `Direct Media (${ext.replace('.', '').toUpperCase()})`,
    channel: u.host,
    category: 'Direct Video',
    tags: [ext.replace('.', '')],
    posterUrl: customPoster || '',
    duration: 0,
    resolution: '',
    estimatedBytes: sizeBytes || null,
    contentType,
    qualities: [
      {
        id: 'direct',
        label: sizeBytes ? `ไฟล์ต้นฉบับ (${(sizeBytes / 1024 / 1024).toFixed(1)} MB)` : 'ไฟล์ต้นฉบับ',
        height: 0,
        estimatedBytes: sizeBytes || null,
      },
    ],
    headers: customHeaders || {},
    episodes: [],
    alreadyInLibrary: Boolean(matched),
    matchedSlug: matched?.slug || null,
  };
}

async function sniffWebPageForStreams(url, customHeaders = {}) {
  const headers = buildHeaders(customHeaders, url);
  const res = await fetch(url, { headers, redirect: 'follow' });
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const text = await res.text();

  // If the URL itself actually returned an M3U8 playlist despite not ending with .m3u8
  if (contentType.includes('mpegurl') || text.trimStart().startsWith('#EXTM3U')) {
    return { isDirectM3u8: true, finalUrl: res.url };
  }

  const found = [];
  const seen = new Set();
  const add = (raw, type) => {
    const cleaned = String(raw || '')
      .replace(/\\\//g, '/')
      .replace(/\\u0026/g, '&')
      .replace(/&amp;/g, '&')
      .trim();
    if (!cleaned) return;
    try {
      const abs = new URL(cleaned, res.url).href;
      if (!seen.has(abs)) {
        seen.add(abs);
        found.push({ url: abs, type });
      }
    } catch {}
  };

  const m3u8Matches = text.match(/https?:\\?\/\\?\/[^"'\s<>\\]+\.m3u8(?:\?[^"'\s<>\\]*)?/gi) || [];
  for (const m of m3u8Matches) add(m, 'hls');

  const mp4Matches = text.match(/https?:\\?\/\\?\/[^"'\s<>\\]+\.(?:mp4|webm)(?:\?[^"'\s<>\\]*)?/gi) || [];
  for (const m of mp4Matches) add(m, 'direct');

  const titleMatch = text.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const ogPosterMatch = text.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i);

  return {
    isDirectM3u8: false,
    pageTitle: titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '',
    posterUrl: ogPosterMatch ? ogPosterMatch[1] : '',
    streams: found,
    finalUrl: res.url,
  };
}

async function analyzeUrl({ url, headers = {}, title = '', posterUrl = '' }) {
  const cleanUrl = String(url || '').trim();
  if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) {
    throw new Error('กรุณาใส่ลิงก์ URL ที่ถูกต้อง (ขึ้นต้นด้วย http:// หรือ https://)');
  }

  // 1. YouTube
  if (isYouTubeUrl(cleanUrl)) {
    return analyzeYouTube(cleanUrl, title);
  }

  // 2. Explicit M3U8 URL
  if (isM3u8Url(cleanUrl)) {
    return analyzeHlsStream(cleanUrl, headers, title, posterUrl);
  }

  // 3. Direct MP4/WebM/MKV
  if (isDirectMediaUrl(cleanUrl)) {
    return analyzeDirectMedia(cleanUrl, headers, title, posterUrl);
  }

  // 4. Sniff response first to detect extensionless .m3u8 URLs or embedded streams
  let sniffed = null;
  try {
    sniffed = await sniffWebPageForStreams(cleanUrl, headers);
    if (sniffed.isDirectM3u8) {
      return analyzeHlsStream(sniffed.finalUrl || cleanUrl, headers, title, posterUrl);
    }
  } catch {}

  // 5. Try yt-dlp generic extractor (handles Vimeo, Twitch, Facebook, TikTok, Bilibili, MPD, etc.)
  try {
    const info = await runYtDlpJson(cleanUrl, headers, ['--no-playlist']);
    const u = new URL(cleanUrl);
    const resolvedTitle = title || info.title || sniffed?.pageTitle || deriveTitleFromUrl(cleanUrl);
    const matched = storage.findMatchingVideo({ sourceUrl: info.webpage_url || cleanUrl, sourceId: info.id || '', title: resolvedTitle });
    const qualities = buildYouTubeQualities(info);
    return {
      sourceType: info.protocol === 'm3u8' || info.protocol === 'm3u8_native' ? 'hls' : 'youtube',
      extractor: info.extractor || 'yt-dlp',
      isPlaylist: false,
      sourceId: info.id || '',
      sourceUrl: cleanUrl,
      sourceHost: u.host,
      slug: matched ? matched.slug : storage.sanitizeSlug(resolvedTitle),
      title: resolvedTitle,
      description: info.description || '',
      channel: info.uploader || u.host,
      category: info.extractor || 'Web Video',
      tags: Array.isArray(info.tags) ? info.tags.slice(0, 8) : [],
      posterUrl: posterUrl || info.thumbnail || sniffed?.posterUrl || '',
      duration: Number(info.duration) || 0,
      resolution: info.height ? `${info.height}p` : '',
      qualities,
      headers,
      episodes: [],
      alreadyInLibrary: Boolean(matched),
      matchedSlug: matched?.slug || null,
    };
  } catch (ytErr) {
    // 6. If HTML sniffing found embedded m3u8/mp4 URLs, auto-analyze the first HLS or return stream candidates!
    if (sniffed && sniffed.streams && sniffed.streams.length > 0) {
      const mergedHeaders = { Referer: cleanUrl, ...headers };
      const firstHls = sniffed.streams.find((s) => s.type === 'hls');
      const primary = firstHls || sniffed.streams[0];
      const result =
        primary.type === 'hls'
          ? await analyzeHlsStream(primary.url, mergedHeaders, title || sniffed.pageTitle, posterUrl || sniffed.posterUrl)
          : await analyzeDirectMedia(primary.url, mergedHeaders, title || sniffed.pageTitle, posterUrl || sniffed.posterUrl);
      result.detectedStreams = sniffed.streams;
      result.pageUrl = cleanUrl;
      return result;
    }
    throw new Error(
      `ไม่พบวิดีโอหรือลิงก์ M3U8 ในหน้านี้ (${ytErr.message}) — ลองใช้ Extension จับลิงก์ M3U8 จากแท็บที่กำลังเล่นแล้วส่งเข้ามาได้เลย`
    );
  }
}

module.exports = {
  analyzeUrl,
  isYouTubeUrl,
  isM3u8Url,
  isDirectMediaUrl,
};
