import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import test from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { apply, extractTurns } from '../src/index.ts'

type Handler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>

function makeReq(
  method: string,
  url: string,
  headers: Record<string, string> = {},
): IncomingMessage {
  // 真实 HTTP 请求总带 Host；本机回环来源校验依赖该头。
  const merged = 'host' in headers ? headers : { host: '127.0.0.1:3000', ...headers }
  return {
    method,
    url,
    headers: merged,
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      // GET 接口不读取请求体
    },
  } as unknown as IncomingMessage
}

function makeRes(): {
  res: ServerResponse
  result: { status: number; body: any; headers: Record<string, unknown> }
} {
  const result = { status: 0, body: {} as any, headers: {} as Record<string, unknown> }
  const res = {
    writeHead(status: number, responseHeaders?: Record<string, unknown>) {
      result.status = status
      if (responseHeaders !== undefined) result.headers = responseHeaders
    },
    end(payload?: string) {
      if (payload === undefined) {
        result.body = undefined
        return
      }
      result.body = JSON.parse(payload)
    },
  } as unknown as ServerResponse
  return { res, result }
}

test('extractTurns groups real user inputs by turn', () => {
  const events = [
    // 没有 turn/start 的用户消息不应被收集
    { type: 'user/message', seq: 1, time: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '孤立消息' }] } },
    { type: 'turn/start', seq: 10, time: 100, data: { turn: 1 } },
    {
      type: 'user/message',
      seq: 11,
      time: 110,
      data: {
        source: { kind: 'user' },
        content: [
          { type: 'text', text: '第一轮输入' },
          { type: 'image' },
          { type: 'file' },
        ],
      },
    },
    // 注入上下文不是用户输入
    { type: 'user/message', seq: 12, time: 120, data: { source: { kind: 'context' }, content: [{ type: 'text', text: '注入上下文' }] } },
    { type: 'turn/end', seq: 13, time: 130, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', seq: 20, time: 200, data: { turn: 2 } },
    { type: 'user/message', seq: 21, time: 210, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第二轮第一段' }] } },
    { type: 'user/message', seq: 22, time: 220, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '转向补充' }] } },
    { type: 'user/message', seq: 23, time: 230, data: { source: { kind: 'user' }, content: [{ type: 'image' }] } },
    { type: 'turn/start', seq: 30, time: 300, data: { turn: 3 } },
    { type: 'turn/end', seq: 31, time: 310, data: { turn: 3, reason: { kind: 'completed' } } },
    // 非法事件应被忽略
    null,
    { type: 'turn/start', seq: 40, data: { turn: -1 } },
  ]

  assert.deepEqual(extractTurns(events), [
    {
      turn: 1,
      seq: 10,
      inputs: [{ seq: 11, time: 110, text: '第一轮输入', images: 1, files: 1 }],
    },
    {
      turn: 2,
      seq: 20,
      inputs: [
        { seq: 21, time: 210, text: '第二轮第一段', images: 0, files: 0 },
        { seq: 22, time: 220, text: '转向补充', images: 0, files: 0 },
        { seq: 23, time: 230, text: '', images: 1, files: 0 },
      ],
    },
  ])
})

test('session-inputs host half serves turns through a protected read-only API', async () => {
  const events = [
    { type: 'turn/start', seq: 10, time: 100, data: { turn: 1 } },
    { type: 'user/message', seq: 11, time: 110, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] } },
    { type: 'turn/start', seq: 20, time: 200, data: { turn: 2 } },
    { type: 'user/message', seq: 21, time: 210, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } },
  ]
  const opened: Array<{ id: string; access: string }> = []
  let closed = 0
  let behavior: 'ok' | 'missing' | 'read-fail' = 'ok'
  const persistence = {
    async open(id: string, access: string) {
      opened.push({ id, access })
      if (behavior === 'missing') {
        const error = new Error('missing')
        error.name = 'SessionPersistenceNotFoundError'
        throw error
      }
      return {
        async read() {
          if (behavior === 'read-fail') throw new Error('disk broken')
          return { events }
        },
        async close() {
          closed += 1
        },
      }
    },
  }

  let handler: Handler | undefined
  const warnings: string[] = []
  const ctx = {
    sessionPersistence: persistence,
    logger: { info() {}, warn: (message: string) => { warnings.push(message) } },
    inject: (_deps: string[], callback: (webCtx: unknown) => void) => {
      callback({
        effect: (factory: () => (() => void) | void) => {
          factory()
        },
        webServer: {
          register: (route: { path: string; handler: Handler }) => {
            assert.equal(route.path, '/plugins/session-inputs')
            handler = route.handler
            return () => {}
          },
        },
      })
    },
  }

  apply(ctx as unknown as Context)
  assert.ok(handler, 'webServer handler registered')

  const call = async (method: string, url: string, headers?: Record<string, string>) => {
    assert.ok(handler)
    const { res, result } = makeRes()
    await handler(makeReq(method, url, headers), res)
    return result
  }

  const ok = await call('GET', '/plugins/session-inputs/turns?sessionId=sess-1')
  assert.equal(ok.status, 200)
  assert.equal(ok.body.sessionId, 'sess-1')
  assert.equal(ok.body.turns.length, 2)
  assert.equal(ok.body.turns[0].inputs[0].text, '你好')
  assert.deepEqual(opened, [{ id: 'sess-1', access: 'read' }])
  assert.equal(closed, 1)

  // 来源校验：同源与桌面壳来源放行，浏览器跨站/同站跨端口拒绝
  const sameOrigin = await call('GET', '/plugins/session-inputs/turns?sessionId=sess-1', {
    origin: 'http://127.0.0.1:3000',
    host: '127.0.0.1:3000',
  })
  assert.equal(sameOrigin.status, 200)
  const appOrigin = await call('GET', '/plugins/session-inputs/turns?sessionId=sess-1', {
    origin: 'dsh-app://session-inputs',
  })
  assert.equal(appOrigin.status, 200)
  const crossSite = await call('GET', '/plugins/session-inputs/turns?sessionId=sess-1', {
    origin: 'http://localhost:9999',
    host: '127.0.0.1:3000',
    'sec-fetch-site': 'cross-site',
  })
  assert.equal(crossSite.status, 403)
  const sameSite = await call('GET', '/plugins/session-inputs/turns?sessionId=sess-1', {
    origin: 'http://localhost:9999',
    host: '127.0.0.1:3000',
    'sec-fetch-site': 'same-site',
  })
  assert.equal(sameSite.status, 403)
  // 缺少 Origin 时依赖 Host 与 Fetch Metadata：非回环 Host 或浏览器跨站一律拒绝。
  const remoteHost = await call('GET', '/plugins/session-inputs/turns?sessionId=sess-1', {
    host: 'evil.example:3000',
  })
  assert.equal(remoteHost.status, 403)
  const metadataCrossSite = await call('GET', '/plugins/session-inputs/turns?sessionId=sess-1', {
    host: '127.0.0.1:3000',
    'sec-fetch-site': 'cross-site',
  })
  assert.equal(metadataCrossSite.status, 403)

  const countBefore = opened.length
  const traversal = await call('GET', '/plugins/session-inputs/turns?sessionId=..')
  assert.equal(traversal.status, 400)
  const encodedTraversal = await call('GET', '/plugins/session-inputs/turns?sessionId=..%2Foutside')
  assert.equal(encodedTraversal.status, 400)
  const missingId = await call('GET', '/plugins/session-inputs/turns')
  assert.equal(missingId.status, 400)
  assert.equal(opened.length, countBefore, '非法 id 不应打开会话')

  const wrongMethod = await call('POST', '/plugins/session-inputs/turns?sessionId=sess-1')
  assert.equal(wrongMethod.status, 405)
  const unknownPath = await call('GET', '/plugins/session-inputs/unknown')
  assert.equal(unknownPath.status, 404)

  behavior = 'missing'
  const missing = await call('GET', '/plugins/session-inputs/turns?sessionId=missing')
  assert.equal(missing.status, 404)
  assert.equal(closed, 3, '成功读取后句柄已释放，缺失会话不创建句柄')

  behavior = 'read-fail'
  const broken = await call('GET', '/plugins/session-inputs/turns?sessionId=sess-1')
  assert.equal(broken.status, 500)
  assert.equal(broken.body.error, 'internal error')
  assert.ok(!JSON.stringify(broken.body).includes('disk broken'), '内部错误信息不应透传给前端')
  assert.ok(warnings.some((message) => message.includes('disk broken')), '内部错误写入宿主日志')
  assert.equal(closed, 4, '读取失败也必须释放句柄')
})

test('extractTurns reuses an existing turn on repeated turn/start', () => {
  const events = [
    { type: 'turn/start', seq: 10, time: 100, data: { turn: 1 } },
    { type: 'user/message', seq: 11, time: 110, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第一次' }] } },
    // 重试/重复的轮次开始不应新增轮次，后续输入继续追加到该轮
    { type: 'turn/start', seq: 12, time: 120, data: { turn: 1 } },
    { type: 'user/message', seq: 13, time: 130, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '重试补充' }] } },
    { type: 'turn/start', seq: 20, time: 200, data: { turn: 2 } },
    { type: 'user/message', seq: 21, time: 210, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第二轮' }] } },
  ]

  assert.deepEqual(extractTurns(events), [
    {
      turn: 1,
      seq: 10,
      inputs: [
        { seq: 11, time: 110, text: '第一次', images: 0, files: 0 },
        { seq: 13, time: 130, text: '重试补充', images: 0, files: 0 },
      ],
    },
    {
      turn: 2,
      seq: 20,
      inputs: [{ seq: 21, time: 210, text: '第二轮', images: 0, files: 0 }],
    },
  ])
})

test('session-inputs host half reuses cached turns and supports conditional requests', async () => {
  // 活跃但尚未落盘的会话无法被 stat 观察：应回退到只读打开，而不是误报 404。
  const events = [
    { type: 'turn/start', seq: 10, time: 100, data: { turn: 1 } },
    { type: 'user/message', seq: 11, time: 110, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] } },
  ]
  let revision = 'rev-1'
  let opens = 0
  let closes = 0
  const persistence = {
    async stat(id: string) {
      if (id === 'pending') return undefined
      return { revision }
    },
    async open(id: string) {
      if (id === 'missing') {
        const error = new Error('missing')
        error.name = 'SessionPersistenceNotFoundError'
        throw error
      }
      opens += 1
      return {
        async read() {
          return { events }
        },
        async close() {
          closes += 1
        },
      }
    },
  }
  let handler: Handler | undefined
  const ctx = {
    sessionPersistence: persistence,
    logger: { info() {}, warn() {} },
    inject: (_deps: string[], callback: (webCtx: unknown) => void) => {
      callback({
        effect: (factory: () => (() => void) | void) => {
          factory()
        },
        webServer: {
          register: (route: { path: string; handler: Handler }) => {
            assert.equal(route.path, '/plugins/session-inputs')
            handler = route.handler
            return () => {}
          },
        },
      })
    },
  }
  apply(ctx as unknown as Context)
  assert.ok(handler, 'webServer handler registered')
  const call = async (method: string, url: string, headers?: Record<string, string>) => {
    assert.ok(handler)
    const { res, result } = makeRes()
    await handler(makeReq(method, url, headers), res)
    return result
  }

  const first = await call('GET', '/plugins/session-inputs/turns?sessionId=sess-1')
  assert.equal(first.status, 200)
  assert.equal(typeof first.headers.ETag, 'string')
  assert.equal(opens, 1)

  // revision 未变化：命中缓存，不再打开句柄。
  const second = await call('GET', '/plugins/session-inputs/turns?sessionId=sess-1')
  assert.equal(second.status, 200)
  assert.equal(second.headers.ETag, first.headers.ETag)
  assert.equal(opens, 1)
  assert.equal(closes, 1)

  // 条件请求命中：304 且不读取日志。
  const conditional = await call('GET', '/plugins/session-inputs/turns?sessionId=sess-1', {
    'if-none-match': String(first.headers.ETag),
  })
  assert.equal(conditional.status, 304)
  assert.equal(conditional.headers.ETag, first.headers.ETag)
  assert.equal(opens, 1)

  // revision 变化：重新完整读取并刷新缓存。
  revision = 'rev-2'
  const changed = await call('GET', '/plugins/session-inputs/turns?sessionId=sess-1')
  assert.equal(changed.status, 200)
  assert.equal(opens, 2)
  assert.equal(closes, 2)

  // stat 无法观察时回退到只读打开；会话确实缺失时仍返回 404。
  const missing = await call('GET', '/plugins/session-inputs/turns?sessionId=missing')
  assert.equal(missing.status, 404)
  assert.equal(opens, 2)

  const pending = await call('GET', '/plugins/session-inputs/turns?sessionId=pending')
  assert.equal(pending.status, 200)
  assert.equal(pending.body.turns.length, 1)
  assert.equal(opens, 3)
})
