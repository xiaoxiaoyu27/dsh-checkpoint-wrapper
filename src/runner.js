/** Orchestrates one bounded checkpoint attempt. Dependencies are injected for tests. */
import {
  chooseRange,
  buildCompressContent,
  formatOutcome,
  normalizeConfig,
  parseAcpStatus,
  rangeId,
  rangeLabel,
  sameRange,
  validateCheckpointInput,
} from './core.js';

export function createCircuit() {
  return { failures: 0, halted: false, lastReason: '' };
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error ?? '未知错误');
}

export class CheckpointRunner {
  constructor({ config = {}, hooks, circuit = createCircuit() } = {}) {
    this.config = normalizeConfig(config);
    this.hooks = hooks || {};
    this.circuit = circuit;
  }

  fail(status, message) {
    const circuit = this.circuit;
    const errors = status === 'invalid' ? (Array.isArray(message) ? message : [String(message)]) : undefined;
    const text = Array.isArray(message) ? message.join('；') : String(message);
    circuit.failures += 1;
    circuit.lastReason = `${status}: ${text}`;
    if (circuit.failures >= this.config.maxConsecutiveFailures) circuit.halted = true;
    return {
      status: circuit.halted ? 'blocked' : status,
      message: text,
      errors,
      failures: circuit.failures,
      halted: circuit.halted,
    };
  }

  async readRanges() {
    if (typeof this.hooks.readStatus !== 'function') throw new Error('未配置 acp_status 读取器');
    const text = await this.hooks.readStatus();
    if (typeof text !== 'string') throw new Error('acp_status 未返回文本');
    return parseAcpStatus(text);
  }

  async run(rawInput, options = {}) {
    if (!this.config.enabled) return { status: 'disabled' };
    let rawObject = rawInput;
    if (typeof rawObject === 'string') {
      try { rawObject = JSON.parse(rawObject); } catch { rawObject = null; }
    }
    if (rawObject && typeof rawObject === 'object' && rawObject.retry === true) {
      this.circuit.failures = 0;
      this.circuit.halted = false;
      this.circuit.lastReason = '';
    }
    if (this.circuit.halted) {
      return { status: 'blocked', message: this.circuit.lastReason || '连续失败后已熔断', failures: this.circuit.failures, halted: true };
    }

    const checked = validateCheckpointInput(rawInput, this.config);
    if (!checked.ok) {
      const outcome = this.fail('invalid', checked.errors);
      return outcome;
    }
    const input = checked.normalized;
    const dryRun = options.dryRun === true || !this.config.execute || input.dryRun === true;

    let ranges;
    try {
      ranges = await this.readRanges();
    } catch (error) {
      return this.fail('status_failed', errorText(error));
    }
    const totalTokens = Array.isArray(ranges) ? ranges.reduce((sum, range) => sum + range.tokens, 0) : 0;
    let candidate = chooseRange(ranges, this.config);
    if (!candidate) {
      return { status: 'noop', ranges: ranges || [], totalTokens, minTokens: this.config.minTokens };
    }

    if (dryRun) {
      const content = buildCompressContent(candidate, input);
      return { status: 'preview', range: rangeLabel(candidate), preview: content, dryRun: true };
    }

    if (typeof this.hooks.executeCompress !== 'function') {
      return this.fail('backend_failed', '未配置 compress 执行器');
    }

    let attempt = 0;
    let finalRange = candidate;
    let backendMessage = '';
    let executed = false;
    let lastError = '';
    while (attempt < 2) {
      attempt += 1;
      const content = buildCompressContent(finalRange, input);
      try {
        const result = await this.hooks.executeCompress(content);
        backendMessage = typeof result === 'string' ? result : errorText(result);
        executed = true;
        break;
      } catch (error) {
        lastError = errorText(error);
        if (attempt >= 2) break;
        // One re-plan only: the failed range may have shifted under concurrent work.
        let refreshed;
        try {
          refreshed = await this.readRanges();
        } catch (refreshError) {
          return this.fail('backend_failed', `compress 失败（${lastError}），随后重读 acp_status 也失败：${errorText(refreshError)}`);
        }
        const next = chooseRange(refreshed, this.config);
        if (!next || sameRange(next, candidate)) {
          return this.fail('backend_failed', `compress 失败：${lastError}。实时状态没有给出不同的新范围；不原样重试。`);
        }
        finalRange = next;
      }
    }

    if (!executed) {
      return this.fail('backend_failed', `compress 连续失败或范围过期；已探测/重规划至多一次，现停止。最后错误：${lastError}`);
    }

    let after;
    try {
      after = await this.readRanges();
    } catch (error) {
      return this.fail('unverified', `compress 已返回，但复核 acp_status 失败：${errorText(error)}。结果未知，不要立即重压。`);
    }
    if (after.some((range) => sameRange(range, finalRange))) {
      return this.fail('unverified', `compress 返回后，${rangeId(finalRange)} 仍在可压缩列表；不能宣称成功，结果需检查，不要立即重压。`);
    }

    this.circuit.failures = 0;
    this.circuit.halted = false;
    this.circuit.lastReason = '';
    return {
      status: 'executed',
      range: rangeLabel(finalRange),
      backendMessage,
      replanned: attempt > 1,
    };
  }
}

export { formatOutcome };
