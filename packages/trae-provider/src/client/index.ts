/**
 * Trae 账号面板（浏览器半）。
 *
 * 在侧栏提供一个与「会话管理」同级的「Trae」入口，主面板展示已登录 Trae
 * 账号的积分余额、积分包明细与模型目录。数据来自插件自己的同源状态接口
 * `/plugins/trae-provider/status`，就绪后按固定间隔静默刷新。
 */

import type * as ReactTypes from 'react'

type ReactModule = typeof import('react')

/** createPlugin 实际使用的 React 成员，便于测试注入轻量实现。 */
export type PluginReact = Pick<
  ReactModule,
  'createElement' | 'Fragment' | 'useState' | 'useCallback' | 'useEffect' | 'useSyncExternalStore'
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

/** 浏览器半可用的 Cordis 能力。 */
export interface ClientContext {
  slots: SlotService
  locale: LocaleService
  effect(callback: () => void | (() => void), label?: string): void
}

interface CreditPack {
  name: string
  credits: number
  used: number
  expiresAt?: number
}

interface CreditSummary {
  total: number
  consumed: number
  remaining: number
  consumedToday: number
  packs: CreditPack[]
}

interface ModelInfo {
  id: string
  name: string
  description?: string
  contextWindow?: number
  efforts?: string[]
  defaultEffort?: string
}

interface StatusDocument {
  signedIn?: boolean
  account?: { name?: string; avatar?: string }
  credits?: CreditSummary
  models?: number
  modelList?: ModelInfo[]
  checkedAt?: number
  tokenExpiresAt?: string
  error?: string
}

interface PanelState {
  phase: 'loading' | 'ready' | 'error'
  doc?: StatusDocument
  busy: boolean
  error?: string
}

const STATUS_PATH = '/plugins/trae-provider/status'
const PANEL_ID = 'trae-provider'
const POLL_MS = 60 * 1000
const LOCALE_NS = 'traeProvider'

const zh = {
  panel: 'Trae',
  title: 'Trae',
  accountFallback: 'Trae 用户',
  refresh: '刷新',
  refreshing: '刷新中…',
  loading: '读取中…',
  empty: '暂无数据',
  signedOut: '未登录 Trae',
  signedOutHint: '请先登录 Trae CN 桌面端，登录后点击「刷新」。',
  credits: '积分',
  remaining: '剩余积分',
  remainingValue: '剩余 {value}',
  total: '总额度',
  consumed: '已用',
  usedToday: '当天使用',
  usage: '{used} / {total}',
  packs: '积分包',
  packName: '名称',
  packUsage: '用量',
  packExpiry: '有效期',
  packExpired: '已过期',
  packPermanent: '长期有效',
  noPacks: '没有可展示的积分包',
  models: '模型',
  modelCount: '{n} 个模型',
  modelContext: '{n} 上下文',
  effortLight: '快速',
  effortHigh: '深度',
  effortExtraHigh: '极深',
  checkedAt: '更新于 {time}',
  tokenExpiry: '登录态到期：{time}',
  loadFailed: '读取失败：{message}',
}

const en: Record<keyof typeof zh, string> = {
  panel: 'Trae',
  title: 'Trae',
  accountFallback: 'Trae user',
  refresh: 'Refresh',
  refreshing: 'Refreshing…',
  loading: 'Loading…',
  empty: 'No data',
  signedOut: 'Not signed in',
  signedOutHint: 'Sign in to the Trae desktop app, then click Refresh.',
  credits: 'Credits',
  remaining: 'Remaining',
  remainingValue: 'Remaining {value}',
  total: 'Total',
  consumed: 'Used',
  usedToday: 'Used today',
  usage: '{used} / {total}',
  packs: 'Credit packs',
  packName: 'Name',
  packUsage: 'Usage',
  packExpiry: 'Expires',
  packExpired: 'Expired',
  packPermanent: 'No expiry',
  noPacks: 'No credit packs to show',
  models: 'Models',
  modelCount: '{n} models',
  modelContext: '{n} context',
  effortLight: 'Fast',
  effortHigh: 'Deep',
  effortExtraHigh: 'Max',
  checkedAt: 'Updated {time}',
  tokenExpiry: 'Session expires {time}',
  loadFailed: 'Failed to load: {message}',
}

const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 })

function format(value: unknown): string {
  return numberFormat.format(Math.max(0, Math.round(Number(value) || 0)))
}

/** 把上下文窗口折算成 1M / 200K 这样的紧凑展示。 */
function formatContext(value: unknown): string {
  const size = Number(value)
  if (!Number.isFinite(size) || size <= 0) return ''
  if (size >= 1_000_000) return `${Number((size / 1_000_000).toFixed(1))}M`
  if (size >= 1_000) return `${Math.round(size / 1_000)}K`
  return String(size)
}

/**
 * 创建浏览器半插件。
 * @param React 宿主注入的 React 模块。
 * @returns `{ inject, apply }` 插件对象。
 */
export function createPlugin(React: PluginReact): {
  inject: string[]
  apply(ctx: ClientContext): void
} {
  const h = React.createElement
  let locale!: LocaleService
  let t: (key: string, params?: Record<string, unknown>) => string = (key) => key

  function useObservable<T>(source: SnapshotSource<T>): T {
    const subscribe = React.useCallback((listener: () => void) => source.subscribe(listener), [source])
    const getSnapshot = React.useCallback(() => source.getSnapshot(), [source])
    return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  }

  /** 日期跟随平台当前语言，而不是仅跟随浏览器语言。 */
  function dateLocale(): string {
    const active = locale?.getSnapshot?.().active
    if (typeof active === 'string' && active !== '') return active
    return String((typeof navigator !== 'undefined' && navigator.language) || 'en')
  }

  function formatTime(value: number): string {
    if (!Number.isFinite(value) || value <= 0) return ''
    try {
      return new Date(value).toLocaleString(dateLocale())
    } catch {
      return new Date(value).toISOString()
    }
  }

  function effortLabel(effort: string): string {
    if (effort === 'light') return t('effortLight')
    if (effort === 'extra_high') return t('effortExtraHigh')
    return t('effortHigh')
  }

  function expiryText(pack: CreditPack): string {
    if (typeof pack.expiresAt !== 'number' || pack.expiresAt <= 0) return t('packPermanent')
    if (pack.expiresAt <= Date.now()) return t('packExpired')
    return formatTime(pack.expiresAt)
  }

  /** Trae 闪电标记；侧栏入口与面板标题共用。 */
  function Mark(props: { size?: number }): ReactTypes.ReactElement {
    const size = typeof props?.size === 'number' ? props.size : 14
    return h(
      'svg',
      {
        viewBox: '0 0 16 16',
        width: size,
        height: size,
        'aria-hidden': true,
        style: { display: 'block', flex: '0 0 auto' },
      },
      h('path', {
        d: 'M8.9 1.4 3.6 8.3c-.2.3 0 .7.3.7h2.9l-1 5.2c-.1.5.6.8.9.4l5.3-6.9c.2-.3 0-.7-.3-.7H8.8l1-5.2c.1-.5-.6-.8-.9-.4Z',
        fill: 'currentColor',
      }),
    ) as ReactTypes.ReactElement
  }

  /** 侧栏入口图标。 */
  function PanelIcon(props: { size?: number }): ReactTypes.ReactElement {
    const size = typeof props?.size === 'number' ? props.size : 16
    return h('span', { className: 'tp-icon', style: { width: size, height: size } }, h(Mark, { size }))
  }

  /** 折叠卡片的展开/收起指示：收起时朝右，展开时旋转 90° 朝下。 */
  function Chevron(props: { open: boolean }): ReactTypes.ReactElement {
    return h(
      'svg',
      { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': true, className: 'tp-chevron' },
      h('path', {
        d: 'M6 4l4 4-4 4',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': 1.6,
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      }),
    ) as ReactTypes.ReactElement
  }

  /** 可折叠卡片：点击头部切换内容显隐。 */
  function Card(props: {
    open: boolean
    onToggle: () => void
    title: ReactTypes.ReactNode
    extra?: ReactTypes.ReactNode
    children: ReactTypes.ReactNode
  }): ReactTypes.ReactElement {
    return h(
      'section',
      { className: 'tp-card' },
      h(
        'button',
        {
          type: 'button',
          className: 'tp-card-head',
          onClick: props.onToggle,
          'aria-expanded': String(props.open),
        },
        h('h2', { className: 'tp-card-title' }, props.title),
        props.extra ?? null,
        Chevron({ open: props.open }),
      ),
      props.open ? h('div', { className: 'tp-card-body' }, props.children) : null,
    )
  }

  /** 主面板。 */
  function createStatusPanel(): () => ReactTypes.ReactElement {
    return function TraePanel() {
      // 语言切换后重新渲染：t 读取当前 locale 快照。
      useObservable(locale)
      const [state, setState] = React.useState<PanelState>({ phase: 'loading', busy: false })
      const [collapsed, setCollapsed] = React.useState<{ credits: boolean; models: boolean }>({
        credits: true,
        models: true,
      })

      const load = React.useCallback(
        async (force: boolean): Promise<void> => {
          setState((current: PanelState) => ({ ...current, busy: true }))
          try {
            const response = await fetch(force ? `${STATUS_PATH}?refresh=1` : STATUS_PATH, {
              headers: { Accept: 'application/json' },
              cache: 'no-store',
            })
            const doc = (await response.json()) as StatusDocument
            if (!response.ok) {
              throw new Error(typeof doc?.error === 'string' ? doc.error : `HTTP ${response.status}`)
            }
            setState({ phase: 'ready', doc, busy: false })
          } catch (error) {
            setState({
              phase: 'error',
              doc: undefined,
              busy: false,
              error: error instanceof Error ? error.message : String(error),
            })
          }
        },
        [],
      )

      React.useEffect(() => {
        let alive = true
        const tick = (force: boolean): void => {
          if (alive) void load(force)
        }
        tick(false)
        const timer = setInterval(() => tick(false), POLL_MS)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [load])

      const doc = state.doc
      const credits = doc?.credits
      const models = doc?.modelList ?? []
      const signedIn = doc?.signedIn !== false
      const accountName =
        typeof doc?.account?.name === 'string' && doc.account.name !== '' ? doc.account.name : t('accountFallback')

      const footer: string[] = []
      if (typeof doc?.checkedAt === 'number') {
        const time = formatTime(doc.checkedAt)
        if (time !== '') footer.push(t('checkedAt', { time }))
      }
      if (typeof doc?.tokenExpiresAt === 'string') {
        const time = formatTime(Date.parse(doc.tokenExpiresAt))
        if (time !== '') footer.push(t('tokenExpiry', { time }))
      }

      function stat(label: string, value: string): ReactTypes.ReactElement {
        return h(
          'div',
          { className: 'tp-stat' },
          h('span', { className: 'tp-stat-label' }, label),
          h('strong', { className: 'tp-stat-value' }, value),
        )
      }

      function progressBar(summary: CreditSummary): ReactTypes.ReactElement {
        const total = Math.max(0, Number(summary.total) || 0)
        const remaining = Math.max(0, Number(summary.remaining) || 0)
        const ratio = total > 0 ? Math.min(1, remaining / total) : 0
        return h(
          'div',
          {
            className: 'tp-bar',
            role: 'progressbar',
            'aria-label': t('remaining'),
            'aria-valuenow': Math.round(ratio * 100),
            'aria-valuemin': 0,
            'aria-valuemax': 100,
          },
          h('div', { className: 'tp-bar-fill', style: { width: `${ratio * 100}%` } }),
        )
      }

      function packsTable(packs: CreditPack[]): ReactTypes.ReactElement {
        return h(
          'div',
          { className: 'tp-table' },
          h(
            'div',
            { className: 'tp-tr tp-th' },
            h('span', null, t('packName')),
            h('span', { className: 'tp-td-num' }, t('packUsage')),
            h('span', { className: 'tp-td-num' }, t('packExpiry')),
          ),
          packs.map((pack, index) =>
            h(
              'div',
              { key: `${pack.name}-${String(index)}`, className: 'tp-tr' },
              h('span', { className: 'tp-td-name', title: pack.name }, pack.name),
              h(
                'span',
                { className: 'tp-td-num' },
                t('usage', { used: format(pack.used), total: format(pack.credits) }),
              ),
              h('span', { className: 'tp-td-num' }, expiryText(pack)),
            ),
          ),
        )
      }

      function creditsCard(): ReactTypes.ReactElement {
        // 数据未就绪时强制展开，保证加载/空态提示可见。
        const open = credits === undefined ? true : !collapsed.credits
        // 折叠态标题行直接显示剩余积分，展开后才看明细。
        const extra =
          credits === undefined
            ? null
            : h(
                'span',
                { className: 'tp-muted' },
                t('remainingValue', { value: format(credits.remaining) }),
              )
        const body =
          credits === undefined
            ? h('div', { className: 'tp-empty' }, state.phase === 'loading' ? t('loading') : t('empty'))
            : h(
                React.Fragment,
                null,
                h(
                  'div',
                  { className: 'tp-credits' },
                  h(
                    'div',
                    { className: 'tp-remaining' },
                    h('span', { className: 'tp-remaining-value' }, format(credits.remaining)),
                    h('span', { className: 'tp-remaining-label' }, t('remaining')),
                  ),
                  h(
                    'div',
                    { className: 'tp-stats' },
                    stat(t('total'), format(credits.total)),
                    stat(t('consumed'), format(credits.consumed)),
                    stat(t('usedToday'), format(credits.consumedToday)),
                  ),
                ),
                progressBar(credits),
                h('div', { className: 'tp-section-label' }, t('packs')),
                credits.packs.length > 0
                  ? packsTable(credits.packs)
                  : h('div', { className: 'tp-muted tp-pack-empty' }, t('noPacks')),
              )
        return Card({
          open,
          onToggle: () => setCollapsed((prev) => ({ ...prev, credits: !prev.credits })),
          title: t('credits'),
          extra,
          children: body,
        })
      }

      function modelsCard(): ReactTypes.ReactElement {
        const open = !collapsed.models
        const extra = h('span', { className: 'tp-muted' }, t('modelCount', { n: models.length }))
        const body =
          models.length === 0
            ? h('div', { className: 'tp-empty' }, t('empty'))
            : h(
                'div',
                { className: 'tp-models' },
                models.map((model) =>
                  h(
                    'div',
                    { key: model.id, className: 'tp-model' },
                    h(
                      'div',
                      { className: 'tp-model-head' },
                      h('span', { className: 'tp-model-name' }, model.name || model.id),
                      h('code', { className: 'tp-model-id' }, model.id),
                    ),
                    typeof model.description === 'string' && model.description !== ''
                      ? h('div', { className: 'tp-model-desc' }, model.description)
                      : null,
                    h(
                      'div',
                      { className: 'tp-model-meta' },
                      model.contextWindow !== undefined && model.contextWindow > 0
                        ? h('span', { className: 'tp-chip' }, t('modelContext', { n: formatContext(model.contextWindow) }))
                        : null,
                      (model.efforts ?? []).map((effort) =>
                        h('span', { key: effort, className: 'tp-chip tp-chip-strong' }, effortLabel(effort)),
                      ),
                    ),
                  ),
                ),
              )
        return Card({
          open,
          onToggle: () => setCollapsed((prev) => ({ ...prev, models: !prev.models })),
          title: t('models'),
          extra,
          children: body,
        })
      }

      return h(
        React.Fragment,
        null,
        h('style', null, CSS),
        h(
          'div',
          { className: 'tp-page' },
          h(
            'div',
            { className: 'tp-head' },
            h(
              'div',
              { className: 'tp-identity' },
              h('span', { className: 'tp-logo', style: { color: 'var(--dsw-alias-brand-primary)' } }, h(Mark, { size: 18 })),
              h(
                'div',
                { className: 'tp-identity-text' },
                h('h1', { className: 'tp-title' }, t('title')),
                h('div', { className: 'tp-sub' }, signedIn ? accountName : t('signedOut')),
              ),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'tp-button',
                disabled: state.busy,
                onClick: () => {
                  void load(true)
                },
              },
              state.busy ? t('refreshing') : t('refresh'),
            ),
          ),
          state.phase === 'error'
            ? h('div', { className: 'tp-error', role: 'alert' }, t('loadFailed', { message: state.error ?? '' }))
            : null,
          signedIn && typeof doc?.error === 'string' && doc.error !== ''
            ? h('div', { className: 'tp-notice' }, doc.error)
            : null,
          h(
            'div',
            { className: 'tp-body' },
            signedIn
              ? creditsCard()
              : h(
                  'section',
                  { className: 'tp-card tp-signed-out' },
                  h('div', { className: 'tp-signed-out-title' }, t('signedOut')),
                  h('div', { className: 'tp-muted' }, t('signedOutHint')),
                ),
            modelsCard(),
          ),
          footer.length > 0
            ? h(
                'div',
                { className: 'tp-foot' },
                footer.map((line, index) => h('span', { key: String(index) }, line)),
              )
            : null,
        ),
      )
    }
  }

  return {
    inject: ['slots', 'locale'],
    apply(ctx: ClientContext): void {
      locale = ctx.locale
      ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh, en }), 'trae-provider: locale')
      t = ctx.locale.bind(LOCALE_NS)

      // 侧栏入口：与「会话管理」同级
      ctx.effect(
        () =>
          ctx.slots.inject('sidebar.panellist', () =>
            ctx.slots.register(
              {
                name: 'sidebar.panellist',
                id: PANEL_ID,
                order: 61,
                // label 使用函数形式：侧栏在语言变化时会重新调用，不能直接传对象
                label: () => t('panel'),
              },
              PanelIcon,
            ),
          ),
        'trae-provider: sidebar entry',
      )

      // 主面板
      ctx.effect(
        () =>
          ctx.slots.inject('main', () =>
            ctx.slots.register({ name: 'main', key: PANEL_ID }, createStatusPanel()),
          ),
        'trae-provider: status panel',
      )
    },
  }
}

const CSS = `
.tp-icon { display: inline-flex; align-items: center; justify-content: center; }
.tp-page { display: flex; flex-direction: column; height: 100%; min-height: 0; color: var(--dsw-alias-label-primary); }
.tp-head { display: flex; align-items: center; gap: 12px; padding: 14px 20px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.tp-identity { display: flex; align-items: center; gap: 10px; min-width: 0; }
.tp-logo { display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; border-radius: 9px; background: var(--dsw-alias-bg-layer-2); }
.tp-identity-text { min-width: 0; }
.tp-title { margin: 0; font-size: 15px; font-weight: 600; line-height: 20px; }
.tp-sub { font-size: 12px; color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tp-button { margin-left: auto; height: 28px; padding: 0 12px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; cursor: pointer; white-space: nowrap; }
.tp-button:hover { background: var(--dsw-alias-bg-layer-2); }
.tp-button:disabled { opacity: .55; cursor: default; }
.tp-error, .tp-notice { margin: 10px 20px 0; padding: 8px 10px; border-radius: 8px; font-size: 12px; line-height: 18px; }
.tp-error { color: var(--dsw-alias-state-error-primary); border: 1px solid var(--dsw-alias-state-error-primary); }
.tp-notice { color: var(--dsw-alias-label-secondary); border: 1px solid var(--dsw-alias-border-l1); }
.tp-body { flex: 1 1 auto; min-height: 0; overflow: auto; display: flex; flex-direction: column; gap: 12px; padding: 14px 20px 28px; }
.tp-card { padding: 14px 16px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; }
.tp-card-head { display: flex; align-items: center; gap: 10px; width: 100%; padding: 0; border: 0; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.tp-card-head:hover .tp-card-title { text-decoration: underline; }
.tp-card-title { margin: 0; font-size: 13px; font-weight: 600; }
.tp-card-body { margin-top: 12px; }
.tp-chevron { margin-left: auto; flex: 0 0 auto; color: var(--dsw-alias-label-secondary); transition: transform 160ms ease; }
.tp-card-head[aria-expanded="true"] .tp-chevron { transform: rotate(90deg); }
.tp-muted { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.tp-empty { padding: 18px 4px; text-align: center; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.tp-credits { display: flex; align-items: flex-end; gap: 24px; flex-wrap: wrap; }
.tp-remaining { display: flex; flex-direction: column; gap: 2px; }
.tp-remaining-value { font-size: 32px; font-weight: 700; line-height: 36px; font-variant-numeric: tabular-nums; }
.tp-remaining-label { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.tp-stats { display: flex; gap: 24px; padding-bottom: 4px; }
.tp-stat { display: flex; flex-direction: column; gap: 2px; }
.tp-stat-label { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.tp-stat-value { font-size: 14px; font-variant-numeric: tabular-nums; }
.tp-bar { height: 6px; margin-top: 14px; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); overflow: hidden; }
.tp-bar-fill { height: 100%; border-radius: 999px; background: var(--dsw-alias-brand-primary); transition: width 200ms ease; }
.tp-section-label { margin: 18px 0 6px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.tp-table { display: flex; flex-direction: column; }
.tp-tr { display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr) minmax(0, 1fr); gap: 10px; align-items: center; padding: 6px 0; border-bottom: 1px solid var(--dsw-alias-border-l1); font-size: 12px; }
.tp-tr:last-child { border-bottom: 0; }
.tp-th { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.tp-td-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tp-td-num { font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
.tp-pack-empty { padding-top: 6px; }
.tp-models { display: flex; flex-direction: column; gap: 8px; }
.tp-model { padding: 10px 12px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; }
.tp-model-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.tp-model-name { font-size: 13px; font-weight: 600; }
.tp-model-id { font-size: 11px; color: var(--dsw-alias-label-secondary); word-break: break-all; }
.tp-model-desc { margin-top: 4px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.tp-model-meta { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.tp-chip { padding: 1px 8px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 999px; font-size: 11px; line-height: 17px; color: var(--dsw-alias-label-secondary); }
.tp-chip-strong { color: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); }
.tp-signed-out { text-align: center; }
.tp-signed-out-title { margin-bottom: 6px; font-size: 14px; font-weight: 600; }
.tp-foot { display: flex; flex-wrap: wrap; gap: 14px; padding: 8px 20px 16px; border-top: 1px solid var(--dsw-alias-border-l1); font-size: 11px; color: var(--dsw-alias-label-secondary); }
`
