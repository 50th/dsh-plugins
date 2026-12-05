// 端到端验证：从构建产物 index.js 调用 sendWindowsToast，真弹一条 Windows toast。
// 用法：node scripts/e2e-verify.mjs
import { sendWindowsToast } from '../index.js'

const title = 'DSH windows-notify 端到端验证'
const body = `从构建产物调用 sendWindowsToast 成功。${new Date().toLocaleTimeString('zh-CN')}`
let failed = false
sendWindowsToast(title, body, {
  appId: 'com.deepseek.dsh',
  sound: true,
  log: (m) => { failed = true; console.error('FAILED:', m) },
})
// execFile 异步，等待回调窗口
setTimeout(() => {
  if (!failed) console.log('toast 已提交，请查看 Windows 通知中心。')
  process.exit(failed ? 1 : 0)
}, 2500)
