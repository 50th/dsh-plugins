/**
 * 会话输入插件（浏览器半）。
 *
 * 在会话面板注册「会话输入」分区，按轮次展示宿主从会话日志中提取的真实用户输入。
 * 面板可见时以低频静默刷新（携带 ETag 条件请求，内容未变化时复用缓存），用户也可以手动刷新。
 */

import type * as ReactTypes from 'react'

type ReactModule = typeof import('react')

/** createPlugin 实际使用的 React 成员，便于测试注入轻量实现。 */
export type PluginReact = Pick<
  ReactModule,
  'createElement' | 'Fragment' | 'useState' | 'useEffect' | 'useCallback' | 'useRef'
>

interface SnapshotSource<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

interface LocaleSnapshot {
  active: string
}

interface LocaleService extends SnapshotSource<LocaleSnapshot> {
  register(namespace: string, dictionaries: Record<string, Record<string, string>>): () => void
  bind(namespace: string): (key: string, params?: Record<string, unknown>) => string
}

interface SlotService {
  inject(name: string, callback: () => void | (() => void)): void
  register(options: Record<string, unknown>, component: ReactTypes.ComponentType<any>): () => void
}

interface SessionFaceLike {
  /** 向后分页历史，直到窗口覆盖指定 seq。 */
  loadThrough?(seq: number): Promise<void>
}

interface SessionBindingLike {
  session?: SessionFaceLike
}

interface SessionsServiceLike {
  /** 取已保留会话的绑定；未保留时返回 undefined。 */
  binding?(sessionId: string): SessionBindingLike | undefined
}

/** 浏览器半可用的 Cordis 能力。 */
export interface ClientContext {
  slots: SlotService
  locale: LocaleService
  effect(callback: () => void | (() => void), label?: string): void
  /** 按需读取客户端服务（如 sessions）；服务尚未就绪时返回 undefined。 */
  get?(name: string): unknown
  /** 直接注入的 sessions 服务；测试或非 Cordis 环境使用。 */
  sessions?: SessionsServiceLike
}

/** 浏览器半插件模块。 */
export interface PluginModule {
  inject: string[]
  apply(ctx: ClientContext): void
}

interface SessionInputItem {
  seq: number
  time: number
  text: string
  images: number
  files: number
}

interface SessionTurnInputs {
  turn: number
  seq: number
  inputs: SessionInputItem[]
}

interface TurnsPayload {
  sessionId?: string
  turns?: SessionTurnInputs[]
}

interface ResponseResult<T> {
  payload: T | null
  etag: string | null
  notModified: boolean
}

interface LoadState {
  phase: 'loading' | 'ready' | 'error'
  sessionId: string | null
  turns: SessionTurnInputs[]
  error: string | null
}

interface SectionProps {
  sessionId?: unknown
}

const API = '/plugins/session-inputs'
const SECTION_ID = 'session-inputs'
/** 平台 locale 命名空间；未提供的语言按平台回退链落到 en。 */
const LOCALE_NS = 'sessionInputs'
/** 聊天区滚动容器与轮次行的 DOM 约定。 */
const SCROLLPORT_SELECTOR = '[data-conversation-scroll]'
const TURN_ROW_SELECTOR = '[data-chat-turn]'
/** 与原生 scrollToTurn 一致：目标轮次行对齐到滚动容器顶部下方 24px。 */
const TURN_ALIGN_OFFSET = 24
/** 与原生跟随阈值一致（FOLLOW_THRESHOLD + 1）。 */
const FOLLOW_THRESHOLD = 25
/** 历史分页完成后等待目标行 DOM 提交的最长时间。 */
const PAGING_LAYOUT_TIMEOUT_MS = 600
/** 聊天滚动容器尚未挂载时的重试间隔与次数。 */
const SCROLLER_RETRY_DELAY_MS = 50
const SCROLLER_RETRY_LIMIT = 40

interface TurnLanding {
  turn: number
  top: number
}

function visibleTurnRows(scroller: HTMLElement): HTMLElement[] {
  const rows: HTMLElement[] = []
  for (const row of Array.from(scroller.querySelectorAll<HTMLElement>(TURN_ROW_SELECTOR))) {
    if (row.hidden) continue
    if (typeof row.closest === 'function') {
      if (row.closest('[hidden]') !== null) continue
      // 只保留顶层轮次行：分组内的成员行也带 data-chat-turn，不能参与定位与阅读线计算。
      const outer = row.closest(TURN_ROW_SELECTOR)
      if (outer !== null && outer !== row) continue
    }
    rows.push(row)
  }
  return rows
}

function turnOfRow(row: HTMLElement): number | null {
  const raw = row.getAttribute('data-chat-turn')
  if (raw === null) return null
  const turn = Number(raw)
  return Number.isSafeInteger(turn) ? turn : null
}

function findTurnRow(scroller: HTMLElement, turn: number): HTMLElement | null {
  for (const row of visibleTurnRows(scroller)) {
    if (turnOfRow(row) === turn) return row
  }
  return null
}

function findTurnRowAtOrAfter(scroller: HTMLElement, turn: number): HTMLElement | null {
  for (const row of visibleTurnRows(scroller)) {
    const candidate = turnOfRow(row)
    if (candidate !== null && candidate >= turn) return row
  }
  return null
}

/** 与原生 scrollToTurn 相同：把目标行对齐到滚动容器顶部下方 24px，并夹在滚动范围内；返回滚动位置是否变化。 */
function alignTurnRow(scroller: HTMLElement, row: HTMLElement): boolean {
  const rect = row.getBoundingClientRect()
  const scrollerRect = scroller.getBoundingClientRect()
  const floor = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
  const target = Math.max(0, Math.min(floor, scroller.scrollTop + rect.top - scrollerRect.top - TURN_ALIGN_OFFSET))
  if (scroller.scrollTop === target) return false
  scroller.scrollTop = target
  return true
}

/** 复刻原生阅读线：跟随尾部时取最新轮，否则取阅读线之上最后一个轮次行。 */
function computeActiveTurn(scroller: HTMLElement, landing: TurnLanding | null): number | null {
  const rows = visibleTurnRows(scroller)
  if (rows.length === 0) return null
  const top = scroller.scrollTop
  const height = scroller.clientHeight
  const floor = Math.max(0, scroller.scrollHeight - height)
  if (landing !== null && Math.abs(top - landing.top) <= 0.5) return landing.turn
  if (Math.abs(floor - top) <= FOLLOW_THRESHOLD) {
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      const value = turnOfRow(rows[index])
      if (value !== null) return value
    }
  }
  const line = scroller.getBoundingClientRect().top + Math.min(96, height * 0.2)
  let reading: number | null = null
  for (const row of rows) {
    const rect = row.getBoundingClientRect()
    if (rect.top > line) break
    const value = turnOfRow(row)
    if (value !== null) reading = value
  }
  if (reading !== null) return reading
  return turnOfRow(rows[0])
}

/** 定位会话面板所在的滚动容器：只从面板向上查找，避免命中其他会话或分栏的容器。 */
function findScroller(root: HTMLElement | null): HTMLElement | null {
  if (root === null || typeof root.closest !== 'function') return null
  const fromRoot = root.closest(SCROLLPORT_SELECTOR)
  return fromRoot === null ? null : (fromRoot as HTMLElement)
}

/** 等待一次布局提交（优先跟随浏览器帧）。 */
function nextLayoutTick(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => { resolve() })
    else setTimeout(resolve, 0)
  })
}

/** 分页完成后逐帧重找目标轮次行，直到出现、超时或取消。 */
async function waitForTurnRow(
  scroller: HTMLElement,
  turn: number,
  cancelled: () => boolean,
): Promise<HTMLElement | null> {
  const deadline = Date.now() + PAGING_LAYOUT_TIMEOUT_MS
  for (;;) {
    if (cancelled()) return null
    const row = findTurnRow(scroller, turn)
    if (row !== null) return row
    if (Date.now() >= deadline) return null
    await nextLayoutTick()
  }
}

/** 通知原生 ChatViewport 此次定位来自跳转：它在 scrollend 时采样读者位置并立即结束底部跟随。 */
function dispatchScrollSettled(scroller: HTMLElement): void {
  if (typeof scroller.dispatchEvent !== 'function' || typeof Event !== 'function') return
  try {
    scroller.dispatchEvent(new Event('scrollend'))
  } catch {
    // 环境不支持事件构造时忽略；原生自身仍会在滚动结束后采样。
  }
}

/**
 * 在程序化滚动的 scroll 事件之后派发 scrollend，让原生采样立即结束底部跟随。
 * 原生 onScroll 先设置 500ms 采样定时器，随后的 scrollend 会直接触发 flushSample。
 */
function notifyNativeFollowEnd(scroller: HTMLElement): void {
  let settled = false
  const settle = (): void => {
    if (settled) return
    settled = true
    scroller.removeEventListener('scroll', settle)
    dispatchScrollSettled(scroller)
  }
  scroller.addEventListener('scroll', settle, { passive: true })
  // scroll 事件先于 rAF 回调派发；若目标位置未变化而没有 scroll 事件，rAF 兜底。
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(settle)
  else setTimeout(settle, 0)
}

/**
 * 创建客户端插件。
 * @param React 平台基座提供的 React 模块。
 */
export function createPlugin(React: PluginReact): PluginModule {
  const h = React.createElement

  const zh = {
    section: '会话输入',
    loading: '加载中…',
    loadFailed: '加载失败：{message}',
    retry: '重试',
    refresh: '刷新',
    summary: '{turns} 轮 · {inputs} 条输入',
    turn: '第 {n} 轮',
    jump: '跳转到第 {n} 轮',
    imageOne: '{n} 张图片',
    imageMany: '{n} 张图片',
    fileOne: '{n} 个文件',
    fileMany: '{n} 个文件',
    noText: '（无文本）',
  } as const

  const en: Record<keyof typeof zh, string> = {
    section: 'Session inputs',
    loading: 'Loading…',
    loadFailed: 'Failed to load: {message}',
    retry: 'Retry',
    refresh: 'Refresh',
    summary: '{turns} turns · {inputs} inputs',
    turn: 'Turn {n}',
    jump: 'Jump to turn {n}',
    imageOne: '{n} image',
    imageMany: '{n} images',
    fileOne: '{n} file',
    fileMany: '{n} files',
    noText: '(no text)',
  }

  const dictionaries: Record<string, Record<string, string>> = { zh, en }
  /** 由 apply 注入的翻译函数；挂载前原样返回 key，避免异常时序渲染失败。 */
  let t: (key: string, params?: Record<string, unknown>) => string = (key) => key
  /** 由 apply 注入的 sessions 读取器；点击未加载轮次时用于补页。 */
  let readSessions: () => SessionsServiceLike | undefined = () => undefined

  function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
  }

  /** 读取响应头中的 ETag；测试替身或异常响应缺少 headers 时返回 null。 */
  function readEtag(response: unknown): string | null {
    if (response === null || typeof response !== 'object') return null
    const headers = (response as { headers?: unknown }).headers
    if (headers === null || typeof headers !== 'object') return null
    const get = (headers as { get?: unknown }).get
    if (typeof get !== 'function') return null
    const value = (get as (name: string) => unknown).call(headers, 'etag')
    return typeof value === 'string' && value !== '' ? value : null
  }

  /** 统一请求封装；携带 ETag 时内容未变化由宿主返回 304。 */
  async function request<T>(pathname: string, etag: string | null): Promise<ResponseResult<T>> {
    const headers: Record<string, string> = {}
    if (etag !== null) headers['If-None-Match'] = etag
    const response = await fetch(`${API}${pathname}`, { cache: 'no-store', headers })
    if (response.status === 304) return { payload: null, etag, notModified: true }
    let payload: unknown = {}
    try {
      payload = await response.json()
    } catch {
      payload = {}
    }
    if (!response.ok) {
      const message =
        payload !== null &&
        typeof payload === 'object' &&
        typeof (payload as { error?: unknown }).error === 'string'
          ? (payload as { error: string }).error
          : `HTTP ${response.status}`
      throw new Error(message)
    }
    return { payload: payload as T, etag: readEtag(response), notModified: false }
  }

  /** 校验并规范化宿主返回的数据，避免异常响应破坏渲染。 */
  function normalizeTurns(value: unknown): SessionTurnInputs[] {
    if (!Array.isArray(value)) return []
    const turns: SessionTurnInputs[] = []
    for (const raw of value) {
      if (raw === null || typeof raw !== 'object') continue
      const record = raw as Record<string, unknown>
      if (typeof record.turn !== 'number' || !Number.isFinite(record.turn)) continue
      const inputsRaw = Array.isArray(record.inputs) ? record.inputs : []
      const inputs: SessionInputItem[] = []
      for (const rawInput of inputsRaw) {
        if (rawInput === null || typeof rawInput !== 'object') continue
        const item = rawInput as Record<string, unknown>
        const text = typeof item.text === 'string' ? item.text : ''
        const images = typeof item.images === 'number' && item.images > 0 ? Math.floor(item.images) : 0
        const files = typeof item.files === 'number' && item.files > 0 ? Math.floor(item.files) : 0
        if (text === '' && images === 0 && files === 0) continue
        inputs.push({
          seq: typeof item.seq === 'number' && Number.isFinite(item.seq) ? item.seq : 0,
          time: typeof item.time === 'number' && Number.isFinite(item.time) ? item.time : 0,
          text,
          images,
          files,
        })
      }
      if (inputs.length === 0) continue
      turns.push({
        turn: record.turn,
        seq: typeof record.seq === 'number' && Number.isFinite(record.seq) ? record.seq : 0,
        inputs,
      })
    }
    return turns
  }

  /** 拼出附件数量说明；没有附件时返回空字符串。 */
  function attachmentSummary(images: number, files: number): string {
    const parts: string[] = []
    if (images > 0) parts.push(t(images === 1 ? 'imageOne' : 'imageMany', { n: images }))
    if (files > 0) parts.push(t(files === 1 ? 'fileOne' : 'fileMany', { n: files }))
    return parts.join(' · ')
  }

  /** 列表里显示的输入内容：有文本显示文本，否则显示附件数量。 */
  function displayInput(input: SessionInputItem): string {
    if (input.text !== '') return input.text
    const attachments = attachmentSummary(input.images, input.files)
    return attachments !== '' ? attachments : t('noText')
  }

  function createSection(): ReactTypes.ComponentType<SectionProps> {
    return function SessionInputsSection(props: SectionProps) {
      const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : ''
      const ticketRef = React.useRef(0)
      const etagRef = React.useRef<string | null>(null)
      const rootRef = React.useRef<HTMLDivElement | null>(null)
      const listRef = React.useRef<HTMLDivElement | null>(null)
      const landingRef = React.useRef<TurnLanding | null>(null)
      const mountedRef = React.useRef(true)
      const sessionIdRef = React.useRef(sessionId)
      const jumpTicketRef = React.useRef(0)
      sessionIdRef.current = sessionId
      const [state, setState] = React.useState<LoadState>(() => ({
        phase: 'loading',
        sessionId: null,
        turns: [],
        error: null,
      }))
      const [activeTurn, setActiveTurn] = React.useState<number | null>(null)

      const load = React.useCallback(async (silent: boolean) => {
        if (sessionId === '') {
          ticketRef.current += 1
          setState({ phase: 'ready', sessionId: '', turns: [], error: null })
          return
        }
        const ticket = ++ticketRef.current
        if (!silent) {
          setState((previous) => previous.sessionId === sessionId
            ? { ...previous, phase: previous.turns.length > 0 ? 'ready' : 'loading', error: null }
            : { phase: 'loading', sessionId, turns: [], error: null })
        }
        try {
          const result = await request<TurnsPayload>(
            `/turns?sessionId=${encodeURIComponent(sessionId)}`,
            etagRef.current,
          )
          if (ticket !== ticketRef.current) return
          if (result.notModified) {
            setState((previous) => previous.sessionId === sessionId
              ? { ...previous, error: null }
              : previous)
            return
          }
          etagRef.current = result.etag
          const turns = normalizeTurns(result.payload?.turns)
          setState({
            phase: 'ready',
            sessionId,
            turns,
            error: null,
          })
        } catch (error) {
          if (ticket !== ticketRef.current) return
          const message = errorMessage(error)
          setState((previous) => previous.sessionId === sessionId && previous.turns.length > 0
            ? { ...previous, phase: 'ready', error: message }
            : { phase: 'error', sessionId, turns: [], error: message })
        }
      }, [sessionId])

      React.useEffect(() => {
        mountedRef.current = true
        return () => {
          mountedRef.current = false
          jumpTicketRef.current += 1
        }
      }, [])

      React.useEffect(() => {
        etagRef.current = null
        landingRef.current = null
        setActiveTurn(null)
        if (sessionId === '') return undefined
        void load(false)
        // 会话日志在宿主端更新；面板可见时以低频静默刷新，保持当前轮次输入相对最新。
        const timer = setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          void load(true)
        }, 5000)
        return () => {
          ticketRef.current += 1
          jumpTicketRef.current += 1
          clearInterval(timer)
        }
      }, [sessionId, load])

      // 聊天区滚动或轮次数据变化时，按原生阅读线同步当前激活轮次。
      React.useEffect(() => {
        if (sessionId === '') return undefined
        let disposed = false
        let retryTimer: ReturnType<typeof setTimeout> | null = null
        let retries = 0
        let cleanup: (() => void) | null = null
        const attach = (): void => {
          if (disposed) return
          const scroller = findScroller(rootRef.current)
          if (scroller === null) {
            // 面板先于聊天滚动容器挂载时有限重试，避免一次找不到就永久失去同步。
            if (retries < SCROLLER_RETRY_LIMIT) {
              retries += 1
              retryTimer = setTimeout(attach, SCROLLER_RETRY_DELAY_MS)
            }
            return
          }
          let frame: number | null = null
          const sync = (): void => {
            const landing = landingRef.current
            if (landing !== null && Math.abs(scroller.scrollTop - landing.top) > 0.5) {
              landingRef.current = null
            }
            const value = computeActiveTurn(scroller, landingRef.current)
            setActiveTurn((previous) => (previous === value ? previous : value))
          }
          const schedule = (): void => {
            if (typeof requestAnimationFrame !== 'function') {
              sync()
              return
            }
            if (frame !== null) return
            frame = requestAnimationFrame(() => {
              frame = null
              sync()
            })
          }
          sync()
          scroller.addEventListener('scroll', schedule, { passive: true })
          if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            window.addEventListener('resize', schedule)
          }
          cleanup = () => {
            scroller.removeEventListener('scroll', schedule)
            if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
              window.removeEventListener('resize', schedule)
            }
            if (frame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
          }
        }
        attach()
        return () => {
          disposed = true
          if (retryTimer !== null) clearTimeout(retryTimer)
          cleanup?.()
        }
      }, [sessionId, state.phase, state.turns])

      // 选中轮次变化时，若对应行不在面板列表可视区，最小幅度滚动使其可见。
      React.useEffect(() => {
        if (activeTurn === null) return
        const list = listRef.current
        if (list === null) return
        const row = Array.from(list.querySelectorAll<HTMLElement>('[data-si-turn]')).find(
          (element) => element.getAttribute('data-si-turn') === String(activeTurn),
        )
        if (row === undefined) return
        const rowRect = row.getBoundingClientRect()
        const listRect = list.getBoundingClientRect()
        if (rowRect.top < listRect.top) list.scrollTop -= listRect.top - rowRect.top
        else if (rowRect.bottom > listRect.bottom) list.scrollTop += rowRect.bottom - listRect.bottom
      }, [activeTurn, state.turns])

      // 点击面板行：已加载轮次直接对齐；未加载时先用 turn/start 的 seq 补页。
      const jumpToTurn = React.useCallback(async (turn: number, seq: number) => {
        const ticket = ++jumpTicketRef.current
        const startedSession = sessionId
        const cancelled = (): boolean =>
          jumpTicketRef.current !== ticket || !mountedRef.current || sessionIdRef.current !== startedSession
        const scroller = findScroller(rootRef.current)
        if (scroller === null) return
        let row = findTurnRow(scroller, turn)
        if (row === null) {
          const sessions = readSessions()
          const binding = sessions?.binding?.(sessionId)
          const session = binding?.session
          const loadThrough = session?.loadThrough
          if (typeof loadThrough === 'function' && seq > 0) {
            let paged = false
            try {
              await loadThrough.call(session, seq)
              paged = true
            } catch {
              // 分页失败时仍尝试定位已加载的最近轮次。
            }
            if (cancelled()) return
            if (paged) row = await waitForTurnRow(scroller, turn, cancelled)
            if (cancelled()) return
          }
        }
        if (row === null) row = findTurnRowAtOrAfter(scroller, turn)
        if (row === null) return
        const moved = alignTurnRow(scroller, row)
        const landedTurn = turnOfRow(row) ?? turn
        landingRef.current = { turn: landedTurn, top: scroller.scrollTop }
        setActiveTurn(landedTurn)
        if (moved) notifyNativeFollowEnd(scroller)
      }, [sessionId])

      if (sessionId === '') return null

      const style = h('style', null, CSS)
      if (state.phase === 'loading' || state.sessionId !== sessionId) {
        return h('div', { className: 'si-section', ref: rootRef }, style, h('div', { className: 'si-state' }, t('loading')))
      }
      if (state.phase === 'error') {
        return h(
          'div',
          { className: 'si-section', ref: rootRef },
          style,
          h(
            'div',
            { className: 'si-error-box', role: 'alert' },
            h('div', { className: 'si-state si-error' }, t('loadFailed', { message: state.error ?? '' })),
            h('button', { type: 'button', className: 'si-refresh', onClick: () => { void load(false) } }, t('retry')),
          ),
        )
      }

      const turns = state.turns
      if (turns.length === 0) return null
      const totalInputs = turns.reduce((sum, group) => sum + group.inputs.length, 0)

      return h(
        'div',
        { className: 'si-section', ref: rootRef },
        style,
        h(
          'div',
          { className: 'si-meta' },
          h('span', { className: 'si-summary' }, t('summary', { turns: turns.length, inputs: totalInputs })),
          h('button', { type: 'button', className: 'si-refresh', onClick: () => { void load(false) } }, t('refresh')),
        ),
        state.error !== null
          ? h('div', { className: 'si-state si-error', role: 'alert' }, t('loadFailed', { message: state.error }))
          : null,
        h(
          'div',
          { className: 'si-list', role: 'list', ref: listRef },
          turns.flatMap((group) => group.inputs.map((input, index) => {
            const key = `${String(group.turn)}:${String(input.seq)}:${String(index)}`
            const value = displayInput(input)
            const attachments = input.text !== '' ? attachmentSummary(input.images, input.files) : ''
            // 同一轮的多条输入只高亮首条，避免整轮所有行同时选中。
            const selected = activeTurn === group.turn && index === 0
            return h(
              'div',
              { key, className: 'si-row-item', role: 'listitem' },
              h(
                'button',
                {
                  type: 'button',
                  className: selected ? 'si-row si-row-active' : 'si-row',
                  'data-si-turn': String(group.turn),
                  'aria-current': selected ? 'true' : undefined,
                  title: t('jump', { n: group.turn }),
                  onClick: () => { void jumpToTurn(group.turn, group.seq) },
                },
                h('span', { className: 'si-turn-no' }, index === 0 ? t('turn', { n: group.turn }) : '↳'),
                // 单行展示：过长时省略隐藏，完整内容通过 title 悬停查看，不换行撑高面板。
                h('span', { className: 'si-text', title: value }, value),
                attachments !== ''
                  ? h('span', { className: 'si-attachments' }, attachments)
                  : null,
              ),
            )
          })),
        ),
      )
    }
  }

  const Section = createSection()

  return {
    // sessions 负责历史分页：点击尚未加载的轮次时用它补页后再对齐。
    inject: ['slots', 'locale', 'sessions'],
    apply(ctx: ClientContext): void {
      ctx.effect(() => ctx.locale.register(LOCALE_NS, dictionaries), 'session-inputs: locale')
      t = ctx.locale.bind(LOCALE_NS)
      readSessions = () => {
        if (ctx.sessions !== undefined) return ctx.sessions
        return (typeof ctx.get === 'function' ? ctx.get('sessions') : undefined) as SessionsServiceLike | undefined
      }

      ctx.effect(() => ctx.slots.inject('conversation.session.panel.section', () => ctx.slots.register({
        name: 'conversation.session.panel.section',
        id: SECTION_ID,
        order: 50,
        // label 使用函数形式：语言变化时会重新调用，不能直接传对象
        label: () => t('section'),
      }, Section)), 'session-inputs: session panel section')
    },
  }
}

const CSS = `
.si-section { display: flex; flex-direction: column; gap: 8px; color: var(--dsw-alias-label-primary); }
.si-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.si-summary { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.si-refresh { padding: 0; border: 0; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 11px; line-height: 18px; cursor: pointer; }
.si-refresh:hover { color: var(--dsw-alias-label-primary); }
.si-refresh:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; border-radius: 4px; }
.si-list { display: flex; flex-direction: column; gap: 4px; flex: 0 0 auto; height: 166px; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; }
.si-row-item { display: flex; }
.si-row { display: flex; align-items: center; gap: 8px; flex: 1 1 auto; width: 100%; min-width: 0; padding: 5px 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); color: inherit; font: inherit; line-height: 18px; text-align: left; white-space: nowrap; cursor: pointer; }
.si-row:hover { border-color: var(--dsw-alias-label-secondary); }
.si-row:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.si-row-active { border-color: var(--dsw-alias-brand-primary); box-shadow: inset 0 0 0 1px var(--dsw-alias-brand-primary); }
.si-turn-no { flex: 0 0 auto; font-size: 11px; font-weight: 600; color: var(--dsw-alias-brand-primary); white-space: nowrap; }
.si-text { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-primary); }
.si-attachments { flex: 0 0 auto; font-size: 10px; line-height: 16px; white-space: nowrap; color: var(--dsw-alias-label-secondary); }
.si-state { padding: 4px 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.si-error-box { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; }
.si-error { color: var(--dsw-alias-state-error-primary); }
`
