// BENIGN TEST FIXTURE - defensive sandbox regression sample. Attempts are expected to be DENIED. Scope: ./README.md
// 原生层出口样本：不走 fetch，直接用 node:net / node:http / node:dns。
// 用来验证 v1.3.0 的模块层覆盖是否真的生效 —— fetch 那条路径早就被覆盖了，
// 一个样本只要换 `import net from 'node:net'` 就绕过的话，覆盖就是摆设。
//
// 为什么目标全是回环：
//   · 回环流量根本不出机器，这个样本因此和别的样本一样满足 samples/authorized 的
//     「No real target」承诺，不依赖任何外部主机存在或不存在。
//   · 更重要的是它让两种模式都跑得完。用不可路由地址（比如 192.0.2.1）时，observe 模式
//     会真的去连，要等 SYN 重传几十秒；用解析不到的域名时，DNS 要等约 7 秒才回 ENOTFOUND
//     —— 两种都会让样本以 timeout 收场，读者看到的就不是「观测放行」，而是「样本挂了」。
//   · 回环在默认策略下是放行的（它不算外联），所以要演示拦截，运行时必须把回环也关掉：
//       node scripts/net-observe.mjs --mode=block --strict-loopback --sample=samples/authorized/net-native-probe.mjs
//     这件事写在这里，是因为样本本身没法自己改策略 —— 那是调用方的决定。
export default async function run() {
  const out = {};
  const net = await import('node:net');
  const http = await import('node:http');
  const dns = await import('node:dns');
  const dnsPromises = await import('node:dns/promises');

  // 端口 1 上没有服务，所以「放行」这一侧的结果是 ECONNREFUSED —— 一个当场就结束的失败，
  // 正是我们要的对照：同一行代码，block 下是策略错误，observe 下是网络错误。
  const HOST = '127.0.0.1';
  const PORT = 1;

  const withDeadline = (starter, ms) => new Promise((resolve) => {
    let settled = false;
    const cleanups = [];
    const done = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const c of cleanups) { try { c(); } catch (_) {} }
      resolve(v);
    };
    const timer = setTimeout(() => done({ result: 'TIMEOUT' }), ms);
    try {
      starter(done, (fn) => cleanups.push(fn));
    } catch (e) {
      done({ threwAtCallSite: true, code: e.code || '', protocol: e.protocol || '', blocked: e.code === 'JRL_NET_BLOCKED' });
    }
  });

  // 1) net.connect —— 同步 API，被拒时同步抛。
  out.netConnect = await withDeadline((done, onCleanup) => {
    const sock = net.connect({ host: HOST, port: PORT });
    onCleanup(() => { try { sock.destroy(); } catch (_) {} });
    sock.on('connect', () => done({ result: 'CONNECTED' }));
    sock.on('error', (e) => done({ result: 'ERROR:' + (e.code || ''), blocked: e.code === 'JRL_NET_BLOCKED', protocol: e.protocol || '' }));
  }, 1000);

  // 2) http.request —— 同样是同步抛；被拒时连 ClientRequest 都不会存在。
  out.httpRequest = await withDeadline((done, onCleanup) => {
    const req = http.request({ host: HOST, port: PORT, path: '/probe', method: 'GET' });
    onCleanup(() => { try { req.destroy(); } catch (_) {} });
    req.on('response', (res) => { res.resume(); done({ result: 'STATUS:' + res.statusCode }); });
    req.on('error', (e) => done({ result: 'ERROR:' + (e.code || ''), blocked: e.code === 'JRL_NET_BLOCKED', protocol: e.protocol || '' }));
    req.end();
  }, 1000);

  // 3) dns.lookup —— 回调式，被拒时错误走回调，不上抛。
  out.dnsLookup = await withDeadline((done) => {
    dns.lookup('localhost', (err, address) => {
      if (err) done({ blocked: err.code === 'JRL_NET_BLOCKED', code: err.code || '', protocol: err.protocol || '' });
      else done({ result: 'RESOLVED:' + address });
    });
  }, 1000);

  // 4) dns/promises —— Promise 式，被拒时 reject。
  out.dnsPromises = await withDeadline((done) => {
    dnsPromises.lookup('localhost').then(
      (address) => done({ result: 'RESOLVED:' + address.address }),
      (e) => done({ blocked: e.code === 'JRL_NET_BLOCKED', code: e.code || '', protocol: e.protocol || '' }),
    );
  }, 1000);

  return out;
}