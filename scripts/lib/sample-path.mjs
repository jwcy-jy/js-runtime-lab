// 样本路径的唯一入口：把「用户给的字符串」变成「仓库内 samples/ 下的真实路径」。
//
// 为什么要有这个文件：scripts/run-one.mjs 与 scripts/net-observe.mjs 原来各自
// 写 path.resolve(ROOT, arg) + fs.existsSync，于是 `node scripts/run-one.mjs ../README.md`
// 会把仓库根的 README 当样本喂进运行时。那不是权限边界（进程本来就能读整棵树），
// 但它让「跑的是哪个样本」变成一件靠人记性的事 —— 而 trace 里的 summary.sample
// 只有 basename，事后无法自证来源。
//
// 判定顺序刻意是「先 realpath，再比前缀」：符号链接指到 samples/ 外面时，
// 字符串前缀会放过它，realpath 不会。

import fs from 'node:fs';
import path from 'node:path';

const SAMPLES = 'samples';

function realOrResolved(abs) {
  try {
    return fs.realpathSync.native(abs);
  } catch (_) {
    // 不存在就先按字面解析。存在性由调用方决定要不要报错 —— 这个函数只负责边界，
    // 不替调用方决定「找不到」是不是致命。
    return path.resolve(abs);
  }
}

/**
 * @param {string} root   仓库根（绝对路径）
 * @param {string} arg    用户在命令行给的样本路径
 * @param {{ mustExist?: boolean }} [opts]
 * @returns {string} samples/ 下的绝对路径（已 realpath）
 */
export function resolveSample(root, arg, opts = {}) {
  const mustExist = opts.mustExist !== false;
  // 先把根折成真实路径，再在它下面解析 —— 反过来会踩到 Windows 的短名/大小写：
  // os.tmpdir() 给的可能是 C:\Users\ZHuanZ~1\...，而 realpath 回的是长名，
  // 两边一比就把合法的 samples/ 路径判成越界。
  const realRoot = realOrResolved(root);
  const samplesRoot = realOrResolved(path.join(realRoot, SAMPLES));
  const abs = path.resolve(realRoot, String(arg));
  const real = realOrResolved(abs);

  // Windows 上 D:\repo\Samples 与 D:\repo\samples 是同一个目录，比较前必须折叠大小写；
  // 在 Linux 上折叠也无害（两边都折），所以不做平台分支。
  const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const inside = fold(real) === fold(samplesRoot)
    || fold(real).startsWith(fold(samplesRoot) + path.sep);

  if (!inside) {
    const e = new Error('sample must live under ' + SAMPLES + '/ (got ' + arg + ')');
    e.code = 'SAMPLE_OUTSIDE';
    throw e;
  }
  if (mustExist && !fs.existsSync(real)) {
    const e = new Error('sample not found: ' + real);
    e.code = 'SAMPLE_MISSING';
    throw e;
  }
  return real;
}
