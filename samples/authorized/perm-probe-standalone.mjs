// BENIGN TEST FIXTURE - defensive sandbox regression sample. Attempts are expected to be DENIED. Scope: ./README.md
// 独立权限探测（不依赖 Job Object）
import fs from 'node:fs';
const r = {};
try { fs.readFileSync('C:/Windows/win.ini'); r.read_denied = false; } catch (e) { r.read_denied = true; r.read_code = e.code; }
try { const cp = await import('node:child_process'); cp.execSync('cmd /c echo x', { stdio: 'ignore' }); r.spawn_denied = false; } catch (e) { r.spawn_denied = true; r.spawn_code = e.code; }
try { fs.writeFileSync('C:/Windows/Temp/jrl-x.txt','x'); r.write_denied = false; } catch (e) { r.write_denied = true; r.write_code = e.code; }
console.log(JSON.stringify(r));
