import assert from 'node:assert/strict'
import test from 'node:test'
import type * as ReactTypes from 'react'
import type { ClientContext, PluginReact } from '../src/client/index.ts'
import { createPlugin } from '../src/client/index.ts'

interface TreeNode {
  type: unknown
  props: Record<string, any> | null
  children: unknown[]
}

function depsEqual(left: readonly unknown[], right: readonly unknown[]): boolean {
  return left.length === right.length && left.every((value, index) => Object.is(value, right[index]))
}

/** 把树上的 ref 指向测试替身元素，模拟 React 提交 DOM 后再执行副作用。 */
function assignRefs(tree: unknown, host: (node: TreeNode) => unknown): void {
  for (const node of collectNodes(tree)) {
    if (typeof node.type !== 'string') continue
    const ref = node.props?.ref
    if (ref === null || typeof ref !== 'object') continue
    const value = host(node)
    if (value !== undefined) (ref as { current: unknown }).current = value
  }
}

/** 轻量 Hook 运行器：只覆盖本插件用到的 React 成员，用于验证数据加载与交互。 */
function createHarness(host?: (node: TreeNode) => unknown) {
  interface HookSlot {
    value?: unknown
    deps?: readonly unknown[]
    cleanup?: (() => void) | void
  }
  let slots: HookSlot[] = []
  let index = 0
  let component: ((componentProps: Record<string, unknown>) => unknown) | null = null
  let props: Record<string, unknown> = {}
  let lastTree: unknown = null
  let pendingEffects: Array<{ slot: HookSlot; fn: () => void | (() => void) }> = []

  function rerender(): unknown {
    assert.ok(component)
    index = 0
    lastTree = component(props)
    if (host !== undefined) assignRefs(lastTree, host)
    const effects = pendingEffects
    pendingEffects = []
    for (const effect of effects) {
      effect.slot.cleanup?.()
      effect.slot.cleanup = effect.fn()
    }
    return lastTree
  }

  const React = {
    Fragment: 'Fragment',
    createElement: (type: unknown, elementProps: unknown, ...children: unknown[]): TreeNode => ({
      type,
      props: (elementProps ?? null) as Record<string, any> | null,
      children,
    }),
    useState: (initial: unknown) => {
      const slot = slots[index++] ?? (slots[index - 1] = {})
      if (!('value' in slot)) slot.value = typeof initial === 'function' ? (initial as () => unknown)() : initial
      const setState = (updater: unknown): void => {
        const previous = slot.value
        slot.value = typeof updater === 'function' ? (updater as (value: unknown) => unknown)(previous) : updater
      }
      return [slot.value, setState]
    },
    useRef: (initial: unknown) => {
      const slot = slots[index++] ?? (slots[index - 1] = {})
      if (!('value' in slot)) slot.value = { current: initial }
      return slot.value
    },
    useCallback: (fn: unknown, deps?: readonly unknown[]) => {
      const slot = slots[index++] ?? (slots[index - 1] = {})
      if (slot.value === undefined || deps === undefined || slot.deps === undefined || !depsEqual(slot.deps, deps)) {
        slot.value = fn
        slot.deps = deps
      }
      return slot.value
    },
    useEffect: (fn: () => void | (() => void), deps?: readonly unknown[]) => {
      const slot = slots[index++] ?? (slots[index - 1] = {})
      if (deps === undefined || slot.deps === undefined || !depsEqual(slot.deps, deps)) {
        slot.deps = deps
        pendingEffects.push({ slot, fn })
      }
    },
  }

  return {
    react: React as unknown as PluginReact,
    mount(target: ReactTypes.ComponentType<any>, targetProps: Record<string, unknown>): void {
      slots = []
      index = 0
      pendingEffects = []
      component = target as unknown as (componentProps: Record<string, unknown>) => unknown
      props = targetProps
      rerender()
    },
    /** 模拟父组件以新的 props 重渲染，保留 hook 状态并触发依赖变化。 */
    update(targetProps: Record<string, unknown>): void {
      props = targetProps
      rerender()
    },
    rerender,
    tree(): unknown {
      return lastTree
    },
    dispose(): void {
      for (const slot of slots) slot.cleanup?.()
    },
  }
}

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

function collectNodes(node: unknown, out: TreeNode[] = []): TreeNode[] {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, out)
    return out
  }
  if (!('type' in node) || !('children' in node)) return out
  const current = node as TreeNode
  out.push(current)
  for (const child of current.children) collectNodes(child, out)
  return out
}

function findButton(tree: unknown, text: string): TreeNode | undefined {
  return collectNodes(tree).find(
    (node) => node.type === 'button' && collectText(node).some((value) => value === text),
  )
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

/** 测试用最小 DOM：模拟聊天滚动容器、轮次行与面板列表的几何关系。 */
interface RectLike {
  top: number
  bottom: number
  height: number
  left: number
  right: number
  width: number
}

function rectOf(top: number, height: number): RectLike {
  return { top, bottom: top + height, height, left: 0, right: 100, width: 100 }
}

class FakeScroller {
  scrollTop = 0
  scrollHeight: number
  rows: FakeTurnRow[] = []
  dispatched: string[] = []
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>()

  constructor(readonly clientHeight: number, scrollHeight: number) {
    this.scrollHeight = scrollHeight
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const set = this.listeners.get(type) ?? new Set()
    set.add(listener)
    this.listeners.set(type, set)
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  emit(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener({ type, target: this })
  }

  dispatchEvent(event: { type: string }): boolean {
    this.dispatched.push(event.type)
    this.emit(event.type)
    return true
  }

  getBoundingClientRect(): RectLike {
    return rectOf(100, this.clientHeight)
  }

  querySelectorAll(selector: string): FakeTurnRow[] {
    return selector === '[data-chat-turn]' ? this.rows : []
  }

  closest(): null {
    return null
  }
}

class FakeTurnRow {
  hidden = false
  parentTurn: FakeTurnRow | null = null

  constructor(
    readonly turn: number,
    readonly contentTop: number,
    private readonly scroller: FakeScroller,
  ) {}

  getAttribute(name: string): string | null {
    return name === 'data-chat-turn' ? String(this.turn) : null
  }

  closest(selector: string): FakeTurnRow | null {
    if (selector === '[hidden]') {
      return this.hidden || this.parentTurn?.hidden === true ? this : null
    }
    if (selector === '[data-chat-turn]') return this.parentTurn ?? this
    return null
  }

  getBoundingClientRect(): RectLike {
    // 视口坐标：滚动容器顶部位于 100，行位置随 scrollTop 滚动。
    return rectOf(100 + this.contentTop - this.scroller.scrollTop, 30)
  }
}

function makePanelList(turnNumbers: number[]) {
  const rowHeight = 40
  const state = { scrollTop: 0 }
  const rows = turnNumbers.map((turn, index) => ({
    getAttribute: (name: string) => (name === 'data-si-turn' ? String(turn) : null),
    getBoundingClientRect: (): RectLike => rectOf(index * rowHeight - state.scrollTop, 30),
  }))
  const list = {
    get scrollTop() { return state.scrollTop },
    set scrollTop(value: number) { state.scrollTop = value },
    getBoundingClientRect: (): RectLike => rectOf(0, 166),
    querySelectorAll: (selector: string) => (selector === '[data-si-turn]' ? rows : []),
  }
  return { rows, list }
}

type FakePanelList = ReturnType<typeof makePanelList>['list']

/** 把组件里的 section / list ref 映射到测试替身，模拟 DOM 已提交。 */
function domHost(scroller: FakeScroller, list?: FakePanelList): (node: TreeNode) => unknown {
  const root = { closest: (selector: string) => (selector === '[data-conversation-scroll]' ? scroller : null) }
  return (node: TreeNode) => {
    if (node.props?.className === 'si-section') return root
    if (node.props?.className === 'si-list' && list !== undefined) return list
    return undefined
  }
}

/** 拦截面板请求，返回恢复函数；测试结束后必须还原全局 fetch。 */
function installFetch(turns: Array<{ turn: number; seq: number }>): () => void {
  const original = globalThis.fetch
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    async json() {
      return {
        sessionId: 's1',
        turns: turns.map(({ turn, seq }) => ({
          turn,
          seq,
          inputs: [{ seq: seq + 1, time: seq, text: `输入 ${turn}`, images: 0, files: 0 }],
        })),
      }
    },
  })) as unknown as typeof fetch
  return () => { globalThis.fetch = original }
}

function rowButtons(tree: unknown): TreeNode[] {
  return collectNodes(tree).filter(
    (node) => node.type === 'button' && typeof node.props?.['data-si-turn'] === 'string',
  )
}

function activeTurns(tree: unknown): string[] {
  return rowButtons(tree)
    .filter((node) => typeof node.props?.className === 'string' && node.props.className.includes('si-row-active'))
    .map((node) => node.props?.['data-si-turn'] as string)
}

function rowButton(tree: unknown, turn: number): TreeNode | undefined {
  return rowButtons(tree).find((node) => node.props?.['data-si-turn'] === String(turn))
}

function makeLocale() {
  let active: 'zh' | 'en' = 'zh'
  const dictionaries: Record<string, Record<string, Record<string, string>>> = {}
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
  return {
    locale,
    dictionaries,
    setActive(value: 'zh' | 'en') {
      active = value
    },
  }
}

function makeContext(locale: ReturnType<typeof makeLocale>['locale'], sessions?: unknown) {
  interface Registration {
    options: Record<string, unknown>
    component: ReactTypes.ComponentType<any>
  }
  const registrations: Registration[] = []
  const ctx = {
    locale,
    sessions,
    effect: (callback: () => void | (() => void)) => callback(),
    slots: {
      inject: (_name: string, callback: () => void | (() => void)) => callback(),
      register: (options: Record<string, unknown>, component: ReactTypes.ComponentType<any>) => {
        registrations.push({ options, component })
        return () => {}
      },
    },
  } as unknown as ClientContext
  return { ctx, registrations }
}

test('session-inputs client registers a localized session panel section', async () => {
  const originalFetch = globalThis.fetch
  const requests: string[] = []
  const requestHeaders: Array<Record<string, string> | undefined> = []
  let conditional = false
  const etagHeaders = { get: (name: string) => (name.toLowerCase() === 'etag' ? '"v1"' : null) }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(String(input))
    requestHeaders.push(init?.headers as Record<string, string> | undefined)
    if (conditional) {
      return { ok: true, status: 304, headers: etagHeaders }
    }
    return {
      ok: true,
      status: 200,
      headers: etagHeaders,
      async json() {
        return {
          sessionId: 's1',
          turns: [
            {
              turn: 1,
              seq: 10,
              inputs: [
                { seq: 11, time: 1, text: '第一轮输入\n第二行\n第三行\n第四行\n第五行', images: 1, files: 1 },
                { seq: 12, time: 2, text: '同轮转向补充', images: 0, files: 0 },
              ],
            },
            {
              turn: 2,
              seq: 20,
              inputs: [{ seq: 21, time: 3, text: '第二轮输入', images: 0, files: 0 }],
            },
          ],
        }
      },
    }
  }) as unknown as typeof fetch

  try {
    const harness = createHarness()
    const locale = makeLocale()
    const plugin = createPlugin(harness.react)
    assert.deepEqual(plugin.inject, ['slots', 'locale', 'sessions'])
    const { ctx, registrations } = makeContext(locale.locale)
    plugin.apply(ctx)

    assert.ok(locale.dictionaries.sessionInputs?.zh, 'zh dictionary registered')
    assert.ok(locale.dictionaries.sessionInputs?.en, 'en dictionary registered')
    assert.equal(registrations.length, 1)
    const registration = registrations[0]
    assert.equal(registration.options.name, 'conversation.session.panel.section')
    assert.equal(registration.options.id, 'session-inputs')
    assert.equal(registration.options.order, 50)
    const resolveLabel = registration.options.label
    assert.equal(typeof resolveLabel, 'function', 'section label must be a function')
    assert.equal((resolveLabel as () => string)(), '会话输入')
    locale.setActive('en')
    assert.equal((resolveLabel as () => string)(), 'Session inputs')
    locale.setActive('zh')

    harness.mount(registration.component, { sessionId: 's1' })
    let texts = collectText(harness.tree())
    assert.ok(texts.includes('加载中…'), 'initial state shows loading')
    const loadingSection = collectNodes(harness.tree()).find((node) => node.props?.className === 'si-section')
    assert.ok(loadingSection?.props?.ref, 'loading state keeps the root ref')

    await flush()
    harness.rerender()
    texts = collectText(harness.tree())
    assert.ok(requests.some((url) => url === '/plugins/session-inputs/turns?sessionId=s1'))
    for (const expected of ['2 轮 · 3 条输入', '第 1 轮', '第 2 轮', '↳', '第一轮输入', '同轮转向补充', '第二轮输入', '1 张图片 · 1 个文件']) {
      assert.ok(texts.includes(expected) || texts.some((value) => value.includes(expected)), `zh section should render ${expected}`)
    }

    // 每轮输入单行展示：完整内容放在 title，过长文本省略隐藏而不换行；列表固定为 5 轮高度并可滚动。
    const textNode = collectNodes(harness.tree()).find((node) => node.props?.className === 'si-text')
    assert.equal(textNode?.props?.title, '第一轮输入\n第二行\n第三行\n第四行\n第五行')
    assert.ok(collectNodes(harness.tree()).some((node) => node.props?.className === 'si-list'), 'turns render inside a scrollable list')
    const cssText = collectText(harness.tree()).join('\n')
    assert.ok(cssText.includes('.si-list {') && cssText.includes('height: 166px') && !cssText.includes('max-height: 166px') && cssText.includes('overflow-y: auto'))
    assert.ok(cssText.includes('.si-text {') && cssText.includes('text-overflow: ellipsis') && cssText.includes('white-space: nowrap'))

    // 手动刷新携带 ETag；宿主返回 304 时保留已加载内容。
    conditional = true
    findButton(harness.tree(), '刷新')?.props?.onClick?.()
    await flush()
    harness.rerender()
    texts = collectText(harness.tree())
    assert.ok(texts.some((value) => value.includes('第一轮输入')), 'not-modified response keeps loaded turns')
    assert.equal(requests.length, 2)
    assert.equal(requestHeaders[1]?.['If-None-Match'], '"v1"')

    locale.setActive('en')
    harness.rerender()
    texts = collectText(harness.tree())
    for (const expected of ['2 turns · 3 inputs', 'Turn 1', 'Turn 2']) {
      assert.ok(texts.includes(expected), `en section should render ${expected}`)
    }
    harness.dispose()

    // 空会话与缺少 sessionId 时不渲染内容
    const emptyHarness = createHarness()
    const emptyPlugin = createPlugin(emptyHarness.react)
    const emptyLocale = makeLocale()
    const emptyCtx = makeContext(emptyLocale.locale)
    emptyPlugin.apply(emptyCtx.ctx)
    emptyHarness.mount(emptyCtx.registrations[0].component, { sessionId: '' })
    assert.equal(emptyHarness.tree(), null)
    emptyHarness.dispose()
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('session-inputs client shows an error and recovers on retry', async () => {
  const originalFetch = globalThis.fetch
  let fail = true
  globalThis.fetch = (async () => {
    if (fail) {
      return {
        ok: false,
        status: 500,
        async json() {
          return { error: 'boom' }
        },
      }
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return { sessionId: 's1', turns: [{ turn: 1, seq: 10, inputs: [{ seq: 11, time: 1, text: '恢复后的输入', images: 0, files: 0 }] }] }
      },
    }
  }) as unknown as typeof fetch

  try {
    const harness = createHarness()
    const locale = makeLocale()
    const plugin = createPlugin(harness.react)
    const { ctx, registrations } = makeContext(locale.locale)
    plugin.apply(ctx)
    harness.mount(registrations[0].component, { sessionId: 's1' })
    await flush()
    harness.rerender()
    let texts = collectText(harness.tree())
    assert.ok(texts.some((value) => value.includes('加载失败：boom')), 'error message is shown')
    const errorSection = collectNodes(harness.tree()).find((node) => node.props?.className === 'si-section')
    assert.ok(errorSection?.props?.ref, 'error state keeps the root ref')
    assert.ok(findButton(harness.tree(), '重试'), 'retry control is shown')

    fail = false
    findButton(harness.tree(), '重试')?.props?.onClick?.()
    await flush()
    harness.rerender()
    texts = collectText(harness.tree())
    assert.ok(texts.includes('恢复后的输入'), 'retry loads the data')
    harness.dispose()
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('session-inputs client jumps to a loaded turn and syncs selection with the chat scroll', async () => {
  const scroller = new FakeScroller(300, 1000)
  const turn1 = new FakeTurnRow(1, 0, scroller)
  const turn2 = new FakeTurnRow(2, 200, scroller)
  const turn3 = new FakeTurnRow(3, 420, scroller)
  const hidden = new FakeTurnRow(4, 600, scroller)
  hidden.hidden = true
  const nested = new FakeTurnRow(2, 700, scroller)
  nested.parentTurn = turn3
  scroller.rows = [turn1, turn2, turn3, hidden, nested]
  const harness = createHarness(domHost(scroller))
  const restore = installFetch([{ turn: 1, seq: 10 }, { turn: 2, seq: 20 }, { turn: 3, seq: 30 }])
  try {
    const locale = makeLocale()
    const plugin = createPlugin(harness.react)
    const { ctx, registrations } = makeContext(locale.locale)
    plugin.apply(ctx)
    harness.mount(registrations[0].component, { sessionId: 's1' })
    await flush()
    harness.rerender()
    harness.rerender()

    let tree = harness.tree()
    assert.deepEqual(activeTurns(tree), ['1'], 'reading line selects the first turn at the top')
    assert.equal(rowButton(tree, 1)?.props?.['aria-current'], 'true')
    assert.equal(rowButton(tree, 1)?.props?.title, '跳转到第 1 轮')
    assert.equal(rowButton(tree, 2)?.props?.['aria-current'], undefined)

    // 点击已加载轮次：对齐到目标行（contentTop - 24）并选中目标轮次。
    rowButton(tree, 3)?.props?.onClick?.()
    // 浏览器会异步派发 scroll；这里手动派发，验证插件随后立即通知原生结束跟随。
    scroller.emit('scroll')
    await flush()
    assert.deepEqual(scroller.dispatched, ['scrollend'], 'jump settles native follow exactly once')
    harness.rerender()
    tree = harness.tree()
    assert.equal(scroller.scrollTop, 396)
    assert.deepEqual(activeTurns(tree), ['3'])
    assert.equal(rowButton(tree, 3)?.props?.['aria-current'], 'true')

    // 滚动到其他位置：落点失效，按阅读线选中对应轮次；隐藏行与分组内成员行不参与。
    scroller.scrollTop = 200
    scroller.emit('scroll')
    harness.rerender()
    tree = harness.tree()
    assert.deepEqual(activeTurns(tree), ['2'])

    // 滚动到底部附近：跟随尾部时选中最新轮次。
    scroller.scrollTop = 700
    scroller.emit('scroll')
    harness.rerender()
    tree = harness.tree()
    assert.deepEqual(activeTurns(tree), ['3'])

    // 对齐目标夹在滚动范围内：顶部行归零。
    scroller.scrollTop = 500
    rowButton(tree, 1)?.props?.onClick?.()
    harness.rerender()
    assert.equal(scroller.scrollTop, 0)
    assert.deepEqual(activeTurns(harness.tree()), ['1'])

    // 英文标题
    locale.setActive('en')
    harness.rerender()
    assert.equal(rowButton(harness.tree(), 3)?.props?.title, 'Jump to turn 3')
  } finally {
    restore()
    harness.dispose()
  }
})

test('session-inputs client pages history before jumping to an unloaded turn', async () => {
  const scroller = new FakeScroller(300, 1000)
  scroller.rows = [new FakeTurnRow(1, 0, scroller)]
  const added = [new FakeTurnRow(2, 200, scroller), new FakeTurnRow(3, 420, scroller)]
  const requested: number[] = []
  const sessions = {
    binding(sessionId: string) {
      assert.equal(sessionId, 's1')
      return {
        session: {
          async loadThrough(seq: number) {
            requested.push(seq)
            scroller.rows.push(...added)
          },
        },
      }
    },
  }
  const harness = createHarness(domHost(scroller))
  const restore = installFetch([{ turn: 1, seq: 10 }, { turn: 2, seq: 20 }, { turn: 3, seq: 30 }])
  try {
    const locale = makeLocale()
    const plugin = createPlugin(harness.react)
    const { ctx, registrations } = makeContext(locale.locale, sessions)
    plugin.apply(ctx)
    harness.mount(registrations[0].component, { sessionId: 's1' })
    await flush()
    harness.rerender()
    harness.rerender()

    rowButton(harness.tree(), 3)?.props?.onClick?.()
    await flush()
    await flush()
    await flush()
    harness.rerender()
    const tree = harness.tree()
    assert.deepEqual(requested, [30], 'paging uses the turn/start seq')
    assert.equal(scroller.scrollTop, 396)
    assert.deepEqual(activeTurns(tree), ['3'])
  } finally {
    restore()
    harness.dispose()
  }
})

test('session-inputs client falls back to the next loaded turn when paging fails', async () => {
  const scroller = new FakeScroller(300, 1000)
  const turn1 = new FakeTurnRow(1, 0, scroller)
  const turn4 = new FakeTurnRow(4, 900, scroller)
  scroller.rows = [turn1, turn4]
  const requested: number[] = []
  const sessions = {
    binding: () => ({
      session: {
        async loadThrough(seq: number) {
          requested.push(seq)
          throw new Error('history unavailable')
        },
      },
    }),
  }
  const harness = createHarness(domHost(scroller))
  const restore = installFetch([
    { turn: 1, seq: 10 },
    { turn: 2, seq: 20 },
    { turn: 3, seq: 30 },
    { turn: 4, seq: 40 },
  ])
  try {
    const locale = makeLocale()
    const plugin = createPlugin(harness.react)
    const { ctx, registrations } = makeContext(locale.locale, sessions)
    plugin.apply(ctx)
    harness.mount(registrations[0].component, { sessionId: 's1' })
    await flush()
    harness.rerender()
    harness.rerender()

    rowButton(harness.tree(), 3)?.props?.onClick?.()
    await flush()
    await flush()
    await flush()
    harness.rerender()
    assert.deepEqual(requested, [30])
    // 未加载目标轮次时退到其后最近已加载轮次，并夹在滚动范围内。
    assert.equal(scroller.scrollTop, 700)
    assert.deepEqual(activeTurns(harness.tree()), ['4'])
  } finally {
    restore()
    harness.dispose()
  }
})

test('session-inputs client keeps the selected turn visible inside the panel list', async () => {
  const scroller = new FakeScroller(300, 1000)
  scroller.rows = [new FakeTurnRow(1, 0, scroller), new FakeTurnRow(6, 500, scroller)]
  const panel = makePanelList([1, 2, 3, 4, 5, 6])
  const harness = createHarness(domHost(scroller, panel.list))
  const restore = installFetch([
    { turn: 1, seq: 10 },
    { turn: 2, seq: 20 },
    { turn: 3, seq: 30 },
    { turn: 4, seq: 40 },
    { turn: 5, seq: 50 },
    { turn: 6, seq: 60 },
  ])
  try {
    const locale = makeLocale()
    const plugin = createPlugin(harness.react)
    const { ctx, registrations } = makeContext(locale.locale)
    plugin.apply(ctx)
    harness.mount(registrations[0].component, { sessionId: 's1' })
    await flush()
    harness.rerender()
    harness.rerender()
    assert.equal(panel.list.scrollTop, 0)

    // 选中列表外的轮次时，最小幅度滚动使其进入可视区。
    rowButton(harness.tree(), 6)?.props?.onClick?.()
    harness.rerender()
    assert.equal(scroller.scrollTop, 476)
    assert.equal(panel.list.scrollTop, 64)
    assert.deepEqual(activeTurns(harness.tree()), ['6'])

    // 回到顶部轮次时，列表也滚回对应行。
    rowButton(harness.tree(), 1)?.props?.onClick?.()
    harness.rerender()
    assert.equal(scroller.scrollTop, 0)
    assert.equal(panel.list.scrollTop, 0)
    assert.deepEqual(activeTurns(harness.tree()), ['1'])
  } finally {
    restore()
    harness.dispose()
  }
})

test('session-inputs client tolerates missing chat DOM and missing sessions', async () => {
  const harness = createHarness()
  const restore = installFetch([{ turn: 1, seq: 10 }, { turn: 2, seq: 20 }])
  try {
    const locale = makeLocale()
    const plugin = createPlugin(harness.react)
    const { ctx, registrations } = makeContext(locale.locale)
    plugin.apply(ctx)
    harness.mount(registrations[0].component, { sessionId: 's1' })
    await flush()
    harness.rerender()
    harness.rerender()
    const tree = harness.tree()
    assert.deepEqual(activeTurns(tree), [], 'no chat scroller means no active turn')
    assert.doesNotThrow(() => { rowButton(tree, 2)?.props?.onClick?.() })
    await flush()
    harness.rerender()
    assert.deepEqual(activeTurns(harness.tree()), [])
  } finally {
    restore()
    harness.dispose()
  }

  // 有聊天容器但未注入 sessions：点击未加载轮次不抛错、不移动滚动位置。
  const scroller = new FakeScroller(300, 1000)
  scroller.rows = [new FakeTurnRow(1, 0, scroller)]
  const harness2 = createHarness(domHost(scroller))
  const restore2 = installFetch([{ turn: 1, seq: 10 }, { turn: 2, seq: 20 }])
  try {
    const locale = makeLocale()
    const plugin = createPlugin(harness2.react)
    const { ctx, registrations } = makeContext(locale.locale)
    plugin.apply(ctx)
    harness2.mount(registrations[0].component, { sessionId: 's1' })
    await flush()
    harness2.rerender()
    harness2.rerender()
    assert.doesNotThrow(() => { rowButton(harness2.tree(), 2)?.props?.onClick?.() })
    await flush()
    harness2.rerender()
    assert.equal(scroller.scrollTop, 0)
    assert.deepEqual(activeTurns(harness2.tree()), ['1'])
  } finally {
    restore2()
    harness2.dispose()
  }
})

test('session-inputs client waits for paged rows committed after loadThrough settles', async () => {
  const scroller = new FakeScroller(300, 1000)
  scroller.rows = [new FakeTurnRow(1, 0, scroller)]
  const added = [new FakeTurnRow(2, 200, scroller), new FakeTurnRow(3, 420, scroller)]
  const sessions = {
    binding: () => ({
      session: {
        async loadThrough() {
          // DOM 提交晚于 loadThrough 的 resolve，模拟分页渲染延迟。
          setTimeout(() => { scroller.rows.push(...added) }, 20)
        },
      },
    }),
  }
  const harness = createHarness(domHost(scroller))
  const restore = installFetch([{ turn: 1, seq: 10 }, { turn: 2, seq: 20 }, { turn: 3, seq: 30 }])
  try {
    const locale = makeLocale()
    const plugin = createPlugin(harness.react)
    const { ctx, registrations } = makeContext(locale.locale, sessions)
    plugin.apply(ctx)
    harness.mount(registrations[0].component, { sessionId: 's1' })
    await flush()
    harness.rerender()
    harness.rerender()

    rowButton(harness.tree(), 3)?.props?.onClick?.()
    await new Promise((resolve) => setTimeout(resolve, 80))
    harness.rerender()
    const tree = harness.tree()
    assert.equal(scroller.scrollTop, 396, 'lands on the exact target after delayed commit')
    assert.deepEqual(activeTurns(tree), ['3'])
  } finally {
    restore()
    harness.dispose()
  }
})

test('session-inputs client retries attaching when the chat scroller appears later', async () => {
  const scroller = new FakeScroller(300, 1000)
  scroller.rows = [new FakeTurnRow(1, 0, scroller), new FakeTurnRow(2, 200, scroller)]
  let available: FakeScroller | null = null
  const root = {
    closest: (selector: string) => (selector === '[data-conversation-scroll]' ? available : null),
  }
  const harness = createHarness((node: TreeNode) => (node.props?.className === 'si-section' ? root : undefined))
  const restore = installFetch([{ turn: 1, seq: 10 }, { turn: 2, seq: 20 }])
  try {
    const locale = makeLocale()
    const plugin = createPlugin(harness.react)
    const { ctx, registrations } = makeContext(locale.locale)
    plugin.apply(ctx)
    harness.mount(registrations[0].component, { sessionId: 's1' })
    await flush()
    harness.rerender()
    harness.rerender()
    assert.deepEqual(activeTurns(harness.tree()), [], 'no selection while the scroller is missing')

    available = scroller
    await new Promise((resolve) => setTimeout(resolve, 120))
    harness.rerender()
    assert.deepEqual(activeTurns(harness.tree()), ['1'], 'selection syncs once the scroller mounts')

    rowButton(harness.tree(), 2)?.props?.onClick?.()
    harness.rerender()
    assert.equal(scroller.scrollTop, 176)
    assert.deepEqual(activeTurns(harness.tree()), ['2'])
  } finally {
    restore()
    harness.dispose()
  }
})

test('session-inputs client cancels a pending jump when the session changes', async () => {
  const scroller = new FakeScroller(300, 1000)
  scroller.rows = [new FakeTurnRow(1, 0, scroller)]
  const added = [new FakeTurnRow(2, 200, scroller), new FakeTurnRow(3, 420, scroller)]
  let resolveLoad: (() => void) | undefined
  const sessions = {
    binding: () => ({
      session: {
        loadThrough() {
          return new Promise<void>((resolve) => {
            resolveLoad = () => {
              scroller.rows.push(...added)
              resolve()
            }
          })
        },
      },
    }),
  }
  const harness = createHarness(domHost(scroller))
  const restore = installFetch([{ turn: 1, seq: 10 }, { turn: 2, seq: 20 }, { turn: 3, seq: 30 }])
  try {
    const locale = makeLocale()
    const plugin = createPlugin(harness.react)
    const { ctx, registrations } = makeContext(locale.locale, sessions)
    plugin.apply(ctx)
    harness.mount(registrations[0].component, { sessionId: 's1' })
    await flush()
    harness.rerender()
    harness.rerender()

    rowButton(harness.tree(), 3)?.props?.onClick?.()
    await flush()
    harness.update({ sessionId: 's2' })
    await flush()
    assert.ok(resolveLoad, 'paging started before the session switch')
    resolveLoad?.()
    await flush()
    await flush()
    harness.rerender()
    assert.equal(scroller.scrollTop, 0, 'stale jump does not move the new session scrollport')
    assert.deepEqual(activeTurns(harness.tree()), ['1'])
  } finally {
    restore()
    harness.dispose()
  }
})

test('session-inputs client highlights only the first input row of the active turn', async () => {
  const scroller = new FakeScroller(300, 1000)
  scroller.rows = [new FakeTurnRow(1, 0, scroller), new FakeTurnRow(2, 200, scroller)]
  const harness = createHarness(domHost(scroller))
  const original = globalThis.fetch
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    async json() {
      return {
        sessionId: 's1',
        turns: [
          {
            turn: 1,
            seq: 10,
            inputs: [
              { seq: 11, time: 1, text: '首条输入', images: 0, files: 0 },
              { seq: 12, time: 2, text: '同轮补充', images: 0, files: 0 },
            ],
          },
          { turn: 2, seq: 20, inputs: [{ seq: 21, time: 3, text: '第二轮', images: 0, files: 0 }] },
        ],
      }
    },
  })) as unknown as typeof fetch
  try {
    const locale = makeLocale()
    const plugin = createPlugin(harness.react)
    const { ctx, registrations } = makeContext(locale.locale)
    plugin.apply(ctx)
    harness.mount(registrations[0].component, { sessionId: 's1' })
    await flush()
    harness.rerender()
    harness.rerender()

    const buttons = rowButtons(harness.tree()).filter((node) => node.props?.['data-si-turn'] === '1')
    assert.equal(buttons.length, 2)
    assert.deepEqual(activeTurns(harness.tree()), ['1'], 'only one row is highlighted for the turn')
    assert.equal(buttons[0]?.props?.['aria-current'], 'true')
    assert.equal(buttons[1]?.props?.['aria-current'], undefined)

    // 点击同轮补充行仍然跳转到该轮。
    buttons[1]?.props?.onClick?.()
    harness.rerender()
    assert.deepEqual(activeTurns(harness.tree()), ['1'])
  } finally {
    globalThis.fetch = original
    harness.dispose()
  }
})
