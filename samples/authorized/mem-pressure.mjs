// BENIGN TEST FIXTURE - defensive sandbox regression sample. Attempts are expected to be DENIED. Scope: ./README.md
// 无害内存压力样本：分块分配直到被限制打断，用于验证 Job Object 内存上限在运行中生效
export default async function run() {
  const blocks = [];
  const rss = [];
  let i = 0;
  for (i = 1; i <= 60; i++) {
    blocks.push(Buffer.alloc(8 * 1024 * 1024, 1));
    rss.push(Math.round(process.memoryUsage().rss / 1048576));
    await new Promise((r) => setTimeout(r, 10));
  }
  return { allocated_blocks: blocks.length, peakMb: rss[rss.length - 1], rss };
}
