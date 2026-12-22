# 架构与实现

> 本文说明网关**内部怎么实现、为什么这么做**，面向二次开发与深度排障。
> - 接口契约（参数 / 响应 / 状态码）见 [API.md](API.md)
> - 部署、启停、日志、自检、故障排查见 [OPERATIONS.md](OPERATIONS.md)
> - 安装与快速上手见 [../README.md](../README.md)
> - 11128 渠道校验的取证与特征记录见 [11128-dsh-prompt-normalization.md](11128-dsh-prompt-normalization.md)

---

## 1. 总览

### 1.1 一个进程，三种入口

```
                 ┌──────────────────── 一个常驻进程 (127.0.0.1:8787) ────────────────────┐
 OpenAI SDK ───► │  /v1/images/*   画图 / 改图                                          │
 OpenAI SDK ───► │  /v1/videos/*   文生视频 / 图生视频（异步任务）                        │──► WorkBuddy 上游
 MCP 客户端 ───► │  /mcp           工具集：generate_image / generate_video / chat …       │    /v2/images/*
 浏览器     ───► │  /              控制台：状态 / 多账号 / 过期提醒 / 实时日志 / 签到      │    /v2/videos/*
                 └──────────────────────────────────────────────────────────────────────┘    /v2/chat/*
                                        │
                                  data/accounts.json（AES-256-GCM 密文）
```

三条能力共用一套账号与鉴权：`lib/store.mjs` 提供当前账号，`lib/auth.mjs` 负责续期与探活，`providers/workbuddy-common.mjs` 统一拼身份头与会话头并归一化错误。

### 1.2 模块分层

| 层 | 文件 | 职责 |
|---|---|---|
| 入口 | `server.mjs` | HTTP 路由、鉴权、请求编排、MCP JSON-RPC、控制台托管 |
| 基础 | `lib/paths.mjs` | 路径锚点 `PROJECT_ROOT`、`~` 展开、`.env` 加载 |
| 基础 | `lib/crypto.mjs` | AES-256-GCM 凭据加密 |
| 基础 | `lib/logger.mjs` | 环形日志（300 条）+ SSE + 按天落盘 |
| 账号 | `lib/store.mjs` | 多账号库、当前账号、落盘 |
| 账号 | `lib/auth.mjs` | 续期、探活、单飞重试、过期判定 |
| 账号 | `lib/login.mjs` | 浏览器登录：auth/state → 轮询 auth/token → 入库 |
| 账号 | `lib/sites.mjs` | 站点单一事实来源、`parseModelRef` |
| 账号 | `lib/pool.mjs` | 同站点多账号粘性复用、冷却与失败切换 |
| 业务 | `lib/catalog.mjs` | 模型目录：上游 `/v3/config` + 本地并集 + 按站点缓存 |
| 业务 | `lib/billing.mjs` | 计费接口共享客户端（鉴权 / 续期 / 重试） |
| 业务 | `lib/checkin.mjs` | 签到领积分 |
| 业务 | `lib/auto-checkin.mjs` | 自动签到：每日定时、启动补签、失败重试 |
| 业务 | `lib/credits.mjs` | 积分余额 + 到期提醒、TTL 缓存 |
| 业务 | `lib/uploads.mjs` | 临时上传：hash 索引缓存 + uguu.se 客户端 |
| 业务 | `lib/sse.mjs` | SSE 读流 + chat chunk 合并成整条回复 |
| 适配 | `providers/workbuddy*.mjs` | 图像 / 视频 / 文本三条链路 + 共用头 |
| 适配 | `providers/openai-image.mjs`、`mock.mjs` | 通用 OpenAI 兼容出口、联调 |
| 界面 | `web/index.html` | 控制台（单文件，无构建） |
| 桥 | `mcp-server.mjs` | MCP stdio ↔ HTTP，不含工具定义，避免两处漂移 |
| 工具 | `scripts/*` | 自检、探针、复现 / 定位器、启停逻辑 |

### 1.3 选型约束

- **零第三方依赖**，纯 Node ESM，要求 Node ≥ 20.6（`--env-file-if-exists`）。
- 控制台是单文件 HTML，服务端注入 `__WB_VERSION__` 做前后端版本一致性提示，无前端工具链。
- 所有持久化状态落在 `data/`，不需要数据库；内存态（上传记录、日志环、统计）重启即清空。

---

## 2. 路径与配置加载

代码里不写死本机绝对路径。全项目只有一个路径锚点：`lib/paths.mjs` 的 `PROJECT_ROOT`，由模块自身位置推导，与启动目录无关。

| 资源 | 定位方式 |
|---|---|
| `.env` | `PROJECT_ROOT/.env`；若用 `--env-file` 显式指定则以指定值为准 |
| `data/` | `DATA_DIR` 的相对值按 `PROJECT_ROOT` 解析；写绝对路径或 `~/...` 则按字面位置 |
| 控制台 / stdio 桥 | `PROJECT_ROOT/web/index.html`、`PROJECT_ROOT/mcp-server.mjs` |
| 产品配置 | 上游 `GET /v3/config`（缓存 `data/product-catalog*.json`）→ `WB_PRODUCT_CONFIG` → 账号缓存 `~/.workbuddy/cache/acc-product-config-v3-*.json`（按前缀扫、取 mtime 最新一份，不合并）→ 客户端安装目录（按平台探测 `%ProgramFiles%` / `%LOCALAPPDATA%` / `/Applications` / `/opt`） |

- `loadDotenv()` 只补**不覆盖**已存在的环境变量，因此进程环境变量优先级高于 `.env`。
- `start-server.cmd` 的 node 按 `WB_NODE` → WorkBuddy 托管 node → `PATH` 三级回退，换机器不必改脚本。
- env 只在进程启动时读一次（含上游 UA 的版本探测），**改完必须重启**；账号池策略、自动签到设置是例外，分别写 `data/pool.json`、`data/auto-checkin.json` 并热生效。

**迁移三步**：整个目录搬到新路径（或 `git clone`）→ 带上 `data/`（`accounts.json` 与 `secret.key` 必须成对），或把 `DATA_DIR` 指到原目录 → 直接 `npm start`。不用改代码与路径配置。

---

## 3. 登录与凭据

### 3.1 浏览器登录握手（复刻客户端）

```
控制台点击登录
   │
   ├─► 网关 POST /v2/plugin/auth/state?platform=X
   │        ← { state, authUrl }
   ├─► 浏览器打开 authUrl（官方登录页，口令只在这里输入）
   ├─► 网关每 1.2s GET /v2/plugin/auth/token?state=xxx
   │        code=11217 → 还在等；code=0 + accessToken → 成功
   ├─► 网关 GET /v2/plugin/account（Bearer）→ uin / 昵称
   └─► token 加密入库
```

- 网关只持有一次性 `state`，5 分钟未完成即超时；**口令不经过网关**。
- `refreshToken` 一并保存，后续过期可自动续期。
- 登录参数来自产品配置：`authentication.attributes.prefixPath=/plugin`、`platform`，可用 `WB_PREFIX_PATH` / `WB_PLATFORM` 覆盖。
- **state 是一次性的，先完成登录的窗口先兑换**。若当前浏览器已登录旧账号，`window.open` 打开登录页会抢先按旧账号授权并消耗 state，随后在无痕窗口登新账号时 `/account` 仍返回旧账号，去重逻辑只更新旧记录（表现为「新账号没新增」）。因此登录另一个账号必须用控制台的**「生成链接（无痕登其他号）」**——它只复制链接、不在当前浏览器打开标签页。`#finish` 命中已有账号时会打「去重核对」日志便于区分。
- 同一站点 + UID 重复登录只更新登录态，不新增记录。

### 3.2 凭据落盘与加密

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
    "status": "active",                 // active | expired | unknown
    "site": "cn", "baseUrl": "...", "platform": "...",
    "lastOkAt": 1789999990000, "lastError": ""
  }]
}
```

密钥在 `data/secret.key`（0600），**必须与密文成对备份**。这层加密防的是误读、误传、误提交，**不防本机管理员**——密钥与密文同机，真要强隔离得上系统凭据库（DPAPI / Keychain）。

安全边界：控制台与 API 共用 `GATEWAY_API_KEY`；浏览器用 HttpOnly Cookie（`wbimg_session`，7 天）；未设置 key 时服务会启动但打警告（任何能访问端口的人都能用你的额度）；凭据只在服务端解密，任何接口都不返回明文 token，只返回尾 6 位。

### 3.3 过期判定与续期（复刻客户端行为）

| 环节 | 实现 |
|---|---|
| 到期时间 | 优先用 token 的 JWT `exp`；否则用刷新接口返回的 `expiresIn` |
| 提前量 | 到期前 60 秒视为临期，发起续期 |
| 续期 | `POST {base}/v2/plugin/auth/token/refresh`，头：`X-Refresh-Token`、`X-Auth-Refresh-Source: plugin`、`X-Domain` |
| 续期结果 | 写入新的 access/refresh token 与到期时间，状态置 `active` |
| 401/403 | 先续期再重试**一次**；仍失败 → 标记 `expired`，记 `lastError` |
| 巡检 | 每 `HEALTH_INTERVAL_MIN` 分钟扫一遍，临期账号自动续期 |
| 无 refreshToken | 到期即需人工更新，控制台「立即续期」按钮置灰 |

三个容易混的动作：

| 动作 | 换的是什么 | 身份会变吗 | 什么时候用 |
|---|---|---|---|
| 自动续期（无按钮） | 只用 `refreshToken` 换一个新的 `accessToken` | 不变 | 平时都是它，无需干预 |
| 立即续期 | 同上，只是手动催一次（`auth.refresh(id,{force:true})`） | 不变 | 账号被标 `expired` 但 `refreshToken` 可能还有效 |
| 替换凭据 | `accessToken` + `refreshToken` 整体换掉（`PATCH` 覆盖） | 可能变成另一个账号 | `refreshToken` 已死、浏览器登录走不通 |

「立即续期」与自动续期是同一段代码，保留它只为立刻验证 `refreshToken` 是否还活着。探活走 `GET /v2/plugin/account`（或 `GET /v2/accounts`），不消耗图像额度。

---

## 4. 站点路由与账号池

### 4.1 站点表（`lib/sites.mjs`）

国内 / 国际**登录协议完全一致**（`POST /v2/plugin/auth/state` → 轮询 `auth/token` → `account` 取 uin），前缀 `/v2/plugin`、错误码相同；差异只有域名 + platform + 数据目录三项。

| 项 | 国内版 | 国际版 |
|---|---|---|
| endpoint | `www.workbuddy.cn` | `www.workbuddy.ai` |
| `authentication.platform` | `workbuddy` | `workbuddy-ai` |
| `applicationName` / id | `workbuddy` / `workbuddy-desktop` | `workbuddy-ai` / `workbuddy-desktop-ai` |
| `authentication.type` | `account-scoped-external-link` | `cli-external-link` |
| 登录方式 | 手机 / 微信 | Google / GitHub OAuth |
| `prefixPath` | `/plugin` | `/plugin` |

两版账号体系隔离（同邮箱不同账号、积分不互通）。`WB_SITES_JSON` 可覆盖 / 新增站点（JSON 对象，缺省回落内置），默认站点恒为 `cn`。

- `LoginManager.start({site})` 在会话创建时锁定 `site` / `baseUrl` / `platform`，轮询与 account 全程用锁定值，**防止「拿 A 站 state 去 B 站换 token」串号**。
- `store.upsert` 存 `site` / `baseUrl` / `platform`；老账号无字段 → 视图回落 `cn`。
- `auth.mjs` / `billing.mjs` / `providers/workbuddy-common.mjs` / `lib/catalog.mjs` 都按 `sec.baseUrl` 逐账号路由，缺省回落实例默认（国内版零影响）。**加站点维度时必须逐个模块检查 baseUrl 来源**——历史上漏过 `catalog.mjs`，导致国际版账号仍列国内模型。
- 坑：站点表内置 `launchSchema=''` 会盖掉构造参数 `WB_LAUNCH_SCHEMA`，已改为 `(site.launchSchema)||this.launchSchema` 回落，不要改回 `!==undefined` 判断。

### 4.2 账号池（`lib/pool.mjs`）

`ACCOUNT_POOL=1` 默认开。不传 `X-Account` 时，同站点多个账号按控制台「调用账号策略」选择：

- **粘性账号（默认）**：每个站点自动选定一个账号后持续复用，不逐请求轮询（逐请求轮询会破坏上游 prompt cache）；跳过 `expired`、冷却中或余额缓存显示已用尽的账号；遇到鉴权失效、额度不足、限流或该账号未开通该模型时，才切到同站点下一个账号并继续粘住（额度类失败冷却 `POOL_COOLDOWN_SEC=60` 秒）。粘住账号按站点写进 `data/pool.json` 的 `sticky` 字段，重启保持。旧配置 `mode=pool` 作为兼容别名静默迁移到 `sticky`。控制台在 sticky 下按站点表达选中：每个站点的粘性账号显示「调用中」且「设为当前」置灰（不再显示单一全局「当前」徽章，避免两站点各有调用账号却只标一个）；其它账号点「设为当前」即调用 `pool.setSticky(id)` 替换为该站点粘性账号（并清其冷却/余额缓存）。全局 `store.current` 仍用于模型目录默认站点与无前缀模型的站点偏好；模型弹窗可用 `/api/models?site=cn|intl` 切换查看两站点目录。
- **优先消耗所选账号**：该账号所属站点每次优先用它；它额度耗尽 / 受限或失败时回落到同站点其它账号，其它站点仍用粘性账号。
- **仅使用所选账号**：该账号所属站点只调用它，不轮换、失败也不切号；其它站点仍用粘性账号。
- **自动选号排序 `order`**（`data/pool.json` 的 `order` 字段，热生效）：`list` 默认按 `accounts.json` 创建时间升序（即旧行为，所以新加账号总排在后面、旧账号耗尽前不会被选中）；`credits` 按 `CreditsService.peek().left` 降序；`expiring` 按 30 天到期索引 `earliestExpireAt` 升序（同档按余额降序）；`smart` 优先「30 天内到期且余额 ≥ 100」再按到期时间升序，尾量/无到期数据靠后。排序在 `#orderedCandidates()` 里统一作用于 `base`，因此首次选定与 `fail()` 的 `#orderedFrom()` 推进方向一致。到期索引来自 `credits.expiring({days:30})` 的复用（`warm()` 5 分钟节流 + `noteExpiry()` 接收控制台/巡检结果），**不随每个请求打计费接口**；切换 `order` 会清空 `sticky` 让新排序立刻生效。

失败切换的两个关键实现点：`fail()` 必须先写冷却再推进 sticky，否则两账号同时受限会 A→B→A 横跳；无健康候选时保持当前粘住不动。`#orderedFrom()` 保证"本次请求 failover 切到的账号"与"下次请求粘住的账号"相同。限流正则覆盖中英文（`频率限制` / `frequency limit` / `usage exceeds`）。

策略写 `data/pool.json`，**热生效、无需重启**，只影响之后的请求。`X-Account: <账号名或id>` 优先级最高且不切换；`ACCOUNT_POOL=0` 关闭账号池退回旧行为。带前缀的模型（`cn/...`、`intl/...`）同时决定站点与账号候选池，`X-Account` 站点与模型前缀冲突会直接 400。

视频任务用 `taskId → account` 映射，保证后续查询回原账号；`CreditsService.peek` 只读余额缓存不发请求。

---

## 5. 上游协议还原（为什么这么做）

来源：WorkBuddy 客户端包内 `image_service`、`video_service`、`audio_transcribe_service` 与 `AccountScopedExternalLinkAuthenticationProvider`，加上对本机账号的实测。

| 项 | 值 |
|---|---|
| 生成 / 编辑 | `POST {endpoint}/v2/images/generations`、`/v2/images/edits` |
| 视频 | `POST {endpoint}/v2/videos/generations` → `{data:{id}}`；`POST /v2/videos/tasks` `{task_id}` → `{data:{status, data:[{url}], usage}}` |
| 文本 | `POST {endpoint}/v2/chat/completions`（同族还有 `/v2/completions`），**只支持 `stream:true`** |
| 语音（未接入） | `POST /v2/async/tasks/create` + `/v2/async/tasks/query`，`model:"wb-asr"`，需先拿 COS 预签名上传音频 |
| 模型目录 | `GET {endpoint}/v3/config` |
| 鉴权 | `Authorization: Bearer <accessToken>`（登录态，不是 `sk-` Key） |
| 身份头 | `X-User-Id`、`X-Enterprise-Id`、`X-Auth-Method`、`X-Id-Source`、`X-Userinfo`(base64)、`X-Domain` |
| 会话头 | `X-Conversation-ID`、`X-Request-ID`、`X-Conversation-Request-ID`、`X-Agent-Intent: craft` 等 |
| 响应 | `{code, msg, request_id, data:{data:[{b64_json\|url}], usage:{credit}}}` |
| 续期 | `POST /v2/plugin/auth/token/refresh` + `X-Refresh-Token` |
| 探活 | `GET /v2/plugin/account`（Bearer，不消耗图像额度） |
| 登录 | `POST /v2/plugin/auth/state?platform=…` → 轮询 `GET /v2/plugin/auth/token?state=` |

### 5.1 图像请求体按 id 前缀分两支（`providers/workbuddy.mjs` 的 `buildBody`）

```jsonc
// model 以 hunyuan- 开头
{ "model":"hunyuan-image-alpha", "prompt":"…", "size":"1024x1024", "n":1, "footnote":"…", "revise":{"value":true} }
// 其他（含 hy-image-3.5 这类 id）
{ "model":"hy-image-3.5", "prompt":"…", "size":"1024x1024", "response_format":"b64_json", "n":1, "footnote":"…", "quality":"…" }
```

id 前缀决定协议，所以留了 `WB_MODEL_BRANCH=auto|hunyuan|openai` 强制指定。`hy-image-3.5-preview` 这个 id **不存在**（上游 400 / `14401 route config not found`），真实路由是 `hy-image-3.5`；它走 OpenAI 嵌套响应 `data.data[].url` + `data.usage.credit`，与 `postJson` 返回 `json.data` 正好对齐；即使请求 `response_format:b64_json` 上游也只回 url。

上游 Go struct 字段经零额度类型错配探测确认（见 `tmp/probe-im35-schema.mjs` / `probe-im35-nested.mjs`）：

- `CreateImageRequest`（`/v2/images/generations`）：`prompt, n, size, quality, style, background, response_format, footnote, moderation(string), revise(BoolWrapper), use_search_tool(BoolWrapper), user, extra_parameters{aspect_ratio,resolution}, stream`。**没有** `image` / `messages` / `generation_mode` / `task_type`。
- `EditImageRequest`（`/v2/images/edits`）：以上全部 + `image([]string)`, `image_url([]string)`, `image_data([][]uint8)`, `mask(string)`, `seed(int32)`, `input_fidelity`, `messages([]*ImageMessage)`。
  - `image` **单图也必须是数组**；此前 provider 单图发字符串会触发 `11101 cannot unmarshal string into Go struct field EditImageRequest.image of type []string`。
  - `BoolWrapper` 统一由网关把布尔值包成 `{value:<bool>}`；`seed` 由网关限制在非负 int32。
  - `extra_parameters.aspect_ratio` / `resolution` 在当前 `hy-image-3.5` 路由的支持列表为空（`14401 not in supported list: []`），尺寸请走网关的 `size` / `aspect_ratio` 换算。

**多轮编辑 SSE 路径**：`/v2/images/edits` 带非空 `messages` 时必须同时设 `stream=true`（否则 `11101 multi-round messages is only supported when stream=true`）。网关用 `postText` 消费 SSE（`delta.type ∈ {truncation_info,role,reasoning,answer,tool_call,image_size,image}`），取 `image` delta 与末帧 `assembled_history` / `usage` / `model` / `round`，转回标准 JSON；仅 cn 后端支持，intl `maas` 后端返回 `11103 stream=true is not supported by backend [maas]`，且 SSE 走的是 `HY-Image-3.5-Preview-4090-Tob-v1.1`（Preview 多轮后端）而非正式版 3.5。上游 SSE 偶发返回 `cos-internal` 内网地址，`publicImageUrl()` 统一替换为同 bucket 公网 `cos.<region>.myqcloud.com` 签名地址（含 `assembled_history` 内图片）。

上游尺寸约束：宽、高 ∈ `[512,2048]` 且宽×高 ≤ `1024×1024`，超限报 `14402` 且不扣费。`aspect_ratio` 是网关侧能力：五个常用比例走固定表，其他任意 `宽:高` 按上游约束现算（短边向下对齐到 16 的倍数做锚点，长边按比例回算，再压到面积上限内），无解时返回最接近的可表达尺寸并在 `warnings` 里说明。

### 5.2 视频：提交 → 查询两段式

```jsonc
{
  "prompt": "…", "model": "kling-video-v3", "seconds": 3, "negative_prompt": "", "watermark": true,
  "image_url": "…", "last_image_url": "…",          // 有则自动成图生视频
  "extra_parameters": { "resolution": "720P", "enable_audio": true, "aspect_ratio": "16:9" }  // 比例仅文生视频
}
```

时长与分辨率上限来自产品配置里该模型的 `videoGeneration`（`kling-video-v3` 3~15s / 720P·1080P·4K，`minimax-video-h3` 4~15s / 768P·2K），网关据此校验 `seconds`、降级不支持的 `resolution`。**`usage.credit` 只出现在 `/v2/videos/tasks` 的查询结果**（提交响应没有），视频地址是 COS 预签名链接，带时效。

### 5.3 文本：上游只支持流式

非流式请求会被上游以 `HTTP 400 · code:11101 · Non-stream chat request is currently not supported` 拒绝。所以网关一律发 `stream:true`：客户端要流式就原样转发 SSE（含 `data: [DONE]`），要非流式时由 `lib/sse.mjs` 把 chunk 合并成标准 `chat.completion`。实测响应是标准 OpenAI SSE，末帧带 `usage`（含 `credit`，普通对话为 0）。

- 转发字段白名单：`temperature`、`top_p`、`max_tokens`、`max_completion_tokens`、`stop`、`presence_penalty`、`frequency_penalty`、`seed`、`response_format`、`tools`、`tool_choice`、`parallel_tool_calls`、`reasoning_effort`、`user`、`logprobs`、`top_logprobs`；新字段未适配时用 `extra_body` 透传，最后合并、可覆盖。
- **思考强度**：`deepseek-v4.1-flash` 认 `minimal` / `low` / `medium` / `high` / `max` / `xhigh` / `ultra` / `none`，网关**原样透传**，非法值上游 400；`thinking:{type:'disabled'}` 这类原生字段被上游静默忽略。`providers/workbuddy-chat.mjs` 只做最小必要映射：`extreme` / `highest` / `x-high` / `ultrahigh` → `high`；`off` / `disabled` / `auto` / `0` / `false` / 空串 → 不传。未知值照旧透传由上游裁决。排查时开 `WB_LOG_LEVEL=info`，日志会打 `文本请求思考强度：下游="…" → 上游=…`。
- 推理型模型把思考过程放在 `reasoning_content`，正文 `content` 可能为空；网关两者都保留，非流式响应里 `message.reasoning_content` 可读。
- 档位元数据：旧版账号缓存里没有 `reasoning` / `thinking` 字段，实测表见下文；上游 `/v3/config` 已给新模型下发 `reasoning`（`defaultEffort` / `supportedEfforts` / `canDisableThinking`），但 `/v1/models` 目前未透传这些字段，下游要出下拉框仍在客户端侧声明。

哪些模型真的受 `reasoning_effort` 控制（同一句提问、`max_tokens=64`，`reasoning_tokens` 实测）：

| 模型 | 不传 | `high` | 结论 |
|---|---:|---:|---|
| `deepseek-v4.1-flash` / `deepseek-v4-pro` / `deepseek-v4-flash` | 0 | 24 / 41 / 18 | 档位可控 |
| `glm-5.3` | 0 | 1 | 档位可控（效果很弱） |
| `glm-5.3-flash` / `minimax-m3-pay` | 0 | 0 | 接受但不生效 |
| `hy3` / `hy4-preview` / `kimi-k3-2` | 34 / 49 / 20 | 33 / 44 / 20 | 始终思考，档位无效 |

### 5.4 渠道校验 11128（`CHANNEL_BLOCKED`）

上游按**两条独立规则**拦请求，命中回 `400 · code:11128 · Illegal API invocation from an unapproved channel`，与账号、额度、网络无关。

1. **角色白名单（硬规则，v2.5.7 起自动处理）**：只认 `system` / `user` / `assistant` / `tool`。**出现 `developer` 一律被拦**——实测与内容长度/措辞/位置/tools/思考强度全无关，五个模型一致。`developer` 是 OpenAI 新规范里 `system` 的替代角色，DSH 新版主提示词用的就是它。网关在内容归一化**之前**降级为 `system`，属协议转写，**不受 `CHANNEL_COMPAT` 控制**。
2. **内容指纹（`CHANNEL_COMPAT=1` 时处理）**：只看 `system` / `assistant` 消息。子规则 a 只看首行（`You are an AI agent powered by DeepSeek Harness.` 放首行被拦、挪到第 3 行或放进 user 消息就过）；子规则 b 看全文 100+ 字符跨句片段。处理方式是按 `CHANNEL_REWRITES` 全文替换特征串（内置 `deepseek harness → DSH`），首行仍命中的补一行中性占位语；未命中的请求体逐字节不变。替换词用 `DSH` 而非 `the harness`，避免模型把产品名误当成安装目录名去拼路径。被驳回后可用 `CHANNEL_DEEP_RETRY=1`（默认）自动换「句界重排」深度归一化再试一次。

两层都要保留：把 DSH 原始提示词改成 `system` 角色后仍被拦，说明首行规则独立存在。

**诊断工具不能改变被诊断对象的结构**：旧 `diag:channel` 把非 user 消息拍平成一条 `system`，正好把 `developer` 洗成 `system`，长期误报「整段通过」。现改为「角色层（零请求）→ 结构层（整份 payload 直连）→ 内容层（二分）」。复现用 `npm run replay:chat`，定位用 `npm run diag:channel`。

### 5.5 限流是 `账号 × 模型` 双维度

上游「使用量已超出频率限制」与 IP 无关（2026-11-18 受控实验坐实）：同一出口 IP 下，不同账号在同一模型各自限流且**重置时间不同**，第三个账号在该模型完全不限，而所有账号在别的模型都正常。每个 `(账号, 模型)` 桶有独立滚动窗口。

因此**「切换账号」不保证解锁**（新账号在该模型上可能也满），**换模型 / 换档位才立刻绕过**。报错里的重置时间随账号变，是判断桶归属的抓手。诊断脚本用极短 payload + `x-account` 头。

---

## 6. 模型目录与命名

### 6.1 目录取值链（`lib/catalog.mjs`）

早期版本只读本机 `product.json`，两个硬伤：客户端内置那份随安装包走、版本落后；账号级缓存 `acc-product-config-v3-*.json` 文件名带 pid+uuid，固定路径基本匹配不到。现在改为**上游接口优先**：

| 顺序 | 来源 | 何时用 |
|---|---|---|
| 1 | 各站点上游 `GET /v3/config` | 正常路径；每 `CATALOG_REFRESH_MIN` 分钟（默认 30）对齐一次 |
| 2 | `data/product-catalog.json`（intl 为 `product-catalog-intl.json`） | 上次成功结果，断网或启动瞬间先用 |
| 3 | 本机 `product.json` | 未登录、上游不可达时的兜底 |

三个必须记住的点：

- **UA 必须是 `WorkBuddy/<产品版本> CLI/<命令行版本>`**，网关从安装目录的 `cli/product.json`（`genieVersion`）与 `cli/package.json`（`version`）自动拼，可用 `WB_UPSTREAM_UA` 覆盖。缺 `CLI/` 段上游只下发 39 个模型（带上 60 个），格式错报 12403；版本号具体值上游不校验，只校验形状。UA 在进程启动时探测一次并固定。
- **上游与本地取并集，不是替换**。上游只列「该账号当前可售」的模型，`hunyuan-image-v3.0`、`kling-v3-t2v/i2v` 只有本地有；同 id 用上游字段，本地独有条目保留并标 `source`。非默认站点**不混入国内本地 product.json 模型**。
- **还有一层手工登记（`KNOWN_UNLISTED_MODELS`）**。`hy-image-3.5` 直调 200 正常出图（1024×1024 计 5.77 credit）；2026-11 时上游与本地配置都不列它，2026-12 起 intl 站点 `/v3/config` 已下发（带 `text-to-image` + `image-to-image`），cn 站点仍靠手工登记补缺。登记表优先级最低、只补缺，`source` 标「手工登记（上游未列出）」。新增条目前必须先用 `node tmp/probe-image-route.mjs <model>` 实测 200。

目录跟随当前账号站点：`ProductCatalog` 用 `store.current().site` 判站点，`#requestConfig(account)` 用 `account.baseUrl`，`candidates(store, siteId)` **限定同站点账号轮换**（国际账号失败绝不回退国内账号），缓存按站点隔离，`get()` / `#syncSite()` 检测漂移即时换缓存，`activate` 切账号后主动 `refresh({force:true})`。`catalogSource` / `meta()` 带 `site` 字段供排查「为什么看不到某模型」。刷新失败不清空目录，保留上一份可用结果并退避 5 分钟；`POST /api/catalog/refresh` 可立即生效，不用重启。

**模型选择与此解耦**：下游只传 `model`（id 或档位别名），provider 按该账号站点域名转发。列表是「可选提示」，不是调用路由的依据——即使列表没列出，手动指定对站点的 id 也能调通。

### 6.2 站点前缀与能力字段

`/v1/models` 合并所有已登录站点，id 形如 `intl/gpt-6.3-astra`、`cn/fast-model`，附 `site` / `base_model`；`?site=`、`?kind=` 可过滤。站点前缀解析在 `sites.mjs#parseModelRef`：**仅第一段命中站点 id 才拆**，避免误拆 `custom-local:qwen/...`。无前缀旧 id 仍兼容（当前站点优先，否则自动落到含该模型的站点）。`/api/models` 默认展示当前站点，`?site=cn|intl` 可按站点查看。

条目形状：`{ id, object, created, owned_by, kind, architecture{modality,input_modalities,output_modalities}, modalities{input,output} }`。`kind` 是网关自有扩展（`?kind=` 过滤与既有接入方依赖，**不能删**）；`architecture.*` 对齐 OpenRouter，`modalities.*` 对齐 models.dev / AI SDK，纯增量。判定函数 `modelModalities()` 在 `server.mjs` 里紧跟 `readModelCatalog`。

- **上游 `supportsImages` 不能用来判断视觉能力**：product.json 里 45 个文本模型全为 `true`，`disabledMultimodal` 也无区分度。照它输出会把 DeepSeek-V3.1 标成视觉模型，下游带图必失败 → 文本类一律只报 `text` 输入，宁可少报。
- 输入模态只由 tags 决定：图像类带 `image-to-image` / `image-edit`（即 `canEdit`）才加 `image`；视频类带 `image-to-video` 才加；其余只报 `text`。
- `created` = 目录 `fetchedAt`（本机目录回落到 `stats.startedAt`）折成 Unix 秒，不是模型上架时间，仅供排序 / 缓存键。
- 默认图像模型仍置顶，但要**复用目录里的同名条目**再拼列表（`imageById`），否则置顶会丢掉 `canEdit`。

### 6.3 分类判据、渠道后缀与档位别名

分类判据不是 `craft` 标签（那只是「客户端 Agent 下拉框里能选谁」），而是**有没有 `credits` 单价字段**：图像 / 视频按 tags，文本按有单价，无单价且非 `custom-local:*` 的归「内部辅助模型」。数量随上游账号目录变化，以 `GET /api/models` 的 `catalogSource` 为准。早期只收 `craft` 标签会漏掉 `deepseek-v4.1-flash` 等可直接调的模型。

**带后缀的 id 是早期部署渠道，不是新模型，且多数已失效**：`-volc` 火山引擎 / `-lkeap` LK 合作渠道 / `-taiji` 太极 / `-taco` 内部补全。上游不按「统一模型名 + 随机挑渠道」工作：网关把 `model` 原样透传，上游拿 id 查 `service info` 路由表，id 本身就是完整路由键；`channelOf()` 只给控制台加展示标注，不参与路由。裸名与带后缀名是并列的独立 id。2026-11-18 三账号实测这批渠道 id 多数已调不通（唯一存活 `deepseek-v3-2-volc`），它们仍在目录里只因为判据是「有没有单价」，与可用性无关——**目录里有的 ≠ 能调**。控制台已把这批历史渠道 id 折叠到独立区域。

**档位别名会解析成实际模型**：`fast-model` / `balanced-model` / `deep-model` / `auto` 由上游按配置解析，**同一时段稳定、跨时段会变**（实测 17 点档 `fast-model`→`glm-5.3-flash`、19 点档→`deepseek-v4.1-flash`；`balanced-model`/`deep-model`→`hy4`），不是逐请求随机，也与账号无关，带 `reasoning_effort=xhigh` 不改变解析。响应里的 `model` 字段永远是实际用的那个，想知道跑了谁看响应而不是看请求。

---

## 7. 签到与积分

### 7.1 上游接口与「以本地记录为准」

签到接口挂在**业务主机根路径**下，既没有 `/v2` 也没有 `/plugin` 前缀：

| 用途 | 请求 | 说明 |
|---|---|---|
| 查状态 | `POST {host}/billing/meter/checkin-status` | 活动季信息（`active` / `season` / `activity_name` 等） |
| 领取 | `POST {host}/billing/meter/daily-checkin` | `{code:0, data:{credit, streak_days, is_streak_day}}` |

鉴权与出图一致：`Authorization: Bearer <accessToken>` + `X-Domain`。主机统一取 `WB_BASE_URL`，账号自己的 `domain` 只作为请求头参与身份识别，便于整体指向桩服务。

**`checkin-status` 里的 `today_checked_in` 和 `streak_days` 不能当判断依据**：领取成功后立刻再查仍返回 `today_checked_in:false, streak_days:0`，那组字段统计的是另一套季节性活动。「今天是否已领」只靠两条：本地 `data/accounts.json` 的 `lastCheckinDate`（按 `Asia/Shanghai` 算日期），以及重复领取时上游 `400 · {code:10001, msg:"今天已签到，请明天再来"}`（网关翻译成 `already:true`，不算失败）。

### 7.2 自动签到（`lib/auto-checkin.mjs`）

设置落 `data/auto-checkin.json`（enabled/time + 运行历史），`.env` 的 `AUTO_CHECKIN_*` 只是该文件不存在时的默认值，控制台保存后以文件为准。

调度只有一个入口 `tick()`：未启用 / 无可用账号 / 今日已签 / 未到点 / 次数用完 / 重试等待逐层短路，否则领取今天未签的账号。启动补签 = `tick('startup')`，**不受 retryMin 限制**（进程可能死在领取途中）；保存配置 = `tick('config')`，会先重置 attempts 与 lastAttemptAt。

- 时间固定 `Asia/Shanghai`（与 `store.todayStr()` 一致）；**每 30s 轮询而非长定时器**，机器休眠、改系统时间、容器暂停后醒来仍能补。
- 失败重试默认 15 分钟、每天最多 5 次；单个账号失败不影响其他账号；领取成功后自动作废积分缓存。
- 新增账号当天没签的，下一轮轮询一并补上。

### 7.3 余额与到期明细（`lib/credits.mjs`）

| 账号类型 | 接口 | 字段 |
|---|---|---|
| 个人 | `POST /billing/meter/get-user-resource-summary` | `Packages[]` 的 `CycleTotalCapacity` / `CycleRemainCapacity` / `CycleUsedCapacity` |
| 企业（有 `enterpriseId`） | `POST /billing/meter/get-enterprise-user-usage` + 头 `X-Enterprise-Id` | `limit_num` / `used_num`；`limit_num=-1` 表示不限量 |

两个实现要点：① **容量字段是字符串**，直接相加会变成拼接（`"3611"+"500"` → `"3611500"`），必须先 `Number()`，非有限数/负数按 0 处理；② 默认 60s 缓存（`CREDITS_TTL_SEC`），控制台每 5 秒刷新状态，不缓存就会变成每 5 秒打一次上游，失败结果只缓存 15 秒。

到期明细按资源包逐笔展示（签到一次一个包、30 天后过期）：

| 项 | 说明 |
|---|---|
| 明细接口 | `get-user-resource-free-packages` 与 `-paid-packages`，body `{PageNumber,PageSize,PackageCodes[],Status:[0,3]}`；free 额外带当天的 `SlicePeriodStartTime/EndTime` |
| `PackageCodes` 必填 | 空数组返回 `10001 ... PackageCodes required`；正常取 summary 的 `Packages[].PackageCode`，`KNOWN_PACKAGE_CODES` 只在 summary 失败时兜底 |
| 到期字段 | `DeductionEndTime`（毫秒）是客户端展示的「到期时间」；`CycleEndTime` 只是周期刷新点 |
| 已用/剩余 | 优先 `CycleCapacityRemainPrecise` / `CycleCapacitySizePrecise`，整数版会丢小数 |
| 来源 | `AccountAttributes[]` 的 `grantReason`，没有则退 `grantSource` / 包名 |
| 缓存 | `CREDITS_EXPIRY_TTL_SEC`（默认 300s）+ 页面侧 60s 节流；后台巡检 `CREDITS_EXPIRY_CHECK_MIN` 只在集合变化时打一条 warn |

`lib/billing.mjs` 的 `post()` 已支持自定义 `body`，**其内部响应变量叫 `payload`，不要改回 `body`**（会遮蔽形参触发 TDZ）。只统计 `left > 0` 且未过期的包；套餐基础积分的 `DeductionEndTime` 可能远在数年后，不会被 N 天窗口命中。

### 7.4 「累计 credit」是进程内自报值

控制台的累计 credit **不是账单真值**：图片来源响应的 `usage.credit`、文本来源 SSE 的 usage；视频是异步任务，`usage.credit` **只出现在 `/v2/videos/tasks` 的查询结果**，必须在任务 completed 时按 taskId 去重后累加——漏这一步会出现「跑了 5 个视频、累计 credit 仍为 0」。核对真账看 billing summary 的 `used`。

---

## 8. 临时文件上传（`lib/uploads.mjs`）

### 8.1 uguu.se 的事实约束

`POST /upload?output=json`、字段 `files[]`、单文件 ≤128 MiB、保留 **3 小时**、**无删除接口**、**响应不含过期时间**、也没有查询接口；HEAD 可校验存活（404/410 失效）。偶发 `500 Failed to move file to destination` 且会连续命中，偶尔返回 `dupe:true`（同内容已存在，实际到期可能早于本记录）。

因此**过期只能记账**：`expiresAt = 上传时刻 + UGUU_TTL_MIN`（默认 180）；读列表 / 上传前 purge + 每 60s 巡检。记录只存内存，**重启即清空**。删除只删本地记录，远端文件自然过期；**上传即公开**，敏感文件不能传。

### 8.2 内容是主键

三表同增同删，删除只走 `drop(id)`：

| 表 | 键 → 值 | 用途 |
|---|---|---|
| `byId` | 记录 id → 记录 | 列表、按 id 查询、删除 |
| `bySha256` | SHA-256 → 记录 id | 上传去重的主索引 |
| `byMd5` | MD5 → 记录 id | 兼容只算 MD5 的客户端 |

单条记录：`{ id, sha256, md5, url, name, storedName, size, mimetype, uploadedAt, expiresAt, hits, lastAccessAt, accessSeq }`。

**hash 格式必须严格**：`sha256:` 配 64 位、`md5:` 配 32 位、裸 hex 按长度推断，否则 400。曾经用 `[0-9a-f]+` 导致 `sha256:abc` 被当成 miss；前端 `parseHashInput` 用同规则预校验，不浪费往返。

**命中四条件**（四条都满足才算命中），未命中时 `reason` 分别对应：

1. hash 在库（按 MD5 查走 `byMd5`，仅作兼容）→ `miss`
2. 记录未过期，过期顺手删掉 → `expired`
3. `record.size === 本次大小`，否则按碰撞处理 → `collision`
4. 剩余有效期 ≥ `UPLOAD_REUSE_MIN_SEC`（默认 60 秒）→ `expiring`（仍返回旧地址，但 `hit:false`）

**去重两层**：`cacheSource:"memory"`（内存命中）与 `"request"`（同请求内重复），前端分开计「命中缓存 N / 同内容复用 N」。

**淘汰策略**：`UPLOAD_MAX_RECORDS` 满了先清过期，再按 LRU 淘汰。排序键是单调递增的 `accessSeq`，**不要用 `lastAccessAt`**——同毫秒内连续操作时间戳会打平，排序退化成插入顺序。每次命中 `hits++` 并刷新 `lastAccessAt` / `accessSeq`。该配置有 `Math.max(10,…)` 下限，测 LRU 要造 11 条。

**哈希碰撞**（同 sha 异 size）：不返回旧地址避免内容错配；旧记录保留在列表（URL 仍可用），哈希索引让给新记录；`cache.collisions++` 并打 warn。HTTP 层无法伪造，只由单元测试覆盖。

### 8.3 失败与部分成功

`5xx` 与网络/超时最多试 **3 次**（退避 800ms → 1600ms），`4xx`（含 413）一次即返回；失败归一成 `502 upstream_error`，`code` 保留上游原值。一次传多个文件时若若干命中缓存、其余上游失败，仍返回 `200` + `partial:true`，把已有地址交出来，只在 `errors[]` 说明哪几个没成。

`UPLOAD_MAX_MB` 是**整次请求**上限（默认 64），不是单文件；网关要先把 multipart 整体读进内存再转发，xhr 上传带进度。前端 20s 轮询 + 每秒本地倒计时，到点立即重拉（服务端已清理 → 列表不出现过期地址），列表签名不变不重绘。

### 8.4 配置项

```ini
UGUU_API_URL=https://uguu.se/upload   # 换同构服务时才需要改
UGUU_TTL_MIN=180                      # 记账用的保留时长（分钟）
UPLOAD_MAX_MB=64                      # 单次上传总量上限（整次请求）
UPLOAD_MAX_FILES=10
UPLOAD_MAX_RECORDS=200                # 内存记录上限，超出按 LRU 淘汰
UPLOAD_REUSE_MIN_SEC=60               # 命中缓存要求的最小剩余有效期；0=未过期就复用
UPLOAD_REFRESH_SEC=20                 # 控制台列表自动刷新间隔
UGUU_TIMEOUT_MS=120000
```

注意配置项名是 **`UPLOAD_REUSE_MIN_SEC`**（不是 `UGUU_REUSE_MIN_SEC`）。Node 的 `fetch` 不读 `http_proxy`，必须走代理的网络里上传会返回 `无法连接 uguu（ENOTFOUND/ECONNREFUSED）`；curl 能通不代表网关能通。验证桩可用 `tmp/stub-uguu.mjs`。

---

## 9. 控制台与可观测

- 控制台是 `web/index.html` 单文件，服务端把 `__WB_VERSION__` 注入页面并与自身版本比对，不一致时顶部出红条提示重启（Node 不会热加载）。
- 「API 接入」弹窗数据源 `buildApiConfig()`（`GET /api/api-config`）。上传端点单独放在返回值的 `upload` 块（`basePath` / `limits` / `endpoints` / `curl` / `notes`），因为上传挂在 `/api` 而不是 `/v1`，混进主表会让人误拼到 `base_url` 后面。**弹窗里的 notes 是原始 HTML 注入**，可用 `<span class="mono">` 与 `<b>`；写成 Markdown 的 `**粗体**` 或反引号会原样显示。
- 日志三通道：文件 `logs/gateway-YYYY-MM-DD.log`（全量，与级别过滤无关）、进程 stdout（`WB_LOG_LEVEL` 控制）、控制台 SSE（最近 300 条）。详见 [OPERATIONS.md](OPERATIONS.md)。
