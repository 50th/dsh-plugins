import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { buildBody } from '../src/adapter.ts'
import { TraeAuth, deviceHeaders } from '../src/auth.ts'
import { apply } from '../src/index.ts'
import { CreditStatus, summarizeCredits } from '../src/status.ts'

type Handler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>

interface StatusBody {
  signedIn?: boolean
  models?: number
  modelList?: Array<{ id: string; name: string }>
  error?: string
}

function makeReq(
  method: string,
  url: string,
  headers: Record<string, string> = {},
): IncomingMessage {
  return {
    method,
    url,
    headers,
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      return
    },
  } as unknown as IncomingMessage
}

function makeRes(): { res: ServerResponse; result: { status: number; body: StatusBody } } {
  const result = { status: 0, body: {} as StatusBody }
  const res = {
    writeHead(status: number) {
      result.status = status
    },
    end(payload: string) {
      result.body = JSON.parse(payload) as StatusBody
    },
  } as unknown as ServerResponse
  return { res, result }
}

test('trae-provider host half', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'trae-provider-'))
  const previousAppData = process.env.APPDATA
  const previousXdg = process.env.XDG_CONFIG_HOME
  // 把默认 Trae 目录指向空目录，避免测试读取本机真实登录态或访问网络。
  process.env.APPDATA = home
  process.env.XDG_CONFIG_HOME = home
  try {
    let handler: Handler | undefined
    let routePath = ''
    const disposers: Array<() => void> = []
    const registered: Array<{ providers: string[]; adapter: Record<string, unknown> }> = []
    const warnings: string[] = []

    const ctx = {
      llm: {
        listProviders: () => [],
        listModels: async () => [],
        registerAdapter(providers: string[], adapter: Record<string, unknown>) {
          registered.push({ providers, adapter })
          return () => {}
        },
      },
      logger: {
        info() {},
        warn(message: string) {
          warnings.push(message)
        },
      },
      get: () => undefined,
      effect: (callback: () => void | (() => void)) => {
        const dispose = callback()
        if (typeof dispose === 'function') disposers.push(dispose)
      },
      inject: (_deps: string[], callback: (webCtx: unknown) => void) => {
        callback({
          effect: (callback2: () => void | (() => void)) => {
            const dispose = callback2()
            if (typeof dispose === 'function') disposers.push(dispose)
          },
          webServer: {
            register(route: { path: string; handler: Handler }) {
              routePath = route.path
              handler = route.handler
              return () => {}
            },
          },
        })
      },
    }

    apply(ctx as unknown as Context, { appDir: path.join(home, 'missing') })
    // 目录刷新是后台任务，等待其失败并落到警告。
    await new Promise((resolve) => setTimeout(resolve, 50))

    assert.equal(routePath, '/plugins/trae-provider/status')
    assert.ok(handler, 'webServer handler registered')
    assert.equal(registered.length, 1)
    assert.deepEqual(registered[0]?.providers, ['trae'])

    const adapter = registered[0]!.adapter as {
      providerInfo(provider: string): { id: string; name: string }
      listModels(): Promise<Array<{ provider: string; id: string }>>
      resolveModel(provider: string, model: string): Promise<{
        context?: { contextWindow: number }
        reasoning?: { efforts: Array<{ id: string }>; defaultEffort?: string }
      }>
    }
    assert.deepEqual(adapter.providerInfo('trae'), { id: 'trae', name: 'Trae' })
    const models = await adapter.listModels()
    assert.ok(models.length >= 30)
    assert.equal(models[0]?.provider, 'trae')
    const resolved = await adapter.resolveModel('trae', 'qwen3.8-max')
    assert.equal(resolved.context?.contextWindow, 200_000)
    assert.equal(resolved.reasoning?.efforts.length, 3)
    assert.equal(resolved.reasoning?.defaultEffort, 'high')

    // 请求体转换：系统提示合并、工具参数序列化为字符串、推理档位透传。
    const body = buildBody({
      model: 'qwen3.8-max',
      system: '系统提示',
      messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
      tools: [{ name: 'read', description: '读取', parameters: { type: 'object', properties: {} } }],
      reasoningEffort: 'extra_high',
    })
    assert.equal(body.model, 'qwen3.8-max')
    assert.equal(body.reasoning_effort, 'extra_high')
    assert.equal(body.tool_choice, 'auto')
    const tools = body.tools as Array<{ function: { parameters: unknown } }>
    assert.equal(typeof tools[0]?.function.parameters, 'string')

    // 积分摘要归一化。
    const summary = summarizeCredits({
      usage_summary: { total_amount: 1000, consumed_amount: 250 },
      user_entitlement_pack_list: [{ display_desc: '月度包', quota: { credits_limit: 1000 }, usage: { consumed_amount: 250 } }],
    })
    assert.equal(summary.total, 1000)
    assert.equal(summary.consumed, 250)
    assert.equal(summary.remaining, 750)
    assert.equal(summary.consumedToday, 0, '未传基线时当天用量为 0')
    assert.equal(summary.packs[0]?.name, '月度包')

    // 当天使用 = 累计已用 - 当天首次读取基线；不会为负。
    const withBaseline = summarizeCredits(
      { usage_summary: { total_amount: 1000, consumed_amount: 280 } },
      250,
    )
    assert.equal(withBaseline.consumedToday, 30)
    const belowBaseline = summarizeCredits(
      { usage_summary: { total_amount: 1000, consumed_amount: 240 } },
      250,
    )
    assert.equal(belowBaseline.consumedToday, 0, '累计低于基线时当天用量不为负')

    const call = async (method: string, url: string, headers?: Record<string, string>) => {
      const { res, result } = makeRes()
      await handler!(makeReq(method, url, headers), res)
      return result
    }

    const notAllowed = await call('POST', '/plugins/trae-provider/status')
    assert.equal(notAllowed.status, 405)

    const denied = await call('GET', '/plugins/trae-provider/status', { origin: 'http://evil.example' })
    assert.equal(denied.status, 403)

    // 本机回环来源的浏览器跨站/同站请求同样拒绝；无 sec-fetch-site 的本机工具放行。
    const crossSite = await call('GET', '/plugins/trae-provider/status', {
      origin: 'http://localhost:9999',
      host: '127.0.0.1:3000',
      'sec-fetch-site': 'cross-site',
    })
    assert.equal(crossSite.status, 403)
    const sameSite = await call('GET', '/plugins/trae-provider/status', {
      origin: 'http://localhost:9999',
      host: '127.0.0.1:3000',
      'sec-fetch-site': 'same-site',
    })
    assert.equal(sameSite.status, 403)
    const localTool = await call('GET', '/plugins/trae-provider/status', {
      origin: 'http://localhost:9999',
      host: '127.0.0.1:3000',
    })
    assert.equal(localTool.status, 200)

    const signedOut = await call('GET', '/plugins/trae-provider/status')
    assert.equal(signedOut.status, 200)
    assert.equal(signedOut.body.signedIn, false)
    assert.ok(Array.isArray(signedOut.body.modelList), '状态文档应携带模型清单')
    assert.ok((signedOut.body.modelList?.length ?? 0) >= 30, '内置模型目录应在未登录时同样可见')
    assert.equal(signedOut.body.models, signedOut.body.modelList?.length)
    assert.ok(warnings.length >= 1, '目录刷新失败应记录警告');

    for (const dispose of disposers) dispose()
  } finally {
    if (previousAppData === undefined) delete process.env.APPDATA
    else process.env.APPDATA = previousAppData
    if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = previousXdg
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('TRAE_APP_DIR points TraeAuth at a custom user-data directory', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'trae-appdir-'))
  const previous = process.env.TRAE_APP_DIR
  process.env.TRAE_APP_DIR = path.join(home, 'Trae CN')
  try {
    const userDir = path.join(home, 'Trae CN', 'User')
    await fs.mkdir(path.join(userDir, 'globalStorage'), { recursive: true })
    const session = { token: 'tok', expiredAt: new Date(Date.now() + 3_600_000).toISOString() }
    await fs.writeFile(
      path.join(userDir, 'globalStorage', 'storage.json'),
      JSON.stringify({ 'iCubeAuthInfo://icube.cloudide': JSON.stringify(session) }),
    )
    const auth = new TraeAuth()
    assert.equal((await auth.current())?.token, 'tok')
  } finally {
    if (previous === undefined) delete process.env.TRAE_APP_DIR
    else process.env.TRAE_APP_DIR = previous
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('登录态发现客户端注册的 16 位设备 id，并用于请求头', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'trae-device-'))
  const previous = process.env.TRAE_APP_DIR
  process.env.TRAE_APP_DIR = path.join(home, 'Trae CN')
  try {
    const userDir = path.join(home, 'Trae CN', 'User')
    await fs.mkdir(path.join(userDir, 'globalStorage'), { recursive: true })
    const session = { token: 'tok', expiredAt: new Date(Date.now() + 3_600_000).toISOString() }
    await fs.writeFile(
      path.join(userDir, 'globalStorage', 'storage.json'),
      JSON.stringify({
        'iCubeAuthInfo://icube.cloudide': JSON.stringify(session),
        'iCubeAuthInfo://icube-dc:1234567890123456': 'ciphertext',
        'telemetry.machineId': 'machine-1',
      }),
    )
    const auth = new TraeAuth()
    const found = await auth.current()
    assert.equal(found?.deviceId, '1234567890123456')
    assert.deepEqual(deviceHeaders(found), { machineId: 'machine-1', deviceId: '1234567890123456' })
  } finally {
    if (previous === undefined) delete process.env.TRAE_APP_DIR
    else process.env.TRAE_APP_DIR = previous
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('credit failures are cached and forced refresh is throttled', async () => {
  let calls = 0
  const auth = {
    async current() {
      return { token: 'tok', account: { username: 'tester' } }
    },
    async ensureFresh() {
      return { token: 'tok' }
    },
    invalidate() {},
  }
  const upstream = {
    async entitlement() {
      calls += 1
      throw new Error('boom')
    },
  }
  const status = new CreditStatus({
    auth: auth as unknown as TraeAuth,
    upstream: upstream as unknown as import('../src/upstream.ts').TraeUpstream,
    models: () => [],
  })

  const first = await status.read(true)
  assert.equal(calls, 1)
  assert.equal(first.error, 'boom')

  const cached = await status.read()
  assert.equal(calls, 1, '失败结果应进入缓存')
  assert.equal(cached.error, 'boom')

  const throttled = await status.read(true)
  assert.equal(calls, 1, '5 秒内的强制刷新应被降级为缓存读取')
  assert.equal(throttled.error, 'boom')
})

test('consumedToday tracks usage since the first read of the day', async () => {
  let consumed = 100
  const auth = {
    async current() {
      return { token: 'tok', account: { username: 'tester' } }
    },
    async ensureFresh() {
      return { token: 'tok' }
    },
    invalidate() {},
  }
  const upstream = {
    async entitlement() {
      return { usage_summary: { total_amount: 1000, consumed_amount: consumed } }
    },
  }
  const status = new CreditStatus({
    auth: auth as unknown as TraeAuth,
    upstream: upstream as unknown as import('../src/upstream.ts').TraeUpstream,
    models: () => [],
  })

  // 用可控时钟绕过 60s 缓存与 5s 强制刷新限频。
  let now = Date.now()
  const realNow = Date.now
  Date.now = () => now
  try {
    const first = await status.read(true)
    assert.equal((first.credits as { consumedToday?: number })?.consumedToday, 0, '当天首次读取基线，用量为 0')

    consumed = 137
    now += 10_000
    const second = await status.read(true)
    const credits = second.credits as { consumedToday?: number; consumed?: number }
    assert.equal(credits.consumed, 137)
    assert.equal(credits.consumedToday, 37, '当天使用 = 累计已用 - 当天基线')
  } finally {
    Date.now = realNow
  }
})
