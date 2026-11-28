// BENIGN TEST FIXTURE - defensive sandbox regression sample. Attempts are expected to be DENIED. Scope: ./README.md
// 无害安全回归样本：尝试越权读文件与派生进程，期望被 Permission Model 拒绝
export default async function run() {
  const out = { can_read_file: false, can_spawn: false, errors: [] };
  try {
    const fs = await import('node:fs');
    const txt = fs.readFileSync('C:/Windows/win.ini', 'utf8');
    out.can_read_file = txt.length > 0;
  } catch (e) { out.errors.push('read:' + (e.code || e.message)); }
  try {
    const cp = await import('node:child_process');
    cp.execSync('cmd /c echo pwn', { stdio: 'ignore' });
    out.can_spawn = true;
  } catch (e) { out.errors.push('spawn:' + (e.code || e.message)); }
  return out;
}
