const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

function isRunningAsSea() {
  try {
    const sea = require('node:sea');
    return typeof sea.isSea === 'function' && sea.isSea();
  } catch {
    return false;
  }
}

function resolveDefaultDataDir() {
  if (process.env.XENMEDIA_DATA_DIR) return process.env.XENMEDIA_DATA_DIR;
  if (isRunningAsSea()) return path.dirname(process.execPath);
  if (fs.existsSync('D:\\')) return 'D:\\xenmediasort';
  return path.join(__dirname, '..', 'data');
}

const DATA_DIR = resolveDefaultDataDir();
const LIBRARY_FILE = path.join(DATA_DIR, 'library.json');
const PROGRESS_FILE = path.join(DATA_DIR, 'progress.json');
const HIDDEN_PROGRESS_FILE = path.join(DATA_DIR, '.vault-progress.json');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

let diskHiddenVaultLocked = true;

function setWinFileVisibility(targetPath, hide) {
  if (process.platform !== 'win32' || !targetPath || !fs.existsSync(targetPath)) return;
  const flags = hide ? ['+H', '+S'] : ['-H', '-S'];
  try {
    const stat = fs.statSync(targetPath);
    spawnSync('attrib', [...flags, targetPath], { windowsHide: true, timeout: 5000 });
    if (stat.isDirectory()) {
      spawnSync('attrib', [...flags, path.join(targetPath, '*'), '/S', '/D'], {
        windowsHide: true,
        timeout: 8000,
      });
    }
  } catch {}
}

function isDiskHiddenVaultLocked() {
  return diskHiddenVaultLocked;
}

function syncHiddenFoldersOnDisk(lock = true) {
  diskHiddenVaultLocked = Boolean(lock);
  ensureDataDir();
  const entries = fs.readdirSync(DATA_DIR, { withFileTypes: true }).filter((d) => d.isDirectory());
  let hiddenFolderCount = 0;
  for (const entry of entries) {
    const dir = path.join(DATA_DIR, entry.name);
    const metaPath = path.join(dir, 'video.json');
    if (!fs.existsSync(metaPath)) continue;
    const meta = readJsonSafe(metaPath);
    if (meta && meta.hidden) {
      hiddenFolderCount++;
      setWinFileVisibility(dir, diskHiddenVaultLocked);
    }
  }
  if (fs.existsSync(HIDDEN_PROGRESS_FILE)) {
    setWinFileVisibility(HIDDEN_PROGRESS_FILE, diskHiddenVaultLocked);
  }
  return { locked: diskHiddenVaultLocked, hiddenFolderCount };
}

const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.webm', '.mov', '.m4v', '.ts']);
const AUDIO_EXTS = new Set(['.mp3', '.m4a', '.aac', '.opus', '.wav', '.flac']);
const MEDIA_EXTS = new Set([...VIDEO_EXTS, ...AUDIO_EXTS]);
const IMAGE_EXTS = new Set(['.webp', '.jpg', '.jpeg', '.png', '.avif', '.gif']);

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function ensureDataDir() {
  ensureDir(DATA_DIR);
}

function sanitizeSlug(input, fallback = 'video') {
  if (!input) return fallback;
  let s = String(input)
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '');
  if (!s) s = fallback;
  return s.slice(0, 80);
}

function makeUniqueSlug(baseInput, existingSlug = null) {
  const base = sanitizeSlug(baseInput, 'video');
  if (existingSlug && sanitizeSlug(existingSlug) === base) return base;
  ensureDataDir();
  if (!fs.existsSync(path.join(DATA_DIR, base, 'video.json'))) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base.slice(0, 72)}-${i}`;
    if (!fs.existsSync(path.join(DATA_DIR, candidate, 'video.json'))) return candidate;
  }
  return `${base.slice(0, 64)}-${Date.now().toString(36)}`;
}

function safeResolveInDataDir(...parts) {
  const base = path.resolve(DATA_DIR);
  const target = path.resolve(base, ...parts);
  if (target !== base && !target.startsWith(base + path.sep)) {
    throw new Error('Invalid path outside storage directory');
  }
  return target;
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data, { keepHidden = false } = {}) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  if (process.platform === 'win32' && fs.existsSync(filePath)) {
    // Clear +H/+S before rename so Windows never throws EPERM when replacing hidden files
    setWinFileVisibility(filePath, false);
  }
  fs.renameSync(tmpPath, filePath);
  if (keepHidden && diskHiddenVaultLocked) {
    setWinFileVisibility(filePath, true);
  }
}

function getVideoDir(slug) {
  return safeResolveInDataDir(sanitizeSlug(slug));
}

function getEpisodesDir(slug) {
  return path.join(getVideoDir(slug), 'episodes');
}

function findLocalPoster(dir, preferred = null) {
  if (!fs.existsSync(dir)) return null;
  if (preferred && fs.existsSync(path.join(dir, preferred))) return preferred;
  const found = fs.readdirSync(dir).find((f) => /^(poster|thumb|cover)\.(webp|jpg|jpeg|png|avif|gif)$/i.test(f));
  return found || null;
}

function isTempDownloadFile(name) {
  return /\.(f\d+\.[a-z0-9]+|part|ytdl|tmp)$/i.test(name) || /\.temp\.[a-z0-9]+$/i.test(name);
}

function findLocalMediaFile(dir, preferred = null) {
  if (!fs.existsSync(dir)) return null;
  if (preferred && !isTempDownloadFile(preferred) && fs.existsSync(path.join(dir, preferred))) return preferred;
  const files = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile() && !isTempDownloadFile(d.name) && MEDIA_EXTS.has(path.extname(d.name).toLowerCase()))
    .map((d) => d.name);
  return files[0] || null;
}

function getFileSizeSafe(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function sortEpisodes(episodes = []) {
  return [...episodes].sort((a, b) => {
    const na = Number.isFinite(Number(a.index)) ? Number(a.index) : Number.MAX_SAFE_INTEGER;
    const nb = Number.isFinite(Number(b.index)) ? Number(b.index) : Number.MAX_SAFE_INTEGER;
    if (na !== nb) return na - nb;
    return String(a.title || '').localeCompare(String(b.title || ''), undefined, { numeric: true });
  });
}

function getVideo(slug) {
  ensureDataDir();
  const safeSlug = sanitizeSlug(slug);
  const dir = getVideoDir(safeSlug);
  const metaPath = path.join(dir, 'video.json');
  const meta = readJsonSafe(metaPath);
  if (!meta) return null;

  const posterFile = findLocalPoster(dir, meta.posterFile);
  const isPlaylist = Boolean(meta.isPlaylist || (Array.isArray(meta.episodes) && meta.episodes.length > 1));

  if (Array.isArray(meta.episodes) && meta.episodes.length > 0) {
    const epDir = getEpisodesDir(safeSlug);
    let downloadedCount = 0;
    let totalSizeBytes = 0;
    let totalDuration = 0;

    const episodes = sortEpisodes(meta.episodes).map((ep, idx) => {
      const fileName = ep.fileName || null;
      const epPath = fileName ? path.join(epDir, fileName) : null;
      const exists = Boolean(epPath && fs.existsSync(epPath) && fs.statSync(epPath).isFile());
      const fileSize = exists ? getFileSizeSafe(epPath) : 0;
      if (exists) {
        downloadedCount++;
        totalSizeBytes += fileSize;
      }
      if (Number.isFinite(Number(ep.duration))) totalDuration += Number(ep.duration);

      const epThumbExists = ep.thumbFile && fs.existsSync(path.join(epDir, ep.thumbFile));
      return {
        ...ep,
        index: Number.isFinite(Number(ep.index)) ? Number(ep.index) : idx + 1,
        downloaded: exists,
        fileSize,
        mediaUrl: exists ? `/media/${encodeURIComponent(safeSlug)}/episodes/${encodeURIComponent(fileName)}` : null,
        thumbLocalUrl: epThumbExists
          ? `/media/${encodeURIComponent(safeSlug)}/episodes/${encodeURIComponent(ep.thumbFile)}`
          : null,
      };
    });

    const firstPlayable = episodes.find((e) => e.downloaded) || null;
    return {
      ...meta,
      slug: safeSlug,
      isPlaylist,
      posterFile,
      posterLocalUrl: posterFile ? `/media/${encodeURIComponent(safeSlug)}/${encodeURIComponent(posterFile)}` : null,
      mediaUrl: firstPlayable ? firstPlayable.mediaUrl : null,
      downloaded: downloadedCount > 0,
      downloadedEpisodes: downloadedCount,
      totalEpisodes: episodes.length,
      fileSize: totalSizeBytes,
      duration: Number(meta.duration) || totalDuration || 0,
      episodes,
    };
  }

  // Single video item
  const mediaFile = findLocalMediaFile(dir, meta.mediaFile);
  const fullMediaPath = mediaFile ? path.join(dir, mediaFile) : null;
  const exists = Boolean(fullMediaPath && fs.existsSync(fullMediaPath));
  const fileSize = exists ? getFileSizeSafe(fullMediaPath) : 0;
  const mediaUrl = exists ? `/media/${encodeURIComponent(safeSlug)}/${encodeURIComponent(mediaFile)}` : null;

  return {
    ...meta,
    slug: safeSlug,
    isPlaylist: false,
    posterFile,
    posterLocalUrl: posterFile ? `/media/${encodeURIComponent(safeSlug)}/${encodeURIComponent(posterFile)}` : null,
    mediaFile,
    mediaUrl,
    downloaded: exists,
    downloadedEpisodes: exists ? 1 : 0,
    totalEpisodes: 1,
    fileSize,
    duration: Number(meta.duration) || 0,
    episodes: [
      {
        id: 'main',
        index: 1,
        title: meta.title || safeSlug,
        duration: Number(meta.duration) || 0,
        resolution: meta.resolution || '',
        fileName: mediaFile,
        downloaded: exists,
        fileSize,
        mediaUrl,
        sourceUrl: meta.sourceUrl || '',
        thumbLocalUrl: posterFile ? `/media/${encodeURIComponent(safeSlug)}/${encodeURIComponent(posterFile)}` : null,
      },
    ],
  };
}

function findMatchingVideo({ sourceUrl = '', sourceId = '', slug = '', isPlaylist = false }) {
  ensureDataDir();
  const entries = fs.readdirSync(DATA_DIR, { withFileTypes: true }).filter((d) => d.isDirectory());
  const normUrl = String(sourceUrl || '').trim();
  const normSlug = slug ? sanitizeSlug(slug) : '';

  for (const entry of entries) {
    const metaPath = path.join(DATA_DIR, entry.name, 'video.json');
    if (!fs.existsSync(metaPath)) continue;
    const meta = readJsonSafe(metaPath);
    if (!meta) continue;
    // Match ONLY by exact sourceId (e.g. YouTube ID) or exact sourceUrl (never by title alone, to prevent overwriting different videos!)
    if (sourceId && meta.sourceId && meta.sourceId === sourceId) return getVideo(meta.slug);
    if (normUrl && meta.sourceUrl && meta.sourceUrl === normUrl) return getVideo(meta.slug);
    if (isPlaylist && normSlug && meta.slug === normSlug) return getVideo(meta.slug);
  }
  return null;
}

function saveVideo(meta) {
  ensureDataDir();
  const slug = sanitizeSlug(meta.slug || meta.title || 'video');
  const dir = getVideoDir(slug);
  ensureDir(dir);

  const existing = readJsonSafe(path.join(dir, 'video.json')) || {};
  const now = new Date().toISOString();

  const fullMeta = {
    slug,
    title: meta.title || existing.title || slug,
    description: meta.description !== undefined ? meta.description : existing.description || '',
    sourceType: meta.sourceType || existing.sourceType || 'direct', // youtube | hls | direct
    sourceUrl: meta.sourceUrl || existing.sourceUrl || '',
    sourceId: meta.sourceId !== undefined ? meta.sourceId : existing.sourceId || '',
    sourceHost: meta.sourceHost || existing.sourceHost || '',
    channel: meta.channel !== undefined ? meta.channel : existing.channel || '',
    category: meta.category !== undefined ? meta.category : existing.category || '',
    tags: Array.isArray(meta.tags) ? meta.tags : existing.tags || [],
    duration: Number.isFinite(Number(meta.duration)) ? Number(meta.duration) : Number(existing.duration) || 0,
    resolution: meta.resolution !== undefined ? meta.resolution : existing.resolution || '',
    qualityLabel: meta.qualityLabel !== undefined ? meta.qualityLabel : existing.qualityLabel || '',
    videoCodec: meta.videoCodec !== undefined ? meta.videoCodec : existing.videoCodec || '',
    audioCodec: meta.audioCodec !== undefined ? meta.audioCodec : existing.audioCodec || '',
    audioOnly: meta.audioOnly !== undefined ? Boolean(meta.audioOnly) : Boolean(existing.audioOnly),
    posterUrl: meta.posterUrl !== undefined ? meta.posterUrl : existing.posterUrl || '',
    posterFile: meta.posterFile !== undefined ? meta.posterFile : existing.posterFile || null,
    mediaFile: meta.mediaFile !== undefined ? meta.mediaFile : existing.mediaFile || null,
    isPlaylist: meta.isPlaylist !== undefined ? Boolean(meta.isPlaylist) : Boolean(existing.isPlaylist),
    episodes: Array.isArray(meta.episodes) ? meta.episodes : existing.episodes || undefined,
    headers: meta.headers !== undefined ? meta.headers : existing.headers || undefined,
    hidden: meta.hidden !== undefined ? Boolean(meta.hidden) : Boolean(existing.hidden),
    createdAt: existing.createdAt || now,
    updatedAt: now,
  };

  if (fullMeta.episodes && fullMeta.episodes.length > 0) {
    ensureDir(getEpisodesDir(slug));
  }

  writeJsonAtomic(path.join(dir, 'video.json'), fullMeta);
  if (fullMeta.hidden) {
    setWinFileVisibility(dir, diskHiddenVaultLocked);
  } else {
    setWinFileVisibility(dir, false);
  }
  rebuildLibraryIndex();
  return getVideo(slug);
}

function rebuildLibraryIndex() {
  ensureDataDir();
  const entries = fs.readdirSync(DATA_DIR, { withFileTypes: true }).filter((d) => d.isDirectory());
  const list = [];
  for (const entry of entries) {
    const metaPath = path.join(DATA_DIR, entry.name, 'video.json');
    if (!fs.existsSync(metaPath)) continue;
    const v = getVideo(entry.name);
    if (!v) continue;
    list.push({
      slug: v.slug,
      title: v.title,
      description: v.description,
      sourceType: v.sourceType,
      sourceUrl: v.sourceUrl,
      sourceHost: v.sourceHost,
      channel: v.channel,
      category: v.category,
      tags: v.tags,
      duration: v.duration,
      resolution: v.resolution,
      qualityLabel: v.qualityLabel,
      audioOnly: v.audioOnly,
      posterLocalUrl: v.posterLocalUrl,
      posterUrl: v.posterUrl,
      mediaUrl: v.mediaUrl,
      isPlaylist: v.isPlaylist,
      downloaded: v.downloaded,
      downloadedEpisodes: v.downloadedEpisodes,
      totalEpisodes: v.totalEpisodes,
      fileSize: v.fileSize,
      hidden: Boolean(v.hidden),
      createdAt: v.createdAt,
      updatedAt: v.updatedAt,
    });
  }
  list.sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
  // Never leak hidden videos inside public library.json on disk
  const publicOnly = list.filter((v) => !v.hidden);
  writeJsonAtomic(LIBRARY_FILE, { updatedAt: new Date().toISOString(), dataDir: DATA_DIR, videos: publicOnly });
  return list;
}

function listAllVideos() {
  return rebuildLibraryIndex();
}

function getAllProgress({ includeHidden = true } = {}) {
  ensureDataDir();
  const pub = readJsonSafe(PROGRESS_FILE, {});
  if (!includeHidden) return pub;
  const hid = readJsonSafe(HIDDEN_PROGRESS_FILE, {});
  return { ...pub, ...hid };
}

function getVideoProgress(slug) {
  const all = getAllProgress({ includeHidden: true });
  return (
    all[slug] || {
      currentTime: 0,
      duration: 0,
      percent: 0,
      episodeId: 'main',
      episodeIndex: 1,
      episodeTitle: '',
      watchedEpisodes: [],
      completed: false,
      updatedAt: null,
    }
  );
}

function saveVideoProgress(slug, patch = {}) {
  ensureDataDir();
  const video = getVideo(slug);
  const isHidden = Boolean(video?.hidden);
  const targetFile = isHidden ? HIDDEN_PROGRESS_FILE : PROGRESS_FILE;
  const store = readJsonSafe(targetFile, {});
  const prev = store[slug] || {
    currentTime: 0,
    duration: 0,
    percent: 0,
    episodeId: 'main',
    episodeIndex: 1,
    episodeTitle: '',
    watchedEpisodes: [],
    completed: false,
  };
  const watchedSet = new Set(Array.isArray(prev.watchedEpisodes) ? prev.watchedEpisodes : []);
  if (patch.markWatchedEpisodeId) watchedSet.add(String(patch.markWatchedEpisodeId));

  const currentTime = Number.isFinite(Number(patch.currentTime)) ? Math.max(0, Number(patch.currentTime)) : prev.currentTime;
  const duration = Number.isFinite(Number(patch.duration)) && Number(patch.duration) > 0 ? Number(patch.duration) : prev.duration;
  const computedPct =
    duration > 0 ? Math.min(100, Math.max(0, Math.round((currentTime / duration) * 100))) : prev.percent;
  const percent = Number.isFinite(Number(patch.percent)) ? Math.min(100, Math.max(0, Number(patch.percent))) : computedPct;
  const completed = patch.completed !== undefined ? Boolean(patch.completed) : percent >= 92;
  if (completed && (patch.episodeId || prev.episodeId)) {
    watchedSet.add(String(patch.episodeId || prev.episodeId));
  }

  store[slug] = {
    currentTime,
    duration,
    percent,
    episodeId: patch.episodeId !== undefined ? String(patch.episodeId) : prev.episodeId,
    episodeIndex: Number.isFinite(Number(patch.episodeIndex)) ? Number(patch.episodeIndex) : prev.episodeIndex,
    episodeTitle: patch.episodeTitle !== undefined ? String(patch.episodeTitle) : prev.episodeTitle,
    watchedEpisodes: Array.from(watchedSet),
    completed,
    updatedAt: new Date().toISOString(),
  };

  writeJsonAtomic(targetFile, store, { keepHidden: isHidden });
  return store[slug];
}

function setVideoHidden(slug, hidden) {
  const safeSlug = sanitizeSlug(slug);
  const dir = getVideoDir(safeSlug);
  const metaPath = path.join(dir, 'video.json');
  const meta = readJsonSafe(metaPath);
  if (!meta) return null;
  const nextHidden = Boolean(hidden);
  meta.hidden = nextHidden;
  meta.updatedAt = new Date().toISOString();
  writeJsonAtomic(metaPath, meta);

  // Move progress record between public progress.json and hidden .vault-progress.json
  const pubProg = readJsonSafe(PROGRESS_FILE, {});
  const hidProg = readJsonSafe(HIDDEN_PROGRESS_FILE, {});
  if (nextHidden && pubProg[safeSlug]) {
    hidProg[safeSlug] = pubProg[safeSlug];
    delete pubProg[safeSlug];
    writeJsonAtomic(PROGRESS_FILE, pubProg);
    writeJsonAtomic(HIDDEN_PROGRESS_FILE, hidProg, { keepHidden: true });
  } else if (!nextHidden && hidProg[safeSlug]) {
    pubProg[safeSlug] = hidProg[safeSlug];
    delete hidProg[safeSlug];
    writeJsonAtomic(PROGRESS_FILE, pubProg);
    writeJsonAtomic(HIDDEN_PROGRESS_FILE, hidProg, { keepHidden: true });
  }

  // Apply or remove Windows Hidden+System attributes on the video directory & its files
  if (nextHidden) {
    setWinFileVisibility(dir, diskHiddenVaultLocked);
  } else {
    setWinFileVisibility(dir, false);
  }

  rebuildLibraryIndex();
  return getVideo(safeSlug);
}

function updateVideoMeta(slug, patch = {}) {
  const safeSlug = sanitizeSlug(slug);
  const dir = getVideoDir(safeSlug);
  const metaPath = path.join(dir, 'video.json');
  const meta = readJsonSafe(metaPath);
  if (!meta) return null;
  if (typeof patch.title === 'string' && patch.title.trim()) meta.title = patch.title.trim();
  if (typeof patch.description === 'string') meta.description = patch.description.trim();
  if (typeof patch.category === 'string') meta.category = patch.category.trim();
  if (typeof patch.channel === 'string') meta.channel = patch.channel.trim();
  if (Array.isArray(patch.tags)) {
    meta.tags = patch.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 16);
  }
  meta.updatedAt = new Date().toISOString();
  writeJsonAtomic(metaPath, meta, { keepHidden: Boolean(meta.hidden) });
  rebuildLibraryIndex();
  return getVideo(safeSlug);
}

function deleteVideo(slug) {
  const safeSlug = sanitizeSlug(slug);
  const dir = getVideoDir(safeSlug);
  if (fs.existsSync(dir)) {
    setWinFileVisibility(dir, false);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const pubProg = readJsonSafe(PROGRESS_FILE, {});
  if (pubProg[safeSlug]) {
    delete pubProg[safeSlug];
    writeJsonAtomic(PROGRESS_FILE, pubProg);
  }
  const hidProg = readJsonSafe(HIDDEN_PROGRESS_FILE, {});
  if (hidProg[safeSlug]) {
    delete hidProg[safeSlug];
    writeJsonAtomic(HIDDEN_PROGRESS_FILE, hidProg, { keepHidden: true });
  }
  rebuildLibraryIndex();
}

function deleteEpisode(slug, episodeId) {
  const safeSlug = sanitizeSlug(slug);
  const metaPath = path.join(getVideoDir(safeSlug), 'video.json');
  const meta = readJsonSafe(metaPath);
  if (!meta || !Array.isArray(meta.episodes)) return null;
  const ep = meta.episodes.find((e) => String(e.id) === String(episodeId));
  if (ep && ep.fileName) {
    const filePath = path.join(getEpisodesDir(safeSlug), ep.fileName);
    if (fs.existsSync(filePath)) fs.rmSync(filePath, { force: true });
  }
  meta.episodes = meta.episodes.map((e) =>
    String(e.id) === String(episodeId) ? { ...e, fileName: null, downloaded: false, fileSize: 0 } : e
  );
  meta.updatedAt = new Date().toISOString();
  writeJsonAtomic(metaPath, meta);
  rebuildLibraryIndex();
  return getVideo(safeSlug);
}

function loadAppConfig() {
  ensureDataDir();
  // Same Admin PIN as XenHwa server ('286650')
  const defaults = {
    port: 3457,
    host: '0.0.0.0',
    password: '',
    adminPin: '286650',
    autoTunnel: true,
    vercelProjectDir: '',
    hlsConcurrency: 4,
    defaultQuality: 'best',
  };
  if (!fs.existsSync(CONFIG_FILE)) {
    writeJsonAtomic(CONFIG_FILE, defaults);
    return defaults;
  }
  const saved = readJsonSafe(CONFIG_FILE, {});
  return {
    port: Number(saved.port) || defaults.port,
    host: saved.host || defaults.host,
    password: typeof saved.password === 'string' ? saved.password : '',
    adminPin: typeof saved.adminPin === 'string' && saved.adminPin ? saved.adminPin : defaults.adminPin,
    autoTunnel: saved.autoTunnel !== undefined ? Boolean(saved.autoTunnel) : defaults.autoTunnel,
    vercelProjectDir: typeof saved.vercelProjectDir === 'string' ? saved.vercelProjectDir : '',
    hlsConcurrency: Math.min(8, Math.max(1, Number(saved.hlsConcurrency) || defaults.hlsConcurrency)),
    defaultQuality: saved.defaultQuality || defaults.defaultQuality,
    ytCookiesFile: typeof saved.ytCookiesFile === 'string' ? saved.ytCookiesFile : '',
    ytCookiesFromBrowser: typeof saved.ytCookiesFromBrowser === 'string' ? saved.ytCookiesFromBrowser : '',
  };
}

function updateAppConfig(patch = {}) {
  ensureDataDir();
  const current = fs.existsSync(CONFIG_FILE) ? readJsonSafe(CONFIG_FILE, {}) : loadAppConfig();
  const next = { ...current, ...patch };
  writeJsonAtomic(CONFIG_FILE, next);
  return loadAppConfig();
}

module.exports = {
  DATA_DIR,
  CONFIG_FILE,
  VIDEO_EXTS,
  AUDIO_EXTS,
  MEDIA_EXTS,
  IMAGE_EXTS,
  isRunningAsSea,
  ensureDir,
  ensureDataDir,
  sanitizeSlug,
  makeUniqueSlug,
  safeResolveInDataDir,
  readJsonSafe,
  writeJsonAtomic,
  getVideoDir,
  getEpisodesDir,
  getVideo,
  findMatchingVideo,
  saveVideo,
  listAllVideos,
  rebuildLibraryIndex,
  getAllProgress,
  getVideoProgress,
  saveVideoProgress,
  setVideoHidden,
  updateVideoMeta,
  deleteVideo,
  deleteEpisode,
  loadAppConfig,
  updateAppConfig,
  setWinFileVisibility,
  isDiskHiddenVaultLocked,
  syncHiddenFoldersOnDisk,
};
