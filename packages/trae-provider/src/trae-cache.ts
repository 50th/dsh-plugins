/**
 * 读取 Trae 桌面端本地缓存的模型目录。
 *
 * Trae 把「当前账号可见的模型清单」缓存在 `User/globalStorage/state.vscdb`
 * （VS Code 风格的 SQLite 库）的 `ItemTable` 表里，键名形如
 * `<userId>:AI.agent.model.model_list_map`，值是 `{ 分组名: 模型数组 }` 的 JSON。
 * 这份清单比 IDE 网关 `model_list` 新得多，也包含只换名字不改 id 的变体
 * （例如 `deepseek-v4.1-flash-1214` 显示为 `DeepSeek-V4.1-Flash-1214`），
 * 因此以它作为目录的权威来源。
 *
 * 读取全程只读：数据库被 Trae 独占时退化成读临时副本，读完立即删除。
 * 任何一步失败都返回空目录，由调用方回退到内置清单。
 */

import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { CatalogEntry } from './catalog.js'

/** 模型清单在 `ItemTable` 中的键后缀，前缀是 Trae 用户 id。 */
const MODEL_KEY_SUFFIX = 'AI.agent.model.model_list_map'

/** 分组优先级：`solo_agent` 最全，其余分组只用于补齐。 */
const GROUP_ORDER = ['solo_agent', 'solo_agent_remote', 'solo_agent_lite', 'chat_v3', 'solo_coder']

/** Trae 认得的三档推理强度。 */
const KNOWN_EFFORTS = ['light', 'high', 'extra_high']

/** `ItemTable` 的一行。 */
export interface ModelRow {
  key: unknown
  value: unknown
}

function textOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (value instanceof Uint8Array) return new TextDecoder().decode(value)
  return undefined
}

function numberOf(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = numberOf(item)
      if (found !== undefined) return found
    }
  }
  return undefined
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** 模型声明的上下文窗口：优先 `context_window_tokens`，退回 `context_window_size`。 */
function windowOf(record: Record<string, unknown>): number | undefined {
  const tokens = recordOf(record.context_window_tokens)
  const direct = numberOf(tokens?.max) ?? numberOf(tokens?.dev)
  if (direct !== undefined) return direct
  const size = recordOf(record.context_window_size)
  return numberOf(size?.max) ?? numberOf(size?.default)
}

/** 模型支持的推理档位；`support_thinking` 为 false 时没有档位。 */
function effortsOf(record: Record<string, unknown>): { efforts?: string[]; defaultEffort?: string } {
  const config = recordOf(record.reasoning_effort_config)
  if (config === undefined || config.support_thinking === false) return {}
  const declared = Array.isArray(config.options) ? config.options : []
  const efforts = KNOWN_EFFORTS.filter((level) => declared.includes(level))
  if (efforts.length === 0) return {}
  const fallback = typeof config.default_level === 'string' ? config.default_level : undefined
  const defaultEffort = fallback !== undefined && efforts.includes(fallback) ? fallback : efforts[0]
  return { efforts, defaultEffort }
}

/**
 * 把缓存里的一条模型记录转成目录条目。
 * @param value 缓存中的原始记录。
 * @returns 目录条目；记录缺少可用 id 时返回 undefined。
 */
export function parseModelEntry(value: unknown): CatalogEntry | undefined {
  const record = recordOf(value)
  if (record === undefined) return undefined
  const id = typeof record.name === 'string' ? record.name.trim() : ''
  if (id === '') return undefined
  const display = typeof record.display_name === 'string' ? record.display_name.trim() : ''
  const contextWindow = windowOf(record)
  const { efforts, defaultEffort } = effortsOf(record)
  return {
    id,
    name: display === '' ? id : display,
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(efforts === undefined ? {} : { efforts }),
    ...(defaultEffort === undefined ? {} : { defaultEffort }),
  }
}

/**
 * 解析 `AI.agent.model.model_list_map` 的 JSON 值。
 * @param text 缓存中的 JSON 文本。
 * @returns 按分组优先级去重后的模型条目。
 */
export function parseModelListMap(text: string): CatalogEntry[] {
  let document: unknown
  try {
    document = JSON.parse(text)
  } catch {
    return []
  }
  const groups = recordOf(document)
  if (groups === undefined) return []
  const entries: CatalogEntry[] = []
  const seen = new Set<string>()
  for (const group of GROUP_ORDER) {
    const list = groups[group]
    if (!Array.isArray(list)) continue
    for (const item of list) {
      const entry = parseModelEntry(item)
      if (entry === undefined || seen.has(entry.id)) continue
      seen.add(entry.id)
      entries.push(entry)
    }
  }
  return entries
}

/**
 * 从若干行缓存记录里挑出最可信的一份模型清单。
 *
 * 同一个账号可能留下多份（键前缀相同、分隔符不同的新旧记录）。有登录用户 id 时
 * 只在它的记录里挑，否则在全部记录里挑，最后取模型最多的一份。
 * @param rows `ItemTable` 行。
 * @param [userId] 当前登录的 Trae 用户 id。
 * @returns 选中的模型条目；没有可用记录时返回空数组。
 */
export function pickModelRows(rows: readonly ModelRow[], userId?: string): CatalogEntry[] {
  const candidates: Array<{ owner: string; entries: CatalogEntry[] }> = []
  for (const row of rows) {
    const key = typeof row.key === 'string' ? row.key : ''
    if (!key.endsWith(MODEL_KEY_SUFFIX)) continue
    const text = textOf(row.value)
    if (text === undefined) continue
    const entries = parseModelListMap(text)
    if (entries.length === 0) continue
    candidates.push({ owner: key.slice(0, key.length - MODEL_KEY_SUFFIX.length).replace(/[:_]$/, ''), entries })
  }
  if (candidates.length === 0) return []
  const mine = userId === undefined || userId === '' ? [] : candidates.filter((entry) => entry.owner === userId)
  const pool = mine.length > 0 ? mine : candidates
  let best = pool[0]!
  for (const candidate of pool) {
    if (candidate.entries.length > best.entries.length) best = candidate
  }
  return best.entries
}

/** `node:sqlite` 的最小类型面，避免把它写成静态依赖。 */
type DatabaseSyncConstructor = new (
  path: string,
  options?: { readOnly?: boolean },
) => { prepare(sql: string): { all(): unknown[] }; close(): void }

async function loadSqlite(): Promise<DatabaseSyncConstructor | undefined> {
  try {
    const module = await import('node:sqlite')
    return module.DatabaseSync as unknown as DatabaseSyncConstructor
  } catch {
    // 运行时不提供 node:sqlite（Node < 22.5）时静默降级。
    return undefined
  }
}

/** 只读查询模型清单行；打不开或查不到时返回 undefined。 */
async function queryRows(file: string): Promise<ModelRow[] | undefined> {
  const DatabaseSync = await loadSqlite()
  if (DatabaseSync === undefined) return undefined
  let db: { prepare(sql: string): { all(): unknown[] }; close(): void }
  try {
    db = new DatabaseSync(file, { readOnly: true })
  } catch {
    return undefined
  }
  try {
    const rows = db.prepare(`select key, value from ItemTable where key like '%${MODEL_KEY_SUFFIX}'`).all()
    return Array.isArray(rows) ? (rows as ModelRow[]) : []
  } catch {
    return undefined
  } finally {
    try {
      db.close()
    } catch {
      // 关闭失败不影响已经读到的数据。
    }
  }
}

/**
 * 把数据库连同 WAL 复制到临时目录，供被独占时读取。
 * @param file 原始数据库路径。
 * @returns 副本路径；复制失败时返回 undefined。
 */
function copyDatabase(file: string): string | undefined {
  try {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-trae-state-'))
    const target = join(dir, 'state.vscdb')
    copyFileSync(file, target)
    for (const suffix of ['-wal', '-shm']) {
      try {
        copyFileSync(`${file}${suffix}`, `${target}${suffix}`)
      } catch {
        // 缺少 WAL 副本时主库仍可读。
      }
    }
    return target
  } catch {
    return undefined
  }
}

/** 读取一个 User 目录里的模型清单。 */
async function readFromUserDir(userDir: string, userId?: string): Promise<CatalogEntry[]> {
  const file = join(userDir, 'globalStorage', 'state.vscdb')
  if (!existsSync(file)) return []
  const rows = await queryRows(file)
  if (rows !== undefined) return pickModelRows(rows, userId)
  const copy = copyDatabase(file)
  if (copy === undefined) return []
  try {
    const copied = await queryRows(copy)
    return copied === undefined ? [] : pickModelRows(copied, userId)
  } finally {
    rmSync(dirname(copy), { recursive: true, force: true })
  }
}

/** `readTraeModels` 的入参。 */
export interface TraeCacheOptions {
  /** 候选 Trae User 数据目录，按优先级排序。 */
  userDirs: readonly string[]
  /** 当前登录的 Trae 用户 id，用于在多份缓存里挑对的那份。 */
  userId?: string
}

/**
 * 读取本机 Trae 客户端缓存的模型清单。
 * @param options 候选目录与登录用户。
 * @returns 模型条目；没有任何可用缓存时返回空数组。
 */
export async function readTraeModels(options: TraeCacheOptions): Promise<CatalogEntry[]> {
  for (const userDir of options.userDirs) {
    if (typeof userDir !== 'string' || userDir === '') continue
    try {
      const entries = await readFromUserDir(userDir, options.userId)
      if (entries.length > 0) return entries
    } catch {
      // 单个目录失败时继续尝试下一个候选目录。
    }
  }
  return []
}

/** 模型目录缓存来源的依赖。 */
export interface TraeModelCacheOptions {
  /** 候选 Trae User 数据目录。 */
  userDirs: () => readonly string[]
  /** 当前登录的 Trae 用户 id。 */
  userId?: () => Promise<string | undefined>
}

/**
 * 惰性解析目录与登录用户的模型缓存读取器；失败一律当作没有缓存。
 */
export class TraeModelCache {
  private readonly userDirs: () => readonly string[]
  private readonly userId?: () => Promise<string | undefined>

  /**
   * @param options 目录与用户来源。
   */
  constructor(options: TraeModelCacheOptions) {
    this.userDirs = options.userDirs
    this.userId = options.userId
  }

  /**
   * @returns Trae 客户端缓存的模型条目。
   */
  async read(): Promise<CatalogEntry[]> {
    let userId: string | undefined
    try {
      userId = await this.userId?.()
    } catch {
      userId = undefined
    }
    return readTraeModels({ userDirs: this.userDirs(), userId })
  }
}
