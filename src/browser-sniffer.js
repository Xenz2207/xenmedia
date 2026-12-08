const EventEmitter = require('events');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const storage = require('./storage');
const { analyzeM3u8, parseM3u8Text, DEFAULT_UA } = require('./hls');

const VIEWPORT_WIDTH = 1280;
const VIEWPORT_HEIGHT = 720;

const M3U8_RE = /\.m3u8(\?|$|#)/i;
const MPD_RE = /\.mpd(\?|$|#)/i;
const DIRECT_MEDIA_RE = /\.(mp4|webm|mkv|mov)(\?|$|#)/i;
const IGNORED_EXT_RE = /\.(ts|m4s|jpg|jpeg|png|webp|gif|svg|css|js|woff2?|ico|json|vtt|srt)(\?|$|#)/i;

const AD_URL_PATTERNS = [
  /doubleclick\.net/i,
  /googlesyndication\.com/i,
  /googleadservices\.com/i,
  /imasdk\.googleapis\.com/i,
  /adservice\.google/i,
  /popads\.net/i,
  /popcash\.net/i,
  /exoclick\.com/i,
  /exosrv\.com/i,
  /juicyads\.com/i,
  /trafficjunky/i,
  /adsterra/i,
  /propellerads/i,
  /adtelligent/i,
  /springserve/i,
  /spotxchange/i,
  /pubmatic/i,
  /openx\.net/i,
  /rubiconproject/i,
  /taboola\.com/i,
  /outbrain\.com/i,
  /mgid\.com/i,
  /\/(vast|vpaid|preroll|midroll|adserver|adsystem|advert|commercial|sponsor|promo_ad|ad_video)[/_.-]/i,
  /[?&](ad_type|vast|preroll|ad_id|adtag)=/i,
];

function findBrowserExecutable() {
  const candidates = [
    { name: 'Brave', path: path.join(process.env.ProgramFiles || 'C:\\Program Files', 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe') },
    { name: 'Brave', path: path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe') },
    { name: 'Brave', path: path.join(process.env.LOCALAPPDATA || '', 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe') },
    { name: 'Chrome', path: path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe') },
    { name: 'Chrome', path: path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe') },
    { name: 'Edge', path: path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
    { name: 'Edge', path: path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
  ];
  for (const c of candidates) {
    if (c.path && fs.existsSync(c.path)) return c;
  }
  return null;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function classifyStream(url, contentType = '') {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('mpegurl') || ct.includes('application/vnd.apple.mpegurl')) return 'hls';
  if (ct.includes('dash+xml')) return 'mpd';
  if (M3U8_RE.test(url)) return 'hls';
  if (MPD_RE.test(url)) return 'mpd';
  if (ct.startsWith('video/mp4') || ct.startsWith('video/webm') || DIRECT_MEDIA_RE.test(url)) return 'direct';
  return null;
}

function isLikelyAdUrl(url) {
  return AD_URL_PATTERNS.some((re) => re.test(String(url || '')));
}

function normalizeHeaderMap(raw = {}) {
  const out = {};
  for (const [k, v] of Object.entries(raw || {})) {
    const lower = k.toLowerCase();
    if (lower === 'referer') out.Referer = String(v);
    else if (lower === 'origin') out.Origin = String(v);
    else if (lower === 'user-agent') out['User-Agent'] = String(v);
    else if (lower === 'cookie') out.Cookie = String(v);
  }
  return out;
}

class BrowserSniffer extends EventEmitter {
  constructor() {
    super();
    this.proc = null;
    this.ws = null;
    this.cdpPort = null;
    this.browserName = '';
    this.activeUrl = '';
    this.pageTitle = '';
    this.mainTargetId = null;
    this.mainSessionId = null;
    this.blockPopups = true;
    this.blockedPopups = 0;
    this.cmdId = 1;
    this.pendingCmds = new Map();
    this.streams = new Map();
    this.requestMeta = new Map();
    this.attachedSessions = new Set();
    this.mjpegClients = new Set();
    this.lastFrameJpeg = null;
    this.lastFrameAt = 0;
    this.screencastStarted = false;
    this.fallbackPollTimer = null;
  }

  getStatus() {
    return {
      active: Boolean(this.proc && !this.proc.killed),
      browserName: this.browserName,
      url: this.activeUrl,
      pageTitle: this.pageTitle,
      viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
      hasFrame: Boolean(this.lastFrameJpeg),
      blockPopups: this.blockPopups,
      blockedPopups: this.blockedPopups,
      streams: this.listStreams(),
    };
  }

  listStreams() {
    const arr = Array.from(this.streams.values());
    const maxDur = arr.reduce((m, s) => (!s.likelyAd && s.duration > m ? s.duration : m), 0);
    const enriched = arr.map((s) => {
      let likelyAd = Boolean(s.adByUrl);
      if (!likelyAd && maxDur >= 90 && s.duration > 0 && s.duration < 45) {
        likelyAd = true;
      }
      if (!likelyAd && s.type === 'direct' && s.size > 0 && s.size < 4 * 1024 * 1024 && arr.some((x) => x.type === 'hls')) {
        likelyAd = true;
      }
      const score =
        (likelyAd ? -1000 : 0) +
        (s.type === 'hls' ? 500 : s.type === 'mpd' ? 300 : 100) +
        (s.isMaster ? 250 : 0) +
        Math.min(400, Math.round((s.duration || 0) / 10)) +
        (s.height ? Math.round(s.height / 10) : 0);
      return {
        ...s,
        likelyAd,
        recommended: !likelyAd && (s.isMaster || s.duration >= 60 || (s.type === 'hls' && arr.length === 1)),
        _score: score,
      };
    });

    enriched.sort((a, b) => (b._score - a._score) || (b.detectedAt - a.detectedAt));
    return enriched.map(({ _score, _probing, ...rest }) => rest);
  }

  _emitState() {
    this.emit('status', this.getStatus());
  }

  attachMjpegClient(res) {
    res.writeHead(200, {
      'Content-Type': 'multipart/x-mixed-replace; boundary=xenframe',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      Connection: 'keep-alive',
      Pragma: 'no-cache',
    });
    this.mjpegClients.add(res);
    if (this.lastFrameJpeg) {
      this._writeMjpegFrame(res, this.lastFrameJpeg);
    }
    res.on('close', () => {
      this.mjpegClients.delete(res);
    });
  }

  _writeMjpegFrame(res, buf) {
    try {
      res.write(`--xenframe\r\nContent-Type: image/jpeg\r\nContent-Length: ${buf.length}\r\n\r\n`);
      res.write(buf);
      res.write('\r\n');
    } catch {
      this.mjpegClients.delete(res);
    }
  }

  _broadcastFrame(jpegBuf) {
    this.lastFrameJpeg = jpegBuf;
    this.lastFrameAt = Date.now();
    for (const res of this.mjpegClients) {
      this._writeMjpegFrame(res, jpegBuf);
    }
  }

  _sendCdp(method, params = {}, sessionId = undefined) {
    if (!this.ws || this.ws.readyState !== 1) return Promise.reject(new Error('CDP not connected'));
    const id = this.cmdId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCmds.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 10000);
      this.pendingCmds.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify(payload));
    });
  }

  /**
   * Opens a real visible browser in Incognito/Private mode with CDP M3U8 sniffing
   * (passes Cloudflare/403 checks and leaves no history/cookies when closed).
   */
  async open({ url, blockPopups = true, headless = false }) {
    const cleanUrl = String(url || '').trim();
    if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) {
      throw new Error('กรุณาใส่ลิงก์ URL ที่ถูกต้อง (ขึ้นต้นด้วย http:// หรือ https://)');
    }

    this.blockPopups = Boolean(blockPopups);

    // If Incognito browser is already open, just navigate to the new URL
    if (this.proc && !this.proc.killed && this.ws && this.ws.readyState === 1 && this.mainSessionId) {
      this.activeUrl = cleanUrl;
      this.streams.clear();
      this.blockedPopups = 0;
      await this._sendCdp('Page.navigate', { url: cleanUrl }, this.mainSessionId).catch(() => {});
      this._emitState();
      return this.getStatus();
    }

    await this.close();

    const browser = findBrowserExecutable();
    if (!browser) {
      throw new Error('ไม่พบเบราว์เซอร์ Brave / Chrome / Edge ในเครื่องนี้');
    }

    const port = await getFreePort();
    const profileDir = path.join(storage.DATA_DIR, '.sniffer-profile');
    storage.ensureDir(profileDir);

    const privateFlag = browser.name === 'Edge' ? '--inprivate' : '--incognito';
    const args = [
      privateFlag,
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1240,820',
      '--disable-blink-features=AutomationControlled',
    ];
    if (headless) args.push('--headless=new', '--mute-audio');
    args.push(cleanUrl);

    this.browserName = browser.name;
    this.isHeadless = Boolean(headless);
    this.cdpPort = port;
    this.activeUrl = cleanUrl;
    this.pageTitle = '';
    this.blockedPopups = 0;
    this.streams.clear();
    this.requestMeta.clear();
    this.attachedSessions.clear();
    this.lastFrameJpeg = null;
    this.screencastStarted = false;

    this.proc = spawn(browser.path, args, {
      stdio: 'ignore',
      detached: false,
      windowsHide: Boolean(headless),
    });

    this.proc.on('exit', () => {
      this._cleanupInternal();
      this._emitState();
    });

    let wsUrl = null;
    for (let i = 0; i < 40; i++) {
      if (!this.proc || this.proc.killed) throw new Error('เบราว์เซอร์ปิดตัวลงก่อนเชื่อมต่อได้');
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/version`);
        if (res.ok) {
          const info = await res.json();
          if (info.webSocketDebuggerUrl) {
            wsUrl = info.webSocketDebuggerUrl;
            break;
          }
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }

    if (!wsUrl) {
      await this.close();
      throw new Error('ไม่สามารถเชื่อมต่อกับเบราว์เซอร์ไม่ระบุตัวตนได้ (CDP timeout)');
    }

    await this._connectWs(wsUrl);
    this._emitState();
    return this.getStatus();
  }

  async _connectWs(wsUrl) {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', (err) => reject(err), { once: true });
      ws.addEventListener('message', (ev) => this._handleCdpMessage(ev.data));
      ws.addEventListener('close', () => {
        for (const p of this.pendingCmds.values()) p.reject(new Error('CDP closed'));
        this.pendingCmds.clear();
      });
    });

    await this._sendCdp('Target.setDiscoverTargets', { discover: true });
    await this._sendCdp('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    });

    const { targetInfos } = await this._sendCdp('Target.getTargets');
    for (const t of targetInfos || []) {
      if (t.type === 'page' && !t.url.startsWith('devtools://')) {
        if (!this.mainTargetId) this.mainTargetId = t.targetId;
        await this._sendCdp('Target.attachToTarget', { targetId: t.targetId, flatten: true }).catch(() => {});
      }
    }
  }

  async _setupMainPageSession(sessionId) {
    this.mainSessionId = sessionId;
    // Only override viewport/UA in headless test mode; keep real Incognito window completely native so sites don't 403!
    if (this.isHeadless) {
      await this._sendCdp(
        'Emulation.setDeviceMetricsOverride',
        { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT, deviceScaleFactor: 1, mobile: false },
        sessionId
      ).catch(() => {});
      await this._sendCdp(
        'Emulation.setUserAgentOverride',
        { userAgent: DEFAULT_UA, acceptLanguage: 'th-TH,th;q=0.9,en-US;q=0.8,en;q=0.7', platform: 'Win32' },
        sessionId
      ).catch(() => {});
    }
  }

  _startFallbackScreenshotLoop() {
    clearInterval(this.fallbackPollTimer);
    this.fallbackPollTimer = setInterval(() => {
      if (!this.mainSessionId || !this.ws || this.ws.readyState !== 1) return;
      if (this.mjpegClients.size === 0 && this.lastFrameJpeg) return;
      // Only take fallback snapshot if screencast hasn't delivered a frame in > 1.2s
      if (Date.now() - this.lastFrameAt > 1200) {
        this.captureSnapshot().catch(() => {});
      }
    }, 1000);
  }

  async captureSnapshot() {
    if (!this.mainSessionId || !this.ws || this.ws.readyState !== 1) return this.lastFrameJpeg;
    const res = await this._sendCdp(
      'Page.captureScreenshot',
      { format: 'jpeg', quality: 72 },
      this.mainSessionId
    );
    if (res?.data) {
      const buf = Buffer.from(res.data, 'base64');
      this._broadcastFrame(buf);
      return buf;
    }
    return this.lastFrameJpeg;
  }

  // Interactive mouse / scroll / keyboard dispatch from XenMedia Web App into headless browser
  async dispatchInput(event = {}) {
    if (!this.mainSessionId) throw new Error('ยังไม่ได้เปิดเบราว์เซอร์ในตัว');
    const type = String(event.type || '');
    const x = Math.max(0, Math.min(VIEWPORT_WIDTH, Math.round(Number(event.x) || 0)));
    const y = Math.max(0, Math.min(VIEWPORT_HEIGHT, Math.round(Number(event.y) || 0)));

    if (type === 'click' || type === 'dblclick') {
      const clicks = type === 'dblclick' ? 2 : 1;
      const button = event.button === 'right' ? 'right' : 'left';
      await this._sendCdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, this.mainSessionId);
      await this._sendCdp(
        'Input.dispatchMouseEvent',
        { type: 'mousePressed', x, y, button, clickCount: clicks },
        this.mainSessionId
      );
      await this._sendCdp(
        'Input.dispatchMouseEvent',
        { type: 'mouseReleased', x, y, button, clickCount: clicks },
        this.mainSessionId
      );
      setTimeout(() => this.captureSnapshot().catch(() => {}), 250);
    } else if (type === 'wheel') {
      await this._sendCdp(
        'Input.dispatchMouseEvent',
        {
          type: 'mouseWheel',
          x,
          y,
          deltaX: Math.round(Number(event.deltaX) || 0),
          deltaY: Math.round(Number(event.deltaY) || 0),
        },
        this.mainSessionId
      );
      setTimeout(() => this.captureSnapshot().catch(() => {}), 180);
    } else if (type === 'text' && event.text) {
      await this._sendCdp('Input.insertText', { text: String(event.text) }, this.mainSessionId);
      setTimeout(() => this.captureSnapshot().catch(() => {}), 200);
    } else if (type === 'key' && event.key) {
      const key = String(event.key);
      const keyMap = {
        Enter: { code: 'Enter', windowsVirtualKeyCode: 13 },
        Backspace: { code: 'Backspace', windowsVirtualKeyCode: 8 },
        Escape: { code: 'Escape', windowsVirtualKeyCode: 27 },
        Tab: { code: 'Tab', windowsVirtualKeyCode: 9 },
        ArrowUp: { code: 'ArrowUp', windowsVirtualKeyCode: 38 },
        ArrowDown: { code: 'ArrowDown', windowsVirtualKeyCode: 40 },
        ArrowLeft: { code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
        ArrowRight: { code: 'ArrowRight', windowsVirtualKeyCode: 39 },
        ' ': { code: 'Space', windowsVirtualKeyCode: 32 },
      };
      const meta = keyMap[key] || {};
      await this._sendCdp('Input.dispatchKeyEvent', { type: 'keyDown', key, ...meta }, this.mainSessionId);
      await this._sendCdp('Input.dispatchKeyEvent', { type: 'keyUp', key, ...meta }, this.mainSessionId);
      setTimeout(() => this.captureSnapshot().catch(() => {}), 200);
    }
    return { ok: true };
  }

  async performAction({ action, url }) {
    if (!this.mainSessionId) throw new Error('ยังไม่ได้เปิดเบราว์เซอร์ในตัว');
    if (action === 'back') {
      await this._sendCdp('Runtime.evaluate', { expression: 'history.back()' }, this.mainSessionId);
    } else if (action === 'forward') {
      await this._sendCdp('Runtime.evaluate', { expression: 'history.forward()' }, this.mainSessionId);
    } else if (action === 'reload') {
      await this._sendCdp('Page.reload', { ignoreCache: false }, this.mainSessionId);
    } else if (action === 'navigate' && url && /^https?:\/\//i.test(url)) {
      this.activeUrl = url.trim();
      await this._sendCdp('Page.navigate', { url: this.activeUrl }, this.mainSessionId);
    } else if (action === 'auto_play') {
      // Try clicking common Play / Skip Ad buttons across main page & all attached iframes!
      const script = `(() => {
        const skipSels = [
          '[class*="skip" i]', '[id*="skip" i]', 'button[aria-label*="skip" i]',
          '.jw-skip', '.vjs-skip-button', '.ytp-ad-skip-button', '.ytp-skip-ad-button',
          '[class*="close-ad" i]', '[class*="ad-close" i]'
        ];
        for (const s of skipSels) {
          for (const el of document.querySelectorAll(s)) {
            const r = el.getBoundingClientRect();
            if (r.width > 12 && r.height > 12 && getComputedStyle(el).visibility !== 'hidden') {
              el.click();
              return 'clicked-skip';
            }
          }
        }
        const playSels = [
          '.vjs-big-play-button', '.jw-display-icon-container', '.plyr__control--overlaid',
          '[aria-label="Play" i]', 'button[class*="play" i]', '[class*="play-btn" i]', 'video'
        ];
        for (const s of playSels) {
          for (const el of document.querySelectorAll(s)) {
            const r = el.getBoundingClientRect();
            if (r.width > 20 && r.height > 20) {
              if (el.tagName === 'VIDEO') { el.muted = true; el.play().catch(() => {}); }
              el.click();
              return 'clicked-play';
            }
          }
        }
        return 'none';
      })()`;
      for (const sid of this.attachedSessions) {
        this._sendCdp('Runtime.evaluate', { expression: script }, sid).catch(() => {});
      }
    }
    setTimeout(() => this.captureSnapshot().catch(() => {}), 350);
    return this.getStatus();
  }

  async _handleCdpMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }

    if (msg.id && this.pendingCmds.has(msg.id)) {
      const p = this.pendingCmds.get(msg.id);
      this.pendingCmds.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
      else p.resolve(msg.result);
      return;
    }

    const { method, params = {}, sessionId } = msg;

    if (method === 'Page.screencastFrame') {
      if (params.sessionId && sessionId) {
        this._sendCdp('Page.screencastFrameAck', { sessionId: params.sessionId }, sessionId).catch(() => {});
      }
      if (params.data) {
        const hadFrame = Boolean(this.lastFrameJpeg);
        this._broadcastFrame(Buffer.from(params.data, 'base64'));
        if (!hadFrame) this._emitState();
      }
      return;
    }

    if (method === 'Target.targetCreated') {
      const info = params.targetInfo || {};
      if (
        this.blockPopups &&
        info.type === 'page' &&
        info.openerId &&
        this.mainTargetId &&
        info.targetId !== this.mainTargetId
      ) {
        this.blockedPopups++;
        this._sendCdp('Target.closeTarget', { targetId: info.targetId }).catch(() => {});
        this._emitState();
      }
      return;
    }

    if (method === 'Target.targetInfoChanged') {
      const info = params.targetInfo || {};
      if (info.targetId === this.mainTargetId) {
        let changed = false;
        if (info.title && info.title !== this.pageTitle) {
          this.pageTitle = info.title;
          const cleanTitle = this.pageTitle
            .replace(/\s*[|\-–—]\s*(ดูหนังออนไลน์|ดูหนังฟรี|YouTube).*$/i, '')
            .trim();
          // Backfill title for streams captured before <title> finished loading
          if (cleanTitle) {
            for (const s of this.streams.values()) {
              if (!s.title) s.title = cleanTitle;
            }
          }
          changed = true;
        }
        if (info.url && /^https?:\/\//i.test(info.url) && info.url !== this.activeUrl) {
          this.activeUrl = info.url;
          changed = true;
        }
        if (changed) this._emitState();
      }
      return;
    }

    if (method === 'Target.attachedToTarget') {
      const childSession = params.sessionId;
      const info = params.targetInfo || {};
      this.attachedSessions.add(childSession);

      if (info.type === 'page' || info.type === 'iframe') {
        this._sendCdp('Network.enable', {}, childSession).catch(() => {});
        if (info.type === 'page') {
          this._sendCdp('Page.enable', {}, childSession).catch(() => {});
        }
        if (info.type === 'page' && (!this.mainTargetId || info.targetId === this.mainTargetId)) {
          this.mainTargetId = info.targetId;
          this._setupMainPageSession(childSession).catch(() => {});
        }
        this._sendCdp(
          'Target.setAutoAttach',
          { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
          childSession
        ).catch(() => {});
      }
      return;
    }

    if (method === 'Target.detachedFromTarget') {
      if (params.sessionId) this.attachedSessions.delete(params.sessionId);
      return;
    }

    if (method === 'Network.requestWillBeSent') {
      const reqUrl = params.request?.url || '';
      if (!/^https?:\/\//i.test(reqUrl)) return;
      const headers = normalizeHeaderMap(params.request?.headers);
      if (!headers.Referer && params.documentURL && /^https?:\/\//i.test(params.documentURL)) {
        headers.Referer = params.documentURL;
      }
      this.requestMeta.set(params.requestId, { url: reqUrl, headers, sessionId });
      if (this.requestMeta.size > 1200) {
        const firstKey = this.requestMeta.keys().next().value;
        this.requestMeta.delete(firstKey);
      }

      const type = classifyStream(reqUrl, '');
      if (type && !(IGNORED_EXT_RE.test(reqUrl) && type !== 'hls')) {
        this._recordStream({ url: reqUrl, type, headers, sessionId });
      }
      return;
    }

    if (method === 'Network.requestWillBeSentExtraInfo') {
      const rec = this.requestMeta.get(params.requestId);
      if (rec) {
        const extra = normalizeHeaderMap(params.headers);
        rec.headers = { ...rec.headers, ...extra };
        const existing = this.streams.get(rec.url);
        if (existing) {
          existing.headers = { ...existing.headers, ...extra };
          if (existing.type === 'hls' && !existing.probed) {
            if (existing._probing) existing._needsReprobe = true;
            else this._enrichStream(existing, rec.sessionId).catch(() => {});
          }
        }
      }
      return;
    }

    if (method === 'Network.loadingFinished') {
      const rec = this.requestMeta.get(params.requestId);
      if (rec) {
        const existing = this.streams.get(rec.url);
        if (existing && existing.type === 'hls' && !existing.probed) {
          this._probeFromBrowserBody(existing, params.requestId, rec.sessionId || sessionId).catch(() => {});
        }
      }
      return;
    }

    if (method === 'Network.responseReceived') {
      const resp = params.response || {};
      const respUrl = resp.url || '';
      if (!/^https?:\/\//i.test(respUrl)) return;
      const ct = resp.mimeType || resp.headers?.['content-type'] || resp.headers?.['Content-Type'] || '';
      const len = parseInt(resp.headers?.['content-length'] || resp.headers?.['Content-Length'] || '0', 10) || 0;
      const type = classifyStream(respUrl, ct);
      if (!type) return;
      if (type === 'direct' && len > 0 && len < 250 * 1024) return;
      if (IGNORED_EXT_RE.test(respUrl) && type !== 'hls') return;

      const reqInfo = this.requestMeta.get(params.requestId);
      const headers = reqInfo?.headers || {};
      this._recordStream({ url: respUrl, type, headers, size: len, contentType: ct, sessionId });
    }
  }

  _recordStream({ url, type, headers = {}, size = 0, contentType = '', sessionId }) {
    const isNew = !this.streams.has(url);
    const prev = this.streams.get(url) || {};
    let host = '';
    try {
      host = new URL(url).host;
    } catch {}

    const cleanTitle = (this.pageTitle || '')
      .replace(/\s*[|\-–—]\s*(ดูหนังออนไลน์|ดูหนังฟรี|YouTube).*$/i, '')
      .trim();

    const record = {
      id: prev.id || `snf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      url,
      host,
      type: type || prev.type || 'direct',
      title: prev.title || cleanTitle || '',
      pageUrl: this.activeUrl,
      headers: { ...(prev.headers || {}), ...headers },
      size: size || prev.size || 0,
      contentType: contentType || prev.contentType || '',
      adByUrl: isLikelyAdUrl(url),
      isMaster: prev.isMaster || false,
      duration: prev.duration || 0,
      height: prev.height || 0,
      resolution: prev.resolution || '',
      segmentCount: prev.segmentCount || 0,
      encrypted: prev.encrypted || false,
      probed: prev.probed || false,
      _probing: prev._probing || false,
      detectedAt: prev.detectedAt || Date.now(),
    };

    this.streams.set(url, record);
    this._emitState();

    if (isNew || (record.type === 'hls' && !record.probed && !record._probing)) {
      this._enrichStream(record, sessionId).catch(() => {});
    }
  }

  async _probeFromBrowserBody(record, requestId, sessionId) {
    if (!sessionId || !this.ws || this.ws.readyState !== 1) return;
    try {
      const res = await this._sendCdp('Network.getResponseBody', { requestId }, sessionId);
      const body = res?.base64Encoded ? Buffer.from(res.body, 'base64').toString('utf8') : res?.body || '';
      if (!body.includes('#EXTM3U')) return;
      const parsed = parseM3u8Text(body, record.url);
      record.probed = true;
      record.isMaster = Boolean(parsed.isMaster);
      record.duration = parsed.totalDuration || record.duration || 0;
      record.segmentCount = parsed.segmentCount || record.segmentCount || 0;
      record.encrypted = Boolean(parsed.encrypted);
      if (parsed.variants && parsed.variants[0]?.height) {
        record.height = parsed.variants[0].height;
        record.resolution = `${parsed.variants[0].height}p`;
      }
      this._emitState();
    } catch {}
  }

  async _enrichStream(record, sessionId) {
    if (record._probing) {
      record._needsReprobe = true;
      return;
    }
    record._probing = true;
    record._needsReprobe = false;
    try {
      if (!record.headers.Cookie && sessionId && this.ws && this.ws.readyState === 1) {
        try {
          const res = await this._sendCdp('Network.getCookies', { urls: [record.url] }, sessionId);
          if (Array.isArray(res?.cookies) && res.cookies.length > 0) {
            record.headers.Cookie = res.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
          }
        } catch {}
      }

      if (record.type === 'hls' && !record.probed) {
        try {
          const parsed = await analyzeM3u8(record.url, record.headers);
          record.probed = true;
          record.isMaster = Boolean(parsed.isMaster);
          record.duration = parsed.totalDuration || 0;
          record.segmentCount = parsed.segmentCount || 0;
          record.encrypted = Boolean(parsed.encrypted);
          if (parsed.variants && parsed.variants[0]?.height) {
            record.height = parsed.variants[0].height;
            record.resolution = `${parsed.variants[0].height}p`;
          }
          this._emitState();
        } catch {}
      }
    } finally {
      record._probing = false;
      if (record._needsReprobe && !record.probed) {
        record._needsReprobe = false;
        this._enrichStream(record, sessionId).catch(() => {});
      }
    }
  }

  clearStreams() {
    this.streams.clear();
    this._emitState();
    return this.getStatus();
  }

  _cleanupInternal() {
    clearInterval(this.fallbackPollTimer);
    this.fallbackPollTimer = null;
    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    for (const res of this.mjpegClients) {
      try {
        res.end();
      } catch {}
    }
    this.mjpegClients.clear();
    this.proc = null;
    this.cdpPort = null;
    this.mainTargetId = null;
    this.mainSessionId = null;
    this.screencastStarted = false;
    this.lastFrameJpeg = null;
    this.requestMeta.clear();
    this.attachedSessions.clear();
  }

  async close() {
    const p = this.proc;
    const ws = this.ws;
    if (ws && ws.readyState === 1) {
      try {
        await this._sendCdp('Browser.close', {});
      } catch {}
    }
    this._cleanupInternal();
    if (p && !p.killed && p.exitCode === null) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (process.platform === 'win32' && p.pid) {
            try {
              spawn('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
            } catch {}
          } else {
            try {
              p.kill('SIGKILL');
            } catch {}
          }
          setTimeout(resolve, 350);
        }, 600);
        p.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    this._emitState();
    return this.getStatus();
  }
}

module.exports = new BrowserSniffer();
