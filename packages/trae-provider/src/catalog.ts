/**
 * 提供给 Harness 的 Trae 模型目录。
 *
 * 目录有三级来源，优先级从高到低：
 *
 * 1. **Trae 客户端缓存**（`trae-cache.ts`）：桌面端把当前账号可见的模型清单缓存在
 *    `globalStorage/state.vscdb`，这是与用户在 Trae 里看到的完全一致的一份，包含
 *    显示名、真实上下文窗口与推理档位。同一个模型族常并存多个变体（例如
 *    `deepseek-v4.1-flash` 与 `deepseek-v4.1-flash-1214`），只有这份清单能区分。
 * 2. **内置清单** `FALLBACK_MODELS`：本机没有 Trae 客户端或缓存不可读时的兜底，
 *    内容按 Trae 3.4.x 的目录人工对齐。
 * 3. **网关 `model_list`**：只披露旧版聊天模型，作为最后补齐。
 *
 * 三者按 id 去重合并，前一级给出的显示名与容量覆盖后一级。
 */

import type { TraeModelCache } from './trae-cache.js'
import type { TraeUpstream } from './upstream.js'

const ALL_LEVELS = ['light', 'high', 'extra_high']
const FAST_LEVELS = ['light', 'high']

/** 目录条目。 */
export interface CatalogEntry {
  id: string
  name: string
  description?: string
  contextWindow?: number
  maxTokens?: number
  efforts?: string[]
  defaultEffort?: string
}

/** `listModels` 返回的公开模型信息。 */
export interface CatalogModelInfo {
  provider: string
  id: string
  name: string
  description?: string
  inputModalities: string[]
}

/**
 * Trae CN 网关 `chat_v3` 接受的内置模型。
 *
 * 顺序有意为之：旗舰在前，然后是快速/代码变体，最后是兼容用的上一代模型。
 * 显示名与档位对齐 Trae 客户端缓存里的 `display_name` 与 `reasoning_effort_config`。
 */
export const FALLBACK_MODELS: CatalogEntry[] = [
  {
    id: 'qwen3.8-max',
    name: 'Qwen3.8-Max',
    description: '通义千问旗舰 · 1M 上下文 · 三档思考',
    contextWindow: 1_000_000,
    efforts: ALL_LEVELS,
    defaultEffort: 'high',
  },
  {
    id: 'qwen3.8-flash',
    name: 'Qwen3.8-Flash',
    description: '通义千问快速版 · 1M 上下文 · 三档思考',
    contextWindow: 1_000_000,
    efforts: ALL_LEVELS,
    defaultEffort: 'high',
  },
  {
    id: 'qwen4-max',
    name: 'Qwen4-Max',
    description: '通义千问新一代旗舰 · 1M 上下文 · 三档思考',
    contextWindow: 1_000_000,
    efforts: ALL_LEVELS,
    defaultEffort: 'high',
  },
  {
    id: 'DeepSeek-V4-Pro-Official',
    name: 'DeepSeek-V4-Pro',
    description: 'DeepSeek 旗舰 · 1M 上下文 · 三档思考',
    contextWindow: 1_000_000,
    efforts: ALL_LEVELS,
    defaultEffort: 'high',
  },
  {
    id: 'deepseek-v4.1-flash-1214',
    name: 'DeepSeek-V4.1-Flash-1214',
    description: 'DeepSeek 快速版 1214 构建 · 1M 上下文 · 三档思考',
    contextWindow: 1_000_000,
    efforts: ALL_LEVELS,
    defaultEffort: 'high',
  },
  {
    id: 'deepseek-v4.1-flash',
    name: 'DeepSeek-V4.1-Flash',
    description: 'DeepSeek 快速版 · 1M 上下文 · 三档思考',
    contextWindow: 1_000_000,
    efforts: ALL_LEVELS,
    defaultEffort: 'high',
  },
  {
    id: 'kimi-k3.1-pro',
    name: 'Kimi-K3.1-Pro',
    description: '月之暗面旗舰 · 1M 上下文 · 三档思考',
    contextWindow: 1_000_000,
    efforts: ALL_LEVELS,
    defaultEffort: 'high',
  },
  {
    id: 'kimi-k3.1-pro-highspeed',
    name: 'Kimi-K3.1-Pro-Highspeed',
    description: '月之暗面旗舰极速通道 · 1M 上下文 · 三档思考',
    contextWindow: 1_000_000,
    efforts: ALL_LEVELS,
    defaultEffort: 'high',
  },
  {
    id: 'kimi-k3',
    name: 'Kimi-K3',
    description: '月之暗面 · 1M 上下文 · 三档思考',
    contextWindow: 1_000_000,
    efforts: ALL_LEVELS,
    defaultEffort: 'high',
  },
  {
    id: 'glm-5.4',
    name: 'GLM-5.4',
    description: '智谱新一代旗舰 · 1M 上下文 · 三档思考',
    contextWindow: 1_000_000,
    efforts: ALL_LEVELS,
    defaultEffort: 'high',
  },
  {
    id: 'glm-5.3',
    name: 'GLM-5.3',
    description: '智谱旗舰 · 1M 上下文 · 三档思考',
    contextWindow: 1_000_000,
    efforts: ALL_LEVELS,
    defaultEffort: 'high',
  },
  {
    id: 'glm-5.3-flash',
    name: 'GLM-5.3-Flash',
    description: '智谱快速版 · 1M 上下文 · 三档思考',
    contextWindow: 1_000_000,
    efforts: ALL_LEVELS,
    defaultEffort: 'high',
  },
  {
    id: 'glm-5.3-flashx',
    name: 'GLM-5.3-FlashX',
    description: '智谱极速版 · 1M 上下文 · 三档思考',
    contextWindow: 1_000_000,
    efforts: ALL_LEVELS,
    defaultEffort: 'high',
  },
  {
    id: 'minimax-m4',
    name: 'MiniMax-M4',
    description: 'MiniMax 新一代旗舰 · 1M 上下文 · 三档思考',
    contextWindow: 1_000_000,
    efforts: ALL_LEVELS,
    defaultEffort: 'extra_high',
  },
  {
    id: 'minimax-m4-highspeed',
    name: 'MiniMax-M4-Highspeed',
    description: 'MiniMax 新一代极速版 · 1M 上下文 · 三档思考',
    contextWindow: 1_000_000,
    efforts: ALL_LEVELS,
    defaultEffort: 'extra_high',
  },
  {
    id: 'minimax-m3.1-flash',
    name: 'MiniMax-M3.1-Flash',
    description: 'MiniMax 快速旗舰 · 1M 上下文 · 三档思考',
    contextWindow: 1_000_000,
    efforts: ALL_LEVELS,
    defaultEffort: 'high',
  },
  {
    id: 'minimax-m3',
    name: 'MiniMax-M3',
    description: 'MiniMax 旗舰 · 1M 上下文',
    contextWindow: 1_000_000,
  },
  {
    id: 'mimo-v2.6-pro',
    name: 'MiMo-V2.6-Pro',
    description: '小米 MiMo 旗舰 · 1M 上下文',
    contextWindow: 1_000_000,
  },
  {
    id: 'mimo-v2.6-flash',
    name: 'MiMo-V2.6-Flash',
    description: '小米 MiMo 快速版 · 1M 上下文',
    contextWindow: 1_000_000,
  },
  {
    id: 'step-5-preview',
    name: 'Step-5',
    description: '阶跃星辰 Step-5 预览版 · 1M 上下文 · 两档思考',
    contextWindow: 1_000_000,
    efforts: FAST_LEVELS,
    defaultEffort: 'high',
  },
  {
    id: 'doubao-seed-2.2-turbo',
    name: 'Seed-2.2-Turbo',
    description: '豆包新一代快速版 · 256K 上下文 · 两档思考',
    contextWindow: 256_000,
    efforts: FAST_LEVELS,
    defaultEffort: 'high',
  },
  {
    id: 'Doubao-Seed-2.1-Turbo',
    name: 'Seed-2.1-Turbo',
    description: '豆包快速版 · 256K 上下文 · 两档思考',
    contextWindow: 256_000,
    efforts: FAST_LEVELS,
    defaultEffort: 'high',
  },
  {
    id: 'Doubao-Seed-Code',
    name: 'Seed-Code',
    description: '豆包代码模型 · 256K 上下文 · 两档思考',
    contextWindow: 256_000,
    efforts: FAST_LEVELS,
    defaultEffort: 'high',
  },
  {
    id: 'Kuka-T',
    name: 'Coze-2.2-Turbo',
    description: '扣子 Coze 模型 · 1M 上下文',
    contextWindow: 1_000_000,
  },
  {
    id: 'Doubao-Seed-2.1-Pro',
    name: 'Seed-2.1-Pro',
    description: '豆包旗舰 · 1M 上下文 · 两档思考',
    contextWindow: 1_000_000,
    efforts: FAST_LEVELS,
    defaultEffort: 'high',
  },
  {
    id: 'Doubao-Seed-Evolving',
    name: 'Seed-Evolving',
    description: '豆包演进模型 · 1M 上下文',
    contextWindow: 1_000_000,
  },
  {
    id: 'kimi-k2.7-code',
    name: 'Kimi-K2.7-Code',
    description: 'Kimi 代码模型 · 116K 上下文',
    contextWindow: 116_000,
  },
  {
    id: 'qwen-3.7-plus',
    name: 'Qwen3.7-Plus',
    description: '通义千问 3.7 · 200K 上下文',
    contextWindow: 200_000,
  },
  {
    id: 'Doubao-Seed-2.0-Code',
    name: 'Doubao-Seed-2.0-Code',
    description: '豆包上一代代码模型 · 184K 上下文',
    contextWindow: 184_000,
  },
  {
    id: 'glm-5.1',
    name: 'GLM-5.1',
    description: '智谱上一代旗舰 · 200K 上下文',
    contextWindow: 200_000,
  },
  {
    id: 'glm-5v-turbo',
    name: 'GLM-5V-Turbo',
    description: '智谱视觉快速版 · 200K 上下文',
    contextWindow: 200_000,
  },
  {
    id: 'glm-5',
    name: 'GLM-5',
    description: '智谱 GLM-5 · 200K 上下文',
    contextWindow: 200_000,
  },
  {
    id: 'DeepSeek-V4-Flash',
    name: 'DeepSeek-V4-Flash',
    description: 'DeepSeek V4 快速版 · 200K 上下文',
    contextWindow: 200_000,
  },
  {
    id: 'kimi-k2.6',
    name: 'Kimi-K2.6',
    description: '月之暗面上一代 · 200K 上下文',
    contextWindow: 200_000,
  },
  {
    id: 'kimi-k2.5',
    name: 'Kimi-K2.5',
    description: '月之暗面经典 · 200K 上下文',
    contextWindow: 200_000,
  },
  {
    id: 'minimax-m2.7',
    name: 'MiniMax-M2.7',
    description: 'MiniMax 上一代 · 200K 上下文',
    contextWindow: 200_000,
  },
  {
    id: 'qwen-3.6-plus',
    name: 'Qwen3.6-Plus',
    description: '通义千问 3.6 · 200K 上下文',
    contextWindow: 200_000,
  },
  {
    id: 'qwen-3.5',
    name: 'Qwen3.5-Plus',
    description: '通义千问 3.5 · 200K 上下文',
    contextWindow: 200_000,
  },
]

const DEFAULT_CONTEXT_WINDOW = 200_000
const MAX_CONTEXT_WINDOW = 200_000
const MAX_OUTPUT_TOKENS = 8_192

/** 网关发现项的描述，与内置/缓存条目区分开。 */
const DISCOVERED_DESCRIPTION = 'Trae 网关提供的旧版模型'

/**
 * 用更高优先级的来源覆盖条目的可见事实。
 *
 * 描述是人工撰写的中文说明，来源里通常没有，因此缺失时保留原有描述。
 * @param base 低优先级条目。
 * @param override 高优先级条目。
 * @returns 合并后的条目。
 */
function overrideEntry(base: CatalogEntry, override: CatalogEntry): CatalogEntry {
  return {
    ...base,
    id: override.id,
    name: override.name,
    ...(override.description === undefined ? {} : { description: override.description }),
    ...(override.contextWindow === undefined ? {} : { contextWindow: override.contextWindow }),
    ...(override.maxTokens === undefined ? {} : { maxTokens: override.maxTokens }),
    ...(override.efforts === undefined ? {} : { efforts: override.efforts }),
    ...(override.defaultEffort === undefined ? {} : { defaultEffort: override.defaultEffort }),
  }
}

/**
 * 合并三级目录来源。
 * @param cached Trae 客户端缓存条目（最高优先级）。
 * @param discovered 网关 `model_list` 条目（最低优先级）。
 * @returns 按 id 去重后的目录，顺序沿用内置清单。
 */
export function mergeCatalog(
  cached: readonly CatalogEntry[],
  discovered: readonly { id: string; name: string }[],
): CatalogEntry[] {
  const merged = new Map<string, CatalogEntry>()
  for (const entry of FALLBACK_MODELS) merged.set(entry.id, { ...entry })

  for (const entry of cached) {
    const base = merged.get(entry.id)
    merged.set(entry.id, base === undefined ? { ...entry } : overrideEntry(base, entry))
  }

  for (const entry of discovered) {
    if (merged.has(entry.id)) continue
    merged.set(entry.id, {
      id: entry.id,
      name: entry.name,
      description: DISCOVERED_DESCRIPTION,
      contextWindow: DEFAULT_CONTEXT_WINDOW,
    })
  }

  return [...merged.values()]
}

/** `TraeCatalog` 的依赖。 */
export interface TraeCatalogOptions {
  upstream: Pick<TraeUpstream, 'models'>
  /** Trae 客户端缓存的模型清单；缺省时只用内置清单。 */
  cache?: Pick<TraeModelCache, 'read'>
}

/**
 * 适配器与状态接口共享的可变目录。
 */
export class TraeCatalog {
  private readonly upstream: Pick<TraeUpstream, 'models'>
  private readonly cache?: Pick<TraeModelCache, 'read'>
  /** 当前目录条目。 */
  entries: CatalogEntry[]
  /** 上次从缓存/网关合并的时间。 */
  refreshedAt: number
  /** 最近一次成功读到缓存条目的时间；0 表示从未读到。 */
  cacheReadAt: number

  /**
   * @param options 目录来源。
   */
  constructor(options: TraeCatalogOptions) {
    this.upstream = options.upstream
    this.cache = options.cache
    this.entries = FALLBACK_MODELS.map((entry) => ({ ...entry }))
    this.refreshedAt = 0
    this.cacheReadAt = 0
  }

  /**
   * 供 `llm.listModels` 使用的模型元数据。
   * @returns 每个模型 id 一条。
   */
  list(): CatalogModelInfo[] {
    return this.entries.map((entry) => ({
      provider: 'trae',
      id: entry.id,
      name: entry.name,
      ...(entry.description === undefined ? {} : { description: entry.description }),
      inputModalities: ['text'],
    }))
  }

  /**
   * 按精确模型 id 查找完整的内置事实，包含推理档位。
   * @param id 模型 id。
   * @returns 已知条目。
   */
  find(id: string): CatalogEntry | undefined {
    return this.entries.find((entry) => entry.id === id)
  }

  /**
   * 按精确模型 id 返回静态容量。
   * @param id 模型 id。
   * @returns 容量。
   */
  capacity(id: string): { contextWindow: number; maxTokens: number } {
    const known = this.find(id)
    return {
      // 网关拒绝超过约 256K token 的提示（错误 4026），因此对外公布 200K：
      // Harness 会及时压缩，而不是让请求在上游溢出。
      contextWindow: Math.min(known?.contextWindow ?? DEFAULT_CONTEXT_WINDOW, MAX_CONTEXT_WINDOW),
      maxTokens: known?.maxTokens ?? MAX_OUTPUT_TOKENS,
    }
  }

  /**
   * 读取 Trae 客户端缓存；失败时保持现有目录不变。
   * @returns 本次读到的缓存条目数。
   */
  private async readCache(): Promise<readonly CatalogEntry[]> {
    if (this.cache === undefined) return []
    try {
      const cached = await this.cache.read()
      if (cached.length > 0) {
        this.cacheReadAt = Date.now()
        this.entries = mergeCatalog(cached, [])
      }
      return cached
    } catch {
      // 缓存只是增强来源，读不到就继续用内置清单。
      return []
    }
  }

  /**
   * 合并客户端缓存与网关公布的模型。
   *
   * 缓存读取失败不影响刷新：目录退回内置清单。网关失败时仍然先把缓存结果写入
   * 目录，再把错误抛给调用方记录警告。
   * @param [signal] 调用方取消信号。
   * @returns 目录更新后完成。
   */
  async refresh(signal?: AbortSignal): Promise<void> {
    const cached = await this.readCache()
    let discovered: Array<{ id: string; name: string }>
    try {
      discovered = await this.upstream.models(signal)
    } catch (error) {
      // 缓存已经写入，这里只负责把网关失败报告给调用方。
      this.refreshedAt = Date.now()
      throw error
    }
    this.entries = mergeCatalog(cached, discovered)
    this.refreshedAt = Date.now()
  }
}
