// Copy the library without modifying it, then produce a ZIP64 transfer archive.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { execFileSync } = require('child_process');

const project = path.resolve(__dirname, '..');
const options = process.argv.slice(2);
function option(name, fallback) {
  const i = options.indexOf(name);
  return i === -1 ? fallback : options[i + 1];
}
const source = path.resolve(option('--source', process.env.XENMEDIA_DATA_DIR || 'D:/xenmediasort'));
const output = path.resolve(option('--output', `D:/XenMedia-Transfer-${new Date().toISOString().replace(/[:.]/g, '-')}`));
// Put the archive on the workspace drive so copying from a large HDD need not
// compete with writes to that same HDD. --zip can choose another drive.
const zipPath = path.resolve(option('--zip', path.join(project, 'dist', `${path.basename(output)}.zip`)));
const manifest = [];

async function hashFile(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function copyVerified(from, to) {
  const before = await fsp.stat(from);
  await fsp.mkdir(path.dirname(to), { recursive: true });
  const hash = crypto.createHash('sha256');
  const tap = new Transform({ transform(chunk, encoding, cb) { hash.update(chunk); cb(null, chunk); } });
  await pipeline(fs.createReadStream(from), tap, fs.createWriteStream(to));
  const after = await fsp.stat(from);
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
    throw new Error('Source changed during copy. Pause downloads and create a new package.');
  }
  if (hash.digest('hex') !== await hashFile(to)) throw new Error('Copied file checksum mismatch');
}

async function copyTree(from, to) {
  const info = await fsp.lstat(from);
  if (info.isSymbolicLink()) throw new Error('Symbolic links are not supported in transfer packages');
  if (info.isDirectory()) {
    await fsp.mkdir(to, { recursive: true });
    for (const entry of await fsp.readdir(from)) await copyTree(path.join(from, entry), path.join(to, entry));
  } else await copyVerified(from, to);
}

function findBinary(name) {
  const candidates = [path.join(source, name), path.join(source, 'bin', name)];
  if (name === 'vercel.exe') {
    candidates.push(path.join(process.env.APPDATA || '', 'npm/node_modules/vercel/node_modules/@vercel/vc-native-win32-x64/bin/vercel.exe'));
  }
  try {
    candidates.push(...execFileSync('where.exe', [name], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim().split(/\r?\n/));
  } catch {}
  const found = candidates.find((p) => p && fs.existsSync(p));
  if (!found) throw new Error(`Required portable tool not found: ${name}`);
  return found;
}

async function main() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Build on Windows x64');
  if (output === source || output.startsWith(source + path.sep)) throw new Error('Output must be outside the source library');
  if (fs.existsSync(output) || fs.existsSync(zipPath)) throw new Error('Output already exists; choose a new --output path');
  const binaries = Object.fromEntries(['cloudflared.exe', 'ffmpeg.exe', 'ffprobe.exe', 'yt-dlp.exe', 'vercel.exe'].map(name => [name, findBinary(name)]));
  const entries = await fsp.readdir(source, { withFileTypes: true });
  const excluded = new Set(['.sniffer-profile', '.upload-release', 'backups', 'extension', 'bin']);
  const dataEntries = entries.filter(e => e.isDirectory() ? !excluded.has(e.name)
    : /\.(json|mp4|mkv|webm|mov|m4v|ts|m3u8|mp3|m4a|aac|opus|wav|flac|webp|jpg|jpeg|png|vtt|srt)$/i.test(e.name));
  let bytes = 0, titles = 0, hidden = 0;
  async function inventory(dir) {
    for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) throw new Error('Source contains a symbolic link');
      if (e.isDirectory()) await inventory(full);
      else {
        bytes += (await fsp.stat(full)).size;
        if (e.name === 'video.json') { titles++; if (JSON.parse(await fsp.readFile(full, 'utf8')).hidden) hidden++; }
      }
    }
  }
  for (const entry of dataEntries) {
    const full = path.join(source, entry.name);
    if (entry.isDirectory()) await inventory(full);
    else bytes += (await fsp.stat(full)).size;
  }
  if (!fs.existsSync(path.dirname(output))) await fsp.mkdir(path.dirname(output), { recursive: true });
  if (!fs.existsSync(path.dirname(zipPath))) await fsp.mkdir(path.dirname(zipPath), { recursive: true });
  const disk = await fsp.statfs(path.dirname(output));
  const sameDrive = path.parse(output).root.toLowerCase() === path.parse(zipPath).root.toLowerCase();
  if (disk.bavail * disk.bsize < bytes * (sameDrive ? 2 : 1) + 2 * 1024 ** 3) throw new Error('Not enough free space for the transfer folder');
  const zipDisk = await fsp.statfs(path.dirname(zipPath));
  if (zipDisk.bavail * zipDisk.bsize < bytes + 2 * 1024 ** 3) throw new Error('Not enough free space for the ZIP');
  console.log(`Library: ${titles} titles (${hidden} hidden), ${(bytes / 1024 ** 3).toFixed(2)} GiB. Source stays unchanged.`);
  console.log('Building a fresh server.exe into the new transfer directory...');
  execFileSync(process.execPath, [path.join(project, 'build-exe.js')], {
    cwd: project, stdio: 'inherit', windowsHide: true,
    env: { ...process.env, XENMEDIA_PORTABLE_DIR: output },
  });
  let copied = 0;
  for (const entry of dataEntries) {
    await copyTree(path.join(source, entry.name), path.join(output, entry.name));
    copied++;
    if (copied % 5 === 0 || copied === dataEntries.length) console.log(`Library copy verified: ${copied}/${dataEntries.length}`);
  }
  const configFile = path.join(output, 'config.json');
  const config = JSON.parse(await fsp.readFile(configFile, 'utf8'));
  config.vercelProjectDir = ''; // Absolute paths from the source PC are not portable.
  config.autoTunnel = true;
  await fsp.writeFile(configFile, JSON.stringify(config, null, 2));
  for (const [name, from] of Object.entries(binaries)) {
    await copyVerified(from, path.join(output, name === 'cloudflared.exe' ? name : `bin/${name}`));
  }
  await copyTree(path.join(project, 'public'), path.join(output, 'web/public'));
  await copyVerified(path.join(project, '.vercel/project.json'), path.join(output, 'web/.vercel/project.json'));
  await copyVerified(path.join(project, 'vercel.json'), path.join(output, 'web/vercel.json'));
  // This deploy folder contains only public UI files; no library or executable is uploaded.
  await fsp.writeFile(path.join(output, 'web/public/server-config.json'), '{"serverUrl":""}\n');
  await fsp.writeFile(path.join(output, 'web/package.json'), '{"name":"xenmedia-frontend","version":"1.1.0","private":true}\n');
  await copyTree(path.join(__dirname, 'portable'), output);
  for (const [name, args] of [['start-online', ''], ['start-local', ' -LocalOnly']]) {
    await fsp.writeFile(path.join(output, `${name}.bat`), `@echo off\r\ncd /d "%~dp0"\r\npowershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-server.ps1"${args}\r\npause\r\n`);
  }
  await fsp.writeFile(path.join(output, 'verify-package.bat'), '@echo off\r\ncd /d "%~dp0"\r\npowershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0verify-package.ps1"\r\npause\r\n');
  async function record(dir) {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await record(full);
      else manifest.push({ path: path.relative(output, full).split(path.sep).join('/'), bytes: (await fsp.stat(full)).size, sha256: await hashFile(full) });
    }
  }
  await record(output);
  await fsp.writeFile(path.join(output, 'transfer-manifest.json'), JSON.stringify({
    createdAt: new Date().toISOString(), titles, hidden, libraryBytes: bytes,
    note: 'Snapshot before first launch. Config and progress can change after startup.', files: manifest,
  }, null, 2));
  console.log(`Verified payload: ${manifest.length} files. Creating and verifying ZIP64...`);
  execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'zip-portable.ps1'), '-SourceDir', output, '-ZipPath', zipPath], { stdio: 'inherit', windowsHide: true });
  console.log(`READY: ${zipPath}`);
}

main().catch(err => { console.error('PACKAGE FAILED:', err.message); process.exitCode = 1; });
