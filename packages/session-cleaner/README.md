# 会话清理（session-cleaner）

DSH Desktop 插件：在会话右键菜单删除会话（连带子代理子会话），删除内容先进入插件自带回收站；
同时提供按工作区分组的「会话管理」面板，可搜索、批量删除、恢复或彻底删除。

## 功能

- **会话右键删除**：会话行右键菜单新增「删除会话」。
- **级联删除**：父会话下所有 `origin = subagent` 的子会话一并处理。
- **回收站**：删除的会话日志与投影缓存移入 `$DSH_HOME/trash/sessions/<批次>/`，可恢复或彻底删除。
- **管理面板**：侧栏「会话管理」入口，按工作区分组，支持搜索标题/目录、多选删除、运行中拦截。
- **运行中保护**：正在运行的会话拒绝删除；仅存活于内存的会话删除后自动归档以立即隐藏。
- **多语言**：接入平台 locale 服务，内置 `zh` / `en`，其他语言回退到英文。

## 目录结构

```text
packages/session-cleaner/
  package.json          # 插件清单 + 完整 devDependencies（自包含，可单独拷出构建）
  cordis.patch.yml      # 插入 Loader 行：id、包名、config
  tsconfig.json         # extends ./tsconfig.base.json
  tsconfig.base.json
  scripts/
    build-plugin.mjs    # 宿主 ESM + 客户端单文件 bundle
    clean-plugin.mjs
  src/
    index.ts            # 宿主半：HTTP 接口 + 文件系统操作
    client/
      index.ts          # 浏览器半：createPlugin(React)，右键菜单 + 面板 + 确认框
  test/                 # 宿主、客户端与构建产物测试
  locale/zh.json        # 插件市场展示元信息（标题/描述）
  locale/en.json
  icon.svg
  index.js              # 构建产物（git 忽略）
  client.js             # 构建产物（git 忽略）
```

## 构建

本插件自包含构建脚本与依赖声明，既可在仓库根目录统一构建，也可单独构建：

```powershell
# 方式一：仓库根（pnpm workspace 一键构建全部插件）
pnpm install
pnpm build

# 方式二：仅本目录（把此目录单独拷到任意位置也适用）
pnpm install
pnpm build
```

构建脚本 `./scripts/build-plugin.mjs` 会：

- 把 `src/index.ts` 打成 ESM `index.js`（宿主半）
- 把 `src/client/index.ts` 打成单文件 `client.js`，并包装成 DSH 的
  `window.__ModuleLoader__.load({ id, factory })` 格式

`index.js` / `client.js` 已加入 `.gitignore`，**每次修改源码后都必须重新构建**，否则 Desktop 仍会加载旧产物。

## 安装与更新

Desktop profile（`~/.dsh/profiles/desktop`）由 Electron 应用独占管理，不能用 `dsh --profile desktop` 直接启动或修改。

1. 在仓库根目录执行 `pnpm install && pnpm build`。
2. 打开 Desktop 侧栏「插件 → 添加插件」。
3. 输入本目录绝对路径，例如 `<仓库根目录>\packages\session-cleaner`，选择「立即启用」。
4. 确认 `~/.dsh/profiles/desktop/package.json` 已出现：
   - `dsh.profile.bundles` 包含 `@local/session-cleaner`
   - `dependencies` 包含 `"@local/session-cleaner": "link:..."`
5. **重启 Desktop**（desktop profile 未启用 HMR），已打开的页面刷新一次。
6. 宿主日志出现 `[session-cleaner] 已挂载会话清理接口（sessions: ...）` 表示接口已挂载。

> 插件管理器会读取 `engines.dsh` 做兼容性检查；当前声明为 `>=0.1.5-rc.3 <0.3.0-0`（已在 Desktop 0.2.2-rc.5 使用，同时兼容 0.1.5 的客户端 API）。

## 使用

1. 在会话列表右键任意会话，选择「删除会话」。
2. 确认对话框会列出将被删除的会话及子会话数量。
3. 删除后通过侧栏「会话管理 → 回收站」恢复或彻底删除。
4. 「会话管理」面板支持：
   - 左侧页签在「会话 / 回收站」之间切换
   - 搜索标题或目录
   - 勾选多个会话后「删除选中」
   - 展开/折叠子会话

## HTTP 接口

宿主半在 `webServer` 注册前缀 `/plugins/session-cleaner`，仅接受同源、`dsh-app:` 或本机回环来源：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/state` | 磁盘上仍存在的会话 id、回收站批次/字节数 |
| GET | `/trash` | 回收站批次列表 |
| POST | `/delete` | `{ ids, titles }`，级联删除并移入回收站 |
| POST | `/restore` | `{ entries }`，按批次恢复 |
| POST | `/purge` | `{ entries }`，彻底删除批次 |

## 磁盘布局与兼容性

插件直接操作 DSH 的会话存储，布局随 DSH 版本可能变化：

| 用途 | 路径 |
|---|---|
| 会话日志 | `$DSH_HOME/sessions/<项目目录>/<会话 id>/` |
| 投影缓存 | `$DSH_HOME/storages/session_projcache/sessions/<会话 id>.json` |
| 回收站 | `$DSH_HOME/trash/sessions/<批次>/` |

已做的防护：

- 会话 id 只允许 `[A-Za-z0-9._-]`，并排除 `.` / `..`。
- 删除、恢复前都用 `insideRoot()` 校验目标仍在 `sessions` 或投影缓存根目录内；Windows 下按大小写不敏感比较。
- 无法定位日志目录且没有投影缓存的会话不会参与删除，避免只删掉一半。
- 跨盘移动（`EXDEV`）退化为复制后删除；批次写入失败会回滚已移动项。
- 升级 DSH 后先确认上述目录仍存在；若布局变化，需要同步修改 `src/index.ts` 中的 `sessionsRoot()` / `projcacheRoot()`。

## 开发

在仓库根目录（workspace）下：

```powershell
pnpm install
pnpm --filter @local/session-cleaner check
pnpm --filter @local/session-cleaner test
pnpm --filter @local/session-cleaner build
```

若把本目录单独拷出，去掉 `--filter` 直接在本目录执行 `pnpm check / pnpm test / pnpm build` 即可。

- 修改宿主半 `src/index.ts`：构建后重启 Desktop。
- 修改浏览器半 `src/client/index.ts`：构建后重启 Desktop 或刷新页面（客户端 bundle 在页面加载时注册）。
- 调试宿主接口：查看 Desktop 宿主日志中的 `[session-cleaner]` 前缀。
- 构建产物不提交；克隆后先 `pnpm install && pnpm build`。

### 客户端入口约定

`src/client/index.ts` 必须导出：

```ts
export function createPlugin(React: PluginReact): { inject: string[]; apply(ctx: ClientContext): void }
```

构建脚本负责把该模块包进 `window.__ModuleLoader__.load` 的 `factory(require)`，并在工厂物化时调用
`createPlugin(require('react'))`。这样插件源码可以脱离浏览器直接做单元测试。

### 文案

- 界面文案由 `src/client/index.ts` 内的 `dictionaries` 提供，注册到平台 locale 命名空间 `sessionCleaner`。
- 新增语言时补齐对应字典键；未提供的语言按平台 fallback 链回退到 `en`。
- `locale/*.json` 只服务插件市场的标题/描述展示，不参与界面文案。

## 已知限制

- 依赖 DSH 内部磁盘布局，DSH 升级后可能需要适配。
- 仅内置中文/英文界面文案。
- Desktop profile 未启用 HMR，宿主代码变更必须重启。
- 删除运行中的会话会被拒绝，需要先停止会话。
- 来源校验允许本机回环来源；请勿把 Desktop 的 HTTP 端口暴露到不可信网络。
