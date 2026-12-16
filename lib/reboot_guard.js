'use strict';
// 冷启动无 WiFi 时“最多自动重启一次”的状态判定（纯函数，便于测试）。

function getBootContext(state, bootEpoch, nowMs, windowSec) {
  let staleCleared = false;
  if (state.pendingReboot && state.pendingReboot.createdAt) {
    const ageSec = (nowMs - Date.parse(state.pendingReboot.createdAt)) / 1000;
    if (Number.isFinite(ageSec) && ageSec >= 0 && ageSec <= windowSec) {
      // 同一次启动内重复运行 bootEpoch 只会有 1 秒左右抖动；重启后 uptime 归零，bootEpoch 至少前进几十秒。
      if (Math.abs(bootEpoch - Number(state.pendingReboot.fromBootEpoch || 0)) <= 15) {
        return { kind: 'same-boot', bootEpoch, staleCleared };
      }
      return { kind: 'post-reboot', bootEpoch, staleCleared };
    }
    // 超过时间窗，说明电脑后来被彻底关机或隔了很久才开机，旧的重启标记作废。
    staleCleared = true;
  }
  if (state.noSignalHandledBootEpoch && Math.abs(bootEpoch - Number(state.noSignalHandledBootEpoch)) <= 15) {
    return { kind: 'already-handled', bootEpoch, staleCleared };
  }
  return { kind: 'fresh', bootEpoch, staleCleared };
}

function decideNoSignal(kind, bootEpoch, nowMs) {
  const iso = new Date(nowMs).toISOString();
  if (kind === 'post-reboot') {
    return {
      action: 'stop-post-reboot',
      updates: {
        pendingReboot: null,
        noSignalHandledBootEpoch: bootEpoch,
        lastResult: 'no-signal-after-reboot',
        lastNoSignalAt: iso,
      },
    };
  }
  if (kind === 'same-boot' || kind === 'already-handled') {
    return { action: 'stop-no-repeat', updates: {} };
  }
  return {
    action: 'reboot',
    updates: {
      pendingReboot: { createdAt: iso, fromBootEpoch: bootEpoch },
      lastResult: 'reboot-requested',
      lastRebootRequestedAt: iso,
    },
  };
}

function applyUpdates(state, updates) {
  for (const [key, value] of Object.entries(updates || {})) {
    if (value === null || value === undefined) delete state[key];
    else state[key] = value;
  }
  return state;
}

module.exports = { getBootContext, decideNoSignal, applyUpdates };