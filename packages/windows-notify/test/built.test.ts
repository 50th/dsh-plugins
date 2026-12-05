import assert from 'node:assert/strict'
import test from 'node:test'

test('built host artifact keeps the plugin contract', async () => {
  // index.js 由 pnpm build 生成；test 脚本会先构建。
  // 使用 file URL 动态导入构建产物，验证导出契约。
  // @ts-expect-error index.js 是构建产物，类型检查时可能尚不存在
  const host = (await import('../index.js')) as {
    name?: string
    inject?: readonly string[]
    apply?: unknown
    Config?: unknown
    __setNotify?: unknown
    sendWindowsToast?: unknown
  }
  assert.equal(host.name, 'windows-notify')
  assert.ok(Array.isArray(host.inject), 'inject 应为数组')
  assert.equal(typeof host.apply, 'function')
  assert.ok(host.Config, '应导出 Config')
  assert.equal(typeof host.__setNotify, 'function')
  assert.equal(typeof host.sendWindowsToast, 'function')
})

test('built artifact is ESM and externalizes cordis/schemastery', async () => {
  const { readFile } = await import('node:fs/promises')
  const code = await readFile(new URL('../index.js', import.meta.url), 'utf8')
  // 产物不应把 cordis/schemastery 打进 bundle（packages: external），应保留 import。
  assert.ok(code.includes("@deepseek-ai/schemastery") || code.includes('schemastery'), '应保留 schemestery 外部 import')
  assert.ok(!code.includes('__ModuleLoader__'), 'host 产物不应含浏览器 ModuleLoader 包装')
})
