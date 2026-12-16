#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
WiFi 认证门户轻量后台监控（Python 标准库，常驻内存约 15~20 MB）
- 默认每 10 秒做一次 HTTP 外网探测；在线时不调用 netsh，也不启动浏览器
- 探测到认证门户 / 会话失效时，按需调用 Node 认证模块（门户接口或 Edge 自动登录）
- WiFi 断开且未连接其他网络时，自动回连目标 WiFi
- 单实例运行，仅在状态变化时写日志
"""
import atexit
import ctypes
import http.client
import json
import os
import re
import signal
import socket
import subprocess
import sys
import time
from datetime import datetime, timezone
from urllib.parse import urlsplit

ROOT = os.path.dirname(os.path.abspath(__file__))
LOG_DIR = os.path.join(ROOT, "logs")
LOG_FILE = os.path.join(LOG_DIR, "monitor.log")
STATE_FILE = os.path.join(ROOT, "monitor_state.json")
PID_FILE = os.path.join(ROOT, "monitor.pid")
RUN_LOCK_FILE = os.path.join(ROOT, "run.lock")

ARGS = set(sys.argv[1:])
MODE = "status" if "--status" in ARGS else "dry-run" if "--dry-run" in ARGS else "once" if "--once" in ARGS else "daemon"

try:
    CONFIG_FILE = os.path.abspath(os.environ.get("WIFI_PORTAL_CONFIG") or os.path.join(ROOT, "config.json"))
    with open(CONFIG_FILE, "r", encoding="utf-8") as _f:
        CONFIG = json.load(_f)
except Exception as _e:
    sys.stderr.write("读取 config.json 失败：%s\n" % _e)
    sys.exit(2)

SSID = str(CONFIG.get("ssid") or "").strip()
if not SSID or not str(CONFIG.get("portalBaseUrl") or "").strip():
    sys.stderr.write("config.json 缺少必填项：ssid 和 portalBaseUrl 不能为空。\n")
    sys.exit(2)
PORTAL_TYPE = str(CONFIG.get("portalType") or "srun").lower()
LOGIN_PATH = str(CONFIG.get("portalLoginPath") or ("/srun_portal_pc?ac_id=1&theme=pro" if PORTAL_TYPE == "srun" else "/"))
PORTAL_PAGE_PATTERN = str(CONFIG.get("portalPagePattern") or "").strip()
_PORTAL_PAGE_REGEX = None
if PORTAL_PAGE_PATTERN:
    try:
        _PORTAL_PAGE_REGEX = re.compile(PORTAL_PAGE_PATTERN, re.I)
    except re.error as _e:
        sys.stderr.write("config.json 中的 portalPagePattern 不是有效的正则表达式：%s\n" % _e)
        sys.exit(2)


def looks_like_portal_page(text):
    raw = str(text or "")
    if _PORTAL_PAGE_REGEX is not None:
        return bool(_PORTAL_PAGE_REGEX.search(raw))
    return bool(raw.strip())
_MON_DEFAULTS = {
    "checkIntervalSec": 10,
    "probeTimeoutMs": 3000,
    "portalProbeTimeoutMs": 3500,
    "ssidRefreshSec": 60,
    "reconnectCooldownSec": 25,
    "reconnectWaitSec": 20,
    "authRetryBaseSec": 30,
    "authRetryMaxSec": 900,
    "stateHeartbeatSec": 60,
    "heartbeatLogMin": 60,
    "autoReconnect": True,
    "useBrowserFallback": True,
}
MON = dict(_MON_DEFAULTS)
MON.update(CONFIG.get("monitor") or {})

USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0"
CREATE_NO_WINDOW = 0x08000000
INTERNET_PROBES = [
    {"name": "miui-204", "url": "http://connect.rom.miui.com/generate_204"},
    {"name": "msft", "url": "http://www.msftconnecttest.com/connecttest.txt"},
]
LOG_MAX_BYTES = 1024 * 1024


def clamp_sec(value, default, lo, hi):
    try:
        n = float(value)
    except Exception:
        n = float(default)
    if n != n:
        n = float(default)
    return min(float(hi), max(float(lo), n))


# ---------- 时间 / 日志 ----------
def local_ts():
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def iso_now():
    return iso_from_epoch(time.time())


def iso_from_epoch(ts):
    dt = datetime.fromtimestamp(ts, timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + ("%03dZ" % (dt.microsecond // 1000))


def format_local(iso):
    if not iso:
        return "-"
    try:
        return datetime.fromisoformat(str(iso).replace("Z", "+00:00")).astimezone().strftime("%Y-%m-%d %H:%M:%S")
    except Exception:
        return str(iso)


def time_only_local(iso):
    if not iso:
        return ""
    try:
        return datetime.fromisoformat(str(iso).replace("Z", "+00:00")).astimezone().strftime("%H:%M:%S")
    except Exception:
        return ""


def rotate_log_if_needed():
    try:
        if os.path.getsize(LOG_FILE) > LOG_MAX_BYTES:
            old = LOG_FILE + ".old"
            try:
                os.remove(old)
            except OSError:
                pass
            try:
                os.replace(LOG_FILE, old)
            except OSError:
                pass
    except OSError:
        pass


def log(message):
    line = "[%s] %s" % (local_ts(), message)
    try:
        if sys.stdout is not None:
            print(line, flush=True)
    except Exception:
        pass
    try:
        os.makedirs(LOG_DIR, exist_ok=True)
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass


# ---------- 进程存活 / 文件锁 ----------
if os.name == "nt":
    _k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _k32.OpenProcess.argtypes = [ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong]
    _k32.OpenProcess.restype = ctypes.c_void_p
    _k32.GetExitCodeProcess.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_ulong)]
    _k32.GetExitCodeProcess.restype = ctypes.c_int
    _k32.CloseHandle.argtypes = [ctypes.c_void_p]
    _k32.CloseHandle.restype = ctypes.c_int


def pid_alive(pid):
    try:
        pid = int(pid)
    except Exception:
        return False
    if pid <= 0:
        return False
    if os.name != "nt":
        try:
            os.kill(pid, 0)
            return True
        except OSError:
            return False
    h = _k32.OpenProcess(0x1000, 0, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not h:
        return ctypes.get_last_error() == 5  # 拒绝访问说明进程存在
    try:
        code = ctypes.c_ulong()
        if _k32.GetExitCodeProcess(h, ctypes.byref(code)):
            return code.value == 259  # STILL_ACTIVE
        return False
    finally:
        _k32.CloseHandle(h)


def read_pid_file(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return int(f.read().strip().splitlines()[0])
    except Exception:
        return 0


_daemon_lock_held = False


def acquire_daemon_lock():
    global _daemon_lock_held
    for _ in range(2):
        try:
            fd = os.open(PID_FILE, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            os.write(fd, ("%d\n%d\n" % (os.getpid(), int(time.time() * 1000))).encode("ascii"))
            os.close(fd)
            _daemon_lock_held = True
            return True
        except FileExistsError:
            pid = read_pid_file(PID_FILE)
            if pid and pid != os.getpid() and pid_alive(pid):
                return False
            try:
                os.remove(PID_FILE)
            except OSError:
                pass
        except OSError:
            return False
    return False


def release_daemon_lock():
    global _daemon_lock_held
    if not _daemon_lock_held:
        return
    _daemon_lock_held = False
    try:
        if read_pid_file(PID_FILE) == os.getpid():
            os.remove(PID_FILE)
    except OSError:
        pass


def is_run_lock_held():
    if not os.path.exists(RUN_LOCK_FILE):
        return False
    pid = read_pid_file(RUN_LOCK_FILE)
    return bool(pid and pid != os.getpid() and pid_alive(pid))


# ---------- 状态文件 ----------
state = {
    "pid": os.getpid(),
    "startedAt": iso_now(),
    "lastCheckAt": None,
    "lastStatusChangeAt": None,
    "status": "starting",
    "statusText": "启动中",
    "ssid": "",
    "interface": "",
    "ip": "",
    "lastOnlineAt": None,
    "lastAuthAttemptAt": None,
    "lastAuthSuccessAt": None,
    "lastAuthMethod": "",
    "consecutiveAuthFailures": 0,
    "nextAuthRetryAt": None,
    "lastError": "",
    "lastCheckVia": "",
    "checks": 0,
}
persist_state = MODE == "daemon"
last_state_write_at = 0.0


def write_state(force=False):
    global last_state_write_at
    if not persist_state:
        return
    now = time.time()
    heartbeat = clamp_sec(MON.get("stateHeartbeatSec"), 60, 10, 3600)
    if not force and now - last_state_write_at < heartbeat - 1:
        return
    last_state_write_at = now
    state["pid"] = os.getpid()
    text = json.dumps(state, ensure_ascii=False, indent=2)
    tmp = STATE_FILE + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(text)
        try:
            os.replace(tmp, STATE_FILE)
        except OSError:
            with open(STATE_FILE, "w", encoding="utf-8") as f:
                f.write(text)
            try:
                os.remove(tmp)
            except OSError:
                pass
    except Exception:
        pass


_STATUS_LABELS = {
    "starting": "启动中",
    "online": "在线",
    "other_network": "其他网络",
    "disconnected": "WiFi 未连接",
    "offline": "外网不可达",
    "portal": "需要认证（等待中）",
    "needs_auth": "需要认证（等待重试）",
    "auth": "正在自动认证",
    "stopped": "已停止",
}


def short_label(s):
    return _STATUS_LABELS.get(s, s)


def set_status(new_status, text, **extra):
    changed = state.get("status") != new_status or state.get("statusText") != text
    if changed:
        state["lastStatusChangeAt"] = iso_now()
    prev = state.get("status", "starting")
    state["status"] = new_status
    state["statusText"] = text
    for k, v in extra.items():
        state[k] = v
    state["lastCheckAt"] = iso_now()
    if changed:
        log("[%s → %s] %s" % (short_label(prev), short_label(new_status), text))
        write_state(True)
    else:
        write_state(False)


def touch_check(**extra):
    for k, v in extra.items():
        state[k] = v
    state["lastCheckAt"] = iso_now()
    write_state(False)


# ---------- 系统命令 ----------
def decode_output(data):
    if not data:
        return ""
    if isinstance(data, str):
        return data
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        try:
            return data.decode("gbk", errors="replace")
        except Exception:
            return data.decode("utf-8", errors="replace")


def norm_err(e):
    return re.sub(r"\s+", " ", str(e) or e.__class__.__name__).strip()[:300]


def run_cmd(cmd, args, timeout=12):
    try:
        r = subprocess.run(
            [cmd] + list(args),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            stdin=subprocess.DEVNULL,
            timeout=timeout,
            creationflags=CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
        return {
            "status": r.returncode,
            "stdout": decode_output(r.stdout),
            "stderr": decode_output(r.stderr),
            "error": "",
        }
    except subprocess.TimeoutExpired:
        return {"status": -1, "stdout": "", "stderr": "", "error": "timeout"}
    except Exception as e:
        return {"status": -1, "stdout": "", "stderr": "", "error": norm_err(e)}


# ---------- 无线网卡 ----------
def is_connected_state(s):
    return str(s or "").strip().lower() in ("connected", "已连接", "已連接")


def parse_netsh_interfaces(text):
    result = []
    cur = {}

    def push():
        nonlocal cur
        if cur.get("name") or cur.get("state") or cur.get("description") or cur.get("ssid"):
            result.append(cur)
        cur = {}

    for line in str(text or "").splitlines():
        if not line.strip():
            push()
            continue
        m = re.match(r"^\s*([^:：]+?)\s*[:：]\s*(.*)$", line)
        if not m:
            continue
        key = m.group(1).strip().lower()
        val = m.group(2).strip()
        if key in ("name", "名称"):
            cur["name"] = val
        elif key in ("description", "描述"):
            cur["description"] = val
        elif key in ("state", "状态"):
            cur["state"] = val
        elif key == "ssid":
            cur["ssid"] = val
        elif key in ("signal", "信号"):
            cur["signal"] = val
        elif key in ("profile", "配置文件"):
            cur["profile"] = val
    push()
    return [i for i in result if i.get("name") or i.get("state")]


def get_ipv4_for_interface(iface_name):
    if not iface_name:
        return ""
    r = run_cmd("netsh", ["interface", "ipv4", "show", "addresses", "name=" + iface_name], 8000)
    for m in re.finditer(r"(?:IP\s*Address|IP\s*地址)\s*[:：]\s*(\d{1,3}(?:\.\d{1,3}){3})", r["stdout"], re.I):
        ip = m.group(1)
        if not ip.startswith("169.254."):
            return ip
    return ""


def get_wlan_status():
    r = run_cmd("netsh", ["wlan", "show", "interfaces"], 8)
    ifaces = parse_netsh_interfaces(r["stdout"])
    connected = None
    for i in ifaces:
        if is_connected_state(i.get("state")) and i.get("ssid"):
            connected = i
            break
    chosen = connected
    if chosen is None:
        for i in ifaces:
            if i.get("name"):
                chosen = i
                break
    if chosen is None and ifaces:
        chosen = ifaces[0]
    ssid = connected.get("ssid", "") if connected else ""
    name = chosen.get("name", "") if chosen else ""
    target = bool(connected and ssid == SSID)
    ip = get_ipv4_for_interface(name) if target else ""
    err = ""
    if r["status"] != 0:
        lines = [x.strip() for x in (r["error"] or r["stderr"] or r["stdout"] or "").splitlines() if x.strip()]
        err = (lines[0] if lines else "netsh exit=%s" % r["status"])[:140]
    return {
        "present": bool(ifaces and chosen and (chosen.get("name") or chosen.get("state") or chosen.get("description"))),
        "name": name,
        "state": chosen.get("state", "") if chosen else "",
        "ssid": ssid or (chosen.get("ssid", "") if chosen else ""),
        "connected": bool(connected),
        "target": target,
        "other": bool(connected and ssid != SSID),
        "ip": ip,
        "error": err,
    }


cached_wlan = None
cached_wlan_at = 0.0


def get_wlan_cached(now):
    global cached_wlan, cached_wlan_at
    ttl = clamp_sec(MON.get("ssidRefreshSec"), 60, 10, 600)
    if cached_wlan is not None and now - cached_wlan_at < ttl:
        return cached_wlan
    cached_wlan = get_wlan_status()
    cached_wlan_at = now
    return cached_wlan


def scan_target_visible():
    r = run_cmd("netsh", ["wlan", "show", "networks", "mode=bssid"], 15)
    ssids = []
    for m in re.finditer(r"^\s*SSID\s+\d+\s*[:：]\s*(.*?)\s*$", r["stdout"], re.I | re.M):
        s = m.group(1)
        if s and s not in ssids:
            ssids.append(s)
    return {"visible": SSID in ssids, "count": len(ssids), "ok": r["status"] == 0}


def connect_and_wait(wlan, wait_ms):
    args = ["wlan", "connect", "name=" + SSID, "ssid=" + SSID]
    if wlan and wlan.get("name"):
        args.append("interface=" + wlan["name"])
    r = run_cmd("netsh", args, 15)
    if r["status"] != 0:
        lines = [l for l in (r["stderr"] or r["stdout"] or r["error"] or "").strip().splitlines() if l.strip()]
        msg = (lines[-1] if lines else "netsh exit=%s" % r["status"])[:160]
        return {"ok": False, "detail": msg, "wlan": get_wlan_status()}
    started = time.monotonic()
    target_since = 0.0
    renewed = False
    last = get_wlan_status()
    while (time.monotonic() - started) * 1000 < wait_ms:
        last = get_wlan_status()
        if last["target"] and last["ip"]:
            return {"ok": True, "wlan": last}
        if last["target"] and not target_since:
            target_since = time.monotonic()
        if last["target"] and target_since and not renewed and time.monotonic() - target_since > 8:
            renewed = True
            run_cmd("ipconfig.exe", ["/renew", last.get("name") or "WLAN"], 20)
        time.sleep(1.0)
    return {"ok": False, "detail": "已关联但未获取到 IPv4" if last["target"] else "等待关联超时", "wlan": last}


# ---------- 轻量 HTTP 探测 ----------
def raw_http_get(url, timeout_ms, max_bytes=8192):
    parts = urlsplit(url)
    if parts.scheme != "http" or not parts.hostname:
        return {"kind": "error", "error": "不支持的探测地址"}
    port = parts.port or 80
    path = parts.path or "/"
    if parts.query:
        path += "?" + parts.query
    timeout = timeout_ms / 1000.0
    conn = None
    try:
        conn = http.client.HTTPConnection(parts.hostname, port, timeout=timeout)
        conn.request("GET", path, headers={
            "User-Agent": USER_AGENT,
            "Cache-Control": "no-cache",
            "Pragma": "no-cache",
            "Connection": "close",
        })
        resp = conn.getresponse()
        status = resp.status
        headers = {}
        for k, v in resp.getheaders():
            headers[k.lower()] = v
        if 300 <= status < 400:
            body = b""
        else:
            body = resp.read(max_bytes)
        return {"kind": "response", "status": status, "headers": headers, "body": body}
    except socket.timeout:
        return {"kind": "error", "error": "timeout"}
    except Exception as e:
        return {"kind": "error", "error": norm_err(e)}
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def summarize_location(location):
    raw = str(location or "").strip()
    if not raw:
        return ""
    try:
        u = urlsplit(raw)
        return (u.netloc + u.path)[:100]
    except Exception:
        return raw[:100]


def classify_probe_response(probe_name, status, headers, body):
    status = int(status or 0)
    loc = (headers or {}).get("location", "")
    text = body.decode("utf-8", errors="replace") if isinstance(body, (bytes, bytearray)) else str(body or "")
    trimmed = text.strip()
    if probe_name == "miui-204" and status == 204 and not trimmed:
        return {"state": "online", "via": "miui-204"}
    if probe_name == "msft" and status == 200 and re.match(r"^Microsoft Connect Test$", trimmed, re.I):
        return {"state": "online", "via": "msft"}
    if 300 <= status < 400:
        loc_sum = summarize_location(loc)
        return {"state": "portal", "detail": "HTTP %d%s" % (status, ("，跳转到 " + loc_sum) if loc_sum else ""), "location": str(loc or "")}
    if status == 511:
        return {"state": "portal", "detail": "HTTP 511（需要门户认证）"}
    if 200 <= status < 300:
        looks_html = bool(re.search(r"<html|<!doctype|<script|<meta", trimmed, re.I))
        return {"state": "portal", "detail": "HTTP %d 返回了非预期%s（可能被认证门户拦截）" % (status, "网页" if looks_html else "内容")}
    if status in (401, 403, 407, 404) and re.search(r"<html|srun|portal|认证|登录", trimmed, re.I):
        return {"state": "portal", "detail": "HTTP %d 返回了认证页面" % status}
    return {"state": "error", "detail": ("HTTP %d" % status) if status else "无 HTTP 响应"}


def combine_probe_results(results):
    for r in results:
        if r.get("state") == "online":
            return {"state": "online", "via": r.get("via"), "results": results}
    for r in results:
        if r.get("state") == "portal":
            return {"state": "portal", "detail": r.get("detail") or "检测到认证门户", "location": r.get("location", ""), "results": results}
    detail = "；".join("%s: %s" % (r.get("name", "探测"), r.get("detail") or r.get("error") or "失败") for r in results) or "探测失败"
    return {"state": "offline", "detail": detail, "results": results}


def probe_once(defn, timeout_ms):
    r = raw_http_get(defn["url"], timeout_ms)
    if r["kind"] != "response":
        err = r.get("error") or "请求失败"
        return {"name": defn["name"], "state": "error", "detail": err, "error": err}
    c = classify_probe_response(defn["name"], r["status"], r["headers"], r["body"])
    out = {"name": defn["name"], "state": c["state"], "status": r["status"]}
    for k in ("via", "detail", "location"):
        if k in c:
            out[k] = c[k]
    return out


def probe_internet(timeout_ms):
    results = []
    for defn in INTERNET_PROBES:
        r = probe_once(defn, timeout_ms)
        results.append(r)
        if r["state"] == "online":
            return {"state": "online", "via": r.get("via"), "results": results}
    combined = combine_probe_results(results)
    combined["results"] = results
    return combined


def check_portal_page(timeout_ms):
    base = str(CONFIG.get("portalBaseUrl") or "").rstrip("/")
    if not base:
        return {"reachable": False, "detail": "未配置 portalBaseUrl"}
    r = raw_http_get(base + LOGIN_PATH, timeout_ms, 4096)
    if r["kind"] != "response":
        return {"reachable": False, "detail": r.get("error") or "请求失败"}
    text = (r.get("body") or b"").decode("utf-8", errors="replace")
    ok = r["status"] == 200 and looks_like_portal_page(text)
    return {"reachable": ok, "detail": "HTTP 200" if ok else "HTTP %s" % r["status"]}


def wait_online(total_ms, timeout_ms):
    started = time.monotonic()
    last = {"state": "offline", "detail": "未检测"}
    while True:
        last = probe_internet(timeout_ms)
        if last["state"] == "online":
            return last
        left = total_ms - (time.monotonic() - started) * 1000
        if left <= 0:
            return last
        time.sleep(min(1.2, left / 1000.0))


def verify_online_after_login(wait_ms):
    timeout_ms = int(clamp_sec(MON.get("probeTimeoutMs"), 3000, 1000, 5000))
    return wait_online(wait_ms, timeout_ms)


# ---------- 按需调用 Node 认证模块 ----------
def find_node():
    fixed = r"C:\Program Files\nodejs\node.exe"
    if os.path.isfile(fixed):
        return fixed
    for d in (os.environ.get("PATH") or "").split(os.pathsep):
        c = os.path.join(d, "node.exe")
        if os.path.isfile(c):
            return c
    return "node.exe"


def run_auth_worker(trigger):
    node = find_node()
    script = os.path.join(ROOT, "monitor.js")
    cmd = [node, script, "--auth-once", "--trigger=" + str(trigger or "后台监控触发")[:100]]
    try:
        r = subprocess.run(
            cmd,
            cwd=ROOT,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL,
            timeout=240,
            creationflags=CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
        out = decode_output(r.stdout)
        marker = "AUTH_RESULT="
        for line in reversed(out.splitlines()):
            if line.startswith(marker):
                try:
                    obj = json.loads(line[len(marker):])
                    if isinstance(obj, dict):
                        return obj
                except Exception:
                    pass
                break
        lines = [l for l in out.strip().splitlines() if l.strip()]
        tail = lines[-1][:160] if lines else ""
        return {"ok": False, "error": "认证模块异常退出（exit=%s）%s" % (r.returncode, ("：" + tail) if tail else "")}
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "认证模块执行超时"}
    except Exception as e:
        return {"ok": False, "error": "无法启动认证模块：" + norm_err(e)}


# ---------- 退避与心跳 ----------
next_allowed_auth_at = 0.0
next_reconnect_at = 0.0
last_heartbeat_log_at = time.time()
last_reconnect_log_key = ""


def next_backoff_sec(attempt, base, maximum):
    a = max(1, int(attempt or 1))
    base = max(1.0, float(base or 30))
    maximum = max(base, float(maximum or 900))
    return min(maximum, base * (2 ** min(20, a - 1)))


def reset_auth_failures():
    global next_allowed_auth_at
    next_allowed_auth_at = 0.0
    if state.get("consecutiveAuthFailures") or state.get("nextAuthRetryAt"):
        state["consecutiveAuthFailures"] = 0
        state["nextAuthRetryAt"] = None


def register_auth_failure(message, min_delay_sec=0):
    global next_allowed_auth_at
    attempt = max(1, int(state.get("consecutiveAuthFailures") or 0) + 1)
    base = clamp_sec(MON.get("authRetryBaseSec"), 30, 5, 3600)
    maximum = clamp_sec(MON.get("authRetryMaxSec"), 900, base, 86400)
    delay = max(next_backoff_sec(attempt, base, maximum), float(min_delay_sec or 0))
    next_allowed_auth_at = time.time() + delay
    state["consecutiveAuthFailures"] = attempt
    state["nextAuthRetryAt"] = iso_from_epoch(next_allowed_auth_at)
    state["lastError"] = str(message or "认证失败")[:260]
    return int(round(delay))


def maybe_heartbeat_log():
    global last_heartbeat_log_at
    interval = clamp_sec(MON.get("heartbeatLogMin"), 60, 5, 1440) * 60
    now = time.time()
    if now - last_heartbeat_log_at < interval:
        return
    last_heartbeat_log_at = now
    log("心跳：状态=%s，SSID=%s，IP=%s，外网检测=%s" % (short_label(state.get("status")), state.get("ssid") or "-", state.get("ip") or "-", state.get("lastCheckVia") or "-"))


# ---------- 单次检查 ----------
def mark_online(wlan, via, method):
    global cached_wlan, cached_wlan_at
    reset_auth_failures()
    cached_wlan = wlan
    cached_wlan_at = time.time()
    set_status(
        "online",
        "已连接 %s 且外网正常（检测：%s）" % (SSID, via or method or "online"),
        ssid=SSID,
        interface=(wlan or {}).get("name") or state.get("interface") or "",
        ip=(wlan or {}).get("ip") or state.get("ip") or "",
        lastOnlineAt=iso_now(),
        lastCheckVia=via or method or "",
        lastError="",
    )
    maybe_heartbeat_log()


def check_once():
    global cached_wlan, cached_wlan_at, next_reconnect_at, last_reconnect_log_key
    probe_timeout = int(clamp_sec(MON.get("probeTimeoutMs"), 3000, 800, 8000))
    probe = probe_internet(probe_timeout)

    # 外网正常：最省资源的快路径（不调用 netsh，SSID 仅每 60 秒刷新一次）。
    if probe["state"] == "online":
        wlan = get_wlan_cached(time.time())
        if wlan["target"]:
            mark_online(wlan, probe.get("via"), "probe")
        elif wlan["connected"] and wlan["other"]:
            reset_auth_failures()
            set_status("other_network", "外网正常，但当前连接的是其他网络：%s（不自动切回）" % wlan["ssid"],
                       ssid=wlan["ssid"], interface=wlan["name"], ip=wlan["ip"], lastCheckVia=probe.get("via"), lastError="")
        else:
            reset_auth_failures()
            set_status("other_network", "外网正常，但当前未连接 %s" % SSID,
                       ssid=wlan.get("ssid") or "", interface=wlan.get("name") or "", ip=wlan.get("ip") or "",
                       lastCheckVia=probe.get("via"), lastError="")
        return

    # 外网不通：实时刷新 WLAN 状态。
    wlan = get_wlan_status()
    cached_wlan = wlan
    cached_wlan_at = time.time()

    if not wlan["connected"]:
        if wlan["other"]:
            reset_auth_failures()
            set_status("other_network", "当前连接的是其他网络：%s（不自动切回 %s）" % (wlan["ssid"], SSID),
                       ssid=wlan["ssid"], interface=wlan["name"], ip=wlan["ip"], lastCheckVia="", lastError="")
            return
        set_status("disconnected", ("无线网卡未连接到 %s" % SSID) if wlan["present"] else "未检测到无线网卡",
                   ssid="", interface=wlan.get("name") or "", ip="", lastCheckVia="", lastError=wlan.get("error") or "")
        if MON.get("autoReconnect") is False:
            return
        if time.time() < next_reconnect_at:
            touch_check()
            return
        next_reconnect_at = time.time() + clamp_sec(MON.get("reconnectCooldownSec"), 25, 5, 600)
        scan = scan_target_visible()
        if not scan["visible"]:
            key = "not-visible"
            if last_reconnect_log_key != key:
                last_reconnect_log_key = key
                log("当前未连接且未扫描到 %s，等待网络恢复后重试" % SSID)
            state["lastError"] = "未扫描到 %s" % SSID
            state["lastCheckAt"] = iso_now()
            write_state(False)
            return
        log("检测到 %s 未连接，正在尝试自动回连..." % SSID)
        conn = connect_and_wait(wlan, clamp_sec(MON.get("reconnectWaitSec"), 20, 5, 120) * 1000)
        if not conn["ok"]:
            log("自动回连未成功：%s" % (conn.get("detail") or "未知原因"))
            state["lastError"] = "自动回连未成功：" + (conn.get("detail") or "未知原因")
            state["lastCheckAt"] = iso_now()
            write_state(False)
            return
        last_reconnect_log_key = ""
        wlan = conn["wlan"]
        cached_wlan = wlan
        cached_wlan_at = time.time()
        log("已重新连接 %s%s" % (SSID, ("，IPv4=" + wlan["ip"]) if wlan.get("ip") else ""))
        probe = probe_internet(probe_timeout)
        if probe["state"] == "online":
            mark_online(wlan, probe.get("via"), "reconnect")
            return

    if wlan["connected"] and wlan["ssid"] and wlan["ssid"] != SSID:
        reset_auth_failures()
        set_status("other_network", "当前连接的是其他网络：%s（不自动切回 %s）" % (wlan["ssid"], SSID),
                   ssid=wlan["ssid"], interface=wlan["name"], ip=wlan["ip"], lastCheckVia="", lastError="")
        return

    if not wlan["target"]:
        set_status("disconnected", "当前未连接到 %s" % SSID, ssid=wlan.get("ssid") or "",
                   interface=wlan.get("name") or "", ip="", lastCheckVia="", lastError="")
        return

    # 疑似门户拦截时再复查一次，避免瞬时抖动误触发登录。
    if probe["state"] == "portal":
        time.sleep(0.6)
        again = probe_internet(probe_timeout)
        if again["state"] == "online":
            mark_online(wlan, again.get("via"), "probe-confirm")
            return
        if again["state"] == "portal":
            probe = again

    needs_auth = probe["state"] == "portal"
    reason = probe.get("detail") or "认证门户拦截"
    if not needs_auth:
        pp = check_portal_page(clamp_sec(MON.get("portalProbeTimeoutMs"), 3500, 1000, 8000))
        if pp["reachable"]:
            needs_auth = True
            reason = "外网不通，但认证门户可访问（会话可能已失效）"
        else:
            set_status("offline", "已连接 %s，但外网和认证门户均不可达" % SSID,
                       ssid=SSID, interface=wlan["name"], ip=wlan["ip"], lastCheckVia="",
                       lastError="%s；门户：%s" % (probe.get("detail") or "外网探测失败", pp.get("detail") or "不可达"))
            return

    # 需要认证
    state["ssid"] = SSID
    state["interface"] = wlan.get("name") or state.get("interface") or ""
    state["ip"] = wlan.get("ip") or state.get("ip") or ""
    state["lastCheckVia"] = ""
    if is_run_lock_held():
        set_status("portal", "检测到需要重新认证，但开机登录/其他认证任务正在运行（%s），等待其完成" % reason, lastError="")
        return
    if time.time() < next_allowed_auth_at:
        retry_at = time_only_local(state.get("nextAuthRetryAt"))
        set_status("needs_auth", "检测到需要重新认证（%s），等待重试%s" % (reason, ("（最早 " + retry_at + "）") if retry_at else ""))
        return

    set_status("auth", "检测到需要重新认证，正在自动认证（%s）" % reason, lastError="")
    state["lastAuthAttemptAt"] = iso_now()
    res = run_auth_worker(reason)
    if res.get("ok"):
        reset_auth_failures()
        state["lastAuthSuccessAt"] = iso_now()
        state["lastAuthMethod"] = res.get("method") or ""
        log("自动认证成功（方式：%s）" % (res.get("method") or "unknown"))
        after = probe_internet(probe_timeout) if res.get("already") else verify_online_after_login(5000)
        if after["state"] == "online":
            mark_online(get_wlan_status(), after.get("via"), res.get("method"))
            return
        delay = register_auth_failure("认证返回成功，但外网仍未恢复", 0)
        set_status("needs_auth", "认证返回成功但外网仍未恢复，%d 秒后重试" % delay)
        return
    if res.get("skipped"):
        set_status("portal", "检测到需要重新认证，但%s，等待其完成" % (res.get("error") or "其他认证任务正在运行"))
        return

    err = res.get("error") or "认证失败"
    delay = register_auth_failure(err, 300 if res.get("manual") else 0)
    if res.get("manual"):
        log("需要人工完成认证：%s" % err)
    else:
        log("自动认证失败：%s；%d 秒后重试" % (err, delay))
    set_status("needs_auth", "自动认证未成功（%s），将在 %d 秒后重试" % (err, delay),
               ssid=SSID, interface=wlan.get("name") or state.get("interface") or "", ip=wlan.get("ip") or state.get("ip") or "",
               lastError=err)


# ---------- 命令行模式 ----------
def cmd_status():
    st = None
    try:
        with open(STATE_FILE, "r", encoding="utf-8") as f:
            st = json.load(f)
    except Exception:
        st = None
    pid = int(st.get("pid") or 0) if isinstance(st, dict) else 0
    if not pid:
        pid = read_pid_file(PID_FILE)
    alive = bool(pid and pid_alive(pid))
    print("===== WiFi 门户后台监控状态 =====")
    print("监控进程：%s%s" % ("运行中" if alive else "未运行", ("（PID %d）" % pid) if pid else ""))
    if not isinstance(st, dict):
        print("暂无状态记录（监控可能尚未启动）。")
        return 0 if alive else 1
    print("当前状态：%s —— %s" % (short_label(st.get("status")), st.get("statusText") or ""))
    net = st.get("ssid") or "-"
    if st.get("interface"):
        net += "（%s）" % st.get("interface")
    if st.get("ip"):
        net += "，IPv4 %s" % st.get("ip")
    print("无线网络：%s" % net)
    print("最近检查：%s" % format_local(st.get("lastCheckAt")))
    print("最近在线：%s" % format_local(st.get("lastOnlineAt")))
    auth_line = format_local(st.get("lastAuthAttemptAt"))
    if st.get("lastAuthMethod"):
        auth_line += "（成功方式：%s）" % st.get("lastAuthMethod")
    print("最近认证：%s" % auth_line)
    if st.get("consecutiveAuthFailures"):
        print("连续认证失败：%d 次，下次重试：%s" % (int(st.get("consecutiveAuthFailures") or 0), format_local(st.get("nextAuthRetryAt"))))
    if st.get("lastError"):
        print("最近错误：%s" % st.get("lastError"))
    print("日志文件：%s" % LOG_FILE)
    try:
        with open(LOG_FILE, "r", encoding="utf-8", errors="replace") as f:
            tail = f.read().splitlines()[-8:]
        if tail:
            print("")
            print("---- 最近 8 条监控日志 ----")
            for line in tail:
                print(line)
    except OSError:
        pass
    return 0 if alive else 1


def cmd_dry_run():
    timeout = int(clamp_sec(MON.get("probeTimeoutMs"), 3000, 800, 8000))
    print("===== 监控单次诊断（dry-run，不登录、不回连、不写状态）=====")
    probe = probe_internet(timeout)
    via = ("（%s）" % probe["via"]) if probe.get("via") else ""
    detail = (" —— " + probe["detail"]) if probe.get("detail") else ""
    print("1. 外网探测：%s%s%s" % (probe["state"], via, detail))
    global cached_wlan, cached_wlan_at
    wlan = get_wlan_status()
    cached_wlan = wlan
    cached_wlan_at = time.time()
    state_text = (wlan["ssid"] if wlan["connected"] else "未连接") if wlan["present"] else "未检测到无线网卡"
    print("2. 无线状态：%s%s%s" % (state_text, ("（%s）" % wlan["name"]) if wlan.get("name") else "", ("，IPv4 " + wlan["ip"]) if wlan.get("ip") else ""))
    if wlan["target"]:
        print("3. 目标网络：已连接 %s%s" % (SSID, ("，IPv4 " + wlan["ip"]) if wlan.get("ip") else "（尚未获取 IP）"))
    elif wlan["other"]:
        print("3. 目标网络：当前连接的是其他网络 %s，不会自动切回" % wlan["ssid"])
    else:
        print("3. 目标网络：未连接（%s）" % SSID)
    portal_check = None
    if probe["state"] != "online" and wlan["target"]:
        portal_check = check_portal_page(clamp_sec(MON.get("portalProbeTimeoutMs"), 3500, 1000, 8000))
        print("4. 认证门户：%s（%s）" % ("可访问" if portal_check["reachable"] else "不可达", portal_check.get("detail") or "-"))
    if probe["state"] == "online" and wlan["target"]:
        print("结论：网络正常，无需处理。")
    elif probe["state"] == "online" and wlan["other"]:
        print("结论：当前使用其他网络，正式监控不会干预。")
    elif wlan["target"] and (probe["state"] == "portal" or (portal_check and portal_check["reachable"])):
        print("结论：需要重新认证（正式监控会自动处理）。")
    elif wlan["target"]:
        print("结论：已连接目标网络，但外网和认证门户都不可达（可能是上游网络故障，正式监控会继续观察）。")
    elif wlan["other"]:
        print("结论：当前使用其他网络，正式监控不会干预。")
    elif not wlan["connected"]:
        print("结论：未连接目标网络（正式监控会在扫描到信号时尝试回连）。")
    else:
        print("结论：未连接目标网络。")
    return 0


def cleanup():
    release_daemon_lock()


def cmd_once():
    global persist_state
    rotate_log_if_needed()
    log("===== 单次检查开始（--once）=====")
    persist_state = False
    try:
        check_once()
    finally:
        cleanup()
    return 0


def cmd_daemon():
    global persist_state, last_heartbeat_log_at
    if not acquire_daemon_lock():
        return 0
    persist_state = True
    rotate_log_if_needed()
    interval = int(clamp_sec(MON.get("checkIntervalSec"), 10, 3, 300))
    log("===== 监控启动（PID %d，每 %d 秒检查一次，Python 轻量监控）=====" % (os.getpid(), interval))
    state["startedAt"] = iso_now()
    state["status"] = "starting"
    state["statusText"] = "启动中"
    last_heartbeat_log_at = time.time()
    write_state(True)
    atexit.register(cleanup)

    def _on_signal(signum, frame):
        raise KeyboardInterrupt()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            signal.signal(sig, _on_signal)
        except Exception:
            pass

    try:
        while True:
            started = time.monotonic()
            state["checks"] = int(state.get("checks") or 0) + 1
            try:
                check_once()
            except KeyboardInterrupt:
                raise
            except Exception as e:
                msg = norm_err(e)
                state["lastError"] = msg
                state["lastCheckAt"] = iso_now()
                log("检查周期异常：%s" % msg)
                write_state(False)
            elapsed = time.monotonic() - started
            time.sleep(max(0.8, interval - elapsed))
    except KeyboardInterrupt:
        log("监控停止。")
        try:
            state["status"] = "stopped"
            state["statusText"] = "已停止"
            state["lastCheckAt"] = iso_now()
            write_state(True)
        except Exception:
            pass
        return 0
    finally:
        cleanup()


def main():
    if MODE == "status":
        return cmd_status()
    if MODE == "dry-run":
        return cmd_dry_run()
    if MODE == "once":
        return cmd_once()
    return cmd_daemon()


if __name__ == "__main__":
    for _stream in (sys.stdout, sys.stderr):
        try:
            if _stream is not None:
                _stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except Exception as _e:
        log("监控启动失败：" + norm_err(_e))
        cleanup()
        sys.exit(1)