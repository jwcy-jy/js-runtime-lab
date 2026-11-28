---
name: js-environment
description: 识别 JS 样本所需的浏览器/Node 宿主 API，确定环境版本 v1/v2/v3 与白名单属性。

# js-environment
判断一个 JS 样本需要哪些宿主对象，从 env-core 的 V1/V2/V3 白名单里选版本。

## 输入
- 样本路径或源码片段

## 输出
- 推荐环境版本（v1/v2/v3）
- 需要的顶层对象与属性清单
- 需要 mock 的缺失 API

