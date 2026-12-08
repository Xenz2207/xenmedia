(() => {
  const $ = (s) => document.querySelector(s);
  let activeTab = null;
  let capturedStreams = [];

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatBytes(b) {
    if (!b) return '';
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
    return `${(b / 1024 / 1024).toFixed(1)} MB`;
  }

  function getServerBase() {
    return ($('#serverUrl').value || 'http://localhost:3457').trim().replace(/\/+$/, '');
  }

  function setStatus(msg, cls = '') {
    const el = $('#statusBox');
    el.textContent = msg;
    el.className = `status-box ${cls}`;
  }

  function isYouTubeTab(url = '') {
    return /(youtube\.com\/(watch|shorts|playlist)|youtu\.be\/)/i.test(url);
  }

  async function sendToXenMedia(stream, autoDownload) {
    const server = getServerBase();
    await chrome.storage.local.set({ xenmedia_server_url: server });
    setStatus(autoDownload ? 'กำลังส่งคิวดาวน์โหลดไปที่ XenMedia...' : 'กำลังส่งลิงก์ไปหน้าวิเคราะห์ของ XenMedia...');

    try {
      const res = await fetch(`${server}/api/extension/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: stream.url,
          title: stream.title || activeTab?.title || '',
          sourceType: stream.type,
          headers: stream.headers || {},
          pageUrl: activeTab?.url || '',
          autoDownload,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);

      if (autoDownload) {
        setStatus(`เริ่มดาวน์โหลดใน XenMedia แล้ว! (${data.job?.title || 'OK'})`, 'ok');
      } else {
        setStatus('ส่งเข้ากล่องรับลิงก์ใน XenMedia แล้ว! เปิดหน้าเว็บเพื่อเลือกความชัดได้เลย', 'ok');
      }
    } catch (err) {
      setStatus(`เชื่อมต่อ XenMedia ไม่สำเร็จ: ${err.message} (เช็กว่าเปิดเซิร์ฟเวอร์พอร์ต 3457 แล้ว)`, 'err');
    }
  }

  function render() {
    const list = $('#streamsList');
    const items = [];

    if (activeTab && isYouTubeTab(activeTab.url)) {
      items.push({
        url: activeTab.url,
        title: (activeTab.title || '').replace(/\s*-\s*YouTube$/i, '').trim(),
        host: 'youtube.com',
        type: 'youtube',
        headers: {},
      });
    }

    for (const s of capturedStreams) {
      items.push({ ...s, title: activeTab?.title || '' });
    }

    if (items.length === 0) {
      setStatus('ยังไม่พบสตรีมในแท็บนี้ — ลองกดเล่นวิดีโอหรือรีเฟรชหน้าเว็บแล้วเปิดใหม่');
      list.innerHTML = '';
      return;
    }

    setStatus(`ตรวจพบ ${items.length} สตรีมพร้อมส่งไป XenMedia`, 'ok');
    list.innerHTML = items
      .map((s, idx) => {
        const tagCls = s.type === 'youtube' ? 'yt' : s.type === 'hls' ? 'hls' : 'direct';
        const tagLabel = s.type === 'youtube' ? 'YOUTUBE' : s.type === 'hls' ? 'HLS M3U8' : s.type.toUpperCase();
        const hasHeaders = s.headers && (s.headers.Referer || s.headers.Cookie);
        return `
          <div class="stream-card">
            <div class="stream-top">
              <div style="display:flex;gap:5px;align-items:center;">
                <span class="tag ${tagCls}">${tagLabel}</span>
                ${hasHeaders ? '<span class="tag hdr">Headers ✓</span>' : ''}
                ${s.size ? `<span style="font-size:11px;color:#8e97ad;">${esc(formatBytes(s.size))}</span>` : ''}
              </div>
              <span style="font-size:11px;color:#8e97ad;">${esc(s.host || '')}</span>
            </div>
            <div class="stream-url" title="${esc(s.url)}">${esc(s.url)}</div>
            <div class="stream-actions">
              <button class="btn btn-primary" data-dl="${idx}">⬇ โหลดทันที</button>
              <button class="btn btn-secondary" data-inbox="${idx}">⚡ เลือกความชัด</button>
              <button class="btn btn-ghost" data-copy="${idx}">คัดลอก</button>
            </div>
          </div>
        `;
      })
      .join('');

    list.onclick = async (e) => {
      const dl = e.target.closest('[data-dl]');
      if (dl) return sendToXenMedia(items[Number(dl.dataset.dl)], true);
      const inbox = e.target.closest('[data-inbox]');
      if (inbox) return sendToXenMedia(items[Number(inbox.dataset.inbox)], false);
      const copy = e.target.closest('[data-copy]');
      if (copy) {
        const u = items[Number(copy.dataset.copy)].url;
        await navigator.clipboard.writeText(u);
        setStatus('คัดลอกลิงก์ลงคลิปบอร์ดแล้ว', 'ok');
      }
    };
  }

  async function init() {
    const saved = await chrome.storage.local.get(['xenmedia_server_url']);
    if (saved.xenmedia_server_url) $('#serverUrl').value = saved.xenmedia_server_url;

    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTab = tabs[0] || null;
    if (!activeTab?.id) {
      setStatus('ไม่พบแท็บที่เปิดอยู่', 'err');
      return;
    }

    const res = await chrome.runtime.sendMessage({ cmd: 'get_streams', tabId: activeTab.id });
    capturedStreams = res?.streams || [];
    render();
  }

  $('#openAppBtn').addEventListener('click', () => {
    chrome.tabs.create({ url: getServerBase() });
  });

  $('#clearBtn').addEventListener('click', async () => {
    if (!activeTab?.id) return;
    await chrome.runtime.sendMessage({ cmd: 'clear_streams', tabId: activeTab.id });
    capturedStreams = [];
    render();
  });

  init();
})();
