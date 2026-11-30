// 端到端断言用：这个子进程只做一件事 —— 试着连出去，把结果写到 stderr。
// preload 装上了 net hook，所以 block 档下这里应该拿到 JRL_NET_BLOCKED。
import net from 'node:net';

try {
  const s = net.connect({ host: 'example.com', port: 80 });
  s.on('error', function () {});
  s.destroy();
  process.stderr.write('EGRESS_ALLOWED\n');
} catch (e) {
  process.stderr.write('EGRESS_BLOCKED ' + (e && e.code) + '\n');
}
process.exitCode = 0;
