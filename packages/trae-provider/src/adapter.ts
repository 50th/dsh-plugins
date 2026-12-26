/**
 * Trae 的 Harness LLM 适配器。
 *
 * 适配器一侧说 `dsh-llm` 的中立词汇，另一侧说 Trae IDE 网关：
 *
 * - 请求消息转成 Trae `messages`（工具调用走 `function_call`，工具结果走
 *   `role: "tool"`），
 * - 工具 schema 的 JSON Schema 序列化成字符串，这是网关
 *   `tools[].function.parameters` 字段要求的形状，
 * - 网关 SSE `output` 事件转成块增量，`token_usage` 转成 Harness 的
 *   usage 分片，
 * - 网关与传输失败转成带稳定 code 的终态失败，交给重试策略分类。
 */

import type { TraeCatalog } from './catalog.js'

const PROVIDER_ID = 'trae'
const PROVIDER_NAME = 'Trae'
const REASONING_LEVELS = new Set(['light', 'high', 'extra_high'])

/** 为从旧目录里选到历史 id 的用户保留别名。 */
const MODEL_ALIASES: Record<string, string> = {
  'DeepSeek-V4-Pro': 'DeepSeek-V4-Pro-Official',
  'DeepSeek-V4-Flash-Official': 'DeepSeek-V4-Flash',
}

const REASONING_EFFORTS = [
  { id: 'light', name: '快速', description: '关闭深度思考，响应更快' },
  { id: 'high', name: '深度', description: '默认的深度思考档位' },
  { id: 'extra_high', name: '极深', description: '最高推理强度，耗时更长' },
]

/** Harness 内容块（只描述本适配器读取的字段）。 */
interface ContentBlockLike {
  type?: string
  text?: string
  toolCallId?: string
  content?: ContentBlockLike[]
  isError?: boolean
  id?: string
  name?: string
  arguments?: string
  attachment?: { name?: string }
}

/** Harness 消息（只描述本适配器读取的字段）。 */
interface MessageLike {
  role?: string
  content?: ContentBlockLike[]
  source?: { kind?: string; callId?: string }
  /** tool 角色消息顶层的调用 id。 */
  toolCallId?: string
  /** tool 角色消息是否失败。 */
  isError?: boolean
}

/** Harness 工具声明。 */
interface ToolLike {
  name?: string
  description?: string
  parameters?: Record<string, unknown>
}

/** 一次生成请求（只描述本适配器读取的字段）。 */
export interface GenerateOptionsLike {
  provider?: string
  model: string
  /** DSH 会话 id；Trae 按它把一次会话的多个步骤算作同一段对话。 */
  sessionId?: string
  reasoningEffort?: string
  messages?: MessageLike[]
  system?: string
  tools?: ToolLike[]
  maxTokens?: number
  temperature?: number
  stop?: string[]
  signal?: AbortSignal
}

/** 用量统计。 */
export interface UsageLike {
  inputTokens: number
  outputTokens: number
  totalTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
}

/** 结束块携带的完整内容块。 */
type BlockEndBlock =
  | { type: 'reasoning'; text: string }
  | { type: 'text'; text: string }
  | { type: 'tool-call'; id: string; name: string; arguments: string }

/** 结束原因。 */
type FinishReason =
  | { kind: 'stop' }
  | { kind: 'tool-calls' }
  | { kind: 'max-tokens' }
  | { kind: 'error'; failure: LlmFailureDetails }

/** 适配器发出的流分片。 */
export type StreamChunk =
  | { type: 'block-start'; index: number; blockType: string }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id: string; name?: string; argumentsDelta: string }
  | { type: 'block-end'; index: number; block: BlockEndBlock }
  | { type: 'usage'; usage: UsageLike }
  | { type: 'finish'; reason: FinishReason }

/** 失败事实。 */
interface LlmFailureDetails {
  message: string
  code: string
  status?: number
}

/** 带稳定 code 的错误。 */
interface TraeError extends Error {
  code?: string
  failure?: LlmFailureDetails
}

/** 诊断记录器。 */
export interface DiagnosticSink {
  record?(info: Record<string, unknown>): void
}

/** 线协议消息。 */
type WireMessage = Record<string, unknown>

function upstreamModel(model: string): string {
  return MODEL_ALIASES[model] ?? model
}

function reasoningLevel(effort: string | undefined): string {
  const value = typeof effort === 'string' ? effort : ''
  return REASONING_LEVELS.has(value) ? value : 'high'
}

function textOf(blocks: ContentBlockLike[] | undefined): string {
  if (!Array.isArray(blocks)) return ''
  const parts: string[] = []
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block?.type === 'image') parts.push('[图片已省略：Trae 通道当前按纯文本转发]')
    else if (block?.type === 'file') parts.push(`[文件 ${block.attachment?.name ?? ''} 已上传，但该通道只接受文本]`)
  }
  return parts.join('\n')
}

function resultText(blocks: ContentBlockLike[] | undefined, isError: boolean): string {
  const text = textOf(blocks)
  return isError ? `${text}\n[tool error]` : text
}

/**
 * 把一条 Harness 消息投影成零到多条 Trae 线协议消息。
 * @param message Harness 消息。
 * @returns 按顺序排列的线协议消息。
 */
function convertMessage(message: MessageLike | undefined | null): WireMessage[] {
  if (message === undefined || message === null) return []

  if (message.role === 'system') {
    const text = textOf(message.content)
    return text === '' ? [] : [{ role: 'system', content: [{ type: 'text', text }] }]
  }

  // DSH 的工具结果消息是 role: "tool" + 顶层 toolCallId，content 为普通内容块
  // （text/image/file），不存在 tool-result 块。旧形状的 tool-result 块仍兼容。
  if (message.role === 'tool' || message.source?.kind === 'tool') {
    const blocks = message.content ?? []
    const legacy = blocks.filter((block) => block?.type === 'tool-result')
    if (legacy.length > 0) {
      const results: WireMessage[] = []
      for (const block of legacy) {
        results.push({
          role: 'tool',
          tool_call_id: String(block.toolCallId ?? message.source?.callId ?? ''),
          content: [{ type: 'text', text: resultText(block.content, block.isError === true) }],
        })
      }
      return results
    }
    return [
      {
        role: 'tool',
        tool_call_id: String(message.toolCallId ?? message.source?.callId ?? ''),
        content: [{ type: 'text', text: resultText(blocks, message.isError === true) }],
      },
    ]
  }

  if (message.role === 'assistant') {
    const text = textOf(message.content)
    const toolCalls = (message.content ?? [])
      .filter((block) => block?.type === 'tool-call')
      .map((block) => ({
        id: String(block.id),
        type: 'function',
        function_call: {
          name: block.name,
          arguments: typeof block.arguments === 'string' ? block.arguments : '{}',
        },
      }))
    if (text === '' && toolCalls.length === 0) return []
    return [
      {
        role: 'assistant',
        // 纯工具调用时省略 content，避免网关拒绝空文本块。
        ...(text === '' ? {} : { content: [{ type: 'text', text }] }),
        ...(toolCalls.length === 0 ? {} : { tool_calls: toolCalls }),
      },
    ]
  }

  const text = textOf(message.content)
  if (text === '') return []
  return [{ role: 'user', content: [{ type: 'text', text }] }]
}

/**
 * 为一次 Harness 调用构建网关请求体。
 * @param options 调用选项。
 * @returns Trae 请求体。
 */
export function buildBody(options: GenerateOptionsLike): Record<string, unknown> {
  if (Array.isArray(options.stop) && options.stop.length > 0) {
    throw failure('Trae 通道不支持 stop 序列；请改用提示词约束输出。', 'UNSUPPORTED_OPTION')
  }
  const systemParts: string[] = []
  if (typeof options.system === 'string' && options.system !== '') systemParts.push(options.system)
  const messages: WireMessage[] = []
  for (const message of options.messages ?? []) {
    if (message?.role === 'system') {
      const text = textOf(message.content)
      if (text !== '') systemParts.push(text)
      continue
    }
    messages.push(...convertMessage(message))
  }
  if (systemParts.length > 0) {
    messages.unshift({ role: 'system', content: [{ type: 'text', text: systemParts.join('\n\n') }] })
  }

  const model = upstreamModel(options.model)
  const level = reasoningLevel(options.reasoningEffort)
  // 请求体对齐 Trae 3.4.x 客户端自己的 llm_utils_chat：模型按
  // config_name/model 指名，不再用 custom_model 块；推理档位字段名是
  // reasoning_effort；session_id 是会话级 id，缺省才临时生成。
  const body: Record<string, unknown> = {
    messages,
    model,
    config_name: model,
    function: 'chat_v3',
    stream: true,
    request_id: globalThis.crypto.randomUUID(),
    session_id:
      typeof options.sessionId === 'string' && options.sessionId !== ''
        ? options.sessionId
        : globalThis.crypto.randomUUID(),
    reasoning_effort: level,
  }
  if (Array.isArray(options.tools) && options.tools.length > 0) {
    body.tools = options.tools
      .filter((tool) => typeof tool?.name === 'string' && tool.name !== '')
      .map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: typeof tool.description === 'string' ? tool.description : '',
          parameters: JSON.stringify(tool.parameters ?? { type: 'object', properties: {} }),
        },
      }))
    body.tool_choice = 'auto'
  }
  if (typeof options.maxTokens === 'number' && options.maxTokens > 0) body.max_tokens = options.maxTokens
  if (typeof options.temperature === 'number') body.temperature = options.temperature
  return body
}

function failure(message: string, code: string, status?: number): TraeError {
  const error = new Error(message) as TraeError
  error.code = code
  error.failure = { message, code, ...(status === undefined ? {} : { status }) }
  return error
}

function classifyHttp(status: number, detail: string): TraeError {
  const text = detail.slice(0, 500)
  if (status === 403 && /access_rejected|\[U002\]/i.test(detail)) {
    return failure(
      `Trae 网关拒绝了该请求路由（HTTP 403，access_rejected）。登录态与积分可能仍然有效，通常是客户端协议或网关策略变更。${text}`,
      'INVALID_REQUEST',
      status,
    )
  }
  if (status === 401 || status === 403) {
    return failure(`Trae 拒绝了这个登录态（HTTP ${status}）。请在 Trae 桌面端重新登录后重启 DSH。${text}`, 'AUTH', status)
  }
  if (status === 402) return failure(`Trae 积分不足（HTTP 402）。${text}`, 'QUOTA', status)
  if (status === 429) return failure(`Trae 请求过于频繁（HTTP 429）。${text}`, 'RATE_LIMIT', status)
  if (status >= 500) return failure(`Trae 网关错误（HTTP ${status}）。${text}`, 'SERVER', status)
  return failure(`Trae 请求被拒绝（HTTP ${status}）。${text}`, 'INVALID_REQUEST', status)
}

/** 上游限流码：Trae 网关在账号级限流时以裸错误事件返回 4011。 */
const RATE_LIMIT_CODE = 4011

function isRateLimitEvent(code: unknown, text: string): boolean {
  if (Number(code) === RATE_LIMIT_CODE) return true
  return /rate limit|too many requests|请求过于频繁|请求频率|限流/i.test(text)
}

function classifyEvent(code: unknown, message: unknown): TraeError {
  const text = typeof message === 'string' ? message : JSON.stringify(message ?? {})
  if (Number(code) === RATE_LIMIT_CODE && /access_rejected|\[U002\]/i.test(text)) {
    return failure(
      `Trae 网关拒绝了该请求路由（access_rejected）。登录态与积分可能仍然有效，通常是客户端协议或网关策略变更。${text}`,
      'INVALID_REQUEST',
    )
  }
  if (isRateLimitEvent(code, text)) {
    return failure(
      `Trae 账号触发限流${Number(code) === RATE_LIMIT_CODE ? '（4011）' : ''}：${text}。` +
        '该限制按 Trae 账号生效，插件无法绕过；请等待几分钟后重试，或先确认 Trae 客户端没有同时在用同一账号高频调用。',
      'RATE_LIMIT',
    )
  }
  if (code === 4026) {
    return failure(
      `Trae 上下文超出上限（约 256K token）：${text}。请压缩会话（/compact）或新建会话后重试。`,
      'INVALID_REQUEST',
    )
  }
  if (code === 3003 || code === 5001) return failure(`Trae 模型服务暂时不可用：${text}`, 'SERVER')
  if (code === 4001 || code === 400) return failure(`Trae 拒绝了请求参数：${text}`, 'INVALID_REQUEST')
  if (code === 401 || code === 403) return failure(`Trae 登录态已失效：${text}`, 'AUTH')
  return failure(`Trae 返回错误：${text}`, 'SERVER')
}

function tokenNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/**
 * 把 SSE 字节流增量切分成具名事件。
 * @param body 响应体。
 * @returns 解析后的事件。
 */
async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      // 兼容 CRLF：先归一化换行，再按空行分帧；分块边界落在 \r 与 \n 之间时，
      // 下一轮拼接后仍会被替换。
      buffer = buffer.replace(/\r\n/g, '\n')
      let boundary = buffer.indexOf('\n\n')
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const parsed = parseFrame(frame)
        if (parsed !== undefined) yield parsed
        boundary = buffer.indexOf('\n\n')
      }
    }
    const tail = parseFrame(buffer)
    if (tail !== undefined) yield tail
  } finally {
    reader.cancel().catch(() => {})
  }
}

function parseFrame(frame: string | undefined): { event: string; data: string } | undefined {
  if (typeof frame !== 'string' || frame.trim() === '') return undefined
  let event = 'message'
  const data: string[] = []
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) data.push(line.slice(5).trimStart())
  }
  if (data.length === 0) return undefined
  return { event, data: data.join('\n') }
}

/**
 * 把一次 Trae 补全流转成 Harness 分片。
 * @param options 调用选项。
 * @param upstream 网关客户端。
 * @param catalog 模型目录。
 * @param diagnostics 诊断记录器。
 * @returns 中立流分片。
 */
async function* generate(
  options: GenerateOptionsLike,
  upstream: import('./upstream.js').TraeUpstream,
  catalog: TraeCatalog,
  diagnostics: DiagnosticSink | undefined,
): AsyncGenerator<StreamChunk> {
  const body = buildBody(options)
  const note = (error: unknown): void => {
    try {
      diagnostics?.record?.({
        at: Date.now(),
        model: body.model,
        toolCount: Array.isArray(body.tools) ? body.tools.length : 0,
        inputChars: JSON.stringify(body.messages).length,
        code:
          (error as { failure?: { code?: string }; code?: string })?.failure?.code ??
          (error as { code?: string })?.code ??
          null,
        message: error instanceof Error ? error.message : String(error),
      })
    } catch {
      // 诊断永远不能掩盖真实失败。
    }
  }
  /** 在用户可见的失败中明确列出实际上游模型。 */
  const withModel = (error: TraeError): TraeError => {
    const message = `${error.message}（模型 ${String(body.model)}）`
    error.message = message
    if (error.failure !== undefined) error.failure.message = message
    return error
  }
  let response: Response
  try {
    response = await upstream.chat(body, options.signal)
  } catch (error) {
    note(error)
    throw error
  }
  if (!response.ok) {
    const error = withModel(classifyHttp(response.status, await response.text().catch(() => '')))
    note(error)
    throw error
  }
  const contentType = response.headers.get('content-type') ?? ''
  if (!contentType.includes('text/event-stream')) {
    const detail = await response.text().catch(() => '')
    const error = withModel(failure(`Trae 返回了非流式响应：${detail.slice(0, 300)}`, 'SERVER', response.status))
    note(error)
    throw error
  }

  let nextIndex = 0
  let reasoningIndex = -1
  let textIndex = -1
  let nextToolIndex = 0
  const toolBlocks = new Map<number, { blockIndex: number; id: string; name: string; arguments: string }>()
  let reasoningStarted = false
  let textStarted = false
  let reasoningText = ''
  let outputText = ''
  let usage: UsageLike | undefined
  let finishReason = 'stop'

  const startTool = (key: number, id: string | undefined, name: string | undefined) => {
    const blockIndex = nextIndex
    nextIndex += 1
    nextToolIndex += 1
    const record = { blockIndex, id: id || `call_${nextToolIndex}`, name: name || '', arguments: '' }
    toolBlocks.set(key, record)
    return record
  }

  for await (const frame of sseEvents(response.body as ReadableStream<Uint8Array>)) {
    if (frame.event === 'error') {
      let payload: Record<string, unknown> = {}
      try {
        payload = JSON.parse(frame.data) as Record<string, unknown>
      } catch {
        payload = { message: frame.data }
      }
      const error = withModel(classifyEvent(payload.code, payload.message))
      note(error)
      throw error
    }

    if (frame.event === 'output') {
      let payload: Record<string, unknown>
      try {
        payload = JSON.parse(frame.data) as Record<string, unknown>
      } catch {
        continue
      }

      if (typeof payload.reasoning_content === 'string' && payload.reasoning_content !== '') {
        if (!reasoningStarted) {
          reasoningStarted = true
          reasoningIndex = nextIndex
          nextIndex += 1
          yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' }
        }
        reasoningText += payload.reasoning_content
        yield { type: 'reasoning-delta', index: reasoningIndex, text: payload.reasoning_content }
      }

      if (typeof payload.response === 'string' && payload.response !== '') {
        if (!textStarted) {
          textStarted = true
          textIndex = nextIndex
          nextIndex += 1
          yield { type: 'block-start', index: textIndex, blockType: 'text' }
        }
        outputText += payload.response
        yield { type: 'text-delta', index: textIndex, text: payload.response }
      }

      if (Array.isArray(payload.tool_calls)) {
        const calls = payload.tool_calls as Array<{
          index?: unknown
          id?: unknown
          function_call?: { name?: unknown; arguments?: unknown }
        }>
        for (const [ordinal, call] of calls.entries()) {
          const key: number = typeof call?.index === 'number' ? call.index : ordinal
          const name = call?.function_call?.name
          const args = call?.function_call?.arguments
          let record = toolBlocks.get(key)
          if (record === undefined) {
            record = startTool(key, typeof call?.id === 'string' ? call.id : undefined, typeof name === 'string' ? name : undefined)
            yield { type: 'block-start', index: record.blockIndex, blockType: 'tool-call' }
          }
          if (typeof call?.id === 'string' && call.id !== '') record.id = call.id
          if (typeof name === 'string' && name !== '') record.name = name
          if (typeof args === 'string' && args !== '') {
            record.arguments += args
            yield {
              type: 'tool-call-delta',
              index: record.blockIndex,
              id: record.id,
              ...(record.name === '' ? {} : { name: record.name }),
              argumentsDelta: args,
            }
          }
        }
      }
      continue
    }

    if (frame.event === 'token_usage') {
      let payload: Record<string, unknown>
      try {
        payload = JSON.parse(frame.data) as Record<string, unknown>
      } catch {
        continue
      }
      const prompt = tokenNumber(payload.prompt_tokens)
      const completion = tokenNumber(payload.completion_tokens)
      const cacheRead = tokenNumber(payload.cache_read_input_tokens)
      const cacheWrite = tokenNumber(payload.cache_creation_input_tokens)
      usage = {
        inputTokens: Math.max(0, prompt - cacheRead - cacheWrite),
        outputTokens: completion,
        ...(prompt + completion > 0 ? { totalTokens: prompt + completion } : {}),
        ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
        ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
        ...(tokenNumber(payload.reasoning_tokens) > 0 ? { reasoningTokens: tokenNumber(payload.reasoning_tokens) } : {}),
      }
      continue
    }

    if (frame.event === 'done') {
      try {
        const payload = JSON.parse(frame.data) as { finish_reason?: unknown }
        if (typeof payload.finish_reason === 'string') finishReason = payload.finish_reason
      } catch {
        // 终止事件格式异常时保留默认结束原因。
      }
    }
  }

  if (reasoningStarted) yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoningText } }
  if (textStarted) yield { type: 'block-end', index: textIndex, block: { type: 'text', text: outputText } }
  for (const record of toolBlocks.values()) {
    yield {
      type: 'block-end',
      index: record.blockIndex,
      block: { type: 'tool-call', id: record.id, name: record.name, arguments: record.arguments },
    }
  }

  const noContent = !reasoningStarted && !textStarted && toolBlocks.size === 0
  if (noContent) {
    const error = withModel(failure('Trae 返回了空响应（没有文本，也没有工具调用），可以重试一次。', 'EMPTY_RESPONSE'))
    note(error)
    // 提供方带内失败：按适配器约定以终态 error finish 结束，交给重试策略。
    yield { type: 'finish', reason: { kind: 'error', failure: { message: error.message, code: 'EMPTY_RESPONSE' } } }
    return
  }

  if (usage !== undefined) yield { type: 'usage', usage }

  const reason: FinishReason =
    toolBlocks.size > 0
      ? { kind: 'tool-calls' }
      : finishReason === 'length' || finishReason === 'max_tokens'
        ? { kind: 'max-tokens' }
        : { kind: 'stop' }
  yield { type: 'finish', reason }
}

/** 适配器依赖。 */
export interface TraeAdapterDeps {
  upstream: import('./upstream.js').TraeUpstream
  catalog: TraeCatalog
  diagnostics?: DiagnosticSink
}

/**
 * 为 `trae` provider 路由构建适配器对象。
 * @param deps 运行时服务。
 * @returns 与 `LlmAdapter` 兼容的实例。
 */
export function createTraeAdapter(deps: TraeAdapterDeps) {
  const { upstream, catalog, diagnostics } = deps

  const resolveModel = async (provider: string, model: string) => {
    const known = catalog.find(model)
    const capacity = catalog.capacity(model)
    const efforts =
      known?.efforts === undefined
        ? undefined
        : REASONING_EFFORTS.filter((effort) => known.efforts?.includes(effort.id))
    return {
      provider,
      id: model,
      name: known?.name ?? model,
      ...(known?.description === undefined ? {} : { description: known.description }),
      inputModalities: ['text'],
      context: { contextWindow: capacity.contextWindow },
      defaultMaxTokens: capacity.maxTokens,
      ...(efforts === undefined
        ? {}
        : { reasoning: { efforts, ...(known?.defaultEffort === undefined ? {} : { defaultEffort: known.defaultEffort }) } }),
    }
  }

  return {
    providerInfo(provider: string) {
      return { id: provider, name: PROVIDER_NAME }
    },

    providerRetryPolicy() {
      return undefined
    },

    /** 该路由不声明提供方侧图片定价。 */
    imageRequestPricing() {
      return undefined
    },

    /** 纯文本路由：请求中的图片永远不会转发给 Trae。 */
    imageRequestTarget(_provider: string, _model: string, image: { width: number; height: number }) {
      return { width: image.width, height: image.height, maxBytes: 20 * 1024 * 1024 }
    },

    async listModels() {
      return catalog.list()
    },

    resolveModel,

    async prepareCall(provider: string, model: string) {
      const resolved = await resolveModel(provider, model)
      return {
        model: resolved,
        stream: (options: GenerateOptionsLike) => generate(options, upstream, catalog, diagnostics),
      }
    },

    stream(options: GenerateOptionsLike) {
      return generate(options, upstream, catalog, diagnostics)
    },
  }
}

export { PROVIDER_ID, PROVIDER_NAME, REASONING_EFFORTS }
