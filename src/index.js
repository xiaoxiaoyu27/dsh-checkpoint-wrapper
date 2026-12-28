/** DSH companion plugin exposing a natural-language checkpoint tool. */
import { normalizeConfig, formatOutcome } from './core.js';
import { CheckpointRunner, createCircuit } from './runner.js';

export const name = 'dsh-checkpoint-wrapper';
export const inject = ['tools'];

/** Short, always-present workflow reminder injected into the model's system context. */
export const WORKFLOW_GUIDANCE = [
  '【dsh-checkpoint-wrapper · 日常工作流】',
  '完成一个小而可验收的节点后，先用 update_stage 更新阶段/白板，再主动调用 checkpoint 一次。模型只写 topic、note、openObjectives 自然语言；不要等待用户提醒，也不要自己拼范围或直接调用 compress。',
  '只在已有实际可压缩的已消费内容时调用；同一失败不原样重试，blocked 时停止压缩并向用户如实汇报。',
].join('\n');

const TOOL_DESCRIPTION = [
  '将你写的自然语言 checkpoint 摘要安全压缩为持久上下文。',
  '【主动工作流】每完成一个可验收的小节点，先更新白板/阶段（update_stage），再在汇报或开新阶段前主动调用本工具一次；不要等用户提醒。仅当有实际可压缩的已消费内容才调用，不必每回合调用。',
  '【你只写自然语言】只填 topic（一行标题）、note（自包含正文）、可选 openObjectives。note 至少写清：结果/决定与改了哪些文件、验证证据及结果（未验证要明说）、未完成事项或下一步。不要写 mNN–mNN 范围首行、块编号、ACP 标记或机器格式；包装器会实时读取 acp_status、自行挑选达到阈值的合法范围、生成合法 compress 内容、校验后调用官方 compress 并复核。',
  '【失败处理】返回 invalid 表示本地拒绝，后端未收到任何内容；修正内容再试一次，不要原样重复。noop 表示没有足够收益，继续正常工作，不要重试。blocked 表示连续失败已熔断，必须停止压缩并向用户如实汇报。unverified 表示结果未知，先查看状态，不要立即重压。只有用户明确要求重试时才可传 retry:true；下一次成功 update_stage 也会开启新阶段熔断状态。',
  '配置 execute=true 才允许实际压缩；默认只预览，dryRun 可强制预览。',
].join('\n');

function parseArgs(raw) {
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return {}; }
  }
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function contentText(content) {
  if (!Array.isArray(content)) return '';
  return content.map((block) => {
    if (!block || typeof block !== 'object') return '';
    if (block.type === 'text' && typeof block.text === 'string') return block.text;
    if (typeof block.text === 'string') return block.text;
    return '';
  }).filter(Boolean).join('\n');
}

/** Normalize either tool-service success value or plain content blocks to text. */
export function outcomeText(result) {
  if (!result) return '';
  if (typeof result === 'string') return result;
  if (result.value && typeof result.value === 'object' && typeof result.value.text === 'string') {
    return result.value.text;
  }
  if (typeof result.value === 'string') return result.value;
  const fromContent = contentText(result.content);
  if (fromContent) return fromContent;
  if (typeof result.error?.message === 'string') return result.error.message;
  return '';
}

function ensureSuccess(result, toolName) {
  if (!result) throw new Error(`嵌套调用 ${toolName} 没有返回结果`);
  if (result.isError === true || result.error) {
    const detail = outcomeText(result) || result.error?.message || '工具返回失败（无错误文本）';
    throw new Error(`${toolName} 失败：${detail}`);
  }
  const text = outcomeText(result);
  if (toolName === 'compress' && (/^Error:\s*\[Compression FAILED/i.test(text) || /\[Compression FAILED/i.test(text))) {
    throw new Error(text);
  }
  return text;
}

function toolDefinition(execute) {
  return {
    name: 'checkpoint',
    host: 'bound',
    description: TOOL_DESCRIPTION,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['topic', 'note'],
      properties: {
        topic: { type: 'string', minLength: 2, description: '一行自然语言标题，例如：实现 checkpoint 包装器并通过自动测试。不要写 mNNN 范围编号。' },
        note: {
          type: 'string',
          description: '自包含的自然语言 checkpoint。写清：完成/决定与文件、验证方式与结果、未完成事项或下一步。至少约 80 个有效字符，最多 6000 字符。不要包含 mNN–mNN 首行、占位符或机器格式。',
        },
        openObjectives: {
          type: 'string',
          description: '可选。仍需继续的用户目标（用分号隔开）；没有则省略。',
        },
        dryRun: { type: 'boolean', description: '可选。true 仅预览生成的压缩请求，不调用 compress。' },
        retry: { type: 'boolean', description: '仅在用户明确要求重试已熔断的压缩时设为 true；不要自行解除。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: { text: { type: 'string' } },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      return execute(parseArgs(args), exec);
    },
  };
}

export class CheckpointAdapter {
  constructor(ctx, config = {}) {
    this.ctx = ctx;
    this.config = normalizeConfig(config);
    this.states = new WeakMap();
    this.allCircuits = new Set();
    this.fallbackCircuit = createCircuit();
    this.dispose = null;
    this.counter = 0;
  }

  circuitFor(exec) {
    const agent = exec?.agent;
    if (!agent || (typeof agent !== 'object' && typeof agent !== 'function')) return this.fallbackCircuit;
    let circuit = this.states.get(agent);
    if (!circuit) {
      circuit = createCircuit();
      this.states.set(agent, circuit);
      this.allCircuits.add(circuit);
    }
    return circuit;
  }

  resetAllCircuits() {
    for (const circuit of this.allCircuits) {
      circuit.failures = 0;
      circuit.halted = false;
      circuit.lastReason = '';
    }
    this.fallbackCircuit.failures = 0;
    this.fallbackCircuit.halted = false;
    this.fallbackCircuit.lastReason = '';
  }

  async callNested(toolName, args, exec) {
    const tools = this.ctx?.tools;
    if (!tools || typeof tools.execute !== 'function') {
      throw new Error('宿主 tools 服务没有可用的 execute；无法调用 acp_status/compress');
    }
    const callId = `checkpoint-${Date.now().toString(36)}-${(this.counter += 1).toString(36)}`;
    const signal = exec?.signal || new AbortController().signal;
    const input = {
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal,
      maxParallelToolCalls: 1,
    };
    if (exec?.agent !== undefined) input.agent = exec.agent;
    const batch = await tools.execute(input);
    const entry = Array.isArray(batch?.results) ? batch.results.find((item) => item?.callId === callId) : undefined;
    if (!entry) throw new Error(`嵌套调用 ${toolName} 没有返回对应 callId 的结果`);
    return ensureSuccess(entry.result, toolName);
  }

  async runCheckpoint(rawArgs, exec) {
    const runner = new CheckpointRunner({
      config: this.config,
      circuit: this.circuitFor(exec),
      hooks: {
        // Default view is the protocol's `Compressible ranges` listing. Do not
        // pass scope:"uncompressed": that diagnostic prints a different
        // "UNCOMPRESSED — …" format with no compressible-range section.
        readStatus: async () => this.callNested('acp_status', {}, exec),
        executeCompress: async (content) => this.callNested('compress', { content }, exec),
      },
    });
    const outcome = await runner.run(rawArgs);
    return outcome;
  }

  installTool() {
    const tools = this.ctx?.tools;
    if (!tools || typeof tools.register !== 'function') return;
    const dispose = tools.register(toolDefinition(async (args, exec) => {
      try {
        const outcome = await this.runCheckpoint(args, exec);
        let text = formatOutcome(outcome);
        if (outcome.status === 'blocked' && outcome.errors?.length) {
          text = `${text}\n本次失败明细：${outcome.errors.join('；')}`;
        }
        return { text };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error ?? '未知错误');
        return { text: `[checkpoint] 包装器内部错误（未确认是否写入）：${detail}。不要立即重压；先看 acp_status 与白板并向用户说明。` };
      }
    }));
    if (typeof dispose === 'function') this.dispose = dispose;
  }

  installWorkflowReset() {
    const ctx = this.ctx;
    if (typeof ctx?.on !== 'function') return;
    ctx.on('tools/result', (exec, result) => {
      try {
        if (exec?.name !== 'update_stage') return;
        if (result?.isError === true || result?.error) return;
        // A successful stage write is the explicit start of a new stage. It is
        // the only automatic re-arm; ordinary tool activity never clears a halt.
        this.resetAllCircuits();
      } catch {}
    });
  }

  installWorkflowContext() {
    const ctx = this.ctx;
    if (typeof ctx?.inject !== 'function') return;
    try {
      const fiber = ctx.inject(['systemPrompt'], (promptCtx) => {
        try {
          const provider = {
            name: 'dsh-checkpoint-wrapper:workflow',
            order: 1700,
            required: false,
            interpolate: false,
            text: () => WORKFLOW_GUIDANCE,
          };
          const register = () => promptCtx.systemPrompt.context(provider);
          if (typeof promptCtx.effect === 'function') {
            promptCtx.effect(() => {
              const dispose = register();
              return () => { if (typeof dispose === 'function') dispose(); };
            });
          } else {
            const dispose = register();
            if (typeof dispose === 'function') promptCtx.on?.('dispose', dispose);
          }
        } catch {}
      });
      if (fiber && typeof fiber.catch === 'function') fiber.catch(() => {});
    } catch {}
  }

  install() {
    this.installTool();
    this.installWorkflowReset();
    this.installWorkflowContext();
  }
}

export function apply(ctx, config = {}) {
  const adapter = new CheckpointAdapter(ctx, config);
  if (!adapter.config.enabled) return adapter;
  adapter.install();
  return adapter;
}

export { normalizeConfig, formatOutcome };
