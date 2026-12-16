'use strict';
// 后台监控用到的纯函数（不做 I/O，便于单元测试）。

const INTERNET_PROBES = [
  {
    name: 'miui-204',
    url: 'http://connect.rom.miui.com/generate_204',
    description: 'MIUI 204 检测',
  },
  {
    name: 'msft',
    url: 'http://www.msftconnecttest.com/connecttest.txt',
    description: '微软 NCSI 检测',
  },
];

function summarizeLocation(location) {
  const raw = String(location || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    return (u.host + u.pathname).slice(0, 100);
  } catch {
    return raw.slice(0, 100);
  }
}

/**
 * 判定一次 HTTP 探测的结果。
 * 返回 state: 'online' | 'portal' | 'error'
 */
function classifyProbeResponse(probeName, statusCode, headers, body) {
  const status = Number(statusCode) || 0;
  const h = headers || {};
  const location = h.location || h.Location || '';
  const text = Buffer.isBuffer(body) ? body.toString('utf8') : String(body || '');
  const trimmed = text.trim();

  // 只有拿到预期内容才算真正在线，避免被“统一返回 200 的认证页”骗过。
  if (probeName === 'miui-204') {
    if (status === 204 && trimmed.length === 0) {
      return { state: 'online', via: 'miui-204' };
    }
  }
  if (probeName === 'msft') {
    if (status === 200 && /^Microsoft Connect Test$/i.test(trimmed)) {
      return { state: 'online', via: 'msft' };
    }
  }

  // 302/307 跳转、511 要求认证：典型的需要登录门户。
  if (status >= 300 && status < 400) {
    const loc = summarizeLocation(location);
    return { state: 'portal', detail: `HTTP ${status}${loc ? '，跳转到 ' + loc : ''}`, location: String(location || '') };
  }
  if (status === 511) {
    return { state: 'portal', detail: 'HTTP 511（需要门户认证）' };
  }

  // 预期是 204/纯文本，却拿到了 200 的 HTML 或其他内容，也是被门户拦截的特征。
  if (status >= 200 && status < 300) {
    const looksHtml = /<html|<!doctype|<script|<meta/i.test(trimmed);
    return { state: 'portal', detail: `HTTP ${status} 返回了非预期${looksHtml ? '网页' : '内容'}（可能被认证门户拦截）` };
  }

  if ((status === 401 || status === 403 || status === 407 || status === 404) &&
      /<html|srun|portal|认证|登录/i.test(trimmed)) {
    return { state: 'portal', detail: `HTTP ${status} 返回了认证页面` };
  }

  return { state: 'error', detail: status ? `HTTP ${status}` : '无 HTTP 响应' };
}

/** 汇总两个探测点的结果：任一在线即在线；否则有门户特征即需认证；否则离线/异常。 */
function combineProbeResults(results) {
  const list = Array.isArray(results) ? results : [];
  const online = list.find((r) => r && r.state === 'online');
  if (online) return { state: 'online', via: online.via, results: list };
  const portal = list.find((r) => r && r.state === 'portal');
  if (portal) {
    return {
      state: 'portal',
      detail: portal.detail || '检测到认证门户',
      location: portal.location || '',
      results: list,
    };
  }
  const detail = list.map((r) => `${r.name || '探测'}: ${r.detail || r.error || '失败'}`).join('；') || '探测失败';
  return { state: 'offline', detail, results: list };
}

function isConnectedState(state) {
  const s = String(state || '').trim().toLowerCase();
  return s === 'connected' || s === '已连接' || s === '已連接';
}

/** 解析 `netsh wlan show interfaces`（兼容中英文系统）。 */
function parseNetshInterfaces(text) {
  const list = [];
  let cur = {};
  const push = () => {
    if (cur.name || cur.state || cur.description || cur.ssid) list.push(cur);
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
  // 只保留像无线接口的块（有 name 或 state）。
  return list.filter((i) => i && (i.name || i.state));
}

/** 解析 `netsh wlan show networks mode=bssid` 中的 SSID 列表。 */
function parseNetshSsids(text) {
  const ssids = [];
  const seen = new Set();
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^\s*SSID\s+\d+\s*[:：]\s*(.*?)\s*$/i);
    if (m && m[1] && !seen.has(m[1])) {
      seen.add(m[1]);
      ssids.push(m[1]);
    }
  }
  return ssids;
}

/** 第 attempt 次失败后的等待秒数：base * 2^(attempt-1)，上限 max。 */
function nextBackoffSec(attempt, baseSec, maxSec) {
  const a = Math.max(1, Number(attempt) || 1);
  const base = Math.max(1, Number(baseSec) || 30);
  const max = Math.max(base, Number(maxSec) || 900);
  return Math.min(max, base * (2 ** Math.min(20, a - 1)));
}

module.exports = {
  INTERNET_PROBES,
  summarizeLocation,
  classifyProbeResponse,
  combineProbeResults,
  isConnectedState,
  parseNetshInterfaces,
  parseNetshSsids,
  nextBackoffSec,
};