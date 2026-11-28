import { runTask, loadConfigFile, buildChildArgs, buildChildEnv, probeSandbox } from '../../../apps/runtime-host/src/index.mjs';
import fs from 'node:fs';
const cfg = await loadConfigFile('./config/default.json');
const out = {};

// 1) Job Object 宿主可用性
out.sandbox = await probeSandbox();

// 2) 实际下发的 Node 参数（证明 Permission Model 真实启用）
out.child_args = buildChildArgs({ sample: './samples/authorized/probe-perm.mjs', traceDir: './traces/p01-perm', cfg });

// 3) 环境变量白名单实际放行项
const env = buildChildEnv({ JRL_SAMPLE: 'x' });
out.env_allowlist = Object.keys(env).sort();
out.env_allowlist_count = Object.keys(env).length;
out.full_process_env_count = Object.keys(process.env).length;

// 4) 实际执行权限探测样本
const r = await runTask({ taskId: 'p01-perm-' + Date.now(), sample: './samples/authorized/probe-perm.mjs', envVersion: 'v2', cfg, traceDir: './traces/p01-perm' });
out.perm_task = { status: r.status, sandbox: r.sandbox, exit_code: r.exit_code };
const res = JSON.parse(fs.readFileSync('./traces/p01-perm/result.json','utf8'));
out.perm_result = JSON.parse(res.stdout).result;

// 5) 并发闸门：4 个 1.2s 任务，maxConcurrency=2 → 总时长应约 2.4s 而非 1.2s
const cfg2 = JSON.parse(JSON.stringify(cfg));
cfg2.runtime.maxConcurrency = 2;
cfg2.runtime.maxRuntimeMs = 15000;
const t0 = Date.now();
await Promise.all([1,2,3,4].map((i) => runTask({ taskId: 'conc-' + i + '-' + Date.now(), sample: './samples/authorized/sleep.mjs', envVersion: 'v2', cfg: cfg2, traceDir: './traces/conc-' + i })));
out.concurrency = { tasks: 4, limit: 2, wall_ms: Date.now() - t0 };

fs.writeFileSync('./traces/p01-evidence.json', JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));