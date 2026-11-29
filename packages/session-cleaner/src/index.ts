/**
 * 会话清理插件（宿主半）。
 *
 * 提供同源 HTTP 接口，供浏览器半查询磁盘上的会话、级联删除子代理子会话，
 * 并把删除内容移入插件自带回收站（`$DSH_HOME/trash/sessions`），支持恢复与彻底删除。
 */

import fs from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'

/** Cordis 插件名。 */
export const name = 'session-cleaner'

/** 依赖会话持久层：启动后即可枚举磁盘上的会话。 */
export const inject = ['sessionPersistence'] as const

const API_PREFIX = '/plugins/session-cleaner'
const MAX_BODY_BYTES = 256 * 1024
const TRASH_VERSION = 1
/** 回收站批次目录名固定为「日期-时间-随机串」，拒绝任何路径片段。 */
const ENTRY_NAME = /^\d{8}-\d{6}-[0-9a-z]{6}$/
/** 会话 id 只允许安全字符，避免拼接磁盘路径时越出根目录。 */
const SESSION_ID = /^[A-Za-z0-9._-]+$/

interface SessionHeader {
  id: string
  cwd?: string
  origin?: string
  parentSession?: string
  createdAt?: number
}

interface SessionSnapshot {
  header?: SessionHeader
}

/** 宿主提供的会话持久层能力（只使用本插件需要的方法）。 */
interface SessionPersistence {
  list(): Promise<SessionSnapshot[]>
  resolveCurrentLog?(id: string): Promise<string | undefined>
}

interface TrashItem {
  id: string
  title: string
  dir?: string
  projcache?: string
  cwd?: string
  parentSession?: string
  origin?: string
  createdAt?: number
}

interface TrashMeta {
  version: number
  deletedAt: string
  items: TrashItem[]
}

interface TrashEntry {
  name: string
  deletedAt: string
  items: Array<Pick<TrashItem, 'id' | 'title' | 'cwd' | 'origin' | 'parentSession' | 'createdAt'>>
  sizeBytes: number
}

interface DeletePlanItem extends TrashItem {
  dir?: string
  projcache: string
}

interface HttpHandler {
  (req: IncomingMessage, res: ServerResponse): void | Promise<void>
}

interface WebServerRoute {
  kind: 'prefix' | 'exact'
  path: string
  handler: HttpHandler
}

interface WebServer {
  register(route: WebServerRoute): () => void
}

interface Logger {
  info(message: string): void
}

interface ServiceRegistry<T> {
  get(id: string): T | undefined
}

interface AgentLike {
  status?: string
}

interface HostContext {
  sessionPersistence: SessionPersistence
  get(name: string): unknown
  logger?: Logger
  inject(deps: string[], callback: (ctx: Context) => void): void
}

interface WebServerContext {
  webServer: WebServer
  effect(callback: () => void | (() => void), label: string): void
}

/**
 * 磁盘布局（随 DSH 版本可能变化，所有写入前都会校验目标仍在根目录内）：
 * - `$DSH_HOME/sessions/<项目目录>/<会话 id>/`
 * - `$DSH_HOME/storages/session_projcache/sessions/<会话 id>.json`
 * - `$DSH_HOME/trash/sessions/<批次>/`（本插件自有）
 */
function dshHome(): string {
  const configured = process.env.DSH_HOME?.trim()
  return configured !== undefined && configured !== '' ? configured : path.join(os.homedir(), '.dsh')
}

/** 会话日志根目录。 */
function sessionsRoot(): string {
  return path.join(dshHome(), 'sessions')
}

/** 插件回收站根目录。 */
function trashRoot(): string {
  return path.join(dshHome(), 'trash', 'sessions')
}

/** 会话投影缓存目录（每条会话一个 JSON 文档）。 */
function projcacheRoot(): string {
  return path.join(dshHome(), 'storages', 'session_projcache', 'sessions')
}

/** 会话 id 是否可作为单段路径名使用（排除 `.`/`..` 这类会改变父目录的名字）。 */
function safeSessionId(id: string): boolean {
  return id !== '.' && id !== '..' && SESSION_ID.test(id)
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
  const origin = req.headers.origin
  if (typeof origin !== 'string' || origin === '') return true
  const site = req.headers['sec-fetch-site']
  if (site === 'same-origin' || site === 'none') return true
  try {
    const parsed = new URL(origin)
    const host = req.headers.host
    if (typeof host === 'string' && parsed.host === host) return true
    if (parsed.protocol === 'dsh-app:' && loopbackPeer(req.socket.remoteAddress)) return true
    // 浏览器发起的同站跨端口/跨站请求不允许借道本机回环地址；无该头的本机工具才可继续
    if (site === 'same-site' || site === 'cross-site') return false
    return loopbackHost(parsed.hostname) && loopbackHost(host)
  } catch {
    return false
  }
}

/** 发送 JSON 响应。 */
function reply(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

/** 读取并解析请求体 JSON。 */
async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new Error('请求体过大')
    chunks.push(buffer)
  }
  if (chunks.length === 0) return {}
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
}

/** 判断路径是否存在。 */
async function exists(target: string): Promise<boolean> {
  try {
    await fs.stat(target)
    return true
  } catch {
    return false
  }
}

/** 跨盘移动失败时退化为复制后删除。 */
async function movePath(from: string, to: string): Promise<void> {
  await fs.mkdir(path.dirname(to), { recursive: true })
  try {
    await fs.rename(from, to)
    return
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
  }
  await fs.cp(from, to, { recursive: true, force: true, errorOnExist: false })
  await fs.rm(from, { recursive: true, force: true })
}

/** 递归统计目录字节数（用于回收站展示，忽略不可读项）。 */
async function directorySize(target: string): Promise<number> {
  let total = 0
  let entries: Dirent[]
  try {
    entries = await fs.readdir(target, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    const child = path.join(target, entry.name)
    if (entry.isDirectory()) total += await directorySize(child)
    else if (entry.isFile()) {
      try {
        total += (await fs.stat(child)).size
      } catch {
        // 统计失败不影响展示
      }
    }
  }
  return total
}

/** 生成可读且唯一的回收站批次名。 */
function batchName(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  return `${stamp}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * 定位一条会话的日志目录。
 * 优先使用持久层的真实路径解析，失败时回退为扫描项目目录；
 * 两种来源都必须落在会话根目录内，否则视为无法定位。
 */
async function resolveSessionDir(
  persistence: SessionPersistence,
  id: string,
): Promise<string | undefined> {
  if (!safeSessionId(id)) return undefined
  if (typeof persistence.resolveCurrentLog === 'function') {
    try {
      const file = await persistence.resolveCurrentLog(id)
      if (typeof file === 'string' && file !== '') {
        const dir = path.dirname(file)
        if (insideRoot(dir, sessionsRoot())) return dir
      }
    } catch {
      // 继续走扫描回退
    }
  }
  const root = sessionsRoot()
  let projects: Dirent[]
  try {
    projects = await fs.readdir(root, { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue
    const candidate = path.join(root, project.name, id)
    if (insideRoot(candidate, root) && (await exists(candidate))) return candidate
  }
  return undefined
}

/** 读取全部已存储会话的 header，按 id 索引。 */
async function readHeaders(persistence: SessionPersistence): Promise<Map<string, SessionHeader>> {
  let snapshots: SessionSnapshot[]
  try {
    snapshots = await persistence.list()
  } catch {
    return new Map()
  }
  const map = new Map<string, SessionHeader>()
  for (const snapshot of snapshots) {
    const header = snapshot?.header
    if (header !== undefined && safeSessionId(header.id)) map.set(header.id, header)
  }
  return map
}

/** 收集级联删除目标：请求的会话 + 其全部子代理子会话。 */
function collectTargets(headers: Map<string, SessionHeader>, requested: string[]): Set<string> {
  const targets = new Set<string>()
  for (const id of requested) {
    if (headers.has(id)) targets.add(id)
  }
  let grown = true
  while (grown) {
    grown = false
    for (const [id, header] of headers) {
      if (targets.has(id) || header.origin !== 'subagent') continue
      const parent = header.parentSession
      if (typeof parent === 'string' && targets.has(parent)) {
        targets.add(id)
        grown = true
      }
    }
  }
  return targets
}

/** 读取回收站中的一批删除记录。 */
async function readBatch(dir: string): Promise<TrashMeta> {
  const raw = await fs.readFile(path.join(dir, 'meta.json'), 'utf8')
  const meta: unknown = JSON.parse(raw)
  if (
    meta === null ||
    typeof meta !== 'object' ||
    (meta as TrashMeta).version !== TRASH_VERSION ||
    !Array.isArray((meta as TrashMeta).items)
  ) {
    throw new Error('回收站记录格式无效')
  }
  return meta as TrashMeta
}

/** 重写批次记录；为空时删除整批目录。 */
async function writeBatch(dir: string, meta: TrashMeta): Promise<void> {
  await fs.writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8')
}

/** 校验批次目录名并返回绝对路径。 */
function batchDir(name: string): string {
  if (!ENTRY_NAME.test(name)) throw new Error('回收站条目名无效')
  const dir = path.join(trashRoot(), name)
  const root = path.resolve(trashRoot())
  if (path.resolve(dir) !== path.join(root, name)) throw new Error('回收站条目名无效')
  return dir
}

/** 恢复/删除目标必须落在指定根目录之内。 */
function insideRoot(target: string, root: string): boolean {
  if (!path.isAbsolute(target)) return false
  if (target.split(/[\\/]/).includes('..')) return false
  let resolved = path.resolve(target)
  let base = path.resolve(root)
  // Windows 路径大小写不敏感，持久层返回的盘符大小写可能与配置不同
  if (process.platform === 'win32') {
    resolved = resolved.toLowerCase()
    base = base.toLowerCase()
  }
  return resolved.startsWith(base + path.sep)
}

/**
 * 挂载会话清理接口。
 * @param context 宿主插件上下文。
 */
export function apply(context: Context): void {
  const ctx = context as unknown as HostContext
  const persistence = ctx.sessionPersistence

  /** 会话运行/存活状态。 */
  const liveness = (id: string): { live: boolean; running: boolean } => {
    const agent = (ctx.get('agents') as ServiceRegistry<AgentLike> | undefined)?.get(id)
    const session = (ctx.get('sessions') as ServiceRegistry<unknown> | undefined)?.get(id)
    return {
      live: agent !== undefined || session !== undefined,
      running: agent?.status === 'running',
    }
  }

  /** 列出磁盘上仍存在的会话 id（用于隐藏已删除但仍存活于内存的幽灵行）。 */
  const presentIds = async (): Promise<string[]> => {
    const headers = await readHeaders(persistence)
    return [...headers.keys()]
  }

  const handleState = async (): Promise<{ ids: string[]; trashCount: number; trashBytes: number }> => {
    let trashCount = 0
    let trashBytes = 0
    const root = trashRoot()
    try {
      const entries = await fs.readdir(root, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        trashCount += 1
        trashBytes += await directorySize(path.join(root, entry.name))
      }
    } catch {
      // 回收站尚不存在
    }
    return { ids: await presentIds(), trashCount, trashBytes }
  }

  const handleDelete = async (
    body: Record<string, unknown>,
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const requested = Array.isArray(body.ids)
      ? body.ids.filter((id): id is string => typeof id === 'string')
      : []
    const rawTitles = body.titles
    const titles: Record<string, unknown> =
      rawTitles !== null && typeof rawTitles === 'object' ? (rawTitles as Record<string, unknown>) : {}
    if (requested.length === 0) return { status: 400, body: { error: '未指定要删除的会话' } }

    const headers = await readHeaders(persistence)
    const skipped: Array<{ id: string; reason: string }> = []
    const known: string[] = []
    for (const id of requested) {
      if (!safeSessionId(id)) skipped.push({ id, reason: 'invalid-id' })
      else if (!headers.has(id)) skipped.push({ id, reason: 'not-found' })
      else known.push(id)
    }
    const targets = collectTargets(headers, known)
    if (targets.size === 0) return { status: 404, body: { error: '会话不存在', skipped } }

    // 先只读地解析目标；无法定位日志目录且没有投影缓存的会话不参与删除，避免只删掉一半。
    const plan: DeletePlanItem[] = []
    for (const id of targets) {
      const header = headers.get(id)
      if (header === undefined) continue
      const dir = await resolveSessionDir(persistence, id)
      const projcache = path.join(projcacheRoot(), `${id}.json`)
      const hasProjcache = await exists(projcache)
      if (dir === undefined && !hasProjcache) {
        skipped.push({ id, reason: 'unresolved' })
        continue
      }
      plan.push({
        id,
        title: typeof titles[id] === 'string' ? (titles[id] as string) : '',
        dir,
        projcache,
        cwd: header.cwd,
        parentSession: header.parentSession,
        origin: header.origin,
        createdAt: header.createdAt,
      })
    }
    if (plan.length === 0) return { status: 404, body: { error: '会话不存在', skipped } }

    const busy: Array<{ id: string; title: string }> = []
    const live: string[] = []
    for (const item of plan) {
      const state = liveness(item.id)
      if (state.running) busy.push({ id: item.id, title: item.title })
      else if (state.live) live.push(item.id)
    }
    if (busy.length > 0) {
      return { status: 409, body: { error: '会话正在运行，停止后才能删除', busy } }
    }

    const name = batchName()
    const dir = path.join(trashRoot(), name)
    await fs.mkdir(dir, { recursive: true })
    const items: TrashItem[] = []
    for (const item of plan) {
      items.push({
        id: item.id,
        title: item.title,
        dir: item.dir,
        projcache:
          insideRoot(item.projcache, projcacheRoot()) && (await exists(item.projcache))
            ? item.projcache
            : undefined,
        cwd: item.cwd,
        parentSession: item.parentSession,
        origin: item.origin,
        createdAt: item.createdAt,
      })
    }
    const meta: TrashMeta = {
      version: TRASH_VERSION,
      deletedAt: new Date().toISOString(),
      items,
    }
    await writeBatch(dir, meta)

    const moved: Array<{ from: string; to: string }> = []
    try {
      for (const item of plan) {
        if (item.dir !== undefined && insideRoot(item.dir, sessionsRoot()) && (await exists(item.dir))) {
          await movePath(item.dir, path.join(dir, item.id))
          moved.push({ from: path.join(dir, item.id), to: item.dir })
        }
        if (insideRoot(item.projcache, projcacheRoot()) && (await exists(item.projcache))) {
          const target = path.join(dir, 'projcache', `${item.id}.json`)
          await movePath(item.projcache, target)
          moved.push({ from: target, to: item.projcache })
        }
      }
    } catch (error) {
      // 回滚已移动的文件，保持删除操作的原子性
      for (const entry of moved.reverse()) {
        try {
          await movePath(entry.from, entry.to)
        } catch {
          // 回滚失败时保留回收站副本
        }
      }
      await fs.rm(dir, { recursive: true, force: true })
      throw error
    }

    const deleted = plan.map((item) => item.id)
    return {
      status: 200,
      body: {
        batch: name,
        deleted,
        cascade: deleted.filter((id) => !requested.includes(id)),
        live,
        skipped,
      },
    }
  }

  const handleTrash = async (): Promise<{ entries: TrashEntry[] }> => {
    const root = trashRoot()
    const entries: TrashEntry[] = []
    let names: string[]
    try {
      names = await fs.readdir(root)
    } catch {
      return { entries }
    }
    for (const name of names) {
      if (!ENTRY_NAME.test(name)) continue
      const dir = path.join(root, name)
      try {
        const meta = await readBatch(dir)
        const items = meta.items.map((item) => ({
          id: item.id,
          title: item.title ?? '',
          cwd: item.cwd,
          origin: item.origin,
          parentSession: item.parentSession,
          createdAt: item.createdAt,
        }))
        entries.push({
          name,
          deletedAt: meta.deletedAt,
          items,
          sizeBytes: await directorySize(dir),
        })
      } catch {
        // 跳过损坏的批次
      }
    }
    entries.sort((left, right) => String(right.deletedAt).localeCompare(String(left.deletedAt)))
    return { entries }
  }

  const handleRestore = async (
    body: Record<string, unknown>,
  ): Promise<{ restored: string[]; skipped: Array<Record<string, unknown>> }> => {
    const names = Array.isArray(body.entries)
      ? body.entries.filter((name): name is string => typeof name === 'string')
      : []
    const restored: string[] = []
    const skipped: Array<Record<string, unknown>> = []
    for (const name of names) {
      let dir: string
      try {
        dir = batchDir(name)
      } catch {
        skipped.push({ entry: name, reason: 'invalid-entry' })
        continue
      }
      if (!(await exists(dir))) {
        skipped.push({ entry: name, reason: 'not-found' })
        continue
      }
      let meta: TrashMeta
      try {
        meta = await readBatch(dir)
      } catch {
        skipped.push({ entry: name, reason: 'invalid-meta' })
        continue
      }
      const remaining: TrashItem[] = []
      for (const item of meta.items) {
        if (!safeSessionId(item.id)) {
          skipped.push({ id: item.id, reason: 'invalid-id' })
          continue
        }
        try {
          if (typeof item.dir === 'string' && item.dir !== '') {
            if (!insideRoot(item.dir, sessionsRoot())) {
              skipped.push({ id: item.id, reason: 'invalid-target' })
              remaining.push(item)
              continue
            }
            if (await exists(item.dir)) {
              skipped.push({ id: item.id, reason: 'target-exists' })
              remaining.push(item)
              continue
            }
            const source = path.join(dir, item.id)
            if (!(await exists(source))) {
              skipped.push({ id: item.id, reason: 'trash-missing' })
              continue
            }
            await movePath(source, item.dir)
          }
          if (typeof item.projcache === 'string' && item.projcache !== '') {
            const source = path.join(dir, 'projcache', `${item.id}.json`)
            if (
              insideRoot(item.projcache, projcacheRoot()) &&
              (await exists(source)) &&
              !(await exists(item.projcache))
            ) {
              await movePath(source, item.projcache)
            }
          }
          restored.push(item.id)
        } catch (error) {
          skipped.push({ id: item.id, reason: error instanceof Error ? error.message : String(error) })
          remaining.push(item)
        }
      }
      if (remaining.length === 0) {
        await fs.rm(dir, { recursive: true, force: true })
      } else {
        await writeBatch(dir, { ...meta, items: remaining })
      }
    }
    return { restored, skipped }
  }

  const handlePurge = async (body: Record<string, unknown>): Promise<{ purged: string[] }> => {
    const names = Array.isArray(body.entries)
      ? body.entries.filter((name): name is string => typeof name === 'string')
      : []
    const purged: string[] = []
    for (const name of names) {
      let dir: string
      try {
        dir = batchDir(name)
      } catch {
        continue
      }
      await fs.rm(dir, { recursive: true, force: true })
      purged.push(name)
    }
    return { purged }
  }

  ctx.inject(['webServer'], (webContext: Context) => {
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
          let pathname = '/'
          try {
            pathname = new URL(req.url ?? '/', 'http://localhost').pathname.slice(API_PREFIX.length)
          } catch {
            reply(res, 400, { error: 'bad request' })
            return
          }
          try {
            if (pathname === '/state' && req.method === 'GET') {
              reply(res, 200, await handleState())
              return
            }
            if (pathname === '/trash' && req.method === 'GET') {
              reply(res, 200, await handleTrash())
              return
            }
            if (req.method === 'POST' && (pathname === '/delete' || pathname === '/restore' || pathname === '/purge')) {
              const body = await readJson(req)
              if (pathname === '/delete') {
                const result = await handleDelete(body)
                reply(res, result.status, result.body)
                return
              }
              if (pathname === '/restore') {
                reply(res, 200, await handleRestore(body))
                return
              }
              reply(res, 200, await handlePurge(body))
              return
            }
            reply(res, 404, { error: 'not found' })
          } catch (error) {
            reply(res, 500, { error: error instanceof Error ? error.message : String(error) })
          }
        },
      })
      return () => dispose()
    }, 'session-cleaner: api prefix')
  })

  ctx.logger?.info(`[session-cleaner] 已挂载会话清理接口（sessions: ${sessionsRoot()}）`)
}
