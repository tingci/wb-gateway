# wb-gateway v2

把 WorkBuddy 的**图像 / 视频 / 文本**三条能力做成一个**常驻网关**：一个进程同时提供 OpenAI 兼容 API、MCP 接口和网页控制台，支持多账号自动轮询与切换、登录态加密保存、过期自动续期与重新登录引导。另带一个**临时文件上传**（uguu.se）：在控制台拖入文件，换回 3 小时内有效的公网地址。

```
                 ┌──────────────────────────── 一个常驻进程 (127.0.0.1:8787) ────────────────────────────┐
 OpenAI SDK ───► │  /v1/images/*  画图 / 改图                                                             │
 OpenAI SDK ───► │  /v1/videos/*  文生视频 / 图生视频（异步任务）                                          │
 OpenAI SDK ───► │  /v1/chat/*    对话（上游只给流式，非流式由网关拼）                                     │──► WorkBuddy
 MCP 客户端 ───► │  /mcp          11 个工具：generate_image / generate_video / chat / claim_checkin …      │    /v2/images/*
 浏览器     ───► │  /              控制台：状态 / 多账号 / 过期提醒 / 实时日志 / 签到领积分                │    /v2/videos/*
                 └────────────────────────────────────────────────────────────────────────────────────────┘    /v2/chat/*
                                        │
                                  data/accounts.json（AES-256-GCM 密文）
```

| 能力 | 说明 |
|---|---|
| 浏览器登录 | 控制台点一下 → 跳官方登录页 → 登录完成自动收 token 并入库，**不用手抄 token** |
| 三合一通道 | 图像（同步）、视频（异步任务 + 可选等待）、文本（SSE 转发或网关拼装）共用一套账号 |
| 双协议入口 | HTTP API（OpenAI 兼容）+ MCP（JSON-RPC over HTTP，stdin 桥可选） |
| 多账号 | 登录/导入多个账号；同站点默认自动轮询与失败切换（账号池），控制台可临时切换成「优先消耗」或「仅使用」某个账号，也可用 `X-Account` 固定账号。`/v1/models` 合并国内/国际站点，模型 id 带 `cn/` 或 `intl/` 前缀，下游一次配置即可用两边模型 |
| 登录态保存 | token 加密落盘，重启不丢；控制台只显示尾号 |
| 自动续期 | 用 `refreshToken` 调 `/v2/plugin/auth/token/refresh`；上游 401 时刷新后自动重试一次 |
| 过期引导 | 续期失败标记 `expired`，控制台顶部横幅提示重新登录，API 返回 `relogin: true` |
| 免额度探活 | 用 `GET /v2/accounts` 校验登录态，不消耗图像额度 |
| 签到领积分 | 控制台一键领每日 credit，支持多账号批量；当天重复点只提示"已签到" |
| 自动签到 | 控制台设定每日时间，到点为所有账号自动领取；启动时补签当天错过的签到，失败按间隔重试 |
| 积分余额 | 账号表直接显示每个账号的剩余 / 总量与套餐，鼠标悬停看分组明细 |
| 积分到期提醒 | 按资源包列出 N 天内到期且仍有剩余的积分（默认 3 天）：顶部横幅 + 明细卡片 + MCP 工具 |
| 临时文件上传 | 控制台拖入文件 → 转存 uguu.se → 拿公网地址；按 SHA-256 内容寻址，同内容直接复用未过期地址（不重复请求 uguu），记录存内存、TTL 自动清理 |
| 可观测 | 运行时长、请求/成功/失败、累计 credit、实时日志（SSE） |

> **接口细节看 → [`docs/API.md`](docs/API.md)**：所有端点的请求参数、响应字段、状态码与错误码，按代码实现逐条对齐。本 README 侧重「怎么跑起来」与「为什么这样做」，API 文档侧重「怎么调」。


---

## 一、快速开始

```bash
cd wb-gateway
cp config.example.env .env      # Windows: copy config.example.env .env
# 编辑 .env：至少设置 GATEWAY_API_KEY、DEFAULT_IMAGE_MODEL

npm run doctor                  # 配置自检
npm start                       # http://127.0.0.1:8787
```

打开 `http://127.0.0.1:8787/`：

1. 输入 `GATEWAY_API_KEY` 进入控制台；
2. 在「① 浏览器登录」点**打开登录页并等待结果**，在弹出页面完成登录；
3. 页面显示「登录成功，账号已保存」即可调用——token 由网关自动接收并加密入库。

> 登录页没弹出（浏览器拦截弹窗）时，点卡片下方的文字链手动打开。
> **要登录另一个账号**（浏览器已记住旧 Google/GitHub 会话）：先打开无痕窗口，再点**「生成链接（无痕登其他号）」**——它不会在当前浏览器打开登录页，只把链接复制到剪贴板；粘贴到无痕窗口登录即可。若当前浏览器也打开了链接，会抢先按旧账号完成授权，页面只会提示「已更新登录态」而不会新增账号。
> 没有账号想先看界面：`PROVIDER=mock npm start`，一切可点，出图为 1×1 占位图。

---

## 二、控制台

| 区域 | 内容 |
|---|---|
| 服务状态 | 四个指标块（运行时长 / 累计请求 / 累计 credit / 账号数）+ 一行元信息（适配器、三个默认模型、监听地址）+ 「对外端点」清单，**点任意一行复制完整 URL** |
| 服务状态 · 模型列表 | 弹窗按「图像 / 视频 / 文本」三组列全（文本 40+ 个可直接调，随上游目录变化），带单价与能力标记；顶部输入框可按 id 或名称实时过滤；**带渠道后缀的历史 id（多数已失效）与无单价的内部模型都折叠在最后**，主表只列不带后缀的现代模型 |
| 服务状态 · API 接入 | 弹窗给出 base_url、鉴权头、多账号头、端点表、curl / Python / Node 示例（可一键复制），密钥默认打码，勾选「显示明文」才回显 |
| 服务状态 · MCP 配置 | 弹窗展示可直接复制的 stdio JSON、三处客户端配置路径、HTTP 方式配置与可用工具名 |
| 服务状态 · 签到 | 弹窗列出每个账号的今日领取状态、连签天数、上次领取时间与积分，支持单个/全部领取；顶部可设置**每日自动签到**时间、启停与立即执行，并显示下次执行与上次结果 |
| ① 浏览器登录 | 填名称（可留空）→ 打开官方登录页（或「生成链接（无痕登其他号）」只复制链接、不在当前浏览器打开）→ 轮询结果 → 自动保存账号；同一站点+UID 重复登录只更新登录态，不新增记录 |
| 临时文件上传 | 拖拽或点选文件（可多个）→ 按 SHA-256 查缓存，命中直接复用、未命中才转存 uguu；顶部独立区块展示本次返回的在线地址、大小、到期时间（带复制/打开、命中标记），下方记录表每秒倒计时、每 20 秒自动刷新，过期记录即时消失；支持按 hash 查缓存 |
| 账号 | 名称、状态徽章（可用/已过期/未验证）、**积分余额**（`剩余 / 本周期总量`，差值即已用；悬停看已用与分组）、到期时间（相对+绝对）、最后成功时间 |
| 操作 | 切换、探活、立即续期、替换凭据（`PATCH` 覆盖该账号，不会新增）、删除 |
| ② 手动粘贴 | **默认折叠**（高级入口）：仅在浏览器登录不可用、或手上已有 token 字符串时才需要。留空 = 新增账号；从「替换凭据」进入 = 覆盖某个已有账号（顶部绿条提示正在替换哪个账号，可点「取消更新」退出） |
| 过期横幅 | 有账号失效时置顶红条，直接指向登录区 |
| 日志 | SSE 实时推送，最近 300 条 |

对应的两个只读接口（同样受 `GATEWAY_API_KEY` 保护）：

* `GET /api/models` → `{ active, allowed, branch, catalog[], errors[] }`，`catalog[]` 每项含 `id / name / tags / canEdit / isDefault / credits / source`。
* `GET /api/mcp-config` → `{ stdio, http, base, paths{workbuddy,claudeDesktop,cursor}, tools[] }`，内容全部按**当前进程实际监听地址与密钥**生成，不需要你手改 JSON 里的路径。

> 模型目录只收录 `text-to-image` / `image-to-image` / `image-edit` 三类标签的模型，视频模型（`text-to-video`、`image-to-video`）会被排除——它们不在这条转发链路上。目录只说明"客户端认识哪些 id"，不代表当前账号有额度。


**登录态是怎么来的**：网关复刻了客户端自己的登录握手——先 `POST /v2/plugin/auth/state` 拿 `state` 和 `authUrl`，你在浏览器里登录，网关每 1.2 秒轮询 `GET /v2/plugin/auth/token?state=xxx`，拿到 token 后再 `GET /v2/plugin/account` 补全 `uin`，最后加密入库。**口令始终只输入在官方页面上，网关只持有那个一次性的 `state`。**

---

## 三、多账号与会话管理

### 3.0 浏览器登录流程（复刻自客户端）

```
控制台点击登录
   │
   ├─► 网关 POST /v2/plugin/auth/state?platform=workbuddy
   │        ← { state, authUrl }
   ├─► 浏览器打开 authUrl（WorkBuddy 官方登录页，你在那里登录）
   ├─► 网关每 1.2s GET /v2/plugin/auth/token?state=xxx
   │        code=11217 → 还在等；code=0 + accessToken → 成功
   ├─► 网关 GET /v2/plugin/account（Bearer）→ uin / 昵称
   └─► token 加密入库，控制台提示「登录成功」
```

要点：

- **口令不经过网关**，只输入在官方页面；网关只持有一次性 `state`，5 分钟未完成即超时。
- 登录成功后 `refreshToken` 一并保存，后续过期可自动续期，不必再登录。
- 若浏览器拦截弹窗，控制台提供文字链手动打开，流程不受影响。
- 相关参数来自产品配置：`authentication.attributes.prefixPath=/plugin`、`platform=workbuddy`，可用 `WB_PREFIX_PATH` / `WB_PLATFORM` 覆盖。

### 3.1 数据结构

`data/accounts.json`（0600）：

```jsonc
{
  "version": 1,
  "currentId": "uuid",
  "accounts": [{
    "id": "uuid", "label": "主账号", "uid": "10001",
    "accessTokenEnc": "v1:iv:tag:ct",   // AES-256-GCM
    "refreshTokenEnc": "v1:iv:tag:ct",
    "expiresAt": 1790000000000,
    "status": "active",                  // active | expired | unknown
    "lastOkAt": 1789999990000, "lastError": ""
  }]
}
```

密钥在 `data/secret.key`（0600）。**这层加密防的是误读、误传、误提交，不防本机管理员**——密钥与密文同机，真要强隔离得上系统凭据库（DPAPI / Keychain）。

### 3.2 过期判定与续期（复刻客户端行为）

| 环节 | 实现 |
|---|---|
| 到期时间 | 优先用 token 的 JWT `exp`；否则用刷新接口返回的 `expiresIn` |
| 提前量 | 到期前 60 秒视为临期，发起续期 |
| 续期 | `POST {base}/v2/plugin/auth/token/refresh`，头：`X-Refresh-Token`、`X-Auth-Refresh-Source: plugin`、`X-Domain` |
| 续期结果 | 写入新的 access/refresh token 与到期时间，状态置 `active` |
| 401/403 | 先续期再重试**一次**；仍失败 → 标记 `expired`，记 `lastError` |
| 巡检 | 每 `HEALTH_INTERVAL_MIN` 分钟扫一遍，临期账号自动续期 |
| 无 refreshToken | 到期即需人工更新，控制台「立即续期」按钮置灰 |

**三个按钮到底有什么区别**（容易混）：

| 动作 | 换的是什么 | 身份会变吗 | 什么时候用 |
|---|---|---|---|
| 自动续期（无按钮） | 只用 `refreshToken` 换一个新的 `accessToken` | 不变 | 平时都是它，无需干预 |
| 立即续期 | 同上，只是**手动催一次** | 不变 | 账号被标 `expired` 但 `refreshToken` 可能还有效，不想等下一次请求或巡检 |
| 替换凭据 | `accessToken` + `refreshToken` **整体换掉** | **可能变成另一个账号** | `refreshToken` 已死、浏览器登录走不通，或手上已有一串 token |

「立即续期」与自动续期是同一段代码（`auth.refresh(id,{force:true})`），所以功能上有重叠，保留它只是为了能立刻验证 `refreshToken` 是否还活着。"替换凭据"不重叠——它是把凭据整体换掉，换完之后依然由自动续期接管。

**关于"重新登录"**：浏览器登录已把成本降到点一次按钮。只有当 `refreshToken` 也过期（通常是很久没使用）时才需要再点一次；网关会提前把账号标成 `expired` 并在控制台顶部提示，而不是等调用失败才发现。

### 3.3 安全边界

- 控制台与 API 共用 `GATEWAY_API_KEY`；浏览器用 HttpOnly Cookie（`wbimg_session`，7 天）。
- 未设置 key 时服务会启动但打警告：任何能访问端口的人都能用你的额度。
- 凭据只在服务端解密，任何接口都不返回明文 token，只返回尾 6 位。

---

## 四、对外 API

### 4.1 路由总表

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/images/generations` | `{ model?, prompt, n?, size?, aspect_ratio?, quality?, style?, background?, footnote?, revise? }` |
| POST | `/v1/images/edits` | `multipart/form-data`：`prompt` + `image`（可多张）+ `input_fidelity?` |
| POST | `/v1/videos/generations` | 提交视频任务；默认等到成片，`wait:false` 立刻返回 task id |
| GET | `/v1/videos/{task_id}` | 查询视频任务状态与地址 |
| POST | `/v1/videos/tasks` | 同上，body `{ task_id }`（与上游同形，便于复刻客户端） |
| POST | `/v1/chat/completions` | OpenAI 兼容对话；`stream:true` 原样转发 SSE，否则网关拼成整条回复 |
| GET | `/v1/models` | **合并所有已登录站点**（cn / intl）的三类模型，id 形如 `cn/fast-model`、`intl/gpt-6.3-astra`，附 `site` / `base_model` 与模态能力（`architecture.output_modalities` / `modalities.output`）；`?kind=image\|video\|chat` 只列一类、`?site=cn\|intl` 只看一个站点 |
| GET | `/healthz` | 存活、版本、运行时长（免鉴权） |
| GET | `/api/models` | 控制台「模型列表」用：三类的默认值与目录（含视频时长/分辨率能力、文本单价） |
| GET | `/api/api-config` | 控制台「API 接入」用：base_url、鉴权头、端点表、curl/Python/Node 示例；`?reveal=1` 回显明文密钥 |
| GET | `/api/mcp-config` | 控制台「MCP 配置」用：stdio/HTTP 配置、客户端路径、工具名 |
| GET | `/api/credits` | 各账号积分余额；60s 缓存，`?refresh=1` 强制回源 |
| GET | `/api/credits/expiring` | 即将到期的积分明细；`?days=3` 窗口、`?refresh=1` 强制回源，默认 300s 缓存 |
| GET | `/api/checkin` | 签到状态（本地记录）；`?live=1` 额外查上游活动信息 |
| POST | `/api/checkin/claim` | 领取今日积分，`{account?}` 单个、`{all:true}` 全部 |
| GET | `/api/checkin/schedule` | 自动签到设置与运行状态（下次执行、上次结果、待签账号） |
| POST | `/api/checkin/schedule` | 保存设置 `{enabled, time}`；已过点且未签时立即补一次 |
| POST | `/api/checkin/schedule/run` | 立即执行一次（只处理今天未签的账号，不受时间限制） |
| POST | `/api/uploads` | `multipart/form-data`：`files`（可多个）；按 SHA-256 查缓存，命中直接返回原地址，未命中才转存 uguu |
| GET | `/api/uploads` | 上传记录（内存库，自动剔除已过期）；带 `refreshSec` / `cache` 统计 |
| GET | `/api/uploads/by-hash/{hash}` | 按 hash 查缓存（sha256/md5，不触发上传），返回地址与剩余有效期 |
| POST | `/api/uploads/lookup` | 批量查缓存，`{ hashes: [...] }` |
| GET | `/api/uploads/{id}` | 按记录 id 查线上地址与剩余有效期 |
| POST | `/api/uploads/verify` | HEAD 校验所有地址，404/410 的立即剔除 |
| DELETE | `/api/uploads/{id}` | 只删本地记录（uguu 无删除接口，远端文件自然过期） |
| DELETE | `/api/uploads` | 清理已过期记录；`?all=1` 清空 |

### 4.2 图像

```bash
curl http://127.0.0.1:8787/v1/images/generations \
  -H "Authorization: Bearer sk-local-dev" \
  -H "Content-Type: application/json" \
  -d '{"prompt":"雨夜霓虹街道","size":"1024x1024"}'
```

响应：`{ created, data:[{b64_json}|{url}], usage?:{credit}, request_id?, warnings? }`

`aspect_ratio`（`1:1` / `3:4` / `4:3` / `9:16` / `16:9` …）是给只发比例、不发像素的客户端用的：`size` 缺省时按比例换算成像素。

- 上面五个常用比例走固定表：`1024x1024` / `768x1024` / `1024x768` / `720x1280` / `1280x720`（取自上游预设尺寸）。
- 其他任何 `宽:高`（`2:3`、`4:5`、`21:9`、`9:21` …）会**按上游约束现算**：短边向下对齐到 16 的倍数做锚点，长边按比例回算，再压到面积上限内。若比例过于极端、无解，返回最接近的可表达尺寸并在 `warnings` 里说明实际像素。
- 同时给 `size` 和 `aspect_ratio` 时以 `size` 为准；两者不一致会附一条 warning。
- 上游约束：宽、高均在 `[512, 2048]`，且宽×高 ≤ `1024×1024`。超限会被上游以 `upstream_code: 14402`（`output image size is not supported`）拒绝，且不扣费。

### 4.3 视频（异步任务）

上游是"提交 → 查询"两段式，本网关两种用法都支持。

```bash
# ① 一步到位：等到成片再返回（默认，最长等 VIDEO_TIMEOUT_MS）
curl http://127.0.0.1:8787/v1/videos/generations \
  -H "Authorization: Bearer sk-local-dev" -H "Content-Type: application/json" \
  -d '{"prompt":"一只橘猫坐在窗台上，阳光洒进来，镜头缓慢推近","seconds":3,"resolution":"720P"}'

# ② 提交即返回，之后自己轮询
curl http://127.0.0.1:8787/v1/videos/generations \
  -H "Authorization: Bearer sk-local-dev" -H "Content-Type: application/json" \
  -d '{"prompt":"雨夜霓虹街道","wait":false}'
curl "http://127.0.0.1:8787/v1/videos/<task_id>" -H "Authorization: Bearer sk-local-dev"
```

请求体：

| 字段 | 说明 |
|---|---|
| `prompt` | 文生视频必填；最长 2500 字 |
| `image_url` | 给首帧 → 自动切成图生视频 |
| `last_image_url` | 给尾帧，需先有首帧 |
| `seconds` | 时长，范围由模型能力决定（见 `/api/models`），如 kling 3~15、minimax 4~15 |
| `resolution` | 分辨率；不支持时自动降级为模型默认值并在 `warnings` 里说明 |
| `aspect_ratio` | `16:9` / `9:16` / `1:1`，**仅文生视频**；图生视频由首帧决定，传了会被忽略 |
| `enable_audio` | 是否出声，默认 `true` |
| `negative_prompt` | 反向提示词 |
| `model` | 覆盖默认视频模型 |
| `wait` | `false` = 不等，立刻返回 task id |

响应：`{ id, object:"video", status, model?, seconds?, resolution?, data?:[{url}], usage?:{credit}, request_id?, warnings? }`

`status` 取值：`queued` / `in_progress` / `completed` / `failed`。等到底的超时（默认 10 分钟）返回 **504 + `code:"VIDEO_TIMEOUT"` + `taskId`**——任务在上游还在跑，用 `GET /v1/videos/{taskId}` 继续查即可，不会重复扣费。

> 视频地址是 COS 预签名链接，带时效。要长期保存请在生成后立刻下载。

### 4.4 文本对话

上游**只支持流式**：非流式请求会被上游以 `code:11101 Non-stream chat request is currently not supported` 拒绝。所以网关一律发 `stream:true`，再按客户端诉求分两条路：

```bash
# 客户端要非流式 → 网关把 chunk 拼成一条标准 chat.completion
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer sk-local-dev" -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"用一句话说明什么是网关"}]}'

# 客户端要流式 → 原样转发上游 SSE（含 data: [DONE]）
curl -N http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer sk-local-dev" -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"从1数到5"}],"stream":true}'
```

- `model` 可直接用 `/v1/models` 返回的**带站点前缀 id**（如 `intl/gpt-6.3-astra`、`cn/deepseek-v4.1-flash`），网关剥离前缀后路由到对应站点；不带前缀的旧 id 仍兼容（先看当前账号站点，没有则自动落到有该模型的站点）。也支持档位别名：`fast-model`（默认）、`balanced-model`、`deep-model`、`auto`，由上游解析成实际模型（动态映射、跨时段会变，以响应里的 `model` 字段为准，见 8.1）；带 `-volc` / `-lkeap` 等后缀的历史渠道 id 多数已失效，不建议用。
- 转发字段白名单：`temperature`、`top_p`、`max_tokens`、`max_completion_tokens`、`stop`、`presence_penalty`、`frequency_penalty`、`seed`、`response_format`、`tools`、`tool_choice`、`parallel_tool_calls`、`reasoning_effort`、`user`、`logprobs`、`top_logprobs`。
- **思考强度（`reasoning_effort`）**：`deepseek-v4.1-flash` 认 `minimal` / `low` / `medium` / `high` / `max` / `xhigh` / `ultra` / `none`，网关**原样透传、无需任何配置**。实测同一句「1+1=?」（`max_tokens=32`）：不传 → 无 `reasoning_content`、`reasoning_tokens=0`；`low` → 18；`medium` → 19；`high` → 26。传非法值上游直接 400，网关报 502 `the request parameters were rejected by the model provider`。反向不成立：`thinking:{type:'disabled'}` 这类 DeepSeek 原生字段上游**静默忽略**，要关思考就别传 `reasoning_effort`。客户端档位与请求的对应关系由客户端决定（DSH 的 Default/Off = 不传，Low/Medium/High = 字面值）。

  **下游叫法收敛**（`providers/workbuddy-chat.mjs`）：各客户端给档位起的名字不统一，网关只做最小必要映射——`extreme` / `highest` / `x-high` / `ultrahigh` → `high`；`off` / `disabled` / `auto` / `0` / `false` / 空串 → 不传（不思考）。`max`、`xhigh`、`ultra` 等上游本身认的值原样保留，未知值也照旧透传（由上游裁决，网关不拦）。排查「选了档位却不思考」时把 `WB_LOG_LEVEL=info` 打开，日志会打 `文本请求思考强度：下游="…" → 上游=…`。

  哪些模型真的受它控制（同一句提问，`max_tokens=64`，`reasoning_tokens` 实测）：

  | 模型 | 不传 | `high` | 结论 |
  |---|---:|---:|---|
  | `deepseek-v4.1-flash` | 0 | 24 | 档位可控 |
  | `deepseek-v4-pro` | 0 | 41 | 档位可控 |
  | `deepseek-v4-flash` | 0 | 18 | 档位可控 |
  | `glm-5.3` | 0 | 1 | 档位可控（效果很弱） |
  | `glm-5.3-flash` | 0 | 0 | 接受但不生效 |
  | `hy3` | 34 | 33 | 始终思考，档位无效 |
  | `hy4-preview` | 49 | 44 | 始终思考，档位无效 |
  | `kimi-k3-2` | 20 | 20 | 始终思考，档位无效 |
  | `minimax-m3-pay` | 0 | 0 | 接受但不生效 |

  **档位元数据**：旧版账号缓存 `acc-product-config-v3.json` 里没有 `reasoning` / `thinking` 字段，上表靠实测得出。上游 `/v3/config` 已开始给新模型下发 `reasoning`（`kimi-k3.1-pro` 带 `defaultEffort` / `supportedEfforts` / `canDisableThinking`），但 `/v1/models` 目前只输出 id、站点与模态字段，未把这些字段透给下游；下游要出下拉框，仍在客户端侧声明（DSH 是在 `cordis.patch.yml` 给模型写 `reasoningEfforts`）。
- 上游新字段还没适配时，用 `extra_body: {...}` 透传，最后合并、可覆盖。
- 推理型模型（档位别名当前落到 `hy4` 这类思考型模型）会把思考过程放在 `reasoning_content`，正文 `content` 可能为空；网关两者都保留，非流式响应里 `message.reasoning_content` 可读。别名解析是动态的，以响应里的 `model` 字段为准（见 8.1）。
- **渠道校验（11128）**：上游按两条规则拦请求，命中就回 `400 · code:11128 · Illegal API invocation from an unapproved channel`，与账号、额度、网络无关。
  - **① 角色白名单（硬规则，2.5.7 起自动处理）**：只认 `system` / `user` / `assistant` / `tool`。**出现 `developer` 一律被拦**——实测与内容无关（28 字符的 `developer` 也拦）、与位置无关（放 user 之后也拦）、五个模型表现一致。`developer` 是 OpenAI 新规范里 `system` 的替代角色，DSH 新版把主提示词挪了过去，正好撞上。网关在归一化**之前**就把它降级为 `system`，属协议转写，**不受 `CHANNEL_COMPAT` 控制**（关掉内容改写的用户也不会失败）。
  - **② 内容指纹（`CHANNEL_COMPAT=1` 时处理）**：只看 `system` / `assistant` 消息。子规则 a：只看首行（`You are an AI agent powered by DeepSeek Harness.` 放首行被拦、挪到第 3 行或放进 user 消息就过）；子规则 b：看全文（DSH 的 Web GUI 段落，加中性首行也救不了）。处理方式是按 `CHANNEL_REWRITES` 全文替换特征串（内置 `deepseek harness → DSH`），首行仍命中的再补一行中性占位语；未命中的请求体逐字节不变。替换词用 `DSH` 而非 `the harness`，避免模型把产品名误当成安装目录名去拼路径。
  - 两层都要保留：把 DSH 原始提示词改成 `system` 角色后仍然被拦，说明首行规则独立存在。
  - 定位：`npm run replay:chat -- data/channel-blocked.json` 原样复现，`npm run diag:channel -- data/channel-blocked.json` 三层定位。

### 4.5 通用：选账号与错误语义

**按请求选账号**：加头 `X-Account: <账号名或id>`。中文名需百分号编码，例如 `X-Account: %E4%B8%BB%E8%B4%A6%E5%8F%B7`；用 id 更省事。

**账号池（默认自动，不用人工切换）**：不传 `X-Account` 时，同站点多个账号按控制台的「调用账号策略」选择：

- **同站点号池轮询（默认）**：在同站点账号间轮询，并跳过 `expired`、冷却中或余额缓存显示已用尽的账号；遇到鉴权失效、额度不足、限流或该账号未开通该模型时，自动换同站点下一个账号重试（额度类失败冷却 `POOL_COOLDOWN_SEC=60` 秒）。
- **优先消耗所选账号**：在控制台指定一个账号，其所属站点每次优先使用它；它额度耗尽/受限或失败时自动回落到同站点其它账号，其它站点仍按号池轮询。
- **仅使用所选账号**：在控制台指定一个账号，其所属站点只调用它，不轮换、失败也不切号（适合专门消耗它的积分）；其它站点仍按号池轮询。

策略在控制台「账号」卡片顶部切换并写入 `data/pool.json`，**热生效、无需重启**，只影响之后的请求。`X-Account: <账号名或id>` 仍可对单个请求临时指定账号，优先级最高（且不切换）；`ACCOUNT_POOL=0` 可关闭账号池退回旧行为。带前缀的模型（`cn/...`、`intl/...`）同时决定站点与账号候选池；`X-Account` 站点与模型前缀冲突会直接 400。

**错误语义**（统一 `{error:{message,type,code?,taskId?,relogin?}}`）：

| 状态 | type | 含义 |
|---|---|---|
| 401 | `auth_error` + `relogin:true` | 账号未导入或已失效，需重新登录 |
| 400 | `invalid_request_error` | 参数问题（含模型不在白名单、比例非法、时长越界） |
| 404 | `upstream_error` | 视频任务不存在（上游 `14410`） |
| 502 | `upstream_error` | 上游异常，可重试；`code:"VIDEO_FAILED"` 表示视频任务失败 |
| 504 | `upstream_error` | 等待视频超时，`code:"VIDEO_TIMEOUT"`，任务仍在跑 |

### 4.6 接入配置

控制台「服务状态 → API 接入」就是这一节的交互版：base_url、鉴权头、三通道 curl / Python / Node 示例都能一键复制，密钥默认打码。

| 项 | 值 |
|---|---|
| `base_url` | `http://127.0.0.1:8787/v1`（OpenAI SDK 会自动在后面拼 `/images/generations`、`/chat/completions`） |
| 鉴权 | `Authorization: Bearer <GATEWAY_API_KEY>`；`.env` 留空则不需要 |
| 多账号 | 默认同站点账号自动轮询/失败切换；控制台「调用账号策略」可热切换为「优先消耗」或「仅使用」某个指定账号（`data/pool.json`），也可用 `X-Account` 按请求固定账号。模型可写 `cn/...` / `intl/...` 指定站点 |
| 请求体 | `Content-Type: application/json`（`/v1/images/edits` 例外，用 `multipart/form-data`） |

```python
from openai import OpenAI

API = "http://127.0.0.1:8787/v1"
client = OpenAI(base_url=API, api_key="sk-local-dev")

# 文本
print(client.chat.completions.create(
    model="fast-model",
    messages=[{"role": "user", "content": "你好"}],
).choices[0].message.content)

# 图像（返回 b64_json）
img = client.images.generate(model="hunyuan-image-v3.0", prompt="雨夜霓虹街道", size="1024x1024")
```

视频没有对应的 OpenAI SDK 方法，用 `requests` 直连（见弹窗里的完整示例）。

---

## 五、MCP 接口

### 5.1 两种接法

| 方式 | 适用 | 地址 |
|---|---|---|
| HTTP | 支持 Streamable HTTP 的客户端 | `POST http://127.0.0.1:8787/mcp` |
| stdio 桥 | 只支持 stdio 的客户端 | `node mcp-server.mjs`（内部转发到上面的 HTTP） |

工具定义只在网关里维护，stdio 桥不含逻辑，避免两处漂移。

### 5.2 工具

| 工具 | 参数 | 返回 |
|---|---|---|
| `generate_image` | `prompt`(必填)、`size`、`n`、`model`、`account` | MCP `image` 块 + 摘要（credit、request_id） |
| `edit_image` | `prompt`(必填)、`image_path` 或 `image_url`、`size`、`model`、`account` | 同上 |
| `generate_video` | `prompt`、`image_url`/`image_path`、`last_image_url`、`seconds`、`resolution`、`aspect_ratio`、`enable_audio`、`negative_prompt`、`model`、`account`、`wait`(默认 true) | 任务 id、模式、状态与视频 URL；`wait:false` 只返回 task id |
| `video_status` | `task_id`(必填)、`account` | 状态与视频 URL |
| `chat` | `messages` 或 `prompt`、`system`、`model`、`temperature`、`max_tokens`、`account` | 回复正文（有思考过程时附在前面）+ model / tokens / credits |
| `list_accounts` | 无 | 账号名、状态、到期时间的 JSON |
| `credit_balance` | `account`(可选)、`refresh`(可选) | 各账号剩余/总量、套餐名、分组明细 |
| `credit_expiring` | `days`(可选，默认取配置的 3)、`account`(可选)、`refresh`(可选) | N 天内到期且仍有剩余的积分，按账号与到期时间排序，24 小时内标的 ★ |
| `checkin_status` | `live`(可选，是否查上游活动信息) | 各账号今日是否已领、连签天数、上次领取时间与积分 |
| `claim_checkin` | `account`(可选)、`all`(可选) | 领取结果摘要；当日已领会说"今天已签到"而不是报错 |
| `checkin_schedule` | `action`(`get`/`set`/`run`)、`enabled`、`time` | 查看或修改每日自动签到时间，或立即执行 |

> `generate_video` 默认等到成片再返回（1~3 分钟），因为 Agent 拿到 URL 才能继续干活；不想让工具调用卡住就传 `wait:false`，再用 `video_status` 接力。

### 5.3 客户端配置

**stdio 桥**（WorkBuddy 自定义连接器写 `~/.workbuddy/mcp.json`，Claude Desktop / Cursor 同理）：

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

> `command` 用 `process.execPath` 的值（即当前跑网关的那个 node），`args` 里的脚本路径必须绝对——stdio 客户端不保证继承你的工作目录。控制台「MCP 配置」页会直接给出填好的这段 JSON，照抄即可。

写入后需在连接器管理页右上角"自定义连接器"点"信任"。

**HTTP 直连**（支持 streamable http 的客户端）填 URL + `Authorization: Bearer sk-local-dev` 即可。

---

## 六、签到与积分余额（credit）

控制台「签到」按钮 → 弹窗列出每个账号的今日状态，可单个领取或一键全部领取。同一天重复点不会重复加分，只会提示"今天已签到"。

上游接口（已实测，挂在**业务主机根路径**下，既没有 `/v2` 也没有 `/plugin` 前缀）：

| 用途 | 请求 | 说明 |
|---|---|---|
| 查状态 | `POST {host}/billing/meter/checkin-status` | 返回活动季信息（`active` / `season` / `activity_name` 等） |
| 领取 | `POST {host}/billing/meter/daily-checkin` | 成功返回 `{code:0, data:{credit, streak_days, is_streak_day}}` |

鉴权与出图一致：`Authorization: Bearer <accessToken>` + `X-Domain`。主机统一取 `WB_BASE_URL`，账号自己的 `domain` 只作为请求头参与身份识别——这样自建或测试环境改一个环境变量就能整体指向桩服务。

### 6.1 一个反直觉的地方（重要）

`checkin-status` 里的 `today_checked_in` 和 `streak_days` **不能当判断依据**。实测：领取成功后（`credit=100, streak_days=1`）立刻再查状态，返回的仍然是 `today_checked_in: false, streak_days: 0`——那组字段统计的是另一套季节性活动。

所以"今天是否已领"只靠两条：

1. **本地记录**：`data/accounts.json` 里每个账号的 `lastCheckinDate`（按 `Asia/Shanghai` 算日期，容器跑 UTC 也不会错一天）。
2. **业务错误码**：重复领取时上游返回 HTTP 400 + `{code:10001, msg:"今天已签到，请明天再来"}`。网关把它翻译成 `already: true`，不算失败。

### 6.2 API

```bash
# 查看（本地记录，快）
curl -H "Authorization: Bearer $KEY" http://127.0.0.1:8787/api/checkin

# 查看并顺带查上游活动信息（慢一点，每个账号一次请求）
curl -H "Authorization: Bearer $KEY" "http://127.0.0.1:8787/api/checkin?live=1"

# 领当前账号
curl -X POST -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{}' http://127.0.0.1:8787/api/checkin/claim

# 领指定账号
curl -X POST -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"account":"Ci"}' http://127.0.0.1:8787/api/checkin/claim

# 全部账号
curl -X POST -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"all":true}' http://127.0.0.1:8787/api/checkin/claim
```

批量返回 `{results:[...], totalCredit, claimed}`，单个失败不影响其他账号；已过期且没有 `refreshToken` 的账号直接跳过。

### 6.3 自动签到（内置）

控制台「签到」弹窗顶部：勾选「启用自动签到」、选择时间、保存。到点后网关为**所有账号**逐个领取；拿到 credit 后自动作废积分缓存，账号表的余额立刻更新。

行为细节：

- **时间按北京时间（`Asia/Shanghai`）解释**，与上游重置时区一致，容器跑 UTC 也不会错一天。
- **启动补签**：服务启动后立即检查一次——若当前时间已过设定时间，且当天仍有账号未签，立刻补领。
- **轮询而非长定时器**：每 30 秒判定一次「已过点且今天还有未签账号」。机器休眠、改系统时间、容器暂停后醒来，仍能补上当天这次；这比 `setTimeout` 定到具体时刻可靠。
- **失败重试**：单个账号失败不影响其他账号；按 `AUTO_CHECKIN_RETRY_MIN`（默认 15 分钟）重试，每天最多 `AUTO_CHECKIN_MAX_ATTEMPTS`（默认 5）次，避免账号全部失效时无休止打上游。
- **幂等**：以本地 `lastCheckinDate` 判断今天是否已领；记录缺失时直接领一次，上游对重复领取返回 10001，网关视为「今天已签」。所以重启、重复轮询都不会重复加分。
- **新增账号**：当天加入的账号若还没签，下一轮轮询会一并补上。

设置保存在 `data/auto-checkin.json`（与账号库同目录），重启不丢；`.env` 里的 `AUTO_CHECKIN_*` 只是状态文件尚未生成时的默认值。也可以直接调 API：

```bash
# 查看当前设置与运行状态
curl -H "Authorization: Bearer $KEY" http://127.0.0.1:8787/api/checkin/schedule

# 启用并设定每天 09:05
curl -X POST -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"enabled":true,"time":"09:05"}' http://127.0.0.1:8787/api/checkin/schedule

# 立即执行一次（只处理今天未签的账号）
curl -X POST -H "Authorization: Bearer $KEY" http://127.0.0.1:8787/api/checkin/schedule/run
```

保存设置时若已过设定时间且今天还有账号未签，会**立即补一次**，不需要等到明天。

仍然可以用外部调度（cron / 任务计划程序）调批量领取，两条路互不冲突——但没必要，网关内置的调度还能处理启动补签与失败重试：

```bash
# crontab：每天 09:05（可选，外部调度）
5 9 * * * curl -s -X POST -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" -d '{"all":true}' http://127.0.0.1:8787/api/checkin/claim
```

MCP 侧对应工具是 `checkin_schedule`（`action: "get" | "set" | "run"`）。

### 6.4 积分余额

账号表新增「积分」列，显示每个账号的**剩余 / 总量 · 套餐**，鼠标悬停看分组明细（套餐基础积分 / 平台奖励积分 / 购买积分）。标题栏会给出所有账号的合计剩余。

两个上游接口，按账号类型二选一：

| 账号类型 | 接口 | 字段 |
|---|---|---|
| 个人 | `POST /billing/meter/get-user-resource-summary` | `Packages[]` 各资源包的 `CycleTotalCapacity` / `CycleRemainCapacity` / `CycleUsedCapacity` |
| 企业（有 `enterpriseId`） | `POST /billing/meter/get-enterprise-user-usage` + 头 `X-Enterprise-Id` | `limit_num` / `used_num`；`limit_num = -1` 表示不限量 |

```bash
curl -H "Authorization: Bearer $KEY" http://127.0.0.1:8787/api/credits
curl -H "Authorization: Bearer $KEY" "http://127.0.0.1:8787/api/credits?refresh=1"
```

返回 `{accounts:[{id,label,ok,left,total,used,plan,unlimited,groups[]}], totalLeft}`，单个账号失败只是该项 `ok:false`，不影响其他账号。

**两个实现要点**：

1. **容量字段是字符串**。上游返回的是 `"3521.31"` 这种字符串，直接相加会变成字符串拼接（`"3611" + "500"` → `"3611500"`），必须先 `Number()` 再累加，且非有限数/负数一律按 0 处理（与客户端 `toCount` 一致）。
2. **默认 60s 缓存**（`CREDITS_TTL_SEC` 可调）。控制台每 5 秒刷新一次状态，不缓存就会变成每 5 秒打一次上游；失败结果只缓存 15 秒，避免把一次抖动放大成持续失败。领取签到成功后会自动作废对应账号的缓存，余额立刻反映 +N。

### 6.5 积分到期提醒

签到与活动发的积分是**按资源包分批**到期的（签到一次一个包，30 天后过期）。余额总量看不出来哪一笔快过期，所以另开一个按包粒度的视图：

- 控制台顶部横幅 + 「积分到期提醒」卡片，列出账号、来源（`Buddy 加油站签到` / `官方活动发放`）、剩余、到期时间与剩余时长；
- 卡片**按账号分组**：组标题给出账号名、笔数、合计、最早到期时间与「N 笔 24 小时内」徽章；点标题展开/收起该账号的逐笔明细（默认收起，纯前端切换，不发请求，5 秒轮询后仍保持）；
- 24 小时内标红「24 小时内」，窗口内其他标「3 天内」；
- 账号表「积分」列补一行 `3 笔 287.19 · 3 天内到期`，鼠标悬停看逐笔明细；
- MCP 工具 `credit_expiring`，让 Agent 也能查。

```bash
# 默认窗口 = CREDITS_EXPIRY_DAYS（3 天）
curl -H "Authorization: Bearer $KEY" http://127.0.0.1:8787/api/credits/expiring
# 看未来 7 天，并跳过 300s 缓存
curl -H "Authorization: Bearer $KEY" "http://127.0.0.1:8787/api/credits/expiring?days=7&refresh=1"
```

返回 `{ok,days,at,windowEnd,count,totalLeft,earliestExpireAt,accounts:[{id,label,ok,count,totalLeft,earliestExpireAt,items[]}]}`；`items[]` 每项含 `source / left / total / expireAt / hoursLeft / urgent`。只统计 `left > 0` 且未过期的包——用完的包即使还没到截止时间也不会提醒。

**上游实现要点**：

| 项 | 说明 |
|---|---|
| 明细接口 | `POST /billing/meter/get-user-resource-free-packages` 与 `...-paid-packages`，body `{PageNumber,PageSize,PackageCodes[],Status:[0,3]}`；free 额外带当天的 `SlicePeriodStartTime/EndTime` |
| `PackageCodes` 必填 | 传空数组返回 `10001:...PackageCodes required`。正常路径取 summary 里的 `Packages[].PackageCode`（天然跟随上游新增包），`KNOWN_PACKAGE_CODES` 只在 summary 失败时兜底 |
| 到期字段 | `DeductionEndTime`（毫秒）即客户端展示的「到期时间」；`ExpiredTime` 多为空；`CycleEndTime` 是周期刷新点，仅作最后兜底 |
| 已用/剩余 | 优先 `CycleCapacityRemainPrecise` / `CycleCapacitySizePrecise`，整数版会丢掉小数 |
| 来源 | `AccountAttributes[]` 里的 `grantReason`，没有则退 `grantSource` / 包名 |
| 缓存 | 明细要打两个接口，比余额重：`CREDITS_EXPIRY_TTL_SEC`（默认 300s）+ 页面侧 60s 节流 |
| 后台巡检 | `CREDITS_EXPIRY_CHECK_MIN`（默认 120 分钟，0=关闭）；只在到期集合变化时打一条 warn，不刷屏 |

> 套餐基础积分（`TCACA_code_001` / `TCACA_code_008` 这类）的 `DeductionEndTime` 可能远在数年后，属于长期有效，不会被 N 天窗口命中，无需特别处理。

---

## 七、临时文件上传（uguu.se）

把本地文件转存到 [uguu.se](https://uguu.se)，换回一个 **3 小时内**可用的公网地址——给聊天客户端、Markdown、临时分享用。
控制台顶部「临时文件上传」区块：拖入文件 → 单独区块显示接口返回的地址与到期时间 → 下方记录表每秒倒计时，每 20 秒与服务端对齐。

### 7.1 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/uploads` | `multipart/form-data`，字段 `files`（可多个）；按 SHA-256 查缓存，命中直接复用，未命中才转存 uguu |
| GET | `/api/uploads` | 当前内存记录（已过期的不返回），附 `ttlSec` / `refreshSec` / `cache` 统计 |
| GET | `/api/uploads/by-hash/{hash}` | 按 hash 查缓存：`sha256:<64hex>` / `md5:<32hex>` / 裸 hex 均可；不触发上传 |
| POST | `/api/uploads/lookup` | 批量查缓存，`{ "hashes": [...] }`，一次最多 50 个 |
| GET | `/api/uploads/{id}` | 按记录 id 查线上地址与剩余有效期 |
| POST | `/api/uploads/verify` | 对每条地址发 HEAD，404/410 的直接剔除；超时或网络异常记为 unknown，不误删 |
| DELETE | `/api/uploads/{id}` | 删除一条本地记录（uguu 没有删除接口，远端文件仍在） |
| DELETE | `/api/uploads` | 清理已过期记录；`?all=1` 清空 |

以上全部受 `GATEWAY_API_KEY` 保护（控制台走登录 Cookie）。

`{hash}` 的格式校验是**严格**的：`sha256:` 配 64 位十六进制、`md5:` 配 32 位、裸 32/64 位按长度推断，其余一律 `400 invalid_request_error`（`sha256:abc` 这种长度不对的也算格式错误，不会退化成「查不到」）。控制台在发请求前用同一套规则先拦一道，非法输入不会产生一次注定 400 的往返。

```bash
# 1) 上传：首次真正请求 uguu，同内容再次上传直接返回缓存地址
curl http://127.0.0.1:8787/api/uploads \
  -H "Authorization: Bearer sk-local-dev" \
  -F "files=@./demo.png"

# 2) 按 SHA-256 查缓存（不会触发上传）
curl -H "Authorization: Bearer sk-local-dev" \
  "http://127.0.0.1:8787/api/uploads/by-hash/$(sha256sum ./demo.png | cut -d' ' -f1)"

# 3) 批量查缓存
curl -X POST http://127.0.0.1:8787/api/uploads/lookup \
  -H "Authorization: Bearer sk-local-dev" -H "Content-Type: application/json" \
  -d '{"hashes":["<sha256>","md5:<md5>"]}'

# 4) 按记录 id 查地址与剩余有效期
curl -H "Authorization: Bearer sk-local-dev" http://127.0.0.1:8787/api/uploads/up_xxx
```

上传响应节选（第二次上传同一文件：`cached:true`、`cacheHits:1`、`upstreamMs:0`）：

```json
{
  "ok": true,
  "partial": false,
  "cacheHits": 1,
  "elapsedMs": 2,
  "upstreamMs": 0,
  "uploaded": [{
    "id": "up_mw67y2h53jl6sc",
    "sha256": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    "md5": "900150983cd24fb0d6963f7d28e17f72",
    "name": "demo.png",
    "requestedName": "demo-copy.png",
    "url": "https://h.uguu.se/zdwYKFqr.png",
    "size": 184320,
    "mimetype": "image/png",
    "uploadedAt": 1794044788745,
    "expiresAt": 1794055588745,
    "expiresInSec": 10798,
    "hits": 1,
    "cached": true,
    "cacheSource": "memory"
  }],
  "ttlSec": 10800,
  "cache": { "hits": 1, "collisions": 0, "reuseMinSec": 60, "entries": 1 }
}
```

查缓存的响应 `hit` 为布尔值，`record` 里带 `url` / `expiresAt` / `expiresInSec`；未命中时 `hit:false`，`reason` 取 `miss` / `expired` / `expiring` / `collision`。**HTTP 仍是 200**——「没查到」不是接口错误，客户端不必用异常分支处理。

### 7.2 缓存与去重（按 SHA-256）

同一份内容反复上传是常态（同一个图标、同一张截图），所以上传接口是「内容寻址」的：

```
文件 → SHA-256（主键） + MD5（兼容索引） + size
        │
        ├── 命中未过期记录 ──► 直接返回原地址（cached:true），不请求 uguu
        └── 未命中 / 过期 / 临近过期 ──► 上传 uguu，写入内存库
```

**数据结构**（`lib/uploads.mjs`，三张表同增同删）：

| 表 | 键 → 值 | 用途 |
|---|---|---|
| `byId` | 记录 id → 记录 | 列表、按 id 查询、删除 |
| `bySha256` | SHA-256 → 记录 id | 上传去重的主索引 |
| `byMd5` | MD5 → 记录 id | 兼容只算 MD5 的客户端 |

单条记录：`{ id, sha256, md5, url, name, storedName, size, mimetype, uploadedAt, expiresAt, hits, lastAccessAt, accessSeq }`。

**命中条件**（四条都满足才算命中）：

1. SHA-256 在 `bySha256` 里（按 MD5 查走 `byMd5`，仅作兼容）；
2. 记录未过期（`expiresAt > now`）；过期就顺手删掉并返回 `reason:"expired"`；
3. 上传路径已知文件大小，必须 `record.size === 本次大小`，否则按碰撞处理（`reason:"collision"`）；
4. 剩余有效期 ≥ `UPLOAD_REUSE_MIN_SEC`（默认 60 秒）；只剩几秒的地址直接重传（`reason:"expiring"`）。

**去重有两层**：内存里已有记录（`cacheSource:"memory"`），以及同一请求里重复提交的文件（`cacheSource:"request"`）——后者只上传第一个，其余复用它的地址，`cacheHits` 一并计入。

**淘汰策略**：`UPLOAD_MAX_RECORDS` 满了先清过期，再按 **LRU** 淘汰。排序键是单调递增的 `accessSeq`，不是墙上时钟——同一毫秒内的连续操作时间戳会打平，排序退化成插入顺序，淘汰结果不可预测。每次命中都会 `hits++` 并刷新 `lastAccessAt` / `accessSeq`，所以「刚被复用过的」优先保留。

**哈希碰撞**：SHA-256 碰撞在现实中不可达，但代码不盲信——同 hash 不同 size 时：

- 不返回旧地址，避免内容错配；
- 旧记录**保留在列表里**（它的 URL 仍然可用），哈希索引让给新记录；
- `cache.collisions` 计数 + 一条 warn 日志，便于事后发现异常。

> 去重省掉的是 **uguu 那一次外网请求与远端存储**，本地仍要接收完整文件来计算 hash（否则无法验证内容）。要在传输前就省流量，客户端应先 `GET /api/uploads/by-hash/...` 或 `POST /api/uploads/lookup`，命中就不必再上传。

**上游失败**：`5xx` 与网络/超时最多试 **3 次**（退避 800ms → 1600ms），`4xx`（含 413 超限）一次即返回——uguu 偶发 `500 Failed to move file to destination`，实测会连续命中两次，只试一次等于白丢。失败归一成 `502 upstream_error`，`code` 保留上游原值。

**部分成功**：一次传多个文件时，若其中若干在缓存里已有地址、而剩下几个的上游请求失败，网关仍返回 `200` + `partial:true`，把已有地址交出来，只在 `errors[]` 里说明哪几个没成——不能因为新文件传挂了就让已经拿到手的链接一起消失。

### 7.3 过期与清理（这一节是关键）

uguu 的响应里**没有**过期时间，也没有查询或删除接口，官方只写「保留 3 小时」。所以过期只能由网关自己记账：

1. 按 **上传时刻 + `UGUU_TTL_MIN`（默认 180 分钟）** 写入内存库（`Map`，不落盘）；
2. 每次读列表、每次上传前都会清掉 `expiresAt <= now` 的记录，后台每 60 秒再扫一次；
3. 控制台每 `UPLOAD_REFRESH_SEC`（默认 20 秒）拉一次列表，本地每秒重算倒计时；某条刚过期就立刻再拉一次——服务端此刻已经把它删了，所以**列表里不会出现过期地址**；
4. 记录只存内存：**重启网关即清空**，不会留下一批看起来还在、实际已失效的链接。

三条容易踩的边界：

- **删除 ≠ 删远端**：uguu 不提供删除接口，「删除」只是把记录从本地列表拿掉，文件仍会活到自然过期。
- **上传即公开**：任何拿到 URL 的人都能访问，别传敏感文件——这是临时图床的固有属性。
- **dupe 标记**：uguu 偶尔返回 `dupe: true`（同内容已存在），这类地址的实际到期可能早于本记录，卡片上会打「同内容」标。需要绝对准确时点「校验链接」，HEAD 返回 404/410 的会立即剔除。

### 7.4 配置

```ini
UGUU_API_URL=https://uguu.se/upload   # 换同构服务时才需要改
UGUU_TTL_MIN=180                      # 记账用的保留时长（分钟）
UPLOAD_MAX_MB=64                      # 单次上传总量上限（整次请求，不是单文件）
UPLOAD_MAX_FILES=10
UPLOAD_MAX_RECORDS=200                # 内存记录上限，超出按 LRU 淘汰
UPLOAD_REUSE_MIN_SEC=60               # 命中缓存要求的最小剩余有效期；0=未过期就复用
UPLOAD_REFRESH_SEC=20                 # 控制台列表自动刷新间隔
UGUU_TIMEOUT_MS=120000
```

> `UPLOAD_MAX_MB` 限制的是整次请求：网关要先把 multipart 整体读进内存再转发。uguu 单文件允许 128 MiB，但真按 128 传会占用数倍内存，默认给 64。
> 出口需要能直连外网。`http_proxy` 只影响 curl 一类工具，Node 的 `fetch` 不读代理环境变量；必须走代理的网络里上传会返回 `无法连接 uguu（ENOTFOUND/ECONNREFUSED）`。

---

## 八、上游协议还原（为什么这么做）

来源：`C:\Program Files\WorkBuddyAI\resources\app.asar.unpacked\cli\dist\codebuddy-lite-wb.mjs` 的 `image_service`、`video_service`、`audio_transcribe_service` 与 `AccountScopedExternalLinkAuthenticationProvider`，加上对本机账号的实测。

| 项 | 值 |
|---|---|
| 生成 / 编辑 | `POST {endpoint}/v2/images/generations`、`/v2/images/edits` |
| 视频 | `POST {endpoint}/v2/videos/generations` → `{data:{id}}`；`POST /v2/videos/tasks` `{task_id}` → `{data:{status, data:[{url}], usage}}` |
| 文本 | `POST {endpoint}/v2/chat/completions`（同族还有 `/v2/completions`），**只支持 `stream:true`** |
| 语音（未接入） | `POST /v2/async/tasks/create` + `/v2/async/tasks/query`，`model:"wb-asr"`，需先拿 COS 预签名上传音频 |
| Base URL | 产品配置 `endpoint`，当前 `https://www.workbuddy.cn` |
| 鉴权 | `Authorization: Bearer <accessToken>`（登录态，不是 `sk-` Key） |
| 身份头 | `X-User-Id`、`X-Enterprise-Id`、`X-Auth-Method`、`X-Id-Source`、`X-Userinfo`(base64)、`X-Domain` |
| 会话头 | `X-Conversation-ID`、`X-Request-ID`、`X-Conversation-Request-ID`、`X-Agent-Intent: craft` 等 |
| 响应 | `{code, msg, request_id, data:{data:[{b64_json\|url}], usage:{credit}}}` |
| 续期 | `POST /v2/plugin/auth/token/refresh` + `X-Refresh-Token` |
| 探活 | `GET /v2/plugin/account`（Bearer，不消耗图像额度） |
| 登录 | `POST /v2/plugin/auth/state?platform=workbuddy` → 轮询 `GET /v2/plugin/auth/token?state=` |

**视频请求体**（`video_service.submitTask`）：

```jsonc
{
  "prompt": "…", "model": "kling-video-v3", "seconds": 3, "negative_prompt": "", "watermark": true,
  "image_url": "…", "last_image_url": "…",          // 有则自动成图生视频
  "extra_parameters": { "resolution": "720P", "enable_audio": true, "aspect_ratio": "16:9" }  // 比例仅文生视频
}
```

时长与分辨率上限来自产品配置里该模型的 `videoGeneration`：`kling-video-v3` 3~15s / 720P·1080P·4K，`minimax-video-h3` 4~15s / 768P·2K。控制台「模型列表」直接展示这两组能力，网关据此校验 `seconds`、降级不支持的 `resolution`。

**文本唯一的坑**：非流式请求会被上游拒绝（`HTTP 400 · code:11101 · Non-stream chat request is currently not supported`）。所以网关永远发 `stream:true`，客户端要非流式时由 `lib/sse.mjs` 把 chunk 合并成标准 `chat.completion`。实测响应是标准 OpenAI SSE，末帧带 `usage`（含 `credit`，普通对话为 0）。

**请求体按 id 前缀分两支**（`buildBaseRequestBody`）：

```jsonc
// model 以 hunyuan- 开头
{ "model":"hunyuan-image-v3.0", "prompt":"…", "size":"1024x1024", "n":1, "footnote":"…", "revise":{"value":true} }
// 其他（含 hy-image-3.5 这类 id）
{ "model":"hy-image-3.5", "prompt":"…", "size":"1024x1024", "response_format":"b64_json", "n":1, "quality":"…" }
```

id 前缀决定协议，所以网关留了 `WB_MODEL_BRANCH=auto|hunyuan|openai` 用于强制指定。

`hy-image-3.5-preview` 这个 id **不存在**（上游 400 / `code:14401 route config not found`），真实路由是 `hy-image-3.5`；后者能正常出图，但上游目录与客户端 product.json 都不列它，所以走 `KNOWN_UNLISTED_MODELS` 手工登记进目录（见 8.2）。

**模型 id 不是硬编码**：`/v1/models` 的目录来自各站点上游 `GET /v3/config`（见 8.2），以 `cn/`、`intl/` 前缀合并输出；拿不到时才回退本机 `product.json`。客户端自己也是从产品配置 `models[]` 里筛 `tags` 含 `text-to-image` / `image-to-image` 的条目取第一个，兜底 `hunyuan-image-v3.0`。填到 `DEFAULT_IMAGE_MODEL` 的 id 网关不校验是否存在，由上游裁决。

### 8.1 模型命名与分类（为什么目录里长这样）

本机产品配置与上游目录取并集后约 87 个模型 id，`/api/models` 把它们分成四组。分类判据不是 `craft` 标签（那只是"客户端 Agent 下拉框里能选谁"），而是**有没有 `credits` 单价字段**：

| 分组 | 判据 | 数量* | 说明 |
|---|---|---|---|
| 图像 | tags 含 `text-to-image` / `image-to-image` | 4 | 供 `/v1/images/*` |
| 视频 | tags 含 `text-to-video` / `image-to-video` | 4 | 供 `/v1/videos/*`，带时长与分辨率能力 |
| 文本 | **有 `credits` 单价** | 46 | 计费模型，都能在 `/v2/chat/completions` 上直调 |
| 内部 | 无单价，且非 `custom-local:*` | 24 | `codewise-*`、`completion-gf`、`wb-lite`、`hunyuan-3b` 等客户端内部辅助模型 |

\* 数量随上游账号目录变化，以 `GET /api/models` 的 `catalogSource` 为准。

> 早期版本只收 `craft` 标签，结果只显示 16 个，把 `deepseek-v4.1-flash`、`deepseek-v4-pro`、`kimi-k3-1` 全漏了——它们没有 `craft` 标签，但确实能直接调（已实测）。同时 `custom-local:*` 是本机自建模型、`url` 指向别处，与本网关无关，直接排除。

**带后缀的 id 是早期部署渠道，不是新模型，且多数已失效**：

| 后缀 | 渠道 | 例子 |
|---|---|---|
| `-volc` | 火山引擎 | `deepseek-v3-2-volc` = 走火山引擎的 **DeepSeek-V3.2**，`x0.29` |
| `-lkeap` | LK 合作渠道 | `deepseek-v3-1-lkeap` = 走 LK 渠道的 DeepSeek-V3.1，`x0.52` |
| `-taiji` | 太极渠道 | `kimi-k2-instruct-taiji` |
| `-taco` | 内部补全 | `deepseek-v3-0324-taco-completion` |

**上游不按「统一模型名 + 随机挑渠道」工作**：网关把 `model` 原样透传（只强制 `stream:true`），上游拿 id 查 `service info` 路由表，`model id` 本身就是完整路由键；`channelOf()` 只给控制台加展示标注，不参与路由。裸名（如 `deepseek-v3-1`）和带后缀名是**并列的独立 id**，不是一个逻辑模型的多个副本。

2026-11-18 三账号实测：这批渠道 id **多数已调不通**——`deepseek-v3-1`/`deepseek-v3-2`（裸名）、`deepseek-v3-1-volc`、`kimi-k2-instruct-taiji` 返回 `service info not found`；`deepseek-v3-1-lkeap` 返回 `provider temporarily unavailable`；**唯一存活的是 `deepseek-v3-2-volc`**。它们仍出现在目录里，只因为分类判据是「有没有 `credits` 单价」，与可用性无关——**目录里有的 ≠ 能调**。不带后缀的现代模型（`glm-5.3`、`kimi-k3.1-pro`、`deepseek-v4.1-flash` …）全部正常，控制台已把这批历史渠道 id 折叠到独立区域。

**所以下游其实不需要选渠道**：现代模型 id 一个就够，档位别名连模型都不用挑。

**档位别名会解析成实际模型**：`fast-model` / `balanced-model` / `deep-model` / `auto` 不是真实模型，由上游按配置解析成实际模型，**同一时段稳定、跨时段会变**（实测 17 点档 `fast-model`→`glm-5.3-flash`、19 点档→`deepseek-v4.1-flash`；`balanced-model`/`deep-model`→`hy4`、`auto`→`glm-5.3-flash`），不是逐请求随机，也与账号无关。响应里的 `model` 字段永远是**实际用的那个**，所以想知道到底跑了谁，看响应而不是看请求。

### 8.2 模型目录从哪来（为什么不用读安装目录）

早期版本只读本机 `product.json`，存在两个硬伤：

1. **客户端内置那份随安装包走**，版本落后——上游已上线的 `kimi-k3.1-pro`、`mimo-v2.6-pro` 看不到；
2. **账号级缓存 `acc-product-config-v3-*.json` 文件名带 pid+uuid**（桌面子进程的 private spill 模式），固定路径 `acc-product-config-v3.json` 基本不存在，匹配不到。

现在改为**上游接口优先**：`GET {baseUrl}/v3/config`，与客户端同款，账号维度、字段齐全（`tags` / `credits` / `videoGeneration`）。取值链：

| 顺序 | 来源 | 何时用 |
|---|---|---|
| 1 | 上游 `/v3/config` | 正常路径；每 `CATALOG_REFRESH_MIN` 分钟（默认 30）对齐一次 |
| 2 | `data/product-catalog.json` | 上次成功结果，断网或启动瞬间先用 |
| 3 | 本机 `product.json` | 未登录、上游不可达时的兜底 |

两个实现细节：

- **上游与本地取并集，不是替换**。上游只列"该账号当前可售"的模型，`hunyuan-image-v3.0`、`kling-v3-t2v/i2v` 不在上游目录但仍可直调；纯用上游会让这些能力从下游下拉框消失。同 id 用上游字段，上游没有的保留本地条目并在 `source` 标注。
- **还有一层手工登记（`KNOWN_UNLISTED_MODELS`）**。上游与本地配置都可能漏掉服务端已开路由的模型：`hy-image-3.5` 直调 200 正常出图，但两边都不列它，`/v1/models` 就看不到。登记表优先级最低、只补缺，`source` 标为 `手工登记（上游未列出）`；新增条目前必须先用 `node tmp/probe-image-route.mjs <model>` 实测 200 才算数。
- **UA 必须带 CLI 段**。上游按 `WorkBuddy/<产品版本> CLI/<命令行版本>` 校验，网关从安装目录的 `cli/product.json`（`genieVersion`）与 `cli/package.json`（`version`）自动拼；也能用 `WB_UPSTREAM_UA` 覆盖。实测不带 CLI 段只返回 39 个模型，带上才是完整 60 个。

刷新失败不清空目录，保留上一份可用结果并退避 5 分钟。换账号或上游上新后想立即生效，不用重启：

```bash
curl -X POST -H "Authorization: Bearer $GATEWAY_API_KEY" http://127.0.0.1:8787/api/catalog/refresh
```

`GET /api/models` 的 `catalogSource` 会返回当前来源、账号、拉取时间、上游条数、本地补充条数与 UA，排查"为什么少某个模型"时先看这几个字段。

---

## 九、部署与运维

| 场景 | 做法 |
|---|---|
| Windows 后台启动（推荐） | 双击 `gateway.cmd` → 菜单选 `1`：隐藏窗口拉起 node，独立于 WorkBuddy，**关掉那个窗口才停** |
| Windows 前台调试 | 双击 `start-server.cmd`：先跑 `doctor` 自检，未通过即中止，窗口会停住；异常见 9.2 |
| Linux / macOS | `pm2 start server.mjs --name wb-gateway -- --env-file=.env` + `pm2 save` |
| 局域网共享 | `API_HOST=0.0.0.0` + 防火墙白名单 + 必须设 `GATEWAY_API_KEY`；公网不建议 |

**日常启停**：用根目录的 `gateway.cmd`。

```powershell
.\gateway.cmd            # 双击：交互菜单（启动 / 停止 / 重启 / 状态 / 日志 / 打开控制台）
.\gateway.cmd start      # 启动（已在运行则跳过，不会报错）
.\gateway.cmd stop       # 停止
.\gateway.cmd restart    # 重启
.\gateway.cmd status     # 进程 / 接口 / 日志概况
.\gateway.cmd logs 50    # 今日日志最后 50 行
.\gateway.cmd open       # 打开控制台
```

实现分两层：`gateway.cmd` 只做转发（GBK + CRLF），逻辑在 `scripts/gateway-service.ps1`（UTF-8 BOM + CRLF）。PID 记在 `data/gateway.pid`；`stop` 会同时按该文件与 8787 端口的占用者清理，因此手动 `node server.mjs` 起的实例也停得掉。

**关于进程生命周期（重要）**：网关是普通 node 进程，不是系统服务，存活期 = 宿主存活期。

- 双击 `gateway.cmd` 启动 → 父级是该 cmd 窗口，**关掉窗口才停**；
- 在终端 / WorkBuddy / 工具里 `npm start` → 父级是那个会话，**会话结束即被连带回收**。

后者正是「服务莫名中断」的典型成因：由客户端、终端或工具拉起的 node 会继承宿主的 Job Object，宿主退出时整棵进程树被 `TerminateProcess` 终止，退出码 `0xFFFFFFFF`，**不产生任何崩溃日志**。当前实例属于哪种情况，看 `gateway.cmd status` 里的「父」一栏。

确实需要「开机自启、无人值守」时，再考虑注册计划任务或 nssm 服务——代价是状态藏在任务计划程序里，启停不如上面顺手。

**备份**：`data/` 整个目录（含密钥）。换机器要连 `secret.key` 一起带走，否则密文解不开。
**日志**：三条通道并存——① 文件 `logs/gateway-YYYY-MM-DD.log`（全量、与级别过滤无关、默认留 7 天）；② 进程 stdout，详细程度由 `WB_LOG_LEVEL` 决定（默认 `warn`，见 9.3）；③ 控制台 SSE，最近 300 条。
**升级**：客户端大版本更新后可能改上游协议，升级后跑一次 `npm run doctor:live`，再打开控制台点「探活」。

### 9.1 路径约定与迁移

代码里不写死本机绝对路径。全项目只有一个路径锚点：`lib/paths.mjs` 的 `PROJECT_ROOT`——由模块自身位置推导，与启动目录无关。

| 资源 | 定位方式 |
|---|---|
| `.env` | `PROJECT_ROOT/.env`；若用 `--env-file` 显式指定则以指定值为准 |
| `data/` | `DATA_DIR` 的相对值按 `PROJECT_ROOT` 解析；写绝对路径或 `~/...` 则按字面位置 |
| 控制台页面 / MCP stdio 桥 | `PROJECT_ROOT/web/index.html`、`PROJECT_ROOT/mcp-server.mjs` |
| 产品配置（模型清单） | 上游 `GET /v3/config`（成功结果缓存 `data/product-catalog.json`）→ `WB_PRODUCT_CONFIG` → 账号缓存 `~/.workbuddy/cache/acc-product-config-v3-*.json`（按前缀扫、取 mtime 最新一份，不合并）→ 客户端安装目录（按平台探测 `%ProgramFiles%` / `%LOCALAPPDATA%` / `/Applications` / `/opt`） |

因此迁移只有三步：

1. 整个目录搬到新路径（或 `git clone`）；
2. 带上 `data/`（`accounts.json` 与 `secret.key` 必须成对），或把 `DATA_DIR` 指到原目录；
3. 直接 `npm start` 或双击 `start-server.cmd`，不用改代码、不用改路径配置。

`start-server.cmd` 里的 node 同样按 `WB_NODE` → WorkBuddy 托管 node → `PATH` 三级回退，换机器不必改脚本。启动日志会打出 `项目根 ... 数据目录 ...`，排查"读的是哪份 data"时先看这一行——注意这两行属 `info`，默认 `warn` 级别下不打印，需要时 `WB_LOG_LEVEL=info`，或直接看 `GET /api/status` 的 `config.dataDir`。

### 9.2 双击 `start-server.cmd` 一闪而过

脚本在所有失败分支都会 `pause`，所以"窗口直接消失"基本只有一种原因：**文件本身被编辑器存坏了**。

| 症状 | 原因 | 处理 |
|---|---|---|
| 窗口一闪而过、看不到任何输出 | `.cmd` 被存成 **LF** 行尾 | 改回 CRLF（仓库已用 `.gitattributes` 锁定；手工可 `unix2dos start-server.cmd`） |
| 提示文字乱码 | 文件被存成 **UTF-8** | 改回 ANSI(GBK)，中文 Windows 控制台默认 936 |
| `找不到可用的 node` | 本机无 node 或不在 PATH | 装 Node.js 20.6+，或设 `WB_NODE=<node.exe 绝对路径>` |
| 提示 `bad option` | node 版本低于 20.6 | 升级 node |

机制说明：`cmd.exe` 按 CRLF 切分批次行，纯 LF 时会把相邻行错位拼接，导致注释里的中文碎片、`cd /d`、`"%NODE%"` 被当成命令执行，脚本在跑到 `pause` 之前就退出了——这就是"一闪而过"的根因，与业务逻辑无关。

**维护约定**：改这个文件必须保持 **CRLF + ANSI(GBK)**。用会把行尾改成 LF / 编码改成 UTF-8 的工具（多数现代编辑器默认如此）直接保存，就会重现该故障。

### 9.3 日志级别（`WB_LOG_LEVEL`）

常驻跑起来后，窗口里刷得最多的是 `info`：每张图、每次对话一行耗时统计。这些对排障有用、对日常值守是噪声，所以**默认只输出 `warn` / `error`**。

| 项 | 说明 |
|---|---|
| 参数名 | `WB_LOG_LEVEL` 是生效值；`WB_LOG_LEVEL_DEFAULT` 是 `start-server.cmd` 顶部的兜底默认值（脚本只写这一个，原因见下） |
| 取值范围 | `info` / `warn` / `error` / `silent`，大小写不敏感、首尾空格忽略；`debug`、`trace`、`verbose` 等价 `info`，`warning` 等价 `warn`，`fatal` 等价 `error`，`off`、`none`、`quiet` 等价 `silent` |
| 默认值 | `warn`——不输出 `info` 类日志 |
| 作用范围 | 仅进程 **stdout / stderr**；控制台网页「运行日志」面板、`GET /api/logs`、SSE `/api/logs/stream`、**文件落盘** 始终是全量（不含级别过滤） |
| 不适用 | `scripts/*.mjs`（doctor / probe / diag 直接写 stdout）、`mcp-server.mjs`（诊断写 stderr，stdout 留给 JSON-RPC） |

**优先级**（从高到低）：

1. 进程环境变量 `WB_LOG_LEVEL`——`set WB_LOG_LEVEL=info && start-server.cmd`，或计划任务 / pm2 / nssm 传入的值；
2. `.env` 里的 `WB_LOG_LEVEL`——与其它配置项完全一致；
3. `start-server.cmd` 里的 `WB_LOG_LEVEL_DEFAULT`——兜底默认值；
4. 代码内置的 `warn`。

**为什么拆成两个变量**：`.env` 由 `node --env-file-if-exists` 和 `lib/paths.mjs` 的 `loadDotenv()` 读入，两者都**不覆盖已存在的环境变量**。脚本若直接写 `WB_LOG_LEVEL`，它就会永远压住 `.env`，变成"改了 `.env` 没反应"。拆名之后脚本只提供兜底值，`.env` 与命令行都能正常覆盖。写错值不会静默：非法字符串回落 `warn`，并在窗口打一行 `[WARN ] WB_LOG_LEVEL="..." 不是合法级别`。

**调用示例**：

```bat
:: ① 改脚本兜底默认（改一行，双击即生效；适合"本机长期这样跑"）
set "WB_LOG_LEVEL_DEFAULT=info"

:: ② 临时开 info 排查，不动任何文件（cmd）
set WB_LOG_LEVEL=info && start-server.cmd

:: ③ PowerShell 同理
$env:WB_LOG_LEVEL = 'error'; .\start-server.cmd

:: ④ 写进 .env，对 start-server.cmd / npm start / node server.mjs 一律生效
WB_LOG_LEVEL=info

:: ⑤ 完全静音：后台常驻，只在控制台面板看日志
WB_LOG_LEVEL=silent
```

**向后兼容**：不改任何 `logger.info/warn/error` 调用点，签名与语义不变；`createLogger()` 不传 `level` 时仍是 `info`（等于不过滤），只有 `server.mjs` 会传值。当前级别可从 `GET /api/status` 的 `config.logLevel` 读到——排查"为什么窗口没输出"时先看这一项。

> 默认 `warn` 下，启动横幅（`网关已启动 http://...`、`项目根 ... 数据目录 ...`）不再打印，窗口在 `starting gateway...` 之后保持安静，这是预期行为、不是启动失败。确认存活看控制台页面或 `GET /healthz`；`start-server.cmd` 在拉起服务前会回显当前默认级别与控制台地址。

### 9.4 日志落盘（`LOG_DIR` / `LOG_KEEP_DAYS`）

内存里的环形缓冲只有 300 条，进程一旦被强杀（宿主回收、计划任务停止、任务管理器结束进程）就全部消失——这正是「服务莫名中断、翻不到任何报错」的根源。所以每条日志同时追加到文件：

| 项 | 说明 |
|---|---|
| 目录 | `LOG_DIR`，相对路径按项目根解析，默认 `logs/`；目录不存在会自动创建 |
| 文件 | `gateway-YYYY-MM-DD.log`，按本地日期切分，跨天自动换文件 |
| 格式 | `2026-11-10 01:46:47.188 [INFO ] 网关已启动 ...` |
| 保留 | `LOG_KEEP_DAYS`，默认 7 天，启动时清理过期文件；`0` 表示不清理 |
| 级别 | 与 `WB_LOG_LEVEL` **无关**：设成 `silent` 只闭嘴，文件照写 |
| 失败降级 | 目录不可写时只在启动阶段提示一次，之后退回纯内存，不影响服务 |

排查「又断了」的标准动作：

```powershell
Get-Content logs\gateway-$(Get-Date -Format 'yyyy-MM-dd').log -Tail 50
```

- 末尾是 `收到 SIGINT/SIGHUP 信号` → 被正常的控制台关闭流程终止（人为或宿主退出）。
- 末尾是 `uncaughtException` / `unhandledRejection` → 代码层问题，栈里直接指位置。
- **末尾是正常业务日志、戛然而止、没有任何退出记录** → 被 `TerminateProcess` 强杀，几乎都是宿主 Job Object 回收（见第九章）。

由 `gateway.cmd` 拉起的实例是**隐藏窗口**，没有控制台，stdout 不会出现在任何窗口里——排障请一律看文件。


---

## 十、自检

发布版本不带测试脚本（开发期的回归用例已剥离），仓库内保留五个运维自检入口：

| 命令 | 作用 |
|---|---|
| `npm run doctor` | 配置自检：监听地址、鉴权前缀、账号库、`GATEWAY_API_KEY`、模型白名单 |
| `npm run doctor:live` | 追加真实连通性：登录态探活 + 一次最小出图 |
| `npm run probe` | 通道探针：确认上游图像 / 视频 / 文本路由仍在、参数形状没变（`--text` 额外跑一次最小流式对话） |
| `npm run replay:chat -- <文件>` | 11128 复现器：把落盘请求体**逐字节**直连上游（不经网关归一化），先确认能不能复现，再 `--messages/--tools/--no-tools/--effort` 做单变量二分 |
| `npm run diag:channel -- <文件>` | 11128 定位器：按「角色 → 结构 → 内容」三层走。角色不在白名单直接判定、零请求；否则整份 payload 直连上游；最后才段落 + 字符级二分，给出 `CHANNEL_REWRITES` 写法 |

`start-server.cmd` 会自动先跑 `doctor`，未通过即中止启动。

---

## 十一、风险与边界

1. **合规**：`/v2/*` 是产品内接口，不是开放 API。包装自用可以，对外分发或转售可能违反服务条款。
2. **凭证即身份**：`accessToken`/`refreshToken` 属个人凭据，泄漏等于账号被接管。控制台不显示明文，但没有硬件级隔离。
3. **续期不是万能**：refreshToken 本身也会过期，届时必须人工换 token——这是设计边界，不是 bug。
4. **协议漂移**：上游改字段、改头、改分支都会让网关失效；本地自检只覆盖配置与本地逻辑，真实上游需 `npm run doctor:live` 与「探活」确认。
5. **额度共享**：所有调用方共用账号额度，网关只做汇总统计，不提供租户级配额。
6. **并发**：未内置限流，高并发会被账号级风控拦截。
7. **签到与余额都是产品内接口**：`/billing/meter/*` 同样是客户端在用的内部接口，不是对外开放的积分 API。自动每天定时领取属于脚本化使用个人账号，账号数量多、频率高时同样有被风控或判定异常的风险，自行权衡。余额查询有 60s 缓存，正常使用不会形成压力。
8. **视频比图片贵得多**：实测 `kling-video-v3` / 720P / 3 秒一条件消耗 **77.14 credit**，而普通对话几乎为 0。默认"等到成片"的用法意味着一次调用可能占用连接数分钟，且失败重试会重复扣费——上线前想清楚超时与重试策略。
9. **视频 URL 有时效**：COS 预签名链接会过期，生成后要立刻下载或转存，别把 URL 当永久资产存起来。

---

## 十二、目录结构

```
wb-gateway/
├─ server.mjs                 # 网关：路由 / 鉴权 / 生成 / MCP / 控制台托管
├─ lib/
│  ├─ paths.mjs               # 路径锚点：PROJECT_ROOT / ~ 展开 / .env 加载
│  ├─ crypto.mjs              # AES-256-GCM 凭据加密
│  ├─ store.mjs               # 账号库：多账号、当前账号、落盘
│  ├─ auth.mjs                # 续期、探活、单飞重试、过期判定
│  ├─ login.mjs               # 浏览器登录：auth/state → 轮询 auth/token → 入库
│  ├─ billing.mjs             # 计费接口共享客户端（鉴权/续期/重试）
│  ├─ checkin.mjs             # 签到领积分：status / claim / claimAll
│  ├─ auto-checkin.mjs        # 自动签到：每日定时、启动补签、失败重试、状态落盘
│  ├─ credits.mjs             # 积分余额 + 到期提醒：汇总 / 资源包明细 / TTL 缓存
│  ├─ pool.mjs                # 账号池：同站点多账号轮询、冷却与失败切换
│  ├─ uploads.mjs             # 临时上传：hash 索引缓存（SHA-256/MD5、LRU、TTL）+ uguu.se 客户端
│  ├─ sse.mjs                 # SSE 读流 + chat chunk 合并成整条回复
│  └─ logger.mjs              # 环形日志 + SSE + 按天落盘
├─ providers/
│  ├─ workbuddy.mjs           # 图像：generations / edits
│  ├─ workbuddy-video.mjs     # 视频：提交任务 / 单次查询
│  ├─ workbuddy-chat.mjs      # 文本：只发流式，非流式由网关拼
│  ├─ workbuddy-common.mjs    # 三个适配器共用的身份头 / 会话头 / 错误归一化
│  ├─ openai-image.mjs        # 通用 OpenAI 兼容出口
│  └─ mock.mjs                # 联调
├─ web/index.html             # 控制台（单文件，无构建）
├─ mcp-server.mjs             # MCP stdio ↔ HTTP 桥
├─ docs/
│  ├─ API.md                  # 完整接口说明：参数 / 响应 / 状态码 / 错误码
│  └─ 11128-dsh-prompt-normalization.md  # 渠道校验特征与归一化记录
├─ scripts/
│  ├─ doctor.mjs              # 配置与连通性自检
│  ├─ probe-channels.mjs      # 通道探针：确认上游各接口还在、参数形状没变
│  ├─ replay-chat.mjs         # 11128 复现器：请求体逐字节直连上游 + 单变量二分
│  ├─ diag-channel.mjs        # 11128 定位器：角色 → 结构 → 内容 三层排查
│  ├─ gateway-service.ps1     # 启停逻辑：PID 文件 + 隐藏窗口拉起 + 端口/接口检查
│  └─ lib/direct-chat.mjs     # 直连上游的探针（上面两个脚本共用）
├─ start-server.cmd           # Windows 一键启动（前台窗口，调试用）
├─ gateway.cmd                # 服务启停入口：start / stop / restart / status / logs / open
├─ config.example.env         # 配置模板（复制为 .env 后填写）
├─ logs/                      # 运行日志（gateway-YYYY-MM-DD.log），自动创建、默认留 7 天
└─ package.json
```

---

## 十三、故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| 点「打开登录页并等待结果」没反应、也没有新标签页 | ① 进程仍是旧版本，`/api/oauth/start` 返回 404；② 浏览器拦截弹窗 | 先看页面顶部是否有「服务端 vX 与页面 vY 不一致」红条；有就重启网关。没红条则点「复制登录链接」手动打开 |
| 页面顶部提示版本不一致 | 改了代码但进程没重启（Node 不会热加载） | 在运行网关的终端 `Ctrl+C`，再 `npm start`；Windows 双击 `start-server.cmd` 同样有效 |
| 登录页打开了，但控制台一直「等待登录…」 | 还没在页面上完成登录；或登录页要求客户端环境 | 完成登录即可；超时后重新点一次。日志里能看到每次轮询 |
| 登录成功后账号立即变「已过期」 | token 权限或环境不匹配（如企业域） | 点「探活」看具体报错；企业账号可手动填 `域` 再保存 |
| `npm run doctor -- --live` 报连不上 | 网关没启动，或 `API_HOST/API_PORT` 与访问地址不一致 | 先 `npm start`，再核对 `.env` 里的端口 |
| 改了模型名却没生效 | 进程启动时才读取 `DEFAULT_IMAGE_MODEL` / `DEFAULT_VIDEO_MODEL` / `DEFAULT_CHAT_MODEL` | 改 `.env` 后重启；或请求体里直接带 `model` 覆盖（图像受白名单约束） |
| 视频一直 `in_progress` | 上游排队或模型资源紧张 | 用 `GET /v1/videos/{taskId}` 继续等；超过 10 分钟网关会返回 `VIDEO_TIMEOUT`，但任务不会丢 |
| 跑一段时间后自己消失，8787 不再监听，且没有任何报错 | 进程被宿主 Job Object 连带回收（客户端 / 终端 / 工具退出），不是代码崩溃；退出码通常 `0xFFFFFFFF` | 改用 `gateway.cmd` 在独立窗口启动（见第九章）。查 `logs/gateway-*.log` 末尾：无退出记录即被强杀 |
| 启动后立刻退出，日志只有「端口已被占用」 | 已有实例在跑（含旧窗口残留） | `Get-NetTCPConnection -LocalPort 8787` 找 PID 后 `Stop-Process -Id <PID>`；或改 `API_PORT` 跑第二实例 |
| 文本请求返回 `code:11101` | 有人直接打上游且没带 `stream:true` | 走网关即可——网关永远发流式，对外按需拼装 |
| 文本返回 `code:11128` / `CHANNEL_BLOCKED` | 三种成因：**① 非法角色**——出现 `developer`（OpenAI 新规范）必被拦，与内容无关；**② 首行精确句**（如 DSH 的 `You are an AI agent powered by DeepSeek Harness.`）；**③ 全文 100+ 字符的跨句字面片段**（如 `Tokens prefixed with @ are paths … workspace root`）。与账号、额度、网络无关 | 先看 `npm run diag:channel` 的角色层结论。① 已由 2.5.7 自动降级（`developer → system`，不受 `CHANNEL_COMPAT` 控制），仍报错说明是别的未知角色；②③ 保持 `CHANNEL_COMPAT=1`：首行由中性占位语兜住，内置 `CHANNEL_REWRITES` 已覆盖已知词条，被驳回还会自动换「句界重排」深度归一化重试一次。仍失败就是新词条：把报错那段原句加进 `CHANNEL_REWRITES`（`原串=替换词`）后重启；`CHANNEL_DEEP_RETRY=0` 可关闭自动重试 |
| 视频返回 `14407 route config not found` | 该模型在当前账号/灰度下没开通 | 换 `/api/models` 里「视频模型」这一组中的其它 id，或换 `minimax-video-h3` |
| 上传返回 413 `本次上传超过 N MB 上限` | 整次请求超过 `UPLOAD_MAX_MB`（默认 64 MiB，含 multipart 开销） | 调大 `UPLOAD_MAX_MB` 后重启；或分几次传（uguu 单文件上限 128 MiB） |
| 上传返回 502 `无法连接 uguu（ENOTFOUND/ECONNREFUSED）` | 网关所在机器不能直连外网；Node 的 `fetch` 不读 `http_proxy` | 换能直连的网络，或在本机做透明代理；curl 能通不代表网关能通 |
| 上传记录突然空了 | 记录只存内存：进程重启即清空；或记录已过 TTL 被清理 | 属预期行为；要长期保存地址请自己落库 |
| 同一个文件第二次上传仍请求了 uguu | ① 剩余有效期低于 `UPLOAD_REUSE_MIN_SEC`（默认 60 秒）；② 记录已被 LRU 淘汰或进程重启；③ 文件字节并不完全相同（大小/时间戳内嵌都会改 hash） | 看响应里的 `cacheHits` 与 `reason`；把阈值设为 0 可「未过期就复用」；要跨重启复用需自己落库 |
| `cache.collisions` 大于 0 | 出现了 SHA-256 相同但大小不同的文件——现实中几乎不可能，通常是上游/客户端异常 | 查 `运行日志` 里的碰撞 warn；旧记录仍在列表可按 id 取，但不再被 hash 命中 |
| 图像返回 `14402 output image size is not supported` | 请求的 `size` 超出上游约束（宽、高 ∈ `[512,2048]`，宽×高 ≤ `1024×1024`） | 不扣费，直接改 `size`；或只传 `aspect_ratio`，让网关按约束现算（2.5.5+） |

**排查顺序建议**：先看页面顶部横幅（版本/过期），再看控制台「运行日志」（每条请求与续期都有记录），最后才去翻上游协议。
