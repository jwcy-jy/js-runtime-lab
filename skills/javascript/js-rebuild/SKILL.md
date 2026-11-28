---
name: js-rebuild
description: 根据审核通过的 recommendations 生成 mock 属性/方法/对象/测试夹具代码。

# js-rebuild
把 analysis 的 recommendations（add_mock_property/add_mock_method/add_mock_object/add_test_fixture）落地为 env-core 或 test-fixtures 里的补环境代码。

## 铁律
- 禁止 AI 直接执行系统命令
- 未经审核的代码不得自动执行

