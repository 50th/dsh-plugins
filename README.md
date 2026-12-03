# DSH Desktop 插件工作区

面向 DeepSeek Harness Desktop 的本地插件集合，使用 pnpm workspace + TypeScript 管理。
每个插件同时包含宿主半（Node ESM）与浏览器半（DSH Client Module），且各自自包含
（自带 `scripts/`、`tsconfig.base.json` 与完整 `devDependencies`），单独拷出一个插件目录
也能独立 `pnpm install && pnpm build`。

## 插件

| 插件 | 位置 | 说明 |
|---|---|---|
| `@local/session-cleaner` | `packages/session-cleaner` | 会话右键删除、级联子会话、回收站、会话管理面板 |
| `@local/trae-provider` | `packages/trae-provider` | 把本机 Trae 账号的模型接入 DSH，并提供积分与模型信息面板 |

## 运行环境

- DSH Desktop：`0.2.2-rc.5`（自带 dsh runtime）
- Desktop profile：`~/.dsh/profiles/desktop`，由 Electron 应用独占管理
- Node.js：24.x
- pnpm：10.13.1（仓库声明版本）

> Desktop profile 未启用 HMR。宿主半修改后必须重启 Desktop；浏览器半修改后需重新构建并刷新页面。

## 快速开始

```powershell
pnpm install
pnpm build
pnpm check
pnpm test
```

- `pnpm build`：构建所有插件的 `index.js` 与 `client.js`
- `pnpm check`：对所有包执行 `tsc --noEmit`
- `pnpm test`：构建并运行宿主、客户端与构建产物测试
- `pnpm clean`：删除所有插件的构建产物

### 构建产物

`packages/*/index.js`、`packages/*/client.js` 由各插件自带的 `scripts/build-plugin.mjs` 生成，
已加入 `.gitignore`。新克隆或执行 `pnpm clean` 后，必须先构建，否则 Desktop 无法加载插件。

## 目录结构

```text
dsh-plugins/
  package.json              # 工作区聚合：仅 pnpm -r 脚本，无自身依赖
  pnpm-workspace.yaml       # packages/*
  pnpm-lock.yaml
  packages/
    session-cleaner/        # 自包含：可单独拷出独立 install / build
      package.json          # dsh.bundle / dsh.client / engines.dsh / exports + devDependencies
      cordis.patch.yml      # Loader 插入行
      tsconfig.json         # extends ./tsconfig.base.json
      tsconfig.base.json
      scripts/
        build-plugin.mjs    # 宿主 ESM + 客户端单文件 bundle
        clean-plugin.mjs
      src/
        index.ts            # 宿主半
        client/index.ts     # 浏览器半：导出 createPlugin(React)
      test/
      locale/
      icon.svg
      README.md
      index.js              # 构建产物（git 忽略）
      client.js             # 构建产物（git 忽略）
    trae-provider/
      # 结构同上；src/ 还包含 auth / upstream / catalog / adapter / status
```

> 每个插件是自包含的：`scripts/`、`tsconfig.base.json` 和构建工具 `devDependencies` 都在
> 插件目录内。把 `packages/<plugin>` 单独拷贝到任意位置，执行 `pnpm install && pnpm build`
> 即可独立构建出 `index.js` / `client.js`，供 Desktop 加载。

## 安装到 Desktop

1. 在仓库根目录执行：

   ```powershell
   pnpm install
   pnpm build
   ```

2. 打开 Desktop 侧栏「插件」。
3. 添加插件目录的**绝对路径**，例如：

   ```text
   <仓库根目录>\packages\session-cleaner
   ```

4. 选择「立即启用」，确认 profile 已更新：

   ```text
   ~/.dsh/profiles/desktop/package.json
   ```

   - `dsh.profile.bundles` 包含 `@local/session-cleaner`
   - `dependencies` 包含 `link:<仓库根目录>/packages/session-cleaner`

5. 重启 Desktop，并刷新页面。
6. 宿主日志出现 `[session-cleaner] 已挂载会话清理接口` 表示接口已加载。

> 不要直接修改 `~/.dsh/profiles/desktop` 下的 `package.json`、`pnpm-lock.yaml` 或
> `node_modules/@local/*` junction。profile 由 Electron 插件管理器维护，直接改容易破坏状态。

## 插件约定

### 双半结构

- **宿主半**：`src/index.ts`
  - 导出 `name`、`inject`
  - 导出 `apply(ctx)`
  - 通过 `ctx.inject(['webServer'], ...)` 注册 HTTP 接口时，只接受同源、`dsh-app:` 或本机回环来源
- **浏览器半**：`src/client/index.ts`
  - 导出 `createPlugin(React)`
  - 返回 `{ inject, apply }`
  - 构建脚本负责包装成 DSH 的 `window.__ModuleLoader__.load({ id, factory })`

### package.json

插件必须在 `package.json` 中声明：

```json
{
  "exports": {
    ".": "./index.js",
    "./client": "./client.js",
    "./locale/*.json": "./locale/*.json",
    "./icon": "./icon.svg"
  },
  "engines": {
    "dsh": ">=0.1.5-rc.3 <0.3.0-0"
  },
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": {
      "platform": "web",
      "immediately": true,
      "inject": [
        "@deepseek-ai/dsh-client-ui-sidebar",
        "@deepseek-ai/dsh-client-ui-layout",
        "@deepseek-ai/dsh-client-ui-context-menu",
        "@deepseek-ai/dsh-client-locale"
      ]
    }
  }
}
```

`dsh.client.inject` 是客户端模块顺序依赖，不是 Cordis 服务注入。
宿主服务通过客户端的 `inject: ['slots', 'locale', ...]` 声明。

### cordis.patch.yml

每个插件通过自己的 patch 文件插入 Loader 行：

```yaml
- insert:
    - id: session-cleaner
      name: '@local/session-cleaner'
      config: {}
```

### 客户端 Slot

- 使用 `ctx.slots.inject(name, () => ctx.slots.register(...))`
- `sidebar.panellist` 的 `label` **只能传字符串或函数**：

  ```ts
  label: () => text.panel
  ```

  传 `{ zh, en }` 对象会让侧栏把它当 React child 渲染并崩溃。
- `main` 面板使用与 `sidebar.panellist` 相同的 `id` / `key`。
- 右键菜单通过 `ctx.contextMenus.register()` 注册，图标通过 `contextMenu.icon` slot 提供。

### 多语言

- 界面文案注册到平台 locale 命名空间，例如 `sessionCleaner`
- 字典至少提供 `zh` / `en`，其他语言按平台 fallback 链回退到 `en`
- `locale/*.json` 只提供插件市场的标题与描述，不参与界面文案

### 磁盘与安全

以 `session-cleaner` 为例：

- 会话 id 只允许 `[A-Za-z0-9._-]`，并排除 `.` / `..`
- 所有删除/恢复目标都必须通过 `insideRoot()` 校验
- Windows 下路径比较大小写不敏感
- 跨盘移动退化为复制后删除，失败时回滚
- 修改 DSH 内部目录布局相关代码前，先在 `test/host.test.ts` 增加回归用例

## 新增插件

1. 复制 `packages/session-cleaner` 作为起点（推荐，已含自包含脚手架），或手动创建：

   ```text
   packages/<plugin>/
     package.json        # 必须声明完整 devDependencies（esbuild / typescript / tsx / 类型包）
     cordis.patch.yml
     tsconfig.json       # extends ./tsconfig.base.json
     tsconfig.base.json
     scripts/
       build-plugin.mjs  # 从现有插件复制，基于 process.cwd() 工作，无需改动
       clean-plugin.mjs
     src/index.ts
     src/client/index.ts
     test/
     locale/zh.json
     locale/en.json
     icon.svg
   ```

2. 修改包名、`cordis.patch.yml` 的 `id`/`name`、API 前缀、locale 命名空间与图标。
3. 在 `src/client/index.ts` 导出 `createPlugin(React)`。
4. 执行：

   ```powershell
   pnpm --filter @local/<plugin> check
   pnpm --filter @local/<plugin> test
   pnpm build
   ```

5. 通过 Desktop 插件页添加 `packages/<plugin>` 的绝对路径并重启。
6. 分享单个插件时，直接拷贝 `packages/<plugin>` 目录即可：它自带构建脚本与依赖声明，
   接收方在该目录内 `pnpm install && pnpm build` 即可独立构建。

## 测试

每个插件至少包含：

- `test/host.test.ts`：宿主半行为、路径防护、删除/恢复
- `test/client.test.ts`：slot 注册、locale 文案、面板渲染
- `test/built.test.ts`：构建产物仍符合 ModuleLoader 契约

修复 bug 时应先补回归测试，再修改实现。

## 兼容性

- 目标运行时：Desktop `0.2.2-rc.5`
- `engines.dsh` 当前声明：`>=0.1.5-rc.3 <0.3.0-0`
- `~/.dsh/profiles/node_modules` 中的 `@deepseek-ai/*` 可能是旧版 `0.1.5-rc.3`，其 README/API 不代表 Desktop 实际运行时
- Desktop 实际使用的 0.2.2 文档位于安装目录的 `resources/app.asar` 内，例如：
  - `dsh/docs/subsystems/slots.zh.md`
  - `dsh/docs/subsystems/client-modules.zh.md`
  - `dsh/docs/cookbook/extension-cookbook.zh.md`

## 故障排查

| 现象 | 处理 |
|---|---|
| 左侧工作区空白 | 检查 `sidebar.panellist` 的 `label` 是否为对象；改为字符串或函数后重建并刷新 |
| 插件未加载 | 确认已执行 `pnpm build`；确认 profile 链接指向 `packages/<plugin>`；重启 Desktop |
| 页面仍显示旧逻辑 | 客户端 bundle 在页面加载时注册，刷新页面或重启 Desktop |
| 类型/构建失败 | 先执行 `pnpm check`，再执行 `pnpm build` |
| 插件运行时报错 | 打开 Desktop DevTools Console 查看第一个错误 |

## 已知限制

- Desktop profile 未启用 HMR，宿主代码变更必须重启。
- 构建产物不提交，克隆后必须先构建。
- `session-cleaner` 依赖 DSH 内部磁盘布局，DSH 升级后可能需要适配。
- `trae-provider` 依赖 Trae 未公开的客户端接口，Trae 升级后协议可能变化。
