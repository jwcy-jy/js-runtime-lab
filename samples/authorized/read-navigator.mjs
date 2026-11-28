// 授权测试样本：读取 navigator.userAgent，写入 localStorage，访问一个 v2 白名单外的 API（document.body）。
export default async function run(scope) {
  const ua = navigator.userAgent;
  localStorage.setItem('k', 'v');
  const missing = document.body;  // document.body 在 v2 白名单外 -> missing
  return { ua, missing };
}
