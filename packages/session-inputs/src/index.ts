/**
 * 会话输入插件（宿主半）。
 *
 * 提供同源只读 HTTP 接口，按轮次从会话事件日志中提取真实用户输入，
 * 供浏览器半在会话面板中展示完整的每轮输入历史。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'

/** Cordis 插件名。 */
export const name = 'session-inputs'

/** 只需会话持久层；日志通过只读句柄访问，不影响正在写入的会话。 */
export const inject = ['sessionPersistence'] as const

const API_PREFIX = '/plugins/session-inputs'
/** 会话 id 只允许安全字符，拒绝路径片段。 */
const SESSION_ID = /^[A-Za-z0-9._-]+$/

interface Logger {
  info(message: string): void
  warn?(message: string): void
}

interface SessionHandleLike {
  read(): Promise<{ events: readonly unknown[] }>
  close(): Promise<void>
}

/** 宿主提供的会话持久层能力（只使用本插件需要的方法）。 */
interface SessionPersistence {
  open(id: string, access: 'read'): Promise<SessionHandleLike>
  /** 轻量观察；提供时可用 `revision` 跳过未变化会话的完整读取。 */
  stat?(id: string): Promise<{ revision?: unknown } | undefined>
}

interface HostContext {
  sessionPersistence: SessionPersistence
  logger?: Logger
  inject(deps: string[], callback: (ctx: Context) => void): void
}

interface WebServer {
  register(route: {
    kind: 'prefix'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

interface WebServerContext {
  webServer: WebServer
  effect(callback: () => void | (() => void), label: string): void
}

/** 一条用户输入。 */
export interface SessionInputItem {
  /** 用户消息事件的 seq。 */
  seq: number
  /** 事件时间（Unix 毫秒）。 */
  time: number
  /** 文本内容；纯图片/文件输入时为空字符串。 */
  text: string
  /** 图片附件数量。 */
  images: number
  /** 文件附件数量。 */
  files: number
}

/** 一轮会话及其中的用户输入。 */
export interface SessionTurnInputs {
  /** 宿主分配的轮次编号。 */
  turn: number
  /** `turn/start` 事件的 seq。 */
  seq: number
  /** 该轮中的全部真实用户输入（含转向补充）。 */
  inputs: SessionInputItem[]
}

/** 接口返回的数据。 */
export interface SessionInputsPayload {
  sessionId: string
  turns: SessionTurnInputs[]
}

function numberOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** 从一条 `user/message` 事件中提取真实用户输入；注入上下文会被忽略。 */
function readUserInput(data: unknown): { text: string; images: number; files: number } | null {
  if (data === null || typeof data !== 'object') return null
  const record = data as Record<string, unknown>
  const source = record.source
  if (source === null || typeof source !== 'object' || (source as Record<string, unknown>).kind !== 'user') {
    return null
  }
  let content: readonly unknown[] = []
  if (Array.isArray(record.content)) content = record.content
  else {
    const message = record.message
    if (message !== null && typeof message === 'object' && Array.isArray((message as Record<string, unknown>).content)) {
      content = (message as Record<string, unknown>).content as readonly unknown[]
    }
  }
  const parts: string[] = []
  let images = 0
  let files = 0
  for (const raw of content) {
    if (typeof raw === 'string') {
      parts.push(raw)
      continue
    }
    if (raw === null || typeof raw !== 'object') continue
    const block = raw as Record<string, unknown>
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'image') images += 1
    else if (block.type === 'file') files += 1
  }
  const text = parts.join('\n').trim()
  if (text === '' && images === 0 && files === 0) return null
  return { text, images, files }
}

/**
 * 从事件日志中按轮次聚合真实用户输入。
 * 只统计 `turn/start` 已开启的轮次；没有任何用户输入的轮次不会出现在结果中。
 */
export function extractTurns(events: readonly unknown[]): SessionTurnInputs[] {
  const turns: SessionTurnInputs[] = []
  let current: SessionTurnInputs | null = null
  for (const raw of events) {
    if (raw === null || typeof raw !== 'object') continue
    const event = raw as Record<string, unknown>
    if (event.type === 'turn/start') {
      const data = event.data
      if (data === null || typeof data !== 'object') continue
      const value = (data as Record<string, unknown>).turn
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) continue
      const last = turns.at(-1)
      if (last === undefined || value > last.turn) {
        current = { turn: value, seq: numberOrZero(event.seq), inputs: [] }
        turns.push(current)
      } else {
        // 重试轮次沿用已有条目，避免重复；输入按事件顺序继续追加。
        current = turns.find((entry) => entry.turn === value) ?? last ?? null
      }
      continue
    }
    if (event.type !== 'user/message' || current === null) continue
    const input = readUserInput(event.data)
    if (input === null) continue
    current.inputs.push({
      seq: numberOrZero(event.seq),
      time: numberOrZero(event.time),
      ...input,
    })
  }
  return turns.filter((turn) => turn.inputs.length > 0)
}

/** 本机回环对端判断。 */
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

/** 只接受同源、桌面壳自身的 dsh-app 来源或本机回环请求。 */
function trustedOrigin(req: IncomingMessage): boolean {
  const site = req.headers['sec-fetch-site']
  const host = req.headers.host
  const origin = req.headers.origin
  if (typeof origin === 'string' && origin !== '') {
    if (site === 'same-origin' || site === 'none') return true
    try {
      const parsed = new URL(origin)
      if (typeof host === 'string' && parsed.host === host) return true
      if (parsed.protocol === 'dsh-app:' && loopbackPeer(req.socket.remoteAddress)) return true
      // 浏览器发起的同站跨端口/跨站请求不允许借道本机回环地址；无该头的本机工具才可继续
      if (site === 'same-site' || site === 'cross-site') return false
      return loopbackHost(parsed.hostname) && loopbackHost(host)
    } catch {
      return false
    }
  }
  // 浏览器同源 GET 通常不带 Origin：依据 Fetch Metadata 判定，明确跨站/同站一律拒绝。
  if (site === 'same-origin' || site === 'none') return true
  if (site === 'same-site' || site === 'cross-site') return false
  // 无 Origin 也无 Fetch Metadata 的本机工具：要求 Host 为回环地址。
  return loopbackHost(host)
}

/** 发送 JSON 响应。 */
function reply(res: ServerResponse, status: number, body: unknown, etag?: string): void {
  const payload = JSON.stringify(body)
  const headers: Record<string, string | number> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload),
  }
  if (etag !== undefined) headers.ETag = etag
  res.writeHead(status, headers)
  res.end(payload)
}

/** 已读取结果的缓存项；仅在 `stat` 的 revision 相同时复用。 */
interface TurnsCacheEntry {
  revision: unknown
  payload: SessionInputsPayload
  etag: string
}

/** 缓存容量上限，避免长期运行时无限增长。 */
const CACHE_LIMIT = 32

function computeEtag(payload: SessionInputsPayload): string {
  const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 32)
  return `"${digest}"`
}

/** 读取并刷新 LRU 顺序。 */
function touchCache(cache: Map<string, TurnsCacheEntry>, sessionId: string): TurnsCacheEntry | undefined {
  const entry = cache.get(sessionId)
  if (entry === undefined) return undefined
  cache.delete(sessionId)
  cache.set(sessionId, entry)
  return entry
}

function storeCache(cache: Map<string, TurnsCacheEntry>, sessionId: string, entry: TurnsCacheEntry): void {
  cache.delete(sessionId)
  cache.set(sessionId, entry)
  if (cache.size <= CACHE_LIMIT) return
  const oldest = cache.keys().next().value
  if (oldest !== undefined) cache.delete(oldest)
}

/** 读取一条会话的全部真实用户输入；无论成功与否都会关闭只读句柄。 */
async function readTurns(persistence: SessionPersistence, sessionId: string): Promise<SessionInputsPayload> {
  let handle: SessionHandleLike | undefined
  try {
    handle = await persistence.open(sessionId, 'read')
    const result = await handle.read()
    return { sessionId, turns: extractTurns(result.events ?? []) }
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close()
      } catch {
        // 句柄释放失败不影响已读取的数据
      }
    }
  }
}

/** 判断持久层错误是否表示会话不存在。 */
function isNotFound(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const record = error as { name?: unknown; code?: unknown }
  return record.name === 'SessionPersistenceNotFoundError'
    || record.code === 'SESSION_NOT_FOUND'
    || record.code === 'session/not-found'
}

/**
 * 挂载会话输入接口。
 * @param ctx - 宿主上下文。
 */
export function apply(ctx: Context): void {
  const host = ctx as unknown as HostContext
  const cache = new Map<string, TurnsCacheEntry>()
  host.inject(['webServer'], (webContext: Context) => {
    const webCtx = webContext as unknown as WebServerContext
    webCtx.effect(() => {
      const dispose = webCtx.webServer.register({
        kind: 'prefix',
        path: API_PREFIX,
        handler: async (req, res) => {
          if (!trustedOrigin(req)) {
            reply(res, 403, { error: 'origin not trusted' })
            return
          }
          let url: URL
          try {
            url = new URL(req.url ?? '/', 'http://localhost')
          } catch {
            reply(res, 400, { error: 'bad request' })
            return
          }
          const pathname = url.pathname.slice(API_PREFIX.length) || '/'
          if (pathname !== '/turns') {
            reply(res, 404, { error: 'not found' })
            return
          }
          if (req.method !== 'GET') {
            reply(res, 405, { error: 'method not allowed' })
            return
          }
          const sessionId = url.searchParams.get('sessionId') ?? ''
          if (!SESSION_ID.test(sessionId) || sessionId === '.' || sessionId === '..') {
            reply(res, 400, { error: 'invalid session id' })
            return
          }
          try {
            let revision: unknown
            let cacheable = false
            if (typeof host.sessionPersistence.stat === 'function') {
              const snapshot = await host.sessionPersistence.stat(sessionId)
              // 尚未落盘的活跃会话可能无法被 stat 观察，此时回退到只读打开获取权威结果。
              if (snapshot !== undefined && snapshot.revision !== undefined) {
                revision = snapshot.revision
                cacheable = true
              }
            }
            let entry = cacheable ? touchCache(cache, sessionId) : undefined
            if (entry === undefined || !Object.is(entry.revision, revision)) {
              const payload = await readTurns(host.sessionPersistence, sessionId)
              const fresh: TurnsCacheEntry = { revision, payload, etag: computeEtag(payload) }
              if (cacheable) storeCache(cache, sessionId, fresh)
              entry = fresh
            }
            const current = entry
            const ifNoneMatch = req.headers['if-none-match']
            if (
              typeof ifNoneMatch === 'string'
              && ifNoneMatch.split(',').some((tag) => tag.trim() === current.etag)
            ) {
              res.writeHead(304, { ETag: current.etag, 'Cache-Control': 'no-store' })
              res.end()
              return
            }
            reply(res, 200, current.payload, current.etag)
          } catch (error) {
            if (isNotFound(error)) {
              reply(res, 404, { error: 'session not found' })
              return
            }
            // 内部错误细节只写入宿主日志，响应保持通用文案。
            host.logger?.warn?.(`[session-inputs] 读取会话失败: ${error instanceof Error ? error.message : String(error)}`)
            reply(res, 500, { error: 'internal error' })
          }
        },
      })
      return () => dispose()
    }, 'session-inputs: api prefix')
  })
  host.logger?.info('[session-inputs] 已挂载会话输入接口')
}
