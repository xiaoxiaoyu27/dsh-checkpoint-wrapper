import test from 'node:test';
import assert from 'node:assert/strict';
import { CheckpointRunner, createCircuit } from '../src/runner.js';

const NOTE = '已完成检查点包装器核心：生成合法范围首行并加入摘要与目标校验，同时验证非法摘要不会到达后端。自动测试检查了预览、执行与失败状态机；尚未做真实宿主安装验证。下一步补 DSH 适配器并实测。';
const INPUT = { topic: '包装器核心与状态机', note: NOTE };
const A = 'Compressible ranges (1, oldest first):\n  m100–m140  20 msgs  8.5K [tool 50% | text 50%]\n';
const B = 'Compressible ranges (1, oldest first):\n  m200–m240  20 msgs  9.5K [tool 50% | text 50%]\n';
const EMPTY = 'Compressible ranges (0, oldest first):\n';

function scripted(statuses) {
  let reads = 0;
  return async () => {
    const value = statuses[Math.min(reads, statuses.length - 1)];
    reads += 1;
    if (value instanceof Error) throw value;
    return value;
  };
}

test('dry-run preview is default and never calls backend', async () => {
  let compressCalls = 0;
  const runner = new CheckpointRunner({
    config: { execute: false },
    hooks: { readStatus: scripted([A]), executeCompress: async () => { compressCalls += 1; return 'bad'; } },
  });
  const result = await runner.run(INPUT);
  assert.equal(result.status, 'preview');
  assert.equal(compressCalls, 0);
  assert.match(result.preview, /^m100–m140 包装器核心与状态机\n/);
  assert.equal(runner.circuit.failures, 0);
});

test('execute sends generated content to compress then verifies status disappeared', async () => {
  const reads = [A, EMPTY];
  const sent = [];
  const runner = new CheckpointRunner({
    config: { execute: true },
    hooks: {
      readStatus: scripted(reads),
      executeCompress: async (content) => { sent.push(content); return 'Compressed m100–m140 → b1'; },
    },
  });
  const result = await runner.run(INPUT);
  assert.equal(result.status, 'executed');
  assert.equal(sent.length, 1);
  assert.match(sent[0], /^m100–m140 包装器核心与状态机\n/);
  assert.match(result.range, /m100–m140/);
  assert.equal(runner.circuit.failures, 0);
});

test('invalid content never reads status or calls compress; second consecutive failure opens circuit', async () => {
  let reads = 0;
  let compresses = 0;
  const runner = new CheckpointRunner({
    config: { execute: true },
    hooks: { readStatus: async () => { reads += 1; return A; }, executeCompress: async () => { compresses += 1; return 'x'; } },
  });
  const invalid = { topic: 'x', note: 'short' };
  const first = await runner.run(invalid);
  assert.equal(first.status, 'invalid');
  assert.equal(reads, 0);
  assert.equal(compresses, 0);
  assert.equal(runner.circuit.failures, 1);
  const second = await runner.run(invalid);
  assert.equal(second.status, 'blocked');
  assert.equal(runner.circuit.halted, true);
  assert.equal(reads, 0);
  assert.equal(compresses, 0);
  const third = await runner.run(INPUT);
  assert.equal(third.status, 'blocked');
  assert.equal(reads, 0);
});

test('retry input cannot reset a halted circuit or bypass the blocked state', async () => {
  let reads = 0;
  let compresses = 0;
  const runner = new CheckpointRunner({
    config: { execute: true },
    hooks: {
      readStatus: async () => { reads += 1; return A; },
      executeCompress: async () => { compresses += 1; return 'Compressed'; },
    },
  });
  runner.run({ topic: 'x', note: 'short' });
  const first = await runner.run({ topic: 'x', note: 'short' });
  assert.equal(first.status, 'blocked');
  const retried = await runner.run({ ...INPUT, retry: true });
  assert.equal(retried.status, 'blocked');
  assert.equal(runner.circuit.halted, true);
  const retriedDryRun = await runner.run({ ...INPUT, retry: true, dryRun: true });
  assert.equal(retriedDryRun.status, 'blocked');
  assert.equal(runner.circuit.halted, true);
  assert.equal(reads, 0);
  assert.equal(compresses, 0);
});

test('explicit dryRun stays preview even when execute is allowed', async () => {
  let compresses = 0;
  const runner = new CheckpointRunner({
    config: { execute: true },
    hooks: {
      readStatus: scripted([A, A, EMPTY]),
      executeCompress: async () => { compresses += 1; return 'Compressed'; },
    },
  });
  const preview = await runner.run({ ...INPUT, dryRun: true });
  assert.equal(preview.status, 'preview');
  assert.equal(compresses, 0);
  assert.equal(runner.circuit.halted, false);
  const executed = await runner.run(INPUT);
  assert.equal(executed.status, 'executed');
  assert.equal(compresses, 1);
});

test('no ranges and below-threshold ranges are no-op, not failures', async () => {
  const empty = new CheckpointRunner({ config: { execute: true }, hooks: { readStatus: scripted([EMPTY]), executeCompress: async () => { throw new Error('must not call'); } } });
  assert.equal((await empty.run(INPUT)).status, 'noop');
  assert.equal(empty.circuit.failures, 0);
  const small = new CheckpointRunner({ config: { execute: true, minTokens: 9000 }, hooks: { readStatus: scripted([A]), executeCompress: async () => { throw new Error('must not call'); } } });
  assert.equal((await small.run(INPUT)).status, 'noop');
  assert.equal(small.circuit.failures, 0);
});

test('backend failure with changed range replans exactly once, then succeeds', async () => {
  const statuses = [A, B, EMPTY];
  const sent = [];
  let reads = 0;
  const runner = new CheckpointRunner({
    config: { execute: true },
    hooks: {
      readStatus: async () => statuses[reads++],
      executeCompress: async (content) => {
        sent.push(content);
        if (sent.length === 1) throw new Error('range expired');
        return 'Compressed m200–m240 → b2';
      },
    },
  });
  const result = await runner.run(INPUT);
  assert.equal(result.status, 'executed');
  assert.equal(result.replanned, true);
  assert.equal(sent.length, 2);
  assert.match(sent[1], /^m200–m240 /);
  assert.equal(reads, 3);
  assert.equal(runner.circuit.failures, 0);
});

test('same range after backend failure is never retried; second failure opens circuit', async () => {
  let compresses = 0;
  const runner = new CheckpointRunner({
    config: { execute: true },
    hooks: { readStatus: scripted([A]), executeCompress: async () => { compresses += 1; throw new Error('backend crash'); } },
  });
  const first = await runner.run(INPUT);
  assert.equal(first.status, 'backend_failed');
  assert.equal(compresses, 1);
  assert.equal(runner.circuit.failures, 1);
  const second = await runner.run(INPUT);
  assert.equal(second.status, 'blocked');
  assert.equal(compresses, 2);
  assert.equal(runner.circuit.halted, true);
});

test('post-compress verification failure never retries and opens circuit after second failure', async () => {
  let compresses = 0;
  const runner = new CheckpointRunner({
    config: { execute: true },
    hooks: { readStatus: scripted([A]), executeCompress: async () => { compresses += 1; return 'Compressed claim'; } },
  });
  const first = await runner.run(INPUT);
  assert.equal(first.status, 'unverified');
  assert.equal(compresses, 1);
  const second = await runner.run(INPUT);
  assert.equal(second.status, 'blocked');
  assert.equal(runner.circuit.halted, true);
  assert.equal(runner.circuit.failures, 2);
});

test('status read failure before compress counts and does not execute', async () => {
  let compresses = 0;
  const runner = new CheckpointRunner({
    config: { execute: true },
    hooks: { readStatus: async () => { throw new Error('acp unavailable'); }, executeCompress: async () => { compresses += 1; return 'x'; } },
  });
  const result = await runner.run(INPUT);
  assert.equal(result.status, 'status_failed');
  assert.equal(compresses, 0);
  assert.equal(runner.circuit.failures, 1);
});
