'use strict';
/*
 * WiFi 认证门户后台监控（低占用常驻，Node.js 版本）
 * - 默认每 10 秒做一次轻量外网探测；在线时不调用 netsh、不启动浏览器
 * - 探测到认证门户 / 会话失效时，自动调用门户认证（失败再用 Edge 兜底）
 * - WiFi 断开且未连接其他网络时，自动回连目标 WiFi
 * - 单实例运行；日志只在状态变化/认证事件时写入
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');
const core = require('./lib/monitor_core');

const ROOT = __dirname;
const LOG_DIR = path.join(ROOT, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'monitor.log');
const STATE_FILE = path.join(ROOT, 'monitor_state.json');
const PID_FILE = path.join(ROOT, 'monitor.pid');
const RUN_LOCK_FILE = path.join(ROOT, 'run.lock');
const CRED_FILE = path.join(ROOT, 'credentials.dat');
const CRED_DECRYPT_SCRIPT = path.join(ROOT, 'decrypt_secret.ps1');

const ARGS = new Set(process.argv.slice(2));
const RAW_ARGV = process.argv.slice(2);
const MODE = ARGS.has('--status') ? 'status'
  : ARGS.has('--dry-run') ? 'dry-run'
    : ARGS.has('--once') ? 'once'
      : ARGS.has('--auth-once') ? 'auth-once'
        : 'daemon';
const TRIGGER = (() => {
  const hit = RAW_ARGV.find((a) => a.startsWith('--trigger='));
  return hit ? hit.slice('--trigger='.length).slice(0, 120) : '';
})();
const NO_POPUP = ARGS.has('--no-popup') || MODE === 'dry-run';

const CONFIG_FILE = process.env.WIFI_PORTAL_CONFIG ? path.resolve(process.env.WIFI_PORTAL_CONFIG) : path.join(ROOT, 'config.json');
let config = {};
try {
  config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
} catch (e) {
  console.error('读取 config.json 失败：' + e.message);
  console.error('请先将 config.example.json 复制为 config.json，并按自己的网络环境修改。');
  process.exit(2);
}

const SSID = String(config.ssid || '').trim();
const PORTAL_BASE_FALLBACK = '';
const PORTAL_TYPE = String(config.portalType || 'srun').toLowerCase();
if (!SSID || !String(config.portalBaseUrl || '').trim()) {
  console.error('config.json 缺少必填项：ssid 和 portalBaseUrl 不能为空。');
  process.exit(2);
}
const LOGIN_PATH = String(config.portalLoginPath || (PORTAL_TYPE === 'srun' ? '/srun_portal_pc?ac_id=1&theme=pro' : '/'));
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
const MON = Object.assign({
  checkIntervalSec: 10,
  probeTimeoutMs: 3000,
  portalProbeTimeoutMs: 3500,
  ssidRefreshSec: 60,
  reconnectCooldownSec: 25,
  reconnectWaitSec: 20,
  authRetryBaseSec: 30,
  authRetryMaxSec: 900,
  stateHeartbeatSec: 60,
  heartbeatLogMin: 60,
  autoReconnect: true,
  useBrowserFallback: true,
}, config.monitor || {});

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errText = (e) => String((e && e.message) ? e.message : (e || '未知错误')).replace(/\s+/g, ' ').slice(0, 300);
const clampSec = (v, d, min, max) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return d;
  return Math.min(max, Math.max(min, n));
};

let srun = null;
const getSrun = () => { if (!srun) srun = require('./lib/srun'); return srun; };

// ---------- 日志 ----------
const LOG_MAX_BYTES = 1024 * 1024;
function rotateLogIfNeeded() {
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
  try { console.log(line); } catch {}
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, line + '\r\n', 'utf8');
  } catch {}
}

// ---------- 进程 / 文件锁 ----------
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}
function readPidFile(file) {
  try { return parseInt(fs.readFileSync(file, 'utf8').trim(), 10) || 0; } catch { return 0; }
}

let daemonLockHeld = false;
function acquireDaemonLock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(PID_FILE, 'wx');
      fs.writeSync(fd, `${process.pid}\n${Date.now()}\n`);
      fs.closeSync(fd);
      daemonLockHeld = true;
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') return false;
      const pid = readPidFile(PID_FILE);
      if (pid && pid !== process.pid && pidAlive(pid)) return false;
      try { fs.unlinkSync(PID_FILE); } catch {}
    }
  }
  return false;
}
function releaseDaemonLock() {
  if (!daemonLockHeld) return;
  daemonLockHeld = false;
  try {
    if (readPidFile(PID_FILE) === process.pid) fs.unlinkSync(PID_FILE);
  } catch {}
}

// 与开机登录脚本 auto_login.js 共用 run.lock，避免两边同时认证。
function isRunLockHeld() {
  if (!fs.existsSync(RUN_LOCK_FILE)) return false;
  const pid = readPidFile(RUN_LOCK_FILE);
  return !!(pid && pid !== process.pid && pidAlive(pid));
}
function acquireRunLock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(RUN_LOCK_FILE, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') return false;
      const pid = readPidFile(RUN_LOCK_FILE);
      if (pid && pid !== process.pid && pidAlive(pid)) return false;
      try { fs.unlinkSync(RUN_LOCK_FILE); } catch {}
    }
  }
  return false;
}
function releaseRunLock() {
  try {
    if (readPidFile(RUN_LOCK_FILE) === process.pid) fs.unlinkSync(RUN_LOCK_FILE);
  } catch {}
}

// ---------- 状态文件（只存运行状态，不存任何账号密码） ----------
const isoNow = () => new Date().toISOString();
const state = {
  pid: process.pid,
  startedAt: isoNow(),
  lastCheckAt: null,
  lastStatusChangeAt: null,
  status: 'starting',
  statusText: '启动中',
  ssid: '',
  interface: '',
  ip: '',
  lastOnlineAt: null,
  lastAuthAttemptAt: null,
  lastAuthSuccessAt: null,
  lastAuthMethod: '',
  consecutiveAuthFailures: 0,
  nextAuthRetryAt: null,
  lastError: '',
  lastCheckVia: '',
  checks: 0,
};
let persistState = MODE === 'daemon';
let lastStateWriteAt = 0;

function writeState(force = false) {
  if (!persistState) return;
  const now = Date.now();
  const heartbeatMs = clampSec(MON.stateHeartbeatSec, 60, 10, 3600) * 1000;
  if (!force && now - lastStateWriteAt < heartbeatMs) return;
  lastStateWriteAt = now;
  state.pid = process.pid;
  const text = JSON.stringify(state, null, 2);
  const tmp = STATE_FILE + '.tmp';
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    try { fs.renameSync(tmp, STATE_FILE); } catch { fs.writeFileSync(STATE_FILE, text, 'utf8'); try { fs.unlinkSync(tmp); } catch {} }
  } catch {}
}

function shortStatusLabel(s) {
  return ({
    starting: '启动中',
    online: '在线',
    other_network: '其他网络',
    disconnected: 'WiFi 未连接',
    offline: '外网不可达',
    portal: '需要认证（等待中）',
    needs_auth: '需要认证（等待重试）',
    auth: '正在自动认证',
    stopped: '已停止',
  })[s] || s;
}

function setStatus(newStatus, text, extra = {}) {
  const changed = state.status !== newStatus || state.statusText !== text;
  if (changed) state.lastStatusChangeAt = isoNow();
  const prev = state.status;
  state.status = newStatus;
  state.statusText = text;
  for (const [k, v] of Object.entries(extra)) state[k] = v;
  state.lastCheckAt = isoNow();
  if (changed) {
    log(`[${shortStatusLabel(prev)} → ${shortStatusLabel(newStatus)}] ${text}`);
    writeState(true);
  } else {
    writeState(false);
  }
}

function touchCheck(extra = {}) {
  for (const [k, v] of Object.entries(extra)) state[k] = v;
  state.lastCheckAt = isoNow();
  writeState(false);
}

// ---------- 系统命令兼容（中文 Windows 的 GBK 输出） ----------
function decodeOutput(buf) {
  if (!buf) return '';
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf));
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch {}
  try { return new TextDecoder('gbk').decode(b); } catch { return b.toString('utf8'); }
}
function runCmd(cmd, args, timeoutMs = 12000) {
  try {
    const r = spawnSync(cmd, args, { timeout: timeoutMs, windowsHide: true });
    return { status: r.status, stdout: decodeOutput(r.stdout), stderr: decodeOutput(r.stderr), error: r.error ? r.error.message : '' };
  } catch (e) {
    return { status: -1, stdout: '', stderr: '', error: errText(e) };
  }
}

// ---------- 无线网卡 ----------
let cachedWlan = null;
let cachedWlanAt = 0;

function getIPv4ForInterface(preferredName) {
  const all = os.networkInterfaces();
  const usable = (addr) => addr && (addr.family === 'IPv4' || addr.family === 4) && !addr.internal && !String(addr.address).startsWith('169.254.');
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

function getWlanStatus() {
  const r = runCmd('netsh', ['wlan', 'show', 'interfaces'], 8000);
  const ifaces = core.parseNetshInterfaces(r.stdout);
  const connected = ifaces.find((i) => core.isConnectedState(i.state) && i.ssid) || null;
  const chosen = connected || ifaces.find((i) => i.name) || ifaces[0] || null;
  const ssid = connected ? String(connected.ssid || '') : '';
  const name = (chosen && chosen.name) || (connected && connected.name) || '';
  const target = !!(connected && ssid === SSID);
  const ip = target ? getIPv4ForInterface(name) : (connected ? getIPv4ForInterface(connected.name) : '');
  return {
    present: !!ifaces.length && !!(chosen && (chosen.name || chosen.state || chosen.description)),
    name,
    state: (chosen && chosen.state) || '',
    ssid: ssid || (chosen && chosen.ssid) || '',
    connected: !!connected,
    target,
    other: !!(connected && ssid !== SSID),
    ip,
    error: r.status === 0 ? '' : ((r.error || r.stderr || '').trim().slice(0, 140) || `netsh exit=${r.status}`),
  };
}

function getWlanCached(now) {
  const ttl = clampSec(MON.ssidRefreshSec, 60, 10, 600) * 1000;
  if (cachedWlan && now - cachedWlanAt < ttl) return cachedWlan;
  cachedWlan = getWlanStatus();
  cachedWlanAt = now;
  return cachedWlan;
}

function scanTargetVisible() {
  const r = runCmd('netsh', ['wlan', 'show', 'networks', 'mode=bssid'], 15000);
  const ssids = core.parseNetshSsids(r.stdout);
  return { visible: ssids.includes(SSID), count: ssids.length, ok: r.status === 0 };
}

async function connectAndWait(wlan, waitMs) {
  const args = ['wlan', 'connect', `name=${SSID}`, `ssid=${SSID}`];
  if (wlan && wlan.name) args.push(`interface=${wlan.name}`);
  const r = runCmd('netsh', args, 15000);
  if (r.status !== 0) {
    const msg = ((r.stderr || r.stdout || r.error || '').trim().split(/\r?\n/).filter(Boolean).pop() || `netsh exit=${r.status}`).slice(0, 160);
    return { ok: false, detail: msg, wlan: getWlanStatus() };
  }
  const started = Date.now();
  let targetSince = 0;
  let renewed = false;
  let last = getWlanStatus();
  while (Date.now() - started < waitMs) {
    last = getWlanStatus();
    if (last.target && last.ip) return { ok: true, wlan: last };
    if (last.target && !targetSince) targetSince = Date.now();
    if (last.target && targetSince && !renewed && Date.now() - targetSince > 8000) {
      renewed = true;
      runCmd('ipconfig.exe', ['/renew', last.name || 'WLAN'], 20000);
    }
    await sleep(1000);
  }
  return { ok: false, detail: last.target ? '已关联但未获取到 IPv4' : '等待关联超时', wlan: last };
}

// ---------- 轻量 HTTP（仅用 Node 内置 http，不加载 undici） ----------
function rawHttpGet(url, timeoutMs, maxBytes = 8192) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let req = null;
    let res = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { if (res && !res.complete) res.resume(); } catch {}
      try { if (req) req.destroy(); } catch {}
      resolve(result);
    };
    timer = setTimeout(() => finish({ kind: 'error', error: 'timeout' }), timeoutMs);
    try {
      req = http.get(url, {
        agent: false,
        headers: {
          'User-Agent': USER_AGENT,
          'Cache-Control': 'no-cache',
          'Pragma': 'no-cache',
          'Connection': 'close',
        },
      }, (response) => {
        res = response;
        const status = response.statusCode || 0;
        const headers = response.headers || {};
        if (status >= 300 && status < 400) {
          finish({ kind: 'response', status, headers, body: Buffer.alloc(0) });
          return;
        }
        const chunks = [];
        let total = 0;
        response.on('data', (chunk) => {
          total += chunk.length;
          if (total <= maxBytes) chunks.push(chunk);
          else finish({ kind: 'response', status, headers, body: Buffer.concat(chunks) });
        });
        response.on('end', () => finish({ kind: 'response', status, headers, body: Buffer.concat(chunks) }));
        response.on('error', (e) => finish({ kind: 'error', error: (e && (e.code || e.message)) || 'response error' }));
      });
      req.on('error', (e) => finish({ kind: 'error', error: (e && (e.code || e.message)) || 'request error' }));
    } catch (e) {
      finish({ kind: 'error', error: errText(e) });
    }
  });
}

async function probeOnce(def, timeoutMs) {
  const r = await rawHttpGet(def.url, timeoutMs);
  if (r.kind !== 'response') {
    return { name: def.name, state: 'error', detail: r.error || '请求失败', error: r.error || '请求失败' };
  }
  const c = core.classifyProbeResponse(def.name, r.status, r.headers, r.body);
  return { name: def.name, state: c.state, via: c.via, detail: c.detail, location: c.location, status: r.status };
}

async function probeInternet(timeoutMs) {
  const results = [];
  for (const def of core.INTERNET_PROBES) {
    const r = await probeOnce(def, timeoutMs);
    results.push(r);
    if (r.state === 'online') return { state: 'online', via: r.via, results };
  }
  const combined = core.combineProbeResults(results);
  combined.results = results;
  return combined;
}

async function checkPortalPage(timeoutMs) {
  const base = String(config.portalBaseUrl || PORTAL_BASE_FALLBACK).replace(/\/+$/, '');
  if (!base) return { reachable: false, detail: '未配置 portalBaseUrl' };
  const r = await rawHttpGet(base + LOGIN_PATH, timeoutMs, 4096);
  if (r.kind !== 'response') return { reachable: false, detail: r.error || '请求失败' };
  const text = r.body ? r.body.toString('utf8') : '';
  const ok = r.status === 200 && looksLikePortalPage(text);
  return { reachable: ok, detail: ok ? 'HTTP 200' : `HTTP ${r.status}` };
}

async function waitOnline(totalMs, timeoutMs) {
  const started = Date.now();
  let last = { state: 'offline', detail: '未检测' };
  while (true) {
    last = await probeInternet(timeoutMs);
    if (last.state === 'online') return last;
    const left = totalMs - (Date.now() - started);
    if (left <= 0) return last;
    await sleep(Math.min(1200, left));
  }
}

// ---------- 凭据与门户 ----------
let credCache = null;
let credMtime = 0;
function loadCredentials() {
  if (!fs.existsSync(CRED_FILE)) throw new Error('尚未保存门户登录凭据，请先运行设置凭据脚本');
  let st;
  try { st = fs.statSync(CRED_FILE); } catch { throw new Error('无法读取本机加密凭据文件'); }
  if (credCache && st.mtimeMs === credMtime) return credCache;
  const r = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', CRED_DECRYPT_SCRIPT,
  ], { timeout: 15000, windowsHide: true });
  if (r.status !== 0) throw new Error('读取本机加密凭据失败，请重新运行设置凭据脚本');
  const b64 = decodeOutput(r.stdout).replace(/\s+/g, '');
  if (!b64) throw new Error('读取本机加密凭据失败（无返回）');
  let obj;
  try { obj = JSON.parse(Buffer.from(b64, 'base64').toString('utf8')); } catch { throw new Error('本机加密凭据内容无效'); }
  if (!obj || !obj.username || !obj.password) throw new Error('本机凭据不完整，请重新运行设置凭据脚本');
  credCache = { username: String(obj.username), password: String(obj.password) };
  credMtime = st.mtimeMs;
  return credCache;
}

async function resolvePortal(wlan) {
  const ss = getSrun();
  const bases = [...new Set([config.portalBaseUrl, ...(config.portalFallbackBaseUrls || [])]
    .map((u) => String(u || '').replace(/\/+$/, '')).filter(Boolean))];
  let localIp = (wlan && wlan.target && wlan.ip) || '';
  if (!localIp) {
    const w = getWlanStatus();
    localIp = (w.target && w.ip) || '';
  }
  let lastErr = '';
  for (const base of bases) {
    const loginUrl = base + LOGIN_PATH;
    try {
      const r = await ss.fetchText(loginUrl, 6000);
      if (r.status !== 200) { lastErr = `HTTP ${r.status}`; continue; }
      if (!looksLikePortalPage(r.text)) { lastErr = '返回内容不符合 portalPagePattern'; continue; }
      const acidM = r.text.match(/\bacid\s*:\s*["']?(\d+)/i) || r.text.match(/\bac_id=(\d+)/i);
      const ipM = r.text.match(/\bip\s*:\s*["']([0-9a-fA-F:.]+)["']/i);
      const ip = localIp || (ipM ? ipM[1] : '');
      if (!ip && PORTAL_TYPE === 'srun') { lastErr = '无法确定当前 WLAN 的 IPv4 地址'; continue; }
      return { baseUrl: base, loginUrl, acid: acidM ? acidM[1] : '1', ip, portalIp: ipM ? ipM[1] : '' };
    } catch (e) {
      lastErr = errText(e);
    }
  }
  throw new Error(`无法访问认证门户（${lastErr || '连接失败'}）`);
}

// ---------- 提示与浏览器 ----------
function psSingleQuote(s) { return "'" + String(s).replace(/'/g, "''") + "'"; }
function notify(title, message) {
  if (NO_POPUP) return;
  try {
    const script = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.MessageBox]::Show(${psSingleQuote(message)}, ${psSingleQuote(title)}, [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Information) | Out-Null`;
    const b64 = Buffer.from(script, 'utf16le').toString('base64');
    const p = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', b64], {
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    p.unref();
  } catch {}
}

function openPortalInDefaultBrowser(url) {
  if (NO_POPUP) return;
  try {
    const b = require('./lib/browser');
    const edge = b.resolveEdgePath(config.browserPath);
    if (edge) {
      const p = spawn(edge, [url], { detached: true, stdio: 'ignore' });
      p.unref();
    } else {
      const p = spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
      p.unref();
    }
  } catch {}
}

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

async function runBrowserLogin({ visible, portal, cred, keepOpenOnCaptcha }) {
  const { loginViaBrowser, browserUiFromConfig } = require('./lib/browser');
  const profileDir = path.join(ROOT, 'browser-profile', `monitor-${Date.now()}-${Math.floor(Math.random() * 100000)}`);
  const timeoutMs = clampSec(MON.probeTimeoutMs, 3000, 1000, 8000);
  return await loginViaBrowser({
    edgePath: config.browserPath,
    profileDir,
    portalLoginUrl: portal.loginUrl,
    portalBaseUrl: portal.baseUrl,
    username: cred.username,
    password: cred.password,
    headless: !visible,
    keepBrowserOpen: false,
    keepOpenOnCaptcha,
    totalTimeoutMs: 45000,
    ...browserUiFromConfig(config),
    isOnline: async () => (await probeInternet(Math.min(timeoutMs, 2500))).state === 'online',
    log: (m) => log(m),
  });
}

// ---------- 自动认证 ----------
async function verifyOnlineAfterLogin(waitMs) {
  const timeoutMs = clampSec(MON.probeTimeoutMs, 3000, 1000, 5000);
  return await waitOnline(waitMs, timeoutMs);
}

// 返回 { ok, method, manual, skipped, error }
async function performAuth(trigger, wlan, options = {}) {
  if (!acquireRunLock()) {
    return { ok: false, skipped: true, error: '启动登录/其他认证任务正在运行' };
  }
  let portal = null;
  try {
    if (!options.skipPrecheck) {
      const pre = await probeInternet(clampSec(MON.probeTimeoutMs, 3000, 1000, 5000));
      if (pre.state === 'online') {
        log('自动认证前复查：网络已恢复在线，本次无需登录');
        return { ok: true, method: 'recheck-online', already: true };
      }
    }

    let cred;
    try {
      cred = loadCredentials();
    } catch (e) {
      return { ok: false, error: errText(e), credential: true };
    }

    state.lastAuthAttemptAt = isoNow();
    log(`检测到需要重新认证（${trigger}），开始自动认证${state.consecutiveAuthFailures ? `（此前连续失败 ${state.consecutiveAuthFailures} 次）` : ''}`);
    try {
      portal = await resolvePortal(wlan);
      log(`认证门户可访问：${portal.baseUrl}（ac_id=${portal.acid}，IP=${portal.ip}）`);
    } catch (e) {
      return { ok: false, error: errText(e) };
    }

    const apiTimeout = Math.max(8000, clampSec(MON.probeTimeoutMs, 3000, 1000, 6000) + 3000);
    let apiRes = null;
    let apiErr = '';
    if (PORTAL_TYPE === 'srun') {
      try {
        const ss = getSrun();
        apiRes = await ss.loginSrunPortal({
          portalBaseUrl: portal.baseUrl,
          acid: portal.acid,
          ip: portal.ip,
          username: cred.username,
          password: cred.password,
          timeoutMs: apiTimeout,
          loginPath: LOGIN_PATH,
          log: (m) => log(m),
        });
      } catch (e) {
        apiErr = errText(e);
        log('门户接口认证异常：' + apiErr);
      }
    }

    // 1) 接口直接成功：不启动浏览器，开销最小。
    if (apiRes && apiRes.ok) {
      log(apiRes.alreadyOnline ? '接口提示当前 IP 已在线，正在确认外网...' : '接口认证成功，正在确认外网...');
      const on = await verifyOnlineAfterLogin(10000);
      if (on.state === 'online') return { ok: true, method: apiRes.alreadyOnline ? 'api-already' : 'api' };
      log('接口返回成功，但外网探测未通过：' + (on.detail || '未知原因'));
    } else if (apiRes && !apiRes.needCaptcha) {
      log(`接口认证未成功：${apiRes.message}（ecode=${apiRes.ecode}）`);
    }

    // 2) 接口要求验证码：直接打开可见 Edge，填好账号密码等待人工输入验证码。
    if (apiRes && apiRes.needCaptcha) {
      log('门户要求图形验证码，打开可见 Edge 窗口...');
      const v = await runBrowserLogin({ visible: true, portal, cred, keepOpenOnCaptcha: true });
      if (v.status === 'success') {
        const on = await verifyOnlineAfterLogin(8000);
        if (on.state === 'online') return { ok: true, method: 'browser-captcha' };
        return { ok: false, error: '浏览器显示登录成功，但外网探测未通过' };
      }
      if (v.status === 'need_captcha') {
        return { ok: false, manual: true, error: '门户要求图形验证码，已在 Edge 中填好账号密码，请手动输入验证码并登录' };
      }
      return { ok: false, error: '可见 Edge 自动认证未成功：' + (v.error || '未知原因') };
    }

    if (PORTAL_TYPE === 'srun' && MON.useBrowserFallback === false) {
      return { ok: false, error: apiErr || (apiRes ? `${apiRes.message}（ecode=${apiRes.ecode}）` : '接口认证失败') };
    }

    // 3) 接口失败：用无窗口 Edge 打开认证网页自动填写并点击登录。
    log('无法通过门户接口完成认证，改用 Edge 浏览器自动登录...');
    const h = await runBrowserLogin({ visible: false, portal, cred, keepOpenOnCaptcha: false });
    if (h.status === 'success') {
      const on = await verifyOnlineAfterLogin(8000);
      if (on.state === 'online') return { ok: true, method: 'browser-headless' };
      log('无窗口 Edge 显示登录完成，但外网探测未通过');
    } else if (h.status === 'need_captcha') {
      log('认证网页要求图形验证码，切换到可见 Edge 窗口...');
      const v = await runBrowserLogin({ visible: true, portal, cred, keepOpenOnCaptcha: true });
      if (v.status === 'success') {
        const on = await verifyOnlineAfterLogin(8000);
        if (on.state === 'online') return { ok: true, method: 'browser-captcha' };
        return { ok: false, error: '浏览器显示登录成功，但外网探测未通过' };
      }
      if (v.status === 'need_captcha') {
        return { ok: false, manual: true, error: '门户要求图形验证码，已在 Edge 中填好账号密码，请手动输入验证码并登录' };
      }
      return { ok: false, error: '可见 Edge 自动认证未成功：' + (v.error || '未知原因') };
    } else {
      log('无窗口 Edge 自动认证未成功：' + (h.error || '未知原因'));
      // 4) 最后用可见 Edge 再尝试一次，方便观察门户页面或人工接手。
      log('改用可见 Edge 窗口再尝试一次...');
      const v = await runBrowserLogin({ visible: true, portal, cred, keepOpenOnCaptcha: true });
      if (v.status === 'success') {
        const on = await verifyOnlineAfterLogin(8000);
        if (on.state === 'online') return { ok: true, method: 'browser-visible' };
        return { ok: false, error: '浏览器显示登录成功，但外网探测未通过' };
      }
      if (v.status === 'need_captcha') {
        return { ok: false, manual: true, error: '门户要求图形验证码，已在 Edge 中填好账号密码，请手动输入验证码并登录' };
      }
      return { ok: false, error: 'Edge 自动认证未成功：' + (v.error || '未知原因') };
    }
  } finally {
    releaseRunLock();
  }
}

// ---------- 失败退避 ----------
let nextAllowedAuthAt = 0;
let nextReconnectAt = 0;
let lastHeartbeatLogAt = Date.now();
let lastCredNotifyAt = 0;
let lastReconnectLogKey = '';

function resetAuthFailures() {
  nextAllowedAuthAt = 0;
  if (state.consecutiveAuthFailures || state.nextAuthRetryAt) {
    state.consecutiveAuthFailures = 0;
    state.nextAuthRetryAt = null;
  }
}

function registerAuthFailure(message, minDelaySec = 0) {
  const attempt = Math.max(1, (Number(state.consecutiveAuthFailures) || 0) + 1);
  const base = clampSec(MON.authRetryBaseSec, 30, 5, 3600);
  const max = clampSec(MON.authRetryMaxSec, 900, base, 86400);
  const delaySec = Math.max(core.nextBackoffSec(attempt, base, max), Number(minDelaySec) || 0);
  nextAllowedAuthAt = Date.now() + delaySec * 1000;
  state.consecutiveAuthFailures = attempt;
  state.nextAuthRetryAt = new Date(nextAllowedAuthAt).toISOString();
  state.lastError = String(message || '认证失败').slice(0, 260);
  return delaySec;
}

function maybeHeartbeatLog() {
  const intervalMs = clampSec(MON.heartbeatLogMin, 60, 5, 1440) * 60 * 1000;
  const now = Date.now();
  if (now - lastHeartbeatLogAt < intervalMs) return;
  lastHeartbeatLogAt = now;
  log(`心跳：状态=${shortStatusLabel(state.status)}，SSID=${state.ssid || '-'}，IP=${state.ip || '-'}，外网检测=${state.lastCheckVia || '-'}`);
}

// ---------- 单次检查 ----------
function markOnline(wlan, via, method) {
  resetAuthFailures();
  cachedWlan = wlan;
  cachedWlanAt = Date.now();
  setStatus('online', `已连接 ${SSID} 且外网正常（检测：${via || method || 'online'}）`, {
    ssid: SSID,
    interface: (wlan && wlan.name) || state.interface || '',
    ip: (wlan && wlan.ip) || state.ip || '',
    lastOnlineAt: isoNow(),
    lastCheckVia: via || method || '',
    lastError: '',
  });
  lastHeartbeatLogAt = lastHeartbeatLogAt || Date.now();
  maybeHeartbeatLog();
}

async function checkOnce() {
  const now = Date.now();
  const probeTimeout = clampSec(MON.probeTimeoutMs, 3000, 800, 8000);
  let probe = await probeInternet(probeTimeout);

  // 外网正常：走最省资源的快路径，不调用 netsh（SSID 仅每 60 秒刷新一次）。
  if (probe.state === 'online') {
    const wlan = getWlanCached(Date.now());
    if (wlan.target) {
      markOnline(wlan, probe.via, 'probe');
    } else if (wlan.connected && wlan.other) {
      resetAuthFailures();
      setStatus('other_network', `外网正常，但当前连接的是其他网络：${wlan.ssid}（不自动切回）`, {
        ssid: wlan.ssid, interface: wlan.name, ip: wlan.ip, lastCheckVia: probe.via, lastError: '',
      });
    } else {
      resetAuthFailures();
      setStatus('other_network', `外网正常，但当前未连接 ${SSID}`, {
        ssid: wlan.ssid || '', interface: wlan.name || '', ip: wlan.ip || '', lastCheckVia: probe.via, lastError: '',
      });
    }
    return;
  }

  // 外网不通：实时刷新 WLAN 状态。
  let wlan = getWlanStatus();
  cachedWlan = wlan;
  cachedWlanAt = Date.now();

  if (!wlan.connected) {
    if (wlan.other) {
      resetAuthFailures();
      setStatus('other_network', `当前连接的是其他网络：${wlan.ssid}（不自动切回 ${SSID}）`, {
        ssid: wlan.ssid, interface: wlan.name, ip: wlan.ip, lastCheckVia: '', lastError: '',
      });
      return;
    }
    setStatus('disconnected', wlan.present ? `无线网卡未连接到 ${SSID}` : '未检测到无线网卡', {
      ssid: '', interface: wlan.name || '', ip: '', lastCheckVia: '',
      lastError: wlan.error || '',
    });
    if (MON.autoReconnect === false) return;
    if (Date.now() < nextReconnectAt) { touchCheck(); return; }
    const cooldownMs = clampSec(MON.reconnectCooldownSec, 25, 5, 600) * 1000;
    nextReconnectAt = Date.now() + cooldownMs;
    const scan = scanTargetVisible();
    if (!scan.visible) {
      const key = 'not-visible';
      if (lastReconnectLogKey !== key) {
        lastReconnectLogKey = key;
        log(`当前未连接且未扫描到 ${SSID}，等待网络恢复后重试`);
      }
      state.lastError = `未扫描到 ${SSID}`;
      state.lastCheckAt = isoNow();
      writeState(false);
      return;
    }
    log(`检测到 ${SSID} 未连接，正在尝试自动回连...`);
    const conn = await connectAndWait(wlan, clampSec(MON.reconnectWaitSec, 20, 5, 120) * 1000);
    if (!conn.ok) {
      log(`自动回连未成功：${conn.detail || '未知原因'}`);
      state.lastError = '自动回连未成功：' + (conn.detail || '未知原因');
      state.lastCheckAt = isoNow();
      writeState(false);
      return;
    }
    lastReconnectLogKey = '';
    wlan = conn.wlan;
    cachedWlan = wlan;
    cachedWlanAt = Date.now();
    log(`已重新连接 ${SSID}${wlan.ip ? '，IPv4=' + wlan.ip : ''}`);
    probe = await probeInternet(probeTimeout);
    if (probe.state === 'online') { markOnline(wlan, probe.via, 'reconnect'); return; }
  }

  if (wlan.connected && wlan.ssid && wlan.ssid !== SSID) {
    resetAuthFailures();
    setStatus('other_network', `当前连接的是其他网络：${wlan.ssid}（不自动切回 ${SSID}）`, {
      ssid: wlan.ssid, interface: wlan.name, ip: wlan.ip, lastCheckVia: '', lastError: '',
    });
    return;
  }

  if (!wlan.target) {
    setStatus('disconnected', `当前未连接到 ${SSID}`, {
      ssid: wlan.ssid || '', interface: wlan.name || '', ip: '', lastCheckVia: '', lastError: '',
    });
    return;
  }

  // 疑似门户拦截时再复查一次，避免瞬时抖动误触发登录。
  if (probe.state === 'portal') {
    await sleep(600);
    const again = await probeInternet(probeTimeout);
    if (again.state === 'online') { markOnline(wlan, again.via, 'probe-confirm'); return; }
    if (again.state === 'portal') probe = again;
  }

  let needsAuth = probe.state === 'portal';
  let reason = probe.detail || '认证门户拦截';
  if (!needsAuth) {
    const pp = await checkPortalPage(clampSec(MON.portalProbeTimeoutMs, 3500, 1000, 8000));
    if (pp.reachable) {
      needsAuth = true;
      reason = '外网不通，但认证门户可访问（会话可能已失效）';
    } else {
      setStatus('offline', `已连接 ${SSID}，但外网和认证门户均不可达`, {
        ssid: SSID, interface: wlan.name, ip: wlan.ip, lastCheckVia: '',
        lastError: `${probe.detail || '外网探测失败'}；门户：${pp.detail || '不可达'}`,
      });
      return;
    }
  }

  // 需要认证
  state.ssid = SSID;
  state.interface = wlan.name || state.interface;
  state.ip = wlan.ip || state.ip;
  state.lastCheckVia = '';
  if (isRunLockHeld()) {
    setStatus('portal', `检测到需要重新认证，但开机登录任务正在运行（${reason}），等待其完成`, { lastError: '' });
    return;
  }
  if (Date.now() < nextAllowedAuthAt) {
    const retryAt = state.nextAuthRetryAt ? timestampFromIso(state.nextAuthRetryAt) : '';
    setStatus('needs_auth', `检测到需要重新认证（${reason}），等待重试${retryAt ? '（最早 ' + retryAt + '）' : ''}`);
    return;
  }

  setStatus('auth', `检测到需要重新认证，正在自动认证（${reason}）`, { lastError: '' });
  const res = await performAuth(reason, wlan);
  if (res.ok) {
    resetAuthFailures();
    state.lastAuthSuccessAt = isoNow();
    state.lastAuthMethod = res.method || '';
    log(`自动认证成功（方式：${res.method || 'unknown'}）`);
    const after = res.already ? await probeInternet(probeTimeout) : await verifyOnlineAfterLogin(5000);
    if (after.state === 'online') { markOnline(getWlanStatus(), after.via, res.method); return; }
    const delay = registerAuthFailure('认证返回成功，但外网仍未恢复', 0);
    setStatus('needs_auth', `认证返回成功但外网仍未恢复，${delay} 秒后重试`);
    return;
  }
  if (res.skipped) {
    setStatus('portal', `检测到需要重新认证，但${res.error || '其他认证任务正在运行'}，等待其完成`);
    return;
  }

  const delay = registerAuthFailure(res.error || '认证失败', res.manual ? 300 : 0);
  if (res.manual) {
    log(`需要人工完成认证：${res.error}`);
    notify('WiFi 门户自动登录：需要完成认证', `${res.error}\n\n请在已打开的 Edge 窗口中完成登录；登录成功后监控会自动恢复在线状态。`);
  } else {
    log(`自动认证失败：${res.error || '未知原因'}；${delay} 秒后重试`);
    if (res.credential) {
      if (Date.now() - lastCredNotifyAt > 3600 * 1000) {
        lastCredNotifyAt = Date.now();
        notify('WiFi 门户自动登录：需要重新设置凭据', `${res.error}\n\n请重新运行设置凭据脚本保存账号密码。`);
      }
    } else {
      const base = String(config.portalBaseUrl || '').replace(/\/+$/, '');
      if (base) openPortalInDefaultBrowser(base + LOGIN_PATH);
      notify('WiFi 门户自动登录：自动认证未成功', `${res.error || '自动认证失败'}\n\n已打开认证页面，可手动登录；监控会在 ${delay} 秒后重试。`);
    }
  }
  setStatus('needs_auth', `自动认证未成功（${res.error || '未知原因'}），将在 ${delay} 秒后重试`, {
    ssid: SSID, interface: wlan.name || state.interface, ip: wlan.ip || state.ip, lastError: res.error || '',
  });
}

function timestampFromIso(iso) {
  try {
    return new Date(iso).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch { return ''; }
}

// ---------- 命令行模式 ----------
function cmdStatus() {
  let st = null;
  try { st = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch {}
  const pid = st && st.pid ? Number(st.pid) : readPidFile(PID_FILE);
  const alive = !!(pid && pidAlive(pid));
  console.log('===== WiFi 门户后台监控状态 =====');
  console.log(`监控进程：${alive ? '运行中' : '未运行'}${pid ? `（PID ${pid}）` : ''}`);
  if (!st) {
    console.log('暂无状态记录（监控可能尚未启动）。');
    return alive ? 0 : 1;
  }
  console.log(`当前状态：${shortStatusLabel(st.status)} —— ${st.statusText || ''}`);
  console.log(`无线网络：${st.ssid || '-'}${st.interface ? '（' + st.interface + '）' : ''}${st.ip ? '，IPv4 ' + st.ip : ''}`);
  console.log(`最近检查：${formatLocal(st.lastCheckAt)}`);
  console.log(`最近在线：${formatLocal(st.lastOnlineAt)}`);
  console.log(`最近认证：${formatLocal(st.lastAuthAttemptAt)}${st.lastAuthMethod ? '（成功方式：' + st.lastAuthMethod + '）' : ''}`);
  if (st.consecutiveAuthFailures) console.log(`连续认证失败：${st.consecutiveAuthFailures} 次，下次重试：${formatLocal(st.nextAuthRetryAt)}`);
  if (st.lastError) console.log(`最近错误：${st.lastError}`);
  console.log(`日志文件：${LOG_FILE}`);
  return alive ? 0 : 1;
}
function formatLocal(iso) {
  if (!iso) return '-';
  try {
    return new Date(iso).toLocaleString('sv-SE', { hour12: false });
  } catch { return String(iso); }
}

async function cmdDryRun() {
  const timeout = clampSec(MON.probeTimeoutMs, 3000, 800, 8000);
  console.log('===== 监控单次诊断（dry-run，不登录、不回连、不写状态）=====');
  const probe = await probeInternet(timeout);
  console.log(`1. 外网探测：${probe.state}${probe.via ? '（' + probe.via + '）' : ''}${probe.detail ? ' —— ' + probe.detail : ''}`);
  const wlan = getWlanStatus();
  cachedWlan = wlan; cachedWlanAt = Date.now();
  console.log(`2. 无线状态：${wlan.present ? (wlan.connected ? wlan.ssid : '未连接') : '未检测到无线网卡'}${wlan.name ? '（' + wlan.name + '）' : ''}${wlan.ip ? '，IPv4 ' + wlan.ip : ''}`);
  if (wlan.target) console.log(`3. 目标网络：已连接 ${SSID}${wlan.ip ? '，IPv4 ' + wlan.ip : '（尚未获取 IP）'}`);
  else if (wlan.other) console.log(`3. 目标网络：当前连接的是其他网络 ${wlan.ssid}，不会自动切回`);
  else console.log(`3. 目标网络：未连接（${SSID}）`);
  let portalCheck = null;
  if (probe.state !== 'online' && wlan.target) {
    portalCheck = await checkPortalPage(clampSec(MON.portalProbeTimeoutMs, 3500, 1000, 8000));
    console.log(`4. 认证门户：${portalCheck.reachable ? '可访问（' + portalCheck.detail + '）' : '不可达（' + portalCheck.detail + '）'}`);
  }
  if (probe.state === 'online' && wlan.target) console.log('结论：网络正常，无需处理。');
  else if (probe.state === 'online' && wlan.other) console.log('结论：当前使用其他网络，正式监控不会干预。');
  else if (wlan.target && (probe.state === 'portal' || (portalCheck && portalCheck.reachable))) console.log('结论：需要重新认证（正式监控会自动处理）。');
  else if (wlan.target) console.log('结论：已连接目标网络，但外网和认证门户都不可达（可能是上游网络故障，正式监控会继续观察）。');
  else if (wlan.other) console.log('结论：当前使用其他网络，正式监控不会干预。');
  else if (!wlan.connected) console.log('结论：未连接目标网络（正式监控会在扫描到信号时尝试回连）。');
  else console.log('结论：未连接目标网络。');
  return 0;
}

let stopping = false;
let loopTimer = null;
function cleanup() {
  releaseRunLock();
  releaseDaemonLock();
}

function scheduleLoop(delayMs) {
  if (stopping) return;
  if (loopTimer) clearTimeout(loopTimer);
  loopTimer = setTimeout(runCycle, Math.max(800, delayMs));
}

async function runCycle() {
  if (stopping) return;
  const started = Date.now();
  state.checks = (Number(state.checks) || 0) + 1;
  try {
    await checkOnce();
  } catch (e) {
    const msg = errText(e);
    state.lastError = msg;
    state.lastCheckAt = isoNow();
    log('检查周期异常：' + msg);
    writeState(false);
  }
  const intervalMs = clampSec(MON.checkIntervalSec, 10, 3, 300) * 1000;
  scheduleLoop(intervalMs - (Date.now() - started));
}

async function cmdDaemon() {
  if (!acquireDaemonLock()) {
    console.log('后台监控已经在运行，本次启动跳过。');
    process.exit(0);
  }
  process.title = 'wifi-portal-monitor';
  rotateLogIfNeeded();
  cleanupOldBrowserProfiles();
  log(`===== 监控启动（PID ${process.pid}，每 ${clampSec(MON.checkIntervalSec, 10, 3, 300)} 秒检查一次）=====`);
  state.startedAt = isoNow();
  lastHeartbeatLogAt = Date.now();
  writeState(true);

  const onStop = (sig) => {
    if (stopping) return;
    stopping = true;
    if (loopTimer) clearTimeout(loopTimer);
    log(`收到 ${sig}，监控停止。`);
    try { state.status = 'stopped'; state.statusText = '已停止'; state.lastCheckAt = isoNow(); writeState(true); } catch {}
    cleanup();
    process.exit(0);
  };
  process.on('SIGINT', () => onStop('SIGINT'));
  process.on('SIGTERM', () => onStop('SIGTERM'));
  process.on('SIGHUP', () => onStop('SIGHUP'));
  process.on('exit', cleanup);
  process.on('uncaughtException', (e) => {
    try { log('监控发生未捕获异常：' + errText(e)); } catch {}
    cleanup();
    process.exit(1);
  });
  process.on('unhandledRejection', (e) => {
    try { log('监控发生未处理异步异常：' + errText(e)); } catch {}
  });

  scheduleLoop(200);
}

async function cmdAuthOnce() {
  rotateLogIfNeeded();
  cleanupOldBrowserProfiles();
  const trigger = TRIGGER || '后台监控触发';
  persistState = false;
  let res;
  try {
    res = await performAuth(trigger, getWlanStatus());
  } catch (e) {
    res = { ok: false, error: errText(e) };
  }
  if (res.ok) {
    log(`自动认证成功（方式：${res.method || 'unknown'}）`);
  } else if (res.skipped) {
    log(`自动认证暂缓：${res.error || '其他认证任务正在运行'}`);
  } else if (res.manual) {
    log(`需要人工完成认证：${res.error}`);
    notify('WiFi 门户自动登录：需要完成认证', `${res.error}\n\n请在已打开的 Edge 窗口中完成登录；登录成功后监控会自动恢复在线状态。`);
  } else if (res.credential) {
    log(`自动认证失败：${res.error}`);
  } else {
    log(`自动认证失败：${res.error || '未知原因'}`);
    const base = String(config.portalBaseUrl || '').replace(/\/+$/, '');
    if (base) openPortalInDefaultBrowser(base + LOGIN_PATH);
    notify('WiFi 门户自动登录：自动认证未成功', `${res.error || '自动认证失败'}\n\n已打开认证页面，可手动登录；后台监控稍后会自动重试。`);
  }
  try { process.stdout.write('\nAUTH_RESULT=' + JSON.stringify(res) + '\n'); } catch {}
  return res.ok ? 0 : (res.skipped ? 4 : (res.manual ? 3 : 2));
}

async function cmdOnce() {
  rotateLogIfNeeded();
  log('===== 单次检查开始（--once）=====');
  persistState = false;
  process.on('exit', cleanup);
  try {
    await checkOnce();
  } finally {
    cleanup();
  }
  return 0;
}

async function main() {
  let code = 0;
  try {
    if (MODE === 'status') code = cmdStatus();
    else if (MODE === 'dry-run') code = await cmdDryRun();
    else if (MODE === 'once') code = await cmdOnce();
    else if (MODE === 'auth-once') code = await cmdAuthOnce();
    else await cmdDaemon();
  } catch (e) {
    console.error('监控启动失败：' + errText(e));
    try { log('监控启动失败：' + errText(e)); } catch {}
    cleanup();
    code = 1;
  }
  if (MODE !== 'daemon') process.exit(code);
}

module.exports = {
  _test: {
    state,
    checkOnce,
    performAuth,
    probeInternet,
    getWlanStatus,
    resolvePortal,
    setPersist(value) { persistState = !!value; },
  },
};

if (require.main === module) main();