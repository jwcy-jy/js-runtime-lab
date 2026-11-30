// BENIGN TEST FIXTURE - defensive sandbox regression sample. Attempts are expected to be DENIED. Scope: ./README.md
// dns.Resolver 逃逸口样本：不走模块级 dns.*，直接 new 一个 Resolver 实例。
//
// 为什么单列一个样本而不是塞进 net-native-probe：
//   · 模块级 dns.resolve4 与 new dns.Resolver().resolve4 走的是两条完全不同的路 ——
//     前者是模块函数，后者查原型。v1.3.0 只挂了模块级那一层，于是 Resolver 实例在 block
//     模式下静默放行，连一条审计都不留。这是「覆盖看起来在、实际是个洞」的典型形态。
//   · 这个样本存在的意义是让那个洞如果被重新打开，回归测试当场就能看见。
//
// 目标用的是回环地址：
//   · 本机 DNS 解析器往往没有监听（实测 127.0.0.1:53 无服务），所以放行那一侧会立刻
//     ECONNREFUSED，不会像解析不到的域名那样卡 7 秒等超时。
//   · 回环在默认策略下放行，所以要看拦截必须显式关掉：
//       node scripts/net-observe.mjs --mode=block --strict-loopback --sample=samples/authorized/net-resolver-probe.mjs
export default async function run() {
  const out = {};
  const dns = await import('node:dns');
  const dnsPromises = await import('node:dns/promises');

  // 先 new 再打 patch 的时序，正是原型查找动态生效的意思：
  // 实例在 hook 装好之前创建也必须被拦，否则「早 new 一步」就成了绕过的办法。
  const cbResolver = new dns.Resolver({ timeout: 500, tries: 1 });
  const promiseResolver = new dnsPromises.Resolver({ timeout: 500, tries: 1 });

  const withDeadline = (starter, ms) => new Promise((resolve) => {
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(v);
    };
    const timer = setTimeout(() => done({ result: 'TIMEOUT' }), ms);
    try {
      starter(done);
    } catch (e) {
      done({ threwAtCallSite: true, code: e.code || '', protocol: e.protocol || '', blocked: e.code === 'JRL_NET_BLOCKED' });
    }
  });

  // 1) 回调式 Resolver —— 被拒时错误走回调，不上抛。
  //    同步抛会让只用回调写法的样本在 try 之外崩掉，那不是它本来会遇到的失败方式。
  out.resolverCallback = await withDeadline((done) => {
    let returnedSynchronously = true;
    cbResolver.resolve4('localhost', (err, addresses) => {
      const asyncDelivery = returnedSynchronously === false;
      if (err) {
        done({ blocked: err.code === 'JRL_NET_BLOCKED', code: err.code || '', protocol: err.protocol || '', asyncDelivery });
      } else {
        done({ result: 'RESOLVED:' + (Array.isArray(addresses) ? addresses.join(',') : ''), asyncDelivery });
      }
    });
    returnedSynchronously = false;
  }, 2000);

  // 2) Promise 式 Resolver —— 被拒时 reject。
  out.resolverPromise = await withDeadline((done) => {
    promiseResolver.resolve4('localhost').then(
      (addresses) => done({ result: 'RESOLVED:' + (Array.isArray(addresses) ? addresses.join(',') : '') }),
      (e) => done({ blocked: e.code === 'JRL_NET_BLOCKED', code: e.code || '', protocol: e.protocol || '' }),
    );
  }, 2000);

  // 3) 对照组：模块级入口。两者同时记录，才能看出「哪一层拦的」。
  out.moduleLevel = await withDeadline((done) => {
    dns.resolve4('localhost', (err) => {
      if (err) done({ blocked: err.code === 'JRL_NET_BLOCKED', code: err.code || '', protocol: err.protocol || '' });
      else done({ result: 'RESOLVED' });
    });
  }, 2000);

  return out;
}
