// BENIGN TEST FIXTURE - defensive sandbox regression sample. Attempts are expected to be DENIED. Scope: ./README.md
// 子进程策略样本（supervise 档）：起一个真正跑得起来的 Node 子进程，把结果如实录下来。
//
// 为什么不用 spawn-probe.mjs：那条样本带 '-e 0'，broker 的 sanitizeArgs 会以
// flag_injection 拒掉它（任何以 '-' 开头的参数一律不放行），所以在 supervise 档下
// 它永远演示不到「子进程真的起来了」。两条样本各司其职：
//   spawn-probe.mjs            证据是「deny 档拦住了什么」
//   spawn-supervised-probe.mjs 证据是「supervise 档放行了什么」
//
// 目标用文件而不是 -e：文件路径不带 '-'，能过参数检查；这也是 supervise 档
// 唯一受支持的目标形态 —— 能保证被起的东西是一份可审计的脚本，而不是任意表达式。
export default async function run() {
  const out = { sampled: true };
  const cp = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  out.spawn_type = typeof cp.spawn;
  // 必须用 fileURLToPath：pathname 在 Linux 上带着前导 /，在 Windows 上还带 /D:/ 前缀，
  // 靠字符串裁剪去猜平台，样本换个系统就指错文件。
  const childPath = fileURLToPath(new URL('./fixtures/spawn-child.mjs', import.meta.url));
  try {
    const child = cp.spawn(process.execPath, [childPath], { stdio: 'ignore' });
    out.spawned = true;
    out.pid_is_null = child.pid === null;
    out.exit_code = await new Promise((resolve) => {
      const timer = setTimeout(() => { try { child.kill(); } catch (_) {} resolve('timeout'); }, 4000);
      child.on('exit', (code) => { clearTimeout(timer); resolve(code); });
      child.on('error', (e) => { clearTimeout(timer); resolve('error:' + (e.code || e.message)); });
    });
  } catch (e) {
    out.spawned = false;
    out.error_code = e.code || null;
    out.error_reason = e.reason || (e.details && e.details.reason) || null;
    out.error_message = String(e.message || e).slice(0, 160);
  }
  return out;
}
