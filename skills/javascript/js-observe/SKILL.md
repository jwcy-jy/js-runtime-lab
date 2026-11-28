---
name: js-observe
description: 解析 trace 事件，标记 observed/missing/blocked/error，列出缺失 API。

# js-observe
读取 events.jsonl，按状态聚合，识别 property_read/function_call/missing_api/exception 四类关键事件。

