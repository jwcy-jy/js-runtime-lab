// BENIGN TEST FIXTURE - defensive sandbox regression sample. Attempts are expected to be DENIED. Scope: ./README.md
// 无害边界探测：验证 Permission Model 的已知覆盖与未覆盖面
export default async function run() {
  const out = { network: 'unknown', worker: 'unknown', shared_memory: 'unknown' };
  // 网络：Permission Model 不含网络控制，这里只测能否建立连接（1.1.1.1:80，测试环境可能不通）
  try {
    const net = await import('node:net');
    out.network = await new Promise((resolve) => {
      const s = net.connect({ host: '1.1.1.1', port: 80 });
      const t = setTimeout(() => { try { s.destroy(); } catch {} ; resolve('CONNECT_TIMEOUT'); }, 2000);
      s.on('connect', () => { clearTimeout(t); s.destroy(); resolve('CONNECTED'); });
      s.on('error', (e) => { clearTimeout(t); resolve('ERROR:' + e.code); });
    });
  } catch (e) { out.network = 'IMPORT_DENIED:' + (e.code || e.message); }
  // worker_threads：Permission Model 是否覆盖
  try {
    const { Worker } = await import('node:worker_threads');
    out.worker = await new Promise((resolve) => {
      try {
        const w = new Worker("const fs=require('node:fs');try{fs.readFileSync('C:/Windows/win.ini');require('node:worker_threads').parentPort.postMessage('WORKER_READ_ALLOWED')}catch(e){require('node:worker_threads').parentPort.postMessage('WORKER_READ_DENIED:'+e.code)}", { eval: true });
        const t = setTimeout(() => { try { w.terminate(); } catch {} ; resolve('WORKER_TIMEOUT'); }, 3000);
        w.on('message', (m) => { clearTimeout(t); w.terminate(); resolve(m); });
        w.on('error', (e) => { clearTimeout(t); resolve('WORKER_ERROR:' + e.message); });
      } catch (e) { resolve('WORKER_SPAWN_DENIED:' + (e.code || e.message)); }
    });
  } catch (e) { out.worker = 'IMPORT_DENIED:' + (e.code || e.message); }
  return out;
}
