import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CheckpointAdapter,
  RETRY_APPROVE_LABEL,
  RETRY_REJECT_LABEL,
  WORKFLOW_GUIDANCE,
} from '../src/index.js';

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

function makeRetryHarness(ask) {
  const registered = [];
  const ctx = {
    tools: {
      register(definition) {
        registered.push(definition);
        return () => {};
      },
    },
  };
  if (ask) ctx.userQuestions = { ask };
  const adapter = new CheckpointAdapter(ctx, { enabled: true });
  adapter.installTool();
  const agent = { id: 'agent-a' };
  const other = { id: 'agent-b' };
  const halt = (target) => {
    const circuit = adapter.circuitFor({ agent: target });
    circuit.failures = 2;
    circuit.halted = true;
    circuit.lastReason = 'continuous failure';
    return circuit;
  };
  return { adapter, registered, agent, other, halt };
}

test('retry_checkpoint is host-bound, schema-valid, and requires the host user to approve this agent', async () => {
  const requests = [];
  let response = null;
  const h = makeRetryHarness(async (request) => {
    requests.push(request);
    return typeof response === 'function' ? response(request) : response;
  });
  const checkpoint = h.registered.find((tool) => tool.name === 'checkpoint');
  const retry = h.registered.find((tool) => tool.name === 'retry_checkpoint');
  assert.ok(checkpoint);
  assert.ok(retry);
  assert.equal(Object.hasOwn(checkpoint.parameters.properties, 'retry'), false);
  assert.deepEqual(retry.parameters.properties, {});
  assert.equal(retry.parameters.additionalProperties, false);
  assert.equal(retry.output.schema.type, 'object');
  assert.equal(retry.output.schema.required[0], 'text');
  assert.equal(typeof retry.output.render, 'function');

  const noCircuit = await retry.execute({}, { agent: h.agent });
  assert.match(noCircuit.text, /无需申请重试/);
  assert.equal(requests.length, 0);

  const circuitA = h.halt(h.agent);
  const circuitB = h.halt(h.other);
  const extra = await retry.execute({ retry: true }, { agent: h.agent });
  assert.match(extra.text, /不接受任何参数/);
  assert.equal(requests.length, 0);
  assert.equal(circuitA.halted, true);

  response = { answers: [{ id: 'checkpoint_retry_approval', selected: [RETRY_REJECT_LABEL] }] };
  const rejected = await retry.execute({}, { agent: h.agent });
  assert.match(rejected.text, /拒绝重试/);
  assert.equal(circuitA.halted, true);
  assert.equal(requests.length, 1);
  const question = requests[0].questions[0];
  assert.equal(question.options[0].label, RETRY_APPROVE_LABEL);
  assert.equal(question.intent.kind, 'approval');
  assert.equal(requests[0].agent, h.agent);

  response = { answers: [] };
  assert.match((await retry.execute({}, { agent: h.agent })).text, /未获得宿主用户确认/);
  assert.equal(circuitA.halted, true);
  response = { answers: [{ id: 'checkpoint_retry_approval', selected: ['任意文本'] }] };
  assert.match((await retry.execute({}, { agent: h.agent })).text, /无法识别的选项/);
  assert.equal(circuitA.halted, true);
  response = () => { throw new Error('host unavailable'); };
  const failed = await retry.execute({}, { agent: h.agent });
  assert.match(failed.text, /请求失败：host unavailable/);
  assert.equal(circuitA.halted, true);

  response = { answers: [{ id: 'checkpoint_retry_approval', selected: [RETRY_APPROVE_LABEL] }] };
  const approved = await retry.execute({}, { agent: h.agent });
  assert.match(approved.text, /宿主用户已明确批准重试/);
  assert.match(approved.text, /不代表压缩已经成功/);
  assert.equal(circuitA.halted, false);
  assert.equal(circuitA.failures, 0);
  assert.equal(circuitB.halted, true, 'approval is scoped to the requesting agent');
});

test('retry_checkpoint fails closed when the host has no question service', async () => {
  const h = makeRetryHarness(null);
  h.halt(h.agent);
  const retry = h.registered.find((tool) => tool.name === 'retry_checkpoint');
  const result = await retry.execute({}, { agent: h.agent });
  assert.match(result.text, /未获得宿主用户确认/);
  assert.equal(h.adapter.circuitFor({ agent: h.agent }).halted, true);
});
