/**
 * Trae 模型接入插件（宿主半）。
 *
 * 注册 `trae` provider 路由（调用本机已登录的 Trae 账号，消耗 Trae 积分），
 * 并为插件页面提供账号积分与模型摘要。凭据来自本机 Trae 桌面端会话，无需在
 * DSH 设置里粘贴任何 token。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { TraeAuth, appDirCandidates } from './auth.js'
import { TraeUpstream } from './upstream.js'
import { TraeCatalog } from './catalog.js'
import { TraeModelCache } from './trae-cache.js'
import { createTraeAdapter } from './adapter.js'
import { CreditStatus, trustedOrigin, type StatusDocument } from './status.js'

/** Cordis 插件名。 */
export const name = 'trae-provider'

/** provider 注册前必须存在的模型注册表。 */
export const inject = ['llm']

const STATUS_PATH = '/plugins/trae-provider/status'
const CATALOG_REFRESH_MS = 30 * 60 * 1000

/** 插件行可选配置。 */
export interface PluginConfig {
  /** Trae 的 User 数据目录，默认按平台探测。 */
  appDir?: string
  /** 覆盖聊天网关地址。 */
  baseUrl?: string
}

/** 模型注册表能力（只使用本插件需要的方法）。 */
interface LlmService {
  registerAdapter(providers: string[], adapter: unknown): () => void
}

/** Web 服务器能力。 */
interface WebServer {
  register(route: {
    kind: 'exact'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

/** 宿主上下文（只声明本插件使用的成员）。 */
interface HostContext {
  llm: LlmService
  logger?: {
    info(message: string): void
    warn(message: string): void
  }
  effect(callback: () => void | (() => void)): void
  inject(deps: string[], callback: (ctx: Context) => void): void
}

/** Web 服务器注入上下文。 */
interface WebServerContext {
  webServer: WebServer
  effect(callback: () => void | (() => void), label?: string): void
}

/**
 * 挂载 provider 与积分状态路由。
 * @param context 插件上下文。
 * @param [config] 插件行配置。
 */
export function apply(context: Context, config?: PluginConfig): void {
  const ctx = context as unknown as HostContext
  const settings = config ?? {}
  const auth = new TraeAuth({ appDir: settings.appDir })
  const upstream = new TraeUpstream(auth, { baseUrl: settings.baseUrl })
  const cache = new TraeModelCache({
    userDirs: () => appDirCandidates(settings.appDir),
    userId: async () => (await auth.current())?.userId,
  })
  const catalog = new TraeCatalog({ upstream, cache })
  const adapter = createTraeAdapter({ upstream, catalog })
  const status = new CreditStatus({
    auth,
    upstream,
    models: () => catalog.entries,
  })

  // registerAdapter 自身已绑定 fiber 生命周期，无需再包一层释放。
  ctx.llm.registerAdapter(['trae'], adapter)

  const refreshCatalog = (): Promise<void> =>
    catalog.refresh().catch((error: unknown) => {
      ctx.logger?.warn(
        `[trae-provider] 模型目录刷新失败（继续使用内置目录）：${error instanceof Error ? error.message : String(error)}`,
      )
    })

  void refreshCatalog()
  ctx.effect(() => {
    const timer = setInterval(() => {
      void refreshCatalog()
    }, CATALOG_REFRESH_MS)
    timer.unref?.()
    return () => clearInterval(timer)
  })

  ctx.logger?.info('[trae-provider] 已注册 trae provider；模型调用将消耗本机 Trae 账号积分')

  ctx.inject(['webServer'], (webContext: Context) => {
    const web = webContext as unknown as WebServerContext
    web.effect(() => {
      const dispose = web.webServer.register({
        kind: 'exact',
        path: STATUS_PATH,
        handler: async (req, res) => {
          const reply = (code: number, body: unknown): void => {
            const payload = JSON.stringify(body)
            res.writeHead(code, {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
              'Content-Length': Buffer.byteLength(payload),
            })
            res.end(payload)
          }

          if (req.method !== 'GET') {
            reply(405, { error: 'method not allowed' })
            return
          }
          if (!trustedOrigin(req)) {
            reply(403, { error: 'origin not trusted' })
            return
          }
          let force = false
          try {
            const url = new URL(req.url ?? '/', 'http://localhost')
            force = url.searchParams.get('refresh') === '1'
          } catch {
            force = false
          }
          try {
            const payload: StatusDocument = await status.read(force)
            reply(200, payload)
          } catch (error) {
            reply(500, { error: error instanceof Error ? error.message : String(error) })
          }
        },
      })
      return () => dispose()
    }, 'trae-provider: status route')
  })
}
