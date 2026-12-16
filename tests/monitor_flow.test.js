'use strict';
// 集成测试（默认跳过）：用本机假门户模拟“断网需要重新认证”，走完 检测 → 自动登录接口 → 确认在线 的完整流程。
// 需要先准备 config.json、已安装凭据，并设置环境变量 RUN_INTEGRATION=1；不要在公开 CI 中开启。
const assert = require('assert');
const http = require('http');
const core = require('../lib/monitor_core');

async function main() {
  if (process.env.RUN_INTEGRATION !== '1') {
    console.log('跳过集成测试：设置 RUN_INTEGRATION=1 后在已配置的本机上运行。');
    return;
  }
  const mon = require('../monitor')._test;
  mon.setPersist(false);

  let portalPhase = true;
  const server = http.createServer((req, res) => {
    if (req.url === '/p1') {
      if (portalPhase) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><title>认证门户</title><body>srun_portal</body></html>');
      } else {
        res.writeHead(204);
        res.end();
      }
      return;
    }
    if (req.url === '/p2') {
      if (portalPhase) {
        res.writeHead(302, { Location: 'http://192.0.2.10/srun_portal_pc?ac_id=1&theme=pro' });
        res.end();
      } else {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('Microsoft Connect Test');
      }
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const savedProbes = core.INTERNET_PROBES.map((p) => ({ ...p }));
  core.INTERNET_PROBES[0] = { name: 'miui-204', url: `http://127.0.0.1:${port}/p1`, description: '模拟门户 1' };
  core.INTERNET_PROBES[1] = { name: 'msft', url: `http://127.0.0.1:${port}/p2`, description: '模拟门户 2' };

  const captured = [];
  const origLog = console.log;
  console.log = (...args) => { captured.push(args.join(' ')); origLog(...args); };

  // 4 秒后模拟“登录成功、外网恢复”：让流程完整经历 认证 → 在线确认。
  const flipTimer = setTimeout(() => { portalPhase = false; }, 4000);

  try {
    await mon.checkOnce();
  } finally {
    clearTimeout(flipTimer);
    console.log = origLog;
    core.INTERNET_PROBES.length = 0;
    for (const p of savedProbes) core.INTERNET_PROBES.push(p);
    await new Promise((resolve) => server.close(resolve));
  }

  const s = mon.state;
  assert.strictEqual(s.status, 'online', `最终状态应为 online，实际 ${s.status}: ${s.statusText}`);
  assert.ok(s.lastAuthSuccessAt, '应记录认证成功时间');
  assert.ok(/^(api|api-already)$/.test(s.lastAuthMethod), `应通过门户接口认证，实际方式：${s.lastAuthMethod}`);
  assert.ok(captured.some((l) => l.includes('自动认证成功')), '日志应包含自动认证成功');
  assert.strictEqual(s.consecutiveAuthFailures, 0, '成功后失败计数应清零');
  console.log(`\n集成测试通过：模拟门户 → 检测 → 门户接口自动认证（${s.lastAuthMethod}）→ 外网恢复在线`);
}

main().catch((e) => {
  console.error('集成测试失败：' + (e && e.stack ? e.stack : e));
  process.exit(1);
});