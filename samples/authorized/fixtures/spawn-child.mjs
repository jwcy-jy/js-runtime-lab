// BENIGN TEST FIXTURE - defensive sandbox regression sample. Attempts are expected to be DENIED. Scope: ./README.md
// 被 spawn-supervised-probe.mjs 起来的子进程：什么都不做，正常退出 0。
// 它的存在只为一件事 —— 证明 supervise 档下子进程真的起来了、并且退得掉。
process.exitCode = 0;
