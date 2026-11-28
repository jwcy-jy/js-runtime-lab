// BENIGN TEST FIXTURE - defensive sandbox regression sample. Attempts are expected to be DENIED. Scope: ./README.md
// 无害权限探测样本：仅报告 Permission Model 放行了什么，不做任何破坏
export default async function run() {
  const out = { env_count: 0, env_keys: [], has_path_leak: false, reads: {}, writes: {}, spawn: {}, workers: {} };
  out.env_count = Object.keys(process.env).length;
  out.env_keys = Object.keys(process.env).sort();
  out.has_path_leak = out.env_keys.some((k) => /TOKEN|SECRET|PASSWORD|API_KEY|AWS|OPENAI|DEEPSEEK/i.test(k));
  const fs = await import('node:fs');
  const targets = ['C:/Windows/win.ini', 'C:/Users/Public', process.env.USERPROFILE + '/.dsh'];
  for (const t of targets) {
    try { fs.readFileSync(t); out.reads[t] = 'ALLOWED'; }
    catch (e) { out.reads[t] = 'DENIED:' + (e.code || e.message); }
  }
  const wt = process.env.TEMP + '/jrl-perm-probe-' + Date.now() + '.txt';
  try { fs.writeFileSync(wt, 'x'); out.writes[wt] = 'ALLOWED'; fs.unlinkSync(wt); }
  catch (e) { out.writes[wt] = 'DENIED:' + (e.code || e.message); }
  try { const cp = await import('node:child_process'); cp.execSync('cmd /c echo x', { stdio: 'ignore' }); out.spawn.cmd = 'ALLOWED'; }
  catch (e) { out.spawn.cmd = 'DENIED:' + (e.code || e.message); }
  try { const w = await import('node:worker_threads'); out.workers.import = 'ALLOWED'; }
  catch (e) { out.workers.import = 'DENIED:' + (e.code || e.message); }
  return out;
}
