# dsh-windows-notify

在 DSH Desktop 中，当**会话完成**、**需要人工授权**或**目标达成 / 受阻**时，向 Windows 通知中心发送 toast 提醒。切换到其他窗口后也能及时收到提示。

## 触发时机

| 时机 | 事件 | 默认 |
|---|---|---|
| 根会话的一轮回复跑完 | `agent/status` 从 `running` 变为 `idle` | 开启 |
| 出现需要人工决策的授权请求 | `approval/request`（根 / 子代理均通知） | 开启 |
| 当前目标标记为完成 | `goal/changed` 且 `phase=complete` | 开启 |
| 当前目标受阻 | `goal/changed` 且 `phase=blocked` | 开启 |

## 工作原理

DSH 宿主运行在 Electron 的 `ELECTRON_RUN_AS_NODE` 模式下，Electron 主进程的
`Notification` API 不可用，因此插件通过 `powershell.exe` 调用 WinRT
`ToastNotificationManager` 发送 toast，使用 DeepSeek Harness 在开始菜单注册的
AppUserModelID `com.deepseek.dsh`（已在目标机器端到端验证可用）。

所有通知调用都被 `try/catch` 隔离，失败只写日志，绝不影响 DSH 主流程；
`approval/request` 是 waterfall 事件，监听器始终 `return next()` 把请求委托给
下游 answerer，不会吞掉授权请求。

## 配置

可在 `cordis.patch.yml` 的该插件 `config` 下覆盖，全部带默认值：

```yaml
- insert:
    - id: windows-notify
      name: 'dsh-windows-notify'
      config:
        notifyOnComplete: true      # 会话完成通知
        notifyOnApproval: true      # 需要授权通知
        notifyOnGoal: true          # 目标完成/受阻通知
        onlyRootAgent: true         # 完成/目标只报根会话，忽略子代理（授权不受此限）
        minIdleIntervalMs: 3000     # 同一 agent 在此毫秒内的连续 idle 只通知一次
        sound: true                 # 通知是否发声
        appId: 'com.deepseek.dsh'   # Windows AUMID
        language: 'zh'              # 文案语言：zh / en
```

## 安装

1. 在本目录执行 `pnpm install && pnpm build`，生成 `index.js`。
2. 在 DSH Desktop 的「插件」页添加本目录的绝对路径并重启。
3. 触发一次会话完成或授权请求，观察 Windows 通知中心。

## 开发

```powershell
pnpm --filter dsh-windows-notify check   # 类型检查
pnpm --filter dsh-windows-notify test    # 构建 + 测试
pnpm --filter dsh-windows-notify build   # 仅构建
```

测试通过 `__setNotify` 注入 mock，不会真的弹通知。
