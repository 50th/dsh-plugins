/**
 * Windows 通知插件（宿主半）。
 *
 * 在以下时机向 Windows 通知中心发送 toast：
 * - 根会话（agent 状态 running → idle）完成
 * - 出现需要人工决策的授权请求（approval/request）
 * - 当前目标达成（goal/changed phase=complete）或受阻（phase=blocked）
 *
 * 宿主运行在 Electron 的 ELECTRON_RUN_AS_NODE 模式下，Electron 主进程的
 * Notification API 不可用，因此统一通过 powershell.exe 调用 WinRT
 * ToastNotificationManager 发送（已在目标机器端到端验证可用）。
 *
 * 所有通知调用都被 try/catch 隔离，绝不影响 DSH 主流程；approval/request
 * 是 waterfall 事件，监听器必须 return next() 把请求委托给下游 answerer。
 */

import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'

/** Cordis 插件名。 */
export const name = 'windows-notify'

/** 无强依赖服务，事件与 ctx 始终可用；缺失目标服务时监听器自然不触发。 */
export const inject = [] as const

/** 默认 Windows 应用标识（DeepSeek Harness 在开始菜单注册的 AUMID）。 */
const DEFAULT_APP_ID = 'com.deepseek.dsh'

/** 通知正文最大长度，截断避免 toast 过长。 */
const MAX_BODY = 200

/** 校验后的配置类型；所有字段都有 default，运行时 config 永远完整。 */
export interface ConfigValue {
  notifyOnComplete: boolean
  notifyOnApproval: boolean
  notifyOnGoal: boolean
  onlyRootAgent: boolean
  minIdleIntervalMs: number
  sound: boolean
  appId: string
  language: string
}

export const Config: Schema<ConfigValue> = Schema.object({
  /** 会话完成时通知。 */
  notifyOnComplete: Schema.boolean().default(true),
  /** 需要授权时通知（根/子代理均通知）。 */
  notifyOnApproval: Schema.boolean().default(true),
  /** 目标达成或受阻时通知。 */
  notifyOnGoal: Schema.boolean().default(true),
  /** 完成/目标通知只报根会话，忽略子代理（授权不受此限）。 */
  onlyRootAgent: Schema.boolean().default(true),
  /** 同一 agent 在此毫秒数内的连续 idle 只通知一次，避免排队多轮刷屏。 */
  minIdleIntervalMs: Schema.number().min(0).max(600_000).default(3_000),
  /** 通知是否播放声音。 */
  sound: Schema.boolean().default(true),
  /** 发送通知所用的 Windows AppUserModelID；默认即 DeepSeek Harness。 */
  appId: Schema.string().default(DEFAULT_APP_ID),
  /** 通知文案语言，默认中文。 */
  language: Schema.string().pattern(/^(zh|en)$/).default('zh'),
})

/* ------------------------------------------------------------------ */
/* 文案                                                                */
/* ------------------------------------------------------------------ */

const TEXT = {
  complete: { zh: '会话已完成', en: 'Session finished' },
  approval: { zh: '需要授权', en: 'Approval needed' },
  goalComplete: { zh: '目标已达成', en: 'Goal completed' },
  goalBlocked: { zh: '目标受阻', en: 'Goal blocked' },
} as const

type Lang = 'zh' | 'en'

function pick(key: keyof typeof TEXT, lang: Lang): string {
  return TEXT[key][lang] || TEXT[key].en
}

/* ------------------------------------------------------------------ */
/* 运行时事件载荷（最小本地声明，不依赖宿主运行时包，便于测试）        */
/* ------------------------------------------------------------------ */

interface SessionHeaderLike {
  readonly id: string
  readonly cwd?: string
  readonly origin?: string
}

/** 会话事件日志中的一条事件（最小声明，仅取 session/title 的 data.title）。 */
interface SessionEventLike {
  readonly type: string
  readonly data?: { readonly title?: string }
}

interface SessionLike {
  readonly header?: SessionHeaderLike
  /**
   * 实时 Session 实例的事件日志快照（@deepseek-ai/dsh-session Session.snapshotEvents）。
   * 用户插件运行在隔离作用域，可能拿不到根作用域的 sessionTitle 服务，因此直接从
   * 会话日志折叠 session/title 事件是最可靠的标题来源。可选字段：回放/测试载荷可缺省。
   */
  readonly snapshotEvents?: () => readonly SessionEventLike[]
}

interface AgentLike {
  readonly id: string
  readonly session?: SessionLike
}

interface StatusPayload {
  readonly agent: AgentLike
  readonly status: string
}

interface ApprovalReq {
  readonly agent: AgentLike
  readonly toolName: string
  readonly reason?: string
  readonly displayReason?: { readonly en?: string; readonly [locale: string]: string | undefined }
}

interface GoalView {
  readonly phase?: string
  readonly objective?: string
  readonly blockedReason?: { readonly code?: string; readonly message?: string }
}

interface GoalChange {
  readonly operation?: string
  readonly goal?: GoalView
}

interface GoalPayload {
  readonly agent: AgentLike
  readonly change: GoalChange
}

/** origin === 'subagent' 视为子代理会话（见 dsh-session SessionHeader 注释）。 */
function isSubagent(agent: AgentLike | undefined): boolean {
  return agent?.session?.header?.origin === 'subagent'
}

/**
 * sessionTitle 服务的最小读取契约（运行时来自 @deepseek-ai/dsh-session-title）。
 * get(session) 从会话日志折叠出最新标题：用户重命名 / LLM 生成 / 首条消息 fallback。
 * 用户插件运行在隔离作用域，可能拿不到根作用域的该服务（ctx.get 返回 undefined），
 * 故不放入 inject，而是防御式获取，仅在事件日志折叠失败时作为次要回退。
 */
interface SessionTitleServiceLike {
  get(session: unknown): { readonly title?: string } | undefined
}

/**
 * 从会话事件日志折叠出最新 session/title 事件的标题。
 * 复刻官方 @deepseek-ai/dsh-session-title 的 foldSessionTitle：取最后一条
 * type === 'session/title' 事件的 data.title。不依赖任何服务可见性，是最可靠的来源。
 */
function foldTitleFromEvents(session: SessionLike | undefined): string {
  if (!session) return ''
  let events: readonly SessionEventLike[]
  try {
    events = session.snapshotEvents?.() ?? []
  } catch {
    return ''
  }
  // 倒序找最后一条 session/title，数组可能很长，从尾部扫描一次即可。
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e?.type === 'session/title') {
      const t = e.data?.title
      if (t && t.trim()) return t.trim()
    }
  }
  return ''
}

/** 拿不到真实标题时的回退标识：cwd 末段，再回退 id 前 8 位。 */
function fallbackLabel(agent: AgentLike | undefined): string {
  const header = agent?.session?.header
  if (header?.cwd) {
    const base = path.basename(header.cwd.replace(/[\\/]+$/, ''))
    if (base) return base
  }
  const id = header?.id ?? agent?.id ?? ''
  return id ? id.slice(0, 8) : 'DSH'
}

function truncate(text: string, max = MAX_BODY): string {
  return text.length > max ? text.slice(0, max - 1) + '…' : text
}

/* ------------------------------------------------------------------ */
/* 通知发送器                                                          */
/* ------------------------------------------------------------------ */

/** 可替换的通知函数（测试通过 __setNotify 注入 mock，不真的弹 toast）。 */
export type NotifyFn = (title: string, body: string) => void

/** 测试注入点：非 null 时替代真实 toast 发送。 */
let overrideNotify: NotifyFn | null = null

/** execFile 实现接缝，测试可替换以避免真的 spawn powershell。 */
let execFileImpl: typeof execFile = execFile
/** 仅供测试替换底层进程 spawn；传 null 恢复默认。 */
export function __setExecFile(fn: typeof execFile | null): void {
  execFileImpl = fn ?? execFile
}

/** 标题异步等待参数；测试可置 0 使完成通知走同步回退路径。 */
let titleTiming = { waitMs: 4_000, pollMs: 300 }
/** 仅供测试调整标题等待时序；传 null 恢复默认。 */
export function __setTitleTiming(t: { waitMs: number; pollMs: number } | null): void {
  titleTiming = t ?? { waitMs: 4_000, pollMs: 300 }
}

function xmlEscape(s: string): string {
  return s.replace(/[<>&'"]/g, (c) => {
    switch (c) {
      case '<': return '&lt;'
      case '>': return '&gt;'
      case '&': return '&amp;'
      case "'": return '&apos;'
      default: return '&quot;'
    }
  })
}

/**
 * 通过 powershell.exe + WinRT 发送一条 Windows toast。失败只记日志，不抛出。
 *
 * 安全：toast XML 整体以 base64 传入（base64 字符集不含单引号），PowerShell 端
 * 解码后再 LoadXml。title/body 来自用户/模型不可控文本，绝不进入 PowerShell
 * 源码字面量，从根本上杜绝 here-string 提前闭合导致的命令注入。
 */
export function sendWindowsToast(title: string, body: string, options: { appId: string; sound: boolean; log?: (msg: string) => void }): void {
  const appId = options.appId || DEFAULT_APP_ID
  const audioAttr = options.sound ? '' : '<audio silent="true"/>'
  const xml = `<toast>${audioAttr}<visual><binding template="ToastGeneric"><text>${xmlEscape(title)}</text><text>${xmlEscape(body)}</text></binding></visual></toast>`
  const xmlB64 = Buffer.from(xml, 'utf8').toString('base64')
  // appId 为配置项，单引号 here-string 之外的普通字符串：转义内部单引号即可。
  const appIdLiteral = appId.replace(/'/g, "''")
  const script = [
    '$ErrorActionPreference="Stop"',
    '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
    '[Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
    '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
    '$x=New-Object Windows.Data.Xml.Dom.XmlDocument',
    `$x.LoadXml([System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${xmlB64}')))`,
    `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${appIdLiteral}').Show((New-Object Windows.UI.Notifications.ToastNotification($x)))`,
  ].join('\n')
  // -EncodedCommand 接收 UTF-16LE base64，彻底规避中文/引号编码问题。
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  execFileImpl(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
    { timeout: 10_000 },
    (err) => {
      if (err) options.log?.(`[windows-notify] toast 发送失败: ${err.message}`)
    },
  )
}

/** 仅供测试注入：设为非 null 后，apply 内的通知会走该 mock 而非真实 toast。传 null 恢复真实发送。 */
export function __setNotify(fn: NotifyFn | null): void {
  overrideNotify = fn
}

/* ------------------------------------------------------------------ */
/* 插件主逻辑                                                          */
/* ------------------------------------------------------------------ */

interface HostContext {
  on(event: string, listener: (...args: unknown[]) => unknown, options?: { global?: boolean }): () => void
  get?(name: string): unknown
  logger?: { info?(msg: string): void; warn?(msg: string): void }
}

export function apply(ctx: Context, config: ConfigValue): void {
  const host = ctx as unknown as HostContext
  const log = (msg: string) => host.logger?.info?.(msg)
  const warn = (msg: string) => host.logger?.warn?.(msg)

  // 本插件只在 Windows 上有意义（powershell.exe + WinRT）；其它平台直接跳过，
  // 避免每次事件都 spawn 失败并刷日志。
  if (process.platform !== 'win32') {
    log('[windows-notify] 非 Windows 平台，已跳过通知注册')
    return
  }

  const lang: Lang = config.language === 'en' ? 'en' : 'zh'

  // 防御式获取 sessionTitle 服务：用户插件运行在隔离作用域，ctx.get 往往返回
  // undefined（属正常）。它只是最末回退；主路径不依赖服务作用域。
  let titleService: SessionTitleServiceLike | undefined
  try {
    titleService = host.get?.('sessionTitle') as SessionTitleServiceLike | undefined
  } catch {
    titleService = undefined
  }

  // 事件驱动的标题缓存：监听全局 session/event，session/title 事件一生成立即入库。
  // 这样多轮会话 idle 时标题早已在缓存 → 零延迟通知；新会话第一轮 idle 时标题若
  // 尚未生成，则挂起 pending，等事件到达立刻补发（比轮询延迟低得多）。
  const titleCache = new Map<string, string>()
  const pendingComplete = new Map<string, { agent: AgentLike | undefined; fallback: string; timer: NodeJS.Timeout }>()

  const sessionIdOf = (agent: AgentLike | undefined): string | undefined =>
    agent?.session?.header?.id ?? agent?.id

  /**
   * 取真实会话标题：优先缓存（事件已到达）→ 直接折叠会话日志快照 → sessionTitle 服务。
   * 都没有返回空串（调用方回退 cwd/id）。
   */
  const realTitle = (agent: AgentLike | undefined): string => {
    const id = sessionIdOf(agent)
    if (id) {
      const cached = titleCache.get(id)
      if (cached) return cached
    }
    const fromLog = foldTitleFromEvents(agent?.session)
    if (fromLog) return fromLog
    if (titleService && agent?.session) {
      try {
        const t = titleService.get(agent.session)?.title
        if (t && t.trim()) return t.trim()
      } catch {
        // 服务读取失败不影响通知，静默回退
      }
    }
    return ''
  }

  const notifyCompleteBody = (label: string): void =>
    notify(pick('complete', lang), `【${label}】已完成`)

  // 完成通知：命中标题立即发；否则挂起等 session/title 事件到达后立刻补发，
  // 超过 titleTiming.waitMs 仍未到达则用回退标签（保证最终一定通知）。
  const notifyComplete = (agent: AgentLike | undefined) => {
    const label = realTitle(agent)
    if (label) {
      notifyCompleteBody(label)
      return
    }
    const fallback = fallbackLabel(agent)
    // waitMs <= 0：不等待，立即用回退标签发通知（测试用，保持同步）。
    if (titleTiming.waitMs <= 0) {
      notifyCompleteBody(fallback)
      return
    }
    const id = sessionIdOf(agent)
    if (!id) {
      notifyCompleteBody(fallback)
      return
    }
    const timer = setTimeout(() => {
      pendingComplete.delete(id)
      notifyCompleteBody(fallback)
    }, titleTiming.waitMs)
    pendingComplete.set(id, { agent, fallback, timer })
  }

  // 全局监听 session/event：缓存最新标题，并唤醒挂起的完成通知。
  host.on('session/event', ((session: { readonly id?: string }, event: SessionEventLike) => {
    try {
      if (event?.type !== 'session/title') return
      const id = session?.id
      const t = event.data?.title
      if (!id || !t) return
      const trimmed = t.trim()
      if (!trimmed) return
      titleCache.set(id, trimmed)
      const pending = pendingComplete.get(id)
      if (pending) {
        clearTimeout(pending.timer)
        pendingComplete.delete(id)
        notifyCompleteBody(trimmed)
      }
    } catch (error) {
      warn(`[windows-notify] session/event 处理异常: ${error instanceof Error ? error.message : String(error)}`)
    }
  }) as (...args: unknown[]) => unknown, { global: true })

  // 会话销毁时清理缓存与挂起项，避免内存泄漏。
  host.on('session/disposed', ((session: { readonly id?: string }) => {
    try {
      const id = session?.id
      if (!id) return
      titleCache.delete(id)
      const pending = pendingComplete.get(id)
      if (pending) {
        clearTimeout(pending.timer)
        pendingComplete.delete(id)
      }
    } catch { /* ignore */ }
  }) as (...args: unknown[]) => unknown, { global: true })

  // 真实发送器按本次 config 绑定；测试通过 __setNotify 设置 override 后走 mock。
  const realNotify: NotifyFn = (title, body) =>
    sendWindowsToast(title, body, { appId: config.appId, sound: config.sound, log: warn })

  const lastNotifyAt = new Map<string, number>()
  const prevStatus = new Map<string, string>()

  const notify = (title: string, body: string) => {
    try {
      const sender = overrideNotify ?? realNotify
      sender(title, truncate(body))
    } catch (error) {
      warn(`[windows-notify] 通知调用异常: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /* —— 会话完成：running → idle —— */
  if (config.notifyOnComplete) {
    host.on('agent/status', (payload) => {
      try {
        const p = payload as StatusPayload
        const id = p.agent?.id
        if (!id) return
        const prev = prevStatus.get(id)
        prevStatus.set(id, p.status)
        if (p.status !== 'idle') return
        if (prev !== 'running') return
        if (config.onlyRootAgent && isSubagent(p.agent)) return
        const now = Date.now()
        const last = lastNotifyAt.get(id) ?? 0
        if (now - last < config.minIdleIntervalMs) return
        lastNotifyAt.set(id, now)
        notifyComplete(p.agent)
      } catch (error) {
        warn(`[windows-notify] agent/status 处理异常: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
  }

  /* —— 授权请求：waterfall，必须 return next() —— */
  if (config.notifyOnApproval) {
    host.on('approval/request', ((req: ApprovalReq, next: () => Promise<unknown>) => {
      try {
        const label = realTitle(req?.agent) || fallbackLabel(req?.agent)
        const reason = req?.displayReason?.[lang] ?? req?.displayReason?.en ?? req?.reason
        // 【{标题}】需要授权：【{工具名}】：{原因}；缺失段不拼多余冒号
        const parts = [`【${label}】需要授权`]
        if (req?.toolName) parts.push(`【${req.toolName}】`)
        if (reason) parts.push(reason)
        notify(pick('approval', lang), parts.join('：'))
      } catch (error) {
        warn(`[windows-notify] approval/request 处理异常: ${error instanceof Error ? error.message : String(error)}`)
      }
      return next()
    }) as (...args: unknown[]) => unknown)
  }

  /* —— 目标完成 / 受阻 —— */
  if (config.notifyOnGoal) {
    host.on('goal/changed', (payload) => {
      try {
        const p = payload as GoalPayload
        if (config.onlyRootAgent && isSubagent(p.agent)) return
        const goal = p.change?.goal
        if (!goal) return
        if (goal.phase === 'complete') {
          notify(pick('goalComplete', lang), goal.objective || pick('goalComplete', lang))
        } else if (goal.phase === 'blocked') {
          notify(pick('goalBlocked', lang), goal.blockedReason?.message || goal.objective || pick('goalBlocked', lang))
        }
      } catch (error) {
        warn(`[windows-notify] goal/changed 处理异常: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
  }

  log(`[windows-notify] 已启用 Windows 通知（完成:${config.notifyOnComplete} 授权:${config.notifyOnApproval} 目标:${config.notifyOnGoal}）`)
}
