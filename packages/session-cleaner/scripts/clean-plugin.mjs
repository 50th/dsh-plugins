// 删除插件构建产物；源码与清单不受影响。
import fs from 'node:fs/promises'

for (const file of ['index.js', 'client.js', 'client.js.map']) {
  await fs.rm(file, { force: true })
}
