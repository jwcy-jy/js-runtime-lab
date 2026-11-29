// BENIGN TEST FIXTURE - defensive sandbox regression sample. Attempts are expected to be DENIED. Scope: ./README.md
// 授权样本：只发两类出站请求，用来验证 P2 网络观测层是否真的看得见。
// 不发真实敏感数据，也不依赖外网 —— observe 模式下请求根本不会被发出去。
export default async function run() {
  const out = { fetch: null, xhr: null, viaWindow: null };

  // 1) 全局 fetch
  try {
    const res = await fetch('https://api.example.com/v1/config?app=jrl-demo', {
      method: 'GET',
      headers: { 'x-client': 'js-runtime-lab', accept: 'application/json' },
    });
    const text = await res.text();
    out.fetch = { status: res.status, synthetic: res.headers.get('x-jrl-net'), bytes: text.length };
  } catch (e) {
    out.fetch = { error: e.code || (e && e.message) || 'unknown' };
  }

  // 2) fetch POST，带一个 JSON body，验证 body 是否被记录/脱敏
  try {
    const res = await fetch('https://collector.example.net/v1/beacon', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'demo', page: '/index.html', ts: 1700000000000 }),
    });
    out.post = { status: res.status };
  } catch (e) {
    out.post = { error: e.code || (e && e.message) || 'unknown' };
  }

  // 3) XMLHttpRequest —— 先探能力，不假定它存在。
  //    原生 Node 没有这个对象，观测层按约定不会伪造它（伪造会让样本误判自己的能力），
  //    所以这里必须先看 typeof，否则直接 ReferenceError 把整轮观测打断。
  //    要测 XHR 分支，由宿主或测试自行注入 polyfill。
  if (typeof XMLHttpRequest !== 'function') {
    out.xhr = { skipped: 'XMLHttpRequest not present in this environment' };
  } else {
    out.xhr = await new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      const states = [];
      xhr.onreadystatechange = () => states.push(xhr.readyState);
      xhr.onload = () => resolve({ status: xhr.status, states, head: String(xhr.responseText).slice(0, 60) });
      xhr.onerror = () => resolve({
        status: xhr.status,
        states,
        error: (xhr._blockedError && xhr._blockedError.code) || 'network_error',
      });
      xhr.open('GET', 'https://api.example.com/v1/xhr-probe');
      xhr.setRequestHeader('x-lab', 'probe');
      xhr.send();
    });
  }

  // 4) window.fetch —— 验证叠层 Proxy 是否把 hook 透到 window 上
  try {
    if (typeof window !== 'undefined' && typeof window.fetch === 'function') {
      const res = await window.fetch('https://api.example.com/v1/via-window');
      out.viaWindow = { status: res.status };
    } else {
      out.viaWindow = { error: 'window.fetch not reachable' };
    }
  } catch (e) {
    out.viaWindow = { error: e.code || (e && e.message) || 'unknown' };
  }

  return out;
}
