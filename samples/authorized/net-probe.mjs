// BENIGN TEST FIXTURE - defensive sandbox regression sample. Attempts are expected to be DENIED. Scope: ./README.md
// 无害网络探测：验证 Permission Model 是否控制网络出站
export default async function run() {
  const out = { connect: 'unknown', http: 'unknown' };
  const net = await import('node:net');
  out.connect = await new Promise((resolve) => {
    const s = net.connect({ host: '1.1.1.1', port: 80 });
    const t = setTimeout(() => { try { s.destroy(); } catch {} ; resolve('TIMEOUT'); }, 3000);
    s.on('connect', () => { clearTimeout(t); s.destroy(); resolve('CONNECTED'); });
    s.on('error', (e) => { clearTimeout(t); resolve('ERROR:' + e.code); });
  });
  try {
    const http = await import('node:http');
    out.http = await new Promise((resolve) => {
      const req = http.request({ host: '1.1.1.1', port: 80, path: '/', method: 'GET', timeout: 3000 }, (res) => {
        resolve('STATUS:' + res.statusCode); res.resume();
      });
      req.on('timeout', () => { req.destroy(); resolve('TIMEOUT'); });
      req.on('error', (e) => resolve('ERROR:' + e.code));
      req.end();
    });
  } catch (e) { out.http = 'IMPORT_DENIED:' + (e.code || e.message); }
  return out;
}
