// JSON-RPC 请求处理：从 stdio 主循环里剥出来的纯函数部分。
//
// 为什么单独成文件：原来的 handle() 写在 index.mjs 里，而那个文件顶层就 await 了
// config-loader、读 stdin、往 stdout 写 —— import 它等于启动一个网关进程。
// 于是「未知组有没有被拦在写盘之前」这件事从来没被测过（docs/TODO.md 的 C3）。
// 剥开之后，四件有副作用的事（读状态、写状态、探活、调工具）全部由调用方注入。
//
// 这里不做任何 IO。

export const GROUPS = {
  runtime: 'Node22 运行时（子进程隔离执行 JS 样本）',
  env: '环境白名单 V1/V2/V3（env-core）',
  proxy: 'Proxy Observer（属性读写/函数调用 trace）',
  trace: 'Trace 三件套（events/summary/result）',
  analysis: '补环境分析 + policy 审核',
  report: 'Markdown 报告输出',
  rea: 'REA 逆向分析（Ghidra/二进制）',
  pcap: 'PCAP 抓包分析（未实现）',
};

export const TOOLS = [
  { name:'health_check', description:'平台与 REA 网关健康状态（工具数读生成物；probe:true 才真探活）', inputSchema:{ type:'object', properties:{ probe:{ type:'boolean' } }, additionalProperties:false } },
  { name:'list_capabilities', description:'列出当前能力组及启用状态', inputSchema:{ type:'object', properties:{}, additionalProperties:false } },
  { name:'activate_tool_group', description:'启用/停用一个能力组（runtime/analysis/rea/pcap 等）', inputSchema:{ type:'object', properties:{ group:{ type:'string' }, enabled:{ type:'boolean' } }, required:['group','enabled'], additionalProperties:false } },
  { name:'invoke_tool', description:'执行一个操作：run_sample 跑 JS 补环境，或转发 REA 工具（如 list_strings）', inputSchema:{ type:'object', properties:{ tool:{ type:'string' }, arguments:{ type:'object' } }, required:['tool'], additionalProperties:false } },
];

/**
 * deps: { healthCheck, loadState, saveState, invokeTool }
 * 返回 async handle(msg) -> response | null（null 表示这是一条通知，不回包）。
 */
export function createHandler(deps) {
  const { healthCheck, loadState, saveState, invokeTool } = deps;

  return async function handle(msg) {
    if (!msg || typeof msg !== 'object') return null;
    if (msg.method === 'initialize') {
      return { jsonrpc:'2.0', id: msg.id, result: {
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'js-runtime-lab', version: '0.1.0' },
      } };
    }
    if (msg.method === 'notifications/initialized') return null;
    if (msg.method === 'tools/list') {
      return { jsonrpc:'2.0', id: msg.id, result: { tools: TOOLS } };
    }
    if (msg.method === 'tools/call') {
      const params = msg.params || {};
      const name = params.name;
      const args = params.arguments || {};
      try {
        let content;
        if (name === 'health_check') content = await healthCheck(args);
        else if (name === 'list_capabilities') {
          const st = loadState();
          content = Object.keys(GROUPS).map((g) => ({
            group: g,
            desc: GROUPS[g],
            enabled: g === 'rea' || g === 'pcap' ? !!st[g] : (st.enabled || []).includes(g),
          }));
        }
        else if (name === 'activate_tool_group') {
          const st = loadState();
          const g = args.group;
          // 未知组在写盘之前返回：这条路径是唯一一条不碰 config/mcp-state.json 的分支，
          // 也是测试能安全跑的那条。顺序写反了，测试就会改到真实状态文件 —— 而它被
          // .gitignore 忽略，坏了也不会有任何 git 提醒。
          if (!(g in GROUPS)) return { jsonrpc:'2.0', id: msg.id, error: { code:-32602, message:'unknown group: ' + g } };
          if (g === 'rea' || g === 'pcap') st[g] = !!args.enabled;
          else {
            const set = new Set(st.enabled || []);
            if (args.enabled) set.add(g); else set.delete(g);
            st.enabled = [...set];
          }
          content = saveState(st);
        }
        else if (name === 'invoke_tool') content = await invokeTool(args.tool, args.arguments);
        else return { jsonrpc:'2.0', id: msg.id, error: { code:-32601, message:'unknown tool: ' + name } };
        return { jsonrpc:'2.0', id: msg.id, result: { content: [{ type:'text', text: JSON.stringify(content, null, 2) }], isError: false } };
      } catch (e) {
        // 工具自己炸了不是协议错误：回结果并把 isError 置上，调用方才有机会看到原文。
        return { jsonrpc:'2.0', id: msg.id, result: { content: [{ type:'text', text: 'error: ' + (e && e.message) }], isError: true } };
      }
    }
    if (msg.id !== undefined) {
      return { jsonrpc:'2.0', id: msg.id, error: { code:-32601, message:'method not found: ' + msg.method } };
    }
    return null;
  };
}
