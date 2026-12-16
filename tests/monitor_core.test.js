'use strict';
const assert = require('assert');
const core = require('../lib/monitor_core');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('PASS ' + name);
}

test('204 空响应判定为在线', () => {
  const r = core.classifyProbeResponse('miui-204', 204, {}, Buffer.alloc(0));
  assert.strictEqual(r.state, 'online');
  assert.strictEqual(r.via, 'miui-204');
});

test('微软 NCSI 精确文本判定为在线', () => {
  const r = core.classifyProbeResponse('msft', 200, {}, Buffer.from('Microsoft Connect Test\r\n'));
  assert.strictEqual(r.state, 'online');
  assert.strictEqual(r.via, 'msft');
});

test('200 返回门户网页判定为 portal', () => {
  const r = core.classifyProbeResponse('msft', 200, {}, Buffer.from('<html><title>认证门户</title></html>'));
  assert.strictEqual(r.state, 'portal');
});

test('302 跳转判定为 portal 并带出目标', () => {
  const r = core.classifyProbeResponse('miui-204', 302, { location: 'http://192.0.2.10/srun_portal_pc?ac_id=1&theme=pro' }, Buffer.alloc(0));
  assert.strictEqual(r.state, 'portal');
  assert.ok(r.detail.includes('192.0.2.10'));
});

test('511 判定为 portal', () => {
  const r = core.classifyProbeResponse('msft', 511, {}, Buffer.alloc(0));
  assert.strictEqual(r.state, 'portal');
});

test('503 判定为 error 而不是 portal', () => {
  const r = core.classifyProbeResponse('msft', 503, {}, Buffer.from('Service Unavailable'));
  assert.strictEqual(r.state, 'error');
});

test('组合结果：任一在线即在线', () => {
  const r = core.combineProbeResults([
    { name: 'miui-204', state: 'portal', detail: 'HTTP 302' },
    { name: 'msft', state: 'online', via: 'msft' },
  ]);
  assert.strictEqual(r.state, 'online');
  assert.strictEqual(r.via, 'msft');
});

test('组合结果：门户优先于离线', () => {
  const r = core.combineProbeResults([
    { name: 'miui-204', state: 'error', detail: 'timeout' },
    { name: 'msft', state: 'portal', detail: 'HTTP 302' },
  ]);
  assert.strictEqual(r.state, 'portal');
});

test('组合结果：全部失败为 offline', () => {
  const r = core.combineProbeResults([
    { name: 'miui-204', state: 'error', detail: 'timeout' },
    { name: 'msft', state: 'error', detail: 'ENOTFOUND' },
  ]);
  assert.strictEqual(r.state, 'offline');
  assert.ok(r.detail.includes('timeout'));
});

const sampleEn = `
There is 1 interface on the system:

    Name                   : WLAN
    Description            : Realtek 8811CU Wireless LAN 802.11ac USB NIC
    State                  : connected
    SSID                   : TestWiFi
    BSSID                  : 08:9e:84:1c:0f:b4
    Signal                 : 100%
    Profile                : TestWiFi

    Hosted network status  : Not available
`;
const sampleZh = `
系统上有 1 个接口:

    名称                   : WLAN
    描述                   : Realtek 8811CU Wireless LAN 802.11ac USB NIC
    状态                   : 已连接
    SSID                   : TestWiFi
    信号                   : 100%
    配置文件               : TestWiFi
`;

test('解析英文 netsh 无线接口', () => {
  const list = core.parseNetshInterfaces(sampleEn);
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].name, 'WLAN');
  assert.strictEqual(list[0].ssid, 'TestWiFi');
  assert.strictEqual(core.isConnectedState(list[0].state), true);
});

test('解析中文 netsh 无线接口', () => {
  const list = core.parseNetshInterfaces(sampleZh);
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].ssid, 'TestWiFi');
  assert.strictEqual(core.isConnectedState(list[0].state), true);
});

test('解析可见 SSID 列表', () => {
  const ssids = core.parseNetshSsids(`
SSID 1 : miui-204
    BSSID 1 : aa:bb:cc:dd:ee:ff
SSID 2 : TestWiFi
    BSSID 1 : 11:22:33:44:55:66
SSID 3 : TestWiFi
`);
  assert.deepStrictEqual(ssids, ['miui-204', 'TestWiFi']);
});

test('认证失败退避按 30,60,120... 增长且有上限', () => {
  assert.strictEqual(core.nextBackoffSec(1, 30, 900), 30);
  assert.strictEqual(core.nextBackoffSec(2, 30, 900), 60);
  assert.strictEqual(core.nextBackoffSec(3, 30, 900), 120);
  assert.strictEqual(core.nextBackoffSec(6, 30, 900), 900);
  assert.strictEqual(core.nextBackoffSec(20, 30, 900), 900);
});

console.log(`\n全部通过：${passed} 项`);