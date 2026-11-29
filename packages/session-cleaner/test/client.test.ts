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
  useMemo: (fn: () => unknown) => fn(),
  useEffect: () => {},
  useRef: () => ({ current: null }),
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

test('session-cleaner client half', () => {
  let active: 'zh' | 'en' = 'zh'
  const dictionaries: Record<string, Record<string, Record<string, string>>> = {}
  const snapshot = <T>(value: T) => ({
    getSnapshot: () => value,
    subscribe: () => () => {},
  })

  const locale = {
    register(namespace: string, dicts: Record<string, Record<string, string>>) {
      dictionaries[namespace] = dicts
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
  let contribution:
    | { resolve(target: { sessionId: string; displayTitle?: string }): Array<{ label: string }> }
    | undefined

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
    contextMenus: {
      register: (input: { resolve(target: { sessionId: string; displayTitle?: string }): Array<{ label: string }> }) => {
        contribution = input
        return () => {}
      },
      notify: () => {},
    },
    sessions: {
      list: snapshot({
        ids: ['s1'],
        byId: { s1: { id: 's1', title: '示例', origin: 'root', updatedAt: Date.now() } },
      }),
      refresh: async () => {},
    },
    workspaces: { list: snapshot({ items: [], archivedSessionIds: [] }) },
    layout: { selectPanel: () => {} },
    get: () => undefined,
  } as unknown as ClientContext

  const plugin = createPlugin(fakeReact)
  assert.deepEqual(plugin.inject, ['slots', 'locale', 'sessions', 'workspaces', 'contextMenus', 'layout'])
  plugin.apply(ctx)

  assert.ok(dictionaries.sessionCleaner?.zh, 'zh dictionary registered')
  assert.ok(dictionaries.sessionCleaner?.en, 'en dictionary registered')
  assert.deepEqual(
    registrations.map((entry) => entry.options.name).sort(),
    ['contextMenu.icon', 'main', 'shell.overlay', 'sidebar.panellist'],
  )

  const panelListEntry = registrations.find((entry) => entry.options.name === 'sidebar.panellist')
  assert.ok(panelListEntry)
  const resolvePanelLabel = panelListEntry.options.label
  assert.equal(typeof resolvePanelLabel, 'function', 'sidebar label must be a function')
  assert.equal((resolvePanelLabel as () => string)(), '会话管理')

  assert.ok(contribution)
  assert.equal(contribution.resolve({ sessionId: 's1', displayTitle: '示例' })[0]?.label, '删除会话')
  active = 'en'
  assert.equal(contribution.resolve({ sessionId: 's1', displayTitle: '示例' })[0]?.label, 'Delete session')
  assert.equal((resolvePanelLabel as () => string)(), 'Sessions')

  const panelEntry = registrations.find((entry) => entry.options.name === 'main')
  assert.ok(panelEntry)
  const renderPanel = panelEntry.component as unknown as () => unknown

  active = 'zh'
  let texts = collectText(renderPanel())
  for (const expected of ['会话管理', '会话', '回收站', '刷新', '示例']) {
    assert.ok(texts.includes(expected), `zh panel should render ${expected}`)
  }

  active = 'en'
  texts = collectText(renderPanel())
  for (const expected of ['Session manager', 'Sessions', 'Trash', 'Refresh']) {
    assert.ok(texts.includes(expected), `en panel should render ${expected}`)
  }
})
