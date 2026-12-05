// 插件构建脚本：宿主半输出 ESM index.js（本插件为 host-only，无浏览器半）。
import { build } from 'esbuild'
import fs from 'node:fs/promises'
import path from 'node:path'

const cwd = process.cwd()
const pkg = JSON.parse(await fs.readFile(path.join(cwd, 'package.json'), 'utf8'))

async function exists(target) {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

const hostEntry = path.join(cwd, 'src', 'index.ts')
let built = 0

if (await exists(hostEntry)) {
  await build({
    entryPoints: [hostEntry],
    outfile: path.join(cwd, 'index.js'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    packages: 'external',
    legalComments: 'none',
    logLevel: 'info',
  })
  console.log(`[build] ${pkg.name}: src/index.ts -> index.js`)
  built += 1
}

if (built === 0) {
  console.error(`[build] ${pkg.name}: 未找到 src/index.ts`)
  process.exit(1)
}
