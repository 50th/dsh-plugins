/**
 * Trae 上游 HTTP 接口。
 *
 * 涉及多个主机，不能混用：Trae CN 主对话走 agent-v3 网关
 * （`api5-normal.mchost.guru` 的 `create_agent_task`，请求体加密）；旧版
 * `llm_utils_chat`（`trae-api-cn.mchost.guru`）作为非 CN / 企业通道回退；
 * 账号积分与 token 交换走会话里记录的会话主机（`https://api.trae.cn`）。
 * 每次调用都携带桌面客户端请求头，包括网关校验的 IDE 版本。
 */

import os from 'node:os'
import {
  AgentV3BodyTooLargeError,
  buildAgentV3Body,
  buildAgentV3Headers,
  encryptAgentV3Body,
  resolveIdentity,
  TRAE_AGENT_V3_ORIGIN,
  TRAE_AGENT_V3_PATH,
  translateAgentV3Response,
} from './agent-v3.js'
import { deviceHeaders, type TraeSession } from './auth.js'

export const TRAE_CHAT_BASE = 'https://trae-api-cn.mchost.guru'
/** 与 Trae CN 3.4.44 客户端一致的应用与 IDE 版本头，网关按它选择模型通道。 */
const IDE_VERSION = '3.4.44'
const IDE_VERSION_CODE = '20261124'
const APP_ID = '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8'
/** 公开的产品归属标识，作为每个上游请求的 User-Agent。 */
const USER_AGENT = 'deepseek-harness-trae-provider/0.2.0 (+https://github.com/deepseek-ai/deepseek-harness)'

/** 当前平台的设备信息，避免在非 Windows 上伪装成 Windows。 */
function platformInfo(): { deviceType: string; osVersion: string; systemType: string; cpu: string } {
  const cpu = os.cpus()[0]?.model ?? 'unknown'
  if (process.platform === 'win32') {
    return { deviceType: 'windows', osVersion: 'Windows 10', systemType: 'Windows', cpu }
  }
  if (process.platform === 'darwin') {
    return { deviceType: 'darwin', osVersion: `macOS ${os.release()}`, systemType: 'macOS', cpu }
  }
  return { deviceType: 'linux', osVersion: `Linux ${os.release()}`, systemType: 'Linux', cpu }
}

/** 上游请求的可选参数。 */
interface UpstreamRequestInit {
  method?: string
  body?: string
  accept?: string
  signal?: AbortSignal
  timeoutMs?: number
}

/**
 * 与浏览器无关的超时取消，在调用方没有传 signal 时同样生效。
 * @param signal 调用方取消信号。
 * @param timeoutMs 单次请求硬上限。
 * @returns 由任一来源触发的 signal。
 */
function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timer = AbortSignal.timeout(timeoutMs)
  if (signal === undefined) return timer
  return AbortSignal.any([signal, timer])
}

/**
 * 插件使用的 Trae IDE 网关与控制台端点。
 */
export class TraeUpstream {
  private readonly auth: TraeAuthLike
  private readonly chatBase: string
  private readonly useAgentV3: boolean

  /**
   * @param auth 凭据来源。
   * @param [options] 聊天网关覆盖。
   */
  constructor(auth: TraeAuthLike, options: { baseUrl?: string } = {}) {
    const override = options.baseUrl || process.env.TRAE_CHAT_BASE
    this.auth = auth
    this.chatBase = (override || TRAE_CHAT_BASE).replace(/\/+$/, '')
    this.useAgentV3 = !override
  }

  private consoleBase(session: TraeSession): string {
    return (typeof session.host === 'string' && session.host !== '' ? session.host : 'https://api.trae.cn').replace(/\/+$/, '')
  }

  /** 只有 CN 账号的主对话走 agent-v3；国际站账号继续走旧版网关。 */
  private isCnSession(session: TraeSession): boolean {
    const host = typeof session.host === 'string' ? session.host : ''
    return !/trae\.ai|traeapi\.us/i.test(host)
  }

  private headers(session: TraeSession, accept: string): Record<string, string> {
    const device = deviceHeaders(session)
    const platform = platformInfo()
    const requestId = globalThis.crypto.randomUUID()
    const traceId = requestId.replaceAll('-', '').slice(0, 32)
    return {
      // 产品归属头：DSH 适配器契约要求每个 provider 请求都携带。
      'user-agent': USER_AGENT,
      Authorization: `Cloud-IDE-JWT ${session.token}`,
      'X-Cloudide-Token': session.token,
      'x-ide-token': session.token,
      'x-uid': session.userId ?? '',
      'x-app-id': APP_ID,
      'x-device-id': device.deviceId,
      'x-machine-id': device.machineId,
      'x-request-id': requestId,
      'x-trae-request-id': requestId,
      'x-custom-trace-id': traceId,
      'x-flow-traceparent': `04-${traceId}-${traceId.slice(0, 16)}-01`,
      'request-traffic-type': 'prod',
      'x-app-version': IDE_VERSION,
      'x-app-version-code': IDE_VERSION_CODE,
      'x-ide-version': IDE_VERSION,
      'x-ide-version-code': IDE_VERSION_CODE,
      'x-ide-version-type': 'stable',
      'x-device-cpu': platform.cpu,
      'x-device-type': platform.deviceType,
      'x-os-version': platform.osVersion,
      'x-system-type': platform.systemType,
      'Content-Type': 'application/json',
      Accept: accept,
    }
  }

  /**
   * 一次授权请求；收到 401 时强制续期并重试一次。
   * @param urlOf 目标 URL。
   * @param [init] 请求选项。
   * @returns 原始响应。
   */
  async request(urlOf: (session: TraeSession) => string, init: UpstreamRequestInit = {}): Promise<Response> {
    const perform = async (force: boolean): Promise<{ response: Response; session: TraeSession }> => {
      const session = await this.auth.ensureFresh(force)
      const response = await fetch(urlOf(session), {
        method: init.method ?? 'GET',
        headers: this.headers(session, init.accept ?? 'application/json'),
        body: init.body,
        signal: withTimeout(init.signal, init.timeoutMs ?? 30_000),
      })
      return { response, session }
    }

    let attempt = await perform(false)
    if (attempt.response.status === 401) {
      attempt = await perform(true)
      if (attempt.response.status === 401) this.auth.invalidate()
    }
    return attempt.response
  }

  /**
   * 流式读取一次聊天补全。Trae CN 主对话优先走 agent-v3 加密协议；
   * 路由/参数被拒时回退旧版 `llm_utils_chat`。
   * @param body 网关请求体。
   * @param signal 调用方取消信号。
   * @returns 流式响应，或 JSON 错误响应。
   */
  async chat(body: unknown, signal?: AbortSignal): Promise<Response> {
    if (!this.useAgentV3) return this.legacyChat(body, signal)
    const first = await this.auth.ensureFresh(false)
    if (!this.isCnSession(first)) return this.legacyChat(body, signal)

    const perform = async (
      session: TraeSession,
    ): Promise<{ response: Response; allowed: ReadonlySet<string> }> => {
      const identity = resolveIdentity(session)
      const built = buildAgentV3Body(body as Record<string, unknown>, session, identity)
      const encrypted = encryptAgentV3Body(built.json)
      const headers = buildAgentV3Headers(session, identity, encrypted.pin, encrypted.requestedAt)
      const response = await fetch(`${TRAE_AGENT_V3_ORIGIN}${TRAE_AGENT_V3_PATH}`, {
        method: 'POST',
        headers,
        body: encrypted.body,
        signal: withTimeout(signal, 300_000),
      })
      return { response, allowed: built.allowed }
    }

    let result: { response: Response; allowed: ReadonlySet<string> }
    try {
      result = await perform(first)
      if (result.response.status === 401) {
        const refreshed = await this.auth.ensureFresh(true)
        result = await perform(refreshed)
        if (result.response.status === 401) this.auth.invalidate()
      }
    } catch (error) {
      // 请求体超限时无法按 agent-v3 发出，改走旧通道；旧通道也失败则保留超限错误。
      if (error instanceof AgentV3BodyTooLargeError) {
        const fallback = await this.tryLegacyChat(body, signal)
        if (fallback !== null) return fallback
      }
      throw error
    }
    const { response, allowed } = result
    if (response.ok) {
      const contentType = response.headers.get('content-type') ?? ''
      if (contentType.includes('text/event-stream')) return translateAgentV3Response(response, allowed)
      return response
    }
    // 路由/协议不匹配时尝试旧网关（例如旧版 CN 客户端或企业通道）；
    // 若旧网关也失败或抛错，返回 agent-v3 的原始错误，避免被旧通道错误掩盖。
    if (response.status === 400 || response.status === 403 || response.status === 404) {
      const fallback = await this.tryLegacyChat(body, signal)
      if (fallback !== null) {
        await response.body?.cancel().catch(() => {})
        return fallback
      }
      return response
    }
    return response
  }

  /**
   * 旧通道回退：只有拿到 2xx 响应才算成功；非 2xx 或网络/超时异常都返回 null，
   * 并释放非 2xx 的响应体，由调用方保留主通道错误。
   */
  private async tryLegacyChat(body: unknown, signal?: AbortSignal): Promise<Response | null> {
    try {
      const fallback = await this.legacyChat(body, signal)
      if (fallback.ok) return fallback
      await fallback.body?.cancel().catch(() => {})
      return null
    } catch (error) {
      // 调用方主动取消时不要把取消错误吞成主通道错误。
      if (signal?.aborted) throw error
      return null
    }
  }

  /** 旧版 `llm_utils_chat` 明文 JSON 请求。 */
  private legacyChat(body: unknown, signal?: AbortSignal): Promise<Response> {
    return this.request(() => `${this.chatBase}/api/agent/v3/llm_utils_chat`, {
      method: 'POST',
      body: JSON.stringify(body),
      accept: 'text/event-stream',
      signal,
      timeoutMs: 300_000,
    })
  }

  /**
   * 当前账号的积分权益摘要。
   * @param signal 调用方取消信号。
   * @returns 控制台原始载荷。
   */
  async entitlement(signal?: AbortSignal): Promise<unknown> {
    const response = await this.request(
      (session) => `${this.consoleBase(session)}/trae/api/v2/pay/user_current_entitlement_list`,
      {
        method: 'POST',
        body: JSON.stringify({ require_usage: true, full_data: true }),
        signal,
        timeoutMs: 20_000,
      },
    )
    if (!response.ok) throw new Error(`Trae 积分接口返回 HTTP ${response.status}`)
    return response.json()
  }

  /**
   * 网关公布的聊天模型目录（仅旧版模型；当前代模型不在此披露，使用静态清单）。
   * @param signal 调用方取消信号。
   * @returns 发现的模型条目。
   */
  async models(signal?: AbortSignal): Promise<Array<{ id: string; name: string }>> {
    const response = await this.request(() => `${this.chatBase}/api/ide/v1/model_list?type=chat`, {
      signal,
      timeoutMs: 15_000,
    })
    if (!response.ok) throw new Error(`Trae 模型列表返回 HTTP ${response.status}`)
    const payload = (await response.json()) as {
      model_configs?: Array<{ name?: unknown; display_name?: unknown }>
    }
    return (payload?.model_configs ?? [])
      .filter((entry): entry is { name: string; display_name?: unknown } => typeof entry?.name === 'string' && entry.name.length > 0)
      .map((entry) => ({
        id: entry.name,
        name: typeof entry.display_name === 'string' && entry.display_name !== '' ? entry.display_name : entry.name,
      }))
  }
}

/** 上游需要的凭据能力（便于测试注入）。 */
export interface TraeAuthLike {
  ensureFresh(force?: boolean): Promise<TraeSession>
  invalidate(): void
}
