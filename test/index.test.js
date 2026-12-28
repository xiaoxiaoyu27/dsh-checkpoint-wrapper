import test from 'node:test';
import assert from 'node:assert/strict';
import { CheckpointAdapter, WORKFLOW_GUIDANCE } from '../src/index.js';

const NOTE = '已完成检查点包装器核心：生成合法范围首行并加入摘要与目标校验，同时验证非法摘要不会到达后端。自动测试检查了预览、执行与失败状态机；尚未做真实宿主安装验证。下一步补 DSH 适配器并实测。';
const INPUT = { topic: '包装器核心与状态机', note: NOTE };
const STATUS = 'Compressible ranges (1, oldest first):\n  m100–m140  20 msgs  8.5K [tool 50% | text 50%]\n';

test('adapter reads acp_status default view and previews without calling compress', async () => {
  const calls = [];
  const ctx = {
    tools: {
      execute: async (input) => {
        const call = input.calls[0];
        calls.push(call);
        return { results: [{ callId: call.id, result: { value: { text: STATUS } } }] };
      },
    },
  };
  const adapter = new CheckpointAdapter(ctx, { enabled: true, execute: false });
  const outcome = await adapter.runCheckpoint(INPUT, { agent: {} });
  assert.equal(outcome.status, 'preview');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'acp_status');
  assert.deepEqual(JSON.parse(calls[0].arguments), {});
  assert.match(outcome.preview, /^m100–m140 包装器核心与状态机\n/);
});

test('workflow context provider carries proactive checkpoint guidance', () => {
  const providers = [];
  const ctx = {
    tools: {},
    inject(names, callback) {
      assert.deepEqual(names, ['systemPrompt']);
      callback({
        effect(fn) { fn(); },
        systemPrompt: { context(provider) { providers.push(provider); return () => {}; } },
      });
    },
  };
  const adapter = new CheckpointAdapter(ctx, { enabled: true });
  adapter.installWorkflowContext();
  assert.equal(providers.length, 1);
  assert.equal(providers[0].name, 'dsh-checkpoint-wrapper:workflow');
  assert.equal(providers[0].required, false);
  assert.equal(providers[0].interpolate, false);
  assert.equal(providers[0].text({}), WORKFLOW_GUIDANCE);
  assert.match(providers[0].text({}), /update_stage/);
  assert.match(providers[0].text({}), /checkpoint/);
  assert.match(providers[0].text({}), /blocked/);
});
