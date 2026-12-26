import assert from 'node:assert/strict'
import test from 'node:test'
import { buildBody, createTraeAdapter, type StreamChunk } from '../src/adapter.ts'

type ChatFn = (body: unknown, signal?: AbortSignal) => Promise<Response>

function responseFrom(chunks: string[]): Response {
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk))
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

const catalog = {
  find: () => undefined,
  capacity: () => ({ contextWindow: 200_000, maxTokens: 8_192 }),
  list: () => [],
}

function adapterWith(chat: ChatFn) {
  return createTraeAdapter({
    upstream: { chat } as never,
    catalog: catalog as never,
  })
}

async function collect(chunks: string[]): Promise<StreamChunk[]> {
  const adapter = adapterWith(async () => responseFrom(chunks))
  const out: StreamChunk[] = []
  for await (const chunk of adapter.stream({ model: 'test-model' })) out.push(chunk)
  return out
}

test('SSE parser accepts LF and CRLF frames', async () => {
  const lf = await collect([
    'event: output\ndata: {"response":"hi"}\n\nevent: done\ndata: {"finish_reason":"stop"}\n\n',
  ])
  assert.ok(lf.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'hi'))
  assert.equal(lf.at(-1)?.type, 'finish')

  const crlf = await collect([
    'event: output\r\ndata: {"response":"hi"}\r\n\r\nevent: done\r\ndata: {"finish_reason":"stop"}\r\n\r\n',
  ])
  assert.ok(crlf.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'hi'))
  assert.equal(crlf.at(-1)?.type, 'finish')
})

test('SSE parser survives a CRLF split across chunks', async () => {
  const chunks = await collect([
    'event: output\r\ndata: {"response":"hi"}\r',
    '\n\r\nevent: done\r\ndata: {"finish_reason":"stop"}\r\n\r\n',
  ])
  assert.ok(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'hi'))
})

test('stream rejects stop sequences instead of silently dropping them', () => {
  assert.throws(
    () => buildBody({ model: 'test-model', stop: ['END'] }),
    (error: unknown) => (error as { code?: string }).code === 'UNSUPPORTED_OPTION',
  )
})

test('tool-only assistant messages omit the empty text block', () => {
  const body = buildBody({
    model: 'test-model',
    messages: [
      { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] },
    ],
  })
  const messages = body.messages as Array<Record<string, unknown>>
  assert.equal(messages[0]?.role, 'assistant')
  assert.equal('content' in (messages[0] ?? {}), false)
  assert.ok(Array.isArray(messages[0]?.tool_calls))
})

test('DSH tool-result messages are forwarded with their tool_call_id', () => {
  const body = buildBody({
    model: 'test-model',
    messages: [
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: '需要读取文件' },
          { type: 'tool-call', id: 'c1', name: 'read', arguments: '{"file_path":"a.txt"}' },
        ],
      },
      {
        role: 'tool',
        source: { kind: 'tool', callId: 'c1' },
        toolCallId: 'c1',
        isError: false,
        content: [{ type: 'text', text: 'file content' }],
      },
    ],
  })
  const messages = body.messages as Array<Record<string, unknown>>
  assert.equal(messages[0]?.role, 'assistant')
  assert.deepEqual(messages[1], {
    role: 'tool',
    tool_call_id: 'c1',
    content: [{ type: 'text', text: 'file content' }],
  })
})

test('parallel tool calls keep every tool result', () => {
  const body = buildBody({
    model: 'test-model',
    messages: [
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', id: 'c1', name: 'read', arguments: '{"file_path":"a.txt"}' },
          { type: 'tool-call', id: 'c2', name: 'read', arguments: '{"file_path":"b.txt"}' },
        ],
      },
      { role: 'tool', source: { kind: 'tool', callId: 'c1' }, toolCallId: 'c1', content: [{ type: 'text', text: 'A' }] },
      { role: 'tool', source: { kind: 'tool', callId: 'c2' }, toolCallId: 'c2', content: [{ type: 'text', text: 'B' }] },
    ],
  })
  const messages = body.messages as Array<Record<string, unknown>>
  assert.equal(messages.length, 3)
  assert.equal(messages[1]?.tool_call_id, 'c1')
  assert.equal(messages[2]?.tool_call_id, 'c2')
})

test('block indexes follow first appearance', async () => {
  const chunks = await collect([
    'event: output\ndata: {"tool_calls":[{"index":0,"id":"c1","function_call":{"name":"read","arguments":"{}"}}]}\n\n',
    'event: done\ndata: {"finish_reason":"stop"}\n\n',
  ])
  const start = chunks.find((chunk) => chunk.type === 'block-start')
  assert.deepEqual(start, { type: 'block-start', index: 0, blockType: 'tool-call' })
  const end = chunks.find((chunk) => chunk.type === 'finish')
  assert.deepEqual(end, { type: 'finish', reason: { kind: 'tool-calls' } })
})

test('empty completions end with a retryable error finish', async () => {
  const chunks = await collect(['event: done\ndata: {"finish_reason":"stop"}\n\n'])
  const last = chunks.at(-1)
  assert.equal(last?.type, 'finish')
  assert.equal(last?.type === 'finish' ? last.reason.kind : undefined, 'error')
  assert.equal(
    last?.type === 'finish' && last.reason.kind === 'error' ? last.reason.failure.code : undefined,
    'EMPTY_RESPONSE',
  )
})

test('请求体对齐 Trae 3.4.x 官方 llm_utils_chat', () => {
  const body = buildBody({
    model: 'deepseek-v4.1-flash',
    sessionId: 'session-1',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  })
  assert.equal(body.function, 'chat_v3')
  assert.equal(body.model, 'deepseek-v4.1-flash')
  assert.equal(body.config_name, 'deepseek-v4.1-flash')
  assert.equal(body.session_id, 'session-1')
  assert.equal(body.reasoning_effort, 'high')
  // 官方请求不再携带 custom_model 与 reasoning_effort_level。
  assert.equal('custom_model' in body, false)
  assert.equal('reasoning_effort_level' in body, false)
})

test('没有会话 id 时 session_id 仍然独立生成', () => {
  const first = buildBody({ model: 'deepseek-v4.1-flash' })
  const second = buildBody({ model: 'deepseek-v4.1-flash' })
  assert.notEqual(first.session_id, second.session_id)
})

test('账号级限流错误事件映射为 RATE_LIMIT 并给出可操作提示', async () => {
  const adapter = adapterWith(async () =>
    responseFrom([
      'event: error\ndata: {"code":4011,"message":"We\'re sorry, your requests have exceeded the rate limit. Please wait and try again later.","extra":null}\n\n',
      'event: done\ndata: {"finish_reason":"stop"}\n\n',
    ]),
  )
  await assert.rejects(
    async () => {
      for await (const _chunk of adapter.stream({ model: 'deepseek-v4.1-flash' })) {
        // 流在错误事件处终止，不产生内容分片。
      }
    },
    (error: unknown) => {
      const failure = error as { code?: string; message?: string }
      assert.equal(failure.code, 'RATE_LIMIT')
      assert.match(failure.message ?? '', /限流/)
      assert.match(failure.message ?? '', /deepseek-v4\.1-flash/)
      return true
    },
  )
})

test('没有错误码但文案是限流时同样映射为 RATE_LIMIT', async () => {
  const adapter = adapterWith(async () =>
    responseFrom(['event: error\ndata: {"message":"Too many requests"}\n\n']),
  )
  await assert.rejects(
    async () => {
      for await (const _chunk of adapter.stream({ model: 'qwen3.8-flash' })) {
        // 同上。
      }
    },
    (error: unknown) => (error as { code?: string }).code === 'RATE_LIMIT',
  )
})

test('HTTP 403 access_rejected 不再误报为登录失效', async () => {
  const adapter = adapterWith(async () =>
    new Response('{"code":4011,"message":"access_rejected [U002]"}', {
      status: 403,
      headers: { 'content-type': 'application/json' },
    }),
  )
  await assert.rejects(
    async () => {
      for await (const _chunk of adapter.stream({ model: 'deepseek-v4.1-flash-1214' })) {
        // 错误响应不产生内容分片。
      }
    },
    (error: unknown) => {
      const failure = error as { code?: string; message?: string }
      assert.equal(failure.code, 'INVALID_REQUEST')
      assert.match(failure.message ?? '', /access_rejected/)
      assert.doesNotMatch(failure.message ?? '', /重新登录/)
      return true
    },
  )
})

test('access_rejected 的 4011 错误事件不映射为限流', async () => {
  const adapter = adapterWith(async () =>
    responseFrom(['event: error\ndata: {"code":4011,"message":"access_rejected [U002]"}\n\n']),
  )
  await assert.rejects(
    async () => {
      for await (const _chunk of adapter.stream({ model: 'deepseek-v4.1-flash-1214' })) {
        // 错误事件不产生内容分片。
      }
    },
    (error: unknown) => {
      const failure = error as { code?: string; message?: string }
      assert.equal(failure.code, 'INVALID_REQUEST')
      assert.match(failure.message ?? '', /access_rejected/)
      return true
    },
  )
})
