// 样本 fixtures 不是样本，不被直接运行：它只把「自己看到的 env」原样吐给父进程。
// 有了这段回读，父进程才不必猜「broker 到底丢了什么」—— 猜出来的结论没法写进回归用例。
const snapshot = {
  nodeOptions: process.env.NODE_OPTIONS === undefined ? null : process.env.NODE_OPTIONS,
  escapeMarker: process.env.JRL_ESCAPE_MARKER === undefined ? null : process.env.JRL_ESCAPE_MARKER,
  spawnMode: process.env.JRL_SPAWN_MODE === undefined ? null : process.env.JRL_SPAWN_MODE,
  spawnDepth: process.env.JRL_SPAWN_DEPTH === undefined ? null : process.env.JRL_SPAWN_DEPTH,
  hasPath: typeof process.env.PATH === 'string',
};
process.stdout.write(JSON.stringify(snapshot) + '\n');
