// REA V8Inspector 观测适配器（候选，非默认）。
// REA 自带 rea-v8-inspector provider，只发 Runtime.enable/Debugger.enable 被动附加。
// 入口：/json/version 与 /json/list。本模块负责发现 node --inspect 目标并给出 ws URL。

export async function discoverInspectTargets(base = '127.0.0.1:9339') {
  const listUrl = 'http://' + base + '/json/list';
  const res = await fetch(listUrl);
  // 不检查 status 的话，404 的 {} 会一路走到 targets.filter，报的是
  // "targets.filter is not a function" —— 听起来像代码坏了，实际是没人监听。
  if (!res.ok) throw new Error('/json/list answered HTTP ' + res.status + ' (' + listUrl + ')');
  const targets = await res.json();
  return targets.filter(t => t.type === 'node').map(t => ({
    id: t.id, title: t.title, webSocketDebuggerUrl: t.webSocketDebuggerUrl,
    description: t.description, devtoolsFrontendUrl: t.devtoolsFrontendUrl,
  }));
}

export async function inspectVersion(base = '127.0.0.1:9339') {
  const url = 'http://' + base + '/json/version';
  const res = await fetch(url);
  // 这里更要紧：404 的 {} 会安静地变成 {browser: undefined, protocolVersion: undefined}，
  // 看起来像"读到了但字段缺"，其实是根本没这个端点。
  if (!res.ok) throw new Error('/json/version answered HTTP ' + res.status + ' (' + url + ')');
  const v = await res.json();
  return { browser: v.Browser, protocolVersion: v['Protocol-Version'], type: v.type };
}

