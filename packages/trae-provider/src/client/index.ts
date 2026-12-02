/**
 * 侧栏积分徽标（浏览器半）。
 *
 * 在「设置」旁渲染已登录 Trae 账号的剩余积分，并从插件自己的同源状态接口
 * 刷新。徽标是一个紧凑的、使用主题 token 的按钮：宽模式显示数值，收起轨道
 * 只显示图标，无障碍名称始终携带详情。文案注册到平台 locale 命名空间。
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

interface Credits {
  remaining: number
  total: number
  consumed: number
}

interface CreditsSnapshot {
  signedIn?: boolean
  credits?: Credits
  error?: unknown
}

interface BadgeState {
  phase: 'loading' | 'ready' | 'error'
  snapshot?: CreditsSnapshot
  busy: boolean
  error?: string
}

interface BadgeProps {
  wide?: boolean
}

const STATUS_PATH = '/plugins/trae-provider/status'
const POLL_MS = 5 * 60 * 1000
const LOCALE_NS = 'traeProvider'

const zh = {
  label: 'Trae 积分',
  loading: '读取中',
  signedOut: '未登录',
  failed: '不可用',
  title: 'Trae 积分：剩余 {remaining} / {total}\n已用 {consumed}',
  refresh: '点击刷新',
  signedOutTitle: '未找到 Trae 登录态：登录 Trae CN 桌面端后点击刷新',
  failedTitle: 'Trae 积分读取失败：{message}',
}

const en = {
  label: 'Trae credits',
  loading: 'Loading',
  signedOut: 'Signed out',
  failed: 'Unavailable',
  title: 'Trae credits: {remaining} of {total} left\n{consumed} used',
  refresh: 'Click to refresh',
  signedOutTitle: 'No Trae session found — sign in to the Trae desktop app, then click to refresh',
  failedTitle: 'Trae credit lookup failed: {message}',
}

const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 })

function format(value: unknown): string {
  return numberFormat.format(Math.max(0, Math.round(Number(value) || 0)))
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

  function Mark(): ReactTypes.ReactElement {
    return h(
      'svg',
      {
        viewBox: '0 0 16 16',
        width: 14,
        height: 14,
        'aria-hidden': true,
        style: { display: 'block', flex: '0 0 auto' },
      },
      h('path', {
        d: 'M8.9 1.4 3.6 8.3c-.2.3 0 .7.3.7h2.9l-1 5.2c-.1.5.6.8.9.4l5.3-6.9c.2-.3 0-.7-.3-.7H8.8l1-5.2c.1-.5-.6-.8-.9-.4Z',
        fill: 'currentColor',
      }),
    ) as ReactTypes.ReactElement
  }

  function TraeCredits(props: BadgeProps): ReactTypes.ReactElement {
    const wide = props !== undefined && props !== null && props.wide === true
    // 语言切换后重新渲染：t 读取当前 locale 快照。
    useObservable(locale)
    const [state, setState] = React.useState<BadgeState>({
      phase: 'loading',
      snapshot: undefined,
      busy: false,
    })

    const load = React.useCallback(
      async (force: boolean): Promise<void> => {
        setState((current: BadgeState) => ({ ...current, busy: true }))
        try {
          const response = await fetch(force ? `${STATUS_PATH}?refresh=1` : STATUS_PATH, {
            headers: { Accept: 'application/json' },
            cache: 'no-store',
          })
          const snapshot = (await response.json()) as CreditsSnapshot & { error?: unknown }
          if (!response.ok) {
            const detail = typeof snapshot?.error === 'string' ? snapshot.error : `HTTP ${response.status}`
            throw new Error(detail)
          }
          setState({ phase: 'ready', snapshot, busy: false })
        } catch (error) {
          setState({
            phase: 'error',
            snapshot: undefined,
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

    const snapshot = state.snapshot
    const credits = snapshot?.credits
    let value = t('loading')
    let title = t('refresh')
    let tone: 'normal' | 'muted' | 'error' = 'normal'
    let aria = t('label')

    if (state.phase === 'error') {
      value = t('failed')
      title = t('failedTitle', { message: state.error ?? 'error' })
      tone = 'error'
    } else if (snapshot !== undefined) {
      if (snapshot.signedIn === false) {
        value = t('signedOut')
        title = t('signedOutTitle')
        tone = 'muted'
      } else if (credits !== undefined) {
        value = format(credits.remaining)
        title = `${t('title', {
          remaining: format(credits.remaining),
          total: format(credits.total),
          consumed: format(credits.consumed),
        })} · ${t('refresh')}`
        aria = `${t('label')} ${value}`
      } else if (typeof snapshot.error === 'string') {
        value = t('failed')
        title = t('failedTitle', { message: snapshot.error })
        tone = 'error'
      }
    }

    const color =
      tone === 'error'
        ? 'var(--dsw-alias-state-error-primary)'
        : tone === 'muted'
          ? 'var(--dsw-alias-label-secondary)'
          : 'var(--dsw-alias-label-primary)'

    return h(
      React.Fragment,
      null,
      h('style', null, CSS),
      h(
        'button',
        {
          type: 'button',
          className: 'trae-credits-badge',
          'data-busy': state.busy ? 'true' : 'false',
          title,
          'aria-label': aria,
          onClick: () => {
            void load(true)
          },
          style: { color },
        },
        h('span', { className: 'trae-credits-mark', style: { color: 'var(--dsw-alias-brand-primary)' } }, h(Mark, null)),
        wide
          ? h(
              'span',
              { className: 'trae-credits-text' },
              h('span', { className: 'trae-credits-name' }, 'Trae'),
              h('span', { className: 'trae-credits-value' }, value),
            )
          : null,
      ),
    ) as ReactTypes.ReactElement
  }

  return {
    inject: ['slots', 'locale'],
    apply(ctx: ClientContext): void {
      locale = ctx.locale
      ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh, en }), 'trae-provider: locale')
      t = ctx.locale.bind(LOCALE_NS)
      ctx.slots.inject('sidebar.footer.action', () =>
        ctx.slots.register(
          { name: 'sidebar.footer.action', id: 'trae-provider', order: 5, label: t('label') },
          TraeCredits,
        ),
      )
    },
  }
}

const CSS = `
.trae-credits-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  max-width: 100%;
  padding: 0 8px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 8px;
  background: transparent;
  font: inherit;
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
  transition: background-color 120ms ease, border-color 120ms ease;
}
.trae-credits-badge:hover {
  background: var(--dsw-alias-bg-layer-2);
  border-color: var(--dsw-alias-border-l2);
}
.trae-credits-badge:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}
.trae-credits-badge[data-busy="true"] { opacity: .65; }
.trae-credits-mark { display: inline-flex; }
.trae-credits-text { display: inline-flex; align-items: baseline; gap: 5px; min-width: 0; }
.trae-credits-name { color: var(--dsw-alias-label-secondary); }
.trae-credits-value { font-variant-numeric: tabular-nums; font-weight: 600; white-space: nowrap; }
`
