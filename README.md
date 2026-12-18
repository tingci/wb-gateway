# wb-gateway

把 WorkBuddy 客户端的**图像 / 视频 / 文本**能力包装成一个本地常驻网关：单进程同时提供 **OpenAI 兼容 API**、**MCP 接口**和**网页控制台**，支持多账号粘性复用与失败切换、登录态加密保存、过期自动续期，并附带临时文件上传与签到 / 积分管理。

> Node ≥ 20.6 · 零第三方依赖 · [MIT](LICENSE) · v2.7.0

```
        OpenAI SDK ──► /v1/*    图像 · 视频 · 文本
        MCP 客户端 ──► /mcp     工具集
        浏览器     ──► /        控制台
                          │
                    WorkBuddy 上游（每账号按站点路由）
```

---

## 功能

| 功能 | 说明 |
|---|---|
| 三合一通道 | 图像（同步）、视频（异步任务）、文本（SSE 流式 / 网关拼装非流式）共用一套账号 |
| 双协议入口 | OpenAI 兼容 HTTP API + MCP（HTTP 与 stdio 桥两种接法） |
| 浏览器登录 | 控制台点一下 → 官方登录页 → 自动收 token 加密入库，不用手抄凭据 |
| 国内 / 国际双站点 | 支持 `www.workbuddy.cn` 与 `www.workbuddy.ai` 账号，登录协议一致、账号与积分隔离 |
| 多账号与账号池 | 每个站点默认粘性复用一个账号（利于缓存稳定）、额度或限流失败才切换；该站点粘性账号即当前调用账号（显示「调用中」，点同站点其它账号「设为当前」即可替换）；控制台可热切换「粘性账号 / 优先消耗 / 仅使用指定账号」，`X-Account` 按请求固定账号 |
| 站点前缀模型 | `/v1/models` 合并所有已登录站点，id 形如 `cn/fast-model`、`intl/gpt-6.3-astra`，一次配置即可用两边模型；控制台模型列表可切换查看国内版 / 国际版目录 |
| 登录态管理 | AES-256-GCM 加密落盘，重启不丢；自动续期、过期标记与重新登录引导 |
| 签到与积分 | 每日签到、自动定时签到（启动补签 + 失败重试）、余额查询、积分到期提醒 |
| 临时文件上传 | 拖入文件换 3 小时有效的公网地址；按 SHA-256 内容寻址，同内容直接复用 |
| 控制台 | 状态、模型列表、API 接入 / MCP 配置弹窗、账号管理、实时日志、可观测指标 |

内置网页控制台是单文件页面，无需构建；账号凭据与配置状态落在 `data/`，运行时统计与上传记录只在内存中，不需要数据库。

控制台总览（服务状态、账号池策略与账号列表）：

<img src="docs/images/console-overview.png" alt="控制台总览" width="760">

---

## 安装

要求 **Node.js ≥ 20.6**（用到 `node --env-file-if-exists`）。项目零第三方依赖，不需要 `npm install`。

```bash
git clone <仓库地址> wb-gateway
cd wb-gateway
cp config.example.env .env        # Windows: copy config.example.env .env
```

编辑 `.env`，至少确认两项：

```ini
GATEWAY_API_KEY=sk-local-dev      # 控制台与 API 的访问密钥，留空=不校验（仅限本机）
DEFAULT_IMAGE_MODEL=hunyuan-image-v3.0
```

启动：

```bash
npm run doctor      # 配置自检（可选）
npm start           # http://127.0.0.1:8787
```

Windows 也可双击 `gateway.cmd`（后台常驻，菜单式启停）或 `start-server.cmd`（前台调试）。详见 [部署与运维](docs/OPERATIONS.md)。

---

## 快速使用

### 1. 登录账号

打开 `http://127.0.0.1:8787/`，输入 `GATEWAY_API_KEY` 进入控制台，在「浏览器登录」卡片点**打开登录页并等待结果**，在弹出页面完成登录。页面提示「登录成功，账号已保存」即可开始调用——口令只输入在官方页面，网关仅持有一次性登录 state。

- 登录页被浏览器拦截时，点卡片下方的文字链手动打开。
- **要登录另一个账号**（浏览器已记住旧会话）：先开无痕窗口，再点**「生成链接（无痕登其他号）」**，把复制到的链接粘到无痕窗口登录。
- 国际版账号在登录卡片的站点下拉里选 `intl`。
- 没有账号想先看界面：`PROVIDER=mock npm start`，出图为 1×1 占位图。

「浏览器登录」卡片：站点下拉、两个登录入口与说明：

<img src="docs/images/console-login.png" alt="浏览器登录卡片" width="760">

### 2. 调用 API

所有 `/v1/*` 端点用 `Authorization: Bearer <GATEWAY_API_KEY>` 鉴权，`base_url` 为 `http://127.0.0.1:8787/v1`。

```bash
# 出图
curl http://127.0.0.1:8787/v1/images/generations \
  -H "Authorization: Bearer sk-local-dev" -H "Content-Type: application/json" \
  -d '{"prompt":"雨夜霓虹街道","size":"1024x1024"}'

# 对话（非流式由网关拼装，stream:true 原样转发 SSE）
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer sk-local-dev" -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"你好"}]}'

# 提交视频任务（默认等到成片；wait:false 立刻返回 task id）
curl http://127.0.0.1:8787/v1/videos/generations \
  -H "Authorization: Bearer sk-local-dev" -H "Content-Type: application/json" \
  -d '{"prompt":"一只橘猫坐在窗台上","seconds":3,"resolution":"720P"}'
```

OpenAI SDK 直接可用：

```python
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key="sk-local-dev")

print(client.chat.completions.create(
    model="fast-model",
    messages=[{"role": "user", "content": "你好"}],
).choices[0].message.content)
```

模型可填 `/v1/models` 返回的**带站点前缀 id**（如 `intl/gpt-6.3-astra`）来指定站点，也可用 `fast-model` / `balanced-model` / `deep-model` 档位别名；不带前缀的旧 id 仍兼容。控制台「API 接入」弹窗会给出填好密钥的 base_url、端点表与 curl / Python / Node 示例，可一键复制：

<img src="docs/images/api-access-dialog.png" alt="API 接入弹窗" width="560">

### 3. 接入 MCP

支持 Streamable HTTP 的客户端填 `POST http://127.0.0.1:8787/mcp` 与鉴权头；只支持 stdio 的客户端用内置桥：

```json
{
  "mcpServers": {
    "wb-gateway": {
      "command": "<node 可执行文件的绝对路径>",
      "args": ["<项目根>/mcp-server.mjs"],
      "env": { "GATEWAY_URL": "http://127.0.0.1:8787", "GATEWAY_API_KEY": "sk-local-dev" }
    }
  }
}
```

工具集包含 `generate_image`、`edit_image`、`generate_video`、`video_status`、`chat`、`list_accounts`、`credit_balance`、`credit_expiring`、`checkin_status`、`claim_checkin`、`checkin_schedule` 等。控制台「MCP 配置」弹窗会直接给出填好的这段 JSON（含实际 node 路径）：

<img src="docs/images/mcp-config-dialog.png" alt="MCP 配置弹窗" width="520">

---

## 配置

完整模板见 [`config.example.env`](config.example.env)，常用项：

| 项 | 默认值 | 说明 |
|---|---|---|
| `API_PORT` / `API_HOST` | `8787` / `127.0.0.1` | 监听地址；改 `0.0.0.0` 共享时必须设置密钥 |
| `GATEWAY_API_KEY` | — | 控制台与 API 的访问密钥 |
| `DEFAULT_IMAGE_MODEL` / `DEFAULT_VIDEO_MODEL` / `DEFAULT_CHAT_MODEL` | `hunyuan-image-v3.0` / 空 / `fast-model` | 三条链路的默认模型 |
| `PROVIDER` | `workbuddy` | `workbuddy` / `openai` / `mock` |
| `WB_LOG_LEVEL` | `warn` | 进程 stdout 级别；文件日志与控制台面板始终全量 |
| `ACCOUNT_POOL` | `1` | 关闭后退回单账号行为 |
| `CHANNEL_COMPAT` | `1` | 上游 11128 渠道校验的内容归一化 |

`.env` 只在进程启动时读取一次，**改完需重启**；账号池策略、自动签到设置在控制台保存后热生效。

---

## 文档

| 文档 | 内容 |
|---|---|
| [docs/API.md](docs/API.md) | **完整接口参考**：端点、参数、响应字段、状态码与错误码 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 架构与实现：登录握手、凭据加密、站点与账号池、上游协议还原、模型目录、缓存实现 |
| [docs/OPERATIONS.md](docs/OPERATIONS.md) | 部署运维：启停、进程生命周期、日志、自检、故障排查、风险边界 |
| [docs/11128-dsh-prompt-normalization.md](docs/11128-dsh-prompt-normalization.md) | 渠道校验特征与归一化记录 |
| [docs/images/](docs/images/) | 界面截图：控制台、登录、API / MCP 弹窗与客户端接入配置（见[部署与运维](docs/OPERATIONS.md#11-界面截图)） |

---

## 合规提示

本网关调用的是 WorkBuddy 客户端使用的**产品内接口**，不是官方开放 API，仅供个人自用与学习研究；对外分发、转售或高频脚本化使用可能违反服务条款，请自行确认并承担相应风险。`accessToken` / `refreshToken` 属个人凭据，控制台只显示尾号、落盘加密，但不提供硬件级隔离；`data/` 目录（含 `secret.key`）已由 `.gitignore` 排除，请勿提交。完整风险说明见 [风险与边界](docs/OPERATIONS.md#7-风险与边界)。

---

## 许可证

[MIT](LICENSE) © 2026 wb-gateway contributors
