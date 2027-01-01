import assert from 'node:assert/strict'
import { createDecipheriv } from 'node:crypto'
import test from 'node:test'
import {
  AgentV3BodyTooLargeError,
  buildAgentV3Body,
  buildAgentV3Headers,
  encryptAgentV3Body,
  translateAgentV3Response,
  type TraeIdentity,
} from '../src/agent-v3.ts'
import { deviceHeaders, type TraeSession } from '../src/auth.ts'

const session: TraeSession = {
  token: 'tok-123',
  userId: '900000000000001',
  host: 'https://api.trae.cn',
  buildVersion: '2.3.124243',
  machineId: 'machine-1',
  deviceId: '1234567890123456',
}

const identity: TraeIdentity = {
  platform: 'win32',
  deviceType: 'windows',
  machineId: 'machine-1',
  deviceId: '1234567890123456',
  appVersion: '3.4.44',
  versionCode: '20261124',
  deviceBrand: 'TestBoard',
  deviceCpu: 'AMD',
  osVersion: 'Windows 11 Pro',
}

function decryptAgentV3Body(
  body: string,
  pin: string,
  requestedAt: string,
  baseKey: Buffer,
): string {
  const salt = Buffer.from(pin, 'hex')
  const key = Buffer.from(baseKey)
  for (let index = 0; index < 8; index += 1) {
    key[index] = (key[index] ?? 0) ^ (salt[index] ?? 0)
  }
  const blob = Buffer.from(body, 'base64')
  const nonce = blob.subarray(0, 12)
  const tag = blob.subarray(blob.length - 16)
  const ciphertext = blob.subarray(12, blob.length - 16)
  const decipher = createDecipheriv('aes-256-gcm', key, nonce)
  decipher.setAAD(Buffer.from(requestedAt, 'utf8'))
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
}

function sseResponse(frames: string[]): Response {
  const body = new ReadableStream({
    start(controller) {
      for (const frame of frames) controller.enqueue(new TextEncoder().encode(frame))
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function frame(name: string, data: unknown): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
}

test('agent-v3 请求体按客户端协议加密且可还原', () => {
  const baseKey = Buffer.alloc(32, 7)
  const plaintext = JSON.stringify({ hello: '世界' })
  const encrypted = encryptAgentV3Body(plaintext, baseKey)
  assert.match(encrypted.pin, /^[a-f0-9]{16}$/)
  assert.match(encrypted.requestedAt, /^\d{10}$/)
  assert.equal(
    decryptAgentV3Body(encrypted.body, encrypted.pin, encrypted.requestedAt, baseKey),
    plaintext,
  )
  const again = encryptAgentV3Body(plaintext, baseKey)
  assert.notEqual(again.pin, encrypted.pin)
  assert.notEqual(again.body, encrypted.body)
})

test('agent-v3 请求头对齐 Trae CN 3.4.44 客户端', () => {
  const headers = buildAgentV3Headers(session, identity, '0011223344556677', '1766700000', 1766700000123)
  assert.equal(headers.Authorization, 'Cloud-IDE-JWT tok-123')
  assert.equal(headers['X-Ide-Token'], 'tok-123')
  assert.equal(headers['X-Cloudide-Token'], 'tok-123')
  assert.equal(headers['x-plugin-channel'], 'stable_cn')
  assert.equal(headers['Package-Type'], 'stable_cn')
  assert.equal(headers['User-Agent'], 'TraeClient/TTNet')
  assert.equal(headers['x-app-id'], '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8')
  assert.equal(headers['x-machine-id'], 'machine-1')
  assert.equal(headers['x-device-id'], '1234567890123456')
  assert.equal(headers['x-device-type'], 'windows')
  assert.equal(headers['x-device-brand'], 'TestBoard')
  assert.equal(headers['x-device-cpu'], 'AMD')
  assert.equal(headers['x-os-version'], 'Windows%2011%20Pro')
  assert.equal(headers['x-app-version'], '3.4.44')
  assert.equal(headers['x-ide-version'], '3.4.44')
  assert.equal(headers['App-Version'], '3.4.44')
  assert.equal(headers['x-app-version-code'], '20261124')
  assert.equal(headers['x-ide-version-code'], '20261124')
  assert.equal(headers['x-ide-version-type'], 'stable')
  assert.equal(headers['x-uid'], '900000000000001')
  assert.equal(headers['x-request-id'], headers['x-trae-request-id'])
  assert.match(headers['x-custom-trace-id'] ?? '', /^[a-f0-9]{32}$/)
  assert.match(headers['x-flow-traceparent'] ?? '', /^04-[a-f0-9]{32}-[a-f0-9]{16}-01$/)
  assert.match(headers.Traceparent ?? '', /^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/)
  assert.equal(headers['request-traffic-type'], 'prod')
  assert.equal(headers['X-User-Region'], 'CN')
  assert.equal(headers['X-Harness'], '1')
  assert.equal(headers['X-Bridge-Transport'], 'aha')
  assert.equal(headers['X-Agent-Host-Type'], '0')
  assert.equal(headers['X-Lgw-Req-Sdk-Type'], '3')
  assert.equal(headers['X-Request-Pin'], '0011223344556677')
  assert.equal(headers['X-Requested-At'], '1766700000')
  assert.equal(headers['X-Requested-At-Ms'], '1766700000123')
  assert.equal(headers.Accept, 'text/event-stream')
})

test('agent-v3 请求体把线协议消息与工具转换成 solo_agent 任务', () => {
  const wire = {
    model: 'deepseek-v4.1-flash-1214',
    config_name: 'deepseek-v4.1-flash-1214',
    reasoning_effort: 'high',
    messages: [
      { role: 'system', content: [{ type: 'text', text: '系统规则' }] },
      { role: 'user', content: [{ type: 'text', text: '读取文件' }] },
    ],
    tools: [
      {
        type: 'function',
        function: {
          name: 'read',
          description: '读取文件',
          parameters: JSON.stringify({
            type: 'object',
            properties: { path: { type: 'string', required: true } },
          }),
        },
      },
    ],
  }
  const { body, json, allowed } = buildAgentV3Body(wire, session, identity)
  // 复用同一份 JSON 文本加密，不再重复序列化。
  assert.equal(json, JSON.stringify(body))
  assert.equal(body.function, 'solo_agent')
  assert.equal(body.agent_type, 'solo_agent')
  assert.equal(body.config_name, 'deepseek-v4.1-flash-1214')
  assert.equal(body.model_name, 'deepseek-v4.1-flash-1214')
  assert.equal(body.user_id, '900000000000001')
  assert.equal(body.device_id, '1234567890123456')
  assert.equal(body.ide_version, '3.4.44')
  assert.equal(body.plugin_channel, 'stable_cn')
  assert.equal(body.agent_version, 'v3')
  assert.equal(body.session_type, 'side_chat')
  assert.equal(body.permission_profile_id, 'auto_approval')
  assert.equal(body.reasoning_effort_level, 'high')
  assert.equal((body.extra as Record<string, unknown>).auth_token, 'tok-123')
  assert.equal((body.extra as Record<string, unknown>).user_scope, 'marscode')

  assert.equal(body.query, '')
  const userInput = body.user_input as {
    messages: Array<{ text_content: string }>
    query: string
  }
  assert.equal(userInput.messages[0]?.text_content, '')
  assert.equal(userInput.query, '')
  const rules = body.raw_rules as Array<{ content: string; rule_type: string }>
  assert.equal(rules[0]?.content, '系统规则')
  assert.equal(rules[0]?.rule_type, 'always_apply')
  assert.match(
    String(body.conversation_id),
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  )

  const available = body.available_tool_list as string[]
  assert.equal(available.length, 16)
  assert.equal(available[0], 'client_read')
  assert.ok(available.slice(1).every((name) => name.startsWith('__trae_client_tool_slot_')))
  assert.deepEqual(body.mcp_tool_name, { client: ['read'] })
  const servers = body.mcp_tool_list as Array<{
    tools: Array<{ name: string; full_label: string; input_schema: string }>
  }>
  assert.equal(servers[0]?.tools[0]?.name, 'read')
  assert.equal(servers[0]?.tools[0]?.full_label, 'client_read')
  const schema = JSON.parse(servers[0]!.tools[0]!.input_schema) as {
    required: string[]
    properties: Record<string, Record<string, unknown>>
  }
  assert.deepEqual(schema.required, ['path'])
  assert.equal(schema.properties.path?.required, undefined)
  assert.deepEqual([...allowed], ['read'])

  const variables = JSON.parse(
    String((body.render_context as { variables: string }).variables),
  ) as Record<string, unknown>
  assert.equal(variables.agent_type, 'solo_agent')
  assert.equal(variables.powered_by, 'deepseek-v4.1-flash-1214')
  assert.equal(variables.unique_user_id, '1234567890123456')
  assert.equal(variables.custom_agent_prompt, '系统规则')
  assert.equal(variables.input, 'User: 读取文件')
  assert.equal(variables.raw_input, '')
  assert.equal(variables.user_input, '')
  // 同一份 prompt 只能序列化一次，否则长会话会超过网关 3 MiB 上限。
  assert.equal(JSON.stringify(body).split('User: 读取文件').length - 1, 1)
})

test('agent-v3 长 prompt 只保留单份并拒绝超过 3 MiB 的请求体', () => {
  const marker = '重要背景：代号是蓝鲸。'
  const longText = marker + '测试内容'.repeat(20000)
  const wire = {
    model: 'm',
    messages: [{ role: 'user', content: [{ type: 'text', text: longText }] }],
  }
  const { body } = buildAgentV3Body(wire, session, identity)
  const json = JSON.stringify(body)
  assert.equal(json.split(marker).length - 1, 1)
  assert.ok(Buffer.byteLength(json, 'utf8') < 1024 * 1024)

  assert.throws(
    () =>
      buildAgentV3Body(
        {
          model: 'm',
          messages: [
            { role: 'user', content: [{ type: 'text', text: '超'.repeat(1_200_000) }] },
          ],
        },
        session,
        identity,
      ),
    (error: unknown) =>
      error instanceof AgentV3BodyTooLargeError &&
      error.bytes > 3 * 1024 * 1024 &&
      /3 MiB/.test(error.message),
  )
})

test('agent-v3 在工具结果之后使用对话转录格式', () => {
  const wire = {
    model: 'm',
    messages: [
      { role: 'user', content: [{ type: 'text', text: '读文件' }] },
      {
        role: 'assistant',
        tool_calls: [
          { id: 'c1', type: 'function', function_call: { name: 'read', arguments: '{"path":"a"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: 'hello' }] },
    ],
  }
  const { body } = buildAgentV3Body(wire, session, identity)
  const variables = JSON.parse(
    String((body.render_context as { variables: string }).variables),
  ) as { input: string }
  const prompt = variables.input
  assert.match(prompt, /^## Conversation Transcript/)
  assert.match(prompt, /User: 读文件/)
  assert.match(prompt, /Assistant \[tool_call read\(c1\)\]: \{"path":"a"\}/)
  assert.match(prompt, /Tool\(c1\): hello/)
})

test('agent-v3 SSE 翻译为适配器的 output/token_usage/done 事件', async () => {
  const frames = [
    frame('metadata', { conversation_id: 'c1' }),
    frame('thought', { reasoning_content: '思考中' }),
    frame('output', { response: '先看' }),
    frame('tool_call', { toolcall_id: 't1', tool_name: 'client_read', arguments: '{"path":' }),
    frame('tool_call', { toolcall_id: 't1', tool_name: 'client_read', arguments: '"a"}' }),
    frame('token_usage', { prompt_tokens: 10, completion_tokens: 5 }),
    frame('turn_completion', { task_completion: true, finish_reason: 'tool_use' }),
  ]
  const translated = translateAgentV3Response(sseResponse(frames), new Set(['read']))
  const text = await translated.text()
  const outputs = [...text.matchAll(/^event: output\ndata: (.+)$/gm)].map(
    (match) => JSON.parse(match[1]!) as Record<string, unknown>,
  )
  assert.ok(outputs.some((output) => output.response === '先看'))
  assert.ok(outputs.some((output) => output.reasoning_content === '思考中'))
  const toolOutput = outputs.find((output) => Array.isArray(output.tool_calls))
  const calls = toolOutput?.tool_calls as Array<{
    id: string
    function_call: { name: string; arguments: string }
  }>
  assert.equal(calls[0]?.id, 't1')
  assert.equal(calls[0]?.function_call.name, 'read')
  assert.deepEqual(JSON.parse(calls[0]!.function_call.arguments), { path: 'a' })
  assert.match(
    text,
    /event: token_usage\ndata: \{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15\}/,
  )
  assert.match(text, /event: done\ndata: \{"finish_reason":"tool_calls"\}/)
})

test('agent-v3 纯文本回复以 done(stop) 结束并带 usage', async () => {
  const translated = translateAgentV3Response(
    sseResponse([
      frame('output', { response: '可用' }),
      frame('token_usage', { prompt_tokens: 3, completion_tokens: 2 }),
      frame('turn_completion', { task_completion: true, finish_reason: 'end_turn' }),
    ]),
    new Set(),
  )
  const text = await translated.text()
  assert.match(text, /event: output\ndata: \{"response":"可用"\}/)
  assert.match(text, /event: token_usage\ndata: \{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5\}/)
  assert.match(text, /event: done\ndata: \{"finish_reason":"stop"\}/)
})

test('agent-v3 error 事件原样翻译为适配器 error 事件', async () => {
  const translated = translateAgentV3Response(
    sseResponse([frame('error', { code: 4011, message: 'access_rejected [U002]' })]),
    new Set(),
  )
  const text = await translated.text()
  assert.match(text, /event: error\ndata: \{"code":4011,"message":"access_rejected \[U002\]"\}/)
})

test('缺少注册设备号时派生 16 位纯数字设备号', () => {
  const first = deviceHeaders({ token: 't', userId: 'u', machineId: 'machine-x' })
  const second = deviceHeaders({ token: 't', userId: 'u', machineId: 'machine-x' })
  assert.match(first.deviceId, /^\d{16}$/)
  assert.equal(first.deviceId, second.deviceId)
})
