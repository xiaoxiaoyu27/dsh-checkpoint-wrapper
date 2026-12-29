/** Pure protocol logic for the checkpoint wrapper. No DSH or model dependencies. */

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  execute: false,
  minTokens: 5000,
  minNoteChars: 80,
  maxNoteChars: 6000,
  maxTopicChars: 80,
  maxConsecutiveFailures: 2,
});

export function normalizeConfig(value = {}) {
  const input = value && typeof value === 'object' ? value : {};
  const integer = (key, fallback, min, max) => {
    const n = Number(input[key]);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback;
  };
  const minNoteChars = integer('minNoteChars', DEFAULT_CONFIG.minNoteChars, 1, 20_000);
  const maxNoteChars = integer('maxNoteChars', DEFAULT_CONFIG.maxNoteChars, 100, 20_000);
  if (minNoteChars > maxNoteChars) {
    throw new RangeError(`minNoteChars (${minNoteChars}) 不能大于 maxNoteChars (${maxNoteChars})`);
  }
  return {
    enabled: input.enabled !== false,
    execute: input.execute === true,
    minTokens: integer('minTokens', DEFAULT_CONFIG.minTokens, 0, 1_000_000),
    minNoteChars,
    maxNoteChars,
    maxTopicChars: integer('maxTopicChars', DEFAULT_CONFIG.maxTopicChars, 8, 200),
    maxConsecutiveFailures: integer('maxConsecutiveFailures', DEFAULT_CONFIG.maxConsecutiveFailures, 2, 5),
  };
}

function tokenCount(raw, suffix = '') {
  const unit = String(suffix || '').toUpperCase();
  const multiplier = unit === 'K' ? 1_000 : unit === 'M' ? 1_000_000 : unit === 'B' ? 1_000_000_000 : 1;
  return Math.round(Number(raw) * multiplier);
}

/** Read only the `Compressible ranges` section emitted by billion-context acp_status. */
export function parseAcpStatus(text) {
  if (typeof text !== 'string' || text.trim() === '') return [];
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^\s*Compressible ranges\b/i.test(line));
  if (start < 0) return [];
  const ranges = [];
  const seen = new Set();
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (ranges.length > 0 && !/^\s*m\d+\b/i.test(line)) break;
    if (/^(?:UNCOVERED|RETRIEVAL|STORAGE|BILLED|CONTEXT|COMPRESSED|Tip:)/i.test(trimmed)) break;
    const match = /^\s*(m\d+)(?:\s*[–—~-]\s*(m\d+))?\b\s+(\d+)\s+msgs?\s+~?([\d.]+)\s*([KMB]?)\b/i.exec(line);
    if (!match) continue;
    const startRef = match[1].toLowerCase();
    const endRef = (match[2] || match[1]).toLowerCase();
    const startNum = Number(startRef.slice(1));
    const endNum = Number(endRef.slice(1));
    if (!Number.isSafeInteger(startNum) || !Number.isSafeInteger(endNum) || endNum < startNum) continue;
    const key = `${startRef}:${endRef}`;
    if (seen.has(key)) continue;
    seen.add(key);
    ranges.push({
      start: startRef,
      end: endRef,
      startNum,
      endNum,
      messages: Number(match[3]),
      tokens: tokenCount(match[4], match[5]),
    });
  }
  return ranges;
}

export function rangeId(range) {
  return `${range.start}–${range.end}`;
}

export function rangeLabel(range) {
  return `${rangeId(range)}（${range.messages} 条消息，约 ${range.tokens.toLocaleString('en-US')} tokens）`;
}

export function sameRange(a, b) {
  return Boolean(a && b && a.start === b.start && a.end === b.end);
}

/** The largest listed range is the best single-request saving; ties use the oldest. */
export function chooseRange(ranges, config = {}) {
  const minTokens = Number.isFinite(Number(config.minTokens)) ? Number(config.minTokens) : DEFAULT_CONFIG.minTokens;
  const eligible = (Array.isArray(ranges) ? ranges : []).filter((range) => range.tokens >= minTokens);
  if (eligible.length === 0) return null;
  return eligible.slice().sort((a, b) => b.tokens - a.tokens || a.startNum - b.startNum)[0];
}

const PLACEHOLDER_PATTERNS = [
  /stale\s+compress/i,
  /summary\s+archived\s+in\s+block/i,
  /lorem\s+ipsum/i,
  /^\s*(?:TODO|TBD)\s*[:：]?/im,
  /^\s*(?:占位|待填写|待补摘要|placeholder)\b/im,
];

const RESULT_CUES = /完成|实现|新增|创建|修改|更新|决定|确认|测试|通过|保留|拒绝|修复|执行|写入|落地|结果|已经|已|added|created|updated|modified|implemented|fixed|decided|completed|changed|resolved|passed/i;
const VERIFY_CUES = /验证|测试|检查|复核|回归|跑过|lint|通过|证据|结果|未验证|未测试|未复核|未实测|passed|tested|verified|checked|confirmed|unverified/i;
const OPEN_CUES = /未完成|未解决|遗留|下一步|待验证|待确认|待验收|待做|后续|风险|尚未|未实测|未完成|未验证|没有|无遗留|无待办|暂无|open|pending|next|remaining|unresolved|follow.?up|future/i;

/** Validate model-authored natural-language content before any backend is touched. */
export function validateCheckpointInput(raw, configValue = {}) {
  const config = normalizeConfig(configValue);
  const errors = [];
  let input = raw;
  if (typeof input === 'string') {
    try {
      input = JSON.parse(input);
    } catch {
      return {
        ok: false,
        errors: ['checkpoint 参数不是合法 JSON'],
        normalized: null,
      };
    }
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) input = {};
  const allowed = new Set(['topic', 'note', 'openObjectives', 'dryRun']);
  const extra = Object.keys(input).filter((key) => !allowed.has(key));
  if (extra.length > 0) errors.push(`不接受额外参数：${extra.join('、')}。范围编号、块编号和摘要格式由包装器生成`);
  if (typeof input.topic !== 'string') errors.push('topic 必须是自然语言短标题');
  if (typeof input.note !== 'string') errors.push('note 必须是自然语言摘要正文');
  if (input.dryRun !== undefined && typeof input.dryRun !== 'boolean') errors.push('dryRun 必须是布尔值，可省略');

  let topic = typeof input.topic === 'string' ? input.topic.trim() : '';
  if (/[\r\n]/.test(topic)) errors.push('topic 必须是一行短标题');
  topic = topic.replace(/\s+/g, ' ');
  if (topic.length < 2) errors.push('topic 太短');
  if (topic.length > config.maxTopicChars) errors.push(`topic 超过 ${config.maxTopicChars} 字符`);
  if (/^\s*m\d+\b/i.test(topic)) errors.push('topic 不要写字面 mNN 范围编号，范围由包装器实时选择');

  let note = typeof input.note === 'string' ? input.note.replace(/\r\n?/g, '\n').trim() : '';
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(note)) errors.push('note 含控制字符');
  if (/^\s*m\d+\s*[–—~-]\s*m\d+\b/m.test(note)) errors.push('note 不要自己写压缩块的 mNN–mNN 首行；包装器会生成');
  if (PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(note))) errors.push('note 不能是占位符或旧的 stale compress 文本');
  const compactLength = note.replace(/\s+/g, '').length;
  if (compactLength < config.minNoteChars) errors.push(`note 太短：至少 ${config.minNoteChars} 个有效字符，写清结果、验证与未完成事项`);
  if (note.length > config.maxNoteChars) errors.push(`note 超过 ${config.maxNoteChars} 字符，请浓缩为可独立理解的结论`);
  if (note && !RESULT_CUES.test(note)) errors.push('note 缺少结果/变更信息');
  if (note && !VERIFY_CUES.test(note)) errors.push('note 缺少验证信息（完成/未验证都要写明证据）');
  if (note && !OPEN_CUES.test(note)) errors.push('note 缺少未完成事项或下一步；没有写“无遗留/下一步等待确认”');

  let openObjectives = '';
  if (input.openObjectives !== undefined) {
    if (Array.isArray(input.openObjectives)) {
      if (input.openObjectives.some((item) => typeof item !== 'string')) errors.push('openObjectives 必须是字符串或字符串数组');
      openObjectives = input.openObjectives.map((item) => typeof item === 'string' ? item.trim() : '').filter(Boolean).join('；');
    } else if (typeof input.openObjectives === 'string') {
      openObjectives = input.openObjectives.trim();
    } else if (input.openObjectives !== null) {
      errors.push('openObjectives 必须是字符串或字符串数组');
    }
    if (/[\r\n]/.test(openObjectives)) openObjectives = openObjectives.replace(/\s*\n+\s*/g, '；');
    if (openObjectives && /^\s*m\d+\s*[–—~-]\s*m\d+\b/m.test(openObjectives)) errors.push('openObjectives 不要写 mNN–mNN 压缩块首行');
  }

  return {
    ok: errors.length === 0,
    errors,
    normalized: errors.length === 0 ? { topic, note, openObjectives, dryRun: input.dryRun } : null,
  };
}

/** Generate the exact format accepted by billion-context's compress tool. */
export function buildCompressContent(range, normalized) {
  if (!range || !/^m\d+$/.test(range.start || '') || !/^m\d+$/.test(range.end || '')) {
    throw new TypeError('range 必须是 acp_status 解析得到的 mNNN 范围');
  }
  if (!normalized || typeof normalized.topic !== 'string' || typeof normalized.note !== 'string') {
    throw new TypeError('normalized checkpoint 输入无效');
  }
  const lines = [`${range.start}–${range.end} ${normalized.topic.replace(/\s+/g, ' ').trim()}`, normalized.note.trim()];
  if (normalized.openObjectives) lines.push(`Open objectives: ${normalized.openObjectives.trim()}`);
  return lines.join('\n');
}

export function formatOutcome(outcome) {
  const prefix = '[checkpoint]';
  switch (outcome.status) {
    case 'disabled':
      return `${prefix} 已禁用：未读取状态，未调用 compress。`;
    case 'blocked':
      return `${prefix} 已熔断：本阶段连续失败，停止压缩尝试。请停下并向用户如实汇报“压缩未完成”及原因；不要自行重试。只有宿主用户通过 retry_checkpoint 明确批准，或 update_stage 成功进入新阶段后才恢复尝试。\n最后原因：${outcome.message}`;
    case 'invalid':
      return `${prefix} 输入未通过本地校验，**没有调用 compress**：\n- ${outcome.errors.join('\n- ')}\n把摘要改成自包含的自然语言（结果/变更、验证证据、未完成事项/下一步）后可再试；不要原样重复，本轮已失败 ${outcome.failures} 次。`;
    case 'noop': {
      const prefixText = outcome.ranges.length === 0 ? '当前没有允许压缩的已消费范围' : `可压范围合计约 ${outcome.totalTokens} tokens，低于最小收益阈值 ${outcome.minTokens}`;
      return `${prefix} 无需压缩：${prefixText}。未调用 compress，继续正常工作即可。`;
    }
    case 'preview':
      return `${prefix} dry-run 预览：未调用 compress。\n${outcome.preview}\n规则：只有配置 execute=true 且调用不强制 dryRun 时才会执行。正式执行时包装器会再次实时读取状态、校验范围并复核。`;
    case 'executed':
      return `${prefix} 已执行官方 compress 并复核：该范围已不再出现在 Compressible ranges 中。\n压缩范围：${outcome.range}\n${outcome.replanned ? '期间范围状态变化，已重规划 1 次。\n' : ''}后端回执：${outcome.backendMessage || '（无文本）'}`;
    case 'unverified':
      return `${prefix} compress 已返回，但复核失败或该范围仍可压缩；结果未知，**不要立即重压**。先看 acp_status/白板确认。\n${outcome.message}`;
    case 'status_failed':
      return `${prefix} 读取 acp_status 失败，未调用 compress：${outcome.message}。本次计为失败；先检查工具状态，不要原样重试。`;
    default:
      return `${prefix} 未完成：${outcome.message || outcome.status}；本次计为失败，不要原样重试。`;
  }
}
