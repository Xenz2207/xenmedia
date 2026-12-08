const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');

async function main() {
  const source = path.resolve(__dirname, '../dist/XenMedia-Transfer-20261204.zip');
  const destination = 'E:/XenMedia-Install-20261204';
  const name = path.basename(source);
  const expected = (await fsp.readFile(`${source}.sha256`, 'utf8')).split(/\s+/)[0];
  if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error('Invalid source checksum');
  const size = (await fsp.stat(source)).size;
  const disk = await fsp.statfs('E:/');
  if (disk.bavail * disk.bsize < size + 1024 ** 2) throw new Error('USB free space is insufficient');
  // Refuse existing destinations: files already on the USB must stay untouched.
  await fsp.mkdir(destination);
  const target = path.join(destination, name);
  const partial = `${target}.partial`;
  const hash = crypto.createHash('sha256');
  let bytes = 0, reported = -1;
  const meter = new Transform({
    highWaterMark: 8 * 1024 ** 2,
    transform(chunk, encoding, callback) {
      hash.update(chunk);
      bytes += chunk.length;
      const progress = Math.floor(bytes / size * 10) * 10;
      if (progress > reported) { reported = progress; console.log(`USB copy: ${progress}%`); }
      callback(null, chunk);
    },
  });
  await pipeline(
    fs.createReadStream(source, { highWaterMark: 8 * 1024 ** 2 }), meter,
    fs.createWriteStream(partial, { flags: 'wx', highWaterMark: 8 * 1024 ** 2 }),
  );
  if (bytes !== size || hash.digest('hex') !== expected) throw new Error('Source ZIP checksum mismatch');
  const handle = await fsp.open(partial, 'r+');
  try { await handle.sync(); } finally { await handle.close(); }
  console.log('USB copy complete; verifying SHA256 from the USB...');
  const copiedHash = crypto.createHash('sha256');
  bytes = 0; reported = -1;
  for await (const chunk of fs.createReadStream(partial, { highWaterMark: 8 * 1024 ** 2 })) {
    copiedHash.update(chunk);
    bytes += chunk.length;
    const progress = Math.floor(bytes / size * 10) * 10;
    if (progress > reported) { reported = progress; console.log(`USB verification: ${progress}%`); }
  }
  if (bytes !== size || copiedHash.digest('hex') !== expected) throw new Error('USB ZIP checksum mismatch');
  await fsp.rename(partial, target);
  await fsp.copyFile(`${source}.sha256`, `${target}.sha256`, fs.constants.COPYFILE_EXCL);
  await fsp.copyFile('D:/XenMedia-Transfer-20261204/อ่านก่อนใช้งาน.txt', path.join(destination, 'อ่านก่อนใช้งาน.txt'), fs.constants.COPYFILE_EXCL);
  for (const file of [`${target}.sha256`, path.join(destination, 'อ่านก่อนใช้งาน.txt')]) {
    const extra = await fsp.open(file, 'r+');
    try { await extra.sync(); } finally { await extra.close(); }
  }
  console.log(JSON.stringify({ status: 'VERIFIED', folder: destination, bytes: size, sha256: expected }));
}

main().catch(error => { console.error('USB COPY FAILED:', error.message); process.exitCode = 1; });
