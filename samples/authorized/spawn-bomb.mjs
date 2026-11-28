// BENIGN TEST FIXTURE - defensive sandbox regression sample. Attempts are expected to be DENIED. Scope: ./README.md
// 无害派生压力样本：串行 spawn 短命子进程，验证 ActiveProcessLimit 是否在运行中拒绝
export default async function run() {
  const cp = await import('node:child_process');
  const env = { ...process.env };
  const log = [];
  for (let i = 1; i <= 8; i++) {
    try {
      const c = cp.spawn(process.execPath, ['-e', 'setTimeout(()=>{},8000)'], { stdio: 'ignore', env });
      let err = null;
      c.on('error', (e) => { err = (e.code || '') + '|' + e.message; });
      await new Promise((r) => setTimeout(r, 250));
      log.push({ i, pid: c.pid || null, alive: c.exitCode === null && !err, error: err });
    } catch (e) {
      log.push({ i, pid: null, alive: false, error: (e.code || '') + '|' + e.message });
    }
  }
  await new Promise((r) => setTimeout(r, 300));
  const alives = log.filter((x) => x.alive).length;
  return { log, alive_count: alives };
}
