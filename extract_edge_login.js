'use strict';
// 从 Edge / Chrome 的登录数据中读取目标门户已保存的“账号”（账号是明文保存的），
// 仅用于给凭据设置窗口预填账号。密码由浏览器的应用绑定加密保护，程序不读取浏览器密码。
const fs = require('fs');
const os = require('os');
const path = require('path');

let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch (e) {
  process.stdout.write(JSON.stringify({ username: '', source: '' }));
  process.exit(0);
}

const ROOT = __dirname;
let config = {};
const configFile = process.env.WIFI_PORTAL_CONFIG ? path.resolve(process.env.WIFI_PORTAL_CONFIG) : path.join(ROOT, 'config.json');
try { config = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch {}
const portalHosts = [config.portalBaseUrl, ...(config.portalFallbackBaseUrls || [])]
  .map((u) => { try { return new URL(u).host; } catch { return null; } })
  .filter(Boolean);

const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const browsers = [
  { name: 'Edge', dir: path.join(localAppData, 'Microsoft', 'Edge', 'User Data') },
  { name: 'Chrome', dir: path.join(localAppData, 'Google', 'Chrome', 'User Data') },
];
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wifi-portal-user-'));
const candidates = [];

function chromeTimeToMs(value) {
  try { return Number(BigInt(value) / 1000n - 11644473600000n); } catch { return 0; }
}

for (const browser of browsers) {
  if (!fs.existsSync(browser.dir)) continue;
  let profiles = [];
  try {
    profiles = fs.readdirSync(browser.dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .filter((name) => name === 'Default' || /^Profile \d+$/.test(name));
  } catch { continue; }
  for (const profile of profiles) {
    const dbPath = path.join(browser.dir, profile, 'Login Data');
    if (!fs.existsSync(dbPath)) continue;
    const copyPath = path.join(tmpRoot, `${browser.name}-${profile.replace(/\s+/g, '_')}.db`);
    try {
      fs.copyFileSync(dbPath, copyPath);
      const db = new DatabaseSync(copyPath, { readOnly: true });
      const rows = db.prepare(
        'SELECT origin_url, username_value, CAST(date_last_used AS TEXT) AS date_last_used FROM logins'
      ).all();
      db.close();
      for (const row of rows) {
        let host = '';
        try { host = new URL(row.origin_url).host; } catch { continue; }
        if (!portalHosts.includes(host) || !row.username_value) continue;
        candidates.push({
          username: String(row.username_value),
          source: `${browser.name} / ${profile}`,
          originUrl: row.origin_url,
          lastUsedMs: chromeTimeToMs(row.date_last_used),
        });
      }
    } catch {}
  }
}

try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}

candidates.sort((a, b) => (b.lastUsedMs - a.lastUsedMs) || (a.source.startsWith('Edge') ? -1 : 1));
process.stdout.write(JSON.stringify(candidates[0] || { username: '', source: '' }));