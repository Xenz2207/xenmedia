(async () => {
  const urlServerParam = new URLSearchParams(window.location.search).get('server');
  if (urlServerParam && /^https?:\/\//i.test(urlServerParam.trim())) {
    localStorage.setItem('xenmedia_api_base', urlServerParam.trim().replace(/\/+$/, ''));
    sessionStorage.setItem('xenmedia_explicit_server', urlServerParam.trim().replace(/\/+$/, ''));
    window.XenMediaWebLocal?.setMode('server');
    try {
      const cleanUrl = new URL(window.location.href);
      cleanUrl.searchParams.delete('server');
      window.history.replaceState({}, '', cleanUrl.pathname + cleanUrl.search + cleanUrl.hash);
    } catch {}
  }

  await window.XenMediaWebLocal?.ready;

  const state = {
    view: 'library',
    apiBase: (localStorage.getItem('xenmedia_api_base') || '').replace(/\/+$/, ''),
    adminPin: sessionStorage.getItem('xenmedia_admin_pin') || '',
    adminVaultMode: false,
    pendingAdminAction: null,
    activeFilter: 'all',
    library: [],
    analyzed: null,
    selectedQuality: null,
    selectedEpisodes: new Set(),
    currentVideo: null,
    currentEpisode: null,
    currentProgress: null,
    activeCustomPlaylist: null,
    customPlaylists: [],
    playlistDraftSlugs: [],
    autoNext: localStorage.getItem('xenmedia_auto_next') !== '0',
    compatRetrySlug: '',
    livePreviewMode: false,
    hlsInstance: null,
    theaterMode: false,
    jobs: [],
    clientJobs: [],
    queueDrawerDismissed: false,
    inbox: [],
    sniffer: { active: false, browserName: '', url: '', pageTitle: '', blockedPopups: 0, streams: [] },
  };

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  // ---------- Utilities ----------
  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatDuration(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    if (!s) return '';
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
    return `${m}:${String(rem).padStart(2, '0')}`;
  }

  function formatBytes(bytes) {
    const b = Number(bytes) || 0;
    if (!b) return '';
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
    if (b < 1024 * 1024 * 1024) return `${(b / 1024 / 1024).toFixed(1)} MB`;
    return `${(b / 1024 / 1024 / 1024).toFixed(2)} GB`;
  }

  function sourceBadgeInfo(type) {
    if (type === 'youtube') return { label: 'YouTube', cls: 'yt' };
    if (type === 'hls') return { label: 'M3U8', cls: 'hls' };
    return { label: 'VIDEO', cls: '' };
  }

  function toast(msg, type = 'info') {
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = msg;
    $('#toastContainer').appendChild(el);
    setTimeout(() => el.remove(), 3800);
  }

  function apiUrl(urlPath) {
    if (!urlPath) return '';
    if (/^(https?|blob|data):/i.test(urlPath)) return urlPath;
    return `${state.apiBase}${urlPath}`;
  }

  function mediaUrlWithPin(urlPath) {
    const full = apiUrl(urlPath);
    if (!full || /^(blob|data):/i.test(full) || !state.adminPin) return full;
    const sep = full.includes('?') ? '&' : '?';
    return `${full}${sep}pin=${encodeURIComponent(state.adminPin)}`;
  }

  async function api(url, opts = {}) {
    if (window.XenMediaWebLocal && window.XenMediaWebLocal.isLocalMode()) {
      return window.XenMediaWebLocal.handleApi(url, opts, state.adminPin);
    }
    const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
    if (state.adminPin && !headers['X-Admin-Pin']) {
      headers['X-Admin-Pin'] = state.adminPin;
    }
    const res = await fetch(apiUrl(url), { ...opts, headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  // ---------- Admin PIN Modal (Same flow as XenHwa) ----------
  function openAdminPinModal({ title, desc, onConfirm }) {
    state.pendingAdminAction = onConfirm;
    $('#adminModalTitle').textContent = title || 'ยืนยันตัวตนผู้ดูแลระบบ';
    $('#adminModalDesc').textContent = desc || 'กรอกรหัสผู้ดูแลระบบเพื่อดำเนินการ';
    $('#adminPinInput').value = '';
    $('#adminPinError').classList.add('hidden');
    $('#adminPinModal').classList.remove('hidden');
    setTimeout(() => $('#adminPinInput').focus(), 50);
  }

  function closeAdminPinModal() {
    $('#adminPinModal').classList.add('hidden');
    state.pendingAdminAction = null;
  }

  function updateAdminNavUI() {
    const unlocked = Boolean(state.adminPin);
    $('#adminMainBtn').classList.toggle('unlocked', unlocked);
    $('#adminMainBtn').classList.toggle('active', state.adminVaultMode && state.view === 'library');
    $('#adminVaultBanner').classList.toggle('hidden', !state.adminVaultMode);
    $('#libraryHeading').textContent = state.adminVaultMode ? 'คลัง Admin (วิดีโอที่ซ่อนไว้)' : 'คลังสตรีมมิ่งส่วนตัว';
  }

  function requestToggleVideoHidden(slug, title, currentlyHidden) {
    const nextHidden = !currentlyHidden;
    openAdminPinModal({
      title: 'ยืนยันตัวตนผู้ดูแลระบบ',
      desc: 'กรอกรหัสผู้ดูแลระบบเพื่อดำเนินการ',
      onConfirm: async (pin) => {
        await api(`/api/videos/${encodeURIComponent(slug)}/hidden`, {
          method: 'POST',
          headers: { 'X-Admin-Pin': pin },
          body: JSON.stringify({ pin, hidden: nextHidden }),
        });
        toast(
          nextHidden ? `ซ่อน "${title}" ไว้ในคลัง Admin แล้ว` : `ย้าย "${title}" กลับคลังปกติแล้ว`,
          'success'
        );
        if (state.view === 'player' && state.currentVideo?.slug === slug) {
          if (nextHidden && !state.adminVaultMode) {
            stopPlayer();
            showView('library');
          } else {
            openPlayer(slug);
          }
        }
        await loadLibrary();
      },
    });
  }

  // ---------- Custom Playlists (Local Persistence) ----------
  const CUSTOM_PLAYLISTS_KEY = 'xenmedia_custom_playlists_v1';

  function loadCustomPlaylists() {
    try {
      const raw = JSON.parse(localStorage.getItem(CUSTOM_PLAYLISTS_KEY) || '[]');
      if (Array.isArray(raw)) {
        state.customPlaylists = raw.filter((p) => p && p.id && p.title && Array.isArray(p.slugs));
      }
    } catch {
      state.customPlaylists = [];
    }
  }

  function saveCustomPlaylists() {
    try {
      localStorage.setItem(CUSTOM_PLAYLISTS_KEY, JSON.stringify(state.customPlaylists));
    } catch {}
  }

  function resolveCustomPlaylistVideos(pl) {
    if (!pl || !Array.isArray(pl.slugs)) return [];
    const bySlug = new Map(state.library.map((v) => [v.slug, v]));
    return pl.slugs.map((s) => bySlug.get(s)).filter(Boolean);
  }

  function extractYouTubePlaylistId(rawUrl) {
    try {
      const u = new URL(String(rawUrl || '').trim());
      if (!/(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i.test(u.hostname)) return '';
      return (u.searchParams.get('list') || '').trim();
    } catch {
      return '';
    }
  }

  function openPlaylistModal(editId = '') {
    const existing = editId ? state.customPlaylists.find((p) => p.id === editId) : null;
    $('#playlistEditId').value = existing ? existing.id : '';
    $('#playlistModalTitle').textContent = existing ? 'แก้ไขเพลย์ลิสต์' : 'สร้างเพลย์ลิสต์สำหรับเล่นต่อเนื่อง';
    $('#playlistNameInput').value = existing ? existing.title : '';
    $('#deletePlaylistModalBtn').classList.toggle('hidden', !existing);
    const validSlugs = new Set(state.library.map((v) => v.slug));
    state.playlistDraftSlugs = existing ? existing.slugs.filter((s) => validSlugs.has(s)) : [];
    renderPlaylistModalChoices();
    $('#playlistModal').classList.remove('hidden');
    setTimeout(() => $('#playlistNameInput').focus(), 40);
  }

  function closePlaylistModal() {
    $('#playlistModal').classList.add('hidden');
  }

  function renderPlaylistModalChoices() {
    const bySlug = new Map(state.library.map((v) => [v.slug, v]));
    const picked = state.playlistDraftSlugs.map((s) => bySlug.get(s)).filter(Boolean);
    $('#playlistPickedCount').textContent = picked.length;

    const orderBox = $('#playlistSelectedOrder');
    if (picked.length > 0) {
      orderBox.classList.remove('hidden');
      orderBox.innerHTML = picked
        .map(
          (v, idx) => `
            <div class="playlist-order-item">
              <span class="playlist-order-num">${idx + 1}</span>
              <span class="playlist-order-title" title="${esc(v.title)}">${esc(v.title)}</span>
              <div class="playlist-order-btns">
                <button type="button" class="btn btn-ghost btn-sm" data-pl-move="${idx}" data-pl-dir="-1" ${idx === 0 ? 'disabled' : ''}>↑</button>
                <button type="button" class="btn btn-ghost btn-sm" data-pl-move="${idx}" data-pl-dir="1" ${idx === picked.length - 1 ? 'disabled' : ''}>↓</button>
                <button type="button" class="btn btn-ghost btn-sm" data-pl-remove="${esc(v.slug)}">✕</button>
              </div>
            </div>
          `
        )
        .join('');
    } else {
      orderBox.classList.add('hidden');
      orderBox.innerHTML = '';
    }

    const pickedSet = new Set(state.playlistDraftSlugs);
    const listEl = $('#playlistVideoChoices');
    if (state.library.length === 0) {
      listEl.innerHTML = '<div class="muted" style="text-align:center;padding:16px;font-size:13px;">ยังไม่มีวิดีโอในคลัง</div>';
      return;
    }
    listEl.innerHTML = state.library
      .map((v) => {
        const checked = pickedSet.has(v.slug) ? 'checked' : '';
        return `
          <label class="playlist-choice-item">
            <input type="checkbox" class="pl-choice-cb" value="${esc(v.slug)}" ${checked} />
            <span class="playlist-choice-title" title="${esc(v.title)}">${esc(v.title)}</span>
            <span class="muted" style="font-size:11.5px;flex-shrink:0;">${esc(formatDuration(v.duration) || (v.isPlaylist ? `${v.totalEpisodes} ตอน` : ''))}</span>
          </label>
        `;
      })
      .join('');
  }

  // ---------- View Navigation ----------
  function showView(name) {
    if (state.view === 'player' && name !== 'player') {
      stopPlayer();
    }
    state.view = name;
    $$('.view').forEach((v) => v.classList.remove('active'));
    $(`#view-${name}`).classList.add('active');
    $$('.nav-btn[data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
    window.scrollTo(0, 0);
  }

  // ---------- Library & Streaming Home ----------
  async function loadLibrary() {
    try {
      updateAdminNavUI();
      const endpoint = state.adminVaultMode ? '/api/library?mode=hidden' : '/api/library?mode=public';
      const data = await api(endpoint);
      state.library = data.videos || [];
      if (data.dataDir) {
        $('#storageBadge').textContent = data.dataDir;
        $('#heroStoragePath').textContent = data.dataDir;
      }
      renderLibrary();
    } catch (err) {
      toast(`โหลดคลังไม่สำเร็จ: ${err.message}`);
    }
  }

  function getActiveJobForSlug(slug) {
    if (!slug) return null;
    return (
      getMergedJobs().find(
        (j) => j.slug === slug && (j.status === 'running' || j.status === 'queued')
      ) || null
    );
  }

  function isTempPartialMedia(v) {
    const target = String(v?.mediaFile || v?.mediaUrl || '');
    return /\.(f\d+\.[a-z0-9]+|part|ytdl)$/i.test(target);
  }

  function syncDownloadingCardUI(job) {
    if (!job?.slug) return;
    const card = Array.from($$('#libraryGrid .video-card')).find((el) => el.dataset.playSlug === job.slug);
    if (!card) return;
    const pct = Math.max(0, Math.min(100, Math.round(Number(job.percent) || 0)));
    const badgeEl = card.querySelector('.card-badge-downloading');
    if (badgeEl) {
      badgeEl.textContent = job.status === 'queued' ? 'รอคิวโหลด' : `กำลังโหลด ${pct}%`;
    }
    const textEl = card.querySelector('.card-downloading-text');
    if (textEl) {
      textEl.textContent = job.stage || (job.status === 'queued' ? 'รอคิว...' : `กำลังดาวน์โหลด ${pct}%`);
    }
    const barEl = card.querySelector('.card-downloading-strip .progress-bar-fill');
    if (barEl) {
      barEl.classList.toggle('indeterminate', job.status === 'running' && pct <= 2);
      barEl.style.width = `${pct}%`;
    }
  }

  function renderHeroSpotlight(items) {
    const hero = $('#heroSpotlight');
    const q = ($('#librarySearch').value || '').trim();
    if (items.length === 0 || q || state.activeFilter !== 'all') {
      hero.classList.add('hidden');
      return;
    }

    const isReady = (v) => v.downloaded && !isTempPartialMedia(v) && !getActiveJobForSlug(v.slug);
    // Spotlight: most recently watched in-progress video, otherwise newest ready downloaded video
    const featured =
      items.find((v) => v.progress && v.progress.percent > 2 && v.progress.percent < 94 && isReady(v)) ||
      items.find((v) => isReady(v)) ||
      items.find((v) => v.downloaded) ||
      items[0];

    const activeJob = getActiveJobForSlug(featured.slug);
    const downloading = Boolean(activeJob || isTempPartialMedia(featured));
    const dlPct = Math.max(0, Math.min(100, Math.round(Number(activeJob?.percent) || 0)));
    const posterSrc = featured.posterLocalUrl ? mediaUrlWithPin(featured.posterLocalUrl) : featured.posterUrl || '';
    const srcInfo = sourceBadgeInfo(featured.sourceType);
    const pct = featured.progress?.percent || 0;
    const isResuming = !downloading && pct > 2 && pct < 95;
    const durText = formatDuration(featured.duration);

    hero.innerHTML = `
      ${posterSrc ? `<img class="hero-bg-img" src="${esc(posterSrc)}" alt="${esc(featured.title)}" />` : ''}
      <div class="hero-vignette"></div>
      <div class="hero-content">
        <div class="preview-meta-top">
          ${downloading ? `<span class="pill pill-running">${activeJob?.status === 'queued' ? 'รอคิวโหลด' : `กำลังดาวน์โหลด ${dlPct}%`}</span>` : ''}
          <span class="pill pill-source">${esc(srcInfo.label)}</span>
          ${featured.resolution ? `<span class="pill pill-accent">${esc(featured.resolution)}</span>` : ''}
          ${durText ? `<span class="pill">${esc(durText)}</span>` : ''}
          ${featured.isPlaylist ? `<span class="pill pill-success">${featured.downloadedEpisodes}/${featured.totalEpisodes} ตอน</span>` : ''}
          ${featured.category ? `<span class="pill">${esc(featured.category)}</span>` : ''}
        </div>
        <h2>${esc(featured.title)}</h2>
        ${featured.description ? `<p class="hero-desc">${esc(featured.description)}</p>` : ''}
        ${
          downloading
            ? `<div class="hero-progress-wrap">
                 <div class="progress-bar" style="flex:1;"><div class="progress-bar-fill active ${activeJob?.status === 'running' && dlPct <= 2 ? 'indeterminate' : ''}" style="width:${dlPct}%"></div></div>
                 <span>${esc(activeJob?.stage || 'กำลังดาวน์โหลด...')}</span>
               </div>`
            : isResuming
            ? `<div class="hero-progress-wrap">
                 <div class="progress-bar" style="flex:1;"><div class="progress-bar-fill" style="width:${pct}%"></div></div>
                 <span>ดูไปแล้ว ${pct}%</span>
               </div>`
            : ''
        }
        <div class="hero-actions">
          ${
            downloading && !featured.isPlaylist
              ? `<button class="btn btn-primary btn-lg" data-open-queue="1">
                   <span>กำลังดาวน์โหลด (${dlPct}%) — ดูคิวงาน</span>
                 </button>`
              : `<button class="btn btn-primary btn-lg" data-play-slug="${esc(featured.slug)}">
                   <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>
                   <span>${isResuming ? 'ดูต่อทันที' : 'เล่นทันที'}</span>
                 </button>`
          }
          <button class="btn btn-secondary btn-lg" data-admin-slug="${esc(featured.slug)}" data-admin-title="${esc(featured.title)}" data-admin-hidden="${featured.hidden ? '1' : '0'}">
            🛡 จัดการสิทธิ์ (Admin)
          </button>
        </div>
      </div>
    `;
    hero.classList.remove('hidden');
  }

  function renderContinueRail(items) {
    const sec = $('#continueSection');
    const rail = $('#continueRail');
    const q = ($('#librarySearch').value || '').trim();
    const inProgress = items
      .filter((v) => v.downloaded && v.progress && v.progress.percent > 1 && v.progress.percent < 95)
      .sort((a, b) => new Date(b.progress.updatedAt || 0) - new Date(a.progress.updatedAt || 0));

    if (inProgress.length === 0 || q || state.activeFilter !== 'all') {
      sec.classList.add('hidden');
      return;
    }

    sec.classList.remove('hidden');
    rail.innerHTML = inProgress
      .slice(0, 10)
      .map((v) => {
        const posterSrc = v.posterLocalUrl ? mediaUrlWithPin(v.posterLocalUrl) : v.posterUrl || '';
        const pct = v.progress.percent || 0;
        const remaining = Math.max(0, (v.progress.duration || v.duration || 0) - (v.progress.currentTime || 0));
        return `
          <article class="continue-card" data-play-slug="${esc(v.slug)}">
            <div class="thumb-wrap">
              ${
                posterSrc
                  ? `<img class="thumb-img" src="${esc(posterSrc)}" alt="${esc(v.title)}" loading="lazy" />`
                  : `<div class="thumb-placeholder"><svg viewBox="0 0 24 24" width="36" height="36" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg></div>`
              }
              <div class="thumb-play-hover"><div class="play-circle"><svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg></div></div>
              ${remaining > 0 ? `<span class="card-duration-bl">เหลือ ${esc(formatDuration(remaining))}</span>` : ''}
              <div class="card-progress-bar"><div class="card-progress-fill" style="width:${pct}%"></div></div>
            </div>
            <div class="card-body">
              <h3 class="card-title">${esc(v.title)}</h3>
              <div class="card-meta-row">
                <span class="card-channel">${esc(v.progress.episodeTitle || v.channel || v.sourceHost || 'Local')}</span>
                <span>${pct}%</span>
              </div>
            </div>
          </article>
        `;
      })
      .join('');
  }

  function renderLibrary() {
    const q = ($('#librarySearch').value || '').trim().toLowerCase();
    const sortBy = $('#librarySort').value;

    renderHeroSpotlight(state.library);
    renderContinueRail(state.library);

    let items = state.library.filter((v) => {
      if (state.activeFilter === 'continue') {
        if (!(v.progress && v.progress.percent > 1 && v.progress.percent < 95)) return false;
      } else if (state.activeFilter === 'youtube') {
        if (v.sourceType !== 'youtube') return false;
      } else if (state.activeFilter === 'hls') {
        if (v.sourceType !== 'hls') return false;
      } else if (state.activeFilter === 'playlist') {
        if (!v.isPlaylist) return false;
      }

      if (!q) return true;
      return (
        (v.title || '').toLowerCase().includes(q) ||
        (v.channel || '').toLowerCase().includes(q) ||
        (v.category || '').toLowerCase().includes(q) ||
        (v.tags || []).some((t) => t.toLowerCase().includes(q))
      );
    });

    if (sortBy === 'title') {
      items.sort((a, b) => (a.title || '').localeCompare(b.title || '', 'th'));
    } else if (sortBy === 'recent') {
      items.sort((a, b) => new Date(b.progress?.updatedAt || 0) - new Date(a.progress?.updatedAt || 0));
    } else if (sortBy === 'duration') {
      items.sort((a, b) => (b.duration || 0) - (a.duration || 0));
    } else {
      items.sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
    }

    const totalSize = state.library.reduce((acc, v) => acc + (v.fileSize || 0), 0);
    const readyCount = state.library.filter((v) => v.downloaded).length;
    $('#libraryStats').textContent = `${state.library.length} รายการ • พร้อมเล่นออฟไลน์ ${readyCount} เรื่อง${
      totalSize ? ` • พื้นที่ใช้ไป ${formatBytes(totalSize)}` : ''
    }`;

    const grid = $('#libraryGrid');
    const empty = $('#libraryEmpty');

    const customPlaylistCards =
      !state.adminVaultMode && (state.activeFilter === 'all' || state.activeFilter === 'playlist')
        ? state.customPlaylists
            .map((pl) => ({ pl, videos: resolveCustomPlaylistVideos(pl) }))
            .filter(({ pl, videos }) => {
              if (videos.length === 0) return false;
              if (!q) return true;
              return (
                pl.title.toLowerCase().includes(q) ||
                videos.some((v) => (v.title || '').toLowerCase().includes(q))
              );
            })
        : [];

    if (items.length === 0 && customPlaylistCards.length === 0) {
      grid.innerHTML = '';
      $('#emptyTitle').textContent = state.adminVaultMode
        ? 'ยังไม่มีวิดีโอที่ซ่อนไว้ในคลัง Admin'
        : q || state.activeFilter !== 'all'
        ? 'ไม่พบวิดีโอตามตัวกรองที่เลือก'
        : 'ยังไม่มีวิดีโอในคลัง';
      empty.classList.remove('hidden');
      return;
    }

    empty.classList.add('hidden');
    const customPlHtml = customPlaylistCards
      .map(({ pl, videos }) => {
        const first = videos[0];
        const posterSrc = first?.posterLocalUrl ? mediaUrlWithPin(first.posterLocalUrl) : first?.posterUrl || '';
        const totalDur = formatDuration(videos.reduce((acc, v) => acc + (v.duration || 0), 0));
        const totalBytes = videos.reduce((acc, v) => acc + (v.fileSize || 0), 0);
        return `
          <article class="video-card is-playlist-card" data-play-custom-pl="${esc(pl.id)}">
            <div class="thumb-wrap">
              ${
                posterSrc
                  ? `<img class="thumb-img" src="${esc(posterSrc)}" alt="${esc(pl.title)}" loading="lazy" />`
                  : `<div class="thumb-placeholder"><svg viewBox="0 0 24 24" width="42" height="42" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg></div>`
              }
              <div class="thumb-play-hover">
                <div class="play-circle">
                  <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>
                </div>
              </div>
              <div class="card-badges-tl">
                <span class="card-badge-playlist">PLAYLIST</span>
              </div>
              <span class="card-badge-tr">${videos.length} รายการ</span>
              ${totalDur ? `<span class="card-duration-bl">${esc(totalDur)}</span>` : ''}
              <button
                class="card-admin-btn"
                data-edit-custom-pl="${esc(pl.id)}"
                title="แก้ไขเพลย์ลิสต์"
              >✏</button>
            </div>
            <div class="card-body">
              <h3 class="card-title" title="${esc(pl.title)}">${esc(pl.title)}</h3>
              <div class="card-meta-row">
                <span class="card-channel">เพลย์ลิสต์ส่วนตัว • เล่นต่อเนื่อง</span>
                <span>${esc(formatBytes(totalBytes))}</span>
              </div>
            </div>
          </article>
        `;
      })
      .join('');

    grid.innerHTML =
      customPlHtml +
      items
      .map((v) => {
        const posterSrc = v.posterLocalUrl ? mediaUrlWithPin(v.posterLocalUrl) : v.posterUrl || '';
        const srcInfo = sourceBadgeInfo(v.sourceType);
        const dur = formatDuration(v.duration);
        const pct = v.progress?.percent || 0;
        const isHidden = Boolean(v.hidden);
        const activeJob = getActiveJobForSlug(v.slug);
        const isDownloading = Boolean(activeJob || isTempPartialMedia(v));
        const dlPct = Math.max(0, Math.min(100, Math.round(Number(activeJob?.percent) || 0)));
        const topRight = v.isPlaylist
          ? `${v.downloadedEpisodes}/${v.totalEpisodes} ตอน`
          : v.resolution || (v.audioOnly ? 'MP3' : '');

        return `
          <article class="video-card ${v.isPlaylist ? 'is-playlist-card' : ''}" data-play-slug="${esc(v.slug)}">
            <div class="thumb-wrap">
              ${
                posterSrc
                  ? `<img class="thumb-img" src="${esc(posterSrc)}" alt="${esc(v.title)}" loading="lazy" />`
                  : `<div class="thumb-placeholder"><svg viewBox="0 0 24 24" width="42" height="42" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg></div>`
              }
              <div class="thumb-play-hover">
                <div class="play-circle">
                  <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>
                </div>
              </div>
              <div class="card-badges-tl">
                ${
                  isDownloading
                    ? `<span class="card-badge-downloading">${activeJob?.status === 'queued' ? 'รอคิวโหลด' : `กำลังโหลด ${dlPct}%`}</span>`
                    : v.isPlaylist
                    ? '<span class="card-badge-playlist">PLAYLIST</span>'
                    : v.downloaded
                    ? '<span class="card-badge-offline">OFFLINE</span>'
                    : ''
                }
                <span class="card-badge-src ${srcInfo.cls}">${esc(srcInfo.label)}</span>
              </div>
              ${topRight ? `<span class="card-badge-tr">${esc(topRight)}</span>` : ''}
              ${!isDownloading && dur ? `<span class="card-duration-bl">${esc(dur)}</span>` : ''}
              <button
                class="card-admin-btn ${isHidden ? 'is-hidden-item' : ''}"
                data-admin-slug="${esc(v.slug)}"
                data-admin-title="${esc(v.title)}"
                data-admin-hidden="${isHidden ? '1' : '0'}"
                title="จัดการสิทธิ์วิดีโอ (Admin)"
              >
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><rect x="9" y="11" width="6" height="5" rx="1"/><path d="M10 11V9a2 2 0 1 1 4 0v2"/></svg>
              </button>
              ${
                isDownloading
                  ? `<div class="card-downloading-strip">
                       <div class="card-downloading-text">${esc(activeJob?.stage || 'กำลังดาวน์โหลดไฟล์...')}</div>
                       <div class="progress-bar"><div class="progress-bar-fill active ${activeJob?.status === 'running' && dlPct <= 2 ? 'indeterminate' : ''}" style="width:${dlPct}%"></div></div>
                     </div>`
                  : pct > 0
                  ? `<div class="card-progress-bar"><div class="card-progress-fill" style="width:${pct}%"></div></div>`
                  : ''
              }
            </div>
            <div class="card-body">
              <h3 class="card-title" title="${esc(v.title)}">${esc(v.title)}</h3>
              <div class="card-meta-row">
                <span class="card-channel">${esc(v.channel || v.sourceHost || 'Local')}</span>
                <span>${esc(formatBytes(v.fileSize) || v.category || '')}</span>
              </div>
            </div>
          </article>
        `;
      })
      .join('');
  }

  // ---------- Analyze & Download (YouTube + M3U8 FetchV-Style) ----------
  function collectCustomHeaders() {
    const headers = {};
    const referer = ($('#headerRefererInput').value || '').trim();
    const origin = ($('#headerOriginInput').value || '').trim();
    const cookie = ($('#headerCookieInput').value || '').trim();
    if (referer) headers.Referer = referer;
    if (origin) headers.Origin = origin;
    if (cookie) headers.Cookie = cookie;
    return headers;
  }

  async function analyzeInputUrl(url, extraHeaders = null, customTitle = '', customPoster = '') {
    const btn = $('#analyzeBtn');
    const errBox = $('#analyzeError');
    errBox.classList.add('hidden');
    btn.disabled = true;
    btn.textContent = 'กำลังวิเคราะห์...';

    try {
      const headers = { ...collectCustomHeaders(), ...(extraHeaders || {}) };
      const title = customTitle || ($('#customTitleInput').value || '').trim();
      const data = await api('/api/analyze', {
        method: 'POST',
        body: JSON.stringify({ url, headers, title, posterUrl: customPoster }),
      });

      state.analyzed = data;
      state.selectedQuality = (data.qualities && data.qualities[0]) || { id: 'best', label: 'สูงสุด' };
      state.selectedEpisodes = new Set((data.episodes || []).filter((e) => !e.downloaded).map((e) => String(e.id)));
      if (data.isPlaylist && state.selectedEpisodes.size === 0) {
        state.selectedEpisodes = new Set((data.episodes || []).map((e) => String(e.id)));
      }
      renderAnalyzeResult();
    } catch (err) {
      errBox.innerHTML = `
        <div>${esc(err.message)}</div>
        <div class="alert-action-row">
          <button type="button" class="btn btn-sm btn-sniffer" id="errOpenSnifferBtn">
            🕵️ เปิดหน้าต่างไม่ระบุตัวตนเพื่อข้ามโฆษณาและจับ M3U8
          </button>
        </div>
      `;
      errBox.classList.remove('hidden');
      $('#errOpenSnifferBtn')?.addEventListener('click', () => openBrowserSniffer(url));
      $('#analyzeResult').classList.add('hidden');
    } finally {
      btn.disabled = false;
      btn.textContent = 'ตรวจสอบลิงก์';
    }
  }

  function renderAnalyzeResult() {
    const d = state.analyzed;
    if (!d) return;
    $('#analyzeResult').classList.remove('hidden');

    // Detected streams from webpage sniffing
    if (Array.isArray(d.detectedStreams) && d.detectedStreams.length > 1) {
      $('#detectedStreamsBox').classList.remove('hidden');
      $('#detectedStreamsList').innerHTML = d.detectedStreams
        .map(
          (s, i) => `
            <button type="button" class="btn btn-sm ${s.url === d.sourceUrl ? 'btn-primary' : 'btn-secondary'}" data-switch-stream="${esc(s.url)}">
              ${s.type === 'hls' ? 'M3U8' : 'MP4'} #${i + 1}
            </button>
          `
        )
        .join('');
    } else {
      $('#detectedStreamsBox').classList.add('hidden');
    }

    // Poster
    if (d.posterUrl) {
      $('#previewPoster').src = d.posterUrl;
      $('#previewPoster').classList.remove('hidden');
      $('#previewPosterFallback').classList.add('hidden');
    } else {
      $('#previewPoster').classList.add('hidden');
      $('#previewPosterFallback').classList.remove('hidden');
    }

    const dur = formatDuration(d.duration);
    $('#previewDuration').textContent = dur;
    $('#previewDuration').classList.toggle('hidden', !dur);

    const srcInfo = sourceBadgeInfo(d.sourceType);
    $('#previewSourceType').textContent = d.isPlaylist ? `${srcInfo.label} PLAYLIST (${d.episodes.length})` : srcInfo.label;
    $('#previewHost').textContent = d.sourceHost || '';
    $('#previewResolution').textContent = d.resolution || '';
    $('#previewResolution').classList.toggle('hidden', !d.resolution);

    if (d.encrypted) {
      $('#previewEncrypted').textContent = `เข้ารหัส ${d.encryptionMethod || 'AES-128'} (ถอดรหัสอัตโนมัติ)`;
      $('#previewEncrypted').classList.remove('hidden');
    } else if (d.sourceType === 'hls' && d.segmentCount) {
      $('#previewEncrypted').textContent = `${d.segmentCount} segments`;
      $('#previewEncrypted').classList.remove('hidden');
    } else {
      $('#previewEncrypted').classList.add('hidden');
    }

    $('#previewInLibrary').classList.toggle('hidden', !d.alreadyInLibrary);
    $('#analyzedTitleInput').value = d.title || '';
    $('#analyzedCategoryInput').value = d.category || (d.sourceType === 'youtube' ? 'YouTube' : 'HLS / M3U8');
    $('#previewChannel').textContent = d.channel ? `ช่อง / แหล่งที่มา: ${d.channel}` : '';
    $('#previewDesc').textContent = d.description || 'ไม่มีคำอธิบาย';

    // Qualities
    const qualities = d.qualities || [];
    $('#qualityOptions').innerHTML = qualities
      .map((q, idx) => {
        const selected = state.selectedQuality && state.selectedQuality.id === q.id;
        const subParts = [];
        if (q.estimatedBytes) subParts.push(`~${formatBytes(q.estimatedBytes)}`);
        if (q.codecs) subParts.push(q.codecs.split(',')[0]);
        return `
          <button type="button" class="quality-option ${selected ? 'selected' : ''}" data-quality-idx="${idx}">
            <span>${esc(q.label)}</span>
            ${subParts.length ? `<span class="quality-sub">${esc(subParts.join(' • '))}</span>` : ''}
          </button>
        `;
      })
      .join('');

    // Separate HLS Audio tracks (FetchV-style)
    if (d.sourceType === 'hls' && Array.isArray(d.audioTracks) && d.audioTracks.length > 0) {
      $('#hlsAudioWrap').classList.remove('hidden');
      $('#hlsAudioSelect').innerHTML =
        `<option value="">อัตโนมัติ (ตามสตรีมหลัก)</option>` +
        d.audioTracks
          .map((a) => `<option value="${esc(a.uri)}">${esc(a.name)} ${a.language ? `(${esc(a.language)})` : ''}</option>`)
          .join('');
    } else {
      $('#hlsAudioWrap').classList.add('hidden');
    }

    // Live Preview button for HLS / Direct streams
    $('#livePreviewBtn').classList.toggle('hidden', !(d.sourceType === 'hls' || d.sourceType === 'direct'));

    // Offer 1-click full playlist analysis if user pasted a YouTube watch?v=...&list=... URL
    const inputListId = extractYouTubePlaylistId($('#urlInput').value || d.sourceUrl);
    const asPlBtn = $('#analyzeAsPlaylistBtn');
    if (asPlBtn) {
      const showSwitchToPl = !d.isPlaylist && d.sourceType === 'youtube' && Boolean(inputListId);
      asPlBtn.classList.toggle('hidden', !showSwitchToPl);
      asPlBtn.dataset.listId = showSwitchToPl ? inputListId : '';
    }

    const dlBtnSpan = $('#startDownloadBtn span');
    if (dlBtnSpan) {
      dlBtnSpan.textContent = d.isPlaylist ? 'ดาวน์โหลดเก็บเป็นเพลย์ลิสต์' : 'ดาวน์โหลดเก็บเข้าคลัง';
    }

    // Playlist Episode Picker
    if (d.isPlaylist && Array.isArray(d.episodes) && d.episodes.length > 0) {
      $('#playlistPickerBox').classList.remove('hidden');
      renderEpisodePicker();
    } else {
      $('#playlistPickerBox').classList.add('hidden');
    }
  }

  function renderEpisodePicker() {
    const d = state.analyzed;
    if (!d || !d.episodes) return;
    $('#selectedEpisodeCount').textContent = state.selectedEpisodes.size;
    $('#analyzeEpisodeList').innerHTML = d.episodes
      .map((ep) => {
        const checked = state.selectedEpisodes.has(String(ep.id)) ? 'checked' : '';
        return `
          <label class="picker-item ${ep.downloaded ? 'is-downloaded' : ''}">
            <input type="checkbox" class="ep-checkbox" value="${esc(ep.id)}" ${checked} />
            <span class="status-dot ${ep.downloaded ? 'done' : ''}"></span>
            <span class="picker-item-title" title="${esc(ep.title)}">#${ep.index} ${esc(ep.title)}</span>
            <span class="muted" style="font-size:11.5px;">${esc(formatDuration(ep.duration))}</span>
          </label>
        `;
      })
      .join('');
  }

  async function executeDownload(pinOverride = null) {
    const d = state.analyzed;
    if (!d) return;
    const hideOnDownload = $('#downloadHiddenCheck').checked;
    const title = ($('#analyzedTitleInput').value || '').trim() || d.title;
    const category = ($('#analyzedCategoryInput').value || '').trim();
    const q = state.selectedQuality || { id: 'best', label: 'สูงสุด' };
    const headers = { ...(d.headers || {}), ...collectCustomHeaders() };
    const concurrency = Number($('#hlsConcurrencySelect').value) || 4;
    const audioUrl = !$('#hlsAudioWrap').classList.contains('hidden') ? $('#hlsAudioSelect').value || null : null;

    if (d.isPlaylist && state.selectedEpisodes.size === 0) {
      toast('กรุณาเลือกอย่างน้อย 1 วิดีโอในเพลย์ลิสต์');
      return;
    }

    const reqHeaders = {};
    if (pinOverride) reqHeaders['X-Admin-Pin'] = pinOverride;

    const { job } = await api('/api/download', {
      method: 'POST',
      headers: reqHeaders,
      body: JSON.stringify({
        url: d.sourceUrl,
        analyzedData: d,
        title,
        category,
        quality: d.sourceType === 'hls' ? 'best' : q.id,
        qualityLabel: q.label,
        variantUrl: d.sourceType === 'hls' ? q.variantUrl || q.id : null,
        audioUrl,
        headers,
        concurrency,
        selectedEpisodeIds: d.isPlaylist ? Array.from(state.selectedEpisodes) : null,
        hidden: hideOnDownload,
        pin: pinOverride || state.adminPin || undefined,
      }),
    });

    toast(`เริ่มดาวน์โหลด "${job.title}" แล้ว!`, 'success');
    $('#queueDrawer').classList.remove('hidden');
  }

  // ---------- Incognito / Private Browser M3U8 Sniffer ----------
  async function openBrowserSniffer(targetUrl = '') {
    const url = (targetUrl || $('#urlInput').value || '').trim();
    if (!url || !/^https?:\/\//i.test(url)) {
      toast('กรุณาวางลิงก์หน้าเว็บดูหนังในช่อง URL ก่อน');
      $('#urlInput').focus();
      return;
    }
    const btn = $('#openSnifferBtn');
    btn.disabled = true;
    btn.textContent = 'กำลังเปิดโหมดไม่ระบุตัวตน...';
    try {
      const res = await api('/api/sniffer/open', {
        method: 'POST',
        body: JSON.stringify({ url, blockPopups: true, headless: false }),
      });
      state.sniffer = res.sniffer;
      renderSnifferPanel();
      toast(`เปิด ${res.sniffer.browserName || 'เบราว์เซอร์'} โหมดไม่ระบุตัวตนแล้ว! กดเล่น/ข้ามโฆษณาได้เลย`, 'success');
    } catch (err) {
      toast(`เปิดเบราว์เซอร์ไม่สำเร็จ: ${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = '🕵️ เปิดโหมดไม่ระบุตัวตนจับ M3U8';
    }
  }

  function renderSnifferPanel() {
    const s = state.sniffer || {};
    const panel = $('#snifferPanel');
    const allStreams = Array.isArray(s.streams) ? s.streams : [];
    const hideAds = Boolean($('#hideAdsCheck')?.checked);

    if (!s.active && allStreams.length === 0) {
      panel.classList.add('hidden');
      return;
    }

    panel.classList.remove('hidden');
    $('#snifferPulseDot').classList.toggle('live', Boolean(s.active));
    $('#snifferTitle').textContent = s.active
      ? `🕵️ ${s.browserName || 'Browser'} โหมดไม่ระบุตัวตน (กำลังดักจับ M3U8)${s.pageTitle ? ` — ${s.pageTitle}` : ''}`
      : '🕵️ รายการสตรีมที่ดักจับได้';

    $('#closeSnifferBtn').classList.toggle('hidden', !s.active);

    const popupBadge = $('#snifferPopupBadge');
    if (s.blockedPopups > 0) {
      popupBadge.textContent = `🛡 บล็อกป๊อปอัปโฆษณา ${s.blockedPopups} ครั้ง`;
      popupBadge.classList.remove('hidden');
    } else {
      popupBadge.classList.add('hidden');
    }

    const visible = hideAds ? allStreams.filter((x) => !x.likelyAd) : allStreams;
    const hiddenAdCount = allStreams.length - visible.length;
    const listEl = $('#snifferStreamList');

    if (visible.length === 0) {
      listEl.innerHTML = `
        <div class="muted" style="text-align:center;padding:18px;font-size:13px;">
          ${
            s.active
              ? `กำลังรอรับสัญญาณ .m3u8... กรุณากด <strong>Play</strong> และข้ามโฆษณาในหน้าต่าง ${esc(s.browserName || 'เบราว์เซอร์')}`
              : 'ไม่พบสตรีมหลัก'
          }
          ${hiddenAdCount > 0 ? `<div style="margin-top:6px;font-size:12px;">(กรองซ่อนคลิปโฆษณาไว้ ${hiddenAdCount} รายการ — เอาติ๊ก "ซ่อนโฆษณา" ออกหากต้องการดู)</div>` : ''}
        </div>
      `;
      return;
    }

    listEl.innerHTML = visible
      .map((item) => {
        const dur = formatDuration(item.duration);
        const typeLabel = item.type === 'hls' ? 'HLS M3U8' : item.type === 'mpd' ? 'DASH MPD' : 'MP4 / VIDEO';
        const hasHeaders = Boolean(item.headers && (item.headers.Referer || item.headers.Cookie));
        return `
          <div class="sniffer-card ${item.recommended ? 'recommended' : ''} ${item.likelyAd ? 'likely-ad' : ''}">
            <div class="sniffer-card-main">
              <div class="sniffer-card-badges">
                ${item.recommended ? '<span class="pill pill-success">⭐ วิดีโอหลัก (แนะนำ)</span>' : ''}
                ${item.likelyAd ? '<span class="pill pill-warn">⚠ อาจเป็นโฆษณา</span>' : ''}
                <span class="pill pill-source">${esc(typeLabel)}</span>
                ${item.isMaster ? '<span class="pill pill-accent">Master (เลือกความชัดได้)</span>' : ''}
                ${item.resolution ? `<span class="pill pill-accent">${esc(item.resolution)}</span>` : ''}
                ${dur ? `<span class="pill">${esc(dur)}</span>` : ''}
                ${item.size ? `<span class="pill">${esc(formatBytes(item.size))}</span>` : ''}
                ${hasHeaders ? '<span class="pill">Headers ✓</span>' : ''}
              </div>
              <div class="sniffer-card-url" title="${esc(item.url)}">${esc(item.url)}</div>
            </div>
            <div class="sniffer-card-actions">
              <button type="button" class="btn btn-sm btn-primary" data-sniffer-dl="${esc(item.id)}">⬇ โหลดทันที</button>
              <button type="button" class="btn btn-sm btn-secondary" data-sniffer-analyze="${esc(item.id)}">⚡ เลือกความชัด / พรีวิว</button>
              <button type="button" class="btn btn-sm btn-ghost" data-sniffer-copy="${esc(item.id)}">คัดลอก</button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  // ---------- Extension Inbox ----------
  function renderInbox() {
    const box = $('#extensionInboxBox');
    const badge = $('#inboxCountBadge');
    badge.textContent = state.inbox.length;
    badge.classList.toggle('hidden', state.inbox.length === 0);

    if (state.inbox.length === 0) {
      box.classList.add('hidden');
      return;
    }

    box.classList.remove('hidden');
    $('#extensionInboxList').innerHTML = state.inbox
      .map(
        (item) => `
          <div class="inbox-item">
            <div class="inbox-item-main">
              <div class="inbox-item-title">${esc(item.title || item.url)}</div>
              <div class="inbox-item-url">${esc(item.url)}</div>
            </div>
            <div style="display:flex;gap:6px;flex-shrink:0;">
              <button class="btn btn-sm btn-primary" data-inbox-load="${esc(item.id)}">ดึงเข้าวิเคราะห์</button>
              <button class="btn btn-sm btn-ghost" data-inbox-del="${esc(item.id)}">✕</button>
            </div>
          </div>
        `
      )
      .join('');
  }

  // ---------- Cinema Player ----------
  let progressSaveTimer = null;

  function destroyHls() {
    if (state.hlsInstance) {
      try {
        state.hlsInstance.destroy();
      } catch {}
      state.hlsInstance = null;
    }
  }

  function stopPlayer() {
    clearTimeout(progressSaveTimer);
    destroyHls();
    const videoEl = $('#cinemaVideo');
    if (videoEl) {
      videoEl.pause();
      videoEl.removeAttribute('src');
      videoEl.load();
    }
    state.livePreviewMode = false;
  }

  function buildHlsProxyUrl(streamUrl, headers = {}) {
    const p = new URLSearchParams({ url: streamUrl });
    if (headers.Referer) p.set('referer', headers.Referer);
    if (headers.Origin) p.set('origin', headers.Origin);
    if (headers['User-Agent']) p.set('ua', headers['User-Agent']);
    if (headers.Cookie) p.set('cookie', headers.Cookie);
    return apiUrl(`/api/hls-proxy?${p.toString()}`);
  }

  function openLivePreview(analyzed) {
    stopPlayer();
    state.livePreviewMode = true;
    state.currentVideo = null;
    state.currentEpisode = null;
    state.activeCustomPlaylist = null;
    updatePlaylistNavControls();

    showView('player');
    $('#playerMainTitle').textContent = ($('#analyzedTitleInput').value || '').trim() || analyzed.title;
    $('#playerSubTitle').textContent = `Live Stream Preview • ${analyzed.sourceHost || ''}`;
    $('#playerAdminHideBtn').classList.add('hidden');
    $('#playerOverlayBadge').textContent = 'LIVE PREVIEW (ยังไม่บันทึกออฟไลน์)';
    $('#playerOverlayBadge').classList.remove('hidden');

    const q = state.selectedQuality;
    const targetUrl = (analyzed.sourceType === 'hls' && q?.variantUrl) ? q.variantUrl : analyzed.sourceUrl;
    const headers = { ...(analyzed.headers || {}), ...collectCustomHeaders() };
    const videoEl = $('#cinemaVideo');

    if (analyzed.sourceType === 'hls') {
      const proxied = buildHlsProxyUrl(targetUrl, headers);
      if (window.Hls && window.Hls.isSupported()) {
        const hls = new window.Hls();
        state.hlsInstance = hls;
        hls.loadSource(proxied);
        hls.attachMedia(videoEl);
        hls.on(window.Hls.Events.MANIFEST_PARSED, () => videoEl.play().catch(() => {}));
      } else if (videoEl.canPlayType('application/vnd.apple.mpegurl')) {
        videoEl.src = proxied;
        videoEl.play().catch(() => {});
      } else {
        toast('เบราว์เซอร์ไม่รองรับเล่น HLS สด กรุณากดดาวน์โหลดเก็บเป็น MP4');
      }
    } else {
      videoEl.src = targetUrl;
      videoEl.play().catch(() => {});
    }

    $('#playerInfoCard').innerHTML = `
      <div class="preview-meta-top">
        <span class="pill pill-source">LIVE PREVIEW</span>
        <span class="pill">${esc(analyzed.sourceHost || '')}</span>
      </div>
      <h1>${esc(($('#analyzedTitleInput').value || '').trim() || analyzed.title)}</h1>
      <div class="player-info-actions">
        <button class="btn btn-primary" id="previewTriggerDownloadBtn">⬇ ดาวน์โหลดวิดีโอนี้เก็บไว้ดูออฟไลน์</button>
        <button class="btn btn-secondary" id="previewBackDownloadBtn">← กลับหน้าตั้งค่าดาวน์โหลด</button>
      </div>
    `;
    $('#previewTriggerDownloadBtn')?.addEventListener('click', () => executeDownload().catch((e) => toast(e.message)));
    $('#previewBackDownloadBtn')?.addEventListener('click', () => showView('download'));

    $('#sidebarHeading').textContent = 'คลังวิดีโอของคุณ';
    renderUpNextSidebar(null);
  }

  function updatePlaylistNavControls() {
    const prevBtn = $('#prevEpBtn');
    const nextBtn = $('#nextEpBtn');
    const autoWrap = $('#autoNextWrap');
    const autoCheck = $('#autoNextCheck');
    const dlAllBtn = $('#sidebarDownloadAllBtn');
    if (autoCheck) autoCheck.checked = state.autoNext;

    if (state.activeCustomPlaylist) {
      const { items, index } = state.activeCustomPlaylist;
      const show = items.length > 1;
      prevBtn?.classList.toggle('hidden', !show);
      nextBtn?.classList.toggle('hidden', !show);
      autoWrap?.classList.toggle('hidden', !show);
      if (prevBtn) prevBtn.disabled = index <= 0;
      if (nextBtn) nextBtn.disabled = index >= items.length - 1;
      dlAllBtn?.classList.add('hidden');
      return;
    }

    const v = state.currentVideo;
    const ep = state.currentEpisode;
    if (v?.isPlaylist && Array.isArray(v.episodes) && v.episodes.length > 1) {
      const eps = v.episodes;
      const curIdx = ep ? eps.findIndex((e) => String(e.id) === String(ep.id)) : -1;
      const hasPrev = curIdx > 0 && eps.slice(0, curIdx).some((e) => e.downloaded);
      const hasNext = curIdx >= 0 && eps.slice(curIdx + 1).some((e) => e.downloaded);
      prevBtn?.classList.remove('hidden');
      nextBtn?.classList.remove('hidden');
      autoWrap?.classList.remove('hidden');
      if (prevBtn) prevBtn.disabled = !hasPrev;
      if (nextBtn) nextBtn.disabled = !hasNext;
      const undownloadedCount = eps.filter((e) => !e.downloaded && e.sourceUrl).length;
      if (dlAllBtn) {
        dlAllBtn.textContent = `⬇ โหลดที่เหลือ (${undownloadedCount})`;
        dlAllBtn.classList.toggle('hidden', undownloadedCount === 0);
      }
      return;
    }

    prevBtn?.classList.add('hidden');
    nextBtn?.classList.add('hidden');
    autoWrap?.classList.add('hidden');
    dlAllBtn?.classList.add('hidden');
  }

  function stepPlaylistEpisode(delta) {
    if (state.activeCustomPlaylist) {
      const nextIdx = state.activeCustomPlaylist.index + delta;
      if (nextIdx >= 0 && nextIdx < state.activeCustomPlaylist.items.length) {
        openCustomPlaylist(state.activeCustomPlaylist.id, nextIdx);
      }
      return;
    }
    const v = state.currentVideo;
    const ep = state.currentEpisode;
    if (!v?.isPlaylist || !ep) return;
    const eps = v.episodes || [];
    const curIdx = eps.findIndex((e) => String(e.id) === String(ep.id));
    if (curIdx < 0) return;
    const target =
      delta > 0
        ? eps.slice(curIdx + 1).find((e) => e.downloaded)
        : [...eps.slice(0, curIdx)].reverse().find((e) => e.downloaded);
    if (target) {
      openPlayer(v.slug, target.id);
    }
  }

  async function openCustomPlaylist(playlistId, itemIndex = 0) {
    const pl = state.customPlaylists.find((p) => p.id === playlistId);
    if (!pl) return toast('ไม่พบเพลย์ลิสต์นี้');
    const items = resolveCustomPlaylistVideos(pl);
    if (items.length === 0) return toast('ยังไม่มีวิดีโอที่พร้อมเล่นในเพลย์ลิสต์นี้');
    const idx = Math.max(0, Math.min(items.length - 1, Number(itemIndex) || 0));
    state.activeCustomPlaylist = { id: pl.id, title: pl.title, items, index: idx };
    await openPlayer(items[idx].slug, null, { keepCustomPlaylist: true });
  }

  async function openPlayer(slug, episodeId = null, opts = {}) {
    try {
      stopPlayer();
      if (!opts.keepCustomPlaylist) state.activeCustomPlaylist = null;
      const data = await api(`/api/videos/${encodeURIComponent(slug)}`);
      const v = data.video;
      const p = data.progress || {};
      state.currentVideo = v;
      state.currentProgress = p;
      state.livePreviewMode = false;

      // Pick episode to play
      let targetEp = null;
      if (episodeId) {
        targetEp = (v.episodes || []).find((e) => String(e.id) === String(episodeId));
      } else if (p.episodeId) {
        targetEp = (v.episodes || []).find((e) => String(e.id) === String(p.episodeId) && e.downloaded);
      }
      if (!targetEp) {
        targetEp = (v.episodes || []).find((e) => e.downloaded) || (v.episodes || [])[0] || null;
      }
      state.currentEpisode = targetEp;

      showView('player');
      $('#playerOverlayBadge').classList.add('hidden');
      $('#playerAdminHideBtn').classList.remove('hidden');
      $('#playerAdminHideBtn').textContent = '🛡 จัดการสิทธิ์ (Admin)';
      if (state.activeCustomPlaylist) {
        const cp = state.activeCustomPlaylist;
        $('#playerMainTitle').textContent = cp.title;
        $('#playerSubTitle').textContent = `รายการที่ ${cp.index + 1}/${cp.items.length}: ${v.title}`;
      } else {
        $('#playerMainTitle').textContent = v.title;
        $('#playerSubTitle').textContent = v.isPlaylist && targetEp
          ? `ตอนที่ ${targetEp.index}/${v.totalEpisodes || v.episodes?.length || 1}: ${targetEp.title}`
          : `${v.channel || v.sourceHost || 'Local'}${v.resolution ? ` • ${v.resolution}` : ''}`;
      }

      const videoEl = $('#cinemaVideo');
      const posterSrc = v.posterLocalUrl ? mediaUrlWithPin(v.posterLocalUrl) : v.posterUrl || '';
      if (posterSrc) videoEl.poster = posterSrc;
      else videoEl.removeAttribute('poster');

      if (targetEp && targetEp.mediaUrl) {
        state.compatRetrySlug = '';
        videoEl.src = mediaUrlWithPin(targetEp.mediaUrl);
        videoEl.load();
        videoEl.playbackRate = Number($('#playbackRateSelect').value) || 1;
        // Resume timestamp if returning to same episode and not finished
        const sameEp = !p.episodeId || String(p.episodeId) === String(targetEp.id);
        if (sameEp && p.currentTime > 5 && p.percent < 95) {
          videoEl.addEventListener(
            'loadedmetadata',
            () => {
              if (p.currentTime < videoEl.duration - 5) {
                videoEl.currentTime = p.currentTime;
              }
            },
            { once: true }
          );
        }
        videoEl.play().catch(() => {});
      } else {
        toast('วิดีโอนี้ยังไม่ได้ดาวน์โหลดไฟล์เสร็จสมบูรณ์');
      }

      renderPlayerInfo(v, targetEp);
      renderPlayerSidebar(v, targetEp);
      updatePlaylistNavControls();
    } catch (err) {
      toast(err.message);
    }
  }

  function renderPlayerInfo(v, ep) {
    const srcInfo = sourceBadgeInfo(v.sourceType);
    const dlHref = ep?.mediaUrl && !/^blob:/i.test(ep.mediaUrl)
      ? `${mediaUrlWithPin(ep.mediaUrl)}${mediaUrlWithPin(ep.mediaUrl).includes('?') ? '&' : '?'}download=1`
      : '';
    const codecs = [v.videoCodec, v.audioCodec].filter(Boolean).join(' / ');

    $('#playerInfoCard').dataset.videoSlug = v.slug || '';
    $('#playerInfoCard').innerHTML = `
      <div class="preview-meta-top">
        <span class="pill pill-source">${esc(srcInfo.label)}</span>
        ${v.resolution ? `<span class="pill pill-accent">${esc(v.resolution)}</span>` : ''}
        ${v.duration ? `<span class="pill">${esc(formatDuration(v.duration))}</span>` : ''}
        ${v.fileSize ? `<span class="pill">${esc(formatBytes(v.fileSize))}</span>` : ''}
        ${codecs ? `<span class="pill">${esc(codecs.toUpperCase())}</span>` : ''}
        ${v.category ? `<span class="pill">${esc(v.category)}</span>` : ''}
      </div>
      <h1>${esc(v.title)}</h1>
      <div class="muted" style="font-size:13px;">
        ช่อง / แหล่งที่มา: <strong>${esc(v.channel || v.sourceHost || 'Local')}</strong>
        ${v.sourceUrl ? ` • <a href="${esc(v.sourceUrl)}" target="_blank" rel="noopener" style="color:var(--accent-hover);">เปิดลิงก์ต้นทาง ↗</a>` : ''}
      </div>
      ${v.description ? `<div class="player-desc-box">${esc(v.description)}</div>` : ''}
      <div class="player-info-actions">
        ${dlHref ? `<a class="btn btn-secondary btn-sm" href="${esc(dlHref)}">⬇ บันทึกไฟล์ลงเครื่อง</a>` : ''}
        <button class="btn btn-secondary btn-sm" id="editMetaBtn">✏ แก้ไขข้อมูล</button>
        <button class="btn btn-secondary btn-sm" id="infoAdminHideBtn">🛡 จัดการสิทธิ์ (Admin)</button>
        <button class="btn btn-danger btn-sm" id="deleteVideoBtn">🗑 ลบวิดีโอ</button>
      </div>
    `;

    $('#editMetaBtn')?.addEventListener('click', () => {
      $('#editTitleInput').value = v.title || '';
      $('#editCategoryInput').value = v.category || '';
      $('#editChannelInput').value = v.channel || '';
      $('#editDescInput').value = v.description || '';
      $('#editMetaModal').classList.remove('hidden');
    });

    $('#infoAdminHideBtn')?.addEventListener('click', () => {
      requestToggleVideoHidden(v.slug, v.title, Boolean(v.hidden));
    });

    $('#deleteVideoBtn')?.addEventListener('click', async () => {
      if (!confirm(`ต้องการลบ "${v.title}" และไฟล์วิดีโอออกจากดิสก์หรือไม่?`)) return;
      try {
        await api(`/api/videos/${encodeURIComponent(v.slug)}`, { method: 'DELETE' });
        toast('ลบวิดีโอเรียบร้อยแล้ว', 'success');
        stopPlayer();
        showView('library');
        await loadLibrary();
      } catch (err) {
        toast(err.message);
      }
    });
  }

  function renderPlayerSidebar(v, activeEp) {
    if (state.activeCustomPlaylist) {
      const cp = state.activeCustomPlaylist;
      $('#sidebarHeading').textContent = `เพลย์ลิสต์: ${cp.title}`;
      $('#sidebarCount').textContent = `${cp.index + 1}/${cp.items.length} รายการ`;
      $('#sidebarList').innerHTML = cp.items
        .map((item, idx) => {
          const isCurrent = idx === cp.index;
          const thumb = item.posterLocalUrl ? mediaUrlWithPin(item.posterLocalUrl) : item.posterUrl || '';
          return `
            <div class="sidebar-item ${isCurrent ? 'active' : ''}" data-custom-pl-idx="${idx}">
              ${
                thumb
                  ? `<img class="sidebar-thumb" src="${esc(thumb)}" alt="" loading="lazy" />`
                  : `<div class="sidebar-thumb thumb-placeholder">#${idx + 1}</div>`
              }
              <div class="sidebar-meta">
                <div class="sidebar-title">${isCurrent ? '<span class="sidebar-playing-pill">กำลังเล่น</span>' : ''}#${idx + 1} ${esc(item.title)}</div>
                <div class="sidebar-sub">${esc(item.channel || item.sourceHost || 'Local')}${item.duration ? ` • ${esc(formatDuration(item.duration))}` : ''}</div>
              </div>
            </div>
          `;
        })
        .join('');
      $('#sidebarList .sidebar-item.active')?.scrollIntoView({ block: 'nearest' });
      return;
    }

    if (v.isPlaylist && Array.isArray(v.episodes) && v.episodes.length > 1) {
      $('#sidebarHeading').textContent = 'รายการตอนในเพลย์ลิสต์';
      $('#sidebarCount').textContent = `${v.downloadedEpisodes}/${v.totalEpisodes} ตอน`;
      const watchedSet = new Set(state.currentProgress?.watchedEpisodes || []);
      $('#sidebarList').innerHTML = v.episodes
        .map((ep) => {
          const isCurrent = activeEp && String(activeEp.id) === String(ep.id);
          const thumb = ep.thumbLocalUrl ? mediaUrlWithPin(ep.thumbLocalUrl) : ep.thumbUrl || '';
          return `
            <div class="sidebar-item ${isCurrent ? 'active' : ''}" data-ep-id="${esc(ep.id)}" data-ep-dl="${ep.downloaded ? '1' : '0'}">
              ${
                thumb
                  ? `<img class="sidebar-thumb" src="${esc(thumb)}" alt="" loading="lazy" />`
                  : `<div class="sidebar-thumb thumb-placeholder">#${ep.index}</div>`
              }
              <div class="sidebar-meta">
                <div class="sidebar-title">${isCurrent ? '<span class="sidebar-playing-pill">กำลังเล่น</span>' : ''}#${ep.index} ${esc(ep.title)}</div>
                <div class="sidebar-sub">
                  ${ep.downloaded ? 'พร้อมเล่น' : 'ยังไม่โหลด'}
                  ${ep.duration ? ` • ${esc(formatDuration(ep.duration))}` : ''}
                  ${watchedSet.has(String(ep.id)) ? ' • ดูแล้ว ✓' : ''}
                </div>
              </div>
              ${
                !ep.downloaded && ep.sourceUrl
                  ? `<div style="display:flex;gap:4px;flex-shrink:0;">
                       <button class="btn btn-sm btn-secondary" data-dl-ep-id="${esc(ep.id)}">โหลด</button>
                       <button class="btn btn-sm btn-ghost" data-up-ep-id="${esc(ep.id)}" title="อัปโหลดไฟล์ลงตอนนี้โดยตรง">⬆</button>
                     </div>`
                  : ''
              }
            </div>
          `;
        })
        .join('');
      $('#sidebarList .sidebar-item.active')?.scrollIntoView({ block: 'nearest' });
    } else {
      $('#sidebarHeading').textContent = 'วิดีโอถัดไปในคลัง';
      renderUpNextSidebar(v.slug);
    }
  }

  function renderUpNextSidebar(excludeSlug) {
    const others = state.library.filter((x) => x.slug !== excludeSlug && x.downloaded);
    $('#sidebarCount').textContent = `${others.length} เรื่อง`;
    if (others.length === 0) {
      $('#sidebarList').innerHTML = '<div class="muted" style="text-align:center;padding:24px;font-size:13px;">ยังไม่มีวิดีโออื่นในคลัง</div>';
      return;
    }
    $('#sidebarList').innerHTML = others
      .slice(0, 15)
      .map((item) => {
        const thumb = item.posterLocalUrl ? mediaUrlWithPin(item.posterLocalUrl) : item.posterUrl || '';
        return `
          <div class="sidebar-item" data-play-slug="${esc(item.slug)}">
            ${
              thumb
                ? `<img class="sidebar-thumb" src="${esc(thumb)}" alt="" loading="lazy" />`
                : `<div class="sidebar-thumb thumb-placeholder">▶</div>`
            }
            <div class="sidebar-meta">
              <div class="sidebar-title">${esc(item.title)}</div>
              <div class="sidebar-sub">${esc(item.channel || item.sourceHost || 'Local')}${item.duration ? ` • ${esc(formatDuration(item.duration))}` : ''}</div>
            </div>
          </div>
        `;
      })
      .join('');
  }

  function saveCurrentWatchProgress(force = false) {
    if (state.view !== 'player' || state.livePreviewMode || !state.currentVideo) return;
    const videoEl = $('#cinemaVideo');
    if (!videoEl || !Number.isFinite(videoEl.duration) || videoEl.duration <= 0) return;

    const send = () => {
      api(`/api/progress/${encodeURIComponent(state.currentVideo.slug)}`, {
        method: 'POST',
        body: JSON.stringify({
          currentTime: Math.floor(videoEl.currentTime),
          duration: Math.floor(videoEl.duration),
          episodeId: state.currentEpisode?.id || 'main',
          episodeIndex: state.currentEpisode?.index || 1,
          episodeTitle: state.currentEpisode?.title || state.currentVideo.title,
        }),
      }).catch(() => {});
    };

    if (force) {
      clearTimeout(progressSaveTimer);
      send();
    } else if (!progressSaveTimer) {
      progressSaveTimer = setTimeout(() => {
        progressSaveTimer = null;
        send();
      }, 4000);
    }
  }

  // ---------- SSE Live Queue & Extension Events ----------
  const clientJobCancels = new Map();
  let queueRenderTimer = null;

  function scheduleRenderQueue(immediate = false) {
    if (immediate) {
      clearTimeout(queueRenderTimer);
      queueRenderTimer = null;
      renderQueue();
      return;
    }
    if (queueRenderTimer) return;
    queueRenderTimer = setTimeout(() => {
      queueRenderTimer = null;
      renderQueue();
    }, 120);
  }

  function upsertClientJob(patch, { immediate = false } = {}) {
    if (!patch || !patch.id) return null;
    const idx = state.clientJobs.findIndex((j) => j.id === patch.id);
    let next;
    if (idx >= 0) {
      next = { ...state.clientJobs[idx], ...patch };
      state.clientJobs[idx] = next;
    } else {
      next = {
        percent: 0,
        status: 'queued',
        stage: '',
        speedText: '',
        etaText: '',
        downloadedBytes: 0,
        totalBytes: 0,
        error: null,
        createdAt: new Date().toISOString(),
        ...patch,
      };
      state.clientJobs.unshift(next);
      if (state.clientJobs.length > 25) {
        const finishedIdx = state.clientJobs.findLastIndex((j) => j.status !== 'running' && j.status !== 'queued');
        if (finishedIdx >= 0) state.clientJobs.splice(finishedIdx, 1);
      }
    }
    scheduleRenderQueue(immediate || patch.status !== undefined);
    return next;
  }

  window.XenMediaQueue = {
    upsertJob: (job, opts) => upsertClientJob(job, opts),
    registerCancel: (id, fn) => {
      if (id && typeof fn === 'function') clientJobCancels.set(id, fn);
    },
    unregisterCancel: (id) => {
      if (id) clientJobCancels.delete(id);
    },
    open: () => $('#queueDrawer')?.classList.remove('hidden'),
  };

  function getMergedJobs() {
    const byId = new Map();
    for (const j of state.jobs) {
      if (j && j.id) byId.set(j.id, j);
    }
    // Client-tracked upload/import jobs take precedence over mirrored SSE jobs of the same ID
    for (const j of state.clientJobs) {
      if (j && j.id) byId.set(j.id, j);
    }
    const isActive = (j) => j.status === 'running' || j.status === 'queued';
    return Array.from(byId.values()).sort((a, b) => {
      const aAct = isActive(a) ? 1 : 0;
      const bAct = isActive(b) ? 1 : 0;
      if (aAct !== bAct) return bAct - aAct;
      return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    });
  }

  let activeEventSource = null;
  function connectSSE() {
    if (activeEventSource) {
      activeEventSource.close();
      activeEventSource = null;
    }
    const es = new EventSource(apiUrl('/api/downloads/stream'));
    activeEventSource = es;
    es.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data);
        if (msg.type === 'init') {
          state.jobs = msg.jobs || [];
          state.inbox = msg.inbox || [];
          if (msg.sniffer) state.sniffer = msg.sniffer;
          renderQueue();
          renderInbox();
          renderSnifferPanel();
          if (state.library.length > 0) renderLibrary();
          const hasActive = getMergedJobs().some((j) => j.status === 'running' || j.status === 'queued');
          if (hasActive && !state.queueDrawerDismissed) {
            $('#queueDrawer').classList.remove('hidden');
          }
        } else if (msg.type === 'sniffer' && msg.sniffer) {
          state.sniffer = msg.sniffer;
          renderSnifferPanel();
        } else if (msg.type === 'update' && msg.job) {
          const prevJob = state.jobs.find((j) => j.id === msg.job.id);
          const idx = state.jobs.findIndex((j) => j.id === msg.job.id);
          if (idx >= 0) state.jobs[idx] = msg.job;
          else state.jobs.unshift(msg.job);
          renderQueue();

          const isLocalClientJob = state.clientJobs.some((j) => j.id === msg.job.id);
          const statusChanged = !prevJob || prevJob.status !== msg.job.status;

          if (statusChanged && (msg.job.status === 'running' || msg.job.status === 'queued') && !state.queueDrawerDismissed) {
            $('#queueDrawer').classList.remove('hidden');
          }
          if (statusChanged && state.library.length > 0) {
            renderLibrary();
          } else if (msg.job.status === 'running' || msg.job.status === 'queued') {
            syncDownloadingCardUI(msg.job);
          }

          const isFailedPlaylistJob = msg.job.status === 'completed' && Number(msg.job.failedItems) > 0 && Number(msg.job.completedItems) === 0;
          if (statusChanged && !isLocalClientJob && isFailedPlaylistJob) {
            toast(`ดาวน์โหลด "${msg.job.title}" ไม่สำเร็จ (${msg.job.failedItems} ตอนพลาด — YouTube อาจจำกัด IP บน PC หลัก)`, 'error');
          } else if (statusChanged && !isLocalClientJob && msg.job.status === 'completed') {
            const actionLabel = msg.job.sourceType === 'upload' ? 'อัปโหลด' : 'ดาวน์โหลด';
            toast(
              msg.job.hidden && !state.adminVaultMode
                ? `${actionLabel} "${msg.job.title}" เสร็จสิ้น พร้อมสำหรับผู้ดูแลระบบ`
                : `${actionLabel} "${msg.job.title}" เสร็จสิ้น พร้อมดูแล้ว!`,
              'success'
            );
            loadLibrary();
            if (state.view === 'player' && state.currentVideo?.slug === msg.job.slug) {
              openPlayer(msg.job.slug, state.currentEpisode?.id);
            }
          } else if (statusChanged && !isLocalClientJob && msg.job.status === 'error') {
            const actionLabel = msg.job.sourceType === 'upload' ? 'อัปโหลด' : 'ดาวน์โหลด';
            toast(`${actionLabel} "${msg.job.title}" ล้มเหลว: ${msg.job.error || ''}`);
          }
        } else if (msg.type === 'extension_stream' && msg.item) {
          state.inbox.unshift(msg.item);
          renderInbox();
          toast(`⚡ รับลิงก์จาก Extension: ${msg.item.title || msg.item.sourceType}`, 'success');
        } else if (msg.type === 'library_updated') {
          loadLibrary();
        }
      } catch {}
    };
    es.onerror = () => {
      es.close();
      setTimeout(connectSSE, 3000);
    };
  }

  function formatJobStatusPill(status) {
    if (status === 'completed') return { label: 'เสร็จสิ้น', cls: 'pill-success' };
    if (status === 'cancelled') return { label: 'ยกเลิกแล้ว', cls: 'pill-warn' };
    if (status === 'error') return { label: 'ล้มเหลว', cls: 'pill-error' };
    return { label: status || '', cls: '' };
  }

  function renderQueue() {
    const merged = getMergedJobs();
    const activeJobs = merged.filter((j) => j.status === 'running' || j.status === 'queued');
    const activeCount = activeJobs.length;
    const runningJobs = activeJobs.filter((j) => j.status === 'running');
    const badge = $('#queueCountBadge');
    badge.textContent = activeCount;
    badge.classList.toggle('hidden', activeCount === 0);

    const toggleBtn = $('#queueToggleBtn');
    const liveDot = $('#queueLiveDot');
    const toggleLabel = $('#queueToggleLabel');
    const headerLive = $('#queueHeaderLive');
    toggleBtn?.classList.toggle('has-active-jobs', activeCount > 0);
    liveDot?.classList.toggle('hidden', activeCount === 0);
    if (toggleLabel) {
      if (activeCount === 0) {
        toggleLabel.textContent = 'คิวงาน';
      } else {
        const primary = runningJobs[0] || activeJobs[0];
        const isUp = primary?.sourceType === 'upload' || primary?.sourceType === 'local_import';
        const pct = Math.max(0, Math.min(100, Math.round(Number(primary?.percent) || 0)));
        toggleLabel.textContent = isUp
          ? `กำลังอัปโหลด${pct > 0 ? ` ${pct}%` : ''}`
          : `กำลังโหลด${pct > 0 ? ` ${pct}%` : ''}`;
      }
    }
    if (headerLive) {
      headerLive.textContent = runningJobs.length > 0 ? `กำลังทำงาน ${activeCount}` : `รอคิว ${activeCount}`;
      headerLive.classList.toggle('hidden', activeCount === 0);
    }

    const list = $('#queueList');
    if (merged.length === 0) {
      list.innerHTML = '<div class="muted" style="text-align:center;padding:24px;">ไม่มีงานในคิว</div>';
      return;
    }

    list.innerHTML = merged
      .slice(0, 15)
      .map((j) => {
        const isRunning = j.status === 'running';
        const isQueued = j.status === 'queued';
        const isActive = isRunning || isQueued;
        const isPlaylistZeroSuccess = j.status === 'completed' && Number(j.failedItems) > 0 && Number(j.completedItems) === 0;
        const effectiveStatus = isPlaylistZeroSuccess ? 'error' : j.status;
        const effectiveStage = isPlaylistZeroSuccess
          ? `โหลดไม่สำเร็จ (${j.failedItems} ตอนพลาด — YouTube อาจจำกัด IP บน PC หลัก)`
          : j.stage;
        const isUpload = j.sourceType === 'upload' || j.sourceType === 'local_import';
        const typeLabel =
          j.sourceType === 'local_import'
            ? isRunning
              ? 'กำลังนำเข้า'
              : 'นำเข้า'
            : isUpload
            ? isRunning
              ? 'กำลังอัปโหลด'
              : 'อัปโหลด'
            : isRunning
            ? 'กำลังดาวน์โหลด'
            : isQueued
            ? 'รอคิว'
            : '';
        const typeCls = isRunning ? 'pill-running' : isQueued ? 'pill-warn' : isUpload ? 'pill-upload' : '';
        const metrics = [];
        if (j.speedText) metrics.push(j.speedText);
        if (j.totalBytes > 0 && j.downloadedBytes > 0) {
          metrics.push(`${formatBytes(j.downloadedBytes)} / ${formatBytes(j.totalBytes)}`);
        } else if (j.downloadedBytes) {
          metrics.push(formatBytes(j.downloadedBytes));
        }
        if (j.etaText) metrics.push(`ETA ${j.etaText}`);
        const statusPill = formatJobStatusPill(effectiveStatus);
        const pct = isPlaylistZeroSuccess ? 0 : Math.max(0, Math.min(100, Math.round(Number(j.percent) || 0)));
        const barClasses = [];
        if (effectiveStatus === 'completed') barClasses.push('done');
        else if (effectiveStatus === 'error') barClasses.push('error');
        else {
          if (isUpload) barClasses.push('upload');
          if (isRunning) barClasses.push('active');
          if (isRunning && pct <= 2) barClasses.push('indeterminate');
        }
        const cardCls = isRunning ? 'is-running' : isQueued ? 'is-queued' : '';
        return `
          <div class="job-card ${cardCls}">
            <div class="job-top">
              <div style="min-width:0;flex:1;">
                <div class="job-title-row">
                  ${typeLabel ? `<span class="pill ${typeCls}">${esc(typeLabel)}</span>` : ''}
                  <div class="job-title">${esc(j.title)} ${j.hidden ? '🛡' : ''}</div>
                </div>
                <div class="job-sub">${esc(effectiveStage)}</div>
              </div>
              ${
                isActive
                  ? `<button class="btn btn-sm btn-danger" data-cancel-job="${esc(j.id)}">หยุด</button>`
                  : `<span class="pill ${statusPill.cls}">${esc(statusPill.label)}</span>`
              }
            </div>
            <div class="progress-bar">
              <div class="progress-bar-fill ${barClasses.join(' ')}" style="width:${pct}%"></div>
            </div>
            <div class="job-sub" style="display:flex;justify-content:space-between;gap:8px;">
              <span>${pct}% ${j.qualityLabel ? `• ${esc(j.qualityLabel)}` : ''}</span>
              <span>${esc(metrics.join(' • '))}</span>
            </div>
            ${effectiveStatus === 'error' && j.error ? `<div class="job-error">${esc(j.error)}</div>` : ''}
          </div>
        `;
      })
      .join('');
  }

  function uploadFileWithProgress({ base, pin, file, uploadId, endpointPath = '/api/upload', onProgress, onUploadDone, onRegisterAbort }) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const url = `${base}${endpointPath}?name=${encodeURIComponent(file.name)}&uploadId=${encodeURIComponent(uploadId)}`;
      xhr.open('POST', url, true);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.setRequestHeader('X-Admin-Pin', pin);

      const startedAt = performance.now();
      let lastSampleAt = startedAt;
      let lastLoaded = 0;
      let smoothedBps = 0;

      onRegisterAbort?.(() => {
        try { xhr.abort(); } catch {}
      });

      xhr.upload.addEventListener('progress', (ev) => {
        const total = ev.lengthComputable && ev.total > 0 ? ev.total : file.size || 0;
        const loaded = ev.loaded || 0;
        const now = performance.now();
        const dt = (now - lastSampleAt) / 1000;
        if (dt >= 0.2 && loaded >= lastLoaded) {
          const instantBps = (loaded - lastLoaded) / dt;
          smoothedBps = smoothedBps > 0 ? smoothedBps * 0.65 + instantBps * 0.35 : instantBps;
          lastSampleAt = now;
          lastLoaded = loaded;
        } else if (smoothedBps === 0 && loaded > 0) {
          const totalSec = Math.max(0.15, (now - startedAt) / 1000);
          smoothedBps = loaded / totalSec;
        }
        const percent = total > 0 ? Math.min(95, Math.round((loaded / total) * 95)) : 0;
        const speedText = smoothedBps > 0 ? `${formatBytes(smoothedBps)}/s` : '';
        const remainingSec = smoothedBps > 0 && total > loaded ? (total - loaded) / smoothedBps : 0;
        const etaText = remainingSec >= 1 ? formatDuration(Math.ceil(remainingSec)) : '';
        onProgress?.({ loaded, total, percent, speedText, etaText });
      });

      xhr.upload.addEventListener('load', () => {
        onUploadDone?.();
      });

      xhr.addEventListener('load', () => {
        let data = {};
        try { data = JSON.parse(xhr.responseText || '{}'); } catch {}
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(data);
        } else {
          reject(new Error(data.error || `HTTP ${xhr.status}`));
        }
      });

      xhr.addEventListener('abort', () => {
        const err = new Error('ยกเลิกการอัปโหลดแล้ว');
        err.aborted = true;
        reject(err);
      });

      xhr.addEventListener('error', () => {
        reject(new Error('เชื่อมต่อ Server ไม่สำเร็จระหว่างอัปโหลด'));
      });

      xhr.send(file);
    });
  }

  // ---------- Event Wiring ----------
  function bindEvents() {
    $$('.nav-btn[data-view]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const v = btn.dataset.view;
        if (v === 'library') state.adminVaultMode = false;
        showView(v);
        if (v === 'library') loadLibrary();
      });
    });

    $('#brandHome').addEventListener('click', () => {
      state.adminVaultMode = false;
      showView('library');
      loadLibrary();
    });

    // Main Admin button (identical to XenHwa)
    $('#adminMainBtn').addEventListener('click', () => {
      if (state.adminPin) {
        state.adminVaultMode = !state.adminVaultMode;
        showView('library');
        loadLibrary();
        return;
      }
      openAdminPinModal({
        title: 'ยืนยันตัวตนผู้ดูแลระบบ',
        desc: 'กรอกรหัสผู้ดูแลระบบเพื่อดำเนินการ',
        onConfirm: async (pin) => {
          await api('/api/admin/verify', { method: 'POST', body: JSON.stringify({ pin, revealDisk: true }) });
          state.adminPin = pin;
          sessionStorage.setItem('xenmedia_admin_pin', pin);
          state.adminVaultMode = true;
          showView('library');
          await loadLibrary();
          toast('ยืนยันตัวตนผู้ดูแลระบบสำเร็จ', 'success');
        },
      });
    });

    $('#exitAdminVaultBtn').addEventListener('click', () => {
      state.adminVaultMode = false;
      loadLibrary();
    });

    $('#lockAdminBtn').addEventListener('click', async () => {
      await api('/api/admin/lock', { method: 'POST' }).catch(() => {});
      state.adminPin = '';
      state.adminVaultMode = false;
      sessionStorage.removeItem('xenmedia_admin_pin');
      loadLibrary();
      toast('ออกจากโหมดผู้ดูแลระบบแล้ว');
    });

    // Admin PIN Modal
    $('#closeAdminModalBtn').addEventListener('click', closeAdminPinModal);
    $('#cancelAdminPinBtn').addEventListener('click', closeAdminPinModal);
    $('#adminPinForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const pin = ($('#adminPinInput').value || '').trim();
      const errBox = $('#adminPinError');
      errBox.classList.add('hidden');
      const submitBtn = $('#submitAdminPinBtn');
      submitBtn.disabled = true;
      try {
        if (state.pendingAdminAction) await state.pendingAdminAction(pin);
        closeAdminPinModal();
      } catch (err) {
        errBox.textContent = err.message || 'รหัส Admin ไม่ถูกต้อง';
        errBox.classList.remove('hidden');
        $('#adminPinInput').select();
      } finally {
        submitBtn.disabled = false;
      }
    });

    $('#goAddBtn').addEventListener('click', () => showView('download'));
    $('#emptyAddBtn').addEventListener('click', () => showView('download'));
    $('#queueToggleBtn').addEventListener('click', () => {
      const willOpen = $('#queueDrawer').classList.contains('hidden');
      $('#queueDrawer').classList.toggle('hidden');
      state.queueDrawerDismissed = !willOpen;
    });
    $('#closeQueueBtn').addEventListener('click', () => {
      $('#queueDrawer').classList.add('hidden');
      state.queueDrawerDismissed = true;
    });

    // Local uploads always go to the selected main server, after a fresh PIN check.
    let uploadAuth = null;
    $('#uploadLocalBtn').addEventListener('click', () => {
      if (window.XenMediaWebLocal?.isLocalMode()) {
        toast('กรุณาเชื่อมต่อ Server และเลือกโหมด Server ก่อนอัปโหลด', 'error');
        return;
      }
      const base = state.apiBase;
      openAdminPinModal({
        title: 'ยืนยัน Admin เพื่ออัปโหลดจากเครื่อง',
        desc: `ไฟล์จะถูกบันทึกไปยัง Server หลัก: ${base || window.location.origin}`,
        onConfirm: async (pin) => {
          const res = await fetch(`${base}/api/admin/verify`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pin, revealDisk: false }),
          });
          const data = await res.json();
          if (!res.ok || !data.ok) throw new Error(data.error || 'ยืนยัน Admin ไม่สำเร็จ');
          uploadAuth = { pin, base };
          $('#uploadLocalInput').value = '';
          $('#uploadLocalInput').click();
        },
      });
    });
    $('#uploadLocalInput').addEventListener('cancel', () => { uploadAuth = null; });
    $('#uploadLocalInput').addEventListener('change', async (event) => {
      const auth = uploadAuth;
      uploadAuth = null;
      const files = Array.from(event.target.files || []);
      if (!auth || !files.length) return;
      const btn = $('#uploadLocalBtn');
      const status = $('#uploadLocalStatus');
      btn.disabled = true;
      let completed = 0;
      let failed = 0;
      let cancelledCount = 0;
      const mainImportBtn = $('#mainServerImportBtn');
      if (mainImportBtn) mainImportBtn.disabled = true;

      const batchStamp = Date.now();
      const uploadTasks = files.map((file, idx) => {
        const id = `upload_${batchStamp}_${idx}_${Math.random().toString(36).slice(2, 6)}`;
        const title = file.name.replace(/\.[^.]+$/, '') || file.name;
        const task = { id, file, title, cancelled: false, abortFn: null };
        upsertClientJob(
          {
            id,
            title,
            sourceType: 'upload',
            qualityLabel: file.size ? formatBytes(file.size) : '0 B',
            status: 'queued',
            stage: files.length > 1 ? `รอคิวอัปโหลด (${idx + 1}/${files.length})...` : 'กำลังเตรียมอัปโหลด...',
            percent: 0,
            downloadedBytes: 0,
            totalBytes: file.size || 0,
            createdAt: new Date(batchStamp + (files.length - idx)).toISOString(),
          },
          { immediate: true }
        );
        clientJobCancels.set(id, () => {
          task.cancelled = true;
          if (task.abortFn) {
            task.abortFn();
          } else {
            upsertClientJob(
              {
                id,
                status: 'cancelled',
                stage: 'ยกเลิกการอัปโหลดแล้ว',
                speedText: '',
                etaText: '',
              },
              { immediate: true }
            );
            clientJobCancels.delete(id);
          }
        });
        return task;
      });

      $('#queueDrawer').classList.remove('hidden');

      try {
        for (let i = 0; i < uploadTasks.length; i++) {
          const task = uploadTasks[i];
          const { id, file } = task;
          if (task.cancelled) {
            cancelledCount++;
            continue;
          }
          if (!file.size || file.size > 10 * 1024 * 1024 * 1024) {
            failed++;
            clientJobCancels.delete(id);
            upsertClientJob(
              {
                id,
                status: 'error',
                stage: 'อัปโหลดล้มเหลว',
                error: 'ไฟล์ต้องมีข้อมูลและไม่เกิน 10 GB',
                speedText: '',
                etaText: '',
              },
              { immediate: true }
            );
            continue;
          }

          status.textContent = `กำลังอัปโหลด ${i + 1}/${files.length}: ${file.name} (0%)`;
          upsertClientJob(
            {
              id,
              status: 'running',
              stage: 'กำลังอัปโหลดไฟล์ไปยัง Server...',
              percent: 0,
              downloadedBytes: 0,
              totalBytes: file.size,
              speedText: '',
              etaText: '',
            },
            { immediate: true }
          );

          try {
            const data = await uploadFileWithProgress({
              base: auth.base,
              pin: auth.pin,
              file,
              uploadId: id,
              onRegisterAbort: (abortFn) => { task.abortFn = abortFn; },
              onProgress: ({ loaded, total, percent, speedText, etaText }) => {
                status.textContent = `กำลังอัปโหลด ${i + 1}/${files.length} (${percent}%): ${file.name}`;
                upsertClientJob({
                  id,
                  status: 'running',
                  stage: 'กำลังอัปโหลดไฟล์ไปยัง Server...',
                  percent,
                  downloadedBytes: loaded,
                  totalBytes: total || file.size,
                  speedText,
                  etaText,
                });
              },
              onUploadDone: () => {
                status.textContent = `กำลังบันทึก ${i + 1}/${files.length}: ${file.name}`;
                upsertClientJob(
                  {
                    id,
                    status: 'running',
                    stage: 'กำลังบันทึกและสร้างภาพปกบน Server...',
                    percent: 96,
                    downloadedBytes: file.size,
                    totalBytes: file.size,
                    speedText: '',
                    etaText: '',
                  },
                  { immediate: true }
                );
              },
            });

            // Fallback: if the server could not extract a poster (e.g. missing FFmpeg), capture one in-browser
            if (data.video && !data.video.audioOnly && !data.video.posterLocalUrl && window.XenMediaWebLocal?.captureVideoPoster) {
              upsertClientJob(
                {
                  id,
                  status: 'running',
                  stage: 'กำลังสร้างภาพปกจากวิดีโอ...',
                  percent: 98,
                  speedText: '',
                  etaText: '',
                },
                { immediate: true }
              );
              try {
                const captured = await window.XenMediaWebLocal.captureVideoPoster(file, { title: data.video.title });
                if (captured?.posterBlob) {
                  await fetch(`${auth.base}/api/videos/${encodeURIComponent(data.video.slug)}/poster`, {
                    method: 'POST',
                    headers: {
                      'Content-Type': captured.posterBlob.type || 'image/jpeg',
                      'X-Admin-Pin': auth.pin,
                    },
                    body: captured.posterBlob,
                  });
                }
              } catch {}
            }

            completed++;
            upsertClientJob(
              {
                id,
                slug: data.video?.slug || '',
                status: 'completed',
                stage: 'อัปโหลดเสร็จสิ้น พร้อมดูแล้ว!',
                percent: 100,
                downloadedBytes: file.size,
                totalBytes: file.size,
                speedText: '',
                etaText: '',
              },
              { immediate: true }
            );
            if (auth.base === state.apiBase) loadLibrary();
          } catch (err) {
            if (err?.aborted || task.cancelled) {
              cancelledCount++;
              upsertClientJob(
                {
                  id,
                  status: 'cancelled',
                  stage: 'ยกเลิกการอัปโหลดแล้ว',
                  speedText: '',
                  etaText: '',
                },
                { immediate: true }
              );
            } else {
              failed++;
              upsertClientJob(
                {
                  id,
                  status: 'error',
                  stage: 'อัปโหลดล้มเหลว',
                  error: err.message || 'อัปโหลดไม่สำเร็จ',
                  speedText: '',
                  etaText: '',
                },
                { immediate: true }
              );
            }
          } finally {
            task.abortFn = null;
            clientJobCancels.delete(id);
          }
        }

        if (failed === 0 && cancelledCount === 0 && completed > 0) {
          toast(`อัปโหลดเข้า Server หลักแล้ว ${completed} ไฟล์`, 'success');
        } else if (completed > 0) {
          toast(`อัปโหลดสำเร็จ ${completed}/${files.length} ไฟล์${failed ? ` (ล้มเหลว ${failed})` : ''}${cancelledCount ? ` (ยกเลิก ${cancelledCount})` : ''}`, failed ? 'error' : 'info');
        } else if (failed > 0) {
          toast(`อัปโหลดไม่สำเร็จ ${failed} ไฟล์ (ดูรายละเอียดในคิวงาน)`, 'error');
        } else if (cancelledCount > 0) {
          toast('ยกเลิกการอัปโหลดแล้ว');
        }
      } finally {
        btn.disabled = false;
        status.textContent = '';
        if (mainImportBtn) mainImportBtn.disabled = false;
        event.target.value = '';
        if (completed && auth.base === state.apiBase) await loadLibrary();
      }
    });

    // Server Modal
    $('#serverConnectBtn').addEventListener('click', () => {
      $('#serverUrlInput').value = state.apiBase;
      $('#serverModal').classList.remove('hidden');
    });
    $('#closeServerModalBtn').addEventListener('click', () => $('#serverModal').classList.add('hidden'));
    $('#resetServerUrlBtn').addEventListener('click', () => {
      state.apiBase = '';
      localStorage.removeItem('xenmedia_api_base');
      sessionStorage.removeItem('xenmedia_explicit_server');
      $('#serverModal').classList.add('hidden');
      connectSSE();
      loadLibrary();
      toast('เปลี่ยนกลับไปใช้ Local Server แล้ว', 'success');
    });
    $('#saveServerUrlBtn').addEventListener('click', () => {
      const val = ($('#serverUrlInput').value || '').trim().replace(/\/+$/, '');
      if (val && !/^https?:\/\//i.test(val)) return toast('URL ต้องขึ้นต้นด้วย http:// หรือ https://');
      state.apiBase = val;
      if (val) sessionStorage.setItem('xenmedia_explicit_server', val);
      else sessionStorage.removeItem('xenmedia_explicit_server');
      if (val) localStorage.setItem('xenmedia_api_base', val);
      else localStorage.removeItem('xenmedia_api_base');
      $('#serverModal').classList.add('hidden');
      if (window.XenMediaWebLocal && val) {
        window.XenMediaWebLocal.setMode('server');
        window.location.reload();
        return;
      }
      connectSSE();
      loadLibrary();
      toast(val ? `เชื่อมต่อกับ ${val} แล้ว` : 'เปลี่ยนเป็น Local Server แล้ว', 'success');
    });

    // Queue cancel (handles both client upload jobs and server download jobs)
    $('#queueList').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-cancel-job]');
      if (!btn) return;
      const jobId = btn.dataset.cancelJob;
      const localCancel = clientJobCancels.get(jobId);
      if (localCancel) {
        localCancel();
        toast('สั่งหยุดการอัปโหลดแล้ว');
        return;
      }
      await api(`/api/downloads/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' });
      toast('สั่งหยุดงานในคิวแล้ว');
    });

    // Library Search, Sort, Filter Chips & Custom Playlist Builder
    $('#librarySearch').addEventListener('input', renderLibrary);
    $('#librarySort').addEventListener('change', renderLibrary);
    $('#filterChips').addEventListener('click', (e) => {
      if (e.target.closest('#createPlaylistBtn')) {
        openPlaylistModal('');
        return;
      }
      const chip = e.target.closest('.chip[data-filter]');
      if (!chip) return;
      state.activeFilter = chip.dataset.filter;
      $$('#filterChips .chip[data-filter]').forEach((c) => c.classList.toggle('active', c === chip));
      renderLibrary();
    });

    // Custom Playlist Modal events
    $('#closePlaylistModalBtn').addEventListener('click', closePlaylistModal);
    $('#cancelPlaylistModalBtn').addEventListener('click', closePlaylistModal);
    $('#playlistVideoChoices').addEventListener('change', (e) => {
      const cb = e.target.closest('.pl-choice-cb');
      if (!cb) return;
      const slug = cb.value;
      if (cb.checked) {
        if (!state.playlistDraftSlugs.includes(slug)) state.playlistDraftSlugs.push(slug);
      } else {
        state.playlistDraftSlugs = state.playlistDraftSlugs.filter((s) => s !== slug);
      }
      renderPlaylistModalChoices();
    });
    $('#playlistSelectedOrder').addEventListener('click', (e) => {
      const rem = e.target.closest('[data-pl-remove]');
      if (rem) {
        state.playlistDraftSlugs = state.playlistDraftSlugs.filter((s) => s !== rem.dataset.plRemove);
        renderPlaylistModalChoices();
        return;
      }
      const mv = e.target.closest('[data-pl-move]');
      if (mv) {
        const idx = Number(mv.dataset.plMove);
        const dir = Number(mv.dataset.plDir);
        const swap = idx + dir;
        if (swap >= 0 && swap < state.playlistDraftSlugs.length) {
          const tmp = state.playlistDraftSlugs[idx];
          state.playlistDraftSlugs[idx] = state.playlistDraftSlugs[swap];
          state.playlistDraftSlugs[swap] = tmp;
          renderPlaylistModalChoices();
        }
      }
    });
    $('#deletePlaylistModalBtn').addEventListener('click', () => {
      const id = $('#playlistEditId').value;
      if (!id) return;
      state.customPlaylists = state.customPlaylists.filter((p) => p.id !== id);
      saveCustomPlaylists();
      closePlaylistModal();
      renderLibrary();
      toast('ลบเพลย์ลิสต์แล้ว');
    });
    $('#playlistForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const title = ($('#playlistNameInput').value || '').trim();
      if (!title) return toast('กรุณาตั้งชื่อเพลย์ลิสต์');
      if (state.playlistDraftSlugs.length === 0) return toast('กรุณาเลือกวิดีโออย่างน้อย 1 เรื่อง');
      const editId = $('#playlistEditId').value;
      const now = new Date().toISOString();
      if (editId) {
        const existing = state.customPlaylists.find((p) => p.id === editId);
        if (existing) {
          existing.title = title;
          existing.slugs = [...state.playlistDraftSlugs];
          existing.updatedAt = now;
        }
      } else {
        state.customPlaylists.unshift({
          id: `pl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          title,
          slugs: [...state.playlistDraftSlugs],
          createdAt: now,
          updatedAt: now,
        });
      }
      saveCustomPlaylists();
      closePlaylistModal();
      renderLibrary();
      toast(`บันทึกเพลย์ลิสต์ "${title}" แล้ว!`, 'success');
    });

    // Delegated clicks on Library Grid, Hero Spotlight & Continue Rail
    const handleLibraryClick = (e) => {
      const editPlBtn = e.target.closest('[data-edit-custom-pl]');
      if (editPlBtn) {
        e.stopPropagation();
        openPlaylistModal(editPlBtn.dataset.editCustomPl);
        return;
      }
      const playPlEl = e.target.closest('[data-play-custom-pl]');
      if (playPlEl) {
        openCustomPlaylist(playPlEl.dataset.playCustomPl, 0);
        return;
      }
      const adminBtn = e.target.closest('[data-admin-slug]');
      if (adminBtn) {
        e.stopPropagation();
        requestToggleVideoHidden(
          adminBtn.dataset.adminSlug,
          adminBtn.dataset.adminTitle,
          adminBtn.dataset.adminHidden === '1'
        );
        return;
      }
      const queueBtn = e.target.closest('[data-open-queue]');
      if (queueBtn) {
        e.stopPropagation();
        state.queueDrawerDismissed = false;
        $('#queueDrawer').classList.remove('hidden');
        return;
      }
      const playEl = e.target.closest('[data-play-slug]');
      if (playEl) {
        const slug = playEl.dataset.playSlug;
        const vid = state.library.find((x) => x.slug === slug);
        const activeJob = getActiveJobForSlug(slug);
        if ((activeJob || isTempPartialMedia(vid)) && !vid?.isPlaylist) {
          state.queueDrawerDismissed = false;
          $('#queueDrawer').classList.remove('hidden');
          const pct = Math.max(0, Math.min(100, Math.round(Number(activeJob?.percent) || 0)));
          toast(`วิดีโอนี้กำลังดาวน์โหลดอยู่ (${pct}%) กรุณารอจนเสร็จก่อนเปิดดู`);
          return;
        }
        openPlayer(slug);
      }
    };
    $('#libraryGrid').addEventListener('click', handleLibraryClick);
    $('#heroSpotlight').addEventListener('click', handleLibraryClick);
    $('#continueRail').addEventListener('click', handleLibraryClick);

    // Download Studio Form
    $('#analyzeForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const url = $('#urlInput').value.trim();
      if (url) analyzeInputUrl(url);
    });

    // Built-in Browser Sniffer controls
    $('#openSnifferBtn').addEventListener('click', () => openBrowserSniffer());
    $('#hideAdsCheck').addEventListener('change', renderSnifferPanel);
    $('#clearSnifferBtn').addEventListener('click', async () => {
      const res = await api('/api/sniffer/clear', { method: 'POST' });
      state.sniffer = res.sniffer;
      renderSnifferPanel();
      toast('ล้างรายการสตรีมเก่าแล้ว — กดเล่นวิดีโอหลักเพื่อจับใหม่');
    });
    $('#closeSnifferBtn').addEventListener('click', async () => {
      const res = await api('/api/sniffer/close', { method: 'POST' });
      state.sniffer = res.sniffer;
      renderSnifferPanel();
      toast('ปิดหน้าต่างไม่ระบุตัวตนแล้ว');
    });

    $('#snifferStreamList').addEventListener('click', async (e) => {
      const findItem = (id) => (state.sniffer?.streams || []).find((x) => x.id === id);

      const analyzeBtn = e.target.closest('[data-sniffer-analyze]');
      if (analyzeBtn) {
        const item = findItem(analyzeBtn.dataset.snifferAnalyze);
        if (!item) return;
        $('#urlInput').value = item.url;
        if (item.title) $('#customTitleInput').value = item.title;
        if (item.headers?.Referer) $('#headerRefererInput').value = item.headers.Referer;
        if (item.headers?.Origin) $('#headerOriginInput').value = item.headers.Origin;
        if (item.headers?.Cookie) $('#headerCookieInput').value = item.headers.Cookie;
        $('#advancedHeadersDetails').open = true;
        await analyzeInputUrl(item.url, item.headers || {}, item.title || '');
        return;
      }

      const dlBtn = e.target.closest('[data-sniffer-dl]');
      if (dlBtn) {
        const item = findItem(dlBtn.dataset.snifferDl);
        if (!item) return;
        const hideOnDownload = $('#downloadHiddenCheck').checked;
        if (hideOnDownload && !state.adminPin) {
          toast('กรุณายืนยันรหัสผู้ดูแลระบบก่อน หรือยกเลิกการจำกัดสิทธิ์');
          return;
        }
        try {
          const { job } = await api('/api/download', {
            method: 'POST',
            body: JSON.stringify({
              url: item.url,
              title: ($('#customTitleInput').value || '').trim() || item.title || undefined,
              analyzedData: {
                sourceUrl: item.url,
                sourceType: item.type === 'hls' ? 'hls' : 'direct',
                title: item.title || '',
                headers: item.headers || {},
              },
              headers: item.headers || {},
              concurrency: Number($('#hlsConcurrencySelect').value) || 4,
              hidden: hideOnDownload,
            }),
          });
          toast(`เริ่มดาวน์โหลด "${job.title}" แล้ว!`, 'success');
          $('#queueDrawer').classList.remove('hidden');
        } catch (err) {
          toast(err.message);
        }
        return;
      }

      const copyBtn = e.target.closest('[data-sniffer-copy]');
      if (copyBtn) {
        const item = findItem(copyBtn.dataset.snifferCopy);
        if (item) {
          await navigator.clipboard.writeText(item.url);
          toast('คัดลอกลิงก์สตรีมแล้ว', 'success');
        }
      }
    });

    $('#qualityOptions').addEventListener('click', (e) => {
      const opt = e.target.closest('[data-quality-idx]');
      if (!opt || !state.analyzed) return;
      state.selectedQuality = state.analyzed.qualities[Number(opt.dataset.qualityIdx)];
      renderAnalyzeResult();
    });

    $('#detectedStreamsList').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-switch-stream]');
      if (!btn) return;
      $('#urlInput').value = btn.dataset.switchStream;
      analyzeInputUrl(btn.dataset.switchStream, state.analyzed?.headers || {});
    });

    $('#startDownloadBtn').addEventListener('click', async () => {
      const hideOnDownload = $('#downloadHiddenCheck').checked;
      if (hideOnDownload && !state.adminPin) {
        openAdminPinModal({
          title: 'ยืนยันตัวตนผู้ดูแลระบบ',
          desc: 'กรอกรหัสผู้ดูแลระบบเพื่อดำเนินการ',
          onConfirm: async (pin) => {
            await api('/api/admin/verify', { method: 'POST', body: JSON.stringify({ pin }) });
            state.adminPin = pin;
            sessionStorage.setItem('xenmedia_admin_pin', pin);
            await executeDownload(pin);
          },
        });
        return;
      }
      try {
        await executeDownload();
      } catch (err) {
        toast(err.message);
      }
    });

    $('#livePreviewBtn').addEventListener('click', () => {
      if (state.analyzed) openLivePreview(state.analyzed);
    });

    $('#analyzeAsPlaylistBtn')?.addEventListener('click', () => {
      const listId = $('#analyzeAsPlaylistBtn').dataset.listId;
      if (!listId) return;
      const plUrl = `https://www.youtube.com/playlist?list=${encodeURIComponent(listId)}`;
      $('#urlInput').value = plUrl;
      analyzeInputUrl(plUrl);
    });

    // Playlist Episode Picker controls
    $('#analyzeEpisodeList').addEventListener('change', (e) => {
      if (!e.target.classList.contains('ep-checkbox')) return;
      if (e.target.checked) state.selectedEpisodes.add(e.target.value);
      else state.selectedEpisodes.delete(e.target.value);
      $('#selectedEpisodeCount').textContent = state.selectedEpisodes.size;
    });
    $('#selectAllEpBtn').addEventListener('click', () => {
      if (!state.analyzed?.episodes) return;
      state.selectedEpisodes = new Set(state.analyzed.episodes.map((e) => String(e.id)));
      renderEpisodePicker();
    });
    $('#selectNoneEpBtn').addEventListener('click', () => {
      state.selectedEpisodes.clear();
      renderEpisodePicker();
    });
    $('#selectUndownloadedEpBtn').addEventListener('click', () => {
      if (!state.analyzed?.episodes) return;
      state.selectedEpisodes = new Set(state.analyzed.episodes.filter((e) => !e.downloaded).map((e) => String(e.id)));
      renderEpisodePicker();
    });

    // Extension Inbox events
    $('#clearInboxBtn').addEventListener('click', async () => {
      for (const item of [...state.inbox]) {
        await api(`/api/extension/inbox/${encodeURIComponent(item.id)}`, { method: 'DELETE' }).catch(() => {});
      }
      state.inbox = [];
      renderInbox();
    });

    $('#extensionInboxList').addEventListener('click', async (e) => {
      const loadBtn = e.target.closest('[data-inbox-load]');
      if (loadBtn) {
        const item = state.inbox.find((x) => x.id === loadBtn.dataset.inboxLoad);
        if (!item) return;
        $('#urlInput').value = item.url;
        if (item.title) $('#customTitleInput').value = item.title;
        if (item.headers?.Referer) $('#headerRefererInput').value = item.headers.Referer;
        if (item.headers?.Origin) $('#headerOriginInput').value = item.headers.Origin;
        if (item.headers?.Cookie) $('#headerCookieInput').value = item.headers.Cookie;
        if (item.headers && Object.keys(item.headers).length > 0) {
          $('#advancedHeadersDetails').open = true;
        }
        analyzeInputUrl(item.url, item.headers || {}, item.title || '', item.posterUrl || '');
        return;
      }
      const delBtn = e.target.closest('[data-inbox-del]');
      if (delBtn) {
        const id = delBtn.dataset.inboxDel;
        await api(`/api/extension/inbox/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
        state.inbox = state.inbox.filter((x) => x.id !== id);
        renderInbox();
      }
    });

    // Cinema Player Controls
    $('#playerBackBtn').addEventListener('click', () => {
      showView('library');
      loadLibrary();
    });

    $('#theaterToggleBtn').addEventListener('click', () => {
      state.theaterMode = !state.theaterMode;
      $('#cinemaLayout').classList.toggle('theater', state.theaterMode);
      $('#theaterToggleBtn').textContent = state.theaterMode ? 'โหมดปกติ' : 'โหมดโรงหนัง';
    });

    $('#playerAdminHideBtn').addEventListener('click', () => {
      if (state.currentVideo) {
        requestToggleVideoHidden(state.currentVideo.slug, state.currentVideo.title, Boolean(state.currentVideo.hidden));
      }
    });

    const videoEl = $('#cinemaVideo');
    $('#prevEpBtn')?.addEventListener('click', () => stepPlaylistEpisode(-1));
    $('#nextEpBtn')?.addEventListener('click', () => stepPlaylistEpisode(1));
    $('#autoNextCheck')?.addEventListener('change', (e) => {
      state.autoNext = Boolean(e.target.checked);
      localStorage.setItem('xenmedia_auto_next', state.autoNext ? '1' : '0');
    });
    $('#sidebarDownloadAllBtn')?.addEventListener('click', async () => {
      const v = state.currentVideo;
      if (!v?.isPlaylist) return;
      const missingIds = (v.episodes || []).filter((ep) => !ep.downloaded && ep.sourceUrl).map((ep) => String(ep.id));
      if (missingIds.length === 0) return;
      try {
        await api('/api/download', {
          method: 'POST',
          body: JSON.stringify({
            url: v.sourceUrl,
            analyzedData: v,
            selectedEpisodeIds: missingIds,
          }),
        });
        toast(`เพิ่มตอนที่เหลือ ${missingIds.length} ตอนเข้าคิวดาวน์โหลดแล้ว`, 'success');
        state.queueDrawerDismissed = false;
        $('#queueDrawer').classList.remove('hidden');
      } catch (err) {
        toast(err.message);
      }
    });
    $('#seekBackBtn').addEventListener('click', () => { videoEl.currentTime = Math.max(0, videoEl.currentTime - 10); });
    $('#seekFwdBtn').addEventListener('click', () => { videoEl.currentTime = Math.min(videoEl.duration || 0, videoEl.currentTime + 10); });
    $('#playbackRateSelect').addEventListener('change', (e) => { videoEl.playbackRate = Number(e.target.value) || 1; });
    $('#pipBtn').addEventListener('click', () => {
      if (document.pictureInPictureElement) document.exitPictureInPicture?.().catch(() => {});
      else videoEl.requestPictureInPicture?.().catch(() => toast('เบราว์เซอร์ไม่รองรับ PiP สำหรับวิดีโอนี้'));
    });

    videoEl.addEventListener('timeupdate', () => saveCurrentWatchProgress(false));
    videoEl.addEventListener('pause', () => saveCurrentWatchProgress(true));
    videoEl.addEventListener('error', () => {
      if (state.view !== 'player' || state.livePreviewMode || !state.currentVideo || !state.currentEpisode?.mediaUrl) return;
      const errCode = videoEl.error?.code || 0;
      const currentKey = `${state.currentVideo.slug}::${state.currentEpisode.id}`;
      // On iPhone/Safari PWA, YouTube AV1 (av01) / VP9 (vp09) MP4 triggers MEDIA_ERR_SRC_NOT_SUPPORTED (4) or MEDIA_ERR_DECODE (3).
      if ((errCode === 3 || errCode === 4) && state.compatRetrySlug !== currentKey) {
        state.compatRetrySlug = currentKey;
        const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent || '');
        const msg = isIOS
          ? '⚠ ไฟล์นี้เข้ารหัส AV1/VP9 ซึ่ง iPhone ไม่รองรับ — อัปเดต server.exe ใหม่แล้วโหลดซ้ำ (จะโหลดเป็น H.264 อัตโนมัติ)'
          : '⚠ เบราว์เซอร์ไม่สามารถถอดรหัสวิดีโอนี้ได้';
        $('#playerOverlayBadge').textContent = msg;
        $('#playerOverlayBadge').classList.remove('hidden');
        toast(msg, 'error');
      }
    });
    videoEl.addEventListener('ended', () => {
      saveCurrentWatchProgress(true);
      if (!state.autoNext) return;
      // Auto-advance for Custom Playlist
      if (state.activeCustomPlaylist) {
        const cp = state.activeCustomPlaylist;
        if (cp.index + 1 < cp.items.length) {
          const nextItem = cp.items[cp.index + 1];
          toast(`เล่นรายการถัดไป: ${nextItem.title}`, 'info');
          openCustomPlaylist(cp.id, cp.index + 1);
        }
        return;
      }
      // Auto-advance to next downloaded episode in YouTube playlist
      if (state.currentVideo?.isPlaylist && state.currentEpisode) {
        const eps = state.currentVideo.episodes || [];
        const curIdx = eps.findIndex((e) => String(e.id) === String(state.currentEpisode.id));
        const nextEp = eps.slice(curIdx + 1).find((e) => e.downloaded);
        if (nextEp) {
          toast(`เล่นตอนถัดไป: ${nextEp.title}`, 'info');
          openPlayer(state.currentVideo.slug, nextEp.id);
        }
      }
    });

    // YouTube Auth / Cookies status & settings (Admin)
    async function refreshYtAuthStatus() {
      const pill = $('#ytAuthStatusPill');
      if (!pill || window.XenMediaWebLocal?.isLocalMode()) return;
      try {
        const cfg = await api('/api/config');
        const yt = cfg?.ytAuth;
        if (!yt) {
          pill.textContent = 'ต้องอัปเดต server.exe';
          pill.className = 'pill pill-warn';
          return;
        }
        if ($('#ytCookiesBrowserSelect')) $('#ytCookiesBrowserSelect').value = yt.cookiesBrowser || '';
        if (yt.hasCookiesFile) {
          pill.textContent = 'ใช้ cookies.txt แล้ว ✓';
          pill.className = 'pill pill-success';
        } else if (yt.cookiesBrowser) {
          pill.textContent = `ใช้เบราว์เซอร์ ${yt.cookiesBrowser} ✓`;
          pill.className = 'pill pill-success';
        } else {
          pill.textContent = 'ยังไม่ได้ตั้งค่า';
          pill.className = 'pill';
        }
      } catch {
        pill.textContent = 'ยังไม่เชื่อมต่อ';
        pill.className = 'pill';
      }
    }
    refreshYtAuthStatus();

    $('#saveYtAuthBtn')?.addEventListener('click', () => {
      if (window.XenMediaWebLocal?.isLocalMode()) return toast('กรุณาเชื่อมต่อ Server หลักก่อน');
      const browser = $('#ytCookiesBrowserSelect')?.value || '';
      const file = $('#ytCookiesFileInput')?.files?.[0] || null;
      const runSave = async (pin) => {
        let cookiesText = '';
        if (file) cookiesText = await file.text();
        await api('/api/admin/yt-cookies', {
          method: 'POST',
          headers: { 'X-Admin-Pin': pin },
          body: JSON.stringify({ pin, browser, cookiesText: cookiesText || undefined }),
        });
        if ($('#ytCookiesFileInput')) $('#ytCookiesFileInput').value = '';
        await refreshYtAuthStatus();
        toast('บันทึกการตั้งค่า YouTube Cookies แล้ว!', 'success');
      };
      if (state.adminPin) {
        runSave(state.adminPin).catch((e) => toast(e.message, 'error'));
      } else {
        openAdminPinModal({
          title: 'ยืนยัน Admin เพื่อบันทึก YouTube Cookies',
          desc: 'กรอกรหัสผู้ดูแลระบบเพื่อบันทึกการตั้งค่า',
          onConfirm: async (pin) => {
            await runSave(pin);
            state.adminPin = pin;
            sessionStorage.setItem('xenmedia_admin_pin', pin);
            updateAdminNavUI();
          },
        });
      }
    });

    $('#clearYtAuthBtn')?.addEventListener('click', () => {
      if (window.XenMediaWebLocal?.isLocalMode()) return toast('กรุณาเชื่อมต่อ Server หลักก่อน');
      const runClear = async (pin) => {
        await api('/api/admin/yt-cookies', { method: 'DELETE', headers: { 'X-Admin-Pin': pin } });
        await refreshYtAuthStatus();
        toast('ล้างค่า YouTube Cookies แล้ว');
      };
      if (state.adminPin) {
        runClear(state.adminPin).catch((e) => toast(e.message, 'error'));
      } else {
        openAdminPinModal({
          title: 'ยืนยัน Admin เพื่อล้าง YouTube Cookies',
          desc: 'กรอกรหัสผู้ดูแลระบบเพื่อดำเนินการ',
          onConfirm: runClear,
        });
      }
    });

    // Direct upload into a missing playlist episode slot
    let pendingEpisodeUpload = null;
    $('#episodeUploadInput')?.addEventListener('cancel', () => { pendingEpisodeUpload = null; });
    $('#episodeUploadInput')?.addEventListener('change', async (ev) => {
      const target = pendingEpisodeUpload;
      pendingEpisodeUpload = null;
      const file = ev.target.files?.[0];
      ev.target.value = '';
      if (!target || !file) return;
      const id = `upload_ep_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      let abortFn = null;
      upsertClientJob(
        {
          id,
          slug: target.slug,
          title: target.label,
          sourceType: 'upload',
          qualityLabel: formatBytes(file.size),
          status: 'running',
          stage: 'กำลังอัปโหลดไฟล์เข้าเพลย์ลิสต์...',
          percent: 0,
          downloadedBytes: 0,
          totalBytes: file.size || 0,
        },
        { immediate: true }
      );
      clientJobCancels.set(id, () => abortFn?.());
      state.queueDrawerDismissed = false;
      $('#queueDrawer').classList.remove('hidden');
      try {
        await uploadFileWithProgress({
          base: state.apiBase,
          pin: target.pin,
          file,
          uploadId: id,
          endpointPath: `/api/videos/${encodeURIComponent(target.slug)}/episodes/${encodeURIComponent(target.epId)}/upload`,
          onRegisterAbort: (fn) => { abortFn = fn; },
          onProgress: ({ loaded, total, percent, speedText, etaText }) => {
            upsertClientJob({
              id,
              status: 'running',
              stage: 'กำลังอัปโหลดไฟล์เข้าเพลย์ลิสต์...',
              percent,
              downloadedBytes: loaded,
              totalBytes: total || file.size,
              speedText,
              etaText,
            });
          },
          onUploadDone: () => {
            upsertClientJob({ id, status: 'running', stage: 'กำลังบันทึกตอนเข้าเพลย์ลิสต์...', percent: 96, speedText: '', etaText: '' }, { immediate: true });
          },
        });
        upsertClientJob({ id, status: 'completed', stage: 'อัปโหลดตอนเสร็จสิ้น พร้อมดูแล้ว!', percent: 100, downloadedBytes: file.size, totalBytes: file.size, speedText: '', etaText: '' }, { immediate: true });
        toast(`อัปโหลด ${target.label} เข้าเพลย์ลิสต์แล้ว!`, 'success');
        if (state.view === 'player' && state.currentVideo?.slug === target.slug) {
          openPlayer(target.slug, target.epId);
        }
        loadLibrary();
      } catch (err) {
        upsertClientJob(
          {
            id,
            status: err?.aborted ? 'cancelled' : 'error',
            stage: err?.aborted ? 'ยกเลิกการอัปโหลดแล้ว' : 'อัปโหลดตอนไม่สำเร็จ',
            error: err?.aborted ? null : err.message,
            speedText: '',
            etaText: '',
          },
          { immediate: true }
        );
        if (!err?.aborted) toast(`อัปโหลดตอนไม่สำเร็จ: ${err.message}`, 'error');
      } finally {
        clientJobCancels.delete(id);
      }
    });

    // Sidebar clicks (custom playlist item / episode switch / download episode / upload episode / up next)
    $('#sidebarList').addEventListener('click', async (e) => {
      const customPlEl = e.target.closest('[data-custom-pl-idx]');
      if (customPlEl && state.activeCustomPlaylist) {
        openCustomPlaylist(state.activeCustomPlaylist.id, Number(customPlEl.dataset.customPlIdx));
        return;
      }

      const upEpBtn = e.target.closest('[data-up-ep-id]');
      if (upEpBtn && state.currentVideo) {
        e.stopPropagation();
        if (window.XenMediaWebLocal?.isLocalMode()) return toast('กรุณาเชื่อมต่อ Server หลักก่อนอัปโหลด');
        const epId = upEpBtn.dataset.upEpId;
        const ep = (state.currentVideo.episodes || []).find((x) => String(x.id) === String(epId));
        const label = ep ? `#${ep.index} ${ep.title}` : `ตอน ${epId}`;
        const triggerPick = (pin) => {
          pendingEpisodeUpload = { slug: state.currentVideo.slug, epId, label, pin };
          $('#episodeUploadInput').value = '';
          $('#episodeUploadInput').click();
        };
        if (state.adminPin) {
          triggerPick(state.adminPin);
        } else {
          openAdminPinModal({
            title: 'ยืนยัน Admin เพื่ออัปโหลดตอนเข้าเพลย์ลิสต์',
            desc: `อัปโหลดไฟล์ลงใน: ${label}`,
            onConfirm: async (pin) => {
              await api('/api/admin/verify', { method: 'POST', body: JSON.stringify({ pin, revealDisk: false }) });
              state.adminPin = pin;
              sessionStorage.setItem('xenmedia_admin_pin', pin);
              updateAdminNavUI();
              triggerPick(pin);
            },
          });
        }
        return;
      }

      const dlEpBtn = e.target.closest('[data-dl-ep-id]');
      if (dlEpBtn && state.currentVideo) {
        e.stopPropagation();
        try {
          await api('/api/download', {
            method: 'POST',
            body: JSON.stringify({
              url: state.currentVideo.sourceUrl,
              analyzedData: state.currentVideo,
              selectedEpisodeIds: [dlEpBtn.dataset.dlEpId],
            }),
          });
          toast('เพิ่มตอนเข้าคิวดาวน์โหลดแล้ว', 'success');
          state.queueDrawerDismissed = false;
          $('#queueDrawer').classList.remove('hidden');
        } catch (err) {
          toast(err.message);
        }
        return;
      }

      const epEl = e.target.closest('[data-ep-id]');
      if (epEl && state.currentVideo) {
        if (epEl.dataset.epDl === '1') {
          openPlayer(state.currentVideo.slug, epEl.dataset.epId);
        } else {
          toast('ตอนนี้ยังไม่ได้ดาวน์โหลด กดปุ่ม "โหลด" ด้านขวา');
        }
        return;
      }

      const nextEl = e.target.closest('[data-play-slug]');
      if (nextEl) {
        openPlayer(nextEl.dataset.playSlug);
      }
    });

    // Edit Metadata Modal
    $('#closeEditMetaBtn').addEventListener('click', () => $('#editMetaModal').classList.add('hidden'));
    $('#cancelEditMetaBtn').addEventListener('click', () => $('#editMetaModal').classList.add('hidden'));
    $('#editMetaForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.currentVideo) return;
      try {
        const res = await api(`/api/videos/${encodeURIComponent(state.currentVideo.slug)}`, {
          method: 'PATCH',
          body: JSON.stringify({
            title: $('#editTitleInput').value.trim(),
            category: $('#editCategoryInput').value.trim(),
            channel: $('#editChannelInput').value.trim(),
            description: $('#editDescInput').value.trim(),
          }),
        });
        state.currentVideo = res.video;
        $('#playerMainTitle').textContent = res.video.title;
        renderPlayerInfo(res.video, state.currentEpisode);
        $('#editMetaModal').classList.add('hidden');
        toast('บันทึกข้อมูลเรียบร้อยแล้ว', 'success');
        loadLibrary();
      } catch (err) {
        toast(err.message);
      }
    });

    // Cinema Player Keyboard Shortcuts
    window.addEventListener('keydown', (e) => {
      if (state.view !== 'player') return;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
      const k = e.key.toLowerCase();
      if (k === ' ' || k === 'k') {
        e.preventDefault();
        if (videoEl.paused) videoEl.play().catch(() => {});
        else videoEl.pause();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        videoEl.currentTime = Math.max(0, videoEl.currentTime - 5);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        videoEl.currentTime = Math.min(videoEl.duration || 0, videoEl.currentTime + 5);
      } else if (k === 'j') {
        videoEl.currentTime = Math.max(0, videoEl.currentTime - 10);
      } else if (k === 'l') {
        videoEl.currentTime = Math.min(videoEl.duration || 0, videoEl.currentTime + 10);
      } else if (k === 'm') {
        videoEl.muted = !videoEl.muted;
      } else if (k === 'f') {
        if (!document.fullscreenElement) $('#videoStage').requestFullscreen?.().catch(() => {});
        else document.exitFullscreen?.().catch(() => {});
      } else if (k === 't') {
        $('#theaterToggleBtn').click();
      } else if (e.shiftKey && k === 'n') {
        e.preventDefault();
        stepPlaylistEpisode(1);
      } else if (e.shiftKey && k === 'p') {
        e.preventDefault();
        stepPlaylistEpisode(-1);
      }
    });
  }

  // ---------- Boot ----------
  loadCustomPlaylists();
  bindEvents();
  const isWebLocal = Boolean(window.XenMediaWebLocal && window.XenMediaWebLocal.isLocalMode());
  if (!isWebLocal) {
    connectSSE();
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && (!activeEventSource || activeEventSource.readyState === EventSource.CLOSED)) {
        setTimeout(() => connectSSE(), 500);
      }
    });
  }
  loadLibrary();
})();
