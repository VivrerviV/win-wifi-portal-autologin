'use strict';
// 深澜（Srun）门户登录接口实现，纯本地计算，不依赖第三方服务。
const crypto = require('crypto');

const DEFAULT_LOGIN_PATH = '/srun_portal_pc?ac_id=1&theme=pro';

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
  'Accept': '*/*',
};

function md5Hex(text) {
  return crypto.createHash('md5').update(String(text), 'utf8').digest('hex');
}

function sha1Hex(text) {
  return crypto.createHash('sha1').update(String(text), 'utf8').digest('hex');
}

function hmacMd5Hex(key, message) {
  return crypto.createHmac('md5', Buffer.from(String(key), 'utf8')).update(String(message), 'utf8').digest('hex');
}

// 深澜门户的 {SRBX1} 用户信息编码（与门户 Portal.js 中的 xEncode 一致）。
const XR_B64 = 'LVoJPiCN2R8G90yg+hmFHuacZ1OWMnrsSTXkYpUq/3dlbfKwv6xztjI7DeBE45QA';

function customBase64(buf) {
  let out = '';
  for (let i = 0; i < buf.length; i += 3) {
    const b0 = buf[i];
    const b1 = i + 1 < buf.length ? buf[i + 1] : 0;
    const b2 = i + 2 < buf.length ? buf[i + 2] : 0;
    out += XR_B64[b0 >> 2];
    out += XR_B64[((b0 & 3) << 4) | (b1 >> 4)];
    out += i + 1 < buf.length ? XR_B64[((b1 & 15) << 2) | (b2 >> 6)] : '=';
    out += i + 2 < buf.length ? XR_B64[b2 & 63] : '=';
  }
  return out;
}

function xEncode(str, key) {
  if (str === '') return '';
  function s(a, includeLength) {
    const c = a.length;
    const v = [];
    for (let i = 0; i < c; i += 4) {
      v[i >> 2] = (a.charCodeAt(i) || 0)
        | ((a.charCodeAt(i + 1) || 0) << 8)
        | ((a.charCodeAt(i + 2) || 0) << 16)
        | ((a.charCodeAt(i + 3) || 0) << 24);
    }
    if (includeLength) v[v.length] = c;
    return v;
  }
  function l(a, includeLength) {
    const d = a.length;
    let c = (d - 1) << 2;
    if (includeLength) {
      const m = a[d - 1];
      if (m < c - 3 || m > c) return null;
      c = m;
    }
    const chars = [];
    for (let i = 0; i < d; i++) {
      chars.push(String.fromCharCode(
        a[i] & 0xff,
        (a[i] >>> 8) & 0xff,
        (a[i] >>> 16) & 0xff,
        (a[i] >>> 24) & 0xff
      ));
    }
    return includeLength ? chars.join('').substring(0, c) : chars.join('');
  }

  const v = s(str, true);
  const k = s(key, false);
  if (k.length < 4) k.length = 4;
  const n = v.length - 1;
  let z = v[n];
  let y = v[0];
  const c = 0x86014019 | 0x183639A0;
  let m;
  let e;
  let p;
  let q = Math.floor(6 + 52 / (n + 1));
  let d = 0;
  while (q-- > 0) {
    d = (d + c) & (0x8CE0D9BF | 0x731F2640);
    e = (d >>> 2) & 3;
    for (p = 0; p < n; p++) {
      y = v[p + 1];
      m = (((z >>> 5) ^ (y << 2)) + ((y >>> 3) ^ (z << 4) ^ (d ^ y))) + (k[(p & 3) ^ e] ^ z);
      m = (m & 0xffffffff) | 0;
      z = (v[p] = (v[p] + m) | 0);
    }
    y = v[0];
    m = (((z >>> 5) ^ (y << 2)) + ((y >>> 3) ^ (z << 4) ^ (d ^ y))) + (k[(p & 3) ^ e] ^ z);
    m = (m & 0xffffffff) | 0;
    z = (v[n] = (v[n] + m) | 0);
  }
  return l(v, false);
}

function encodeInfo(info, token) {
  const json = JSON.stringify(info);
  const encoded = xEncode(json, token);
  return '{SRBX1}' + customBase64(Buffer.from(encoded, 'latin1'));
}

function parseJsonLoose(text) {
  const raw = String(text || '').trim();
  try { return JSON.parse(raw); } catch {}
  const a = raw.indexOf('(');
  const b = raw.lastIndexOf(')');
  if (a >= 0 && b > a) {
    const inner = raw.slice(a + 1, b);
    try { return JSON.parse(inner); } catch {}
  }
  throw new Error('无法解析门户返回内容');
}

async function fetchText(url, timeoutMs = 8000, extraHeaders = {}) {
  const res = await fetch(url, {
    redirect: 'manual',
    headers: { ...HEADERS, ...extraHeaders },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text };
}

async function getChallenge(baseUrl, username, ip, timeoutMs = 8000, loginPath = DEFAULT_LOGIN_PATH) {
  const cb = 'jQuery' + Date.now() + '_' + Math.floor(Math.random() * 1000000);
  const qs = new URLSearchParams({
    callback: cb,
    username,
    ip,
    _: String(Date.now()),
  });
  const r = await fetchText(`${baseUrl}/cgi-bin/get_challenge?${qs.toString()}`, timeoutMs, {
    Referer: `${baseUrl}${loginPath}`,
  });
  if (r.status !== 200) throw new Error(`获取登录令牌失败（HTTP ${r.status}）`);
  const obj = parseJsonLoose(r.text);
  if (!obj || !obj.challenge) throw new Error('获取登录令牌失败：门户未返回 challenge');
  return obj;
}

async function checkCaptchaRequired(baseUrl, username, ip, timeoutMs = 6000, loginPath = DEFAULT_LOGIN_PATH) {
  try {
    const qs = new URLSearchParams({ user_name: username, ip });
    const r = await fetchText(`${baseUrl}/v2/srun_portal_captcha_image_info?${qs.toString()}`, timeoutMs, {
      Referer: `${baseUrl}${loginPath}`,
    });
    if (r.status !== 200) return false;
    const obj = parseJsonLoose(r.text);
    return !!(obj && obj.code === 0 && String(obj.data) === '1');
  } catch {
    return false;
  }
}

async function loginSrunPortal(opts) {
  const {
    portalBaseUrl,
    acid = '1',
    ip,
    username,
    password,
    timeoutMs = 10000,
    loginPath = DEFAULT_LOGIN_PATH,
    log = () => {},
  } = opts;

  if (!ip) throw new Error('缺少本机 IP，无法登录门户');

  if (await checkCaptchaRequired(portalBaseUrl, username, ip, 6000, loginPath)) {
    return { ok: false, needCaptcha: true, message: '门户要求输入图形验证码' };
  }

  const ch = await getChallenge(portalBaseUrl, username, ip, timeoutMs, loginPath);
  const token = ch.challenge;
  const useIp = ch.client_ip || ip;
  const hmd5 = hmacMd5Hex(token, password);
  const info = encodeInfo({
    username,
    password,
    ip: useIp,
    acid: String(acid),
    enc_ver: 'srun_bx1',
  }, token);

  const n = '200';
  const type = '1';
  const chkStr = token + username + token + hmd5 + token + acid + token + useIp + token + n + token + type + token + info;
  const chksum = sha1Hex(chkStr);
  const cb = 'jQuery' + Date.now() + '_' + Math.floor(Math.random() * 1000000);
  const params = new URLSearchParams({
    callback: cb,
    action: 'login',
    username,
    password: '{MD5}' + hmd5,
    os: 'Windows',
    name: 'Windows',
    nas_ip: '',
    double_stack: '0',
    chksum,
    info,
    ac_id: String(acid),
    ip: useIp,
    n,
    type,
    captchaId: '',
    captchaVal: '',
    ap_id: '',
    ap_ip: '',
    mac: '',
  });

  const r = await fetchText(`${portalBaseUrl}/cgi-bin/srun_portal?${params.toString()}`, timeoutMs, {
    Referer: `${portalBaseUrl}${loginPath}`,
  });
  if (r.status !== 200) throw new Error(`门户登录接口返回 HTTP ${r.status}`);
  let res;
  try { res = parseJsonLoose(r.text); } catch {
    throw new Error('门户登录接口返回了无法解析的内容');
  }

  const ecode = Number(res.ecode);
  const err = String(res.error || '');
  const sucMsg = String(res.suc_msg || '');
  const errMsg = String(res.error_msg || '');
  const ok = ecode === 0 && (err === '' || err === 'ok' || err === 'ok_error');
  const alreadyOnline = sucMsg === 'ip_already_online_error' || /already online/i.test(errMsg);
  const needCaptcha = /captcha|验证码/i.test(sucMsg + ' ' + errMsg + ' ' + err);
  const message = errMsg || sucMsg || err || '未知返回';

  // 只记录状态字段，绝不记录 access_token、密码或加密信息。
  log(`门户登录返回：ecode=${Number.isFinite(ecode) ? ecode : '?'} error=${err || '-'} suc_msg=${sucMsg || '-'}`);

  return { ok, alreadyOnline, needCaptcha, ecode, error: err, sucMsg, errorMsg: errMsg, message };
}

module.exports = {
  DEFAULT_LOGIN_PATH,
  md5Hex,
  sha1Hex,
  hmacMd5Hex,
  encodeInfo,
  xEncode,
  customBase64,
  parseJsonLoose,
  fetchText,
  checkCaptchaRequired,
  loginSrunPortal,
};