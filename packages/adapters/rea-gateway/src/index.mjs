// REA 网关适配器（M3/M4 阶段）。
// 复用既有 dsh-rea-mcp-lite 网关：mode=gateway，bundles=nav/native，子进程指向 rea650。
// 本模块只做配置解析与状态判定，不在此重新实现 MCP transport。
//
// 路径一律不在源码里写死：入口由 config-loader 按
//   rea.gatewayEntry -> REA_LITE_PROXY -> <项目根>/tools/... -> <cwd>/tools/...
// 顺序探测；子进程用 REA_GATEWAY_CHILD 覆盖，缺省为空表示由入口自行决定。

import { resolveReaGateway } from '../../../config-loader/src/index.mjs';

const resolved = resolveReaGateway();

export const GATEWAY = {
  entry: resolved.path || '',
  entrySource: resolved.source,
  child: process.env.REA_GATEWAY_CHILD || '',
  mode: 'gateway',
  activeBundles: ['nav', 'native'],
  configured: !!resolved.path,
  status: 'unknown',
};

export function gatewayStatus(overrides = {}) {
  return { ...GATEWAY, ...overrides };
}
