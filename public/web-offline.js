(() => {
  // XenMedia Dual-Mode Engine (Same UX as https://xenhwa.vercel.app/)
  // Mode 1: 💾 ออฟไลน์ส่วนตัว (เครื่องนี้) — IndexedDB Personal Video Vault on this device
  // Mode 2: 🖥️ เซิร์ฟเวอร์หลัก (PC) — Connects to portable server.exe (D:\xenmediasort or any PC)

  const DB_NAME = 'xenmedia_personal_vault_v1';
  const DB_VERSION = 1;
  const MODE_KEY = 'xenmedia_web_mode'; // 'local' | 'server'
  const MANUAL_LOCAL_KEY = 'xenmedia_manual_local'; // session-only opt-out when user clicks Local Vault
  const API_BASE_KEY = 'xenmedia_api_base';
  // Same Admin PIN as XenHwa & XenMedia PC Server
  const ADMIN_PIN = '286650';

  function isManualLocalSession() {
    try {
      return typeof sessionStorage !== 'undefined' && sessionStorage.getItem(MANUAL_LOCAL_KEY) === '1';
    } catch {
      return false;
    }
  }

  function setManualLocalSession(active) {
    try {
      if (typeof sessionStorage === 'undefined') return;
      if (active) sessionStorage.setItem(MANUAL_LOCAL_KEY, '1');
      else sessionStorage.removeItem(MANUAL_LOCAL_KEY);
    } catch {}
  }

  const blobUrlCache = new Map();
  let dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('videos')) {
          db.createObjectStore('videos', { keyPath: 'slug' });
        }
        if (!db.objectStoreNames.contains('mediaBlobs')) {
          db.createObjectStore('mediaBlobs', { keyPath: 'key' }); // `${slug}::${episodeId}`
        }
        if (!db.objectStoreNames.contains('progress')) {
          db.createObjectStore('progress', { keyPath: 'slug' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  function idbReq(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function dbGet(store, key) {
    const db = await openDb();
    return idbReq(db.transaction(store, 'readonly').objectStore(store).get(key));
  }

  async function dbGetAll(store) {
    const db = await openDb();
    return idbReq(db.transaction(store, 'readonly').objectStore(store).getAll());
  }

  async function dbPut(store, val) {
    const db = await openDb();
    return idbReq(db.transaction(store, 'readwrite').objectStore(store).put(val));
  }

  async function dbDelete(store, key) {
    const db = await openDb();
    return idbReq(db.transaction(store, 'readwrite').objectStore(store).delete(key));
  }

  function blobToObjectUrl(cacheKey, blob) {
    if (!blob) return null;
    if (blobUrlCache.has(cacheKey)) return blobUrlCache.get(cacheKey);
    const url = URL.createObjectURL(blob);
    blobUrlCache.set(cacheKey, url);
    return url;
  }

  function formatBytes(bytes) {
    const b = Number(bytes) || 0;
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
    if (b < 1024 * 1024 * 1024) return `${(b / 1024 / 1024).toFixed(1)} MB`;
    return `${(b / 1024 / 1024 / 1024).toFixed(2)} GB`;
  }

  async function getStorageBadgeLabel() {
    try {
      if (navigator.storage?.estimate) {
        const est = await navigator.storage.estimate();
        if (est.usage) return `ส่วนตัวบนเครื่องนี้ (${formatBytes(est.usage)})`;
      }
    } catch {}
    return 'ส่วนตัวบนเครื่องนี้ (IndexedDB)';
  }

  function isHostedRemoteFrontend() {
    const h = window.location.hostname;
    if (!h || h === 'localhost' || h === '127.0.0.1' || h === '::1') return false;
    if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.)/.test(h)) return false;
    return true;
  }

  function isLocalMode() {
    const saved = localStorage.getItem(MODE_KEY);
    if (saved === 'local') return true;
    if (saved === 'server') return false;
    // Default: on hosted Vercel without a server URL configured yet, default to local personal vault; on localhost default to PC server
    if (isHostedRemoteFrontend() && !localStorage.getItem(API_BASE_KEY)) return true;
    return false;
  }

  function setMode(mode) {
    const next = mode === 'local' ? 'local' : 'server';
    localStorage.setItem(MODE_KEY, next);
    if (next === 'server') setManualLocalSession(false);
  }

  function sanitizeSlug(input) {
    return (
      String(input || 'video')
        .normalize('NFKC')
        .trim()
        .toLowerCase()
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
        .replace(/[\s_]+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^[.-]+|[.-]+$/g, '')
        .slice(0, 72) || `video-${Date.now().toString(36)}`
    );
  }

  // ---------- IndexedDB API Router (Mirrors PC Server REST API) ----------
  async function enrichVideoRecord(rec) {
    if (!rec) return null;
    const allBlobs = await dbGetAll('mediaBlobs');
    const byEpId = new Map();
    for (const b of allBlobs) {
      if (b.slug === rec.slug) byEpId.set(String(b.episodeId), b);
    }

    const posterLocalUrl = rec.posterBlob
      ? blobToObjectUrl(`poster:${rec.slug}:${rec.updatedAt || ''}`, rec.posterBlob)
      : null;

    const rawEps =
      Array.isArray(rec.episodes) && rec.episodes.length > 0
        ? rec.episodes
        : [
            {
              id: 'main',
              index: 1,
              title: rec.title,
              duration: rec.duration || 0,
              resolution: rec.resolution || '',
            },
          ];

    let downloadedEpisodes = 0;
    let totalBytes = 0;
    const episodes = rawEps.map((ep, idx) => {
      const stored = byEpId.get(String(ep.id));
      const dl = Boolean(stored && stored.blob);
      if (dl) {
        downloadedEpisodes++;
        totalBytes += stored.blob.size || 0;
      }
      const mediaUrl = dl ? blobToObjectUrl(`media:${rec.slug}:${ep.id}:${stored.savedAt || ''}`, stored.blob) : null;
      const thumbLocalUrl = stored?.thumbBlob
        ? blobToObjectUrl(`epthumb:${rec.slug}:${ep.id}`, stored.thumbBlob)
        : posterLocalUrl;
      return {
        ...ep,
        index: ep.index || idx + 1,
        downloaded: dl,
        fileSize: dl ? stored.blob.size : 0,
        mediaUrl,
        thumbLocalUrl,
      };
    });

    const firstPlayable = episodes.find((e) => e.downloaded) || null;
    return {
      ...rec,
      posterBlob: undefined,
      posterLocalUrl,
      mediaUrl: firstPlayable ? firstPlayable.mediaUrl : null,
      downloaded: downloadedEpisodes > 0,
      downloadedEpisodes,
      totalEpisodes: episodes.length,
      isPlaylist: Boolean(rec.isPlaylist || episodes.length > 1),
      fileSize: totalBytes,
      episodes,
    };
  }

  async function handleApi(url, opts = {}, adminPin = '') {
    const method = (opts.method || 'GET').toUpperCase();
    const parsed = new URL(url, 'http://local.xenmedia');
    const pathname = parsed.pathname;
    const body = opts.body ? JSON.parse(opts.body) : {};
    const pin =
      (opts.headers && (opts.headers['X-Admin-Pin'] || opts.headers['x-admin-pin'])) || body.pin || adminPin || '';
    const isAdmin = String(pin) === ADMIN_PIN;

    if (method === 'POST' && pathname === '/api/admin/verify') {
      if (!isAdmin) throw new Error('รหัส Admin ไม่ถูกต้อง');
      return { ok: true };
    }

    if (method === 'POST' && pathname === '/api/admin/lock') {
      return { ok: true };
    }

    if (method === 'GET' && pathname === '/api/library') {
      const mode = parsed.searchParams.get('mode') || 'public';
      if (mode === 'hidden' && !isAdmin) throw new Error('ต้องยืนยันรหัส Admin');
      const allRecs = await dbGetAll('videos');
      const allProg = await dbGetAll('progress');
      const progMap = new Map(allProg.map((p) => [p.slug, p]));

      const enriched = [];
      let hiddenCount = 0;
      for (const r of allRecs) {
        if (r.hidden) hiddenCount++;
        if (mode === 'hidden' && !r.hidden) continue;
        if (mode === 'public' && r.hidden) continue;
        const ensured = await ensureLocalPosterForRecord(r);
        const v = await enrichVideoRecord(ensured);
        enriched.push({
          ...v,
          episodes: undefined,
          progress: progMap.get(v.slug) || null,
        });
      }
      enriched.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
      return {
        dataDir: await getStorageBadgeLabel(),
        hiddenCount: isAdmin ? hiddenCount : undefined,
        videos: enriched,
      };
    }

    if (method === 'GET' && pathname === '/api/downloads') return { jobs: [] };
    if (method === 'GET' && pathname === '/api/extension/inbox') return { inbox: [] };
    if (method === 'GET' && pathname === '/api/sniffer/status') {
      return { sniffer: { active: false, streams: [], blockedPopups: 0 } };
    }

    if (method === 'POST' && pathname.startsWith('/api/progress/')) {
      const slug = decodeURIComponent(pathname.slice('/api/progress/'.length));
      const prev = (await dbGet('progress', slug)) || { slug, watchedEpisodes: [] };
      const watchedSet = new Set(prev.watchedEpisodes || []);
      const currentTime = Number(body.currentTime) || 0;
      const duration = Number(body.duration) || prev.duration || 0;
      const percent = duration > 0 ? Math.min(100, Math.round((currentTime / duration) * 100)) : prev.percent || 0;
      if (percent >= 92 && (body.episodeId || prev.episodeId)) {
        watchedSet.add(String(body.episodeId || prev.episodeId));
      }
      const next = {
        slug,
        currentTime,
        duration,
        percent,
        episodeId: body.episodeId || prev.episodeId || 'main',
        episodeIndex: body.episodeIndex || prev.episodeIndex || 1,
        episodeTitle: body.episodeTitle || prev.episodeTitle || '',
        watchedEpisodes: Array.from(watchedSet),
        completed: percent >= 92,
        updatedAt: new Date().toISOString(),
      };
      await dbPut('progress', next);
      return { progress: next };
    }

    if (pathname.startsWith('/api/videos/')) {
      const parts = pathname.slice('/api/videos/'.length).split('/');
      const slug = decodeURIComponent(parts[0]);

      if (parts.length === 1 && method === 'GET') {
        const rec = await dbGet('videos', slug);
        if (!rec) throw new Error('ไม่พบวิดีโอนี้ในคลังส่วนตัว');
        if (rec.hidden && !isAdmin) throw new Error('ต้องยืนยันรหัสผู้ดูแลระบบ');
        const video = await enrichVideoRecord(rec);
        const progress = (await dbGet('progress', slug)) || null;
        return { video, progress };
      }

      if (parts.length === 1 && method === 'PATCH') {
        const rec = await dbGet('videos', slug);
        if (!rec) throw new Error('ไม่พบวิดีโอนี้');
        if (rec.hidden && !isAdmin) throw new Error('ต้องยืนยันรหัส Admin');
        if (body.title) rec.title = String(body.title).trim();
        if (body.category !== undefined) rec.category = String(body.category).trim();
        if (body.channel !== undefined) rec.channel = String(body.channel).trim();
        if (body.description !== undefined) rec.description = String(body.description).trim();
        rec.updatedAt = new Date().toISOString();
        await dbPut('videos', rec);
        return { ok: true, video: await enrichVideoRecord(rec) };
      }

      if (parts.length === 1 && method === 'DELETE') {
        const rec = await dbGet('videos', slug);
        if (rec?.hidden && !isAdmin) throw new Error('ต้องยืนยันรหัส Admin');
        await dbDelete('videos', slug);
        await dbDelete('progress', slug);
        const allBlobs = await dbGetAll('mediaBlobs');
        for (const b of allBlobs) {
          if (b.slug === slug) await dbDelete('mediaBlobs', b.key);
        }
        return { ok: true };
      }

      if (parts.length === 2 && parts[1] === 'hidden' && method === 'POST') {
        if (!isAdmin) throw new Error('รหัส Admin ไม่ถูกต้อง');
        const rec = await dbGet('videos', slug);
        if (!rec) throw new Error('ไม่พบวิดีโอนี้');
        rec.hidden = Boolean(body.hidden);
        rec.updatedAt = new Date().toISOString();
        await dbPut('videos', rec);
        return { ok: true, video: await enrichVideoRecord(rec) };
      }
    }

    if (
      method === 'POST' &&
      (pathname === '/api/analyze' || pathname === '/api/download' || pathname.startsWith('/api/sniffer/'))
    ) {
      throw new Error('ในโหมด "💾 ออฟไลน์ส่วนตัว" ให้สลับไป "🖥️ เซิร์ฟเวอร์หลัก (PC)" เพื่อโหลดจาก YouTube/M3U8 หรือนำเข้าไฟล์วิดีโอจากเครื่องนี้ได้เลย');
    }

    throw new Error(`ไม่รองรับคำสั่งนี้ในโหมดออฟไลน์ส่วนตัว (${pathname})`);
  }

  // ---------- Pull Video from PC Main Server -> Browser IndexedDB ----------
  let activePull = null;

  async function fetchBlobWithProgress(url, headers, onBytes) {
    const res = await fetch(url, { headers });
    if (!res.ok) throw new Error(`ดึงไฟล์จาก PC ไม่สำเร็จ (HTTP ${res.status})`);
    const total = parseInt(res.headers.get('content-length') || '0', 10) || 0;
    const contentType = res.headers.get('content-type') || 'video/mp4';
    if (!res.body?.getReader) {
      const b = await res.blob();
      onBytes?.(b.size, b.size);
      return b;
    }
    const reader = res.body.getReader();
    const chunks = [];
    let loaded = 0;
    let lastReport = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.length;
      const now = Date.now();
      if (now - lastReport > 220) {
        lastReport = now;
        onBytes?.(loaded, total);
      }
    }
    onBytes?.(loaded, total || loaded);
    return new Blob(chunks, { type: contentType });
  }

  async function pullVideoFromServer(serverBase, slug, adminPin, onProgress) {
    if (activePull) throw new Error('กำลังโหลดวิดีโออีกเรื่องเก็บลงเครื่องอยู่ กรุณารอสักครู่');
    const base = serverBase.replace(/\/+$/, '');
    const headers = adminPin ? { 'X-Admin-Pin': adminPin } : {};
    const withPin = (u) => {
      const full = /^https?:\/\//i.test(u) ? u : `${base}${u}`;
      if (!adminPin) return full;
      return `${full}${full.includes('?') ? '&' : '?'}pin=${encodeURIComponent(adminPin)}`;
    };

    activePull = { slug };
    try {
      const detailRes = await fetch(`${base}/api/videos/${encodeURIComponent(slug)}`, { headers });
      if (!detailRes.ok) throw new Error(`ดึงข้อมูลจาก PC ไม่สำเร็จ (HTTP ${detailRes.status})`);
      const { video } = await detailRes.json();
      const downloadable = (video.episodes || []).filter((e) => e.downloaded && e.mediaUrl);
      if (downloadable.length === 0) throw new Error('วิดีโอนี้ยังไม่มีไฟล์ที่พร้อมดึงบน PC');

      let posterBlob = null;
      if (video.posterLocalUrl) {
        try {
          const pRes = await fetch(withPin(video.posterLocalUrl));
          if (pRes.ok) posterBlob = await pRes.blob();
        } catch {}
      }

      const existing = await dbGet('videos', video.slug);
      await dbPut('videos', {
        slug: video.slug,
        title: video.title,
        description: video.description || '',
        sourceType: video.sourceType || 'direct',
        sourceUrl: video.sourceUrl || '',
        sourceHost: video.sourceHost || 'PC Server',
        channel: video.channel || '',
        category: video.category || '',
        tags: video.tags || [],
        duration: video.duration || 0,
        resolution: video.resolution || '',
        videoCodec: video.videoCodec || '',
        audioCodec: video.audioCodec || '',
        audioOnly: Boolean(video.audioOnly),
        isPlaylist: Boolean(video.isPlaylist),
        posterBlob: posterBlob || existing?.posterBlob || null,
        episodes: video.episodes.map((e) => ({
          id: e.id,
          index: e.index,
          title: e.title,
          duration: e.duration || 0,
          resolution: e.resolution || '',
        })),
        hidden: Boolean(video.hidden),
        createdAt: existing?.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      let saved = 0;
      let skipped = 0;
      const totalEps = downloadable.length;

      for (let i = 0; i < totalEps; i++) {
        const ep = downloadable[i];
        const key = `${video.slug}::${ep.id}`;
        const prev = await dbGet('mediaBlobs', key);
        if (prev && prev.blob && prev.blob.size > 0) {
          skipped++;
          onProgress?.({ title: video.title, label: `ข้าม ${ep.title} (มีในเครื่องแล้ว)`, pct: Math.round(((i + 1) / totalEps) * 100) });
          continue;
        }

        const blob = await fetchBlobWithProgress(withPin(ep.mediaUrl), {}, (loaded, total) => {
          const epPct = total > 0 ? loaded / total : 0.5;
          const overallPct = Math.min(99, Math.round(((i + epPct) / totalEps) * 100));
          onProgress?.({
            title: video.title,
            label: `${ep.title} • ${formatBytes(loaded)}${total ? ` / ${formatBytes(total)}` : ''}`,
            pct: overallPct,
          });
        });

        let thumbBlob = null;
        if (ep.thumbLocalUrl && ep.thumbLocalUrl !== video.posterLocalUrl) {
          try {
            const tRes = await fetch(withPin(ep.thumbLocalUrl));
            if (tRes.ok) thumbBlob = await tRes.blob();
          } catch {}
        }

        await dbPut('mediaBlobs', {
          key,
          slug: video.slug,
          episodeId: String(ep.id),
          blob,
          thumbBlob,
          savedAt: new Date().toISOString(),
        });
        saved++;
      }

      onProgress?.({ title: video.title, label: 'บันทึกเสร็จสิ้น!', pct: 100 });
      return { saved, skipped, total: totalEps };
    } finally {
      activePull = null;
    }
  }

  // ---------- Browser Video Poster Capture (Reliable Frame Grab + Black-Frame Skip + Fallback) ----------
  function isMostlyDarkFrame(ctx, w, h) {
    try {
      const cols = 6;
      const rows = 6;
      let sum = 0;
      let count = 0;
      for (let r = 1; r <= rows; r++) {
        for (let c = 1; c <= cols; c++) {
          const x = Math.min(w - 1, Math.floor((c / (cols + 1)) * w));
          const y = Math.min(h - 1, Math.floor((r / (rows + 1)) * h));
          const d = ctx.getImageData(x, y, 1, 1).data;
          const lum = 0.2126 * d[0] + 0.7152 * d[1] + 0.0722 * d[2];
          sum += lum;
          count++;
        }
      }
      return count > 0 && sum / count < 14;
    } catch {
      return false;
    }
  }

  async function renderFallbackPosterCard(title = '', extLabel = 'VIDEO') {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 360;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;

      const grad = ctx.createLinearGradient(0, 0, 640, 360);
      grad.addColorStop(0, '#181d33');
      grad.addColorStop(0.55, '#251e45');
      grad.addColorStop(1, '#111626');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, 640, 360);

      // Subtle glow circle
      const rad = ctx.createRadialGradient(320, 155, 10, 320, 155, 190);
      rad.addColorStop(0, 'rgba(124, 92, 255, 0.32)');
      rad.addColorStop(1, 'rgba(124, 92, 255, 0)');
      ctx.fillStyle = rad;
      ctx.fillRect(0, 0, 640, 360);

      // Play emblem
      ctx.beginPath();
      ctx.arc(320, 148, 42, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(308, 130);
      ctx.lineTo(342, 148);
      ctx.lineTo(308, 166);
      ctx.closePath();
      ctx.fillStyle = '#ffffff';
      ctx.fill();

      // Extension badge
      const badge = String(extLabel || 'VIDEO').toUpperCase().slice(0, 8);
      ctx.font = '700 13px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(196, 181, 253, 0.9)';
      ctx.fillText(badge, 320, 224);

      // Title
      const label = String(title || 'Local Video').trim().slice(0, 44);
      ctx.font = '600 20px sans-serif';
      ctx.fillStyle = '#eef1f7';
      ctx.fillText(label, 320, 260, 560);

      return await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.85));
    } catch {
      return null;
    }
  }

  async function captureVideoPoster(blob, { title = '', allowFallbackCard = true } = {}) {
    let duration = 0;
    let resolution = '';
    let posterBlob = null;
    let generatedFallback = false;

    const extLabel =
      (typeof blob?.name === 'string' && blob.name.includes('.') && blob.name.split('.').pop()) || 'VIDEO';

    let tmpUrl = '';
    let v = null;
    try {
      tmpUrl = URL.createObjectURL(blob);
      v = document.createElement('video');
      v.muted = true;
      v.defaultMuted = true;
      v.playsInline = true;
      v.setAttribute('playsinline', '');
      v.preload = 'auto';
      v.src = tmpUrl;
      v.load();

      // Wait until at least first frame or metadata is ready
      const ready = await new Promise((resolve) => {
        let settled = false;
        const finish = (ok) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(ok);
        };
        const onFrameReady = () => finish(true);
        const onMeta = () => {
          if (v.readyState >= 2) return finish(true);
          // Kick decoder on Safari/mobile if needed
          v.play().then(() => { v.pause(); }).catch(() => {});
        };
        v.addEventListener('loadeddata', onFrameReady, { once: true });
        v.addEventListener('canplay', onFrameReady, { once: true });
        v.addEventListener('loadedmetadata', onMeta, { once: true });
        v.addEventListener('error', () => finish(false), { once: true });
        const timer = setTimeout(() => finish(v.readyState >= 2 || v.videoWidth > 0), 12000);
      });

      if (ready && v.videoWidth > 0 && v.videoHeight > 0) {
        const rawDur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
        duration = Math.round(rawDur);
        resolution = `${v.videoHeight}p`;

        const grabFrame = async () => {
          if (v.videoWidth <= 0 || v.videoHeight <= 0) return null;
          const canvas = document.createElement('canvas');
          canvas.width = Math.min(720, v.videoWidth);
          canvas.height = Math.max(2, Math.round((canvas.width / v.videoWidth) * v.videoHeight));
          const ctx = canvas.getContext('2d');
          if (!ctx) return null;
          ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
          const dark = isMostlyDarkFrame(ctx, canvas.width, canvas.height);
          const jpg = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.84));
          return jpg && jpg.size > 100 ? { blob: jpg, dark } : null;
        };

        const seekTo = (t) =>
          new Promise((resolve) => {
            if (!Number.isFinite(t) || t < 0) return resolve(false);
            if (Math.abs((v.currentTime || 0) - t) < 0.05) return resolve(true);
            let done = false;
            const finish = (ok) => {
              if (done) return;
              done = true;
              clearTimeout(tm);
              v.removeEventListener('seeked', onSeeked);
              v.removeEventListener('error', onErr);
              resolve(ok);
            };
            const onSeeked = () => finish(true);
            const onErr = () => finish(false);
            v.addEventListener('seeked', onSeeked, { once: true });
            v.addEventListener('error', onErr, { once: true });
            const tm = setTimeout(() => finish(v.readyState >= 2), 3500);
            try {
              v.currentTime = t;
            } catch {
              finish(false);
            }
          });

        const seekTargets =
          rawDur > 3
            ? [Math.min(Math.max(0.5, rawDur * 0.15), 10), Math.min(rawDur * 0.35, 30), Math.min(rawDur * 0.5, 60)]
            : rawDur > 0.3
            ? [Math.min(0.25, rawDur * 0.25)]
            : [];

        let best = null;
        for (const t of seekTargets) {
          const ok = await seekTo(t);
          if (!ok) continue;
          const grabbed = await grabFrame();
          if (grabbed) {
            best = grabbed;
            if (!grabbed.dark) break;
          }
        }
        if (!best) {
          best = await grabFrame();
        }
        if (best) posterBlob = best.blob;
      }
    } catch {
      // Fall through to generated card if enabled
    } finally {
      if (v) {
        try {
          v.pause();
          v.removeAttribute('src');
          v.load();
        } catch {}
      }
      if (tmpUrl) {
        try { URL.revokeObjectURL(tmpUrl); } catch {}
      }
    }

    if (!posterBlob && allowFallbackCard) {
      posterBlob = await renderFallbackPosterCard(title, extLabel);
      if (posterBlob) generatedFallback = true;
    }

    return { duration, resolution, posterBlob, generatedFallback };
  }

  const localPosterBackfillTried = new Set();

  async function ensureLocalPosterForRecord(rec) {
    if (!rec || rec.audioOnly || rec.posterBlob || localPosterBackfillTried.has(rec.slug)) {
      return rec;
    }
    localPosterBackfillTried.add(rec.slug);
    try {
      const mainBlobRec = await dbGet('mediaBlobs', `${rec.slug}::main`);
      let blob = mainBlobRec?.blob || null;
      if (!blob) {
        const allBlobs = await dbGetAll('mediaBlobs');
        const found = allBlobs.find((b) => b.slug === rec.slug && b.blob);
        blob = found?.blob || null;
      }
      if (!blob) return rec;
      const captured = await captureVideoPoster(blob, { title: rec.title, allowFallbackCard: true });
      if (!captured.posterBlob) return rec;
      const updated = {
        ...rec,
        posterBlob: captured.posterBlob,
        duration: rec.duration || captured.duration || 0,
        resolution: rec.resolution || captured.resolution || '',
        updatedAt: rec.updatedAt || new Date().toISOString(),
      };
      await dbPut('videos', updated);
      return updated;
    } catch {
      return rec;
    }
  }

  // ---------- Import Local Video File Directly into Browser IndexedDB ----------
  async function importLocalFileToVault(file, onStage) {
    const rawName = file.name.replace(/\.[^.]+$/, '');
    const slug = `${sanitizeSlug(rawName)}-${Date.now().toString(36).slice(-4)}`;

    let duration = 0;
    let resolution = '';
    let posterBlob = null;
    const isAudio = file.type.startsWith('audio/') || /\.(mp3|m4a|wav|ogg|flac)$/i.test(file.name);

    if (!isAudio) {
      onStage?.({ percent: 25, stage: 'กำลังวิเคราะห์วิดีโอและสร้างภาพปก...' });
      const captured = await captureVideoPoster(file, { title: rawName, allowFallbackCard: true });
      duration = captured.duration || 0;
      resolution = captured.resolution || '';
      posterBlob = captured.posterBlob || null;
    }

    onStage?.({ percent: 70, stage: 'กำลังบันทึกไฟล์ลงพื้นที่เครื่องนี้...' });
    const now = new Date().toISOString();
    await dbPut('videos', {
      slug,
      title: rawName,
      description: `นำเข้าจากไฟล์เครื่องนี้ (${file.name})`,
      sourceType: 'direct',
      sourceUrl: '',
      sourceHost: 'Local File',
      channel: 'ไฟล์ในเครื่อง',
      category: 'ออฟไลน์ส่วนตัว',
      tags: ['local'],
      duration,
      resolution,
      audioOnly: isAudio,
      isPlaylist: false,
      posterBlob,
      episodes: [{ id: 'main', index: 1, title: rawName, duration, resolution }],
      hidden: false,
      createdAt: now,
      updatedAt: now,
    });

    await dbPut('mediaBlobs', {
      key: `${slug}::main`,
      slug,
      episodeId: 'main',
      blob: file,
      savedAt: now,
    });
    onStage?.({ percent: 100, stage: 'นำเข้าเสร็จสิ้น พร้อมดูแล้ว!' });
    return slug;
  }

  // ---------- UI: Dual-Mode Switcher Bar + Save Offline Button ----------
  const $ = (s) => document.querySelector(s);

  function showToast(msg, type = 'info') {
    const c = $('#toastContainer');
    if (!c) return;
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = msg;
    c.appendChild(el);
    setTimeout(() => el.remove(), 3800);
  }

  function getConfiguredServerUrl() {
    const saved = (localStorage.getItem(API_BASE_KEY) || '').trim().replace(/\/+$/, '');
    if (saved) return saved;
    if (!isHostedRemoteFrontend()) return window.location.origin;
    return '';
  }

  function isMobileDevice() {
    try {
      return /iPhone|iPad|iPod|Android/i.test(navigator.userAgent || '');
    } catch {
      return false;
    }
  }

  async function pingServer(url, timeoutMs, { fast = false, retries = 1 } = {}) {
    if (!url) return false;
    const clean = url.replace(/\/+$/, '');
    const isLoopback = /^http:\/\/(127\.0\.0\.\d+|localhost)(:\d+)?$/i.test(clean);
    const waitMs = timeoutMs || (isLoopback ? 1200 : 10000);

    const tryEndpoint = async (endpoint, checkFn) => {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), waitMs);
      try {
        const res = await fetch(`${clean}${endpoint}`, { cache: 'no-store', signal: ctrl.signal });
        if (!res.ok) return { ok: false, definitive: res.status >= 400 && res.status < 500 };
        const data = await res.json().catch(() => null);
        return { ok: Boolean(checkFn(data)), definitive: true };
      } catch {
        return { ok: false, definitive: false };
      } finally {
        clearTimeout(t);
      }
    };

    const maxAttempts = isLoopback ? 1 : Math.max(1, 1 + retries);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (fast) {
        const fastRes = await tryEndpoint('/api/downloads', (d) => Array.isArray(d?.jobs));
        if (fastRes.ok) return true;
        if (!fastRes.definitive && attempt + 1 < maxAttempts) {
          await new Promise((r) => setTimeout(r, 400));
          continue;
        }
      }
      const cfgRes = await tryEndpoint('/api/config', (d) => d?.appName === 'XenMedia');
      if (cfgRes.ok) return true;
      if (cfgRes.definitive) return false;
      if (!fast && !isLoopback) {
        // Fallback for older PC servers whose /api/config blocks on yt-dlp --version
        const dlRes = await tryEndpoint('/api/downloads', (d) => Array.isArray(d?.jobs));
        if (dlRes.ok) return true;
      }
      if (attempt + 1 < maxAttempts) {
        await new Promise((r) => setTimeout(r, 450));
      }
    }
    return false;
  }

  async function fetchMainServerUrl() {
    for (let attempt = 0; attempt < 2; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      try {
        const res = await fetch('/server-config.json', { cache: 'no-store', signal: ctrl.signal });
        if (res.ok) {
          const config = await res.json();
          if (/^https:\/\//i.test(config.serverUrl || '')) return config.serverUrl.replace(/\/+$/, '');
          return '';
        }
      } catch {} finally {
        clearTimeout(timer);
      }
      if (attempt === 0) await new Promise((r) => setTimeout(r, 350));
    }
    return '';
  }

  async function discoverServer(force = false) {
    // Only stay offline automatically if the user explicitly switched to local vault in this session.
    if (!force && isManualLocalSession()) return '';
    const saved = getConfiguredServerUrl();
    // A direct ?server= link or manual Server selection wins for this tab only.
    const explicit = sessionStorage.getItem('xenmedia_explicit_server') || '';
    const preferSaved = !isHostedRemoteFrontend() || saved === explicit;
    if (preferSaved && saved && await pingServer(saved)) {
      setMode('server');
      return saved;
    }
    if (!isHostedRemoteFrontend()) return '';

    const mainServer = await fetchMainServerUrl();
    if (mainServer && await pingServer(mainServer)) {
      localStorage.setItem(API_BASE_KEY, mainServer);
      setMode('server');
      return mainServer;
    }
    if (!preferSaved && saved && saved !== mainServer && await pingServer(saved)) {
      setMode('server');
      return saved;
    }

    // Parallel loopback fallback for PC running server.exe locally without/before tunnel (skip on phones/tablets).
    if (!isMobileDevice()) {
      const loopbacks = ['http://127.0.0.1:3457', 'http://localhost:3457', 'http://127.0.0.2:3457'].filter(
        (u) => u && u !== saved && u !== mainServer
      );
      if (loopbacks.length > 0) {
        const checks = await Promise.all(loopbacks.map(async (u) => ((await pingServer(u, 1200)) ? u : '')));
        const found = checks.find(Boolean);
        if (found) {
          localStorage.setItem(API_BASE_KEY, found);
          setMode('server');
          return found;
        }
      }
    }

    // No main server reachable right now: keep personal offline vault usable without locking out auto-connect.
    if (!force) {
      localStorage.setItem(MODE_KEY, 'local');
    }
    return '';
  }

  // Start after app.js has applied an explicit ?server= link, before either UI boots.
  const ready = Promise.resolve().then(() => discoverServer());

  function injectWebModeBar() {
    if ($('#webModeBar')) return;
    const header = $('#topNav');
    if (!header) return;

    const style = document.createElement('style');
    style.textContent = `
      .web-mode-bar {
        background: rgba(16, 19, 29, 0.9);
        backdrop-filter: blur(12px);
        -webkit-backdrop-filter: blur(12px);
        border-bottom: 1px solid rgba(255, 255, 255, 0.08);
      }
      .web-mode-inner {
        max-width: 1400px;
        margin: 0 auto;
        padding: 8px 22px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        flex-wrap: wrap;
      }
      .web-mode-left { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
      .web-mode-pills {
        display: inline-flex;
        gap: 6px;
        background: rgba(255, 255, 255, 0.03);
        padding: 3px;
        border-radius: 11px;
        border: 1px solid rgba(255, 255, 255, 0.08);
      }
      .web-mode-btn {
        border: 1px solid transparent;
        background: transparent;
        color: #939bb0;
        padding: 6px 13px;
        border-radius: 8px;
        font-family: var(--font);
        font-size: 12.5px;
        font-weight: 600;
        cursor: pointer;
        transition: all 0.15s ease;
        white-space: nowrap;
      }
      .web-mode-btn:hover { color: #eef1f7; }
      .web-mode-btn.active-local {
        background: rgba(124, 92, 255, 0.24);
        border-color: rgba(124, 92, 255, 0.58);
        color: #fff;
      }
      .web-mode-btn.active-server {
        background: rgba(34, 197, 139, 0.18);
        border-color: rgba(34, 197, 139, 0.52);
        color: #fff;
      }
      .web-mode-status { font-size: 12px; color: #8e97ad; white-space: nowrap; }
      .web-pull-banner {
        position: fixed;
        bottom: 16px;
        left: 16px;
        right: 16px;
        max-width: 440px;
        margin: 0 auto;
        z-index: 9999;
        background: rgba(20, 24, 36, 0.96);
        backdrop-filter: blur(12px);
        border: 1px solid rgba(34, 197, 139, 0.55);
        border-radius: 12px;
        padding: 12px 16px;
        box-shadow: 0 14px 36px rgba(0, 0, 0, 0.55);
        font-size: 13px;
        color: #fff;
      }
      @media (max-width: 768px) {
        .web-mode-inner { padding: 8px 12px; gap: 8px; }
        .web-mode-left { width: 100%; gap: 8px; }
        .web-mode-pills { width: 100%; display: flex; }
        .web-mode-btn { flex: 1; text-align: center; padding: 7px 6px; font-size: 11.5px; white-space: normal; line-height: 1.25; }
        #localImportFileBtn, #mainServerImportBtn { width: 100%; }
        .web-mode-status { font-size: 11.5px; width: 100%; text-align: right; }
      }
    `;
    document.head.appendChild(style);

    const local = isLocalMode();
    const bar = document.createElement('div');
    bar.id = 'webModeBar';
    bar.className = 'web-mode-bar';
    bar.innerHTML = `
      <div class="web-mode-inner">
        <div class="web-mode-left">
          <div class="web-mode-pills">
            <button type="button" id="webModeLocalBtn" class="web-mode-btn ${local ? 'active-local' : ''}">
              💾 ออฟไลน์ส่วนตัว (เครื่องนี้)
            </button>
            <button type="button" id="webModeServerBtn" class="web-mode-btn ${!local ? 'active-server' : ''}">
              🖥️ เซิร์ฟเวอร์หลัก (PC)
            </button>
          </div>
          ${
            local
              ? `<button type="button" id="localImportFileBtn" class="btn btn-sm btn-secondary">+ นำเข้าไฟล์วิดีโอจากเครื่องนี้</button>
                 <input type="file" id="localImportFileInput" accept="video/*,audio/*" multiple class="hidden" />`
              : '<button type="button" id="mainServerImportBtn" class="btn btn-sm btn-secondary">+ นำเข้าจาก PC นี้</button>'
          }
        </div>
        <div id="webModeStatus" class="web-mode-status">
          ${local ? 'กำลังเช็ก PC Server...' : '🟢 เชื่อมต่อเซิร์ฟเวอร์หลัก'}
        </div>
      </div>
    `;
    header.insertAdjacentElement('afterend', bar);

    $('#mainServerImportBtn')?.addEventListener('click', () => {
      $('#uploadLocalBtn')?.click();
    });

    $('#webModeLocalBtn').addEventListener('click', () => {
      if (isLocalMode()) {
        showToast('กำลังใช้งานคลังออฟไลน์ส่วนตัวบนเครื่องนี้อยู่แล้ว');
        return;
      }
      setManualLocalSession(true);
      setMode('local');
      window.location.reload();
    });

    $('#webModeServerBtn').addEventListener('click', async () => {
      if (!isLocalMode()) {
        showToast('กำลังเชื่อมต่อกับเซิร์ฟเวอร์หลัก (PC) อยู่แล้ว');
        return;
      }
      const btn = $('#webModeServerBtn');
      const statusEl = $('#webModeStatus');
      btn.disabled = true;
      statusEl.textContent = 'กำลังเชื่อมต่อ PC Server...';
      try {
        const url = await discoverServer(true);
        const ok = Boolean(url);
        if (ok && url) {
          setMode('server');
          window.location.reload();
        } else {
          statusEl.textContent = '🔴 PC Server ปิดอยู่ หรือยังไม่ได้ใส่ลิงก์';
          showToast('ยังไม่พบ PC Server — ใส่ลิงก์ของ server.exe (LAN / Cloudflare Tunnel) ในหน้าต่าง Server');
          const modal = $('#serverModal');
          if (modal) {
            const inp = $('#serverUrlInput');
            if (inp) inp.value = getConfiguredServerUrl() || '';
            modal.classList.remove('hidden');
          }
        }
      } finally {
        btn.disabled = false;
      }
    });

    // Local File Import handler (for personal offline mode)
    const impBtn = $('#localImportFileBtn');
    const impInp = $('#localImportFileInput');
    if (impBtn && impInp) {
      impBtn.addEventListener('click', () => impInp.click());
      impInp.addEventListener('change', async () => {
        const files = Array.from(impInp.files || []);
        if (files.length === 0) return;
        impBtn.disabled = true;
        impBtn.textContent = `กำลังนำเข้า ${files.length} ไฟล์...`;
        const queue = window.XenMediaQueue;
        const batchStamp = Date.now();
        const tasks = files.map((file, idx) => {
          const id = `local_import_${batchStamp}_${idx}`;
          const title = file.name.replace(/\.[^.]+$/, '') || file.name;
          queue?.upsertJob(
            {
              id,
              title,
              sourceType: 'local_import',
              qualityLabel: formatBytes(file.size),
              status: 'queued',
              stage: files.length > 1 ? `รอคิวนำเข้า (${idx + 1}/${files.length})...` : 'กำลังเตรียมนำเข้า...',
              percent: 0,
              downloadedBytes: 0,
              totalBytes: file.size || 0,
              createdAt: new Date(batchStamp + (files.length - idx)).toISOString(),
            },
            { immediate: true }
          );
          return { id, file, title };
        });
        queue?.open();

        let completed = 0;
        let failed = 0;
        try {
          for (const { id, file } of tasks) {
            queue?.upsertJob(
              {
                id,
                status: 'running',
                stage: 'กำลังเริ่มนำเข้าไฟล์...',
                percent: 10,
                totalBytes: file.size || 0,
              },
              { immediate: true }
            );
            try {
              await importLocalFileToVault(file, ({ percent, stage }) => {
                queue?.upsertJob(
                  {
                    id,
                    status: 'running',
                    stage,
                    percent,
                    downloadedBytes: Math.round(((file.size || 0) * percent) / 100),
                    totalBytes: file.size || 0,
                  },
                  { immediate: true }
                );
              });
              completed++;
              queue?.upsertJob(
                {
                  id,
                  status: 'completed',
                  stage: 'นำเข้าเสร็จสิ้น พร้อมดูแล้ว!',
                  percent: 100,
                  downloadedBytes: file.size || 0,
                  totalBytes: file.size || 0,
                },
                { immediate: true }
              );
            } catch (err) {
              failed++;
              queue?.upsertJob(
                {
                  id,
                  status: 'error',
                  stage: 'นำเข้าไม่สำเร็จ',
                  error: err.message,
                },
                { immediate: true }
              );
            }
          }
          if (completed > 0) {
            showToast(`นำเข้า ${completed} ไฟล์เก็บลงเครื่องนี้แล้ว!`, 'success');
            setTimeout(() => window.location.reload(), 650);
          } else if (failed > 0) {
            showToast(`นำเข้าไม่สำเร็จ ${failed} ไฟล์`, 'error');
          }
        } finally {
          impBtn.disabled = false;
          impBtn.textContent = '+ นำเข้าไฟล์วิดีโอจากเครื่องนี้';
          impInp.value = '';
        }
      });
    }

    // Background PC server availability check + live auto-connect watcher
    let watcherBusy = false;
    const isVideoPlaying = () => {
      const v = $('#cinemaVideo');
      return Boolean(v && !v.paused && !v.ended);
    };

    const refreshServerConnectionState = async (allowAutoSwitch = false) => {
      if (watcherBusy) return;
      watcherBusy = true;
      try {
        const statusEl = $('#webModeStatus');
        const currentUrl = getConfiguredServerUrl();
        const currentLocal = isLocalMode();

        if (currentLocal) {
          if (allowAutoSwitch && isHostedRemoteFrontend() && !isManualLocalSession() && !isVideoPlaying()) {
            const discovered = await discoverServer(true);
            if (discovered) {
              setMode('server');
              showToast('🟢 พบเซิร์ฟเวอร์หลักแล้ว กำลังเชื่อมต่ออัตโนมัติ...', 'success');
              setTimeout(() => window.location.reload(), 350);
              return;
            }
          }
          let ok = await pingServer(currentUrl, 8000, { fast: true, retries: 1 });
          if (!ok && isHostedRemoteFrontend()) {
            const mainServer = await fetchMainServerUrl();
            if (mainServer && mainServer !== currentUrl) ok = await pingServer(mainServer, 8000, { fast: true, retries: 1 });
          }
          if (statusEl) {
            statusEl.textContent = ok
              ? '🟢 PC ออนไลน์ (กดสลับเพื่อเชื่อมต่อได้)'
              : '⚪ โหมดออฟไลน์ส่วนตัว (รอเซิร์ฟเวอร์หลักเปิด)';
          }
        } else {
          // Follow a newly designated PC even while the former PC is still online.
          if (allowAutoSwitch && isHostedRemoteFrontend() && !isVideoPlaying()) {
            const main = await fetchMainServerUrl();
            if (main && main !== currentUrl && await pingServer(main, 8000, { fast: true, retries: 1 })) {
              localStorage.setItem(API_BASE_KEY, main);
              setMode('server');
              setTimeout(() => window.location.reload(), 350);
              return;
            }
          }
          const ok = await pingServer(currentUrl, 8000, { fast: true, retries: 1 });
          if (ok) {
            if (statusEl) statusEl.textContent = '🟢 เซิร์ฟเวอร์หลักออนไลน์';
            return;
          }
          // Current tunnel may have rotated; check for a fresh main server URL automatically.
          if (isHostedRemoteFrontend()) {
            const fresh = await discoverServer(true);
            if (fresh && fresh !== currentUrl && !isVideoPlaying()) {
              showToast('🔄 อัปเดตลิงก์เซิร์ฟเวอร์หลักอัตโนมัติแล้ว', 'success');
              setTimeout(() => window.location.reload(), 350);
              return;
            }
          }
          if (statusEl) statusEl.textContent = '🔴 ติดต่อ PC ไม่ได้ (สลับไปออฟไลน์ส่วนตัวได้)';
        }
      } finally {
        watcherBusy = false;
      }
    };

    refreshServerConnectionState(false);

    if (isHostedRemoteFrontend()) {
      setInterval(() => {
        if (document.visibilityState === 'visible') refreshServerConnectionState(true);
      }, 25000);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          // Give iPhone PWA a brief moment to restore WiFi/cellular sockets after waking from background.
          setTimeout(() => refreshServerConnectionState(true), 450);
        }
      });
      window.addEventListener('online', () => {
        setTimeout(() => refreshServerConnectionState(true), 350);
      });
    }
  }

  function setupVideoSaveOfflineBtn() {
    const infoEl = $('#playerInfoCard');
    if (!infoEl) return;

    const inject = () => {
      if (isLocalMode()) return;
      const actions = infoEl.querySelector('.player-info-actions');
      if (!actions || actions.querySelector('#webSaveVideoOfflineBtn')) return;
      const slug = infoEl.dataset.videoSlug || '';
      if (!slug) return;

      const btn = document.createElement('button');
      btn.id = 'webSaveVideoOfflineBtn';
      btn.type = 'button';
      btn.className = 'btn btn-primary btn-sm';
      btn.style.background = 'linear-gradient(135deg, #22c58b, #15996b)';
      btn.style.boxShadow = '0 4px 14px rgba(34, 197, 139, 0.28)';
      btn.textContent = '💾 โหลดเก็บลงเครื่องนี้ (ออฟไลน์)';
      btn.addEventListener('click', async () => {
        const serverBase = (localStorage.getItem(API_BASE_KEY) || '').trim().replace(/\/+$/, '') || window.location.origin;
        const pin = sessionStorage.getItem('xenmedia_admin_pin') || '';
        btn.disabled = true;
        btn.textContent = 'กำลังโหลดลงเครื่องนี้...';

        let banner = $('#webPullBanner');
        if (!banner) {
          banner = document.createElement('div');
          banner.id = 'webPullBanner';
          banner.className = 'web-pull-banner';
          document.body.appendChild(banner);
        }
        banner.innerHTML = '<strong>กำลังเตรียมดาวน์โหลดเก็บลงพื้นที่เครื่องนี้...</strong>';

        try {
          const res = await pullVideoFromServer(serverBase, slug, pin, (p) => {
            banner.innerHTML = `
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                <strong>💾 ${p.title}</strong>
                <span>${p.pct}%</span>
              </div>
              <div style="font-size:12px;color:#939bb0;margin-top:4px;">${p.label}</div>
              <div class="progress-bar" style="margin-top:8px;">
                <div class="progress-bar-fill" style="width:${p.pct}%"></div>
              </div>
            `;
          });
          showToast(`บันทึกเก็บลงเครื่องนี้เรียบร้อย! (ใหม่ ${res.saved}, ข้าม ${res.skipped})`, 'success');
          setTimeout(() => banner.remove(), 2500);
        } catch (err) {
          showToast(`โหลดลงเครื่องไม่สำเร็จ: ${err.message}`);
          setTimeout(() => banner.remove(), 3500);
        } finally {
          btn.disabled = false;
          btn.textContent = '💾 โหลดเก็บลงเครื่องนี้ (ออฟไลน์)';
        }
      });
      actions.prepend(btn);
    };

    const obs = new MutationObserver(inject);
    obs.observe(infoEl, { childList: true, subtree: true });
  }

  // Register Service Worker for offline web shell
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker
        .register('/sw.js')
        .then((reg) => reg.update().catch(() => {}))
        .catch(() => {});
    });
  }

  window.XenMediaWebLocal = {
    ready,
    isLocalMode,
    setMode,
    handleApi,
    captureVideoPoster,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', async () => {
      await ready;
      injectWebModeBar();
      setupVideoSaveOfflineBtn();
    });
  } else {
    ready.then(() => {
      injectWebModeBar();
      setupVideoSaveOfflineBtn();
    });
  }
})();
