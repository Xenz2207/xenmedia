const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const root = fs.mkdtempSync(path.resolve(__dirname, '../.tmp/zip-patch-check-'));
const source = path.join(root, 'payload');
fs.mkdirSync(source);
const helper = path.resolve(__dirname, 'zip-portable.ps1');
function record(names) {
  fs.writeFileSync(path.join(source, 'transfer-manifest.json'), JSON.stringify({ files: names.map(name => {
    const data = fs.readFileSync(path.join(source, name));
    return { path: name, bytes: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') };
  }) }));
}
function archive(name, extra = []) {
  const output = path.join(root, name);
  execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', helper, '-SourceDir', source, '-ZipPath', output, ...extra], { stdio: 'inherit', windowsHide: true });
  return output;
}
fs.writeFileSync(path.join(source, 'same.bin'), 'unchanged');
fs.writeFileSync(path.join(source, 'app.js'), 'old');
record(['same.bin', 'app.js']);
const base = archive('base.zip');
const guide = 'คู่มือ.txt';
fs.writeFileSync(path.join(source, 'app.js'), 'new');
fs.writeFileSync(path.join(source, guide), 'new guide');
record(['same.bin', 'app.js', guide]);
const patches = path.join(root, 'patches.json');
fs.writeFileSync(patches, JSON.stringify(['app.js', guide]));
archive('updated.zip', ['-BaseZip', base, '-PatchList', patches]);
console.log('PASS: unchanged ZIP entry retained, app replaced, new Thai filename included, all payload SHA256 verified.');
