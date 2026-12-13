import assert from 'node:assert/strict'
import test from 'node:test'
import type { TraeAuth } from '../src/auth.ts'
import { TraeUpstream } from '../src/upstream.ts'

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
  } finally {
    globalThis.fetch = original
  }
})
