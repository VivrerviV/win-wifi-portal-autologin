# -*- coding: utf-8 -*-
import atexit
import os
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# 提供一个临时配置，使测试不依赖用户真实的 config.json。
_tmpdir = tempfile.TemporaryDirectory()
atexit.register(_tmpdir.cleanup)
_config_path = os.path.join(_tmpdir.name, "config.json")
with open(_config_path, "w", encoding="utf-8") as _f:
    import json
    json.dump({
        "ssid": "TestWiFi",
        "portalType": "srun",
        "portalBaseUrl": "http://192.0.2.10",
        "portalLoginPath": "/srun_portal_pc?ac_id=1&theme=pro",
        "portalPagePattern": "srun_portal",
    }, _f)
os.environ["WIFI_PORTAL_CONFIG"] = _config_path

sys.path.insert(0, ROOT)
import monitor_daemon as md  # noqa: E402

passed = 0


def check(name, fn):
    global passed
    fn()
    passed += 1
    print("PASS " + name)


def test_classify():
    r = md.classify_probe_response("miui-204", 204, {}, b"")
    assert r["state"] == "online" and r["via"] == "miui-204"
    r = md.classify_probe_response("msft", 200, {}, b"Microsoft Connect Test\r\n")
    assert r["state"] == "online" and r["via"] == "msft"
    r = md.classify_probe_response("msft", 200, {"content-type": "text/html"}, b"<html>srun portal</html>")
    assert r["state"] == "portal"
    r = md.classify_probe_response("miui-204", 302, {"location": "http://192.0.2.10/srun_portal_pc?ac_id=1&theme=pro"}, b"")
    assert r["state"] == "portal" and "192.0.2.10" in r["detail"]
    assert md.classify_probe_response("miui-204", 511, {}, b"")["state"] == "portal"
    assert md.classify_probe_response("msft", 503, {}, b"Service Unavailable")["state"] == "error"


def test_combine():
    r = md.combine_probe_results([
        {"name": "miui-204", "state": "portal", "detail": "HTTP 302"},
        {"name": "msft", "state": "online", "via": "msft"},
    ])
    assert r["state"] == "online" and r["via"] == "msft"
    r = md.combine_probe_results([
        {"name": "miui-204", "state": "error", "detail": "timeout"},
        {"name": "msft", "state": "portal", "detail": "HTTP 302"},
    ])
    assert r["state"] == "portal"
    r = md.combine_probe_results([
        {"name": "miui-204", "state": "error", "detail": "timeout"},
        {"name": "msft", "state": "error", "detail": "ENOTFOUND"},
    ])
    assert r["state"] == "offline" and "timeout" in r["detail"]


SAMPLE_EN = """
There is 1 interface on the system:

    Name                   : WLAN
    Description            : Example Wireless LAN USB NIC
    State                  : connected
    SSID                   : TestWiFi
    BSSID                  : 00:11:22:33:44:55
    Signal                 : 100%
    Profile                : TestWiFi

    Hosted network status  : Not available
"""
SAMPLE_ZH = """
系统上有 1 个接口:

    名称                   : WLAN
    描述                   : Example Wireless LAN USB NIC
    状态                   : 已连接
    SSID                   : TestWiFi
    信号                   : 100%
    配置文件               : TestWiFi
"""


def test_parse_interfaces():
    for sample in (SAMPLE_EN, SAMPLE_ZH):
        items = md.parse_netsh_interfaces(sample)
        assert len(items) == 1, items
        assert items[0]["name"] == "WLAN"
        assert items[0]["ssid"] == "TestWiFi"
        assert md.is_connected_state(items[0]["state"])


def test_parse_ssids():
    import re
    text = "SSID 1 : miui-204\n    BSSID 1 : aa\nSSID 2 : TestWiFi\nSSID 3 : TestWiFi\n"
    ssids = []
    for m in re.finditer(r"^\s*SSID\s+(\d+)\s*[:：]\s*(.*?)\s*$", text, re.I | re.M):
        if m.group(2) and m.group(2) not in ssids:
            ssids.append(m.group(2))
    assert ssids == ["miui-204", "TestWiFi"]


def test_backoff():
    assert md.next_backoff_sec(1, 30, 900) == 30
    assert md.next_backoff_sec(2, 30, 900) == 60
    assert md.next_backoff_sec(3, 30, 900) == 120
    assert md.next_backoff_sec(6, 30, 900) == 900
    assert md.next_backoff_sec(20, 30, 900) == 900


def test_portal_detection_and_worker_flow():
    """离线模拟：假门户拦截 → 调用认证 worker → 网络恢复在线，全程不访问真实网络。"""
    authed = {"ok": False}
    calls = {"worker": 0}

    fake_wlan = {
        "present": True, "connected": True, "ssid": "TestWiFi",
        "name": "WLAN", "ip": "192.0.2.50", "target": True, "other": False, "error": "",
    }

    saved = {
        "probe_internet": md.probe_internet,
        "get_wlan_status": md.get_wlan_status,
        "get_wlan_cached": md.get_wlan_cached,
        "run_auth_worker": md.run_auth_worker,
        "is_run_lock_held": md.is_run_lock_held,
        "log": md.log,
        "persist_state": md.persist_state,
    }

    def fake_probe(_timeout_ms):
        if not authed["ok"]:
            return {"state": "portal", "detail": "HTTP 302（模拟门户拦截）", "results": []}
        return {"state": "online", "via": "fake-probe", "results": []}

    def fake_worker(trigger):
        calls["worker"] += 1
        authed["ok"] = True
        return {"ok": True, "method": "fake-api", "already": True}

    md.probe_internet = fake_probe
    md.get_wlan_status = lambda: dict(fake_wlan)
    md.get_wlan_cached = lambda _now=None: dict(fake_wlan)
    md.run_auth_worker = fake_worker
    md.is_run_lock_held = lambda: False
    md.log = lambda _message: None
    md.persist_state = False
    md.next_allowed_auth_at = 0.0
    md.reset_auth_failures()
    try:
        md.check_once()
    finally:
        md.probe_internet = saved["probe_internet"]
        md.get_wlan_status = saved["get_wlan_status"]
        md.get_wlan_cached = saved["get_wlan_cached"]
        md.run_auth_worker = saved["run_auth_worker"]
        md.is_run_lock_held = saved["is_run_lock_held"]
        md.log = saved["log"]
        md.persist_state = saved["persist_state"]

    assert calls["worker"] == 1, "应调用一次认证 worker"
    assert md.state["status"] == "online", "最终状态应为 online：%s" % md.state.get("statusText")
    assert md.state.get("lastAuthSuccessAt"), "应记录认证成功时间"
    assert md.state.get("lastAuthMethod") == "fake-api", md.state.get("lastAuthMethod")
    assert md.state.get("consecutiveAuthFailures") == 0


check("外网探测结果分类", test_classify)
check("组合探测结果", test_combine)
check("解析中英文 netsh 无线接口", test_parse_interfaces)
check("解析 SSID 列表", test_parse_ssids)
check("失败退避 30/60/120…上限 900", test_backoff)
check("离线模拟：门户拦截 → 认证 worker → 恢复在线", test_portal_detection_and_worker_flow)
print("\n全部通过：%d 项" % passed)