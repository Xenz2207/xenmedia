const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const storage = require('./storage');
const { downloadM3u8ToMp4, buildHeaders, runFfmpeg } = require('./hls');
const { findToolBinary, getYtDlpExtraArgs } = require('./tools');

function probeMedia(filePath) {
  return new Promise((resolve) => {
    const proc = spawn(
      findToolBinary('ffprobe'),
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
      { windowsHide: true }
    );
    let out = '';
    proc.stdout.on('data', (d) => (out += d.toString('utf8')));
    proc.on('error', () => resolve(null));
    proc.on('close', (code) => {
      if (code !== 0) return resolve(null);
      try {
        const json = JSON.parse(out);
        const vStream = (json.streams || []).find((s) => s.codec_type === 'video');
        const aStream = (json.streams || []).find((s) => s.codec_type === 'audio');
        const duration = Math.round(parseFloat(json.format?.duration || vStream?.duration || '0') || 0);
        const width = vStream?.width || 0;
        const height = vStream?.height || 0;
        resolve({
          duration,
          width,
          height,
          resolution: height ? `${height}p` : '',
          videoCodec: vStream?.codec_name || '',
          audioCodec: aStream?.codec_name || '',
        });
      } catch {
        resolve(null);
      }
    });
  });
}

async function downloadPosterToFile(posterUrl, dir, headers = {}) {
  if (!posterUrl || !/^https?:\/\//i.test(posterUrl)) return null;
  try {
    const res = await fetch(posterUrl, { headers: buildHeaders(headers, posterUrl), redirect: 'follow' });
    if (!res.ok) return null;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 200) return null;
    let ext = '.jpg';
    if (ct.includes('webp')) ext = '.webp';
    else if (ct.includes('png')) ext = '.png';
    else if (ct.includes('avif')) ext = '.avif';
    const fileName = `poster${ext}`;
    fs.writeFileSync(path.join(dir, fileName), buf);
    return fileName;
  } catch {
    return null;
  }
}

function isValidJpegFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return false;
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < 100) return false;
    const fd = fs.openSync(filePath, 'r');
    try {
      const header = Buffer.alloc(2);
      const bytesRead = fs.readSync(fd, header, 0, 2, 0);
      return bytesRead === 2 && header[0] === 0xff && header[1] === 0xd8;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

async function generatePosterFromVideo(videoPath, dir, duration = 0) {
  const outName = 'poster.jpg';
  const outPath = path.join(dir, outName);
  const dur = Number(duration) || 0;
  const seekSec = dur > 20 ? Math.min(Math.round(dur * 0.15), 60) : dur > 0 ? Math.min(dur * 0.15, 2) : 0;

  // Ensure stale/hidden target file never blocks FFmpeg overwrite on Windows
  if (fs.existsSync(outPath)) {
    storage.setWinFileVisibility(outPath, false);
    try { fs.unlinkSync(outPath); } catch {}
  }

  const attempts = [
    [
      '-y',
      '-ss',
      String(seekSec),
      '-i',
      videoPath,
      '-map',
      '0:v:0',
      '-frames:v',
      '1',
      '-update',
      '1',
      '-vf',
      "scale='min(1280,iw)':-2,format=yuvj420p",
      '-q:v',
      '3',
      outPath,
    ],
    [
      '-y',
      '-i',
      videoPath,
      '-map',
      '0:v:0',
      '-frames:v',
      '1',
      '-update',
      '1',
      '-vf',
      "thumbnail=24,scale='min(1280,iw)':-2,format=yuvj420p",
      '-q:v',
      '3',
      outPath,
    ],
    [
      '-y',
      '-i',
      videoPath,
      '-frames:v',
      '1',
      '-update',
      '1',
      '-q:v',
      '4',
      outPath,
    ],
  ];

  for (const args of attempts) {
    try {
      await runFfmpeg(args);
      if (isValidJpegFile(outPath)) return outName;
    } catch {}
    try { fs.unlinkSync(outPath); } catch {}
  }
  return null;
}

let posterBackfillPromise = null;

async function ensureMissingPosters({ onCreated, onError } = {}) {
  if (posterBackfillPromise) return posterBackfillPromise;
  posterBackfillPromise = (async () => {
    const videos = storage.listAllVideos();
    let created = 0;
    let failed = 0;
    const errors = [];

    for (const item of videos) {
      const video = storage.getVideo(item.slug);
      if (!video || video.posterLocalUrl || video.posterUrl || video.audioOnly || !video.downloaded || video.isPlaylist) {
        continue;
      }
      if (!storage.VIDEO_EXTS.has(path.extname(video.mediaFile || '').toLowerCase())) continue;

      const dir = storage.getVideoDir(video.slug);
      try {
        const mediaPath = path.join(dir, video.mediaFile);
        const probe = await probeMedia(mediaPath);
        const posterFile = await generatePosterFromVideo(mediaPath, dir, probe?.duration || video.duration || 0);
        if (!posterFile) throw new Error('Could not generate poster; check FFmpeg and the media file');
        created++;
        onCreated?.(video.slug);
      } catch (err) {
        failed++;
        errors.push({ slug: video.slug, error: err.message });
        onError?.(video.slug, err);
      } finally {
        if (video.hidden) storage.setWinFileVisibility(dir, storage.isDiskHiddenVaultLocked());
      }
    }

    if (created > 0) {
      storage.rebuildLibraryIndex();
    }
    return {
      total: videos.length,
      created,
      failed,
      skipped: videos.length - created - failed,
      errors,
    };
  })();

  try {
    return await posterBackfillPromise;
  } finally {
    posterBackfillPromise = null;
  }
}

function buildYtDlpFormatSelector(quality = 'best') {
  if (quality === 'audio') return 'bestaudio/best';
  const h = parseInt(quality, 10);
  if (Number.isFinite(h) && h > 0) {
    // Prefer H.264 (avc1) + AAC (mp4a) first so downloads play natively on iPhone/iPad Safari & PWA as well as PC/Android.
    return [
      `bestvideo[height<=${h}][vcodec^=avc1][ext=mp4]+bestaudio[acodec^=mp4a][ext=m4a]`,
      `bestvideo[height<=${h}][vcodec^=avc1]+bestaudio[acodec^=mp4a]`,
      `bestvideo[height<=${h}][ext=mp4]+bestaudio[ext=m4a]`,
      `bestvideo[height<=${h}]+bestaudio`,
      `best[height<=${h}]`,
      'best',
    ].join('/');
  }
  return [
    'bestvideo[vcodec^=avc1][ext=mp4]+bestaudio[acodec^=mp4a][ext=m4a]',
    'bestvideo[vcodec^=avc1]+bestaudio[acodec^=mp4a]',
    'bestvideo[ext=mp4]+bestaudio[ext=m4a]',
    'bestvideo+bestaudio',
    'best',
  ].join('/');
}

function parseSizeToBytes(valStr, unitStr) {
  const val = parseFloat(valStr);
  if (!Number.isFinite(val)) return 0;
  const u = (unitStr || '').toLowerCase();
  if (u.startsWith('g')) return Math.round(val * 1024 * 1024 * 1024);
  if (u.startsWith('m')) return Math.round(val * 1024 * 1024);
  if (u.startsWith('k')) return Math.round(val * 1024);
  return Math.round(val);
}

class DownloadManager extends EventEmitter {
  constructor() {
    super();
    this.jobs = new Map();
    this.queue = [];
    this.running = false;
  }

  listJobs() {
    return Array.from(this.jobs.values()).map((j) => this._publicJob(j));
  }

  _publicJob(job) {
    return {
      id: job.id,
      slug: job.slug,
      title: job.title,
      sourceType: job.sourceType,
      qualityLabel: job.qualityLabel,
      status: job.status, // queued | running | completed | cancelled | error
      stage: job.stage,
      percent: job.percent,
      speedText: job.speedText || '',
      etaText: job.etaText || '',
      downloadedBytes: job.downloadedBytes || 0,
      totalItems: job.totalItems || 1,
      completedItems: job.completedItems || 0,
      failedItems: job.failedItems || 0,
      segmentsDone: job.segmentsDone || 0,
      segmentsTotal: job.segmentsTotal || 0,
      hidden: Boolean(job.hidden),
      error: job.error || null,
      createdAt: job.createdAt,
      finishedAt: job.finishedAt || null,
    };
  }

  _emitUpdate(job) {
    this.emit('update', this._publicJob(job));
  }

  async enqueue({
    url,
    analyzedData,
    title,
    quality = 'best',
    qualityLabel = '',
    variantUrl = null,
    audioUrl = null,
    headers = {},
    concurrency = 4,
    selectedEpisodeIds = null,
    category = '',
    hidden = false,
  }) {
    const info = analyzedData || {};
    const sourceUrl = String(url || info.sourceUrl || '').trim();
    if (!sourceUrl || !/^https?:\/\//i.test(sourceUrl)) {
      throw new Error('กรุณาระบุ URL ที่ถูกต้อง');
    }

    const sourceType =
      info.sourceType ||
      (/\.m3u8(\?|$|#)/i.test(sourceUrl)
        ? 'hls'
        : /(youtube\.com|youtu\.be)/i.test(sourceUrl)
        ? 'youtube'
        : 'direct');

    const isPlaylist = Boolean(info.isPlaylist && Array.isArray(info.episodes) && info.episodes.length > 0);
    let targetEpisodes = [];
    if (isPlaylist) {
      if (Array.isArray(selectedEpisodeIds) && selectedEpisodeIds.length > 0) {
        const wanted = new Set(selectedEpisodeIds.map(String));
        targetEpisodes = info.episodes.filter((e) => wanted.has(String(e.id)) || wanted.has(String(e.sourceUrl)));
      } else {
        targetEpisodes = info.episodes.filter((e) => !e.downloaded);
        if (targetEpisodes.length === 0) targetEpisodes = info.episodes;
      }
      if (targetEpisodes.length === 0) throw new Error('ไม่ได้เลือกตอนสำหรับดาวน์โหลด');
    }

    const existing = storage.findMatchingVideo({
      sourceUrl,
      sourceId: info.sourceId || '',
      slug: info.slug || '',
      isPlaylist,
    });

    const rawTitle = String(title || info.title || '').trim();
    let finalTitle = rawTitle || (existing?.title || '');
    if (!finalTitle || /^untitled(\s+video)?$/i.test(finalTitle)) {
      try {
        const u = new URL(info.pageUrl || sourceUrl);
        const seg = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '')
          .replace(/\.(m3u8|mp4|webm|mkv|html?|php)$/i, '')
          .replace(/[-_]+/g, ' ')
          .trim();
        finalTitle =
          seg && !/^(index|master|playlist|stream|video|master\.jpeg)$/i.test(seg)
            ? `${seg} (${u.hostname})`
            : `Video ${u.hostname} ${new Date().toISOString().slice(11, 19).replace(/:/g, '')}`;
      } catch {
        finalTitle = `Video ${Date.now().toString(36)}`;
      }
    }

    const finalHidden = hidden ? true : Boolean(existing?.hidden);
    const slug = existing ? existing.slug : storage.makeUniqueSlug(finalTitle || info.slug);

    let host = info.sourceHost || '';
    try {
      if (!host) host = new URL(sourceUrl).host;
    } catch {}

    // Persist metadata entry right away (or keep hidden flag)
    storage.saveVideo({
      ...(existing || {}),
      slug,
      title: finalTitle,
      description: info.description || existing?.description || '',
      sourceType,
      sourceUrl,
      sourceId: info.sourceId || existing?.sourceId || '',
      sourceHost: host,
      channel: info.channel || existing?.channel || host,
      category: category || info.category || existing?.category || (sourceType === 'youtube' ? 'YouTube' : 'HLS / M3U8'),
      tags: info.tags || existing?.tags || [],
      duration: info.duration || existing?.duration || 0,
      resolution: info.resolution || existing?.resolution || '',
      qualityLabel: qualityLabel || quality,
      audioOnly: quality === 'audio',
      posterUrl: info.posterUrl || existing?.posterUrl || '',
      isPlaylist,
      episodes: isPlaylist
        ? info.episodes.map((ep) => {
            const prevEp = existing?.episodes?.find((p) => String(p.id) === String(ep.id));
            return prevEp ? { ...ep, ...prevEp } : ep;
          })
        : undefined,
      headers: Object.keys(headers || {}).length > 0 ? headers : info.headers || undefined,
      hidden: finalHidden,
    });

    const id = `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const job = {
      id,
      slug,
      title: finalTitle,
      sourceType,
      sourceUrl,
      posterUrl: info.posterUrl || '',
      quality,
      qualityLabel: qualityLabel || (quality === 'best' ? 'สูงสุด' : quality),
      variantUrl,
      audioUrl,
      headers: { ...(info.headers || {}), ...(headers || {}) },
      concurrency: Math.min(8, Math.max(1, Number(concurrency) || 4)),
      isPlaylist,
      targetEpisodes,
      hidden: finalHidden,
      status: 'queued',
      stage: 'รอคิว...',
      percent: 0,
      speedText: '',
      etaText: '',
      downloadedBytes: 0,
      totalItems: isPlaylist ? targetEpisodes.length : 1,
      completedItems: 0,
      failedItems: 0,
      segmentsDone: 0,
      segmentsTotal: 0,
      abortController: new AbortController(),
      activeProc: null,
      error: null,
      createdAt: new Date().toISOString(),
      finishedAt: null,
    };

    this.jobs.set(id, job);
    this.queue.push(id);
    this._emitUpdate(job);
    this._processQueue();
    return this._publicJob(job);
  }

  cancelJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return false;
    job.abortController.abort();
    if (job.activeProc) {
      try {
        job.activeProc.kill('SIGTERM');
      } catch {}
    }
    if (job.status === 'queued') {
      job.status = 'cancelled';
      job.stage = 'ยกเลิกแล้ว';
      job.finishedAt = new Date().toISOString();
      this.queue = this.queue.filter((id) => id !== jobId);
      this._emitUpdate(job);
    }
    return true;
  }

  async _processQueue() {
    if (this.running) return;
    this.running = true;
    while (this.queue.length > 0) {
      const id = this.queue.shift();
      const job = this.jobs.get(id);
      if (!job || job.abortController.signal.aborted) continue;
      await this._runJob(job);
    }
    this.running = false;
  }

  async _runYtDlpDownload({ job, targetUrl, destBaseNoExt, quality, onProgress }) {
    const isAudio = quality === 'audio';
    const outTemplate = `${destBaseNoExt}.%(ext)s`;
    const args = [
      '--newline',
      '--no-playlist',
      '--no-part',
      ...getYtDlpExtraArgs({ isPlaylistItem: Boolean(job.isPlaylist) }),
      '-o',
      outTemplate,
    ];

    if (isAudio) {
      args.push('-f', 'bestaudio/best', '-x', '--audio-format', 'mp3', '--audio-quality', '0');
    } else {
      args.push(
        '-f',
        buildYtDlpFormatSelector(quality),
        '--merge-output-format',
        'mp4',
        '--postprocessor-args',
        'Merger:-movflags +faststart'
      );
    }

    for (const [k, v] of Object.entries(job.headers || {})) {
      if (k && v) args.push('--add-header', `${k}:${v}`);
    }
    args.push(targetUrl);

    return new Promise((resolve, reject) => {
      const proc = spawn(findToolBinary('yt-dlp'), args, { windowsHide: true });
      job.activeProc = proc;
      let stderrTail = '';

      const onAbort = () => {
        try {
          proc.kill('SIGTERM');
        } catch {}
      };
      job.abortController.signal.addEventListener('abort', onAbort, { once: true });

      const parseLine = (line) => {
        const dlMatch = line.match(
          /\[download\]\s+(\d+(?:\.\d+)?)%\s+of\s+~?([\d.]+)([KMG]?i?B)(?:\s+at\s+([\d.]+[KMG]?i?B\/s))?(?:\s+ETA\s+(\S+))?/i
        );
        if (dlMatch) {
          const pct = Math.min(96, Math.round(parseFloat(dlMatch[1])));
          const totalBytes = parseSizeToBytes(dlMatch[2], dlMatch[3]);
          onProgress?.({
            percent: pct,
            downloadedBytes: Math.round((totalBytes * pct) / 100),
            speedText: dlMatch[4] || '',
            etaText: dlMatch[5] || '',
            stage: `กำลังดาวน์โหลด ${pct}%${dlMatch[4] ? ` • ${dlMatch[4]}` : ''}${dlMatch[5] ? ` • ETA ${dlMatch[5]}` : ''}`,
          });
        } else if (/\[Merger\]|\[ExtractAudio\]|Merging formats/i.test(line)) {
          onProgress?.({ percent: 97, stage: 'กำลังรวมภาพและเสียง (FFmpeg)...' });
        }
      };

      let buf = '';
      proc.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || '';
        for (const l of lines) parseLine(l);
      });
      proc.stderr.on('data', (chunk) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
      });
      proc.on('error', (err) => {
        job.activeProc = null;
        job.abortController.signal.removeEventListener('abort', onAbort);
        reject(err);
      });
      proc.on('close', (code) => {
        job.activeProc = null;
        job.abortController.signal.removeEventListener('abort', onAbort);
        if (job.abortController.signal.aborted) return reject(new Error('ถูกยกเลิก'));
        if (code !== 0) {
          const msg = stderrTail.trim().split('\n').filter(Boolean).slice(-2).join(' | ');
          return reject(new Error(msg || `yt-dlp ล้มเหลว (exit ${code})`));
        }
        // Locate produced file
        const dir = path.dirname(destBaseNoExt);
        const prefix = path.basename(destBaseNoExt) + '.';
        const files = fs
          .readdirSync(dir)
          .filter((f) => f.startsWith(prefix) && storage.MEDIA_EXTS.has(path.extname(f).toLowerCase()));
        if (files.length === 0) return reject(new Error('ไม่พบไฟล์วิดีโอหลังดาวน์โหลดเสร็จ'));
        resolve(path.join(dir, files[0]));
      });
    });
  }

  async _downloadDirectStream({ job, targetUrl, destPath }) {
    const headers = buildHeaders(job.headers, targetUrl);
    const res = await fetch(targetUrl, {
      headers,
      redirect: 'follow',
      signal: job.abortController.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);

    const totalBytes = parseInt(res.headers.get('content-length') || '0', 10) || 0;
    const tmpPath = `${destPath}.tmp`;
    const ws = fs.createWriteStream(tmpPath);
    const reader = res.body.getReader();
    let received = 0;
    const startMs = Date.now();
    let lastEmit = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (job.abortController.signal.aborted) throw new Error('ถูกยกเลิก');
        ws.write(Buffer.from(value));
        received += value.length;
        const now = Date.now();
        if (now - lastEmit > 300) {
          lastEmit = now;
          const speedBps = received / Math.max(0.2, (now - startMs) / 1000);
          const pct = totalBytes > 0 ? Math.min(99, Math.round((received / totalBytes) * 100)) : 50;
          job.percent = pct;
          job.downloadedBytes = received;
          job.speedText = `${(speedBps / 1024 / 1024).toFixed(2)} MB/s`;
          job.stage = `กำลังโหลด ${(received / 1024 / 1024).toFixed(1)} MB${totalBytes ? ` / ${(totalBytes / 1024 / 1024).toFixed(1)} MB` : ''}`;
          this._emitUpdate(job);
        }
      }
      await new Promise((resolve, reject) => {
        ws.on('finish', resolve);
        ws.on('error', reject);
        ws.end();
      });
      fs.renameSync(tmpPath, destPath);
      return destPath;
    } catch (err) {
      ws.destroy();
      try {
        if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
      } catch {}
      throw err;
    }
  }

  async _runJob(job) {
    job.status = 'running';
    job.stage = 'กำลังเตรียมโฟลเดอร์และข้อมูล...';
    this._emitUpdate(job);

    const videoDir = storage.getVideoDir(job.slug);
    storage.ensureDir(videoDir);
    const workDir = path.join(videoDir, `.work_${job.id}`);

    try {
      // Download poster if available
      let posterFile = storage.getVideo(job.slug)?.posterFile || null;
      if (!posterFile && job.posterUrl) {
        posterFile = await downloadPosterToFile(job.posterUrl, videoDir, job.headers);
        if (posterFile) {
          storage.saveVideo({ slug: job.slug, posterFile });
        }
      }

      if (job.isPlaylist) {
        const epDir = storage.getEpisodesDir(job.slug);
        storage.ensureDir(epDir);
        const total = job.targetEpisodes.length;
        let lastEpisodeError = '';

        for (let i = 0; i < total; i++) {
          if (job.abortController.signal.aborted) throw new Error('ถูกยกเลิก');
          const ep = job.targetEpisodes[i];
          const baseName = `${String(ep.index || i + 1).padStart(3, '0')}_${storage.sanitizeSlug(ep.title, `ep-${i + 1}`).slice(0, 42)}`;
          const destBase = path.join(epDir, baseName);

          job.stage = `[${i + 1}/${total}] กำลังโหลด: ${ep.title}`;
          this._emitUpdate(job);

          try {
            const producedPath = await this._runYtDlpDownload({
              job,
              targetUrl: ep.sourceUrl,
              destBaseNoExt: destBase,
              quality: job.quality,
              onProgress: (p) => {
                const overall = Math.round(((i + (p.percent || 0) / 100) / total) * 100);
                job.percent = Math.min(99, overall);
                job.speedText = p.speedText || job.speedText;
                job.etaText = p.etaText || job.etaText;
                job.stage = `[${i + 1}/${total}] ${ep.title} (${p.percent || 0}%)`;
                this._emitUpdate(job);
              },
            });

            const probe = await probeMedia(producedPath);
            const fileName = path.basename(producedPath);

            // Download episode thumbnail if available
            let thumbFile = null;
            if (ep.thumbUrl) {
              try {
                const tRes = await fetch(ep.thumbUrl);
                if (tRes.ok) {
                  const buf = Buffer.from(await tRes.arrayBuffer());
                  if (buf.length > 200) {
                    thumbFile = `${baseName}.jpg`;
                    fs.writeFileSync(path.join(epDir, thumbFile), buf);
                  }
                }
              } catch {}
            }

            // Update episode in video.json immediately so completed episodes can be watched right away
            const cur = storage.getVideo(job.slug);
            if (cur) {
              const updatedEps = (cur.episodes || []).map((item) =>
                String(item.id) === String(ep.id)
                  ? {
                      ...item,
                      fileName,
                      thumbFile: thumbFile || item.thumbFile || null,
                      downloaded: true,
                      duration: probe?.duration || item.duration || 0,
                      resolution: probe?.resolution || item.resolution || '',
                    }
                  : item
              );
              storage.saveVideo({ ...cur, episodes: updatedEps });
            }

            job.completedItems++;
            this._emitUpdate(job);
            // Polite pacing between playlist episodes to reduce YouTube rate-limit triggers
            if (i + 1 < total && !job.abortController.signal.aborted) {
              await new Promise((r) => setTimeout(r, 2500));
            }
          } catch (epErr) {
            if (job.abortController.signal.aborted) throw epErr;
            job.failedItems++;
            lastEpisodeError = epErr.message || 'ดาวน์โหลดไม่สำเร็จ';
            job.stage = `[${i + 1}/${total}] พลาด: ${ep.title} (${lastEpisodeError})`;
            this._emitUpdate(job);
          }
        }
        if (job.completedItems === 0 && job.failedItems > 0) {
          throw new Error(lastEpisodeError || 'ดาวน์โหลดเพลย์ลิสต์ไม่สำเร็จ');
        }
        if (job.failedItems > 0) {
          job.error = `โหลดไม่สำเร็จ ${job.failedItems} ตอน: ${lastEpisodeError}`;
        }
      } else {
        // Single Video Download (YouTube / HLS M3U8 / Direct)
        let producedPath = null;

        if (job.sourceType === 'hls') {
          const outMp4 = path.join(videoDir, 'video.mp4');
          const tmpMp4 = path.join(workDir, 'output.mp4');
          storage.ensureDir(workDir);

          try {
            await downloadM3u8ToMp4({
              m3u8Url: job.sourceUrl,
              variantUrl: job.variantUrl,
              audioUrl: job.audioUrl,
              headers: job.headers,
              outputMp4Path: tmpMp4,
              workDir,
              concurrency: job.concurrency,
              signal: job.abortController.signal,
              onProgress: (p) => {
                if (p.percent !== undefined) job.percent = p.percent;
                if (p.stage) job.stage = p.stage;
                if (p.segmentsDone !== undefined) job.segmentsDone = p.segmentsDone;
                if (p.segmentsTotal !== undefined) job.segmentsTotal = p.segmentsTotal;
                if (p.downloadedBytes !== undefined) job.downloadedBytes = p.downloadedBytes;
                if (p.speedBps) job.speedText = `${(p.speedBps / 1024 / 1024).toFixed(2)} MB/s`;
                this._emitUpdate(job);
              },
            });
            fs.renameSync(tmpMp4, outMp4);
            producedPath = outMp4;
          } catch (hlsErr) {
            if (job.abortController.signal.aborted) throw hlsErr;
            // Automatic fallback to yt-dlp for exotic/live HLS streams
            job.stage = `กำลังสลับใช้ yt-dlp สำรอง (${hlsErr.message.slice(0, 60)})...`;
            this._emitUpdate(job);
            producedPath = await this._runYtDlpDownload({
              job,
              targetUrl: job.variantUrl || job.sourceUrl,
              destBaseNoExt: path.join(videoDir, 'video'),
              quality: 'best',
              onProgress: (p) => {
                if (p.percent !== undefined) job.percent = p.percent;
                if (p.stage) job.stage = p.stage;
                if (p.speedText) job.speedText = p.speedText;
                if (p.etaText) job.etaText = p.etaText;
                this._emitUpdate(job);
              },
            });
          }
        } else if (job.sourceType === 'direct') {
          let ext = '.mp4';
          try {
            const pExt = path.extname(new URL(job.sourceUrl).pathname).toLowerCase();
            if (storage.MEDIA_EXTS.has(pExt)) ext = pExt;
          } catch {}
          const destPath = path.join(videoDir, `video${ext}`);
          producedPath = await this._downloadDirectStream({
            job,
            targetUrl: job.sourceUrl,
            destPath,
          });
        } else {
          // YouTube & yt-dlp supported sites
          producedPath = await this._runYtDlpDownload({
            job,
            targetUrl: job.sourceUrl,
            destBaseNoExt: path.join(videoDir, 'video'),
            quality: job.quality,
            onProgress: (p) => {
              if (p.percent !== undefined) job.percent = p.percent;
              if (p.stage) job.stage = p.stage;
              if (p.downloadedBytes) job.downloadedBytes = p.downloadedBytes;
              if (p.speedText) job.speedText = p.speedText;
              if (p.etaText) job.etaText = p.etaText;
              this._emitUpdate(job);
            },
          });
        }

        // Probe media & generate poster if missing
        const probe = await probeMedia(producedPath);
        if (!posterFile && job.quality !== 'audio') {
          posterFile = await generatePosterFromVideo(producedPath, videoDir, probe?.duration || 0);
        }

        storage.saveVideo({
          slug: job.slug,
          mediaFile: path.basename(producedPath),
          posterFile: posterFile || undefined,
          duration: probe?.duration || undefined,
          resolution: probe?.resolution || undefined,
          videoCodec: probe?.videoCodec || '',
          audioCodec: probe?.audioCodec || '',
          audioOnly: job.quality === 'audio',
        });

        job.completedItems = 1;
      }

      job.status = 'completed';
      job.percent = 100;
      job.stage =
        job.isPlaylist && job.failedItems > 0
          ? `เสร็จสิ้น ${job.completedItems}/${job.totalItems} ตอน (ไม่สำเร็จ ${job.failedItems} ตอน)`
          : 'ดาวน์โหลดเสร็จสิ้น พร้อมรับชม!';
      job.finishedAt = new Date().toISOString();
      this._emitUpdate(job);
    } catch (err) {
      if (job.abortController.signal.aborted) {
        job.status = 'cancelled';
        job.stage = 'ยกเลิกแล้ว';
      } else {
        job.status = 'error';
        job.error = err.message;
        job.stage = `ผิดพลาด: ${err.message}`;
      }
      job.finishedAt = new Date().toISOString();
      this._emitUpdate(job);
    } finally {
      try {
        if (fs.existsSync(workDir)) fs.rmSync(workDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

module.exports = new DownloadManager();
module.exports.probeMedia = probeMedia;
module.exports.generatePosterFromVideo = generatePosterFromVideo;
module.exports.ensureMissingPosters = ensureMissingPosters;
