'use strict';
/*
 * 开机自动联网程序（本地离线运行）
 * 流程：等待无线网卡 → 扫描 WiFi 信号 → 无信号则重启一次（避免死循环）
 *      → 有信号则连接目标 WiFi → 检测外网 → 未认证则打开门户自动登录激活网络
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const srun = require('./lib/srun');
const { loginViaBrowser, resolveEdgePath, browserUiFromConfig } = require('./lib/browser');
const rebootGuard = require('./lib/reboot_guard');

const ROOT = __dirname;
const LOG_DIR = path.join(ROOT, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'auto_login.log');
const STATE_FILE = path.join(ROOT, 'state.json');
const LOCK_FILE = path.join(ROOT, 'run.lock');
const CRED_FILE = path.join(ROOT, 'credentials.dat');
const CRED_DECRYPT_SCRIPT = path.join(ROOT, 'decrypt_secret.ps1');
const CRED_SETUP_SCRIPT = path.join(ROOT, 'set_credentials.ps1');

const RAW_ARGS = new Set(process.argv.slice(2));
const DRY_RUN = RAW_ARGS.has('--dry-run');
const NO_REBOOT = RAW_ARGS.has('--no-reboot');
const NO_POPUP = RAW_ARGS.has('--no-popup');
const NO_BROWSER = RAW_ARGS.has('--no-browser');
const ONCE = RAW_ARGS.has('--once');
const FORCE_HEADLESS = RAW_ARGS.has('--headless');
const KEEP_BROWSER_OPEN = RAW_ARGS.has('--keep-open');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CONFIG_FILE = process.env.WIFI_PORTAL_CONFIG ? path.resolve(process.env.WIFI_PORTAL_CONFIG) : path.join(ROOT, 'config.json');
let config;
try {
  config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
} catch (e) {
  console.error('读取 config.json 失败：' + e.message);
  console.error('请先将 config.example.json 复制为 config.json，并按自己的网络环境修改。');
  process.exit(2);
}

const SSID = String(config.ssid || '').trim();
const PORTAL_TYPE = String(config.portalType || 'srun').toLowerCase();
if (!SSID || !String(config.portalBaseUrl || '').trim()) {
  console.error('config.json 缺少必填项：ssid 和 portalBaseUrl 不能为空。');
  process.exit(2);
}
const PORTAL_LOGIN_PATH = String(config.portalLoginPath || (PORTAL_TYPE === 'srun' ? srun.DEFAULT_LOGIN_PATH : '/'));
let portalPageRegex = null;
if (String(config.portalPagePattern || '').trim()) {
  try {
    portalPageRegex = new RegExp(String(config.portalPagePattern), 'i');
  } catch (e) {
    console.error('config.json 中的 portalPagePattern 不是有效的正则表达式：' + e.message);
    process.exit(2);
  }
}
function looksLikePortalPage(text) {
  const raw = String(text || '');
  if (portalPageRegex) return portalPageRegex.test(raw);
  return raw.trim().length > 0;
}
const LOG_MAX_BYTES = 2 * 1024 * 1024;

function ensureLogDir() {
  try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch {}
  try {
    const st = fs.statSync(LOG_FILE);
    if (st.size > LOG_MAX_BYTES) {
      const old = LOG_FILE + '.old';
      try { fs.rmSync(old, { force: true }); } catch {}
      try { fs.renameSync(LOG_FILE, old); } catch {}
    }
  } catch {}
}

function timestamp() {
  try {
    return new Date().toLocaleString('sv-SE', { hour12: false });
  } catch {
    return new Date().toISOString();
  }
}

function log(message) {
  const line = `[${timestamp()}] ${message}`;
  console.log(line);
  try { fs.appendFileSync(LOG_FILE, line + '\r\n', 'utf8'); } catch {}
}

// ---------- 进程锁 ----------
function acquireLock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(LOCK_FILE, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') return false;
      let pid = 0;
      try { pid = parseInt(fs.readFileSync(LOCK_FILE, 'utf8').trim(), 10); } catch {}
      let alive = false;
      if (pid > 0) {
        try { process.kill(pid, 0); alive = true; } catch {}
      }
      if (alive) return false;
      try { fs.unlinkSync(LOCK_FILE); } catch {}
    }
  }
  return false;
}

function releaseLock() {
  try {
    const pid = parseInt(fs.readFileSync(LOCK_FILE, 'utf8').trim(), 10);
    if (pid === process.pid) fs.unlinkSync(LOCK_FILE);
  } catch {}
}

// ---------- 状态文件 ----------
function readState() {
  try {
    const obj = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (obj && typeof obj === 'object') return obj;
  } catch {}
  return {};
}

function saveState(state) {
  const text = JSON.stringify(state, null, 2);
  const tmp = STATE_FILE + '.tmp';
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    try { fs.renameSync(tmp, STATE_FILE); } catch { fs.writeFileSync(STATE_FILE, text, 'utf8'); try { fs.unlinkSync(tmp); } catch {} }
  } catch (e) {
    log('保存状态文件失败：' + e.message);
  }
}

function getBootEpoch() {
  return Math.floor(Date.now() / 1000 - os.uptime());
}

function getBootContext(state) {
  const windowSec = (Number(config.postRebootWindowMin) || 20) * 60;
  const ctx = rebootGuard.getBootContext(state, getBootEpoch(), Date.now(), windowSec);
  if (ctx.staleCleared && !DRY_RUN) {
    delete state.pendingReboot;
    saveState(state);
    log('已清除过期的重启标记');
  }
  return ctx;
}

// ---------- 通用命令与提示 ----------
function decodeOutput(buf) {
  if (!buf) return '';
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b);
  } catch {
    // 中文 Windows 下 netsh / shutdown 等系统命令以 GBK 输出。
    try { return new TextDecoder('gbk').decode(b); } catch { return b.toString('utf8'); }
  }
}

function runCmd(cmd, args, timeoutMs = 15000) {
  try {
    // 不指定 encoding，取得原始字节，兼容中文 Windows 的 GBK 输出。
    const r = spawnSync(cmd, args, { timeout: timeoutMs, windowsHide: true });
    return {
      status: r.status,
      stdout: decodeOutput(r.stdout),
      stderr: decodeOutput(r.stderr),
      error: r.error ? r.error.message : '',
    };
  } catch (e) {
    return { status: -1, stdout: '', stderr: '', error: e.message || String(e) };
  }
}

function psSingleQuote(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}

function notify(title, message) {
  if (NO_POPUP || DRY_RUN) return;
  try {
    const script = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.MessageBox]::Show(${psSingleQuote(message)}, ${psSingleQuote(title)}, [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Warning) | Out-Null`;
    const b64 = Buffer.from(script, 'utf16le').toString('base64');
    const p = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', b64], {
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    p.unref();
  } catch {}
}

// ---------- 无线网卡与 WiFi 信号 ----------
function parseWlanInterfaces(text) {
  const list = [];
  let cur = {};
  const push = () => {
    if (cur.name || cur.state || cur.description) list.push(cur);
    cur = {};
  };
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim()) { push(); continue; }
    const m = line.match(/^\s*([^:：]+?)\s*[:：]\s*(.*)$/);
    if (!m) continue;
    const key = m[1].trim().toLowerCase();
    const val = m[2].trim();
    if (key === 'name' || key === '名称') cur.name = val;
    else if (key === 'description' || key === '描述') cur.description = val;
    else if (key === 'state' || key === '状态') cur.state = val;
    else if (key === 'ssid') cur.ssid = val;
    else if (key === 'signal' || key === '信号') cur.signal = val;
    else if (key === 'profile' || key === '配置文件') cur.profile = val;
  }
  push();
  return list;
}

function getWlanInterfaces() {
  const r = runCmd('netsh', ['wlan', 'show', 'interfaces'], 10000);
  return parseWlanInterfaces(r.stdout);
}

function isConnectedState(state) {
  const s = String(state || '').trim().toLowerCase();
  return s === 'connected' || s === '已连接' || s === '已連接';
}

function scanSsids() {
  const r = runCmd('netsh', ['wlan', 'show', 'networks', 'mode=bssid'], 15000);
  const ssids = [];
  const seen = new Set();
  for (const line of String(r.stdout || '').split(/\r?\n/)) {
    const m = line.match(/^\s*SSID\s+\d+\s*[:：]\s*(.*?)\s*$/i);
    if (m && m[1] && !seen.has(m[1])) {
      seen.add(m[1]);
      ssids.push(m[1]);
    }
  }
  return { ok: r.status === 0, ssids, status: r.status, error: (r.error || r.stderr || '').trim().slice(0, 160) };
}

function describeIface(iface) {
  if (!iface) return '未检测到无线网卡';
  const bits = [iface.name || 'WLAN'];
  if (iface.state) bits.push(iface.state);
  return bits.join('/');
}

async function waitForWifiSignal(totalMs) {
  const started = Date.now();
  let lastLog = 0;
  let lastIfaces = [];
  let lastScan = { ssids: [] };
  let lastErrLogged = '';
  while (true) {
    lastIfaces = getWlanInterfaces();
    lastScan = scanSsids();
    const iface = lastIfaces[0] || null;
    if (lastScan.ssids.length > 0) {
      return { found: true, ssids: lastScan.ssids, iface };
    }
    const elapsed = Date.now() - started;
    const errNote = !lastScan.ok && lastScan.error && lastScan.error !== lastErrLogged ? lastScan.error : '';
    if (errNote) lastErrLogged = errNote;
    if (Date.now() - lastLog >= 10000 || elapsed < 1000) {
      lastLog = Date.now();
      log(`等待 WiFi 信号：${describeIface(iface)}，可见 SSID 0 个（${Math.round(elapsed / 1000)}s/${Math.round(totalMs / 1000)}s）${errNote ? '；' + errNote : ''}`);
    }
    if (elapsed >= totalMs) break;
    await sleep(Math.min(4000, Math.max(500, totalMs - elapsed)));
  }
  return { found: false, ssids: [], iface: lastIfaces[0] || null };
}

function getIPv4ForInterface(preferredName) {
  const all = os.networkInterfaces();
  const usable = (addr) => addr && addr.family === 'IPv4' && !addr.internal && !addr.address.startsWith('169.254.');
  if (preferredName) {
    for (const [name, addrs] of Object.entries(all)) {
      if (name.toLowerCase() === preferredName.toLowerCase()) {
        const hit = (addrs || []).find(usable);
        if (hit) return hit.address;
      }
    }
  }
  const skip = /vethernet|vmware|virtualbox|vbox|hyper-v|wsl|loopback|bluetooth|tailscale|zerotier|tap|tun/i;
  for (const [name, addrs] of Object.entries(all)) {
    if (skip.test(name)) continue;
    const hit = (addrs || []).find(usable);
    if (hit) return hit.address;
  }
  return '';
}

function ensureWlanProfile() {
  const list = runCmd('netsh', ['wlan', 'show', 'profiles'], 10000);
  const has = String(list.stdout || '').toLowerCase().includes(SSID.toLowerCase());
  if (has) return true;
  if (config.allowOpenProfile !== true) {
    log(`系统中没有 ${SSID} 的无线配置文件。请先手动连接一次该 WiFi 以保存配置文件；如果这是开放网络，可在 config.json 中设置 allowOpenProfile=true。`);
    return false;
  }
  log(`系统中没有 ${SSID} 的无线配置文件，尝试自动创建开放网络配置`);
  const esc = SSID.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const xml = `<?xml version="1.0"?>
<WLANProfile xmlns="http://www.microsoft.com/networking/WLAN/profile/v1">
  <name>${esc}</name>
  <SSIDConfig><SSID><name>${esc}</name></SSID></SSIDConfig>
  <connectionType>ESS</connectionType>
  <connectionMode>auto</connectionMode>
  <MSM><security><authEncryption><authentication>open</authentication><encryption>none</encryption><useOneX>false</useOneX></authEncryption></security></MSM>
</WLANProfile>`;
  const xmlPath = path.join(ROOT, 'wlan-profile.xml');
  try { fs.writeFileSync(xmlPath, xml, 'utf8'); } catch (e) { log('写入无线配置模板失败：' + e.message); return false; }
  const r = runCmd('netsh', ['wlan', 'add', 'profile', `filename=${xmlPath}`, 'user=current'], 15000);
  try { fs.rmSync(xmlPath, { force: true }); } catch {}
  if (r.status !== 0) {
    log('自动创建无线配置失败：' + ((r.stderr || r.stdout || r.error || '').trim().split(/\r?\n/)[0] || '').slice(0, 140));
    return false;
  }
  log('无线配置已创建');
  return true;
}

async function ensureWifiConnected(timeoutMs) {
  ensureWlanProfile();
  const started = Date.now();
  let lastAttempt = 0;
  let lastRenew = 0;
  let lastLog = 0;
  let targetConnectedSince = 0;
  let lastProgress = '';
  let connectRequested = false;

  while (Date.now() - started < timeoutMs) {
    const ifaces = getWlanInterfaces();
    const iface = ifaces[0] || null;
    if (!iface) {
      if (Date.now() - lastLog > 8000) { log('连接阶段：未检测到无线网卡，继续等待...'); lastLog = Date.now(); }
      await sleep(1500);
      continue;
    }
    if (isConnectedState(iface.state) && (iface.ssid || '') === SSID) {
      if (!targetConnectedSince) targetConnectedSince = Date.now();
      const ip = getIPv4ForInterface(iface.name);
      if (ip) return { connected: true, ip, iface, initiated: connectRequested };
      if (Date.now() - lastLog > 5000) {
        log(`已连接 ${SSID}，正在等待获取 IP 地址...`);
        lastLog = Date.now();
      }
      if (Date.now() - targetConnectedSince > 16000 && Date.now() - lastRenew > 25000) {
        lastRenew = Date.now();
        log('等待 IP 超时，尝试执行 ipconfig /renew ...');
        runCmd('ipconfig.exe', ['/renew', iface.name || 'WLAN'], 25000);
      }
    } else {
      targetConnectedSince = 0;
      if (Date.now() - lastAttempt > 8000) {
        lastAttempt = Date.now();
        const args = ['wlan', 'connect', `name=${SSID}`, `ssid=${SSID}`];
        if (iface.name) args.push(`interface=${iface.name}`);
        const r = runCmd('netsh', args, 15000);
        connectRequested = true;
        const firstLine = (r.stdout || r.stderr || r.error || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
        const progress = `连接请求 exit=${r.status}${firstLine ? '：' + firstLine.slice(0, 100) : ''}`;
        if (progress !== lastProgress || Date.now() - lastLog > 10000) {
          log(progress);
          lastProgress = progress;
          lastLog = Date.now();
        }
      }
    }
    await sleep(1500);
  }
  return { connected: false };
}

// ---------- 外网连通性与门户 ----------
async function probeOnline(timeoutMs = 4500) {
  try {
    const r = await fetch('http://connect.rom.miui.com/generate_204', {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (r.status === 204) return { online: true, via: 'miui-204' };
    try { await r.body?.cancel(); } catch {}
  } catch {}
  try {
    const r = await fetch('http://www.msftconnecttest.com/connecttest.txt', {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (r.status === 200) {
      const t = await r.text();
      if (t.includes('Microsoft Connect Test')) return { online: true, via: 'msft' };
    } else {
      try { await r.body?.cancel(); } catch {}
    }
  } catch {}
  return { online: false };
}

async function waitOnline(totalMs) {
  const started = Date.now();
  let last = { online: false };
  do {
    last = await probeOnline();
    if (last.online) return last;
    const left = totalMs - (Date.now() - started);
    if (left <= 0) break;
    await sleep(Math.min(1200, left));
  } while (true);
  return last;
}

function unique(list) { return [...new Set(list.filter(Boolean))]; }

async function resolvePortal() {
  const bases = unique([config.portalBaseUrl, ...(config.portalFallbackBaseUrls || [])].map((u) => String(u || '').replace(/\/+$/, '')));
  let lastErr = '';
  for (const base of bases) {
    const loginUrl = base + PORTAL_LOGIN_PATH;
    try {
      const r = await srun.fetchText(loginUrl, 6000);
      if (r.status !== 200) { lastErr = `HTTP ${r.status}`; continue; }
      if (!looksLikePortalPage(r.text)) { lastErr = '返回内容不符合 portalPagePattern'; continue; }
      const acidM = r.text.match(/\bacid\s*:\s*["']?(\d+)/i);
      const ipM = r.text.match(/\bip\s*:\s*["']([0-9a-fA-F:.]+)["']/i);
      const activeIface = getWlanInterfaces().find((i) => isConnectedState(i.state) && (i.ssid || '') === SSID) || getWlanInterfaces()[0];
      const localIp = getIPv4ForInterface(activeIface ? activeIface.name : '');
      const ip = localIp || (ipM ? ipM[1] : '');
      if (!ip && PORTAL_TYPE === 'srun') { lastErr = '无法确定当前 WLAN 的 IPv4 地址'; continue; }
      return {
        baseUrl: base,
        loginUrl,
        acid: acidM ? acidM[1] : '1',
        ip,
        portalIp: ipM ? ipM[1] : '',
      };
    } catch (e) {
      lastErr = e.message || String(e);
    }
  }
  throw new Error(`无法访问认证门户（${lastErr || '连接失败'}）`);
}

// ---------- 凭据 ----------
function loadCredentials() {
  const r = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', CRED_DECRYPT_SCRIPT,
  ], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  if (r.status !== 0) throw new Error('读取本机加密凭据失败');
  const b64 = String(r.stdout || '').replace(/\s+/g, '');
  if (!b64) throw new Error('读取本机加密凭据失败（无返回）');
  let obj;
  try {
    obj = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  } catch {
    throw new Error('本机加密凭据内容无效');
  }
  if (!obj || !obj.username || !obj.password) throw new Error('本机凭据不完整');
  return { username: String(obj.username), password: String(obj.password) };
}

function ensureCredentials() {
  if (fs.existsSync(CRED_FILE)) return loadCredentials();
  if (NO_POPUP || DRY_RUN) throw new Error('尚未保存门户登录凭据');
  log('尚未保存门户登录凭据，打开密码设置窗口等待输入...');
  spawnSync('powershell.exe', [
    '-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', CRED_SETUP_SCRIPT,
  ], { stdio: 'ignore', timeout: 300000, windowsHide: true });
  if (!fs.existsSync(CRED_FILE)) throw new Error('尚未保存门户登录凭据');
  return loadCredentials();
}

// ---------- 浏览器辅助 ----------
function cleanupOldBrowserProfiles() {
  const dir = path.join(ROOT, 'browser-profile');
  if (!fs.existsSync(dir)) return;
  const cutoff = Date.now() - 24 * 3600 * 1000;
  try {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      try {
        const st = fs.statSync(p);
        if (st.isDirectory() && st.mtimeMs < cutoff) fs.rmSync(p, { recursive: true, force: true });
      } catch {}
    }
  } catch {}
}

function cleanupEmptyBrowserProfileRoot() {
  try {
    const dir = path.join(ROOT, 'browser-profile');
    if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  } catch {}
}

function openPortalInDefaultBrowser(url) {
  if (NO_POPUP || DRY_RUN) return;
  try {
    const edge = resolveEdgePath(config.browserPath);
    if (edge) {
      const p = spawn(edge, [url], { detached: true, stdio: 'ignore' });
      p.unref();
    } else {
      const p = spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
      p.unref();
    }
  } catch {}
}

// ---------- 登录与完成 ----------
function clearSignalMarkers(state) {
  let changed = false;
  if (state.pendingReboot) { delete state.pendingReboot; changed = true; }
  if (state.noSignalHandledBootEpoch) { delete state.noSignalHandledBootEpoch; changed = true; }
  if (changed && !DRY_RUN) saveState(state);
}

async function loginFlow(portal, state) {
  let cred;
  try {
    cred = ensureCredentials();
  } catch (e) {
    log(e.message);
    notify('WiFi 门户自动登录：需要设置账号密码', '尚未保存门户登录凭据。请先运行设置凭据脚本，输入账号和密码后再试。');
    return 31;
  }

  // 先让 Edge 门户页面完成登录（账号密码来自本地 DPAPI 加密凭据）。
  if (config.useBrowser !== false && !NO_BROWSER) {
    log('打开认证网页并自动登录...');
    const profileDir = path.join(ROOT, 'browser-profile', 'session-' + Date.now());
    const result = await loginViaBrowser({
      edgePath: config.browserPath,
      profileDir,
      portalLoginUrl: portal.loginUrl,
      portalBaseUrl: portal.baseUrl,
      username: cred.username,
      password: cred.password,
      headless: FORCE_HEADLESS || config.browserVisible === false,
      keepBrowserOpen: KEEP_BROWSER_OPEN || config.keepBrowserOpen === true,
      totalTimeoutMs: 45000,
      ...browserUiFromConfig(config),
      isOnline: async () => (await probeOnline(3500)).online,
      log,
    });
    if (result.status === 'success') {
      const on = await waitOnline(10000);
      if (on.online) return await finishSuccess(state, 'browser-login', on);
      log('浏览器显示登录完成，但外网连通性检测未通过，继续尝试接口登录');
    } else if (result.status === 'need_captcha') {
      log('需要在已打开的 Edge 页面中输入验证码');
      notify('WiFi 门户自动登录：需要输入验证码', '认证门户要求输入图形验证码。已为你打开门户页面并填好账号密码，请在浏览器里输入验证码并点击“登录”。');
      return 32;
    } else {
      log('浏览器门户自动登录未成功：' + (result.error || '未知原因'));
      if (PORTAL_TYPE !== 'srun') {
        openPortalInDefaultBrowser(portal.loginUrl);
        notify('WiFi 门户自动登录：网页登录失败', `网页自动登录未成功：${result.error || '未知原因'}\n已为你打开认证页面，请手动登录，或检查 config.json 中的 browser.selectors 配置。`);
        return 33;
      }
      log('将改用深澜门户登录接口直接认证...');
    }
  }

  if (PORTAL_TYPE !== 'srun') {
    openPortalInDefaultBrowser(portal.loginUrl);
    notify('WiFi 门户自动登录：无法自动登录', '当前配置为 browser 模式（未启用浏览器自动登录），已为你打开认证页面，请手动登录。');
    return 33;
  }

  log('通过深澜门户登录接口认证...');
  let res;
  try {
    res = await srun.loginSrunPortal({
      portalBaseUrl: portal.baseUrl,
      acid: portal.acid,
      ip: portal.ip,
      username: cred.username,
      password: cred.password,
      timeoutMs: 10000,
      loginPath: PORTAL_LOGIN_PATH,
      log,
    });
  } catch (e) {
    log('门户接口登录失败：' + (e.message || String(e)));
    openPortalInDefaultBrowser(portal.loginUrl);
    notify('WiFi 门户自动登录：门户登录失败', `门户登录接口请求失败：${e.message || e}\n已为你打开认证页面，可手动登录。`);
    return 33;
  }

  if (res.needCaptcha) {
    log('门户要求图形验证码，无法自动完成');
    openPortalInDefaultBrowser(portal.loginUrl);
    notify('WiFi 门户自动登录：需要输入验证码', '认证门户要求输入图形验证码。已为你打开认证页面，请手动输入验证码并登录。');
    return 32;
  }
  if (!res.ok) {
    log(`门户登录被拒绝：${res.message}（ecode=${res.ecode}）`);
    openPortalInDefaultBrowser(portal.loginUrl);
    notify('WiFi 门户自动登录：登录失败', `门户登录失败：${res.message}（ecode=${res.ecode}）\n已为你打开认证页面，请检查账号密码或手动登录。`);
    return 33;
  }

  log(res.alreadyOnline ? '门户提示该 IP 已在线' : '门户接口登录成功，正在确认外网连通性...');
  const on = await waitOnline(12000);
  if (on.online) return await finishSuccess(state, 'api-login', on);
  log('登录接口返回成功，但外网连通性检测仍未通过');
  notify('WiFi 门户自动登录：网络仍未激活', '门户登录接口返回成功，但外网仍无法访问。请稍后手动测试网络，或重新设置凭据后重试。');
  return 34;
}

async function finishSuccess(state, method, online) {
  if (!DRY_RUN) {
    delete state.pendingReboot;
    delete state.noSignalHandledBootEpoch;
    state.lastResult = method;
    state.lastSuccessAt = new Date().toISOString();
    state.lastMethod = online && online.via ? online.via : '';
    state.lastBootEpoch = getBootEpoch();
    saveState(state);
  }
  if (method === 'browser-login') {
    if (KEEP_BROWSER_OPEN || config.keepBrowserOpen === true) {
      log('认证浏览器窗口按配置保留。');
    } else {
      log('认证浏览器窗口已关闭，临时配置将清理。');
    }
  }
  log(`网络已激活（方式：${method}${online && online.via ? '，检测：' + online.via : ''}），本次任务完成。`);
  return 0;
}

// ---------- 无信号：重启一次 ----------
function scheduleReboot(reason) {
  return runCmd('shutdown.exe', ['/r', '/t', '5', '/f', '/c', reason], 10000);
}

async function handleNoSignal(bootCtx, state) {
  log('未识别到任何 WiFi 信号（可能是彻底关机后的第一次开机，USB 无线网卡尚未就绪）。');

  const nowMs = Date.now();
  const decision = rebootGuard.decideNoSignal(bootCtx.kind, bootCtx.bootEpoch, nowMs);

  if (decision.action === 'stop-post-reboot') {
    log('本次已经是自动重启后的第二次启动，仍未识别到 WiFi 信号；为避免无限重启，停止自动重启。');
    rebootGuard.applyUpdates(state, decision.updates);
    if (!DRY_RUN) saveState(state);
    notify('WiFi 门户自动登录：未检测到 WiFi 信号', `重启一次后仍无法识别到 WiFi 信号。\n已停止自动重启，请检查无线网卡是否插好或驱动是否正常，也可以手动重启电脑。\n详情见日志：${LOG_FILE}`);
    return 11;
  }

  if (decision.action === 'stop-no-repeat') {
    log('本次启动已经请求过重启或已提示过无信号，本轮不再重复重启。');
    return 11;
  }

  if (DRY_RUN) {
    log('[dry-run] 无 WiFi 信号：正式运行时会保存重启标记并执行重启（shutdown /r /t 5）。');
    return 10;
  }
  if (NO_REBOOT) {
    log('检测到无 WiFi 信号，但命令行指定了 --no-reboot，不执行重启。');
    return 10;
  }

  rebootGuard.applyUpdates(state, decision.updates);
  saveState(state);

  log('准备重启电脑（约 5 秒后）；重启后程序会自动再次运行并检查 WiFi。');
  const r = scheduleReboot('No WiFi signal detected; restarting to recover USB WiFi adapter.');
  const out = ((r.stdout || '') + ' ' + (r.stderr || '') + ' ' + (r.error || '')).trim().replace(/\s+/g, ' ');
  if (r.status === 0) {
    log('已发出系统重启命令。');
    return 12;
  }
  delete state.pendingReboot;
  state.lastResult = 'reboot-failed';
  saveState(state);
  log(`发出重启命令失败（exit=${r.status}）：${out.slice(0, 200)}`);
  notify('WiFi 门户自动登录：无法自动重启', `未检测到 WiFi 信号，且自动重启失败（exit=${r.status}）。请手动重启电脑。\n${out.slice(0, 160)}`);
  return 13;
}

// ---------- 主流程 ----------
async function run() {
  const state = readState();
  const bootCtx = getBootContext(state);

  if (!ONCE && !DRY_RUN && Number(config.startDelaySec) > 0) {
    log(`登录桌面后先等待 ${config.startDelaySec} 秒再开始检查...`);
    await sleep(Number(config.startDelaySec) * 1000);
  }

  log(`===== 开始检查（模式：${DRY_RUN ? 'dry-run' : 'normal'}，启动上下文：${bootCtx.kind}，bootEpoch=${bootCtx.bootEpoch}）=====`);
  cleanupOldBrowserProfiles();

  log(`检查无线网卡和 WiFi 信号（最多等待 ${config.signalWaitSec} 秒）...`);
  const sig = await waitForWifiSignal((Number(config.signalWaitSec) || 75) * 1000);
  if (!sig.found) {
    return await handleNoSignal(bootCtx, state);
  }

  const targetVisible = sig.ssids.includes(SSID);
  log(`识别到 WiFi 信号：当前可见 ${sig.ssids.length} 个 SSID，网卡状态 ${describeIface(sig.iface)}，目标 ${SSID} ${targetVisible ? '在列表中' : '暂未出现在列表中'}`);

  // 网卡已能识别信号：清除“冷启动失败”的重启标记。
  clearSignalMarkers(state);

  if (DRY_RUN) {
    const onNow = await probeOnline();
    log(`[dry-run] 将尝试连接 ${SSID}；当前外网状态：${onNow.online ? '已在线（' + onNow.via + '）' : '未激活/需要门户登录'}`);
    return 0;
  }

  log(`正在连接 ${SSID} ...`);
  const conn = await ensureWifiConnected((Number(config.connectTimeoutSec) || 45) * 1000);
  if (!conn.connected) {
    log(`连接 ${SSID} 超时失败，无法继续登录门户。`);
    notify('WiFi 门户自动登录：连接 WiFi 失败', `已识别到 WiFi 信号，但在限定时间内无法连接到 ${SSID} 并获取 IP。\n请检查无线网卡状态，或先手动连接该网络以保存配置。\n详情见日志：${LOG_FILE}`);
    return 21;
  }
  const connectSource = conn.initiated ? '程序主动发起连接' : '系统/开机已自动连接';
  log(`已连接 ${SSID}，IPv4 = ${conn.ip}（${connectSource}）`);

  let online = await waitOnline(7000);
  if (online.online) {
    return await finishSuccess(state, 'already-online', online);
  }
  log('当前尚未激活外网，开始登录认证门户...');

  let portal;
  try {
    portal = await resolvePortal();
    log(`认证门户可访问：${portal.baseUrl}（ac_id=${portal.acid}，IP=${portal.ip || '-'}）`);
  } catch (e) {
    log(e.message || String(e));
    notify('WiFi 门户自动登录：无法访问认证门户', `已连接 ${SSID}，但无法访问认证门户。\n${e.message || e}\n详情见日志：${LOG_FILE}`);
    return 22;
  }

  return await loginFlow(portal, state);
}

(async () => {
  ensureLogDir();
  if (!ONCE && !DRY_RUN) {
    // 提前拿锁，避免计划任务和手动运行同时执行。
    if (!acquireLock()) { console.log('已有另一个自动联网任务在运行，本次跳过。'); process.exit(0); }
  } else {
    if (!acquireLock()) { console.log('已有另一个自动联网任务在运行，本次跳过。'); process.exit(0); }
  }
  let exitCode = 1;
  try {
    exitCode = await run();
  } catch (e) {
    log('程序运行异常：' + (e && e.stack ? e.stack : String(e)));
    notify('WiFi 门户自动登录：运行异常', `程序运行出现异常：${e && e.message ? e.message : e}\n详情见日志：${LOG_FILE}`);
    exitCode = 1;
  } finally {
    releaseLock();
    cleanupEmptyBrowserProfileRoot();
  }
  const finalCode = typeof exitCode === 'number' ? exitCode : 1;
  log(`程序执行结束并自动退出（退出码=${finalCode}）。`);
  process.exit(finalCode);
})();