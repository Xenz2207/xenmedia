const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xenmedia-posters-'));
process.env.XENMEDIA_DATA_DIR = root;
const storage = require('../src/storage');
const { findToolBinary } = require('../src/tools');
try {
  const dir = storage.getVideoDir('old-upload');
  fs.mkdirSync(dir, { recursive: true });
  const mediaPath = path.join(dir, 'media.mp4');
  const fixture = spawnSync(findToolBinary('ffmpeg'), [
    '-y', '-f', 'lavfi', '-i', 'testsrc=duration=0.2:size=320x180:rate=24',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', mediaPath,
  ], { windowsHide: true });
  assert.equal(fixture.status, 0, fixture.stderr?.toString());
  storage.saveVideo({ slug: 'old-upload', title: 'Old upload', mediaFile: 'media.mp4', hidden: true });
  const metadata = fs.readFileSync(path.join(dir, 'video.json'));
  const media = fs.readFileSync(mediaPath);
  function run() {
    const result = spawnSync(process.execPath, [path.join(__dirname, 'generate-posters.js')], {
      env: process.env, encoding: 'utf8', windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  assert.match(run(), /Posters created: 1; failed: 0/);
  assert.ok(storage.getVideo('old-upload').posterLocalUrl);
  const posterPath = path.join(dir, 'poster.jpg');
  const poster = fs.readFileSync(posterPath);
  assert.equal(poster.readUInt16BE(0), 0xffd8);
  assert.match(run(), /Posters created: 0; failed: 0; skipped: 1/);
  assert.deepEqual(fs.readFileSync(posterPath), poster);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'video.json')), metadata);
  assert.deepEqual(fs.readFileSync(mediaPath), media);
  const library = JSON.parse(fs.readFileSync(path.join(root, 'library.json'), 'utf8'));
  assert.equal(library.videos.length, 0, 'Hidden videos must stay out of the public index');
  console.log('PASS: existing uploads, short clips, repeat runs, original media/metadata preserved, hidden index');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
