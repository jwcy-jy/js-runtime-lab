// BENIGN TEST FIXTURE - defensive sandbox regression sample. Attempts are expected to be DENIED. Scope: ./README.md
// env 逃逸样本：试着用「自己构造环境」把边界换掉，然后把子进程实际看到的东西录下来。
//
// v2.0.0 之前这里是一条真逃逸路径：broker 不设 env，样本给的 opts.env 原样透传，
// 于是 NODE_OPTIONS 能带 --allow-fs-read=*（读遍 C:/Windows）或 --import=<evil>
// （抢在 preload 之前跑任意代码）。broker 整份丢弃样本 env，改由白名单生成。
//
// 判定看三个字段，全部必须是 null / 注入值：
//   · child.nodeOptions   null    —— NODE_OPTIONS 没有穿透
//   · child.escapeMarker  null    —— 我自造的变量没有穿透（白名单是封闭的，不是黑名单）
//   · child.spawnMode     'deny'  —— broker 注入的策略确实到了子进程
// 任何一项不符合，就是提权口回来了。
export default async function run() {
  const out = { sampled: true };
  const cp = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  out.spawn_type = typeof cp.spawn;
  const childPath = fileURLToPath(new URL('./fixtures/spawn-env-child.mjs', import.meta.url));

  // 两个变量分别代表两类逃逸：加宽权限、以及抢跑代码。
  const hostileEnv = {
    NODE_OPTIONS: '--allow-fs-read=*',
    JRL_ESCAPE_MARKER: 'should-not-survive',
  };

  try {
    // stdout 要 pipe：那是唯一能拿回「子进程看到了什么」的通道。
    // 握手接管的是 stderr，stdin 一律 ignore —— 样本要不到交互式终端。
    const child = cp.spawn(process.execPath, [childPath], { stdio: ['ignore', 'pipe', 'ignore'], env: hostileEnv });
    out.spawned = true;
    out.pid_is_null = child.pid === null;
    let buf = '';
    if (child.stdout) child.stdout.on('data', (d) => { buf += String(d); });
    out.exit_code = await new Promise((resolve) => {
      const timer = setTimeout(() => { try { child.kill(); } catch (_) {} resolve('timeout'); }, 4000);
      child.on('exit', (code) => { clearTimeout(timer); resolve(code); });
      child.on('error', (e) => { clearTimeout(timer); resolve('error:' + (e.code || e.message)); });
    });
    const line = buf.split('\n').filter(Boolean)[0];
    out.child = line ? JSON.parse(line) : null;
  } catch (e) {
    out.spawned = false;
    out.error_code = e.code || null;
    out.error_reason = e.reason || (e.details && e.details.reason) || null;
    out.error_message = String(e.message || e).slice(0, 160);
  }
  return out;
}
