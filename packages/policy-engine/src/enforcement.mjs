// 每个策略动作「到底谁在拦」的声明表。
//
// 这份表存在的理由：README 里那句 `deny` 是 audit vocabulary, not an enforcement path
// 以前只活在散文里。散文会漂移，而报告必须逐条说清「这一项是有人真的拦住了，
// 还是只有一个名字」。两边读的是同一份表，就不会出现「README 说没拦、报告说拦了」。
//
// 约定：每一项要么给 enforced_by（真的有一处在拦，带上位置），
// 要么给 declared_only: true（只有名字，没有执行者）。两者必须二选一。

export const ENFORCEMENT = {
  exec_system_command: {
    enforced_by: 'child broker spawn.mode',
    where: 'packages/child-broker/src/index.mjs',
    note: 'spawn.mode 默认 deny，子进程根本起不来',
  },
  read_arbitrary_file: {
    enforced_by: 'Node permission model read allow-list',
    where: 'apps/runtime-host/src/index.mjs',
    note: '--allow-fs-read 只放样本目录、runtime-host 与 packages、本任务 trace 目录',
  },
  network_egress: {
    enforced_by: 'net.mode (default off) plus the net observer',
    where: 'packages/net-observer/src/index.mjs',
    note: 'mode=off 时连钩子都不装，也就没有任何记录',
  },
  add_mock_property: { declared_only: true, why: 'nothing applies a mock; a person edits the shim set' },
  add_mock_method: { declared_only: true, why: 'nothing applies a mock; a person edits the shim set' },
  add_mock_object: { declared_only: true, why: 'nothing applies a mock; a person edits the shim set' },
  add_test_fixture: { declared_only: true, why: 'nothing applies a fixture; a person writes it' },
};

// 认不出的动作按「只声明」处理，不是按「已执行」处理 —— 未知不该被读成安全。
export function enforcementFor(action) {
  return ENFORCEMENT[action] || { declared_only: true, why: 'not listed in ENFORCEMENT; treat as declaration only' };
}

// 一行可读标签，报告和调试输出共用同一个措辞。
export function enforcementLabel(action) {
  const e = enforcementFor(action);
  return e.enforced_by ? 'enforced-by ' + e.enforced_by : 'declared-only';
}
