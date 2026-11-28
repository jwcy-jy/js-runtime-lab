// DSH MCP 适配器（M4 阶段接入）。
// 契约：通过 cordis.patch.yml 注册 mcp 条目，暴露精简工具面，不投影 REA 全量 207 工具。

// 本适配器只声明接口，不在此实现 transport；实际注册走 DSH profile 的 cordis.patch.yml。
export const CAPABILITIES = [
  { name: 'health_check', desc: '网关与子进程健康状态' },
  { name: 'list_capabilities', desc: '列出当前可用能力' },
  { name: 'activate_tool_group', desc: '按需激活功能族' },
  { name: 'invoke_tool', desc: '按名称调用单个底层工具' },
];

export function healthCheck(state = {}) {
  return { ok: true, engine: 'js-runtime-lab', state };
}

export function listCapabilities() { return CAPABILITIES; }

