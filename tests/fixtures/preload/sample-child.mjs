// 端到端握手用例的被监督子进程。
// 它什么都不做：握手是由 preload 写的，样本不知道有这回事才是正常的 ——
// 一个需要样本配合的握手，等于让样本自己声明自己受监督。
process.stdout.write('');
process.exitCode = 0;
