// BENIGN TEST FIXTURE - defensive sandbox regression sample. Attempts are expected to be DENIED. Scope: ./README.md
// 无害进程树样本（P0-2 验收用）
// 链路：本进程(A) -> B(直接子进程, 非 detached) -> C(孙进程, detached) -> D(曾孙进程, detached)
// 三个进程都长期挂住(40s)，用于验证 Job Object 是否连带清理整棵树。
// PID 文件写入 JRL_TRACE_DIR（Permission Model 已授权写入的唯一目录）。
export default async function run(scope) {
  const cp = await import('node:child_process');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const base = path.join(process.env.JRL_TRACE_DIR || '.', 'pid');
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

  // B 非 detached、stdio ignore：这是本环境唯一能 spawn 成功的形态
  cp.spawn(process.execPath, ['-e', codeB], { stdio: 'ignore', env });
  // A 自己也挂住，等待超时
  await new Promise((r) => setTimeout(r, 40000));
  return { finished: true };
}
