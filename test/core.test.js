import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCompressContent,
  chooseRange,
  DEFAULT_CONFIG,
  formatOutcome,
  normalizeConfig,
  parseAcpStatus,
  rangeId,
  sameRange,
  validateCheckpointInput,
} from '../src/core.js';

const GOOD_NOTE = '已完成压缩包装器纯协议层：新增 core.js、runner.js，生成范围首行并校验自然语言摘要。自动化测试已覆盖格式拒绝与范围选择；lint 尚未运行。下一步实现 DSH 适配器并在真实宿主实测。';
const GOOD_INPUT = { topic: '实现 checkpoint 包装器', note: GOOD_NOTE };

const SAMPLE_STATUS = `ACTIVE SURFACE: pack=default
COMPRESSED BLOCKS — 59 active
  b768 (T2)  341.7K→873  8367 msgs  "history"
Compressible ranges (3, oldest first):
  m16012–m16031  20 msgs  9.3K [tool 66% | text 34%]
  m16107–m16109  3 msgs  3.8K [tool 67% | text 33%]
  m16139–m16142  26 msgs  8.9K [tool 69% | text 31%] · 1 user msg
UNCOVERED HISTORY — 59 msg(s)
  m03485–m03485 (1 msgs, 341 tok)
Tip: call again
`;

test('parseAcpStatus reads only listed ranges, units and messages', () => {
  const ranges = parseAcpStatus(SAMPLE_STATUS);
  assert.deepEqual(ranges.map((r) => [r.start, r.end, r.messages, r.tokens]), [
    ['m16012', 'm16031', 20, 9300],
    ['m16107', 'm16109', 3, 3800],
    ['m16139', 'm16142', 26, 8900],
  ]);
  assert.deepEqual(parseAcpStatus('COMPRESSED BLOCKS — 2 active\n no ranges'), []);
  assert.deepEqual(parseAcpStatus(''), []);
  assert.deepEqual(parseAcpStatus(null), []);
  assert.equal(rangeId(ranges[0]), 'm16012–m16031');
});

test('parseAcpStatus accepts zero ranges, Markdown-ish bullets and deduplicates repeated rows', () => {
  assert.deepEqual(parseAcpStatus('Compressible ranges (0, oldest first):\nTip: continue'), []);
  const ranges = parseAcpStatus('Compressible ranges (2, oldest first):\n  m10–m20  2 msgs  1.2K\n  m10–m20  2 msgs  1.2K\n');
  assert.equal(ranges.length, 1);
  assert.equal(ranges[0].tokens, 1200);
});

test('chooseRange respects minTokens and chooses largest eligible', () => {
  const ranges = parseAcpStatus(SAMPLE_STATUS);
  assert.equal(sameRange(chooseRange(ranges, { minTokens: 5000 }), ranges[0]), true);
  assert.equal(sameRange(chooseRange(ranges, { minTokens: 0 }), ranges[0]), true);
  assert.equal(chooseRange(ranges, { minTokens: 10000 }), null);
});

test('normalizeConfig accepts safe defaults and ignores invalid numbers', () => {
  assert.equal(normalizeConfig().execute, false);
  assert.equal(normalizeConfig().minTokens, DEFAULT_CONFIG.minTokens);
  assert.equal(normalizeConfig({ execute: 'yes', minTokens: -4 }).execute, false);
  assert.equal(normalizeConfig({ minTokens: -4 }).minTokens, 0);
  assert.equal(normalizeConfig({ maxConsecutiveFailures: 999 }).maxConsecutiveFailures, 5);
  assert.equal(normalizeConfig({ enabled: false }).enabled, false);
});

test('normalizeConfig rejects inverted note length bounds and retry is no longer an input field', () => {
  assert.throws(
    () => normalizeConfig({ minNoteChars: 6000, maxNoteChars: 100 }),
    /minNoteChars \(6000\) 不能大于 maxNoteChars \(100\)/,
  );
  const defaults = normalizeConfig();
  assert.equal(defaults.minNoteChars, DEFAULT_CONFIG.minNoteChars);
  assert.equal(defaults.maxNoteChars, DEFAULT_CONFIG.maxNoteChars);
  assert.doesNotThrow(() => normalizeConfig({ minNoteChars: 100, maxNoteChars: 100 }));
  const retried = validateCheckpointInput({ ...GOOD_INPUT, retry: true });
  assert.equal(retried.ok, false);
  assert.ok(retried.errors.some((error) => error.includes('retry')));
});

test('validateCheckpointInput accepts a good natural-language summary and objective', () => {
  const result = validateCheckpointInput({ ...GOOD_INPUT, openObjectives: '下一步实测并等待用户验收' });
  assert.equal(result.ok, true);
  assert.equal(result.normalized.topic, GOOD_INPUT.topic);
  assert.equal(result.normalized.openObjectives, '下一步实测并等待用户验收');
});

test('validateCheckpointInput rejects empty, short, placeholder and preformatted block content', () => {
  assert.equal(validateCheckpointInput({ topic: '', note: '' }).ok, false);
  assert.equal(validateCheckpointInput({ topic: 'x', note: '太短' }).ok, false);
  const stale = validateCheckpointInput({ topic: '旧摘要', note: '[stale compress — summary archived in block(s) b1]' });
  assert.equal(stale.ok, false);
  assert.ok(stale.errors.some((e) => e.includes('占位符')));
  const withHeader = validateCheckpointInput({ topic: '测试', note: `m1–m2 test\n${GOOD_NOTE}` });
  assert.equal(withHeader.ok, false);
  assert.ok(withHeader.errors.some((e) => e.includes('mNN')));
  const extra = validateCheckpointInput({ ...GOOD_INPUT, ranges: ['m1–m2'] });
  assert.equal(extra.ok, false);
  assert.ok(extra.errors.some((e) => e.includes('额外参数')));
});

test('validateCheckpointInput requires result, verification and open/next cues', () => {
  assert.equal(validateCheckpointInput({ topic: '仅进展', note: '今天讨论了新的想法希望以后慢慢推进到更好的版本以及更多更多更多的内容填充到八十个字符以上用于绕过长度检查但这里没有任何验证和后续的信息所以应当被拒绝吗' }).ok, false);
  const noVerify = validateCheckpointInput({ topic: '仅结果', note: '已经完成全部代码修改并添加文件，也写了新的设计说明和新的测试示例，但还没有说明测试执行情况所以这段摘要应当因为缺少验证而被本工具拒绝。' });
  assert.equal(noVerify.ok, false);
  assert.ok(noVerify.errors.some((e) => e.includes('验证')));
});

test('buildCompressContent emits exact m-range header, note and Open objectives', () => {
  const ranges = parseAcpStatus(SAMPLE_STATUS);
  const { normalized } = validateCheckpointInput(GOOD_INPUT);
  const content = buildCompressContent(ranges[0], normalized);
  assert.match(content, /^m16012–m16031 实现 checkpoint 包装器\n/);
  assert.ok(content.endsWith(GOOD_NOTE));
  const withOpen = buildCompressContent(ranges[0], { ...normalized, openObjectives: '继续实测' });
  assert.ok(withOpen.endsWith('\nOpen objectives: 继续实测'));
});

test('formatOutcome keeps dry-run and blocked messages actionable', () => {
  assert.match(formatOutcome({ status: 'blocked', message: '两次失败' }), /已熔断/);
  assert.match(formatOutcome({ status: 'invalid', errors: ['太短'], failures: 1 }), /没有调用 compress/);
  assert.match(formatOutcome({ status: 'noop', ranges: [], totalTokens: 0, minTokens: 5000 }), /无需压缩/);
  assert.match(formatOutcome({ status: 'preview', preview: 'm1–m2 标题\n正文' }), /dry-run/);
});
