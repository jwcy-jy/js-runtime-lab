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
export function withRetryLimit(run, retryLimit = 1) {
  let attempts = 0;
  return async function(...args) {
    while (attempts < retryLimit) {
      attempts++;
      try { return await run(...args); }
      catch (e) { if (attempts >= retryLimit) return { error: e.message, humanReview: true }; }
    }
  };
}
