# Trae 模型接入（DSH 插件）

把本机 **Trae CN / TRAE SOLO CN** 桌面端的模型接入 DeepSeek Harness：模型选择器里多出
`Trae` 分组，选中的模型请求走你已登录的 Trae 账号，**消耗的是 Trae 积分**，不需要在 DSH
里填任何 token。侧栏另有与「会话管理」同级的「Trae」入口，打开后可查看积分余额、积分包
明细与模型目录。

## 功能

- **零配置凭据**：直接读取 Trae 桌面端 `storage.json` 中的登录态（tc 加密与明文两种格式都支持），
  过期前用 Trae 自己的 OAuth 端点自动续期。
- **模型接入**：注册 `trae` provider（`llm.registerAdapter`），模型出现在 DSH 的模型选择器里；
  工具调用按 Trae 的 `function_call` 协议双向转换，Agent 的工具链可用。
- **完整模型目录**：内置 Trae 桌面端自身的模型清单，并叠加网关 `model_list` 公布的旧版模型；
  每个模型带 Trae 支持的推理档位。受网关约 256K 的请求上限约束，运行时统一按 **200K 上下文窗口**上报，
  让 Harness 提前压缩而不是让请求在上游溢出。
- **积分与模型面板**：侧栏「Trae」入口打开面板，展示剩余 / 总额 / 已用积分、每个积分包的
  用量与有效期，以及当前可用的模型清单（上下文窗口与推理档位）；面板打开期间自动刷新，
  也可点击「刷新」立即读取。
- **失败可诊断**：登录态缺失、积分不足、限流、网关错误分别映射为稳定的失败码，交给 DSH 重试策略。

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

构建产物 `index.js`（宿主半）与 `client.js`（浏览器半）不入库，安装/分享前必须先构建。

## 安装

在 DSH 中安装本地 bundle：

```text
plugin_manager install_bundle  target = <本目录绝对路径>
```

或发布/链接到 profile 后自行启用。安装后刷新页面即可看到侧栏「Trae」入口与 `Trae` 模型分组
（客户端模块在页面加载时注册，已打开的页面需要刷新一次）。

## 使用

1. 打开 DSH 的模型选择器，展开 **Trae**，选一个模型。
2. 正常对话；请求由插件转发到 Trae，消耗 Trae 积分。
3. 侧栏「Trae」入口打开面板，查看剩余积分、积分包与模型信息，点击「刷新」立即更新。

## 配置

插件行 `trae-provider` 的 `config` 支持两个可选字段（都不填时自动发现）：

| 字段 | 说明 |
|------|------|
| `appDir` | Trae 的 User 数据目录，默认按平台探测（Windows：`%APPDATA%\\Trae CN\\User`） |
| `baseUrl` | 覆盖聊天网关地址并改用旧版 `llm_utils_chat` 明文协议；默认走 Trae CN agent-v3 协议 |

也可用环境变量 `TRAE_APP_DIR` / `TRAE_CHAT_BASE` 覆盖。

## 实现要点

| 环节 | 端点 |
|------|------|
| 聊天（Trae CN 主通道） | `POST https://api5-normal.mchost.guru/api/agent/v3/create_agent_task`（`function: solo_agent`，请求体 AES-256-GCM 加密） |
| 聊天（回退/非 CN） | `POST https://trae-api-cn.mchost.guru/api/agent/v3/llm_utils_chat`（`function: chat_v3`） |
| 模型列表 | `GET https://trae-api-cn.mchost.guru/api/ide/v1/model_list?type=chat` |
| 积分 | `POST https://api.trae.cn/trae/api/v2/pay/user_current_entitlement_list` |
| 续期 | `POST https://api.trae.cn/cloudide/api/v3/trae/oauth/ExchangeToken` |

- Trae CN 3.4.x 客户端的主对话已改用 `create_agent_task`；新网关会对 `llm_utils_chat` 直接返回 HTTP 403 `access_rejected [U002]`。agent-v3 请求头需带 `x-plugin-channel: stable_cn`、`User-Agent: TraeClient/TTNet`、`X-Harness: 1` 等客户端标识，请求体用客户端协议密钥加密；
- 工具 schema 的 `parameters` 必须序列化成 JSON **字符串**，这是网关的字段形状；
- 推理档位映射为 `light` / `high` / `extra_high`，按模型返回它实际支持的档位与默认档位；
- 目录条目记录模型真实窗口，但 `capacity()` 对外统一按 200K 上报（网关 4026 限制）；
- 模型目录以 Trae 桌面端缓存的清单为底，叠加网关公布的模型；
- 状态路由 `/plugins/trae-provider/status` 只接受同源、`dsh-app:` 或本机回环来源。

## 注意

- 本项目依赖 Trae 未公开的客户端接口，Trae 升级后协议可能变化。
- 登录态只在本机进程内使用与续期，不会写入 DSH 配置或上传到其他地方。
- 请遵守 Trae 平台的服务条款；调用产生的费用与合规责任由使用者承担。
