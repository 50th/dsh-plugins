/**
 * 会话清理插件（浏览器半）。
 *
 * 提供三块界面：会话行右键菜单中的「删除会话」、侧栏「会话管理」全局面板
 * （按工作区分组展示父会话与子会话），以及删除前的告警对话框；
 * 删除与回收站操作通过宿主半的同源接口完成。
 */

import type * as ReactTypes from 'react'

type ReactModule = typeof import('react')

/** createPlugin 实际使用的 React 成员，便于测试注入轻量实现。 */
export type PluginReact = Pick<
  ReactModule,
  | 'createElement'
  | 'Fragment'
  | 'useState'
  | 'useEffect'
  | 'useCallback'
  | 'useMemo'
  | 'useRef'
  | 'useSyncExternalStore'
>

interface SnapshotSource<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

interface SessionRow {
  id: string
  displayTitle?: string
  title?: string
  cwd?: string
  origin?: string
  parentId?: string
  running?: boolean
  updatedAt?: number
  blank?: boolean
}

interface SessionSnapshot {
  ids?: readonly string[]
  byId?: Record<string, SessionRow>
}

interface SessionService {
  list: SnapshotSource<SessionSnapshot>
  refresh(): Promise<void>
}

interface WorkspaceItem {
  workspaceId: string
  title?: string
  path?: string
  sessionIds?: readonly string[]
}

interface WorkspacesSnapshot {
  items?: readonly WorkspaceItem[]
  archivedSessionIds?: readonly string[]
}

interface WorkspacesService {
  list: SnapshotSource<WorkspacesSnapshot>
}

interface LayoutService {
  selectPanel(id: string): void
}

interface ContextMenuTarget {
  sessionId: string
  displayTitle?: string
}

interface ContextMenuAction {
  id: string
  label: string
  icon?: { key: string }
  danger?: boolean
  separatorBefore?: boolean
  run: () => void | Promise<void>
}

interface ContextMenuContribution {
  id: string
  target: string
  order: number
  resolve(target: ContextMenuTarget): ContextMenuAction[]
}

interface ContextMenuNoticeAction {
  label: string
  run: () => void | Promise<void>
  failureLabel: string
}

interface ContextMenusService {
  register(contribution: ContextMenuContribution): () => void
  notify(text: string, success?: boolean, action?: ContextMenuNoticeAction): void
}

interface SlotService {
  inject(name: string, callback: () => void | (() => void)): void
  register(options: Record<string, unknown>, component: ReactTypes.ComponentType<any>): () => void
}

interface LocaleSnapshot {
  active: string
}

interface LocaleService extends SnapshotSource<LocaleSnapshot> {
  register(namespace: string, dictionaries: Record<string, Record<string, string>>): () => void
  bind(namespace: string): (key: string, params?: Record<string, unknown>) => string
}

interface UiWorkspaceService {
  archiveSession?(id: string): Promise<void>
  unarchiveSession?(id: string): Promise<void>
}

export interface ClientContext {
  slots: SlotService
  locale: LocaleService
  sessions: SessionService
  workspaces: WorkspacesService
  contextMenus: ContextMenusService
  layout: LayoutService
  get(name: string): unknown
  effect(callback: () => void | (() => void), label: string): void
}

interface SessionTree {
  rows: SessionRow[]
  byId: Map<string, SessionRow>
  children: Map<string, SessionRow[]>
  roots: SessionRow[]
}

interface TrashItemView {
  id: string
  title?: string
  cwd?: string
  origin?: string
  parentSession?: string
  createdAt?: number
}

interface TrashEntryView {
  name: string
  deletedAt: string
  items: TrashItemView[]
  sizeBytes: number
}

type PanelTab = 'sessions' | 'trash'

interface TrashState {
  phase: 'idle' | 'loading' | 'ready' | 'error'
  entries: TrashEntryView[]
  error: string | null
}

interface Group {
  key: string
  title: string
  rows: SessionRow[]
}

interface DialogRequest {
  title: string
  lines?: string[]
  hint?: string
  items?: string[]
  action: string
  danger?: boolean
  run: () => Promise<void>
}

interface DeleteResult {
  deleted?: string[]
  live?: string[]
}

interface TrashResult {
  entries?: TrashEntryView[]
}

interface RestoreResult {
  restored?: string[]
}

interface PurgeResult {
  purged?: string[]
}

interface StateResult {
  ids?: string[]
}

export interface PluginModule {
  inject: string[]
  apply(ctx: ClientContext): void
}

const API = '/plugins/session-cleaner'
const PANEL_ID = 'session-cleaner'
/** 平台 locale 命名空间；未提供的语言按平台回退链落到 en。 */
const LOCALE_NS = 'sessionCleaner'

/**
 * 创建客户端插件。
 * @param React 平台基座提供的 React 模块。
 */
export function createPlugin(React: PluginReact): PluginModule {
  const h = React.createElement

  /**
   * 文案字典。键名稳定，变量用 `{name}` 占位；
   * 由 ctx.locale.bind(LOCALE_NS) 的 t(key, params) 插值。
   */
  const zh = {
    panel: '会话管理',
    title: '会话管理',
    refresh: '刷新',
    searchPlaceholder: '搜索标题或目录',
    tabSessions: '会话',
    tabTrash: '回收站',
    counts: '{parents} 个会话 · {children} 个子会话',
    delete: '删除会话',
    deleteSelected: '删除选中',
    cancel: '取消',
    confirmTitle: '确认删除会话？',
    confirmBodyChildren: '将删除 {total} 个会话（含 {children} 个子会话），它们会先放入回收站。',
    confirmBodySingle: '将删除 {total} 个会话，它会被先放入回收站。',
    confirmHint: '删除后可在「会话管理 → 回收站」恢复。',
    running: '运行中',
    archived: '已归档',
    subagent: '子会话',
    ungrouped: '未分组',
    empty: '没有可管理的会话',
    noMatch: '没有匹配的会话',
    trashEmpty: '回收站为空',
    trashHint: '删除的会话会先移到这里，可随时恢复或彻底删除。',
    restore: '恢复',
    purge: '彻底删除',
    emptyTrash: '清空回收站',
    purgeTitle: '彻底删除这些会话？',
    purgeBody: '将永久移除 {n} 个会话的日志，操作不可撤销。',
    restoreTitle: '恢复这些会话？',
    restoreBody: '将把 {n} 个会话移回原来的位置。',
    deleted: '已删除 {n} 个会话',
    restored: '已恢复 {n} 个会话',
    purged: '已彻底删除 {n} 个会话',
    openTrash: '打开回收站',
    loadFailed: '加载失败：{message}',
    actionFailed: '操作失败：{message}',
    confirmAction: '删除',
    busy: '处理中…',
    relativeNow: '刚刚',
    minutesAgo: '{n} 分钟前',
    hoursAgo: '{n} 小时前',
    daysAgo: '{n} 天前',
    itemMore: '另有 {n} 个会话',
  } as const

  const en: Record<keyof typeof zh, string> = {
    panel: 'Sessions',
    title: 'Session manager',
    refresh: 'Refresh',
    searchPlaceholder: 'Search title or directory',
    tabSessions: 'Sessions',
    tabTrash: 'Trash',
    counts: '{parents} sessions · {children} children',
    delete: 'Delete session',
    deleteSelected: 'Delete selected',
    cancel: 'Cancel',
    confirmTitle: 'Delete this session?',
    confirmBodyChildren: '{total} sessions ({children} child sessions) will be moved to Trash.',
    confirmBodySingle: '{total} session will be moved to Trash.',
    confirmHint: 'You can restore it from Session manager → Trash.',
    running: 'Running',
    archived: 'Archived',
    subagent: 'Child',
    ungrouped: 'Ungrouped',
    empty: 'No sessions to manage',
    noMatch: 'No matching sessions',
    trashEmpty: 'Trash is empty',
    trashHint: 'Deleted sessions wait here until restored or removed permanently.',
    restore: 'Restore',
    purge: 'Delete permanently',
    emptyTrash: 'Empty trash',
    purgeTitle: 'Delete these sessions permanently?',
    purgeBody: '{n} session logs will be removed from disk. This cannot be undone.',
    restoreTitle: 'Restore these sessions?',
    restoreBody: '{n} sessions will be moved back to their original locations.',
    deleted: 'Deleted {n} sessions',
    restored: 'Restored {n} sessions',
    purged: 'Removed {n} sessions permanently',
    openTrash: 'Open trash',
    loadFailed: 'Failed to load: {message}',
    actionFailed: 'Action failed: {message}',
    confirmAction: 'Delete',
    busy: 'Working…',
    relativeNow: 'just now',
    minutesAgo: '{n} min ago',
    hoursAgo: '{n} h ago',
    daysAgo: '{n} d ago',
    itemMore: '{n} more sessions',
  }

  const dictionaries = { zh, en }
  type TextKey = keyof typeof zh
  type Translate = (key: TextKey, params?: Record<string, unknown>) => string

  /** 由 apply 注入的翻译函数；挂载前原样返回 key，避免异常时序渲染失败。 */
  let t: Translate = (key) => key
  /** 平台 locale 服务，用于日期等非文案本地化。 */
  let localeRuntime: LocaleService | null = null

  /** 兼容既有调用点的文案访问器：每次读取都使用当前生效语言。 */
  const text = {
    get panel() { return t('panel') },
    get title() { return t('title') },
    get refresh() { return t('refresh') },
    get searchPlaceholder() { return t('searchPlaceholder') },
    get tabSessions() { return t('tabSessions') },
    get tabTrash() { return t('tabTrash') },
    get delete() { return t('delete') },
    get deleteSelected() { return t('deleteSelected') },
    get cancel() { return t('cancel') },
    get confirmTitle() { return t('confirmTitle') },
    get confirmHint() { return t('confirmHint') },
    get running() { return t('running') },
    get archived() { return t('archived') },
    get subagent() { return t('subagent') },
    get ungrouped() { return t('ungrouped') },
    get empty() { return t('empty') },
    get noMatch() { return t('noMatch') },
    get trashEmpty() { return t('trashEmpty') },
    get trashHint() { return t('trashHint') },
    get restore() { return t('restore') },
    get purge() { return t('purge') },
    get emptyTrash() { return t('emptyTrash') },
    get purgeTitle() { return t('purgeTitle') },
    get restoreTitle() { return t('restoreTitle') },
    get openTrash() { return t('openTrash') },
    get confirmAction() { return t('confirmAction') },
    get busy() { return t('busy') },
    get relativeNow() { return t('relativeNow') },
    counts: (parents: number, children: number) => t('counts', { parents, children }),
    confirmBody: (total: number, children: number) =>
      t(children > 0 ? 'confirmBodyChildren' : 'confirmBodySingle', { total, children }),
    purgeBody: (n: number) => t('purgeBody', { n }),
    restoreBody: (n: number) => t('restoreBody', { n }),
    deleted: (n: number) => t('deleted', { n }),
    restored: (n: number) => t('restored', { n }),
    purged: (n: number) => t('purged', { n }),
    loadFailed: (message: string) => t('loadFailed', { message }),
    actionFailed: (message: string) => t('actionFailed', { message }),
    minutesAgo: (n: number) => t('minutesAgo', { n }),
    hoursAgo: (n: number) => t('hoursAgo', { n }),
    daysAgo: (n: number) => t('daysAgo', { n }),
    itemMore: (n: number) => t('itemMore', { n }),
  }

  /** 日期格式跟随平台当前语言，而不是仅跟随浏览器语言。 */
  function dateLocale(): string {
    const active = localeRuntime?.getSnapshot().active
    if (typeof active === 'string' && active !== '') return active
    return String((typeof navigator !== 'undefined' && navigator.language) || 'en')
  }

  interface Store<T extends object> {
    get(): T
    getSnapshot(): T
    set(patch: Partial<T>): void
    subscribe(listener: () => void): () => void
  }

  /** 极简可订阅状态。 */
  function createStore<T extends object>(initial: T): Store<T> {
    let state = initial
    const listeners = new Set<() => void>()
    return {
      get: () => state,
      getSnapshot: () => state,
      set: (patch) => {
        state = { ...state, ...patch }
        for (const listener of listeners) listener()
      },
      subscribe: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }
  }

  /** 告警对话框请求。 */
  const dialog = createStore<{ request: DialogRequest | null }>({ request: null })
  /** 跨组件刷新信号。 */
  const mutations = createStore({ tick: 0 })
  /** 面板页签意图（供「打开回收站」跳转）。 */
  const panelIntent = createStore<{ tab: PanelTab }>({ tab: 'sessions' })

  /** 订阅任意 ObservableSnapshot / WorkspaceSource。 */
  function useObservable<T>(source: SnapshotSource<T>): T {
    const subscribe = React.useCallback((listener: () => void) => source.subscribe(listener), [source])
    const getSnapshot = React.useCallback(() => source.getSnapshot(), [source])
    return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  }

  function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
  }

  /** 统一请求封装。 */
  async function request<T>(pathname: string, options?: RequestInit): Promise<T> {
    const response = await fetch(`${API}${pathname}`, {
      cache: 'no-store',
      ...options,
      ...(options?.body === undefined
        ? {}
        : { headers: { 'Content-Type': 'application/json', ...(options.headers ?? {}) } }),
    })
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
      const error = new Error(message) as Error & { payload?: unknown }
      error.payload = payload
      throw error
    }
    return payload as T
  }

  /** 相对时间文案。 */
  function relativeTime(value: number | undefined): string {
    if (typeof value !== 'number' || value <= 0) return ''
    const delta = Date.now() - value
    if (delta < 60_000) return text.relativeNow
    if (delta < 3_600_000) return text.minutesAgo(Math.floor(delta / 60_000))
    if (delta < 86_400_000) return text.hoursAgo(Math.floor(delta / 3_600_000))
    return text.daysAgo(Math.floor(delta / 86_400_000))
  }

  /** 会话显示名：标题 → 目录名 → id。 */
  function displayName(row: SessionRow): string {
    if (typeof row.displayTitle === 'string' && row.displayTitle !== '') return row.displayTitle
    if (typeof row.title === 'string' && row.title !== '') return row.title
    if (typeof row.cwd === 'string' && row.cwd !== '') {
      return row.cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? String(row.id)
    }
    return String(row.id)
  }

  /** 由会话列表快照构建父子树。 */
  function buildTree(snapshot: SessionSnapshot | undefined, present: Set<string> | null): SessionTree {
    const rows: SessionRow[] = []
    for (const id of snapshot?.ids ?? []) {
      const row = snapshot?.byId?.[id]
      if (row === undefined || row.blank) continue
      if (present !== null && !present.has(id)) continue
      rows.push(row)
    }
    const byId = new Map(rows.map((row) => [row.id, row]))
    const children = new Map<string, SessionRow[]>()
    const roots: SessionRow[] = []
    for (const row of rows) {
      const parent = row.origin === 'subagent' ? row.parentId : undefined
      if (parent !== undefined && byId.has(parent)) {
        const list = children.get(parent)
        if (list === undefined) children.set(parent, [row])
        else list.push(row)
      } else {
        roots.push(row)
      }
    }
    const byRecency = (left: SessionRow, right: SessionRow) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0)
    roots.sort(byRecency)
    for (const list of children.values()) list.sort(byRecency)
    return { rows, byId, children, roots }
  }

  /** 收集一条会话及其全部子代理后代。 */
  function collectSubtree(tree: SessionTree, rootIds: string[]): string[] {
    const targets: string[] = []
    const seen = new Set<string>()
    const visit = (id: string): void => {
      if (seen.has(id) || !tree.byId.has(id)) return
      seen.add(id)
      targets.push(id)
      for (const child of tree.children.get(id) ?? []) visit(child.id)
    }
    for (const id of rootIds) visit(id)
    return targets
  }

  /** 删除入口：弹出告警对话框，确认后调用宿主接口。 */
  function askDelete(ctx: ClientContext, rootIds: string[], titles: Record<string, string>): void {
    const snapshot = ctx.sessions.list.getSnapshot()
    const tree = buildTree(snapshot, null)
    const ids = collectSubtree(tree, rootIds)
    const childCount = Math.max(0, ids.length - rootIds.length)
    const labels = ids.map((id) => titles[id] ?? displayName(tree.byId.get(id) ?? { id }))
    dialog.set({
      request: {
        title: text.confirmTitle,
        lines: [text.confirmBody(ids.length, childCount)],
        hint: text.confirmHint,
        items: labels,
        action: text.confirmAction,
        danger: true,
        run: async () => {
          const payload = await request<DeleteResult>('/delete', {
            method: 'POST',
            body: JSON.stringify({ ids: rootIds, titles }),
          })
          // 仍存活于内存的会话不会立刻从宿主列表消失：归档以立即隐藏，并清理选择
          const nav = ctx.get('uiWorkspace') as UiWorkspaceService | undefined
          for (const id of payload.live ?? []) {
            try {
              await nav?.archiveSession?.(id)
            } catch {
              // 归档失败不阻断删除结果
            }
          }
          await ctx.sessions.refresh()
          mutations.set({ tick: mutations.get().tick + 1 })
          ctx.contextMenus.notify(text.deleted(payload.deleted?.length ?? ids.length), true, {
            label: text.openTrash,
            run: () => {
              panelIntent.set({ tab: 'trash' })
              try {
                ctx.layout.selectPanel(PANEL_ID)
              } catch {
                // 面板未注册时只保留提示
              }
            },
            failureLabel: text.actionFailed(text.openTrash),
          })
        },
      },
    })
  }

  /** 会话管理面板。 */
  function createManagerPanel(ctx: ClientContext): () => ReactTypes.ReactElement | null {
    return function ManagerPanel() {
      const list = useObservable(ctx.sessions.list)
      const workspaces = useObservable(ctx.workspaces.list)
      const intent = useObservable(panelIntent)
      const progress = useObservable(mutations)
      // 语言切换后重新渲染：t 读取的是当前 locale 快照
      useObservable(ctx.locale)

      const [tab, setTab] = React.useState<PanelTab>('sessions')
      const [query, setQuery] = React.useState('')
      const [present, setPresent] = React.useState<Set<string> | null>(null)
      const [selected, setSelected] = React.useState<Set<string>>(() => new Set())
      const [expanded, setExpanded] = React.useState<Set<string>>(() => new Set())
      const [trash, setTrash] = React.useState<TrashState>({ phase: 'idle', entries: [], error: null })
      const [loadError, setLoadError] = React.useState<string | null>(null)

      // 页签跳转意图
      React.useEffect(() => {
        if (intent.tab !== tab) setTab(intent.tab)
      }, [intent.tab])

      const loadState = React.useCallback(async () => {
        try {
          const payload = await request<StateResult>('/state')
          setPresent(new Set(payload.ids ?? []))
          setLoadError(null)
        } catch (error) {
          setLoadError(errorMessage(error))
        }
      }, [])

      const loadTrash = React.useCallback(async () => {
        setTrash((current) => ({ ...current, phase: 'loading' }))
        try {
          const payload = await request<TrashResult>('/trash')
          setTrash({ phase: 'ready', entries: payload.entries ?? [], error: null })
        } catch (error) {
          setTrash({ phase: 'error', entries: [], error: errorMessage(error) })
        }
      }, [])

      // 挂载与每次删除/恢复后同时刷新会话状态与回收站，页签计数无需进入回收站才可见
      React.useEffect(() => {
        void loadState()
        void loadTrash()
      }, [loadState, loadTrash, progress.tick])

      const refreshAll = React.useCallback(() => {
        void loadState()
        void loadTrash()
        void ctx.sessions.refresh()
      }, [loadState, loadTrash])

      const snapshot = list
      const tree = React.useMemo(() => buildTree(snapshot, present), [snapshot, present])
      const archived = React.useMemo(
        () => new Set(workspaces?.archivedSessionIds ?? []),
        [workspaces?.archivedSessionIds],
      )
      const workspaceItems = workspaces?.items ?? []
      const total = tree.rows.length
      const childTotal = tree.rows.filter((row) => row.origin === 'subagent').length
      const trashCount = trash.entries.reduce((sum, entry) => sum + (entry.items?.length ?? 0), 0)

      const toggleExpanded = (id: string): void => {
        setExpanded((current) => {
          const next = new Set(current)
          if (next.has(id)) next.delete(id)
          else next.add(id)
          return next
        })
      }
      const toggleSelected = (id: string): void => {
        setSelected((current) => {
          const next = new Set(current)
          if (next.has(id)) next.delete(id)
          else next.add(id)
          return next
        })
      }
      const titlesOf = (ids: string[]): Record<string, string> => {
        const titles: Record<string, string> = {}
        for (const id of ids) titles[id] = displayName(tree.byId.get(id) ?? { id })
        return titles
      }

      if (tab === 'trash') {
        return h(
          React.Fragment,
          null,
          h('style', null, CSS),
          h(
            'div',
            { className: 'sc-page' },
            h(
              'div',
              { className: 'sc-head' },
              h('div', { className: 'sc-head-row' },
                h('h1', { className: 'sc-title' }, text.title),
                h('div', { className: 'sc-tabs', role: 'tablist' },
                  tabButton('sessions', text.tabSessions, tab, setTab),
                  tabButton('trash', `${text.tabTrash}${trashCount > 0 ? ` (${trashCount})` : ''}`, tab, setTab),
                ),
                h('span', { className: 'sc-spacer' }),
                trash.phase === 'ready' && trash.entries.length > 0
                  ? h('button', {
                      type: 'button',
                      className: 'sc-button sc-danger',
                      onClick: () => askEmptyTrash(ctx, trash.entries),
                    }, text.emptyTrash)
                  : null,
                h('button', { type: 'button', className: 'sc-button', onClick: refreshAll }, text.refresh),
              ),
              h('div', { className: 'sc-hint' }, text.trashHint),
            ),
            h('div', { className: 'sc-body' }, renderTrash(ctx, trash)),
          ),
        )
      }

      const trimmed = query.trim().toLowerCase()
      const matched = trimmed === ''
        ? null
        : tree.rows.filter((row) => {
            const name = displayName(row).toLowerCase()
            const cwd = String(row.cwd ?? '').toLowerCase()
            return name.includes(trimmed) || cwd.includes(trimmed)
          })

      const groups: Group[] = []
      if (matched === null) {
        const buckets: Group[] = workspaceItems.map((item) => ({
          key: item.workspaceId,
          title:
            item.title ||
            String(item.path ?? '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() ||
            String(item.path ?? ''),
          rows: [],
        }))
        const other: Group = { key: '__other', title: text.ungrouped, rows: [] }
        // 与侧栏一致：按工作区的会话归属分组，未归属的会话进入「未分组」
        const accounted = new Map<string, string>()
        for (const item of workspaceItems) {
          for (const id of item.sessionIds ?? []) accounted.set(id, item.workspaceId)
        }
        for (const root of tree.roots) {
          const bucket = buckets.find((item) => item.key === accounted.get(root.id)) ?? other
          bucket.rows.push(root)
        }
        for (const bucket of buckets) if (bucket.rows.length > 0) groups.push(bucket)
        if (other.rows.length > 0) groups.push(other)
      }

      const selectedIds = [...selected].filter((id) => tree.byId.has(id))

      return h(
        React.Fragment,
        null,
        h('style', null, CSS),
        h(
          'div',
          { className: 'sc-page' },
          h(
            'div',
            { className: 'sc-head' },
            h('div', { className: 'sc-head-row' },
              h('h1', { className: 'sc-title' }, text.title),
              h('div', { className: 'sc-tabs', role: 'tablist' },
                tabButton('sessions', text.tabSessions, tab, setTab),
                tabButton('trash', `${text.tabTrash}${trashCount > 0 ? ` (${trashCount})` : ''}`, tab, setTab),
              ),
              h('span', { className: 'sc-spacer' }),
              h('span', { className: 'sc-count' }, text.counts(total - childTotal, childTotal)),
              selectedIds.length > 0
                ? h('button', {
                    type: 'button',
                    className: 'sc-button sc-danger',
                    onClick: () => askDelete(ctx, selectedIds, titlesOf(selectedIds)),
                  }, `${text.deleteSelected} (${selectedIds.length})`)
                : null,
              h('button', { type: 'button', className: 'sc-button', onClick: refreshAll }, text.refresh),
            ),
            h('div', { className: 'sc-search-row' },
              h('input', {
                className: 'sc-search',
                type: 'search',
                value: query,
                placeholder: text.searchPlaceholder,
                'aria-label': text.searchPlaceholder,
                onChange: (event) => setQuery(event.target.value),
              }),
            ),
            loadError !== null ? h('div', { className: 'sc-error', role: 'alert' }, text.loadFailed(loadError)) : null,
          ),
          h(
            'div',
            { className: 'sc-body' },
            total === 0
              ? h('div', { className: 'sc-empty' }, text.empty)
              : matched !== null
                ? matched.length === 0
                  ? h('div', { className: 'sc-empty' }, text.noMatch)
                  : h('div', null, matched.map((row) => rowNode(ctx, row, 0, tree, expanded, toggleExpanded, selected, toggleSelected, archived, titlesOf)))
                : groups.length === 0
                  ? h('div', { className: 'sc-empty' }, text.empty)
                  : groups.map((group) =>
                      h(
                        'section',
                        { key: group.key, className: 'sc-group' },
                        h('div', { className: 'sc-group-title' }, group.title),
                        group.rows.map((row) =>
                          rowNode(ctx, row, 0, tree, expanded, toggleExpanded, selected, toggleSelected, archived, titlesOf),
                        ),
                      ),
                    ),
          ),
        ),
      )
    }
  }

  /** 页签按钮。 */
  function tabButton(id: PanelTab, label: string, active: PanelTab, setTab: (tab: PanelTab) => void) {
    return h(
      'button',
      {
        type: 'button',
        role: 'tab',
        'aria-selected': active === id,
        className: 'sc-tab',
        onClick: () => setTab(id),
      },
      label,
    )
  }

  /** 渲染一条会话及其子会话。 */
  function rowNode(
    ctx: ClientContext,
    row: SessionRow,
    depth: number,
    tree: SessionTree,
    expanded: Set<string>,
    toggleExpanded: (id: string) => void,
    selected: Set<string>,
    toggleSelected: (id: string) => void,
    archived: Set<string>,
    titlesOf: (ids: string[]) => Record<string, string>,
  ): ReactTypes.ReactNode {
    const children = tree.children.get(row.id) ?? []
    const open = expanded.has(row.id)
    const isArchived = archived.has(row.id)
    return h(
      React.Fragment,
      { key: row.id },
      h(
        'div',
        {
          className: 'sc-row',
          style: { paddingLeft: 8 + depth * 18 },
          onContextMenu: (event: ReactTypes.MouseEvent<HTMLDivElement>) => {
            event.preventDefault()
            askDelete(ctx, [row.id], titlesOf([row.id]))
          },
        },
        children.length > 0
          ? h('button', {
              type: 'button',
              className: 'sc-chevron',
              'aria-label': open ? '折叠' : '展开',
              'aria-expanded': open,
              onClick: () => toggleExpanded(row.id),
            }, h('svg', { viewBox: '0 0 16 16', width: 12, height: 12, 'aria-hidden': true },
              h('path', {
                d: open ? 'M3.5 6l4.5 4.5L12.5 6' : 'M6 3.5L10.5 8 6 12.5',
                fill: 'none',
                stroke: 'currentColor',
                'stroke-width': 1.5,
                'stroke-linecap': 'round',
                'stroke-linejoin': 'round',
              })))
          : h('span', { className: 'sc-chevron-spacer' }),
        h('input', {
          type: 'checkbox',
          className: 'sc-check',
          checked: selected.has(row.id),
          'aria-label': displayName(row),
          onChange: () => toggleSelected(row.id),
        }),
        h('span', { className: 'sc-row-title', title: displayName(row) }, displayName(row)),
        row.origin === 'subagent' ? h('span', { className: 'sc-badge' }, text.subagent) : null,
        row.running ? h('span', { className: 'sc-badge sc-badge-running' }, text.running) : null,
        isArchived ? h('span', { className: 'sc-badge' }, text.archived) : null,
        h('span', { className: 'sc-row-time' }, relativeTime(row.updatedAt)),
        h('button', {
          type: 'button',
          className: 'sc-icon-button',
          title: text.delete,
          'aria-label': text.delete,
          onClick: () => askDelete(ctx, [row.id], titlesOf([row.id])),
        }, trashIcon(14)),
      ),
      open
        ? children.map((child) =>
            rowNode(ctx, child, depth + 1, tree, expanded, toggleExpanded, selected, toggleSelected, archived, titlesOf),
          )
        : null,
    )
  }

  /** 回收站视图。 */
  function renderTrash(ctx: ClientContext, trash: TrashState): ReactTypes.ReactNode {
    if (trash.phase === 'loading' || trash.phase === 'idle') return h('div', { className: 'sc-empty' }, text.busy)
    if (trash.phase === 'error') {
      return h('div', { className: 'sc-error', role: 'alert' }, text.loadFailed(trash.error ?? ''))
    }
    if (trash.entries.length === 0) return h('div', { className: 'sc-empty' }, text.trashEmpty)
    return trash.entries.map((entry) =>
      h(
        'section',
        { key: entry.name, className: 'sc-trash-entry' },
        h(
          'div',
          { className: 'sc-trash-head' },
          h('span', { className: 'sc-trash-time' }, new Date(entry.deletedAt).toLocaleString(dateLocale())),
          h('span', { className: 'sc-count' }, formatBytes(entry.sizeBytes)),
          h('span', { className: 'sc-spacer' }),
          h('button', {
            type: 'button',
            className: 'sc-button',
            onClick: () => askRestore(ctx, entry),
          }, text.restore),
          h('button', {
            type: 'button',
            className: 'sc-button sc-danger',
            onClick: () => askPurge(ctx, [entry]),
          }, text.purge),
        ),
        h('div', { className: 'sc-trash-items' },
          entry.items.slice(0, 6).map((item) =>
            h('div', { key: item.id, className: 'sc-trash-item' },
              h('span', { className: 'sc-trash-item-title', title: item.title || item.id }, item.title || item.id),
              item.origin === 'subagent' ? h('span', { className: 'sc-badge' }, text.subagent) : null,
            ),
          ),
          entry.items.length > 6
            ? h('div', { className: 'sc-trash-more' }, text.itemMore(entry.items.length - 6))
            : null,
        ),
      ),
    )
  }

  /** 字节数展示。 */
  function formatBytes(value: unknown): string {
    const size = Number(value) || 0
    if (size < 1024) return `${size} B`
    if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
    return `${(size / 1024 / 1024).toFixed(1)} MB`
  }

  /** 恢复确认。 */
  function askRestore(ctx: ClientContext, entry: TrashEntryView): void {
    dialog.set({
      request: {
        title: text.restoreTitle,
        lines: [text.restoreBody(entry.items.length)],
        items: entry.items.map((item) => item.title || item.id),
        action: text.restore,
        danger: false,
        run: async () => {
          const payload = await request<RestoreResult>('/restore', {
            method: 'POST',
            body: JSON.stringify({ entries: [entry.name] }),
          })
          const nav = ctx.get('uiWorkspace') as UiWorkspaceService | undefined
          for (const id of payload.restored ?? []) {
            try {
              await nav?.unarchiveSession?.(id)
            } catch {
              // 未归档的会话无需恢复归档状态
            }
          }
          await ctx.sessions.refresh()
          mutations.set({ tick: mutations.get().tick + 1 })
          ctx.contextMenus.notify(text.restored(payload.restored?.length ?? 0), true)
        },
      },
    })
  }

  /** 彻底删除确认。 */
  function askPurge(ctx: ClientContext, entries: TrashEntryView[]): void {
    const count = entries.reduce((total, entry) => total + entry.items.length, 0)
    dialog.set({
      request: {
        title: text.purgeTitle,
        lines: [text.purgeBody(count)],
        items: entries.flatMap((entry) => entry.items.map((item) => item.title || item.id)).slice(0, 8),
        action: text.purge,
        danger: true,
        run: async () => {
          const payload = await request<PurgeResult>('/purge', {
            method: 'POST',
            body: JSON.stringify({ entries: entries.map((entry) => entry.name) }),
          })
          if ((payload.purged ?? []).length === 0) throw new Error(text.actionFailed(text.purge))
          mutations.set({ tick: mutations.get().tick + 1 })
          ctx.contextMenus.notify(text.purged(count), true)
        },
      },
    })
  }

  /** 清空回收站。 */
  function askEmptyTrash(ctx: ClientContext, entries: TrashEntryView[]): void {
    dialog.set({
      request: {
        title: text.purgeTitle,
        lines: [text.purgeBody(entries.reduce((total, entry) => total + entry.items.length, 0))],
        items: [],
        action: text.emptyTrash,
        danger: true,
        run: async () => {
          await request<PurgeResult>('/purge', {
            method: 'POST',
            body: JSON.stringify({ entries: entries.map((entry) => entry.name) }),
          })
          mutations.set({ tick: mutations.get().tick + 1 })
          ctx.contextMenus.notify(text.purged(entries.length), true)
        },
      },
    })
  }

  /** 告警对话框（挂在 shell.overlay）。 */
  function createConfirmDialog(): () => ReactTypes.ReactElement | null {
    return function ConfirmDialog() {
      const state = React.useSyncExternalStore(dialog.subscribe, dialog.get, dialog.get)
      const request = state.request
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState<string | null>(null)
      const confirmRef = React.useRef<HTMLButtonElement | null>(null)

      const close = React.useCallback(() => {
        if (!busy) dialog.set({ request: null })
      }, [busy])

      React.useEffect(() => {
        if (request === null) return undefined
        setBusy(false)
        setError(null)
        const focusTimer = setTimeout(() => confirmRef.current?.focus(), 30)
        const onKeyDown = (event: KeyboardEvent): void => {
          if (event.key === 'Escape') {
            event.preventDefault()
            if (!busy) dialog.set({ request: null })
          }
        }
        window.addEventListener('keydown', onKeyDown, true)
        return () => {
          clearTimeout(focusTimer)
          window.removeEventListener('keydown', onKeyDown, true)
        }
      }, [request])

      if (request === null) return null

      const run = async (): Promise<void> => {
        setBusy(true)
        setError(null)
        try {
          await request.run()
          setBusy(false)
          dialog.set({ request: null })
        } catch (reason) {
          setBusy(false)
          setError(errorMessage(reason))
        }
      }

      return h(
        React.Fragment,
        null,
        h('style', null, CSS),
        h(
          'div',
          {
            className: 'sc-backdrop',
            onPointerDown: (event: ReactTypes.PointerEvent<HTMLDivElement>) => {
              if (event.target === event.currentTarget) close()
            },
          },
          h(
            'div',
            {
              className: 'sc-modal',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-label': request.title,
            },
            h('h2', { className: 'sc-modal-title' }, request.title),
            request.lines?.map((line) => h('p', { key: line, className: 'sc-modal-text' }, line)),
            request.items !== undefined && request.items.length > 0
              ? h('ul', { className: 'sc-modal-list' },
                  request.items.slice(0, 8).map((item, index) =>
                    h('li', { key: `${item}-${String(index)}`, title: item }, item),
                  ))
              : null,
            request.hint !== undefined ? h('p', { className: 'sc-modal-hint' }, request.hint) : null,
            error !== null ? h('p', { className: 'sc-error', role: 'alert' }, error) : null,
            h(
              'div',
              { className: 'sc-modal-actions' },
              h('button', { type: 'button', className: 'sc-button', disabled: busy, onClick: close }, text.cancel),
              h(
                'button',
                {
                  type: 'button',
                  ref: confirmRef,
                  className: request.danger ? 'sc-button sc-danger sc-primary' : 'sc-button sc-primary',
                  disabled: busy,
                  onClick: () => { void run() },
                },
                busy ? text.busy : request.action,
              ),
            ),
          ),
        ),
      )
    }
  }

  /** 会话管理入口图标。 */
  function PanelIcon(props: { size?: number }) {
    const size = typeof props?.size === 'number' ? props.size : 16
    return h('span', { className: 'sc-icon', style: { width: size, height: size } }, trashIcon(size))
  }

  /** 右键菜单中的删除图标。 */
  function DeleteIcon() {
    return h('span', { className: 'sc-icon', style: { width: 16, height: 16 } }, trashIcon(16))
  }

  /** 垃圾桶线稿；与宿主菜单图标保持同样的大小与线条粗细。 */
  function trashIcon(size: number) {
    return h(
      'svg',
      {
        viewBox: '0 0 16 16',
        width: size,
        height: size,
        fill: 'none',
        'aria-hidden': true,
        style: { display: 'block', flex: '0 0 auto' },
      },
      h('path', {
        d: 'M2.6 4.4h10.8M6.4 4.4V3c0-.4.3-.7.7-.7h1.8c.4 0 .7.3.7.7v1.4M4.1 4.4l.6 8.7c0 .5.4.9.9.9h4.8c.5 0 .9-.4.9-.9l.6-8.7M6.6 7.1v4.7M9.4 7.1v4.7',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': 1.35,
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      }),
    )
  }

  return {
    inject: ['slots', 'locale', 'sessions', 'workspaces', 'contextMenus', 'layout'],
    apply(ctx: ClientContext): void {
      localeRuntime = ctx.locale
      ctx.effect(() => ctx.locale.register(LOCALE_NS, dictionaries), 'session-cleaner: locale')
      t = ctx.locale.bind(LOCALE_NS)

      // 会话右键菜单：删除会话
      ctx.effect(() => ctx.contextMenus.register({
        id: 'session-cleaner.delete',
        target: 'session',
        order: 700,
        resolve(target) {
          return [{
            id: 'delete',
            label: text.delete,
            icon: { key: 'session-cleaner.delete' },
            danger: true,
            separatorBefore: true,
            run: () => { askDelete(ctx, [target.sessionId], { [target.sessionId]: target.displayTitle ?? '' }) },
          }]
        },
      }), 'session-cleaner: session menu')

      // 菜单图标
      ctx.effect(() => ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
        name: 'contextMenu.icon',
        key: 'session-cleaner.delete',
      }, DeleteIcon)), 'session-cleaner: menu icon')

      // 告警对话框
      ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'session-cleaner-dialog',
        order: 80,
      }, createConfirmDialog())), 'session-cleaner: confirm dialog')

      // 侧栏入口 + 全局面板
      ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 60,
        // label 使用函数形式：侧栏在语言变化时会重新调用，不能直接传对象
        label: () => text.panel,
      }, PanelIcon)), 'session-cleaner: sidebar entry')

      ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
      }, createManagerPanel(ctx))), 'session-cleaner: manager panel')
    },
  }
}

const CSS = `
.sc-icon { display: inline-flex; align-items: center; justify-content: center; }
.sc-page { display: flex; flex-direction: column; height: 100%; min-height: 0; color: var(--dsw-alias-label-primary); }
.sc-head { padding: 14px 20px 10px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.sc-head-row { display: flex; align-items: center; gap: 10px; }
.sc-title { margin: 0; font-size: 15px; font-weight: 600; }
.sc-tabs { display: inline-flex; gap: 2px; padding: 2px; border-radius: 8px; background: var(--dsw-alias-bg-layer-2); }
.sc-tab { height: 26px; padding: 0 10px; border: 0; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; cursor: pointer; }
.sc-tab:hover { color: var(--dsw-alias-label-primary); }
.sc-tab[aria-selected="true"] { background: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-layer-2)); color: var(--dsw-alias-label-primary); }
.sc-spacer { flex: 1 1 auto; }
.sc-count { font-size: 12px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.sc-search-row { padding-top: 10px; }
.sc-search { width: 100%; height: 30px; padding: 0 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; }
.sc-search:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; border-color: transparent; }
.sc-hint { margin-top: 8px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.sc-body { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 6px 12px 28px; }
.sc-group { margin-bottom: 6px; }
.sc-group-title { padding: 10px 8px 4px; font-size: 12px; color: var(--dsw-alias-label-secondary); position: sticky; top: 0; background: var(--dsw-alias-bg-layer-1, transparent); }
.sc-row { display: flex; align-items: center; gap: 8px; height: 36px; padding-right: 8px; border-radius: 8px; }
.sc-row:hover { background: var(--dsw-alias-bg-layer-2); }
.sc-chevron, .sc-icon-button { display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; border: 0; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }
.sc-icon-button { color: var(--dsw-alias-state-error-primary); }
.sc-chevron:hover { background: var(--dsw-alias-bg-layer-1, transparent); color: var(--dsw-alias-label-primary); }
.sc-icon-button:hover { background: var(--dsw-alias-bg-layer-1, transparent); color: var(--dsw-alias-state-error-primary); }
.sc-chevron-spacer { display: inline-block; width: 22px; }
.sc-check { width: 14px; height: 14px; accent-color: var(--dsw-alias-brand-primary); }
.sc-row-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }
.sc-row-time { font-size: 11px; color: var(--dsw-alias-label-secondary); white-space: nowrap; font-variant-numeric: tabular-nums; }
.sc-badge { flex: 0 0 auto; padding: 1px 6px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 999px; font-size: 10px; line-height: 16px; color: var(--dsw-alias-label-secondary); }
.sc-badge-running { color: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); }
.sc-empty { padding: 40px 8px; text-align: center; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.sc-error { margin: 8px 0; font-size: 12px; color: var(--dsw-alias-state-error-primary); }
.sc-button { height: 28px; padding: 0 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; cursor: pointer; white-space: nowrap; }
.sc-button:hover { background: var(--dsw-alias-bg-layer-2); }
.sc-button:disabled { opacity: .55; cursor: default; }
.sc-danger { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); }
.sc-danger:hover { background: var(--dsw-alias-bg-layer-2); }
.sc-primary { font-weight: 600; }
.sc-trash-entry { margin: 10px 0; padding: 10px 12px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; }
.sc-trash-head { display: flex; align-items: center; gap: 10px; }
.sc-trash-time { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.sc-trash-items { margin-top: 8px; display: flex; flex-direction: column; gap: 4px; }
.sc-trash-item { display: flex; align-items: center; gap: 8px; font-size: 12px; }
.sc-trash-item-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sc-trash-more { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.sc-backdrop { position: fixed; inset: 0; z-index: 1200; display: flex; align-items: center; justify-content: center; padding: 24px; background: rgba(0, 0, 0, .38); pointer-events: auto; }
.sc-modal { width: min(440px, 100%); max-height: calc(100vh - 48px); overflow: auto; padding: 20px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; background: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-layer-2)); box-shadow: 0 20px 60px rgba(0, 0, 0, .35); }
.sc-modal-title { margin: 0 0 10px; font-size: 15px; font-weight: 600; }
.sc-modal-text { margin: 0 0 8px; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); }
.sc-modal-hint { margin: 8px 0 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.sc-modal-list { margin: 10px 0 0; padding: 8px 10px; max-height: 160px; overflow: auto; list-style: none; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; font-size: 12px; line-height: 20px; color: var(--dsw-alias-label-secondary); }
.sc-modal-list li { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sc-modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 18px; }
`
