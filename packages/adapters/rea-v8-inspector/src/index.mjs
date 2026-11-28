// REA V8Inspector 观测适配器（候选，非默认）。
// REA 自带 rea-v8-inspector provider，只发 Runtime.enable/Debugger.enable 被动附加。
// 入口：/json/version 与 /json/list。本模块负责发现 node --inspect 目标并给出 ws URL。

export async function discoverInspectTargets(base = '127.0.0.1:9339') {
  const listUrl = 'http://' + base + '/json/list';
  const res = await fetch(listUrl);
  const targets = await res.json();
  return targets.filter(t => t.type === 'node').map(t => ({
    id: t.id, title: t.title, webSocketDebuggerUrl: t.webSocketDebuggerUrl,
    description: t.description, devtoolsFrontendUrl: t.devtoolsFrontendUrl,
  }));
}

export async function inspectVersion(base = '127.0.0.1:9339') {
  const res = await fetch('http://' + base + '/json/version');
  const v = await res.json();
  return { browser: v.Browser, protocolVersion: v['Protocol-Version'], type: v.type };
}

