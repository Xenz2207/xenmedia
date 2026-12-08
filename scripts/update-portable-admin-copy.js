const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const project = path.resolve(__dirname, '..');
const payload = 'D:/XenMedia-Transfer-20261204';
const original = path.join(project, 'dist/XenMedia-Transfer-20261204.zip');
const updated = path.join(project, 'dist/XenMedia-Transfer-20261204-admin-update.zip');
const backup = path.join(project, '.tmp/admin-copy-backup/package');
const changes = [
  ['dist/server.exe', 'server.exe'],
  ...['app.js', 'index.html', 'web-offline.js', 'sw.js'].map(file => [`public/${file}`, `web/public/${file}`]),
  ...['README.txt', 'อ่านก่อนใช้งาน.txt', 'คู่มือติดตั้ง-XenMedia.txt', 'verify-package.ps1'].map(file => [`scripts/portable/${file}`, file]),
];

function main() {
  if (fs.existsSync(updated)) throw new Error('Updated ZIP already exists; refusing to overwrite');
  const manifestFile = path.join(payload, 'transfer-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  fs.mkdirSync(backup, { recursive: true });
  fs.copyFileSync(manifestFile, path.join(backup, 'transfer-manifest.json'));
  for (const [source, relative] of changes) {
    const target = path.join(payload, relative);
    if (fs.existsSync(target)) {
      const previous = path.join(backup, relative);
      fs.mkdirSync(path.dirname(previous), { recursive: true });
      fs.copyFileSync(target, previous);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(project, source), target);
    const data = fs.readFileSync(target);
    const record = { path: relative, bytes: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') };
    const index = manifest.files.findIndex(file => file.path === relative);
    if (index === -1) manifest.files.push(record);
    else manifest.files[index] = record;
  }
  manifest.updatedAt = new Date().toISOString();
  manifest.revision = 'neutral-admin-copy-v1';
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
  const patchList = path.join(project, '.tmp/admin-copy-patches.json');
  fs.writeFileSync(patchList, JSON.stringify(changes.map(([, relative]) => relative)));
  console.log(`Updating ${changes.length} payload files; keeping all media and its original SHA256 records.`);
  execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'zip-portable.ps1'),
    '-SourceDir', payload, '-ZipPath', updated, '-BaseZip', original, '-PatchList', patchList], { stdio: 'inherit', windowsHide: true });
  console.log(`READY: ${updated}`);
}

try { main(); } catch (error) { console.error('PORTABLE UPDATE FAILED:', error.message); process.exitCode = 1; }
