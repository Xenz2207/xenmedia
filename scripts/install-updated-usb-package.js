const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');

const project = path.resolve(__dirname, '..');
const name = 'XenMedia-Transfer-20261204.zip';
const canonical = path.join(project, 'dist', name);
const candidate = path.join(project, 'dist/XenMedia-Transfer-20261204-admin-update.zip');
const usb = 'E:/XenMedia-Install-20261204';
const backup = path.join(project, '.tmp/admin-copy-backup/archive');

async function main() {
  const oldExpected = (await fsp.readFile(canonical + '.sha256', 'utf8')).split(/\s+/)[0];
  const usbExpected = (await fsp.readFile(path.join(usb, name + '.sha256'), 'utf8')).split(/\s+/)[0];
  if (oldExpected !== usbExpected) throw new Error('USB archive version changed; refusing replacement');
  // The archive writer holds an exclusive Windows file handle. Once it closes,
  // copy its finished ZIP while the independent payload checks finish on C:.
  // Neither copy becomes the installed version before those checks succeed.
  console.log('Waiting for the completed archive; old USB ZIP stays available.');
  let complete = false;
  for (let attempt = 0; attempt < 1800; attempt++) {
    let probe;
    try {
      probe = await fsp.open(candidate, 'r');
      const stat = await probe.stat();
      if (stat.size >= 22) {
        const footer = Buffer.alloc(22);
        await probe.read(footer, 0, 22, stat.size - 22);
        complete = footer.readUInt32LE(0) === 0x06054b50;
      }
    } catch (error) {
      if (!['EBUSY', 'EACCES', 'EPERM', 'ENOENT'].includes(error.code)) throw error;
    } finally { if (probe) await probe.close(); }
    if (complete) break;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  if (!complete) throw new Error('Completed ZIP was not available');
  const size = (await fsp.stat(candidate)).size;
  const disk = await fsp.statfs(usb);
  if (disk.bavail * disk.bsize < size + 1024 ** 2) throw new Error('Not enough USB space for verified replacement');
  if (fs.existsSync(backup)) throw new Error('Archive backup already exists; refusing overwrite');
  const target = path.join(usb, name);
  const temporary = target + '.updating';
  let bytes = 0, reported = -1;
  const hash = crypto.createHash('sha256');
  const meter = new Transform({ highWaterMark: 8 * 1024 ** 2, transform(chunk, encoding, cb) {
    bytes += chunk.length; hash.update(chunk);
    const progress = Math.floor(bytes / size * 10) * 10;
    if (progress > reported) { reported = progress; console.log(`USB update copy: ${progress}%`); }
    cb(null, chunk);
  } });
  await pipeline(fs.createReadStream(candidate, { highWaterMark: 8 * 1024 ** 2 }), meter,
    fs.createWriteStream(temporary, { flags: 'wx', highWaterMark: 8 * 1024 ** 2 }));
  let expected = '';
  for (let attempt = 0; attempt < 600; attempt++) {
    try { expected = (await fsp.readFile(candidate + '.sha256', 'utf8')).split(/\s+/)[0]; break; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error('Verified archive checksum missing');
  if (bytes !== size || hash.digest('hex') !== expected) throw new Error('Updated source ZIP checksum mismatch');
  const handle = await fsp.open(temporary, 'r+');
  try { await handle.sync(); } finally { await handle.close(); }
  const checked = crypto.createHash('sha256');
  bytes = 0; reported = -1;
  for await (const chunk of fs.createReadStream(temporary, { highWaterMark: 8 * 1024 ** 2 })) {
    checked.update(chunk); bytes += chunk.length;
    const progress = Math.floor(bytes / size * 10) * 10;
    if (progress > reported) { reported = progress; console.log(`USB update verification: ${progress}%`); }
  }
  if (bytes !== size || checked.digest('hex') !== expected) throw new Error('Updated USB ZIP checksum mismatch');
  await fsp.mkdir(backup, { recursive: true });
  await fsp.rename(canonical, path.join(backup, name));
  await fsp.rename(canonical + '.sha256', path.join(backup, name + '.sha256'));
  await fsp.rename(candidate, canonical);
  await fsp.writeFile(canonical + '.sha256', `${expected}  ${name}\n`, { flag: 'wx' });
  // The original ZIP is backed up on C:. Keep the old USB name until the new
  // copy is fully verified, and restore it if the final rename fails.
  const previous = target + '.previous';
  await fsp.rename(target, previous);
  try { await fsp.rename(temporary, target); }
  catch (error) { await fsp.rename(previous, target); throw error; }
  await fsp.copyFile(canonical + '.sha256', target + '.sha256');
  for (const file of ['อ่านก่อนใช้งาน.txt', 'คู่มือติดตั้ง-XenMedia.txt']) {
    const targetFile = path.join(usb, file);
    const originalFile = path.join(project, 'scripts/portable', file);
    const manualBackup = path.join(backup, 'usb-manuals', file);
    await fsp.mkdir(path.dirname(manualBackup), { recursive: true });
    await fsp.copyFile(targetFile, manualBackup, fs.constants.COPYFILE_EXCL);
    await fsp.copyFile(originalFile, targetFile);
    if (!(await fsp.readFile(originalFile)).equals(await fsp.readFile(targetFile))) throw new Error('USB guide mismatch');
  }
  for (const file of [target, target + '.sha256', ...['อ่านก่อนใช้งาน.txt', 'คู่มือติดตั้ง-XenMedia.txt'].map(file => path.join(usb, file))]) {
    const saved = await fsp.open(file, 'r+');
    try { await saved.sync(); } finally { await saved.close(); }
  }
  await fsp.unlink(previous); // Own superseded ZIP; original retained in backup.
  console.log(JSON.stringify({ status: 'VERIFIED', zip: target, bytes: size, sha256: expected, backup }));
}

main().catch(error => { console.error('USB UPDATE FAILED:', error.message); process.exitCode = 1; });
