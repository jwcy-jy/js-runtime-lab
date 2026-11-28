// js-runtime-lab 子进程引导：加载 Proxy Observer，patch globalThis，执行样本，
// 把 trace 事件与最终结果以 JSONL 写到 stdout。debug 日志走 stderr。

import { pathToFileURL } from 'node:url';
import { installNetObserver } from '../../../packages/net-observer/src/index.mjs';
const SAMPLE = process.env.JRL_SAMPLE;
const ENV_VERSION = process.env.JRL_ENV_VERSION || 'v2';
const PROXY_OBSERVER = process.env.JRL_PROXY_OBSERVER;
const MAX_EVENTS = Number(process.env.JRL_MAX_EVENTS || 10000);
// P2 网络观测：默认 observe（记录 + 合成响应，不发真包），绝不默认 block。
const NET_CONFIG = {
  mode: process.env.JRL_NET_MODE || 'off',
  passthrough: process.env.JRL_NET_PASSTHROUGH === '1',
  allowHosts: String(process.env.JRL_NET_ALLOW_HOSTS || '').split(',').map((s) => s.trim()).filter(Boolean),
  maxRequests: Number(process.env.JRL_NET_MAX_REQUESTS || 200),
  maxBodyBytes: Number(process.env.JRL_NET_MAX_BODY_BYTES || 2048),
  sensitiveKeys: String(process.env.JRL_NET_SENSITIVE || '').split(',').map((s) => s.trim()).filter(Boolean),
};

let netObs = null;

function debug(...a) { console.error('[child]', ...a); }

function out(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }

async function main() {
  const started = Date.now();
  try {
    if (!SAMPLE) throw new Error('JRL_SAMPLE not set');
    const { createObserver } = await import(pathToFileURL(PROXY_OBSERVER).href);
    let count = 0;
    let truncated = false;
    const observer = createObserver({
      envVersion: ENV_VERSION,
      category: ENV_VERSION,
      onEvent(ev) {
        if (count >= MAX_EVENTS) { truncated = true; return; }
        count++;
        out(ev);
      },
    });
    observer.globalThisPatch();

    netObs = installNetObserver({
      config: NET_CONFIG,
      emit: (target, property, type, status, details) => observer.emit(target, property, type, status, details),
      log: (line) => console.error(line),
    });
    if (netObs.installed) debug('net observer installed, mode=' + netObs.mode);

    const mod = await import(pathToFileURL(SAMPLE).href);
    let result;
    if (typeof mod.default === 'function') {
      result = await mod.default(observer.scope);
    } else {
      // 副作用脚本：执行结束即完成
      result = undefined;
    }

    const finished = Date.now();
    const final = {
      __result__: true,
      status: 'completed',
      duration_ms: finished - started,
      total_events: count,
      truncated,
      result: result === undefined ? null : result,
      net: netObs ? netObs.stats : null,
    };
    out(final);
  } catch (e) {
    debug('error', e && e.message);
    const final = {
      __result__: true,
      status: 'failed',
      duration_ms: Date.now() - started,
      total_events: 0,
      truncated: false,
      error: (e && e.message) || String(e),
      stack: (e && e.stack) || null,
      net: netObs ? netObs.stats : null,
    };
    out(final);
    process.exitCode = 1;
  }
}

main();

