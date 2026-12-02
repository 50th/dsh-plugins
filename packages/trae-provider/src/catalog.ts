/**
 * 提供给 Harness 的 Trae 模型目录。
 *
 * IDE 网关的 `model_list` 只披露旧版聊天模型，当前代模型（Qwen / GLM /
 * DeepSeek V4 / Kimi / MiniMax / MiMo …）只接受按名调用、不会出现在列表里。
 * 因此目录以 Trae CN 桌面端自身缓存的模型清单为底，再叠加网关公布的模型，
 * 按 id 去重。
 *
 * 每个条目携带 Harness 需要的事实：显示名、模型真实上下文窗口，以及 Trae
 * 为该模型提供的推理档位（`light` / `high` / `extra_high`）。
 */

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
    description: '通义千问快速版 · 1M 上下文',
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
    id: 'deepseek-v4.1-flash',
    name: 'DeepSeek-V4.1-Flash',
    description: 'DeepSeek 快速版 · 1M 上下文',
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
    defaultEffort: 'extra_high',
  },
  {
    id: 'kimi-k3',
    name: 'Kimi-K3',
    description: '月之暗面 · 1M 上下文',
    contextWindow: 1_000_000,
    efforts: ALL_LEVELS,
    defaultEffort: 'extra_high',
  },
  {
    id: 'glm-5.3',
    name: 'GLM-5.3',
    description: '智谱旗舰 · 1M 上下文 · 三档思考',
    contextWindow: 1_000_000,
    efforts: ALL_LEVELS,
    defaultEffort: 'extra_high',
  },
  {
    id: 'glm-5.3-flash',
    name: 'GLM-5.3-Flash',
    description: '智谱快速版 · 1M 上下文',
    contextWindow: 1_000_000,
    efforts: ALL_LEVELS,
    defaultEffort: 'extra_high',
  },
  {
    id: 'glm-5.3-flashx',
    name: 'GLM-5.3-FlashX',
    description: '智谱极速版 · 1M 上下文',
    contextWindow: 1_000_000,
    efforts: ALL_LEVELS,
    defaultEffort: 'extra_high',
  },
  {
    id: 'Doubao-Seed-2.1-Pro',
    name: 'Seed-2.1-Pro',
    description: '豆包旗舰 · 1M 上下文',
    contextWindow: 1_000_000,
    efforts: FAST_LEVELS,
    defaultEffort: 'high',
  },
  {
    id: 'Doubao-Seed-2.1-Turbo',
    name: 'Seed-2.1-Turbo',
    description: '豆包快速版 · 256K 上下文',
    contextWindow: 256_000,
    efforts: FAST_LEVELS,
    defaultEffort: 'high',
  },
  {
    id: 'Doubao-Seed-Code',
    name: 'Seed-Code',
    description: '豆包代码模型 · 256K 上下文',
    contextWindow: 256_000,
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
    id: 'minimax-m3.1-flash',
    name: 'MiniMax-M3.1-Flash',
    description: 'MiniMax 快速旗舰 · 1M 上下文 · 三档思考',
    contextWindow: 1_000_000,
    efforts: ALL_LEVELS,
    defaultEffort: 'extra_high',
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
    description: '小米 MiMo 旗舰 · 981K 上下文',
    contextWindow: 981_504,
  },
  {
    id: 'mimo-v2.6-flash',
    name: 'MiMo-V2.6-Flash',
    description: '小米 MiMo 快速版 · 981K 上下文',
    contextWindow: 981_504,
  },
  {
    id: 'step-5-preview',
    name: 'Step-5-Preview',
    description: '阶跃星辰 Step-5 预览版 · 1M 上下文',
    contextWindow: 1_000_000,
    efforts: FAST_LEVELS,
    defaultEffort: 'high',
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

/**
 * 适配器与状态接口共享的可变目录。
 */
export class TraeCatalog {
  private readonly upstream: Pick<TraeUpstream, 'models'>
  /** 当前目录条目。 */
  entries: CatalogEntry[]
  /** 上次从网关合并的时间。 */
  refreshedAt: number

  /**
   * @param options 目录来源。
   */
  constructor(options: { upstream: Pick<TraeUpstream, 'models'> }) {
    this.upstream = options.upstream
    this.entries = FALLBACK_MODELS.map((entry) => ({ ...entry }))
    this.refreshedAt = 0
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
   * 把网关公布的模型合并进内置清单。
   * @param [signal] 调用方取消信号。
   * @returns 目录更新后完成。
   */
  async refresh(signal?: AbortSignal): Promise<void> {
    const discovered = await this.upstream.models(signal)
    const seen = new Set(this.entries.map((entry) => entry.id))
    const merged = [...this.entries]
    for (const model of discovered) {
      if (seen.has(model.id)) continue
      seen.add(model.id)
      merged.push({
        ...model,
        description: 'Trae 网关提供的旧版模型',
        contextWindow: DEFAULT_CONTEXT_WINDOW,
      })
    }
    this.entries = merged
    this.refreshedAt = Date.now()
  }
}
