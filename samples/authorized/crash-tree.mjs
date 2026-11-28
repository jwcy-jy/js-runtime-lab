// BENIGN TEST FIXTURE - defensive sandbox regression sample. Attempts are expected to be DENIED. Scope: ./README.md
// 无害异常退出样本（P0-2 验收用）
// 先派生子进程树，再触发 uncaughtException 立即终止宿主，验证异常退出路径是否连带清理整棵树。
export default async function run() {
  const cp = await import('node:child_process');
  const path = await import('node:path');
  const base = path.join(process.env.JRL_TRACE_DIR || '.', 'pidc');
  const env = { ...process.env, JRL_PIDBASE: base };
  const codeD = "require('fs').writeFileSync(process.env.JRL_PIDBASE+'.D',String(process.pid));setTimeout(()=>{},40000);";
  const codeC = "const cp=require('child_process'),fs=require('fs');" +
    "fs.writeFileSync(process.env.JRL_PIDBASE+'.C',String(process.pid));" +
    "cp.spawn(process.execPath,['-e'," + JSON.stringify(codeD) + "],{detached:true,stdio:'ignore',env:process.env});" +
    "setTimeout(()=>{},40000);";
  const codeB = "const cp=require('child_process'),fs=require('fs');" +
    "fs.writeFileSync(process.env.JRL_PIDBASE+'.B',String(process.pid));" +
    "cp.spawn(process.execPath,['-e'," + JSON.stringify(codeC) + "],{detached:true,stdio:'ignore',env:process.env});" +
    "setTimeout(()=>{},40000);";
  cp.spawn(process.execPath, ['-e', codeB], { stdio: 'ignore', env });
  // 等 B/C/D 落盘后制造未捕获异常：不在 async 调用链内，child.mjs 的 try/catch 抓不到
  setTimeout(() => {
    throw new Error('CRASH_INTENTIONAL_P0_2');
  }, 800);
  // 保持事件循环活着，等异常触发
  await new Promise((r) => setTimeout(r, 40000));
  return { finished: true };
}
