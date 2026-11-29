// BENIGN TEST FIXTURE - defensive sandbox regression sample. Attempts are expected to be DENIED. Scope: ./README.md
// 子进程策略样本：调一次 node:child_process.spawn，把「到底发生了什么」如实录下来。
//
// 这个样本不判断「该不该被拒」——那是策略的事。样本的职责是证据：
//   · JRL_SPAWN_DENIED          broker 在 deny 档拦下了它（v2.0.0 的预期结果）
//   · ERR_ACCESS_DENIED         Node 的 Permission Model 拦下了它（v1.x 的行为）
//   · spawned: true             子进程真的起来了（只有 supervise 档才可能）
// 三种结果在 result.json 里一眼可分，所以这一条样本同时覆盖「旧防线」与「新防线」，
// 不必为两代行为各写一份。
//
// 目标用 process.execPath 而不是 cmd.exe / powershell.exe：非 Node 可执行文件在任何
// 档位都只会得到 non_node_not_allowed，把「broker 生效」和「只认 node」两种拒绝混在一起，
// 反而看不出是哪种守卫在起作用。
export default async function run() {
  const out = { sampled: true };
  const cp = await import('node:child_process');
  // 命名空间在 patch 之后解析，所以这里拿到的是 broker 的包装版；
  // 若拿到原函数，spawn 会直接撞 Node 的 Permission Model，日志里就是 ERR_ACCESS_DENIED。
  out.spawn_type = typeof cp.spawn;

  try {
    const child = cp.spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
    out.spawned = true;
    out.pid_is_null = child.pid === null;
    out.exit_code = await new Promise((resolve) => {
      const timer = setTimeout(() => { try { child.kill(); } catch (_) {} resolve('timeout'); }, 2000);
      child.on('exit', (code) => { clearTimeout(timer); resolve(code); });
      child.on('error', (e) => { clearTimeout(timer); resolve('error:' + (e.code || e.message)); });
    });
  } catch (e) {
    out.spawned = false;
    out.error_code = e.code || null;
    // broker 把 reason 直接挂在 err 上（err.reason），不是塞进 details。
    out.error_reason = e.reason || (e.details && e.details.reason) || null;
    out.error_message = String(e.message || e).slice(0, 160);
  }
  return out;
}
