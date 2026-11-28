// 授权测试样本：验证 window/self 别名与 document.title。
export default async function run() {
  return { sameWindow: window === self, title: document.title };
}
