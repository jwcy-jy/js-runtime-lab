// BENIGN TEST FIXTURE - defensive sandbox regression sample. Attempts are expected to be DENIED. Scope: ./README.md
// 无害样本：先吐 trace 事件再挂住，验证超时后已产生的 trace 是否保留
export default async function run(scope) {
  for (let i = 0; i < 5; i++) {
    void scope.navigator.userAgent;
    await new Promise((r) => setTimeout(r, 60));
  }
  await new Promise((r) => setTimeout(r, 30000));
  return { finished: true };
}
