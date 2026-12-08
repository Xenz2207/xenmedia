const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const DIST_DIR = path.join(__dirname, 'dist');
const BUNDLE_PATH = path.join(DIST_DIR, 'bundle.cjs');
const SEA_CONFIG_PATH = path.join(DIST_DIR, 'sea-config.json');
const OUTPUT_EXE = path.join(DIST_DIR, 'server.exe');
const PORTABLE_DIR = process.env.XENMEDIA_PORTABLE_DIR || 'D:\\xenmediasort';
const PORTABLE_EXE = path.join(PORTABLE_DIR, 'server.exe');

function collectAssets(dir, prefix = 'public') {
  const assets = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const key = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) Object.assign(assets, collectAssets(full, key));
    else assets[key] = full;
  }
  return assets;
}

function copyDirRecursive(src, dst) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirRecursive(s, d);
    else fs.copyFileSync(s, d);
  }
}

async function build() {
  if (!fs.existsSync(DIST_DIR)) fs.mkdirSync(DIST_DIR, { recursive: true });

  console.log('1/4 Bundling XenMedia server and dependencies with esbuild...');
  await esbuild.build({
    entryPoints: [path.join(__dirname, 'server.js')],
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    outfile: BUNDLE_PATH,
    external: ['node:sea'],
    logLevel: 'info',
  });

  console.log('2/4 Generating Node.js SEA config (embedding public/ UI assets)...');
  const seaConfig = {
    main: BUNDLE_PATH,
    output: OUTPUT_EXE,
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
    assets: collectAssets(path.join(__dirname, 'public')),
  };
  fs.writeFileSync(SEA_CONFIG_PATH, JSON.stringify(seaConfig, null, 2), 'utf8');

  console.log('3/4 Building standalone server.exe via node --build-sea...');
  execFileSync(process.execPath, ['--build-sea', SEA_CONFIG_PATH], { stdio: 'inherit' });

  const sizeMB = (fs.statSync(OUTPUT_EXE).size / (1024 * 1024)).toFixed(2);
  console.log(`\nBuilt: ${OUTPUT_EXE} (${sizeMB} MB)`);

  console.log(`4/4 Installing portable package to ${PORTABLE_DIR} ...`);
  fs.mkdirSync(PORTABLE_DIR, { recursive: true });
  try {
    fs.copyFileSync(OUTPUT_EXE, PORTABLE_EXE);
    console.log(`  - Copied: ${PORTABLE_EXE}`);
  } catch (err) {
    if (err.code === 'EBUSY' || err.code === 'EPERM') {
      const pendingPath = path.join(PORTABLE_DIR, 'server.new.exe');
      fs.copyFileSync(OUTPUT_EXE, pendingPath);
      console.log(`  - [NOTE] server.exe is currently running. Saved updated build to: ${pendingPath}`);
    } else {
      throw err;
    }
  }

  // yt-dlp needs a real external JS runtime; the SEA server cannot act as Node.
  const portableBin = path.join(PORTABLE_DIR, 'bin');
  fs.mkdirSync(portableBin, { recursive: true });
  fs.copyFileSync(process.execPath, path.join(portableBin, 'node.exe'));
  const nodeLicenseDst = path.join(portableBin, 'node-LICENSE.txt');
  const nodeLicenseCandidates = [
    path.join(path.dirname(process.execPath), 'LICENSE'),
    path.join(path.dirname(process.execPath), 'LICENSE.txt'),
  ];
  const nodeLicense = nodeLicenseCandidates.find((p) => fs.existsSync(p));
  if (nodeLicense) {
    fs.copyFileSync(nodeLicense, nodeLicenseDst);
  } else {
    fs.writeFileSync(
      nodeLicenseDst,
      `Node.js ${process.version} is licensed under the MIT License.\r\nCopyright OpenJS Foundation and Node.js contributors.\r\nFull license text: https://github.com/nodejs/node/blob/${process.version}/LICENSE\r\n`,
      'utf8'
    );
  }
  const ytConfig = path.join(portableBin, 'yt-dlp.conf');
  if (!fs.existsSync(ytConfig)) fs.writeFileSync(ytConfig, '--js-runtimes node\n', 'utf8');
  console.log('  - Included: bin/node.exe, Node license and yt-dlp JS runtime config');

  // Copy Brave/Chrome stream sniffer extension alongside database
  copyDirRecursive(path.join(__dirname, 'extension'), path.join(PORTABLE_DIR, 'extension'));
  console.log(`  - Copied: ${path.join(PORTABLE_DIR, 'extension')}`);

  // Copy cloudflared.exe from D:\xenhwasort if available for zero-config online tunnel
  const cfSrc = 'D:\\xenhwasort\\cloudflared.exe';
  const cfDst = path.join(PORTABLE_DIR, 'cloudflared.exe');
  if (fs.existsSync(cfSrc) && !fs.existsSync(cfDst)) {
    fs.copyFileSync(cfSrc, cfDst);
    console.log(`  - Copied: ${cfDst}`);
  }

  // Create start-local.bat (portable 1-click local launch on any Windows PC)
  const startLocalBat = [
    '@echo off',
    'title XenMedia Local Portable Server',
    'cd /d "%~dp0"',
    'echo Starting XenMedia Portable Server (Database: %~dp0)...',
    'start "" http://localhost:3457',
    '"%~dp0server.exe"',
    'pause',
    '',
  ].join('\r\n');
  fs.writeFileSync(path.join(PORTABLE_DIR, 'start-local.bat'), startLocalBat, 'utf8');
  console.log(`  - Created: ${path.join(PORTABLE_DIR, 'start-local.bat')}`);

  // Create start-online.bat (portable server.exe + Cloudflare Quick Tunnel for connecting from Vercel/mobile)
  const startOnlineBat = [
    '@echo off',
    'title XenMedia Online Server (server.exe + Cloudflare Tunnel)',
    'cd /d "%~dp0"',
    'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-online.ps1"',
    'pause',
    '',
  ].join('\r\n');
  fs.writeFileSync(path.join(PORTABLE_DIR, 'start-online.bat'), startOnlineBat, 'utf8');
  fs.copyFileSync(path.join(__dirname, 'start-online.ps1'), path.join(PORTABLE_DIR, 'start-online.ps1'));
  console.log(`  - Created: ${path.join(PORTABLE_DIR, 'start-online.bat')}`);

  console.log('\nPortable XenMedia ready! You can copy the entire folder to any Windows PC and run start-local.bat or server.exe.');
}

build().catch((err) => {
  console.error('Build failed:', err);
  process.exit(1);
});
