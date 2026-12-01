// 智能路由器：按文件扩展名把样本路由到执行器。规则优先 + AI 辅助 + 失败回退 + 人工复核。

const ROUTES = [
  { exts: ['.js', '.mjs', '.cjs'], engine: 'runtime', label: 'Node22 Runtime' },
  { exts: ['.wasm'], engine: 'rea', label: 'REA' },
  { exts: ['.apk'], engine: 'rea', label: 'REA/JADX' },
  { exts: ['.exe', '.dll', '.bin'], engine: 'rea', label: 'REA/Ghidra' },
  { exts: ['.pcap', '.pcapng'], engine: 'pcap', label: 'PCAP' },
];

export function routeByExt(file) {
  const i = file.lastIndexOf('.');
  const ext = i >= 0 ? file.slice(i).toLowerCase() : '';
  const hit = ROUTES.find(r => r.exts.includes(ext));
  if (hit) return { file, engine: hit.engine, label: hit.label, matched: true };
  return { file, engine: null, label: 'unknown', matched: false };
}

// 编排函数：给定样本路径，决定执行引擎。失败可回退 runtime（若为 JS）。
export function decide(file, opts = {}) {
  const route = routeByExt(file);
  const { allowFallback = true } = opts;
  if (!route.matched && allowFallback && /\.(js|mjs|cjs)$/i.test(file)) {
    return { ...route, engine: 'runtime', label: 'Node22 Runtime (fallback)', matched: true };
  }
  return route;
}

// 不做无限重试：最多 retryLimit 次，失败后转人工复核。
// 额度必须落在返回函数内部：原先 attempts 声明在外面，跨调用共享同一个计数器，
// 第一次跑完就耗尽，第二次起 while 一次都不进、函数没有 return，调用方拿到
// undefined 会当成「跑完了没结果」——比抛错更难查。
// 耗尽时一律返回带 error 的对象，任何路径都不返回 undefined。
export function withRetryLimit(run, retryLimit = 1) {
  const limit = Number.isInteger(retryLimit) && retryLimit > 0 ? retryLimit : 1;
  return async function(...args) {
    let attempts = 0;
    let lastError = null;
    while (attempts < limit) {
      attempts++;
      try { return await run(...args); }
      catch (e) { lastError = e; }
    }
    const message = (lastError && lastError.message) || String(lastError || 'retry limit reached');
    return { error: message, attempts, humanReview: true };
  };
}
