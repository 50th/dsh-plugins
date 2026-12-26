import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { FALLBACK_MODELS, TraeCatalog, mergeCatalog } from '../src/catalog.ts'
import {
  parseModelEntry,
  parseModelListMap,
  pickModelRows,
  readTraeModels,
  TraeModelCache,
} from '../src/trae-cache.ts'

/** Trae 客户端缓存里的一条模型记录（只保留本插件读取的字段）。 */
function modelRecord(name: string, displayName: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name,
    display_name: displayName,
    model_type: 'reasoning_model',
    selectable: true,
    status: true,
    context_window_tokens: { dev: 350_000, max: 1_000_000 },
    max_tokens: 128_000,
    reasoning_effort_config: { support_thinking: true, options: ['light', 'high', 'extra_high'], default_level: 'high' },
    ...extra,
  }
}

/** 与 Trae 3.4.x 一致的分组结构。 */
function modelListMap(groups: Record<string, unknown[]>): string {
  return JSON.stringify(groups)
}

/**
 * 造一个带 `ItemTable` 的 state.vscdb。
 * @param file 数据库路径。
 * @param rows 要写入的键值行。
 */
function writeStateDb(file: string, rows: Array<{ key: string; value: string }>): void {
  const db = new DatabaseSync(file)
  try {
    db.exec('create table if not exists ItemTable (key text primary key, value text)')
    const insert = db.prepare('insert or replace into ItemTable (key, value) values (?, ?)')
    for (const row of rows) insert.run(row.key, row.value)
  } finally {
    db.close()
  }
}

/**
 * 造一个包含 `globalStorage/state.vscdb` 的 Trae User 目录。
 * @param root 临时根目录。
 * @param rows 要写入的键值行。
 * @returns User 目录绝对路径。
 */
async function makeUserDir(root: string, rows: Array<{ key: string; value: string }>): Promise<string> {
  const userDir = path.join(root, 'User')
  await fs.mkdir(path.join(userDir, 'globalStorage'), { recursive: true })
  writeStateDb(path.join(userDir, 'globalStorage', 'state.vscdb'), rows)
  return userDir
}

test('内置目录包含 Trae 显示名带日期后缀的 DeepSeek 变体', () => {
  const entry = FALLBACK_MODELS.find((model) => model.id === 'deepseek-v4.1-flash-1214')
  assert.ok(entry, '内置目录应包含 deepseek-v4.1-flash-1214')
  // 用户反馈的正是这一条：Trae 里显示 DeepSeek-V4.1-Flash-1214，插件曾只显示 DeepSeek-V4.1-Flash。
  assert.equal(entry.name, 'DeepSeek-V4.1-Flash-1214')

  const plain = FALLBACK_MODELS.find((model) => model.id === 'deepseek-v4.1-flash')
  assert.equal(plain?.name, 'DeepSeek-V4.1-Flash')
  assert.notEqual(plain?.name, entry.name, '两个变体的显示名必须能区分')

  // 内置清单的 id 不得重复，否则合并时后一条会覆盖前一条。
  const ids = FALLBACK_MODELS.map((model) => model.id)
  assert.equal(new Set(ids).size, ids.length, '内置目录的模型 id 必须唯一')
})

test('内置目录的显示名与 Trae 客户端缓存一致', () => {
  // 这些显示名来自 Trae 3.4.x 的 model_list_map，插件必须原样呈现，不能自行简化。
  const expected: Record<string, string> = {
    'deepseek-v4.1-flash-1214': 'DeepSeek-V4.1-Flash-1214',
    'DeepSeek-V4-Pro-Official': 'DeepSeek-V4-Pro',
    'mimo-v2.6-pro': 'MiMo-V2.6-Pro',
    'step-5-preview': 'Step-5',
    'Kuka-T': 'Coze-2.2-Turbo',
    'doubao-seed-2.2-turbo': 'Seed-2.2-Turbo',
    'Doubao-Seed-2.1-Turbo': 'Seed-2.1-Turbo',
    'Doubao-Seed-Code': 'Seed-Code',
  }
  for (const [id, name] of Object.entries(expected)) {
    assert.equal(FALLBACK_MODELS.find((model) => model.id === id)?.name, name, `${id} 的显示名应为 ${name}`)
  }
})

test('parseModelEntry 把缓存记录映射成目录条目', () => {
  const entry = parseModelEntry(modelRecord('deepseek-v4.1-flash-1214', 'DeepSeek-V4.1-Flash-1214'))
  assert.deepEqual(entry, {
    id: 'deepseek-v4.1-flash-1214',
    name: 'DeepSeek-V4.1-Flash-1214',
    contextWindow: 1_000_000,
    efforts: ['light', 'high', 'extra_high'],
    defaultEffort: 'high',
  })
})

test('parseModelEntry 容错缺失字段与异常记录', () => {
  assert.equal(parseModelEntry(null), undefined)
  assert.equal(parseModelEntry('nope'), undefined)
  assert.equal(parseModelEntry({ display_name: '没有 id' }), undefined)
  assert.equal(parseModelEntry({ name: '   ' }), undefined)

  // 缺显示名时退回 id；缺窗口/档位时省略字段而不是写 0 或空数组。
  assert.deepEqual(parseModelEntry({ name: 'glm-5.4' }), { id: 'glm-5.4', name: 'glm-5.4' })

  // builder 组的 context_window_tokens 为 undefined，只有 context_window_size。
  const fromSize = parseModelEntry({
    name: 'legacy-model',
    display_name: 'Legacy',
    context_window_size: { max: [200_000], default: 200_000 },
  })
  assert.equal(fromSize?.contextWindow, 200_000)

  // support_thinking 为 false 时不提供档位。
  const noThinking = parseModelEntry(
    modelRecord('mimo-v2.6-pro', 'MiMo-V2-Pro', { reasoning_effort_config: { support_thinking: false } }),
  )
  assert.equal(noThinking?.efforts, undefined)
  assert.equal(noThinking?.defaultEffort, undefined)

  // 默认档位不在支持列表里时取第一个支持档位。
  const mismatch = parseModelEntry(
    modelRecord('kimi-k3', 'Kimi-K3', {
      reasoning_effort_config: { support_thinking: true, options: ['light', 'high'], default_level: 'extra_high' },
    }),
  )
  assert.deepEqual(mismatch?.efforts, ['light', 'high'])
  assert.equal(mismatch?.defaultEffort, 'light')
})

test('parseModelListMap 按分组优先级去重', () => {
  const entries = parseModelListMap(
    modelListMap({
      // solo_agent 优先：同名模型以它为准。
      solo_agent: [modelRecord('deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash')],
      chat_v3: [
        modelRecord('deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash（旧）'),
        modelRecord('Doubao-Seed-2.1-Pro', 'Seed-2.1-Pro-0915'),
      ],
    }),
  )
  assert.deepEqual(
    entries.map((entry) => [entry.id, entry.name]),
    [
      ['deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash'],
      ['Doubao-Seed-2.1-Pro', 'Seed-2.1-Pro-0915'],
    ],
  )
})

test('parseModelListMap 对损坏内容返回空目录', () => {
  assert.deepEqual(parseModelListMap('{'), [])
  assert.deepEqual(parseModelListMap('[]'), [])
  assert.deepEqual(parseModelListMap('{}'), [])
  assert.deepEqual(parseModelListMap(JSON.stringify({ solo_agent: 'not-an-array' })), [])
  assert.deepEqual(parseModelListMap(JSON.stringify({ unknown_group: [modelRecord('a', 'A')] })), [])
})

test('pickModelRows 优先选登录用户、其次选最全的一份', () => {
  const mine = modelListMap({ solo_agent: [modelRecord('a', 'A')] })
  const other = modelListMap({ solo_agent: [modelRecord('b', 'B'), modelRecord('c', 'C')] })
  const rows = [
    { key: '100:AI.agent.model.model_list_map', value: mine },
    { key: '200_AI.agent.model.model_list_map', value: other },
    { key: 'unrelated.key', value: mine },
  ]
  assert.deepEqual(
    pickModelRows(rows, '100').map((entry) => entry.id),
    ['a'],
    '有登录用户 id 时只读它自己的缓存',
  )
  assert.deepEqual(
    pickModelRows(rows, '999').map((entry) => entry.id),
    ['b', 'c'],
    '登录用户没有缓存时退回最全的一份',
  )
  assert.deepEqual(pickModelRows([], '100'), [])
})

test('pickModelRows 兼容二进制列值', () => {
  const rows = [{ key: '100:AI.agent.model.model_list_map', value: Buffer.from(modelListMap({ solo_agent: [modelRecord('a', 'A')] })) }]
  assert.deepEqual(pickModelRows(rows, '100').map((entry) => entry.id), ['a'])
})

test('readTraeModels 从 state.vscdb 读出模型清单', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trae-cache-'))
  try {
    const userDir = await makeUserDir(root, [
      { key: '900000000000001:AI.agent.model.model_list_map', value: modelListMap({ solo_agent: [modelRecord('deepseek-v4.1-flash-1214', 'DeepSeek-V4.1-Flash-1214')] }) },
    ])
    const entries = await readTraeModels({ userDirs: [userDir], userId: '900000000000001' })
    assert.deepEqual(entries.map((entry) => [entry.id, entry.name]), [
      ['deepseek-v4.1-flash-1214', 'DeepSeek-V4.1-Flash-1214'],
    ])
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('readTraeModels 在缺失/损坏/无该键时返回空目录', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trae-cache-'))
  try {
    const missing = path.join(root, 'missing')
    assert.deepEqual(await readTraeModels({ userDirs: [missing] }), [])

    const emptyDir = await makeUserDir(path.join(root, 'empty'), [{ key: 'other.key', value: '{}' }])
    assert.deepEqual(await readTraeModels({ userDirs: [emptyDir] }), [])

    const brokenDir = await makeUserDir(path.join(root, 'broken'), [
      { key: '1:AI.agent.model.model_list_map', value: 'not json' },
    ])
    assert.deepEqual(await readTraeModels({ userDirs: [brokenDir] }), [])

    // 文件存在但不是 SQLite 库时同样不能抛出。
    const junkDir = path.join(root, 'junk', 'User', 'globalStorage')
    await fs.mkdir(junkDir, { recursive: true })
    await fs.writeFile(path.join(junkDir, 'state.vscdb'), 'not a database')
    assert.deepEqual(await readTraeModels({ userDirs: [path.join(root, 'junk', 'User')] }), [])
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('TraeModelCache 在读取失败时静默返回空目录', async () => {
  const cache = new TraeModelCache({
    userDirs: () => ['/definitely/not/here'],
    userId: async () => {
      throw new Error('未登录')
    },
  })
  assert.deepEqual(await cache.read(), [])
})

test('目录合并：缓存覆盖内置清单，网关只补齐缺失项', () => {
  const merged = mergeCatalog(
    [
      {
        id: 'deepseek-v4.1-flash-1214',
        name: 'DeepSeek-V4.1-Flash-1214（缓存）',
        contextWindow: 1_000_000,
        efforts: ['light', 'high'],
        defaultEffort: 'high',
      },
      { id: 'cache-only-model', name: 'Cache-Only' },
    ],
    [
      { id: 'deepseek-v4.1-flash-1214', name: '不该覆盖' },
      { id: 'gateway-only-model', name: 'Gateway-Only' },
    ],
  )
  const find = (id: string) => merged.find((entry) => entry.id === id)

  assert.equal(find('deepseek-v4.1-flash-1214')?.name, 'DeepSeek-V4.1-Flash-1214（缓存）')
  assert.deepEqual(find('deepseek-v4.1-flash-1214')?.efforts, ['light', 'high'])
  // 缓存没有描述，保留内置的中文说明。
  assert.ok(find('deepseek-v4.1-flash-1214')?.description, '缓存条目应继承内置描述')
  assert.equal(find('cache-only-model')?.name, 'Cache-Only')
  assert.equal(find('gateway-only-model')?.name, 'Gateway-Only')
  // 网关条目只能补缺，不能覆盖已知的显示名。
  assert.equal(find('deepseek-v4.1-flash-1214')?.name === '不该覆盖', false)
})

test('TraeCatalog.refresh 合并缓存与网关，并夹住上下文窗口', async () => {
  const cached = [
    {
      id: 'deepseek-v4.1-flash-1214',
      name: 'DeepSeek-V4.1-Flash-1214',
      contextWindow: 1_000_000,
      efforts: ['light', 'high', 'extra_high'],
      defaultEffort: 'high',
    },
  ]
  const catalog = new TraeCatalog({
    upstream: { models: async () => [{ id: 'gateway-only-model', name: 'Gateway-Only' }] },
    cache: { read: async () => cached },
  })

  assert.ok(catalog.cacheReadAt === 0, '刷新前没有读过缓存')
  await catalog.refresh()

  assert.ok(catalog.cacheReadAt > 0, '刷新应记录缓存读取时间')
  assert.equal(catalog.find('deepseek-v4.1-flash-1214')?.name, 'DeepSeek-V4.1-Flash-1214')
  assert.equal(catalog.find('gateway-only-model')?.name, 'Gateway-Only')
  // 网关约 256K 的请求上限要求对外统一按 200K 上报。
  assert.equal(catalog.capacity('deepseek-v4.1-flash-1214').contextWindow, 200_000)
  assert.equal(catalog.capacity('unknown-model').contextWindow, 200_000)
})

test('TraeCatalog.refresh 在缓存失败时仍使用内置目录', async () => {
  const catalog = new TraeCatalog({
    upstream: { models: async () => [] },
    cache: {
      read: async () => {
        throw new Error('db 打不开')
      },
    },
  })
  await catalog.refresh()
  assert.equal(catalog.cacheReadAt, 0)
  assert.equal(catalog.entries.length, FALLBACK_MODELS.length)
  assert.ok(catalog.find('deepseek-v4.1-flash-1214'))
})

test('TraeCatalog.refresh 在网关失败时保留缓存结果并抛出', async () => {
  const catalog = new TraeCatalog({
    upstream: {
      models: async () => {
        throw new Error('网关 500')
      },
    },
    cache: { read: async () => [{ id: 'deepseek-v4.1-flash-1214', name: 'DeepSeek-V4.1-Flash-1214' }] },
  })
  await assert.rejects(() => catalog.refresh(), /网关 500/)
  assert.equal(catalog.find('deepseek-v4.1-flash-1214')?.name, 'DeepSeek-V4.1-Flash-1214')
  assert.ok(catalog.refreshedAt > 0)
})

test('list 与 find 的模型 id 与显示名一一对应', () => {
  const catalog = new TraeCatalog({ upstream: { models: async () => [] } })
  const models = catalog.list()
  assert.equal(models.length, FALLBACK_MODELS.length)
  for (const model of models) {
    assert.equal(model.provider, 'trae')
    assert.equal(model.name, catalog.find(model.id)?.name)
    assert.deepEqual(model.inputModalities, ['text'])
  }
})
