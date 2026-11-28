---
name: js-trace
description: 运行样本并产出 events.jsonl + summary.json + result.json 三件套 trace。

# js-trace
通过 runtime-host 执行样本，收集 Proxy Observer 产生的 trace 事件。

## 命令
npm run runtime:serve 或直接调用 runtime-host 的 runTask()。

## 产物
- traces/{taskId}/events.jsonl
- traces/{taskId}/summary.json
- traces/{taskId}/result.json

