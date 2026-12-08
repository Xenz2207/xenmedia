// Automated End-to-End Verification Script for XenMedia
// Tests: storage, Admin PIN (286650) vault & /media protection, M3U8 parser + local HLS download with FFmpeg, HTTP 206 Range streaming, Extension handoff API
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xenmedia-test-'));
const dataDir = path.join(tmpRoot, 'data');
const hlsFixtureDir = path.join(tmpRoot, 'hls-fixture');
fs.mkdirSync(hlsFixtureDir, { recursive: true });

process.env.XENMEDIA_DATA_DIR = dataDir;

async function main() {
  console.log('[1/5] Generating synthetic local HLS (.m3u8 + .ts) test fixture via ffmpeg...');
  const ff = spawnSync(
    'ffmpeg',
    [
      '-y',
      '-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x180:rate=24',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
      '-hls_time', '1', '-hls_list_size', '0',
      '-hls_segment_filename', path.join(hlsFixtureDir, 'seg_%03d.ts'),
      path.join(hlsFixtureDir, 'stream.m3u8'),
    ],
    { windowsHide: true }
  );
  assert.strictEqual(ff.status, 0, `ffmpeg fixture generation failed: ${ff.stderr?.toString()}`);

  // Create a Master playlist pointing to stream.m3u8
  fs.writeFileSync(
    path.join(hlsFixtureDir, 'master.m3u8'),
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=600000,RESOLUTION=320x180,CODECS="avc1.42e01e,mp4a.40.2"\nstream.m3u8\n',
    'utf8'
  );

  // Serve fixture over local HTTP:
  // - /watch.html simulates a movie streaming page with a pre-roll ad + an iframe loading the real master.m3u8
  // - /preroll/ad.m3u8 simulates a short ad playlist
  // - /master.m3u8 & /stream.m3u8 require Referer header (FetchV scenario!)
  const fixtureServer = http.createServer((req, res) => {
    const clean = req.url.split('?')[0].replace(/^\/+/, '');
    if (clean === 'watch.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html><head><title>Test Movie Watch</title></head><body>
        <iframe src="/player-frame.html"></iframe>
        <script>
          setTimeout(() => { fetch('/preroll/ad.m3u8').catch(() => {}); }, 250);
        </script>
      </body></html>`);
    }
    if (clean === 'player-frame.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html><body><script>
        setTimeout(() => { fetch('/master.m3u8').catch(() => {}); }, 250);
      </script></body></html>`);
    }
    if (clean === 'preroll/ad.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      return res.end('#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5.0,\nseg_000.ts\n#EXT-X-ENDLIST\n');
    }
    if (
      req.headers.referer !== 'https://allowed-cinema.example/' &&
      !(req.headers.referer || '').includes('player-frame.html')
    ) {
      res.writeHead(403);
      return res.end('Referer required');
    }
    const fPath = path.join(hlsFixtureDir, clean);
    if (!fs.existsSync(fPath)) {
      res.writeHead(404);
      return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': clean.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t' });
    fs.createReadStream(fPath).pipe(res);
  });

  await new Promise((r) => fixtureServer.listen(0, '127.0.0.1', r));
  const fixturePort = fixtureServer.address().port;
  const masterUrl = `http://127.0.0.1:${fixturePort}/master.m3u8`;

  const { app } = require('../server');
  const apiServer = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${apiServer.address().port}`;

  try {
    console.log('[2/5] Testing /api/config and /api/admin/verify (PIN 286650)...');
    const cfg = await (await fetch(`${base}/api/config`)).json();
    assert.strictEqual(cfg.tools.ffmpeg, true, 'ffmpeg must be detected');
    assert.strictEqual(cfg.tools.ytDlp, true, 'yt-dlp must be detected');

    const badPin = await fetch(`${base}/api/admin/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '000000' }),
    });
    assert.strictEqual(badPin.status, 403);

    const goodPin = await fetch(`${base}/api/admin/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: '286650', revealDisk: false }),
    });
    assert.strictEqual(goodPin.status, 200);

    console.log('[3/5] Testing FetchV-style M3U8 Analyze (with Referer header) & Download...');
    const analyzeRes = await fetch(`${base}/api/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: masterUrl,
        title: 'Test Cinema HLS Movie',
        headers: { Referer: 'https://allowed-cinema.example/' },
      }),
    });
    const analyzed = await analyzeRes.json();
    assert.strictEqual(analyzeRes.status, 200, `Analyze failed: ${JSON.stringify(analyzed)}`);
    assert.strictEqual(analyzed.sourceType, 'hls');
    assert.strictEqual(analyzed.isMaster, true);
    assert.strictEqual(analyzed.qualities[0].height, 180);

    const dlRes = await fetch(`${base}/api/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: masterUrl,
        analyzedData: analyzed,
        title: 'Test Cinema HLS Movie',
        variantUrl: analyzed.qualities[0].variantUrl,
        headers: { Referer: 'https://allowed-cinema.example/' },
        concurrency: 2,
      }),
    });
    const { job } = await dlRes.json();
    assert.ok(job && job.id, 'Job should be created');

    // Wait for download job to finish
    let finalJob = job;
    for (let i = 0; i < 60; i++) {
      const jobsRes = await (await fetch(`${base}/api/downloads`)).json();
      finalJob = jobsRes.jobs.find((j) => j.id === job.id);
      if (finalJob.status === 'completed' || finalJob.status === 'error') break;
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.strictEqual(finalJob.status, 'completed', `Download job failed: ${finalJob.error}`);

    // Regression check: downloading 2 more DIFFERENT URLs with empty/duplicate title must NEVER overwrite video #1!
    for (const extraIdx of [2, 3]) {
      const extraUrl = `${masterUrl}?clip=${extraIdx}`;
      const r = await fetch(`${base}/api/download`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: extraUrl,
          analyzedData: { ...analyzed, sourceUrl: extraUrl, title: '' },
          title: '',
          variantUrl: analyzed.qualities[0].variantUrl,
          headers: { Referer: 'https://allowed-cinema.example/' },
          concurrency: 2,
        }),
      });
      const { job: ej } = await r.json();
      let ejFinal = ej;
      for (let i = 0; i < 60; i++) {
        const js = await (await fetch(`${base}/api/downloads`)).json();
        ejFinal = js.jobs.find((j) => j.id === ej.id);
        if (ejFinal.status === 'completed' || ejFinal.status === 'error') break;
        await new Promise((res) => setTimeout(res, 200));
      }
      assert.strictEqual(ejFinal.status, 'completed', `Extra video #${extraIdx} failed: ${ejFinal.error}`);
    }

    const libAll3 = await (await fetch(`${base}/api/library?mode=public`)).json();
    assert.strictEqual(libAll3.videos.length, 3, `Expected 3 distinct videos in library, got ${libAll3.videos.length}`);
    const uniqueSlugs = new Set(libAll3.videos.map((v) => v.slug));
    assert.strictEqual(uniqueSlugs.size, 3, 'All 3 videos must have unique folder slugs');

    console.log('[4/5] Testing HTTP 206 Byte-Range Streaming & Watch Progress...');
    const vid = libAll3.videos.find((v) => v.sourceUrl === masterUrl);
    assert.ok(vid, 'Primary test video must still exist intact');
    assert.strictEqual(vid.downloaded, true);
    assert.ok(vid.posterLocalUrl, 'Auto-generated poster should exist');
    assert.ok(vid.mediaUrl, 'MP4 mediaUrl should exist');

    const rangeRes = await fetch(`${base}${vid.mediaUrl}`, { headers: { Range: 'bytes=0-1023' } });
    assert.strictEqual(rangeRes.status, 206, 'Video streaming must return HTTP 206 Partial Content');
    assert.ok(rangeRes.headers.get('content-range')?.startsWith('bytes 0-1023/'));

    await fetch(`${base}/api/progress/${vid.slug}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentTime: 1, duration: 3 }),
    });

    console.log('[5/5] Testing Admin Hidden Vault & Extension Handoff API...');
    // Hide video with PIN 286650 (while Admin disk vault is locked)
    const hideRes = await fetch(`${base}/api/videos/${vid.slug}/hidden`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Pin': '286650' },
      body: JSON.stringify({ hidden: true }),
    });
    assert.strictEqual(hideRes.status, 200);

    // Verify Windows disk attributes (+H +S) hide the folder AND library.json omits it
    const vidDir = path.join(dataDir, vid.slug);
    const libJsonOnDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'library.json'), 'utf8'));
    assert.strictEqual(
      libJsonOnDisk.videos.some((v) => v.slug === vid.slug),
      false,
      'Hidden video must NOT be leaked in library.json on disk'
    );
    if (process.platform === 'win32') {
      const vidFile = path.join(vidDir, 'video.mp4');
      const aLocked = spawnSync('attrib', [vidDir], { encoding: 'utf8', windowsHide: true }).stdout;
      const fLocked = spawnSync('attrib', [vidFile], { encoding: 'utf8', windowsHide: true }).stdout;
      assert.ok(aLocked.slice(0, 15).includes('H') && aLocked.slice(0, 15).includes('S'), `Folder should be +H +S when locked: ${aLocked}`);
      assert.ok(fLocked.slice(0, 15).includes('H') && fLocked.slice(0, 15).includes('S'), `video.mp4 should be +H +S when locked: ${fLocked}`);

      // Unlock Admin -> folder & files on disk become visible (-H -S)
      const unlockRes = await fetch(`${base}/api/admin/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '286650', revealDisk: true }),
      });
      assert.strictEqual(unlockRes.status, 200);
      const aUnlocked = spawnSync('attrib', [vidDir], { encoding: 'utf8', windowsHide: true }).stdout;
      const fUnlocked = spawnSync('attrib', [vidFile], { encoding: 'utf8', windowsHide: true }).stdout;
      assert.ok(!aUnlocked.slice(0, 15).includes('H') && !aUnlocked.slice(0, 15).includes('S'), `Folder should be visible when Admin unlocked: ${aUnlocked}`);
      assert.ok(!fUnlocked.slice(0, 15).includes('H') && !fUnlocked.slice(0, 15).includes('S'), `video.mp4 should be visible when Admin unlocked: ${fUnlocked}`);

      // Lock Admin -> folder & files on disk become hidden (+H +S) again
      const lockRes = await fetch(`${base}/api/admin/lock`, { method: 'POST' });
      assert.strictEqual(lockRes.status, 200);
      const aRelocked = spawnSync('attrib', [vidDir], { encoding: 'utf8', windowsHide: true }).stdout;
      assert.ok(aRelocked.slice(0, 15).includes('H') && aRelocked.slice(0, 15).includes('S'), `Folder should be +H +S again after lock: ${aRelocked}`);
    }

    // Public library must no longer contain the hidden video (only the other 2 remain public)
    const pubAfter = await (await fetch(`${base}/api/library?mode=public`)).json();
    assert.strictEqual(
      pubAfter.videos.some((v) => v.slug === vid.slug),
      false,
      'Hidden video must not appear in public library'
    );
    assert.strictEqual(pubAfter.videos.length, 2, 'The 2 other public videos must still be visible');

    // Direct /media access without PIN must be 403
    const blockedMedia = await fetch(`${base}${vid.mediaUrl}`);
    assert.strictEqual(blockedMedia.status, 403, 'Hidden video /media must be blocked without PIN');

    // Direct /media access WITH ?pin=286650 must succeed (200/206)
    const allowedMedia = await fetch(`${base}${vid.mediaUrl}?pin=286650`, { headers: { Range: 'bytes=0-511' } });
    assert.strictEqual(allowedMedia.status, 206, 'Hidden video /media must stream with Admin PIN');

    // Hidden library with PIN must show video
    const hidLib = await (await fetch(`${base}/api/library?mode=hidden`, { headers: { 'X-Admin-Pin': '286650' } })).json();
    assert.strictEqual(hidLib.videos.length, 1);

    // Extension handoff inbox
    const extRes = await fetch(`${base}/api/extension/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: masterUrl,
        title: 'Sniffed From Brave',
        sourceType: 'hls',
        headers: { Referer: 'https://allowed-cinema.example/' },
        autoDownload: false,
      }),
    });
    assert.strictEqual(extRes.status, 200);
    const inboxData = await (await fetch(`${base}/api/extension/inbox`)).json();
    assert.strictEqual(inboxData.inbox.length, 1);

    console.log('[6/6] Testing Incognito Browser Sniffer (CDP --incognito + iframe M3U8 + pre-roll ad filter)...');
    const watchUrl = `http://127.0.0.1:${fixturePort}/watch.html`;
    const openSnfRes = await fetch(`${base}/api/sniffer/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: watchUrl, blockPopups: true, headless: true }),
    });
    const openSnf = await openSnfRes.json();
    assert.strictEqual(openSnfRes.status, 200, `Sniffer open failed: ${JSON.stringify(openSnf)}`);

    let snifferState = openSnf.sniffer;
    for (let i = 0; i < 30; i++) {
      const st = await (await fetch(`${base}/api/sniffer/status`)).json();
      snifferState = st.sniffer;
      const hasMain = snifferState.streams.some((s) => s.url.includes('master.m3u8') && s.isMaster);
      const hasAd = snifferState.streams.some((s) => s.url.includes('/preroll/ad.m3u8') && s.likelyAd);
      if (hasMain && hasAd) break;
      await new Promise((r) => setTimeout(r, 300));
    }

    const mainStream = snifferState.streams.find((s) => s.url.includes('master.m3u8'));
    const adStream = snifferState.streams.find((s) => s.url.includes('/preroll/ad.m3u8'));
    assert.ok(mainStream, `Main master.m3u8 from iframe should be captured: ${JSON.stringify(snifferState.streams)}`);
    assert.strictEqual(mainStream.likelyAd, false, 'Main stream must not be flagged as ad');
    assert.strictEqual(mainStream.isMaster, true, 'Main stream should be probed as master playlist');
    assert.strictEqual(snifferState.streams[0].url, mainStream.url, 'Main stream must rank #1 above pre-roll ad');
    assert.ok(adStream && adStream.likelyAd === true, 'Pre-roll ad m3u8 must be flagged as likelyAd');

    await fetch(`${base}/api/sniffer/close`, { method: 'POST' });

    console.log('\nALL XENMEDIA VERIFICATION CHECKS PASSED!');
  } finally {
    await fetch(`${base}/api/sniffer/close`, { method: 'POST' }).catch(() => {});
    apiServer.close();
    fixtureServer.close();
    for (let i = 0; i < 6; i++) {
      try {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 300));
      }
    }
  }
}

main().catch((err) => {
  console.error('\nVERIFICATION FAILED:', err);
  process.exit(1);
});
