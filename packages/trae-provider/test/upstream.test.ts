import assert from 'node:assert/strict'
import test from 'node:test'
import type { TraeAuth, TraeSession } from '../src/auth.ts'
import { AgentV3BodyTooLargeError } from '../src/agent-v3.ts'
import { TraeUpstream } from '../src/upstream.ts'

const cnSession: TraeSession = {
  token: 'tok',
  userId: '900000000000001',
  machineId: 'machine-1',
  deviceId: '1234567890123456',
  host: 'https://api.trae.cn',
  buildVersion: '2.3.124243',
}

function mockAuth(session: TraeSession = cnSession) {
  return {
    async ensureFresh() {
      return session
    },
    invalidate() {},
  }
}

function jsonResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'content-type': 'application/json' } })
}

function sseResponse(body: string): Response {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

test('upstream requests carry attribution and platform headers', async () => {
  const original = globalThis.fetch
  let captured: RequestInit | undefined
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    captured = init
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  try {
    const auth = {
      async ensureFresh() {
        return { token: 'tok', userId: 'u', machineId: 'm' }
      },
      invalidate() {},
    }
    const upstream = new TraeUpstream(auth as unknown as TraeAuth)
    await upstream.entitlement()
    assert.ok(captured, 'fetch was called')
    const headers = captured!.headers as Record<string, string>
    assert.match(headers['user-agent'] ?? '', /^deepseek-harness-trae-provider\//)
    const expectedDevice =
      process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'darwin' : 'linux'
    assert.equal(headers['x-device-type'], expectedDevice)
    assert.ok((headers['x-os-version'] ?? '').length > 0)
    if (process.platform === 'win32') assert.equal(headers['x-os-version'], 'Windows 10')
    // 与 Trae 3.4.x 客户端一致的身份头：网关按应用/IDE 版本选择模型通道。
    assert.equal(headers['x-ide-token'], 'tok')
    assert.equal(headers['x-ide-version'], headers['x-app-version'])
    assert.equal(headers['x-ide-version-code'], headers['x-app-version-code'])
    assert.equal(headers['x-ide-version-type'], 'stable')
    assert.ok((headers['x-device-cpu'] ?? '').length > 0)
    assert.ok((headers['x-system-type'] ?? '').length > 0)
    assert.equal(headers['request-traffic-type'], 'prod')
    assert.match(headers['x-flow-traceparent'] ?? '', /^04-[a-f0-9]{32}-[a-f0-9]{16}-01$/)
  } finally {
    globalThis.fetch = original
  }
})

test('Trae CN 主对话默认走 create_agent_task 加密协议', async () => {
  const original = globalThis.fetch
  const calls: Array<{ url: string; init?: RequestInit }> = []
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init })
    return sseResponse(
      'event: output\ndata: {"response":"可用"}\n\nevent: turn_completion\ndata: {"task_completion":true,"finish_reason":"end_turn"}\n\n',
    )
  }) as typeof fetch
  try {
    const upstream = new TraeUpstream(mockAuth() as unknown as TraeAuth)
    const response = await upstream.chat({
      model: 'deepseek-v4.1-flash-1214',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })
    assert.equal(calls.length, 1)
    assert.equal(calls[0]!.url, 'https://api5-normal.mchost.guru/api/agent/v3/create_agent_task')
    assert.equal(calls[0]!.init?.method, 'POST')
    const headers = calls[0]!.init?.headers as Record<string, string>
    assert.equal(headers['x-plugin-channel'], 'stable_cn')
    assert.equal(headers['Package-Type'], 'stable_cn')
    assert.equal(headers['User-Agent'], 'TraeClient/TTNet')
    assert.equal(headers['x-app-version'], '3.4.44')
    assert.equal(headers['x-ide-version-code'], '20261124')
    assert.equal(headers['x-device-id'], '1234567890123456')
    assert.equal(headers['X-Harness'], '1')
    assert.match(headers['X-Request-Pin'] ?? '', /^[a-f0-9]{16}$/)
    assert.match(headers['X-Requested-At'] ?? '', /^\d{10}$/)
    assert.match(headers['x-custom-trace-id'] ?? '', /^[a-f0-9]{32}$/)
    const body = String(calls[0]!.init?.body ?? '')
    assert.match(body, /^[A-Za-z0-9+/]+=*$/)
    assert.equal(body.trim().startsWith('{'), false)
    assert.equal(response.status, 200)
    const text = await response.text()
    assert.match(text, /event: output\ndata: \{"response":"可用"\}/)
    assert.match(text, /event: done\ndata: \{"finish_reason":"stop"\}/)
  } finally {
    globalThis.fetch = original
  }
})

test('配置 baseUrl 时保留旧版 llm_utils_chat 明文请求', async () => {
  const original = globalThis.fetch
  const calls: Array<{ url: string; init?: RequestInit }> = []
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init })
    return jsonResponse('{}')
  }) as typeof fetch
  try {
    const upstream = new TraeUpstream(mockAuth() as unknown as TraeAuth, {
      baseUrl: 'https://example.test',
    })
    await upstream.chat({ model: 'm', messages: [] })
    assert.equal(calls[0]!.url, 'https://example.test/api/agent/v3/llm_utils_chat')
    assert.match(String(calls[0]!.init?.body), /^\{"model":"m"/)
    const headers = calls[0]!.init?.headers as Record<string, string>
    assert.equal(headers['x-app-version'], '3.4.44')
    assert.equal(headers['x-ide-version-code'], '20261124')
    assert.equal(headers['request-traffic-type'], 'prod')
    assert.match(headers['x-flow-traceparent'] ?? '', /^04-[a-f0-9]{32}-[a-f0-9]{16}-01$/)
  } finally {
    globalThis.fetch = original
  }
})

test('agent-v3 路由被拒时回退旧版 llm_utils_chat', async () => {
  const original = globalThis.fetch
  const urls: string[] = []
  globalThis.fetch = (async (url: string | URL | Request) => {
    urls.push(String(url))
    if (urls.length === 1) {
      return jsonResponse('{"code":4011,"message":"access_rejected [U002]"}', 403)
    }
    return sseResponse('event: output\ndata: {"response":"旧通道"}\n\n')
  }) as typeof fetch
  try {
    const upstream = new TraeUpstream(mockAuth() as unknown as TraeAuth)
    const response = await upstream.chat({
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })
    assert.equal(urls.length, 2)
    assert.equal(urls[0], 'https://api5-normal.mchost.guru/api/agent/v3/create_agent_task')
    assert.equal(urls[1], 'https://trae-api-cn.mchost.guru/api/agent/v3/llm_utils_chat')
    assert.match(await response.text(), /旧通道/)
  } finally {
    globalThis.fetch = original
  }
})

test('agent-v3 与旧通道都失败时返回 agent-v3 的原始错误', async () => {
  const original = globalThis.fetch
  const urls: string[] = []
  globalThis.fetch = (async (url: string | URL | Request) => {
    urls.push(String(url))
    if (urls.length === 1) {
      return jsonResponse('{"code":4000,"message":"agent-v3 rejected"}', 400)
    }
    return jsonResponse('{"code":4011,"message":"access_rejected [U002]"}', 403)
  }) as typeof fetch
  try {
    const upstream = new TraeUpstream(mockAuth() as unknown as TraeAuth)
    const response = await upstream.chat({
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })
    assert.equal(urls.length, 2)
    assert.equal(response.status, 400)
    assert.match(await response.text(), /agent-v3 rejected/)
  } finally {
    globalThis.fetch = original
  }
})

test('旧通道回退抛错时返回 agent-v3 的原始错误', async () => {
  const original = globalThis.fetch
  const urls: string[] = []
  globalThis.fetch = (async (url: string | URL | Request) => {
    urls.push(String(url))
    if (urls.length === 1) {
      return jsonResponse('{"code":4000,"message":"agent-v3 rejected"}', 400)
    }
    throw new Error('legacy network down')
  }) as typeof fetch
  try {
    const upstream = new TraeUpstream(mockAuth() as unknown as TraeAuth)
    const response = await upstream.chat({
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })
    assert.equal(urls.length, 2)
    assert.equal(response.status, 400)
    assert.match(await response.text(), /agent-v3 rejected/)
  } finally {
    globalThis.fetch = original
  }
})

test('agent-v3 请求体超限时回退旧通道', async () => {
  const original = globalThis.fetch
  const urls: string[] = []
  globalThis.fetch = (async (url: string | URL | Request) => {
    urls.push(String(url))
    return sseResponse('event: output\ndata: {"response":"旧通道"}\n\n')
  }) as typeof fetch
  try {
    const upstream = new TraeUpstream(mockAuth() as unknown as TraeAuth)
    const response = await upstream.chat({
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'text', text: '超'.repeat(1_200_000) }] }],
    })
    assert.equal(urls.length, 1)
    assert.equal(urls[0], 'https://trae-api-cn.mchost.guru/api/agent/v3/llm_utils_chat')
    assert.match(await response.text(), /旧通道/)
  } finally {
    globalThis.fetch = original
  }
})

test('agent-v3 请求体超限且旧通道失败时抛出超限错误', async () => {
  const original = globalThis.fetch
  globalThis.fetch = (async () =>
    jsonResponse('{"code":4011,"message":"access_rejected [U002]"}', 403)) as typeof fetch
  try {
    const upstream = new TraeUpstream(mockAuth() as unknown as TraeAuth)
    await assert.rejects(
      upstream.chat({
        model: 'm',
        messages: [{ role: 'user', content: [{ type: 'text', text: '超'.repeat(1_200_000) }] }],
      }),
      AgentV3BodyTooLargeError,
    )
  } finally {
    globalThis.fetch = original
  }
})
