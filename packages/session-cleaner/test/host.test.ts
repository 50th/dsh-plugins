import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { apply } from '../src/index.ts'

type Handler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>

interface ApiBody {
  ids?: string[]
  entries?: Array<{ name: string; items: unknown[] }>
  deleted?: string[]
  cascade?: string[]
  restored?: string[]
  skipped?: Array<{ id?: string; reason: string }>
}

function makeReq(
  method: string,
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
): IncomingMessage {
  const payload = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  return {
    method,
    url,
    headers,
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      yield* payload
    },
  } as unknown as IncomingMessage
}

function makeRes(): { res: ServerResponse; result: { status: number; body: ApiBody } } {
  const result = { status: 0, body: {} as ApiBody }
  const res = {
    writeHead(status: number) {
      result.status = status
    },
    end(payload: string) {
      result.body = JSON.parse(payload) as ApiBody
    },
  } as unknown as ServerResponse
  return { res, result }
}

test('session-cleaner host half', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'sc-home-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const sessions = path.join(home, 'sessions', 'proj')
    const projcache = path.join(home, 'storages', 'session_projcache', 'sessions')
    await fs.mkdir(path.join(sessions, 'session-a'), { recursive: true })
    await fs.mkdir(path.join(sessions, 'session-b'), { recursive: true })
    await fs.writeFile(path.join(sessions, 'session-a', 'current.jsonl'), 'a')
    await fs.writeFile(path.join(sessions, 'session-b', 'current.jsonl'), 'b')
    await fs.mkdir(projcache, { recursive: true })
    await fs.writeFile(path.join(projcache, 'session-a.json'), '{}')

    // 位于会话根目录之外的“会话”，用于验证越界路径不会被删除
    const outside = path.join(home, 'outside', 'session-c')
    await fs.mkdir(outside, { recursive: true })
    await fs.writeFile(path.join(outside, 'current.jsonl'), 'c')

    const headers = [
      { id: 'session-a', cwd: 'D:/work/a', origin: 'root', createdAt: 1 },
      { id: 'session-b', cwd: 'D:/work/a', origin: 'subagent', parentSession: 'session-a', createdAt: 2 },
      { id: 'session-c', cwd: 'D:/work/c', origin: 'root', createdAt: 3 },
    ]
    const persistence = {
      async list() {
        return headers.map((header) => ({ header }))
      },
      async resolveCurrentLog(id: string) {
        if (id === 'session-c') return path.join(outside, 'current.jsonl')
        const candidate = path.join(sessions, id, 'current.jsonl')
        try {
          await fs.access(candidate)
          return candidate
        } catch {
          return undefined
        }
      },
    }

    let handler: Handler | undefined
    const ctx = {
      sessionPersistence: persistence,
      logger: { info() {} },
      get: () => undefined,
      inject: (_deps: string[], callback: (webCtx: unknown) => void) => {
        callback({
          effect: (factory: () => (() => void) | void) => {
            factory()
          },
          webServer: {
            register: (route: { path: string; handler: Handler }) => {
              assert.equal(route.path, '/plugins/session-cleaner')
              handler = route.handler
              return () => {}
            },
          },
        })
      },
    }

    apply(ctx as unknown as Context)
    assert.ok(handler, 'webServer handler registered')

    const call = async (
      method: string,
      url: string,
      body?: unknown,
      headers?: Record<string, string>,
    ) => {
      assert.ok(handler)
      const { res, result } = makeRes()
      await handler(makeReq(method, url, body, headers), res)
      return result
    }

    const state = await call('GET', '/plugins/session-cleaner/state')
    assert.deepEqual(state.body.ids?.slice().sort(), ['session-a', 'session-b', 'session-c'])

    // 来源校验：同源与桌面壳来源放行，浏览器跨站/同站跨端口拒绝
    const sameOrigin = await call('GET', '/plugins/session-cleaner/state', undefined, {
      origin: 'http://127.0.0.1:3000',
      host: '127.0.0.1:3000',
    })
    assert.equal(sameOrigin.status, 200)
    const appOrigin = await call('GET', '/plugins/session-cleaner/state', undefined, {
      origin: 'dsh-app://session-cleaner',
    })
    assert.equal(appOrigin.status, 200)
    const crossSite = await call('GET', '/plugins/session-cleaner/state', undefined, {
      origin: 'http://localhost:9999',
      host: '127.0.0.1:3000',
      'sec-fetch-site': 'cross-site',
    })
    assert.equal(crossSite.status, 403)
    const sameSite = await call('GET', '/plugins/session-cleaner/state', undefined, {
      origin: 'http://localhost:9999',
      host: '127.0.0.1:3000',
      'sec-fetch-site': 'same-site',
    })
    assert.equal(sameSite.status, 403)
    const localTool = await call('GET', '/plugins/session-cleaner/state', undefined, {
      origin: 'http://localhost:9999',
      host: '127.0.0.1:3000',
    })
    assert.equal(localTool.status, 200)

    // 越界会话既不删除，也不会只删掉投影缓存
    const denied = await call('POST', '/plugins/session-cleaner/delete', { ids: ['session-c'] })
    assert.equal(denied.status, 404)
    assert.ok(denied.body.skipped?.some((item) => item.id === 'session-c' && item.reason === 'unresolved'))
    assert.equal(await fs.readFile(path.join(outside, 'current.jsonl'), 'utf8'), 'c')

    // 非法 id 与路径片段
    const traversal = await call('POST', '/plugins/session-cleaner/delete', { ids: ['..', '../outside/session-c'] })
    assert.equal(traversal.status, 404)
    assert.ok(traversal.body.skipped?.every((item) => item.reason === 'invalid-id'))

    // 正常级联删除
    const removed = await call('POST', '/plugins/session-cleaner/delete', {
      ids: ['session-a'],
      titles: { 'session-a': 'A' },
    })
    assert.equal(removed.status, 200)
    assert.deepEqual(removed.body.deleted?.slice().sort(), ['session-a', 'session-b'])
    assert.deepEqual(removed.body.cascade, ['session-b'])
    assert.deepEqual(removed.body.skipped, [])
    assert.equal(await fs.stat(path.join(sessions, 'session-a')).then(() => true, () => false), false)
    assert.equal(await fs.stat(path.join(sessions, 'session-b')).then(() => true, () => false), false)
    assert.equal(await fs.stat(path.join(projcache, 'session-a.json')).then(() => true, () => false), false)

    const trash = await call('GET', '/plugins/session-cleaner/trash')
    assert.equal(trash.body.entries?.length, 1)
    assert.equal(trash.body.entries?.[0]?.items.length, 2)
    const batch = trash.body.entries?.[0]?.name
    assert.ok(batch)

    // 恢复
    const restored = await call('POST', '/plugins/session-cleaner/restore', { entries: [batch] })
    assert.deepEqual(restored.body.restored?.slice().sort(), ['session-a', 'session-b'])
    assert.equal(await fs.readFile(path.join(sessions, 'session-a', 'current.jsonl'), 'utf8'), 'a')
    assert.equal(await fs.readFile(path.join(projcache, 'session-a.json'), 'utf8'), '{}')
    assert.equal(await fs.stat(path.join(home, 'trash', 'sessions', batch)).then(() => true, () => false), false)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await fs.rm(home, { recursive: true, force: true })
  }
})
