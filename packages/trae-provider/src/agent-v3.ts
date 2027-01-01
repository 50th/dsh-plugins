/**
 * Trae CN agent-v3 聊天协议（`create_agent_task`）。
 *
 * Trae CN 3.4.x 客户端的主对话已经不再使用 `llm_utils_chat`（新网关会对该
 * 路由返回 HTTP 403 `access_rejected [U002]`），而是走
 * `POST https://api5-normal.mchost.guru/api/agent/v3/create_agent_task`：
 *
 * - 请求体是完整的 agent 任务结构，并使用 AES-256-GCM 加密（`x-request-pin`
 *   携带 8 字节盐，`x-requested-at` 作为附加认证数据）；
 * - 请求头带 `x-plugin-channel: stable_cn`、`User-Agent: TraeClient/TTNet`、
 *   `x-harness: 1` 等客户端标识；
 * - 响应 SSE 事件（`thought` / `tool_call` / `token_usage` /
 *   `turn_completion`）在这里翻译成适配器已经消费的 `output` /
 *   `token_usage` / `done` / `error` 形态。
 *
 * 协议常量与结构来自公开的 agent-v3 参考实现（trae2api-hub / dsh-connect-trae），
 * 不含任何用户凭据。
 */

import { execFileSync } from 'node:child_process'
import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { cpus, release } from 'node:os'
import { join } from 'node:path'
import { deviceHeaders, type TraeSession } from './auth.js'

export const TRAE_AGENT_V3_ORIGIN = 'https://api5-normal.mchost.guru'
export const TRAE_AGENT_V3_PATH = '/api/agent/v3/create_agent_task'

/** 客户端当前下发的协议密钥（32 字节 hex），可用环境变量覆盖以便密钥轮换。 */
const DEFAULT_BASE_KEY_HEX = '6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955'
const APP_ID = '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8'
const FALLBACK_APP_VERSION = '3.4.44'
/** Trae CN 3.4.38+ 在 `x-app-version-code` / `x-ide-version-code` 上发送的版本码。 */
const VERSION_CODE_FALLBACK = '20261124'
/** 新网关会以 4011 拒绝过短的 `available_tool_list`。 */
const AVAILABLE_TOOL_SLOTS = 16
/** 实测网关对解密后的请求体有约 3 MiB 上限，超出会返回 403 access_rejected。 */
const MAX_AGENT_V3_BODY_BYTES = 3 * 1024 * 1024

/** 从本机 Trae 客户端与登录态解析出的请求身份。 */
export interface TraeIdentity {
  platform: NodeJS.Platform
  deviceType: string
  machineId: string
  deviceId: string
  appVersion: string
  versionCode: string
  deviceBrand: string
  deviceCpu: string
  osVersion: string
}

/** agent-v3 请求体超过网关大小上限；上游据此决定是否回退旧通道。 */
export class AgentV3BodyTooLargeError extends Error {
  constructor(readonly bytes: number) {
    super(
      `Trae agent-v3 请求体约 ${(bytes / 1024 / 1024).toFixed(1)} MiB，超过网关 3 MiB 上限；请精简上下文或开启新会话。`,
    )
    this.name = 'AgentV3BodyTooLargeError'
  }
}

/** `buildAgentV3Body` 的产物。 */
export interface AgentV3BuildResult {
  body: Record<string, unknown>
  /** 与 body 对应的 JSON 文本，供上游直接加密，避免再次序列化。 */
  json: string
  /** 声明给上游的工具名集合，用于解包模型返回的工具调用。 */
  allowed: ReadonlySet<string>
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function textValue(value: unknown): string {
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === 'string') return part
        const record = asRecord(part)
        return record === undefined ? '' : asString(record.text)
      })
      .join('')
  }
  return typeof value === 'string' ? value : ''
}

let cachedDeviceBrand: string | undefined
let cachedOsVersion: string | undefined
let cachedAppVersion: string | undefined

function readWindowsRegistryValue(key: string, name: string): string | undefined {
  try {
    const output = execFileSync('reg', ['query', key, '/v', name], {
      encoding: 'utf8',
      windowsHide: true,
    })
    const line = output.split(/\r?\n/).find((entry) => entry.includes('REG_SZ'))
    return line?.split('REG_SZ')[1]?.trim() || undefined
  } catch {
    return undefined
  }
}

function detectDeviceBrand(): string {
  if (cachedDeviceBrand !== undefined) return cachedDeviceBrand
  if (process.platform !== 'win32') return (cachedDeviceBrand = 'All Series')
  const maker = readWindowsRegistryValue('HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS', 'SystemManufacturer')
  const model = readWindowsRegistryValue('HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS', 'SystemProductName')
  cachedDeviceBrand = [maker, model].filter(Boolean).join(' ') || 'All Series'
  return cachedDeviceBrand
}

function detectDeviceCpu(): string {
  const model = cpus()[0]?.model ?? ''
  if (/intel/i.test(model)) return 'Intel'
  if (/amd/i.test(model)) return 'AMD'
  return 'Intel'
}

function detectOsVersion(): string {
  if (cachedOsVersion !== undefined) return cachedOsVersion
  if (process.platform === 'darwin') return (cachedOsVersion = `macOS ${release()}`)
  if (process.platform !== 'win32') return (cachedOsVersion = `Linux ${release()}`)
  const product = readWindowsRegistryValue(
    'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion',
    'ProductName',
  )
  cachedOsVersion = product ?? 'Windows 11 Pro'
  return cachedOsVersion
}

function appVersionCandidates(): string[] {
  const names = ['Trae CN', 'TRAE SOLO CN', 'Trae', 'TRAE SOLO']
  if (process.platform === 'win32') {
    const root = process.env.LOCALAPPDATA
    if (!root) return []
    return names.map((name) => join(root, 'Programs', name, 'resources', 'app', 'product.json'))
  }
  if (process.platform === 'darwin') {
    return names.map((name) =>
      join('/Applications', `${name}.app`, 'Contents', 'Resources', 'app', 'product.json'),
    )
  }
  return names.flatMap((name) => [
    join('/opt', name, 'resources', 'app', 'product.json'),
    join('/usr/share', name, 'resources', 'app', 'product.json'),
  ])
}

function detectAppVersion(): string {
  if (cachedAppVersion !== undefined) return cachedAppVersion
  for (const file of appVersionCandidates()) {
    try {
      if (!existsSync(file)) continue
      const doc = JSON.parse(readFileSync(file, 'utf8')) as { appVersion?: unknown }
      if (typeof doc.appVersion === 'string' && doc.appVersion.trim() !== '') {
        cachedAppVersion = doc.appVersion.trim()
        return cachedAppVersion
      }
    } catch {
      // 安装目录不可读时继续尝试下一个候选，最终回退到已知版本。
    }
  }
  cachedAppVersion = FALLBACK_APP_VERSION
  return cachedAppVersion
}

/**
 * 解析当前账号的客户端身份。
 * @param session 当前 Trae 登录会话。
 * @returns 请求头与请求体需要的身份字段。
 */
export function resolveIdentity(session: TraeSession): TraeIdentity {
  const device = deviceHeaders(session)
  const build = typeof session.buildVersion === 'string' ? session.buildVersion.trim() : ''
  return {
    platform: process.platform,
    deviceType: process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'windows' : process.platform,
    machineId: device.machineId,
    deviceId: device.deviceId,
    appVersion: detectAppVersion(),
    versionCode: /^\d+$/.test(build) ? build : VERSION_CODE_FALLBACK,
    deviceBrand: detectDeviceBrand(),
    deviceCpu: detectDeviceCpu(),
    osVersion: detectOsVersion(),
  }
}

function agentV3BaseKey(): Buffer {
  const raw = process.env.TRAE_AGENT_V3_BASE_KEY ?? process.env.TRAE_BASE_KEY ?? DEFAULT_BASE_KEY_HEX
  const trimmed = raw.trim()
  if (!/^[a-f0-9]{64}$/i.test(trimmed)) {
    throw new Error('TRAE_AGENT_V3_BASE_KEY 必须是 32 字节十六进制密钥')
  }
  return Buffer.from(trimmed, 'hex')
}

/**
 * 构造 `create_agent_task` 请求头。
 * @param session 当前登录会话。
 * @param identity 客户端身份。
 * @param pin 加密盐（十六进制）。
 * @param requestedAt 请求时间戳（秒字符串）。
 * @param [nowMs] 毫秒时间戳，便于测试注入。
 * @returns 请求头。
 */
export function buildAgentV3Headers(
  session: TraeSession,
  identity: TraeIdentity,
  pin: string,
  requestedAt: string,
  nowMs = Date.now(),
): Record<string, string> {
  const requestId = randomUUID()
  const traceId = requestId.replaceAll('-', '').slice(0, 32)
  return {
    Authorization: `Cloud-IDE-JWT ${session.token}`,
    'X-Ide-Token': session.token,
    'X-Cloudide-Token': session.token,
    'x-plugin-channel': 'stable_cn',
    'Package-Type': 'stable_cn',
    'User-Agent': 'TraeClient/TTNet',
    'x-app-id': APP_ID,
    'x-machine-id': identity.machineId,
    'x-device-id': identity.deviceId,
    'x-device-type': identity.deviceType,
    'x-device-brand': encodeURIComponent(identity.deviceBrand),
    'x-device-cpu': identity.deviceCpu,
    'x-os-version': encodeURIComponent(identity.osVersion),
    'x-app-version': identity.appVersion,
    'x-ide-version': identity.appVersion,
    'App-Version': identity.appVersion,
    'x-app-version-code': identity.versionCode,
    'x-ide-version-code': identity.versionCode,
    'x-ide-version-type': 'stable',
    'x-uid': session.userId ?? '',
    'x-request-id': requestId,
    'x-trae-request-id': requestId,
    'x-custom-trace-id': traceId,
    'x-flow-traceparent': `04-${traceId}-${traceId.slice(0, 16)}-01`,
    Traceparent: `00-${traceId}-${traceId.slice(0, 16)}-01`,
    'request-traffic-type': 'prod',
    'X-User-Region': 'CN',
    'X-Harness': '1',
    'X-Bridge-Transport': 'aha',
    'X-Agent-Host-Type': '0',
    'X-Lgw-Req-Sdk-Type': '3',
    'X-Request-Pin': pin,
    'X-Requested-At': requestedAt,
    'X-Requested-At-Ms': String(nowMs),
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  }
}

/**
 * 用 AES-256-GCM 加密 agent-v3 请求体。
 * @param plaintext 明文 JSON。
 * @param [baseKey] 32 字节密钥；缺省读取协议常量或环境变量。
 * @returns 加密后的 base64 请求体与配套请求头取值。
 */
export function encryptAgentV3Body(
  plaintext: string,
  baseKey: Buffer = agentV3BaseKey(),
): { body: string; pin: string; requestedAt: string } {
  const salt = randomBytes(8)
  const nonce = randomBytes(12)
  const requestedAt = String(Math.floor(Date.now() / 1000))
  const key = Buffer.from(baseKey)
  for (let index = 0; index < 8; index += 1) {
    key[index] = (key[index] ?? 0) ^ (salt[index] ?? 0)
  }
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(requestedAt, 'utf8'))
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const blob = Buffer.concat([nonce, ciphertext, cipher.getAuthTag()])
  return { body: blob.toString('base64'), pin: salt.toString('hex'), requestedAt }
}

/** 把 JSON Schema draft-3 的属性级 `required: true` 提升为 draft-4 的数组。 */
function normalizeSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeSchema)
  if (typeof value !== 'object' || value === null) return value
  const source = value as Record<string, unknown>
  const result: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(source)) {
    if (key === 'required' && typeof entry === 'boolean') continue
    result[key] = normalizeSchema(entry)
  }
  const properties = source.properties
  if (typeof properties === 'object' && properties !== null && !Array.isArray(properties)) {
    const promoted: string[] = []
    if (Array.isArray(source.required)) {
      for (const name of source.required) {
        if (typeof name === 'string' && !promoted.includes(name)) promoted.push(name)
      }
    }
    for (const [name, property] of Object.entries(properties as Record<string, unknown>)) {
      const record = asRecord(property)
      if (record?.required === true && !promoted.includes(name)) promoted.push(name)
    }
    if (promoted.length > 0) result.required = promoted
  }
  return result
}

interface AgentV3ToolSpec {
  name: string
  label: string
  full_label: string
  description: string
  input_schema: string
}

interface AgentV3ToolInfo {
  servers: Array<{
    server_name: string
    server_label: string
    defer_loading: boolean
    defer_loading_server_name: string
    tools: AgentV3ToolSpec[]
  }>
  names: Record<string, string[]>
  allowed: Set<string>
  available: string[]
}

function toolInfoOf(wire: Record<string, unknown>): AgentV3ToolInfo {
  const empty = (): AgentV3ToolInfo => ({ servers: [], names: {}, allowed: new Set<string>(), available: [] })
  const tools = wire.tools
  if (!Array.isArray(tools)) return empty()
  const specs: AgentV3ToolSpec[] = []
  const names: string[] = []
  const seen = new Set<string>()
  for (const raw of tools) {
    const tool = asRecord(raw)
    if (tool === undefined) continue
    const fn = asRecord(tool.function) ?? tool
    const name = asString(fn.name).trim()
    if (name === '' || seen.has(name)) continue
    const description = asString(fn.description)
    let schema: unknown = { type: 'object', properties: {} }
    if (typeof fn.parameters === 'string') {
      try {
        schema = JSON.parse(fn.parameters) as unknown
      } catch {
        // 无法解析的 schema 字符串按空对象处理。
      }
    } else if (asRecord(fn.parameters) !== undefined) {
      schema = fn.parameters
    }
    specs.push({
      name,
      label: name,
      full_label: `client_${name}`,
      description,
      input_schema: JSON.stringify(normalizeSchema(schema)),
    })
    names.push(name)
    seen.add(name)
  }
  if (specs.length === 0) return empty()
  return {
    servers: [
      {
        server_name: 'client',
        server_label: 'client',
        defer_loading: false,
        defer_loading_server_name: 'client',
        tools: specs,
      },
    ],
    names: { client: names },
    allowed: new Set(names),
    available: names.map((name) => `client_${name}`),
  }
}

function availableToolList(available: readonly string[]): string[] {
  const names = [...new Set(available.map((name) => name.trim()).filter((name) => name !== ''))]
  const length = Math.max(AVAILABLE_TOOL_SLOTS, names.length)
  return Array.from({ length }, (_, index) => names[index] ?? `__trae_client_tool_slot_${index}`)
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const raw of content) {
    const block = asRecord(raw)
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

function toolCallText(call: Record<string, unknown>, withCallLabel: boolean): string {
  const fn = asRecord(call.function_call) ?? asRecord(call.function) ?? {}
  const name = asString(fn.name ?? call.name).trim()
  const rawArgs = fn.arguments ?? call.arguments
  const args =
    rawArgs === null || rawArgs === undefined
      ? withCallLabel ? '{}' : ''
      : typeof rawArgs === 'object'
        ? JSON.stringify(rawArgs)
        : String(rawArgs)
  const id = asString(call.id ?? call.call_id)
  return withCallLabel
    ? `Assistant [tool_call ${name}(${id})]: ${args}`
    : `[Assistant called tool ${name} (call_id=${id}) with arguments: ${args}]`
}

function callNamesOf(messages: readonly unknown[]): Map<string, string> {
  const names = new Map<string, string>()
  for (const raw of messages) {
    const message = asRecord(raw)
    if (message === undefined || !Array.isArray(message.tool_calls)) continue
    for (const rawCall of message.tool_calls) {
      const call = asRecord(rawCall)
      if (call === undefined) continue
      const fn = asRecord(call.function_call) ?? asRecord(call.function) ?? {}
      const id = asString(call.id)
      const name = asString(fn.name ?? call.name)
      if (id !== '' && name !== '') names.set(id, name)
    }
  }
  return names
}

function flattenMessages(messages: readonly unknown[]): { prompt: string; systemPrompt: string } {
  const systemTexts: string[] = []
  const turns: Record<string, unknown>[] = []
  for (const raw of messages) {
    const message = asRecord(raw)
    if (message === undefined) continue
    const role = asString(message.role).trim().toLowerCase()
    if (role === 'system' || role === 'developer') {
      const text = contentText(message.content)
      if (text !== '') systemTexts.push(text)
    } else {
      turns.push(message)
    }
  }
  if (turns.length === 0) throw new Error('Trae agent-v3 请求必须包含非 system 消息')
  const systemPrompt = systemTexts.join('\n\n')
  const roleOf = (message: Record<string, unknown>): string =>
    asString(message.role ?? 'user').trim().toLowerCase()
  const last = turns[turns.length - 1]!
  const callNames = callNamesOf(messages)

  if (roleOf(last) === 'user') {
    const blocks: string[] = []
    for (const message of turns) {
      const role = roleOf(message)
      const text = contentText(message.content)
      if (role === 'user') {
        blocks.push('User: ' + text)
      } else if (role === 'assistant') {
        let block = 'Assistant: ' + text
        const calls = Array.isArray(message.tool_calls) ? message.tool_calls : []
        for (const rawCall of calls) {
          const call = asRecord(rawCall)
          if (call !== undefined) block += `\n${toolCallText(call, false)}`
        }
        blocks.push(block)
      } else if (role === 'tool' || role === 'function') {
        const id = asString(message.tool_call_id ?? message.call_id)
        const name = asString(message.name ?? callNames.get(id)).trim()
        blocks.push(`Tool result (call_id=${id}${name === '' ? '' : `, name=${name}`}):\n${text}`)
      } else {
        blocks.push(`${role || 'user'}: ${text}`)
      }
    }
    return { prompt: blocks.join('\n\n'), systemPrompt }
  }

  const formatted: string[] = []
  for (const message of turns) {
    const role = roleOf(message)
    const text = contentText(message.content)
    if (role === 'assistant') {
      const parts: string[] = []
      if (text !== '') parts.push('Assistant: ' + text)
      const calls = Array.isArray(message.tool_calls) ? message.tool_calls : []
      for (const rawCall of calls) {
        const call = asRecord(rawCall)
        if (call !== undefined) parts.push(toolCallText(call, true))
      }
      if (parts.length === 0) parts.push('Assistant:')
      formatted.push(parts.join('\n\n'))
    } else if (role === 'tool' || role === 'function') {
      const id = asString(message.tool_call_id ?? message.call_id)
      formatted.push(`Tool(${id}): ${text}`)
    } else if (role === 'user') {
      formatted.push('User: ' + text)
    } else {
      formatted.push(`${role || 'user'}: ${text}`)
    }
  }
  const transcript = formatted.filter((part) => part.length > 0).join('\n\n')
  const prompt =
    '## Conversation Transcript\n\n' +
    transcript +
    '\n\nContinue directly from the latest tool outputs above. Do NOT re-read files already shown in the transcript unless they changed.'
  return { prompt, systemPrompt }
}

function firstUserBasis(messages: readonly unknown[], scope: string): string {
  let first = ''
  for (const raw of messages) {
    const message = asRecord(raw)
    if (message === undefined) continue
    if (asString(message.role).trim().toLowerCase() !== 'user') continue
    const content = message.content
    if (typeof content === 'string' && content.trim() !== '') {
      first = content.trim()
      break
    }
    if (Array.isArray(content)) {
      const text = contentText(content).trim()
      if (text !== '') {
        first = text
        break
      }
    }
  }
  if (first === '') first = JSON.stringify(messages.length > 0 ? messages.slice(0, 1) : messages)
  return `agent-v3-first|${scope}|${first}`
}

function deriveConversationId(messages: readonly unknown[], scope: string): string {
  const basis = firstUserBasis(messages, scope)
  const raw = Buffer.from(createHash('sha256').update(basis, 'utf8').digest().subarray(0, 16))
  raw[6] = ((raw[6] ?? 0) & 0x0f) | 0x40
  raw[8] = ((raw[8] ?? 0) & 0x3f) | 0x80
  const hex = raw.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function renderVariables(
  uid: string,
  deviceId: string,
  modelKey: string,
  prompt: string,
  systemPrompt: string,
  identity: TraeIdentity,
): Record<string, unknown> {
  const now = new Date()
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now)
  const weekday = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    weekday: 'long',
  }).format(now)
  const systemType =
    identity.platform === 'win32' ? 'Windows' : identity.platform === 'darwin' ? 'macOS' : 'Linux'
  const shell =
    identity.platform === 'win32' ? 'powershell7+' : identity.platform === 'darwin' ? 'zsh' : 'bash'
  return {
    agent_name: 'Agent',
    agent_type: 'solo_agent',
    is_solo_mode: true,
    is_in_chat_mode: false,
    is_in_plan_v2: true,
    finish_tool_name: 'finish',
    response_can_be_text: true,
    native_function_call: true,
    is_auto_mode: false,
    powered_by: modelKey,
    date,
    current_time: date.replace(/-/g, '') + ' 00:00:00, ' + weekday,
    user_timezone: 'Asia/Shanghai',
    workspace_folder: '',
    workspace_folders: '',
    workspace_rule: '',
    global_rule: '',
    left_turns: null,
    enable_multi_agent_reader: false,
    sub_agents: null,
    parent_agent_instruction: null,
    user_auto_run_prompt: null,
    custom_agent_prompt: systemPrompt || null,
    system_type: systemType,
    locale: 'zh-cn',
    language_settings: 'zh-cn',
    environment_context: '',
    os_version: identity.osVersion,
    available_commands: null,
    actived_environments: '',
    supported_environments: '',
    init_env_enabled: 'true',
    has_terminal_info: true,
    max_terminals_count: 5,
    available_terminals_count: 0,
    available_terminals:
      '<available_terminal>\nNo available terminals. Running command will automatically create a new terminal.\n</available_terminal>',
    terminal_shell_type: shell,
    memory_info: null,
    project_chat_memory_folder: '',
    chat_memory_folder: '',
    project_id_for_chat_memory: '',
    enable_chat_memory_with_history: false,
    enable_todo_list: true,
    empty_todo_list: true,
    current_filename: '',
    brand: 'Trae',
    hash_workspace: false,
    hash_code: 0,
    hash_file: 0,
    hash_folder: 0,
    is_command: false,
    identifier: '',
    is_inline_chat: false,
    badge_clickable: true,
    workspace_path: '',
    file_path: null,
    is_workspace_folder_changed: false,
    is_worktree: false,
    home_dir: '',
    unique_user_id: deviceId || uid,
    workspace_id: '',
    user_data_dir: '',
    skills_dir: null,
    vm_session_base_dir: null,
    work_dir: null,
    upload_dir: null,
    design_libraries_dir: null,
    enable_terminal_tool: null,
    enable_plan_mode: null,
    language: '',
    // 网关按 `input` / `user_input` 拼装模型输入；prompt 只放一份，
    // 避免长会话把请求体撑过网关 3 MiB 上限（实测超出会返回 403 U002）。
    raw_input: '',
    input: prompt,
    user_input: '',
    doc_type: '',
    sandbox_mode_enabled: 'true',
    sandbox_filesystem_config: '',
    sandbox_network_config: null,
    ralph_loop_context: null,
    is_scheduled_task: null,
  }
}

/**
 * 把适配器线协议请求体转换成 `create_agent_task` 任务体。
 * @param wire 适配器生成的请求体（messages/model/tools/reasoning_effort 等）。
 * @param session 当前登录会话。
 * @param [identity] 客户端身份；缺省现场解析。
 * @returns 任务体与工具名集合。
 */
export function buildAgentV3Body(
  wire: Record<string, unknown>,
  session: TraeSession,
  identity: TraeIdentity = resolveIdentity(session),
): AgentV3BuildResult {
  const messages = wire.messages
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error('Trae agent-v3 请求缺少 messages')
  }
  const model =
    asString(wire.model).trim() !== ''
      ? asString(wire.model).trim()
      : asString(wire.config_name).trim()
  if (model === '') throw new Error('Trae agent-v3 请求缺少模型 id')
  const uid = asString(session.userId)
  if (uid === '') throw new Error('Trae 登录态缺少 userId')
  if (identity.deviceId === '') throw new Error('Trae 登录态缺少 deviceId')

  const { prompt, systemPrompt } = flattenMessages(messages)
  const toolInfo = toolInfoOf(wire)
  const variables = renderVariables(uid, identity.deviceId, model, prompt, systemPrompt, identity)
  const rawRules =
    systemPrompt === ''
      ? []
      : [{ file_path: 'SYSTEM_INSTRUCTIONS.md', content: systemPrompt, rule_type: 'always_apply' }]

  const body: Record<string, unknown> = {
    agent_id: null,
    tunnel_id: null,
    is_custom_model: false,
    provider: '',
    conversation_id: deriveConversationId(messages, uid),
    session_id: randomBytes(12).toString('hex'),
    user_id: uid,
    device_id: identity.deviceId,
    ide_version: identity.appVersion,
    plugin_channel: 'stable_cn',
    agent_type: 'solo_agent',
    function: 'solo_agent',
    config_name: model,
    model_name: model,
    config_source: 1,
    agent_version: 'v3',
    mode_type: 2,
    is_solo_mode: true,
    session_type: 'side_chat',
    permission_profile_id: 'auto_approval',
    extra: { auth_token: session.token, user_scope: 'marscode' },
    // 模型实际读取 render_context.variables.input；query / user_input 只保留
    // 字段形状，避免同一份长 prompt 被重复序列化多次。
    query: '',
    user_input: {
      id: randomBytes(12).toString('hex'),
      messages: [{ type: 'text', text_content: '' }],
      query: '',
    },
    history_id_list: [],
    missing_history: null,
    available_tool_list: availableToolList(toolInfo.available),
    mcp_tool_list: toolInfo.servers,
    mcp_tool_name: toolInfo.names,
    render_context: {
      variables: JSON.stringify(variables),
      references: {},
    },
    request_seq: 1,
    queue_id: null,
    custom_agent_list: [],
    custom_subagent_info: {},
    extra_config: {
      disable_parallel_agent: true,
      enable_todo_list: true,
      enable_core_memory: false,
      enable_ask_user_question_tool_user_config: true,
      enable_init_command_user_config: false,
      enable_chat_memory_user_config: false,
      enable_cloud_memory_client_config: false,
      disable_exit_plan_mode_tool: true,
      visible_session_ids: null,
      hooks_configured: false,
    },
    skill_list: [],
    skill_list_changed: false,
    access_type: 0,
    is_remote_req: false,
    mcp_folder_base_path: '',
    enable_decouple_model_extra_config: true,
    history_message_limit: 600,
    raw_rules: rawRules,
  }
  if (typeof wire.reasoning_effort === 'string' && wire.reasoning_effort !== '') {
    body.reasoning_effort_level = wire.reasoning_effort
  }
  const json = JSON.stringify(body)
  const bytes = Buffer.byteLength(json, 'utf8')
  if (bytes > MAX_AGENT_V3_BODY_BYTES) throw new AgentV3BodyTooLargeError(bytes)
  return { body, json, allowed: toolInfo.allowed }
}

interface AgentV3ToolSlot {
  id: string
  name: string
  fragments: unknown[]
}

function tryParseRecord(text: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(text) as unknown)
  } catch {
    return undefined
  }
}

function mergeToolArguments(fragments: readonly unknown[]): Record<string, unknown> {
  const merged: Record<string, unknown> = {}
  const strings: string[] = []
  for (const fragment of fragments) {
    if (typeof fragment === 'string') {
      strings.push(fragment)
      continue
    }
    const record = asRecord(fragment)
    if (record !== undefined) Object.assign(merged, record)
  }
  if (strings.length > 0) {
    // 流式分片拼起来才是完整 JSON；若每个事件都是完整 JSON，则逐段合并。
    const joined = tryParseRecord(strings.join(''))
    if (joined !== undefined) {
      Object.assign(merged, joined)
    } else {
      for (const text of strings) {
        const record = tryParseRecord(text)
        if (record !== undefined) Object.assign(merged, record)
      }
    }
  }
  return merged
}

function unwrapToolCall(
  toolName: string,
  args: Record<string, unknown>,
  allowedNames: ReadonlySet<string>,
): { name: string; args: Record<string, unknown> } {
  let name = toolName.trim()
  if (name.startsWith('__trae_client_tool_slot_')) return { name: '', args }
  if (!allowedNames.has(name) && name.startsWith('client_') && allowedNames.has(name.slice(7))) {
    name = name.slice(7)
  }
  if (name === 'run_mcp') {
    const innerRaw = args.tool_name ?? args.name
    if (typeof innerRaw === 'string' && innerRaw.trim() !== '') {
      let innerName = innerRaw.trim()
      if (!allowedNames.has(innerName) && innerName.startsWith('client_') && allowedNames.has(innerName.slice(7))) {
        innerName = innerName.slice(7)
      }
      let innerArgs: unknown = args.args ?? args.arguments
      if (typeof innerArgs === 'string') {
        try {
          innerArgs = JSON.parse(innerArgs) as unknown
        } catch {
          innerArgs = { arguments: innerArgs }
        }
      }
      const innerRecord = asRecord(innerArgs) ?? {}
      return allowedNames.has(innerName)
        ? { name: innerName, args: innerRecord }
        : { name: '', args: innerRecord }
    }
  }
  return allowedNames.has(name) ? { name, args } : { name: '', args }
}

function mergeUsage(target: Record<string, unknown>, data: unknown): void {
  const input = asRecord(data)
  if (input === undefined) return
  const source = asRecord(input.usage) ?? input
  const numericKeys = [
    'prompt_tokens',
    'completion_tokens',
    'total_tokens',
    'reasoning_tokens',
    'cache_creation_input_tokens',
    'cache_read_input_tokens',
    'cached_tokens',
    'prompt_cache_hit_tokens',
    'prompt_cache_miss_tokens',
  ]
  for (const key of numericKeys) {
    const value = source[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) target[key] = value
    else if (typeof value === 'string' && /^\d+$/.test(value)) target[key] = Number(value)
  }
  if (target.prompt_tokens === undefined && typeof source.input_tokens === 'number') {
    target.prompt_tokens = Math.max(0, source.input_tokens)
  }
  if (target.completion_tokens === undefined && typeof source.output_tokens === 'number') {
    target.completion_tokens = Math.max(0, source.output_tokens)
  }
  if (target.total_tokens === undefined) {
    target.total_tokens = (Number(target.prompt_tokens) || 0) + (Number(target.completion_tokens) || 0)
  }
}

function mapFinishReason(reason: unknown): string {
  const value = asString(reason).trim().toLowerCase()
  if (value === 'end_turn') return 'stop'
  if (value === 'tool_use') return 'tool_calls'
  if (value === 'max_tokens') return 'length'
  if (['stop', 'length', 'tool_calls', 'content_filter', 'network_error'].includes(value)) return value
  return 'stop'
}

function createSseParser(onEvent: (name: string, data: string) => void): {
  push(text: string): void
  finish(): void
} {
  let buffer = ''
  let eventName = ''
  let dataLines: string[] = []
  let sawSseField = false

  const dispatch = (): void => {
    if (dataLines.length === 0) {
      eventName = ''
      return
    }
    const data = dataLines.join('\n')
    const name = eventName
    eventName = ''
    dataLines = []
    onEvent(name, data)
  }

  const push = (text: string): void => {
    buffer += text
    for (;;) {
      const newline = buffer.indexOf('\n')
      if (newline === -1) break
      let line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      if (line === '') {
        dispatch()
        continue
      }
      if (line.startsWith(':')) continue
      const colon = line.indexOf(':')
      const field = colon === -1 ? line : line.slice(0, colon)
      let value = colon === -1 ? '' : line.slice(colon + 1)
      if (value.startsWith(' ')) value = value.slice(1)
      if (field === 'event') {
        eventName = value
        sawSseField = true
      } else if (field === 'data') {
        dataLines.push(value)
        sawSseField = true
      } else if (!sawSseField && line.trim().startsWith('{')) {
        // 有些网关会在 HTTP 200 时直接返回裸 JSON 错误体。
        dataLines.push(line.trim())
      }
    }
  }

  return {
    push,
    finish() {
      if (buffer !== '') push(buffer + '\n')
      dispatch()
    },
  }
}

/**
 * 把 agent-v3 SSE 翻译成适配器消费的旧版命名事件流。
 * @param response 上游 200 SSE 响应。
 * @param allowedNames 已声明的工具名集合。
 * @returns 翻译后的 SSE 响应。
 */
export function translateAgentV3Response(response: Response, allowedNames: ReadonlySet<string>): Response {
  const source = response.body
  if (source === null) return new Response(null, { status: 502 })
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const reader = source.getReader()
      let sawText = false
      let sawTerminal = false
      let taskCompletion: boolean | undefined
      let finishReason = 'stop'
      let errorSeen = false
      let finalized = false
      let closed = false
      const toolCalls = new Map<string, AgentV3ToolSlot>()
      const toolOrder: string[] = []
      const usage: Record<string, unknown> = {}

      const enqueue = (text: string): void => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(text))
        } catch {
          closed = true
        }
      }
      const emitOutput = (text: string, reasoning: string): void => {
        const delta: Record<string, string> = {}
        if (text !== '') {
          delta.response = text
          sawText = true
        }
        if (reasoning !== '') delta.reasoning_content = reasoning
        if (Object.keys(delta).length === 0) return
        enqueue(`event: output\ndata: ${JSON.stringify(delta)}\n\n`)
      }
      const emitError = (error: unknown): void => {
        const payload = asRecord(error) ?? { message: String(error ?? '') }
        enqueue(`event: error\ndata: ${JSON.stringify(payload)}\n\n`)
        errorSeen = true
      }
      const buildToolCalls = (): Record<string, unknown>[] => {
        const calls: Record<string, unknown>[] = []
        let index = 0
        for (const key of toolOrder) {
          const slot = toolCalls.get(key)
          if (slot === undefined) continue
          const rawArgs = mergeToolArguments(slot.fragments)
          const unwrapped = unwrapToolCall(slot.name, rawArgs, allowedNames)
          if (unwrapped.name === '') continue
          calls.push({
            index: index++,
            id: slot.id || `call_${randomBytes(12).toString('hex')}`,
            function_call: { name: unwrapped.name, arguments: JSON.stringify(unwrapped.args) },
          })
        }
        return calls
      }
      const flushUsage = (): void => {
        if (Object.keys(usage).length > 0) {
          enqueue(`event: token_usage\ndata: ${JSON.stringify(usage)}\n\n`)
        }
      }
      const finalize = (): void => {
        if (finalized || errorSeen) return
        finalized = true
        const calls = buildToolCalls()
        const hardStop =
          finishReason === 'length' || finishReason === 'content_filter' || finishReason === 'network_error'
        if (calls.length > 0) {
          enqueue(`event: output\ndata: ${JSON.stringify({ tool_calls: calls })}\n\n`)
          flushUsage()
          enqueue(
            `event: done\ndata: ${JSON.stringify({ finish_reason: hardStop ? finishReason : 'tool_calls' })}\n\n`,
          )
          return
        }
        if (sawText) {
          flushUsage()
          enqueue(`event: done\ndata: ${JSON.stringify({ finish_reason: hardStop ? finishReason : 'stop' })}\n\n`)
          return
        }
        emitError({
          message:
            taskCompletion === false
              ? 'Trae agent-v3 以 task_completion=false 结束且没有返回内容'
              : 'Trae agent-v3 返回了空响应',
        })
      }

      const handleEvent = (name: string, dataText: string): void => {
        if (errorSeen || sawTerminal) return
        let data: unknown
        try {
          data = JSON.parse(dataText) as unknown
        } catch {
          data = dataText
        }
        if (name === '') {
          const record = asRecord(data)
          if (record !== undefined && (record.code !== undefined || record.error !== undefined)) emitError(record)
          return
        }
        if (name === 'metadata' || name === 'timing_cost') {
          enqueue(`event: ${name}\ndata: ${dataText}\n\n`)
          return
        }
        const record = asRecord(data)
        if (name === 'thought') {
          if (record === undefined) return
          emitOutput(textValue(record.thought), textValue(record.reasoning_content))
          return
        }
        if (name === 'output' || name === 'message') {
          if (record === undefined) return
          emitOutput(
            textValue(record.response ?? record.content ?? record.message),
            textValue(record.reasoning_content ?? record.reasoning),
          )
          return
        }
        if (name === 'tool_call') {
          if (record === undefined) return
          const id = asString(record.toolcall_id ?? record.tool_call_id ?? record.toolCallId).trim()
          const toolName = asString(record.tool_name ?? record.name).trim()
          if (id === '' && toolName === '') return
          const key = id || 'name:' + toolName
          let slot = toolCalls.get(key)
          if (slot === undefined) {
            slot = { id: id || `call_${randomBytes(12).toString('hex')}`, name: toolName, fragments: [] }
            toolCalls.set(key, slot)
            toolOrder.push(key)
          }
          if (toolName !== '') slot.name = toolName
          const args = record.arguments ?? record.args
          if (args !== undefined && args !== null && args !== '') slot.fragments.push(args)
          return
        }
        if (name === 'token_usage') {
          mergeUsage(usage, record)
          return
        }
        if (name === 'turn_completion' || name === 'done' || name === 'chat_done') {
          sawTerminal = true
          if (record !== undefined) {
            if (name === 'turn_completion' && 'task_completion' in record) {
              taskCompletion = Boolean(record.task_completion)
            }
            const reason = record.finish_reason ?? record.stop_reason ?? ''
            if (typeof reason === 'string' && reason !== '') finishReason = mapFinishReason(reason)
          }
          return
        }
        if (name === 'error') {
          emitError(record ?? { message: String(dataText ?? '') })
        }
      }

      const parser = createSseParser(handleEvent)
      try {
        while (!errorSeen && !closed && !sawTerminal) {
          const next = await reader.read()
          if (next.done) break
          parser.push(decoder.decode(next.value, { stream: true }))
        }
        if (!errorSeen && !closed) {
          parser.push(decoder.decode())
          parser.finish()
          finalize()
        }
      } catch (error) {
        if (!errorSeen) {
          emitError({
            message: `Trae agent-v3 流错误：${error instanceof Error ? error.message : String(error)}`,
          })
        }
      } finally {
        try {
          await reader.cancel()
        } catch {
          // reader 可能已经关闭。
        }
        if (!closed) {
          try {
            controller.close()
          } catch {
            // 消费方已经取消了流。
          }
        }
      }
    },
    cancel(reason) {
      return source.cancel(reason).catch(() => {})
    },
  })

  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}
