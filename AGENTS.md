# AGENTS.md

本文件面向在本仓库工作的编码代理。先读本文件，再修改代码。

## 项目概览

- 仓库：DSH Desktop 插件工作区，pnpm workspace + TypeScript
- 根目录：仓库根目录（不要在文档中写入带用户名的绝对路径）
- 当前插件：
  - `packages/session-cleaner`（`@local/session-cleaner`）
  - `packages/trae-provider`（`@local/trae-provider`，把本机 Trae 账号的模型接入 DSH）
- 历史外部副本：`~/.dsh/plugins/trae-credits` 已迁入 `packages/trae-provider`，
  仅在用户明确要求时才修改该外部目录
- 目标运行时：DSH Desktop `0.2.2-rc.5`（Electron 自带 dsh runtime）

## 硬性约束

1. **不要直接修改 Desktop profile**：`~/.dsh/profiles/desktop` 由 Electron 插件管理器独占管理。
   不要手改其 `package.json`、`pnpm-lock.yaml` 或 `node_modules/@local/*` junction。
   需要重新链接插件时，让用户通过 Desktop「插件」页操作。
2. **构建产物不入库**：`packages/*/index.js`、`packages/*/client.js` 已加入 `.gitignore`。
   修改 `src/` 后必须执行 `pnpm build`，否则 Desktop 仍加载旧产物。
3. **不要提交** `node_modules/`、构建产物、日志、`.env*`。
4. **侧栏 label 只能传字符串或函数**：`sidebar.panellist` 的 `label` 传 `{ zh, en }` 对象会导致
   React child 渲染崩溃，左侧工作区变空白。动态文案使用 `label: () => text.panel`。
5. **保留路径防护**：`session-cleaner` 直接操作 DSH 内部磁盘布局。任何涉及删除/恢复的改动
   必须保留 `safeSessionId()`、`insideRoot()`、Windows 大小写不敏感比较与回滚逻辑。
6. **语言**：代码注释、README、AGENTS 使用中文；标识符、API 字段使用英文。
7. **提交粒度**：用户偏好按功能拆分 commit；不要在一个 commit 里混合无关改动。
8. **不要伪造验证结果**：报告完成前必须实际执行 `pnpm check` 与 `pnpm test`。

## 提交前隐私与安全检查

提交前必须对所有将要提交的文件做一次隐私与安全检查，确认无误后才能 commit：

- 搜索并确认不存在：token、密码、Cookie、Authorization、Bearer、私钥、`.env`、`credentials`、
  `settings.yaml`、会话日志或任何本机凭据内容。
- 搜索并确认不存在个人用户名、`C:\Users\<name>`、`~/.dsh` 下的私密数据；文档示例使用
  占位符或项目相对路径。
- 检查 `pnpm-lock.yaml`：不得包含私有 registry 凭据、带 token 的 URL 或本机绝对路径。
- 检查 `git status --untracked-files=all`：不得把 `node_modules/`、`dist/`、构建产物、日志、
  截图或临时文件加入暂存区。
- 复核本次修改涉及的安全边界：HTTP 来源校验、路径穿越防护、文件删除/恢复范围、
  外部输入解析。
- 运行 `pnpm check` 与 `pnpm test`，确认通过后再提交。
- 一旦发现敏感信息，立即停止提交，移除或脱敏后告知用户；不要用“稍后修复”的方式绕过。

推荐扫描命令：

```powershell
git status --short --untracked-files=all
git grep -n --untracked -I -i -E "password|passwd|secret|token|api[_-]?key|credential|authorization|bearer|private key|C:\\\\Users|/Users/|/home/"
```

## 常用命令

```powershell
pnpm install
pnpm build          # pnpm -r build
pnpm check          # pnpm -r check（tsc --noEmit）
pnpm test           # pnpm -r test（构建 + 测试）
pnpm clean          # 删除构建产物

pnpm --filter @local/session-cleaner check
pnpm --filter @local/session-cleaner test
pnpm --filter @local/session-cleaner build
```

如果当前 shell 找不到 `pnpm`（本机常见），使用：

```powershell
& "$env:APPDATA\npm\pnpm.cmd" install
& "$env:APPDATA\npm\pnpm.cmd" -r test
```

## 目录结构

```text
.
├─ package.json                 # 工作区聚合：仅 pnpm -r 脚本，无自身依赖
├─ pnpm-workspace.yaml          # packages/*
└─ packages/
   └─ session-cleaner/          # 每个插件自包含：可单独拷出独立 install / build
      ├─ package.json           # 含完整 devDependencies
      ├─ cordis.patch.yml
      ├─ tsconfig.json          # extends ./tsconfig.base.json
      ├─ tsconfig.base.json
      ├─ scripts/
      │  ├─ build-plugin.mjs    # 宿主 ESM + 客户端单文件 bundle
      │  └─ clean-plugin.mjs
      ├─ src/
      │  ├─ index.ts            # 宿主半
      │  └─ client/index.ts     # 浏览器半
      ├─ test/
      ├─ locale/
      └─ icon.svg
   └─ trae-provider/
      ├─ src/
      │  ├─ index.ts            # 宿主半：注册 trae provider + 状态路由
      │  ├─ auth.ts             # 本机 Trae 登录态发现与续期
      │  ├─ upstream.ts         # Trae 网关/控制台 HTTP
      │  ├─ catalog.ts          # 模型目录
      │  ├─ adapter.ts          # dsh-llm 适配器
      │  ├─ status.ts           # 积分/模型摘要与来源校验
      │  └─ client/index.ts     # 侧栏「Trae」入口与积分、模型面板
      ├─ test/
      ├─ locale/
      └─ icon.svg
```

每个插件是自包含的：构建脚本 `scripts/`、`tsconfig.base.json` 与 `devDependencies` 都在
插件目录内。把 `packages/<plugin>` 单独拷到任意位置，执行 `pnpm install && pnpm build`
即可独立构建。

## 插件契约

### 宿主半

`src/index.ts` 必须导出：

```ts
export const name = 'session-cleaner'
export const inject = ['sessionPersistence'] as const
export function apply(ctx: Context): void
```

宿主服务（如 `webServer`、`sessionPersistence`）通过 `ctx.inject()` / `ctx.get()` 获取。
HTTP 接口只接受同源、`dsh-app:` 或本机回环来源。

### 浏览器半

`src/client/index.ts` 必须导出：

```ts
export function createPlugin(React: PluginReact): {
  inject: string[]
  apply(ctx: ClientContext): void
}
```

`scripts/build-plugin.mjs` 会：

- 用 esbuild 把 `src/client/index.ts` 打成 CJS 单文件
- 包装成 `window.__ModuleLoader__.load({ id, factory })`
- 在 factory 中调用 `createPlugin(require('react'))`

不要手写 `window.__ModuleLoader__.load`；构建脚本负责这一层。

### package.json

必须包含：

- `exports["."]` → `./index.js`
- `exports["./client"]` → `./client.js`
- `dsh.bundle.patch` → `./cordis.patch.yml`
- `dsh.client.platform = "web"`
- `engines.dsh`（当前插件为 `>=0.1.5-rc.3 <0.3.0-0`）

### 客户端 Slot

- `ctx.slots.inject(name, () => ctx.slots.register(...))`
- `sidebar.panellist` 的 `label`：字符串或函数
- `main` 面板 key 与 `sidebar.panellist` 的 id 一致
- 右键菜单：`ctx.contextMenus.register()`
- 菜单图标：`contextMenu.icon` slot

### 多语言

- 注册到平台 locale 命名空间（`sessionCleaner`）
- 至少提供 `zh` / `en`；其他语言回退 `en`
- `locale/*.json` 只服务插件市场元信息，不参与界面文案

## 新增插件

1. 复制 `packages/session-cleaner` 为 `packages/<plugin>`。
2. 修改包名、`cordis.patch.yml` 的 `id`/`name`、API 前缀、locale 命名空间、图标。
3. 实现 `src/index.ts` 与 `src/client/index.ts`。
4. 增加 `test/host.test.ts`、`test/client.test.ts`、`test/built.test.ts`。
5. 执行 `pnpm --filter @local/<plugin> check`、`test`、`pnpm build`。
6. 让用户通过 Desktop「插件」页添加 `packages/<plugin>` 的绝对路径并重启。

## 测试要求

- 修复 bug 必须先补回归测试，再改实现。
- 至少覆盖：
  - 宿主半正常路径与失败路径
  - 路径穿越/越界目标
  - slot 注册与 locale 文案
  - 构建产物的 ModuleLoader 契约
- 提交前执行：

  ```powershell
  pnpm check
  pnpm test
  ```

## 兼容性与参考

- Desktop 运行时：`0.2.2-rc.5`
- `~/.dsh/profiles/node_modules` 中的 `@deepseek-ai/*` 可能是 `0.1.5-rc.3`，其 README 不代表实际运行时。
- Desktop 0.2.2 文档在安装目录 `resources/app.asar` 内：
  - `dsh/docs/subsystems/slots.zh.md`
  - `dsh/docs/subsystems/client-modules.zh.md`
  - `dsh/docs/subsystems/web-server.zh.md`
  - `dsh/docs/cookbook/extension-cookbook.zh.md`
- 不要为了使用 DSH 客户端能力而随意 import 运行时包；优先通过 `ctx` 服务与 slot 获取。
  如果确实需要非基座模块，必须同步声明 `dsh.client.external` 并提供对应 provider。

## 已知坑

| 现象 | 原因 | 处理 |
|---|---|---|
| 左侧工作区空白 | `sidebar.panellist.label` 传了对象 | 改为 `() => text.panel`，重建并刷新 |
| 插件未加载 | 未执行 `pnpm build`，或 profile 指向旧路径 | 构建后在 Desktop 插件页重新添加 |
| 页面仍是旧逻辑 | 客户端 bundle 在页面加载时注册 | 刷新页面或重启 Desktop |
| 宿主改动不生效 | Desktop profile 未启用 HMR | 重启 Desktop |
| 类型检查通过但运行报错 | 只改了源码，没重建产物 | 执行 `pnpm build` 后重试 |
