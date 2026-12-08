const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xenmedia-upload-'));
process.env.XENMEDIA_DATA_DIR = root;
process.env.XENMEDIA_ADMIN_PIN = 'upload-test-only';
process.env.XENMEDIA_NO_TUNNEL = '1';
const { app } = require('../server');
const { findToolBinary } = require('../src/tools');

async function main() {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  async function upload(name, pin = 'upload-test-only', body = Buffer.from('test-media'), extra = {}) {
    return fetch(`${base}/api/upload?name=${encodeURIComponent(name)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Admin-Pin': pin, ...extra }, body,
    });
  }
  try {
    for (const pin of ['', 'incorrect']) {
      assert.equal((await upload('test.mp4', pin)).status, 403);
    }
    assert.equal(fs.readdirSync(root).filter((name) => fs.statSync(path.join(root, name)).isDirectory()).length, 0);
    for (const name of ['../test.mp4', 'folder/test.mp4', 'folder\\test.mp4', 'test.exe']) {
      assert.equal((await upload(name)).status, 400);
    }
    assert.equal((await upload('test.mp4', undefined, 'bad', { 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await upload('empty.mp4', undefined, Buffer.alloc(0))).status, 400);
    const oversized = await new Promise((resolve, reject) => {
      const request = http.request(`${base}/api/upload?name=large.mp4`, {
        method: 'POST', headers: {
          'Content-Type': 'application/octet-stream', 'X-Admin-Pin': 'upload-test-only',
          'Content-Length': String(10 * 1024 * 1024 * 1024 + 1),
        },
      }, (response) => { response.resume(); resolve(response.statusCode); });
      request.on('error', reject);
      request.flushHeaders();
    });
    assert.equal(oversized, 413);
    const first = await fetch(`${base}/api/upload?name=${encodeURIComponent('ทดสอบ.mp4')}&uploadId=upload_test_1`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Admin-Pin': 'upload-test-only' }, body: Buffer.from('test-media'),
    });
    assert.equal(first.status, 201);
    const { video, jobId } = await first.json();
    assert.equal(jobId, 'upload_test_1');
    assert.equal(video.title, 'ทดสอบ');
    assert.equal(video.downloaded, true);
    const queueRes = await (await fetch(`${base}/api/downloads`)).json();
    const uploadJob = queueRes.jobs.find((j) => j.id === 'upload_test_1');
    assert.ok(uploadJob, 'Uploaded file must appear in /api/downloads job queue');
    assert.equal(uploadJob.sourceType, 'upload');
    assert.equal(uploadJob.status, 'completed');
    assert.equal(uploadJob.percent, 100);
    assert.equal(uploadJob.downloadedBytes, Buffer.from('test-media').length);
    const second = await (await upload('ทดสอบ.mp4')).json();
    assert.notEqual(video.slug, second.video.slug);
    const media = await fetch(`${base}${video.mediaUrl}`);
    assert.equal(await media.text(), 'test-media');
    const audio = await (await upload('audio.mp3')).json();
    assert.equal(audio.video.audioOnly, true);
    assert.equal(audio.video.posterLocalUrl, null);
    assert.equal(fs.readdirSync(root).filter((name) => fs.statSync(path.join(root, name)).isDirectory()).length, 3);
    for (const duration of [3, 0.2]) {
      const fixturePath = path.join(root, `fixture-${duration}.mp4`);
      const fixture = spawnSync(findToolBinary('ffmpeg'), [
        '-y', '-f', 'lavfi', '-i', `testsrc=duration=${duration}:size=320x180:rate=24`,
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', fixturePath,
      ], { windowsHide: true });
      assert.equal(fixture.status, 0, fixture.stderr?.toString());
      const response = await upload(`clip-${duration}.mp4`, undefined, fs.readFileSync(fixturePath));
      assert.equal(response.status, 201);
      const { video: clip } = await response.json();
      assert.ok(clip.posterLocalUrl, 'Uploaded video must have a poster, including short clips');
      assert.equal(clip.resolution, '180p');
      const poster = await fetch(`${base}${clip.posterLocalUrl}`);
      assert.equal(poster.status, 200);
      assert.equal(poster.headers.get('content-type'), 'image/jpeg');
      const image = Buffer.from(await poster.arrayBuffer());
      assert.ok(image.length > 500);
      assert.equal(image.readUInt16BE(0), 0xffd8);
      const library = await (await fetch(`${base}/api/library`)).json();
      assert.equal(library.videos.find((v) => v.slug === clip.slug).posterLocalUrl, clip.posterLocalUrl);
    }
    // Verify fallback poster endpoint (used when server lacks FFmpeg or needs client-captured poster)
    const fallbackJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(128, 0xaa), Buffer.from([0xff, 0xd9])]);
    const unauthPoster = await fetch(`${base}/api/videos/${encodeURIComponent(video.slug)}/poster`, {
      method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: fallbackJpeg,
    });
    assert.equal(unauthPoster.status, 403);
    const badPoster = await fetch(`${base}/api/videos/${encodeURIComponent(video.slug)}/poster`, {
      method: 'POST', headers: { 'Content-Type': 'image/jpeg', 'X-Admin-Pin': 'upload-test-only' }, body: Buffer.from('not-a-jpeg-'.repeat(20)),
    });
    assert.equal(badPoster.status, 415);
    const okPoster = await fetch(`${base}/api/videos/${encodeURIComponent(video.slug)}/poster`, {
      method: 'POST', headers: { 'Content-Type': 'image/jpeg', 'X-Admin-Pin': 'upload-test-only' }, body: fallbackJpeg,
    });
    assert.equal(okPoster.status, 200);
    const okPosterJson = await okPoster.json();
    assert.ok(okPosterJson.video.posterLocalUrl, 'Fallback poster upload must attach posterLocalUrl');
    const fetchedFallback = await fetch(`${base}${okPosterJson.video.posterLocalUrl}`);
    assert.equal(fetchedFallback.status, 200);
    assert.equal(Buffer.from(await fetchedFallback.arrayBuffer()).readUInt16BE(0), 0xffd8);
    console.log('PASS: uploaded video posters, short clips, JPEG serving, persisted library metadata, audio without poster, fallback poster endpoint');
    console.log('PASS: admin guard, invalid paths/types, size limit, empty cleanup, Thai filename, duplicate isolation, media playback, audio upload');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
