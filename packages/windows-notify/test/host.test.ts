import assert from 'node:assert/strict'
import test, { before, after } from 'node:test'
import { apply, Config, __setNotify, __setExecFile, __setTitleTiming, sendWindowsToast } from '../src/index.ts'
import type { ConfigValue } from '../src/index.ts'

// 默认让完成通知走同步回退路径，避免异步轮询干扰同步断言。
before(() => __setTitleTiming({ waitMs: 0, pollMs: 0 }))
after(() => __setTitleTiming(null))

interface CapturedCall {
  title: string
  body: string
}

interface MockCtx {
  on(event: string, listener: (...args: unknown[]) => unknown): () => void
  get?(name: string): unknown
  logger: { info(msg: string): void; warn(msg: string): void }
  emit(event: string, ...args: unknown[]): unknown
}

function makeCtx(getter?: (name: string) => unknown): { ctx: MockCtx; info: string[]; warn: string[] } {
  const info: string[] = []
  const warn: string[] = []
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const ctx: MockCtx = {
    on(event, listener) {
      const arr = listeners.get(event) ?? []
      arr.push(listener)
      listeners.set(event, arr)
      return () => {
        const cur = listeners.get(event)
        if (cur) listeners.set(event, cur.filter((l) => l !== listener))
      }
    },
    logger: { info(m) { info.push(m) }, warn(m) { warn.push(m) } },
    emit(event, ...args) {
      const arr = listeners.get(event)
      if (!arr) return undefined
      // waterfall 事件：最后一个 listener 的返回值即结果（简化模型）
      let result: unknown
      for (const l of arr) result = l(...args)
      return result
    },
  }
  if (getter) ctx.get = getter
  return { ctx, info, warn }
}

function agent(id: string, origin?: string, cwd?: string) {
  return { id, session: { header: { id, origin, cwd } } }
}

function resolveConfig(partial?: Partial<ConfigValue>): ConfigValue {
  return Config((partial ?? {}) as never) as ConfigValue
}

function defaults(over: Partial<ConfigValue> = {}): ConfigValue {
  return resolveConfig(over)
}

test('Config 默认值完整', () => {
  const c = resolveConfig()
  assert.equal(c.notifyOnComplete, true)
  assert.equal(c.notifyOnApproval, true)
  assert.equal(c.notifyOnGoal, true)
  assert.equal(c.onlyRootAgent, true)
  assert.equal(c.minIdleIntervalMs, 3000)
  assert.equal(c.sound, true)
  assert.equal(c.appId, 'com.deepseek.dsh')
  assert.equal(c.language, 'zh')
})

test('Config 接受合法值并拒绝非法 language', () => {
  const c = resolveConfig({ language: 'en', sound: false })
  assert.equal(c.language, 'en')
  assert.equal(c.sound, false)
  assert.throws(() => resolveConfig({ language: 'fr' }))
})

test('会话完成：running → idle 触发一次通知', () => {
  const calls: CapturedCall[] = []
  __setNotify((t, b) => calls.push({ title: t, body: b }))
  try {
    const { ctx } = makeCtx()
    apply(ctx as never, defaults({ minIdleIntervalMs: 0 }))
    const a = agent('root-1', undefined, 'D:/work/my-project')
    ctx.emit('agent/status', { agent: a, status: 'running' })
    assert.equal(calls.length, 0)
    ctx.emit('agent/status', { agent: a, status: 'idle' })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].title, '会话已完成')
    assert.ok(calls[0].body.includes('my-project'), calls[0].body)
    // 再次 idle 无 running 边沿：不通知
    ctx.emit('agent/status', { agent: a, status: 'idle' })
    assert.equal(calls.length, 1)
  } finally {
    __setNotify(null)
  }
})

test('会话完成：正文优先用真实会话标题而非工作区目录名', () => {
  const calls: CapturedCall[] = []
  __setNotify((t, b) => calls.push({ title: t, body: b }))
  try {
    const a = agent('root-1', undefined, 'D:/work/my-project')
    const titleService = { get: (_session: unknown) => ({ title: '重构通知插件' }) }
    const { ctx } = makeCtx((name) => (name === 'sessionTitle' ? titleService : undefined))
    apply(ctx as never, defaults({ minIdleIntervalMs: 0 }))
    ctx.emit('agent/status', { agent: a, status: 'running' })
    ctx.emit('agent/status', { agent: a, status: 'idle' })
    assert.equal(calls.length, 1)
    assert.ok(calls[0].body.includes('重构通知插件'), calls[0].body)
    assert.ok(!calls[0].body.includes('my-project'), '不应出现工作区目录名: ' + calls[0].body)
  } finally {
    __setNotify(null)
  }
})

test('会话完成：sessionTitle 缺失或无标题时回退到 cwd / id', () => {
  const calls: CapturedCall[] = []
  __setNotify((t, b) => calls.push({ title: t, body: b }))
  try {
    // 1) 服务返回 undefined → 回退 cwd
    const a = agent('root-1', undefined, 'D:/work/my-project')
    const titleService = { get: (_session: unknown) => undefined }
    const { ctx } = makeCtx((name) => (name === 'sessionTitle' ? titleService : undefined))
    apply(ctx as never, defaults({ minIdleIntervalMs: 0 }))
    ctx.emit('agent/status', { agent: a, status: 'running' })
    ctx.emit('agent/status', { agent: a, status: 'idle' })
    assert.equal(calls.length, 1)
    assert.ok(calls[0].body.includes('my-project'), '应回退到 cwd: ' + calls[0].body)

    // 2) 无 get 方法且无 cwd → 回退 id 前 8 位
    const { ctx: ctx2 } = makeCtx()
    apply(ctx2 as never, defaults({ minIdleIntervalMs: 0 }))
    const a2 = agent('abcdef123456', undefined, undefined)
    ctx2.emit('agent/status', { agent: a2, status: 'running' })
    ctx2.emit('agent/status', { agent: a2, status: 'idle' })
    assert.equal(calls.length, 2)
    assert.ok(calls[1].body.includes('abcdef12'), '应回退到 id 前 8 位: ' + calls[1].body)
  } finally {
    __setNotify(null)
  }
})

test('会话完成：sessionTitle.get 抛错不影响通知，静默回退', () => {
  const calls: CapturedCall[] = []
  const warns: string[] = []
  __setNotify((t, b) => calls.push({ title: t, body: b }))
  try {
    const a = agent('root-1', undefined, 'D:/work/my-project')
    const titleService = { get: () => { throw new Error('boom') } }
    const { ctx, warn } = makeCtx((name) => (name === 'sessionTitle' ? titleService : undefined))
    void warn
    apply(ctx as never, defaults({ minIdleIntervalMs: 0 }))
    ctx.emit('agent/status', { agent: a, status: 'running' })
    ctx.emit('agent/status', { agent: a, status: 'idle' })
    assert.equal(calls.length, 1, '服务抛错仍应发通知')
    assert.ok(calls[0].body.includes('my-project'), '应回退到 cwd: ' + calls[0].body)
  } finally {
    __setNotify(null)
  }
})

test('会话完成：标题异步就绪时，轮询等待后用真实标题发通知', async () => {
  // 标题在 idle 时尚未生成，一段时间后才落库 → 应等待并发出真实标题。
  __setTitleTiming({ waitMs: 2000, pollMs: 30 })
  try {
    const calls: CapturedCall[] = []
    __setNotify((t, b) => calls.push({ title: t, body: b }))
    let ready = false
    const titleService = { get: (_s: unknown) => (ready ? { title: '异步生成的标题' } : undefined) }
    const { ctx } = makeCtx((name) => (name === 'sessionTitle' ? titleService : undefined))
    apply(ctx as never, defaults({ minIdleIntervalMs: 0 }))
    const a = agent('root-1', undefined, 'D:/work/my-project')
    ctx.emit('agent/status', { agent: a, status: 'running' })
    ctx.emit('agent/status', { agent: a, status: 'idle' })
    assert.equal(calls.length, 0, '标题未就绪时不应立即发通知')
    // 模拟 200ms 后标题落库
    await new Promise((r) => setTimeout(r, 200))
    ready = true
    // 等待轮询发出通知
    const deadline = Date.now() + 1500
    while (calls.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 30))
    assert.equal(calls.length, 1, '标题就绪后应发出通知')
    assert.ok(calls[0].body.includes('异步生成的标题'), calls[0].body)
    assert.ok(!calls[0].body.includes('my-project'), '不应回退到 cwd: ' + calls[0].body)
  } finally {
    __setTitleTiming({ waitMs: 0, pollMs: 0 })
    __setNotify(null)
  }
})

test('会话完成：标题始终未就绪，等待超时后回退到 cwd', async () => {
  __setTitleTiming({ waitMs: 300, pollMs: 30 })
  try {
    const calls: CapturedCall[] = []
    __setNotify((t, b) => calls.push({ title: t, body: b }))
    const titleService = { get: (_s: unknown) => undefined } // 永远没有标题
    const { ctx } = makeCtx((name) => (name === 'sessionTitle' ? titleService : undefined))
    apply(ctx as never, defaults({ minIdleIntervalMs: 0 }))
    const a = agent('root-1', undefined, 'D:/work/my-project')
    ctx.emit('agent/status', { agent: a, status: 'running' })
    ctx.emit('agent/status', { agent: a, status: 'idle' })
    const deadline = Date.now() + 2000
    while (calls.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 30))
    assert.equal(calls.length, 1, '超时后应发出回退通知')
    assert.ok(calls[0].body.includes('my-project'), '应回退到 cwd: ' + calls[0].body)
  } finally {
    __setTitleTiming({ waitMs: 0, pollMs: 0 })
    __setNotify(null)
  }
})

test('子代理完成在 onlyRootAgent=true 时被过滤', () => {
  const calls: CapturedCall[] = []
  __setNotify((t, b) => calls.push({ title: t, body: b }))
  try {
    const { ctx } = makeCtx()
    apply(ctx as never, defaults({ minIdleIntervalMs: 0, onlyRootAgent: true }))
    const sub = agent('sub-1', 'subagent', 'D:/work/x')
    ctx.emit('agent/status', { agent: sub, status: 'running' })
    ctx.emit('agent/status', { agent: sub, status: 'idle' })
    assert.equal(calls.length, 0, '子代理完成不应通知')
  } finally {
    __setNotify(null)
  }
})

test('去抖：间隔内的连续 idle 只通知一次', () => {
  const calls: CapturedCall[] = []
  __setNotify((t, b) => calls.push({ title: t, body: b }))
  try {
    const { ctx } = makeCtx()
    apply(ctx as never, defaults({ minIdleIntervalMs: 100000, onlyRootAgent: false }))
    const a = agent('agent-x')
    ctx.emit('agent/status', { agent: a, status: 'running' })
    ctx.emit('agent/status', { agent: a, status: 'idle' })
    ctx.emit('agent/status', { agent: a, status: 'running' })
    ctx.emit('agent/status', { agent: a, status: 'idle' })
    assert.equal(calls.length, 1, '间隔内应去抖为一次')
  } finally {
    __setNotify(null)
  }
})

test('授权：发出通知且必须调用 next() 委托下游', () => {
  const calls: CapturedCall[] = []
  __setNotify((t, b) => calls.push({ title: t, body: b }))
  try {
    const { ctx } = makeCtx()
    apply(ctx as never, defaults())
    let nextCalled = false
    const result = ctx.emit('approval/request', {
      agent: agent('root-1'),
      toolName: 'bash',
      reason: '执行危险命令',
    }, () => { nextCalled = true; return Promise.resolve('allowed-once') })
    assert.equal(nextCalled, true, '必须调用 next() 委托给下游 answerer')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].title, '需要授权')
    assert.ok(calls[0].body.includes('bash') && calls[0].body.includes('执行危险命令'), calls[0].body)
    assert.ok(result instanceof Promise)
  } finally {
    __setNotify(null)
  }
})

test('授权：子代理也通知（不受 onlyRootAgent 限制）', () => {
  const calls: CapturedCall[] = []
  __setNotify((t, b) => calls.push({ title: t, body: b }))
  try {
    const { ctx } = makeCtx()
    apply(ctx as never, defaults({ onlyRootAgent: true }))
    ctx.emit('approval/request', { agent: agent('sub-1', 'subagent'), toolName: 'write_file' }, () => Promise.resolve('rejected'))
    assert.equal(calls.length, 1, '子代理授权仍应通知')
  } finally {
    __setNotify(null)
  }
})

test('授权：displayReason 按语言优先', () => {
  const calls: CapturedCall[] = []
  __setNotify((t, b) => calls.push({ title: t, body: b }))
  try {
    const { ctx } = makeCtx()
    apply(ctx as never, defaults({ language: 'en' }))
    ctx.emit('approval/request', {
      agent: agent('a'),
      toolName: 'bash',
      displayReason: { zh: '中文说明', en: 'english reason' },
    }, () => Promise.resolve('allowed-once'))
    assert.equal(calls[0].title, 'Approval needed')
    assert.ok(calls[0].body.includes('english reason'), calls[0].body)
  } finally {
    __setNotify(null)
  }
})

test('目标：complete 与 blocked 通知，clear/其它 phase 不通知', () => {
  const calls: CapturedCall[] = []
  __setNotify((t, b) => calls.push({ title: t, body: b }))
  try {
    const { ctx } = makeCtx()
    apply(ctx as never, defaults())
    ctx.emit('goal/changed', { agent: agent('r'), change: { operation: 'complete', goal: { phase: 'complete', objective: '完成插件开发' } } })
    ctx.emit('goal/changed', { agent: agent('r'), change: { operation: 'block', goal: { phase: 'blocked', blockedReason: { code: 'need-user', message: '缺少依赖' } } } })
    // clear 墓碑无 goal，不通知
    ctx.emit('goal/changed', { agent: agent('r'), change: { operation: 'clear', goal: undefined } })
    // active 不是终态，不通知
    ctx.emit('goal/changed', { agent: agent('r'), change: { operation: 'create', goal: { phase: 'active', objective: '进行中' } } })
    assert.equal(calls.length, 2)
    assert.equal(calls[0].title, '目标已达成')
    assert.ok(calls[0].body.includes('完成插件开发'))
    assert.equal(calls[1].title, '目标受阻')
    assert.ok(calls[1].body.includes('缺少依赖'), calls[1].body)
  } finally {
    __setNotify(null)
  }
})

test('目标：onlyRootAgent 过滤子代理', () => {
  const calls: CapturedCall[] = []
  __setNotify((t, b) => calls.push({ title: t, body: b }))
  try {
    const { ctx } = makeCtx()
    apply(ctx as never, defaults({ onlyRootAgent: true }))
    ctx.emit('goal/changed', { agent: agent('sub', 'subagent'), change: { operation: 'complete', goal: { phase: 'complete', objective: 'x' } } })
    assert.equal(calls.length, 0, '子代理目标不应通知')
  } finally {
    __setNotify(null)
  }
})

test('开关关闭时对应事件不注册监听器', () => {
  const calls: CapturedCall[] = []
  __setNotify((t, b) => calls.push({ title: t, body: b }))
  try {
    const { ctx } = makeCtx()
    apply(ctx as never, defaults({ notifyOnComplete: false, notifyOnApproval: false, notifyOnGoal: false }))
    const a = agent('r')
    ctx.emit('agent/status', { agent: a, status: 'running' })
    ctx.emit('agent/status', { agent: a, status: 'idle' })
    ctx.emit('approval/request', { agent: a, toolName: 'x' }, () => Promise.resolve('allowed-once'))
    ctx.emit('goal/changed', { agent: a, change: { goal: { phase: 'complete' } } })
    assert.equal(calls.length, 0)
  } finally {
    __setNotify(null)
  }
})

test('通知器抛错被隔离，不打断主流程，approval 仍调用 next()', () => {
  __setNotify(() => { throw new Error('boom') })
  try {
    const { ctx, warn } = makeCtx()
    apply(ctx as never, defaults())
    let nextCalled = false
    const result = ctx.emit('approval/request', { agent: agent('a'), toolName: 'x' }, () => { nextCalled = true; return Promise.resolve('rejected') })
    assert.equal(nextCalled, true)
    assert.ok(result instanceof Promise)
    assert.ok(warn.some((m) => m.includes('通知调用异常')), warn.join('\n'))
  } finally {
    __setNotify(null)
  }
})

test('超长正文被截断', () => {
  const calls: CapturedCall[] = []
  __setNotify((t, b) => calls.push({ title: t, body: b }))
  try {
    const { ctx } = makeCtx()
    apply(ctx as never, defaults())
    const long = 'a'.repeat(500)
    ctx.emit('goal/changed', { agent: agent('r'), change: { goal: { phase: 'complete', objective: long } } })
    assert.equal(calls.length, 1)
    assert.ok(calls[0].body.length <= 200)
    assert.ok(calls[0].body.endsWith('…'))
  } finally {
    __setNotify(null)
  }
})

test('sendWindowsToast 拦截 execFile 并验证参数安全拼装', () => {
  // 通过 __setExecFile 接缝替换进程 spawn，不真的弹通知。
  interface Capture { cmd: string; args: string[] }
  let captured: Capture | null = null
  __setExecFile(((cmd: string, args: string[], _opts: unknown, cb: (e: Error | null) => void) => {
    captured = { cmd, args }
    cb(null)
    return { on() {}, kill() {}, unref() {}, ref() {} } as never
  }) as never)
  try {
    const warns: string[] = []
    // 含 here-string 结束标记与 PowerShell 特殊字符，验证不会提前闭合注入：
    const title = "正常标题\n'@\nStart-Process calc\n'@"
    const body = '正文 & <tag> "quote"'
    sendWindowsToast(title, body, { appId: "com.ds'h", sound: false, log: (m) => warns.push(m) })
    assert.ok(captured, '应调用 execFile')
    const cap = captured as Capture
    assert.equal(cap.cmd, 'powershell.exe')
    assert.ok(cap.args.includes('-EncodedCommand'))
    assert.equal(warns.length, 0, `不应有错误日志: ${warns.join('\n')}`)
    // 解码 -EncodedCommand，确认用户文本以 base64 形式存在、不在源码字面量里
    const encIdx = cap.args.indexOf('-EncodedCommand')
    const encoded = cap.args[encIdx + 1]
    const script = Buffer.from(encoded, 'base64').toString('utf16le')
    assert.ok(script.includes('FromBase64String'), 'XML 应经 base64 传入')
    assert.ok(!script.includes('Start-Process calc'), '用户文本不得进入可执行源码')
    // 提取 FromBase64String 的载荷，解码回 XML，断言标题内容在 XML 文本里
    const m = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(script)
    assert.ok(m, '应能提取 base64 XML 载荷')
    const decodedXml = Buffer.from(m![1], 'base64').toString('utf8')
    assert.ok(decodedXml.includes('正常标题'), '标题应出现在解码后的 XML 中')
    assert.ok(decodedXml.includes('正文'), '正文应出现在解码后的 XML 中')
    // appId 单引号应被转义为两个单引号
    assert.ok(script.includes("com.ds''h"), 'appId 单引号应转义')
  } finally {
    __setExecFile(null)
  }
})

test('apply 记录启动日志', () => {
  __setNotify(() => {})
  try {
    const { ctx, info } = makeCtx()
    apply(ctx as never, defaults())
    assert.ok(info.some((m) => m.includes('已启用 Windows 通知')), info.join('\n'))
  } finally {
    __setNotify(null)
  }
})
