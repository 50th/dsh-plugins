import assert from 'node:assert/strict'
import test from 'node:test'
import type * as ReactTypes from 'react'
import type { ClientContext, PluginReact } from '../src/client/index.ts'
import { createPlugin } from '../src/client/index.ts'

const fakeReact = {
  Fragment: 'Fragment',
  createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props, children }),
  useState: (initial: unknown) => {
    const value = typeof initial === 'function' ? (initial as () => unknown)() : initial
    return [value, () => {}]
  },
  useCallback: (fn: unknown) => fn,
  useEffect: () => {},
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
} as unknown as PluginReact

function collectText(node: unknown, out: string[] = []): string[] {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (Array.isArray(node)) {
    for (const child of node) collectText(child, out)
    return out
  }
  if (typeof node === 'object' && 'children' in node) {
    for (const child of (node as { children: unknown[] }).children) collectText(child, out)
  }
  return out
}

test('trae-provider client half', () => {
  let active: 'zh' | 'en' = 'zh'
  const dictionaries: Record<string, Record<string, Record<string, string>>> = {}

  const locale = {
    register(namespace: string, dicts: Record<string, Record<string, string>>) {
      dictionaries[namespace] = dicts
      return () => {}
    },
    bind(namespace: string) {
      return (key: string, params?: Record<string, unknown>) => {
        const dict = dictionaries[namespace]?.[active] ?? dictionaries[namespace]?.en
        let value = dict?.[key] ?? key
        if (params !== undefined) {
          value = value.replace(/\{(\w+)\}/g, (match, name: string) =>
            name in params ? String(params[name]) : match,
          )
        }
        return value
      }
    },
    getSnapshot: () => ({ active }),
    subscribe: () => () => {},
  }

  interface Registration {
    options: Record<string, unknown>
    component: ReactTypes.ComponentType<Record<string, unknown>>
  }
  const registrations: Registration[] = []

  const ctx = {
    locale,
    effect: (callback: () => void | (() => void)) => callback(),
    slots: {
      inject: (_name: string, callback: () => void | (() => void)) => callback(),
      register: (options: Record<string, unknown>, component: ReactTypes.ComponentType<any>) => {
        registrations.push({ options, component })
        return () => {}
      },
    },
  } as unknown as ClientContext

  const plugin = createPlugin(fakeReact)
  assert.deepEqual(plugin.inject, ['slots', 'locale'])
  plugin.apply(ctx)

  assert.ok(dictionaries.traeProvider?.zh, 'zh dictionary registered')
  assert.ok(dictionaries.traeProvider?.en, 'en dictionary registered')

  // 不再注册侧栏底部徽标，改为「会话管理」同级的侧栏入口 + 主面板。
  assert.equal(registrations.length, 2)
  const entry = registrations[0]!
  assert.equal(entry.options.name, 'sidebar.panellist')
  assert.equal(entry.options.id, 'trae-provider')
  assert.equal(entry.options.order, 61)
  assert.equal(typeof entry.options.label, 'function')
  assert.equal((entry.options.label as () => string)(), 'Trae')

  const panel = registrations[1]!
  assert.equal(panel.options.name, 'main')
  assert.equal(panel.options.key, 'trae-provider')

  const render = panel.component as unknown as () => unknown

  active = 'zh'
  let texts = collectText(render())
  assert.ok(texts.includes('Trae'), '面板标题应显示 Trae')
  assert.ok(texts.includes('积分'), '应包含积分区块')
  assert.ok(texts.includes('模型'), '应包含模型区块')
  assert.ok(texts.includes('读取中…'), '初始状态应显示中文读取中')
  // 积分/模型卡片默认折叠：数据未就绪时积分强制展开（显示读取中），
  // 但模型卡片收起，因此空态文案不应出现。
  assert.ok(!texts.includes('暂无数据'), '模型卡片默认折叠，不应渲染空态内容')

  active = 'en'
  texts = collectText(render())
  assert.ok(texts.includes('Credits'), '语言切换后应显示英文 Credits')
  assert.ok(texts.includes('Models'), '语言切换后应显示英文 Models')
})
