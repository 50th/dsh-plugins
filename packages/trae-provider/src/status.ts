/**
 * 插件页面与状态接口使用的账号状态（积分、模型、登录态）。
 *
 * 权益读取做短暂缓存：面板会轮询，而上游摘要只在请求消耗积分时才变化，
 * 每次读取都是对用户账号的一次真实网络调用。
 */

import type { IncomingMessage } from 'node:http'
import type { TraeAuth, TraeSession } from './auth.js'
import type { TraeUpstream } from './upstream.js'

const CACHE_TTL_MS = 60_000
const FORCE_MIN_INTERVAL_MS = 5_000

/** 单个积分包。 */
interface CreditPack {
  name: string
  credits: number
  used: number
  expiresAt?: number
}

/** 积分摘要。 */
export interface CreditSummary {
  total: number
  consumed: number
  remaining: number
  /** 当天使用积分：累计已用减去当天首次读取时的基线；上游不提供当日字段。 */
  consumedToday: number
  packs: CreditPack[]
}

/** 本地时区的当天标识（YYYY-MM-DD），用于重置当天基线。 */
function localDay(now: number = Date.now()): string {
  const d = new Date(now)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function amount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function creditPack(entry: unknown): CreditPack {
  const record = entry as
    | {
        quota?: { credits_limit?: unknown }
        entitlement_base_info?: {
          quota?: { credits_limit?: unknown }
          product_extra?: { package_extra?: { package_name?: unknown } }
        }
        display_desc?: unknown
        usage?: { consumed_amount?: unknown }
        expire_time?: unknown
      }
    | undefined
  const quota = record?.quota ?? record?.entitlement_base_info?.quota ?? {}
  const extra = record?.entitlement_base_info?.product_extra?.package_extra
  return {
    name:
      (typeof record?.display_desc === 'string' && record.display_desc !== '' ? record.display_desc : undefined) ??
      (typeof extra?.package_name === 'string' && extra.package_name !== '' ? extra.package_name : undefined) ??
      '积分包',
    credits: amount(quota.credits_limit),
    used: amount(record?.usage?.consumed_amount),
    ...(typeof record?.expire_time === 'number' && record.expire_time > 0
      ? { expiresAt: record.expire_time * 1000 }
      : {}),
  }
}

/**
 * 把控制台权益载荷归一成徽标使用的形状。
 * @param payload `user_current_entitlement_list` 载荷。
 * @param [baselineConsumed] 当天首次读取时的累计已用；省略时不计算当天用量。
 * @returns 积分摘要。
 */
export function summarizeCredits(payload: unknown, baselineConsumed?: number): CreditSummary {
  const record = payload as
    | {
        usage_summary?: { total_amount?: unknown; consumed_amount?: unknown }
        user_entitlement_pack_list?: unknown
      }
    | undefined
  const summary = record?.usage_summary ?? {}
  const total = amount(summary.total_amount)
  const consumed = amount(summary.consumed_amount)
  const packs = Array.isArray(record?.user_entitlement_pack_list)
    ? record.user_entitlement_pack_list.map(creditPack)
    : []
  const consumedToday =
    typeof baselineConsumed === 'number' && Number.isFinite(baselineConsumed)
      ? Math.max(0, consumed - baselineConsumed)
      : 0
  return {
    total,
    consumed,
    remaining: Math.max(0, total - consumed),
    consumedToday,
    packs,
  }
}

/** 状态文档。 */
export type StatusDocument = Record<string, unknown>

/** 面板展示的模型条目。 */
export interface ModelSummary {
  id: string
  name: string
  description?: string
  contextWindow?: number
  efforts?: string[]
  defaultEffort?: string
}

/** `CreditStatus` 依赖。 */
export interface CreditStatusDeps {
  auth: TraeAuth
  upstream: TraeUpstream
  models: () => readonly ModelSummary[]
}

/**
 * 对账号 Trae 积分余额的一层缓存视图。
 */
export class CreditStatus {
  private readonly auth: TraeAuth
  private readonly upstream: TraeUpstream
  private readonly models: () => readonly ModelSummary[]
  private cache?: StatusDocument
  private cachedAt = 0
  private lastForcedAt = 0
  /** 当天基线对应的本地日期；跨天后重置。 */
  private dayKey = ''
  /** 当天首次成功读取时的累计已用，作为当天用量的减数。 */
  private dayBaseline = 0

  /**
   * @param deps 运行时服务。
   */
  constructor(deps: CreditStatusDeps) {
    this.auth = deps.auth
    this.upstream = deps.upstream
    this.models = deps.models
  }

  /**
   * @param [force] 绕过缓存。
   * @returns 状态文档。
   */
  async read(force = false): Promise<StatusDocument> {
    // 强制刷新限频：页面/本机调用方无法通过重复 refresh=1 放大上游请求。
    if (force && Date.now() - this.lastForcedAt < FORCE_MIN_INTERVAL_MS) force = false
    if (force) this.lastForcedAt = Date.now()
    if (!force && this.cache !== undefined && Date.now() - this.cachedAt < CACHE_TTL_MS) return this.cache

    const modelList = this.models().map((entry) => ({ ...entry }))
    const session: TraeSession | undefined = await this.auth.current()
    if (session === undefined) {
      const status: StatusDocument = {
        signedIn: false,
        models: modelList.length,
        modelList,
        checkedAt: Date.now(),
        error: '未找到 Trae 登录态：请先登录 Trae CN 桌面端',
      }
      this.cache = status
      this.cachedAt = Date.now()
      return status
    }

    const account = session.account ?? {}
    const base: StatusDocument = {
      signedIn: true,
      account: {
        name: typeof account.username === 'string' ? account.username : session.userId ?? 'Trae 用户',
        ...(typeof account.avatar_url === 'string' && account.avatar_url !== '' ? { avatar: account.avatar_url } : {}),
      },
      models: modelList.length,
      modelList,
      checkedAt: Date.now(),
    }

    try {
      const payload = await this.upstream.entitlement()
      const credits = summarizeCredits(payload)
      // 当天用量：上游只给累计已用，用当天首次成功读取的累计值作基线取差。
      const today = localDay()
      if (today !== this.dayKey) {
        this.dayKey = today
        this.dayBaseline = credits.consumed
      }
      credits.consumedToday = Math.max(0, credits.consumed - this.dayBaseline)
      const status: StatusDocument = {
        ...base,
        credits,
        ...(typeof session.expiredAt === 'string' ? { tokenExpiresAt: session.expiredAt } : {}),
      }
      this.cache = status
      this.cachedAt = Date.now()
      return status
    } catch (error) {
      // 失败同样缓存，避免每次轮询都重新打 Trae 账号接口。
      const status: StatusDocument = {
        ...base,
        error: error instanceof Error ? error.message : String(error),
      }
      this.cache = status
      this.cachedAt = Date.now()
      return status
    }
  }
}

/**
 * 桌面壳自定义 scheme 来源的本机对端判断。
 * @param address socket 远端地址。
 * @returns 请求是否来自本机。
 */
function loopbackPeer(address: string | undefined): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/** Host 头或 URL hostname 是否为本机回环地址。 */
function loopbackHost(value: string | undefined): boolean {
  if (typeof value !== 'string' || value === '') return false
  const raw = value.toLowerCase()
  if (raw === '::1') return true
  const hostname = raw.startsWith('[') ? raw.slice(1, raw.indexOf(']')) : raw.split(':')[0]
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1'
}

/**
 * 判断请求是否可读取状态接口：同源、桌面壳自身的 `dsh-app://` 来源
 * （走本机回环连接），或没有 Origin 的普通同源 GET。绝不接受外部网页。
 * @param req 请求。
 * @returns 调用方是否可信。
 */
export function trustedOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin === '') return true
  const site = req.headers['sec-fetch-site']
  if (site === 'same-origin' || site === 'none') return true
  try {
    const parsed = new URL(origin)
    const host = req.headers.host
    if (typeof host === 'string' && parsed.host === host) return true
    if (parsed.protocol === 'dsh-app:' && loopbackPeer(req.socket?.remoteAddress ?? undefined)) return true
    // 浏览器发起的同站跨端口/跨站请求不允许借道本机回环地址；无该头的本机工具才可继续。
    if (site === 'same-site' || site === 'cross-site') return false
    return loopbackHost(parsed.hostname) && loopbackHost(host)
  } catch {
    return false
  }
}
