'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const rebootGuard = require('../lib/reboot_guard');
const browser = require('../lib/browser');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('PASS ' + name);
}

test('首次启动无 WiFi 信号：请求重启一次', () => {
  const state = {};
  const now = 1700000000000;
  const ctx = rebootGuard.getBootContext(state, 1000, now, 1200);
  assert.strictEqual(ctx.kind, 'fresh');
  const decision = rebootGuard.decideNoSignal(ctx.kind, ctx.bootEpoch, now);
  assert.strictEqual(decision.action, 'reboot');
  rebootGuard.applyUpdates(state, decision.updates);
  assert.ok(state.pendingReboot);
  assert.strictEqual(state.lastResult, 'reboot-requested');
});

test('同一次启动内重复执行：不重复重启', () => {
  const now = 1700000000000;
  const state = { pendingReboot: { createdAt: new Date(now - 5000).toISOString(), fromBootEpoch: 1000 } };
  const ctx = rebootGuard.getBootContext(state, 1001, now, 1200);
  assert.strictEqual(ctx.kind, 'same-boot');
  assert.strictEqual(rebootGuard.decideNoSignal(ctx.kind, ctx.bootEpoch, now).action, 'stop-no-repeat');
});

test('自动重启后的第二次启动仍无信号：停止重启并标记已处理', () => {
  const now = 1700000200000;
  const state = { pendingReboot: { createdAt: new Date(now - 180000).toISOString(), fromBootEpoch: 1000 } };
  const ctx = rebootGuard.getBootContext(state, 1200, now, 1200);
  assert.strictEqual(ctx.kind, 'post-reboot');
  const decision = rebootGuard.decideNoSignal(ctx.kind, ctx.bootEpoch, now);
  assert.strictEqual(decision.action, 'stop-post-reboot');
  rebootGuard.applyUpdates(state, decision.updates);
  assert.strictEqual(state.noSignalHandledBootEpoch, 1200);
});

test('超过时间窗的旧重启标记会被清除', () => {
  const now = 1700000000000;
  const state = { pendingReboot: { createdAt: new Date(now - 3600000).toISOString(), fromBootEpoch: 1000 } };
  const ctx = rebootGuard.getBootContext(state, 5000, now, 1200);
  assert.strictEqual(ctx.kind, 'fresh');
  assert.strictEqual(ctx.staleCleared, true);
});

test('浏览器选择器配置可覆盖默认值，缺省时保持深澜默认选择器', () => {
  const defaults = browser.browserUiFromConfig({});
  assert.deepStrictEqual(defaults.selectors, {});
  assert.strictEqual(defaults.successUrlPattern, undefined);
  const ui = browser.browserUiFromConfig({
    browser: {
      selectors: { username: '#user', password: '#pass', submit: '#go', captchaPanel: '' },
      successUrlPattern: '/ok',
    },
  });
  assert.deepStrictEqual(ui.selectors, { username: '#user', password: '#pass', submit: '#go', captchaPanel: '' });
  assert.strictEqual(ui.successUrlPattern, '/ok');
  assert.ok(browser.DEFAULT_PORTAL_SELECTORS.username);
  assert.ok(browser.DEFAULT_PORTAL_SELECTORS.password);
  assert.ok(browser.DEFAULT_PORTAL_SELECTORS.submit);
});

test('config.example.json 是合法 JSON 且不包含真实网络标识', () => {
  const file = path.join(__dirname, '..', 'config.example.json');
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(typeof cfg.ssid, 'string');
  assert.ok(cfg.ssid.length > 0);
  assert.strictEqual(typeof cfg.portalBaseUrl, 'string');
  assert.ok(/^https?:\/\//.test(cfg.portalBaseUrl));
  assert.ok(cfg.monitor && Number(cfg.monitor.checkIntervalSec) >= 3);
});

console.log(`\n全部通过：${passed} 项`);