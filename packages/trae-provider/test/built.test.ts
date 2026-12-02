import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'
import type { PluginReact } from '../src/client/index.ts'

const fakeReact = {
  createElement: () => null,
  Fragment: 'Fragment',
  useState: (initial: unknown) => [initial, () => {}],
  useCallback: (fn: unknown) => fn,
  useEffect: () => {},
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
} as unknown as PluginReact

test('built artifacts keep the DSH loader contract', async () => {
  const clientCode = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  let captured:
    | { id: string; factory(require: (name: string) => unknown): { inject: string[]; apply: unknown } }
    | undefined
  const context = {
    fetch: () => Promise.resolve({}),
    window: {
      __ModuleLoader__: {
        load(entry: typeof captured) {
          captured = entry
        },
      },
    },
  }
  vm.runInNewContext(clientCode, context)
  assert.ok(captured, 'client.js should register a module')
  assert.equal(captured.id, '@local/trae-provider')
  const plugin = captured.factory((name) => {
    assert.equal(name, 'react')
    return fakeReact
  })
  assert.ok(Array.isArray(plugin.inject))
  assert.equal(typeof plugin.apply, 'function')

  // @ts-expect-error index.js 由 pnpm build 生成，类型检查时可能尚不存在
  const host = (await import('../index.js')) as { name?: string; inject?: string[]; apply?: unknown }
  assert.equal(host.name, 'trae-provider')
  assert.deepEqual(host.inject, ['llm'])
  assert.equal(typeof host.apply, 'function')
})
