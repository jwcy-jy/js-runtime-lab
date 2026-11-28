// BENIGN TEST FIXTURE - defensive sandbox regression sample. Attempts are expected to be DENIED. Scope: ./README.md
// 授权测试样本：验证 window/self 别名与 document.title。
export default async function run() {
  return { sameWindow: window === self, title: document.title };
}
