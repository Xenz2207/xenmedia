const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const storage = require('./storage');

function findToolBinary(name) {
  const exe = process.platform === 'win32' && !name.endsWith('.exe') ? `${name}.exe` : name;
  const candidates = [
    path.join(storage.DATA_DIR, exe),
    path.join(storage.DATA_DIR, 'bin', exe),
    path.join(path.dirname(process.execPath), exe),
    path.join(path.dirname(process.execPath), 'bin', exe),
  ];
  if (name === 'cloudflared') {
    candidates.push(
      'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
      'C:\\Program Files\\cloudflared\\cloudflared.exe'
    );
  }
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {}
  }
  return name;
}

let cachedJsRuntimeArg = undefined;
function detectYtDlpJsRuntimeArg() {
  if (cachedJsRuntimeArg !== undefined) return cachedJsRuntimeArg;
  cachedJsRuntimeArg = null;
  const candidates = [
    { name: 'deno', bin: findToolBinary('deno') },
    { name: 'node', bin: findToolBinary('node') },
  ];
  if (process.platform === 'win32') {
    candidates.push({ name: 'node', bin: 'C:\\Program Files\\nodejs\\node.exe' });
  }
  for (const c of candidates) {
    try {
      const res = spawnSync(c.bin, ['--version'], { windowsHide: true, timeout: 2500 });
      if (res.status === 0) {
        const arg = path.isAbsolute(c.bin) ? `${c.name}:${c.bin}` : c.name;
        cachedJsRuntimeArg = arg;
        break;
      }
    } catch {}
  }
  return cachedJsRuntimeArg;
}

function getCookiesFilePath() {
  return path.join(storage.DATA_DIR, 'cookies.txt');
}

function getYtAuthStatus() {
  const cfg = storage.loadAppConfig();
  const cookiesPath = cfg.ytCookiesFile || getCookiesFilePath();
  let hasCookiesFile = false;
  try {
    hasCookiesFile = fs.existsSync(cookiesPath) && fs.statSync(cookiesPath).size > 20;
  } catch {}
  const allowedBrowsers = new Set(['chrome', 'brave', 'edge', 'firefox', 'opera', 'vivaldi']);
  const browser = typeof cfg.ytCookiesFromBrowser === 'string' ? cfg.ytCookiesFromBrowser.trim().toLowerCase() : '';
  return {
    hasCookiesFile,
    cookiesPath,
    cookiesBrowser: allowedBrowsers.has(browser) ? browser : '',
  };
}

function getYtDlpExtraArgs({ isPlaylistItem = false } = {}) {
  const args = [];
  const jsRuntime = detectYtDlpJsRuntimeArg();
  if (jsRuntime) {
    args.push('--js-runtimes', jsRuntime);
  }
  const auth = getYtAuthStatus();
  if (auth.hasCookiesFile) {
    args.push('--cookies', auth.cookiesPath);
  } else if (auth.cookiesBrowser) {
    args.push('--cookies-from-browser', auth.cookiesBrowser);
  }
  if (isPlaylistItem) {
    args.push('--sleep-requests', '1');
  }
  return args;
}

module.exports = {
  findToolBinary,
  getCookiesFilePath,
  getYtAuthStatus,
  getYtDlpExtraArgs,
};
