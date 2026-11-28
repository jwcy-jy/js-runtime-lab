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

  // 3) XMLHttpRequest
  out.xhr = await new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    const states = [];
    xhr.onreadystatechange = () => states.push(xhr.readyState);
    xhr.onload = () => resolve({ status: xhr.status, states, head: String(xhr.responseText).slice(0, 60) });
    xhr.onerror = () => resolve({ status: xhr.status, states, error: 'network_error' });
    xhr.open('GET', 'https://api.example.com/v1/xhr-probe');
    xhr.setRequestHeader('x-lab', 'probe');
    xhr.send();
  });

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
