# wb-gateway API 说明

> 适用版本 **2.7.0**。本文档以 `server.mjs` 的实现为准，端点、字段、状态码均可在代码中逐条核对。
> 与本文件冲突时，**以代码为准**；发现文档滞后请同步修改 `docs/API.md`。
>
> 相关文档：安装与快速上手见 [../README.md](../README.md)；内部实现见 [ARCHITECTURE.md](ARCHITECTURE.md)；部署运维与排障见 [OPERATIONS.md](OPERATIONS.md)。

wb-gateway 把 WorkBuddy 客户端的三条能力（图像 / 视频 / 文本）包装成单进程网关，同时提供：

| 面 | 路径前缀 | 协议 | 典型调用方 |
|---|---|---|---|
| OpenAI 兼容 API | `/v1/*` | JSON / SSE | Cherry Studio、dsh-imagegen、任意 OpenAI SDK |
| MCP | `/mcp` | JSON-RPC 2.0 over HTTP | Claude Desktop、MCP 客户端（也可用 `mcp-server.mjs` 走 stdio） |
| 临时文件上传 | `/api/uploads*` | multipart / JSON | 控制台、脚本 |
| 控制台与管理 API | `/api/*` | JSON | 内置网页控制台 |

---

## 目录

- [1. 概览](#1-概览)
- [2. 图像](#2-图像)
- [3. 视频](#3-视频)
- [4. 文本](#4-文本)
- [5. 模型](#5-模型)
- [6. MCP](#6-mcp)
- [7. 文件上传](#7-文件上传)
- [8. 控制台管理 API](#8-控制台管理-api)
- [9. 状态码与错误码](#9-状态码与错误码)
- [10. 端点速查表](#10-端点速查表)

---

## 1. 概览

### 1.1 服务地址

```
http://127.0.0.1:8787          # 默认监听（API_HOST / API_PORT 可改）
```

三个容易混淆的"基址"：

| 名称 | 值 | 用途 |
|---|---|---|
| `base` | `http://127.0.0.1:8787` | 根路径，`/api/*`、`/mcp`、控制台都挂在这里 |
| `base_url` | `http://127.0.0.1:8787/v1` | **填给 OpenAI SDK / 客户端**。SDK 会在后面自己拼 `/images/generations`、`/chat/completions` |
| `apiBase` | 同 `base_url` | `GET /api/api-config` 里返回的字段名 |

> 上传接口**不在** `/v1` 下。把 `/api/uploads` 拼到 `base_url` 后面会得到 `/v1/api/uploads`，返回 404。

### 1.2 鉴权

两种凭据，效果等价：

```http
Authorization: Bearer <GATEWAY_API_KEY>   # 脚本、SDK、curl
Cookie: wbimg_session=<sha256(key)[:32]>  # 仅 /api/*，供网页控制台使用
```

规则细节：

- `GATEWAY_API_KEY` 为空时**不做任何校验**，任何能连上端口的进程都能调用 —— 只适合纯本机临时使用。
- 网页控制台通过 `POST /api/login` 换取 `wbimg_session` Cookie（HttpOnly、SameSite=Lax、7 天有效）。
- `/healthz` 与 `/api/login`、`/api/logout` 不需要鉴权。
- `/v1/*` 与 `/mcp` **只认** `Authorization` 头，不接受 Cookie。

### 1.3 账号选择

网关可挂多个 WorkBuddy 账号，默认用"当前"账号。要指定别的：

```http
X-Account: <账号名或 id>
```

- 账号名是中文时必须百分号编码，网关会先按原值、再按解码值各匹配一次。
- 账号不存在返回 `404`。
- 单账号部署时可以完全忽略这个头。

### 1.4 错误格式

所有错误（`/v1` 与 `/api` 一致）返回同一种结构：

```json
{
  "error": {
    "message": "模型 xxx 不在白名单内，可用：hy-image-3.5",
    "type": "invalid_request_error",
    "code": "NO_ACCOUNT",
    "upstream_code": 11128,
    "taskId": "v_task_xxx",
    "relogin": true
  }
}
```

| 字段 | 必出现 | 说明 |
|---|---|---|
| `message` | 是 | 可直接展示给用户的中文说明 |
| `type` | 是 | `auth_error`（401）/ `invalid_request_error`（400、413）/ `upstream_error`（其余 4xx、5xx） |
| `code` | 否 | 网关自定义码，如 `NO_ACCOUNT`、`AUTH_EXPIRED`、`TIMEOUT`、`CHANNEL_BLOCKED` |
| `upstream_code` | 否 | 上游业务码（如 `11128`、`14401`），排查时最有价值 |
| `taskId` | 否 | 视频类错误会带上，便于事后查询 |
| `relogin` | 否 | `true` 表示需要重新导入登录态 |

### 1.5 通用约定

- **CORS**：`OPTIONS` 一律返回 `204` 并带 `Access-Control-Allow-Origin: *`；`/v1/*` 的成功响应也带该头，浏览器端可直接调用。
- **时间单位**：接口里的 `created` 是 **秒**级 Unix 时间戳；`uploadedAt` / `expiresAt` / `at` 是 **毫秒**。
- **金额单位**：`credit` / `credits` 一律为数值（浮点），网关侧的汇总值保留两位小数；原始值以上游返回为准。
- **流式**：只有 `/v1/chat/completions`（`stream:true`）和 `/api/logs/stream` 返回 `text/event-stream`。

---

## 2. 图像

> 本节参数均按 WorkBuddy 登录态上游（`/v2/images/generations`、`/v2/images/edits`）的真实 Go struct 字段核对过。
> 可运行的逐参数示例与自检脚本见 [`scripts/example-image-ext.mjs`](../scripts/example-image-ext.mjs)
> （`node scripts/example-image-ext.mjs [用例名...]`）。

### 2.1 生成图像

```http
POST /v1/images/generations
Content-Type: application/json
Authorization: Bearer <key>
```

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `prompt` | string | 是 | 提示词，空则 `400`；`messages` 不能用于本接口 |
| `model` | string | 否 | 缺省用 `DEFAULT_IMAGE_MODEL`；受 `ALLOWED_MODELS` 白名单约束 |
| `n` | number | 否 | 生成张数 |
| `size` | string | 否 | `1024x1024` 这类像素尺寸，**优先级高于 `aspect_ratio`** |
| `aspect_ratio` | string | 否 | `3:4` / `16:9` / `9x16` / `3/4` 均可，网关换算成合法像素尺寸 |
| `quality` | string | 否 | 透传上游 |
| `style` | string | 否 | 透传上游 |
| `background` | string | 否 | 透传上游（**不产生透明底**，见 2.5） |
| `footnote` | string | 否 | 图片右下角自定义水印，上游限 16 个 Unicode 字符 |
| `revise` | bool | 否 | 是否让上游改写提示词；网关转 `{value:<bool>}` |
| `use_search_tool` | bool | 否 | 外部搜索增强开关；网关转 `{value:<bool>}` |
| `user` | string | 否 | 终端用户标识，透传上游 |
| `resolution` | string | 否 | 写入 `extra_parameters.resolution`；当前 `hy-image-3.5` 支持列表为空，传了会 `400` |
| `extra_parameters` | object | 否 | 仅识别 `aspect_ratio` / `resolution` 两个子字段；同 `resolution` 注意事项 |

响应：

```json
{
  "created": 1794046970,
  "data": [
    { "b64_json": "iVBORw0KGgo..." }
  ],
  "usage": { "credit": 8.57 },
  "request_id": "req_xxx",
  "warnings": ["aspect_ratio=7:3 超出上游可表达范围，实际按 1024x432 出图"]
}
```

`data[]` 的每一项**要么** `b64_json` **要么** `url`，取决于实际模型返回什么。`usage` / `request_id` / `warnings` 都是可选字段，只在有值时才出现。

```bash
curl http://127.0.0.1:8787/v1/images/generations \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer sk-local-dev" \
  -d '{
    "model": "intl/hy-image-3.5",
    "prompt": "一只戴红围巾的橘猫，简洁背景",
    "size": "512x512",
    "footnote": "WB-TEST",
    "revise": true,
    "use_search_tool": false,
    "user": "demo-user"
  }'
```

### 2.2 改图 / 图像编辑

```http
POST /v1/images/edits
Content-Type: multipart/form-data   # 或 application/json
```

同时支持两种请求体：

- **multipart**：适合直接传本地文件；文本字段与文件字段混在同一个表单里，文本项按字段名直接写进请求体（不是 JSON 字符串）。
- **JSON**：适合传 data URI / 公网 URL 参考图，以及 2.3 节的 `messages` 多轮编辑。

| 字段 | 类型 | 说明 |
|---|---|---|
| `prompt` | string | 编辑指令；多轮 `messages` 模式下可省略 |
| `model` | string | 缺省用 `DEFAULT_IMAGE_MODEL`；需要支持 `image-to-image` 的模型 |
| `size` / `aspect_ratio` / `quality` / `style` / `background` / `footnote` / `revise` / `use_search_tool` / `user` / `resolution` / `extra_parameters` | 同上 | 同 2.1 |
| `image`、`image2`… | multipart file | **字段名以 `image` 开头都会被收进 `images[]`**，转成 data URI 后交上游；可传多张；上游类型为 `[]string`，单图同样以数组发送 |
| `images` | JSON array[string] | 同上，JSON 模式下的参考图 data URI / 公网 URL 数组 |
| `image_url` | array[string] / string | 参考图 URL 数组（data URI 或公网 http(s) 直链）；与 `images` 可同时使用。**注意：MCP 工具 `edit_image` 的 `image_url` 是单张源图地址，语义不同** |
| `mask` | string / multipart file | 蒙版图；multipart 文件字段 `mask` 会自动转 data URI；文本值可传 data URI 或公网 URL |
| `seed` | int | 随机种子，范围 `0～2147483647`（上游 `int32`），越界返回 `400` |
| `input_fidelity` | string | 输入保真度，透传上游 |
| `messages` | array[object] | 多轮编辑消息，见 2.3；**仅 JSON 模式、仅 cn 站点账号** |

multipart 单图改图（含扩展参数）：

```bash
curl http://127.0.0.1:8787/v1/images/edits \
  -H "Authorization: Bearer sk-local-dev" \
  -F "prompt=把图中主体改成一只红苹果" \
  -F "image=@./input.png" \
  -F "model=intl/hy-image-3.5" \
  -F "seed=42" \
  -F "footnote=EDIT-42" \
  -F "input_fidelity=high"
```

JSON 参考图改图：

```bash
curl http://127.0.0.1:8787/v1/images/edits \
  -H "Authorization: Bearer sk-local-dev" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "intl/hy-image-3.5",
    "prompt": "把图中主体改成一只蓝杯子",
    "image_url": ["data:image/png;base64,..."],
    "size": "512x512",
    "seed": 7
  }'
```

### 2.3 多轮编辑（`messages` + `assembled_history`）

WorkBuddy 上游的 `/v2/images/edits` 在 `stream=true` 时支持 Chat/Messages 多轮协议。网关**在内部消费 SSE 并以标准 JSON 返回**，下游无需解析事件流：

- 必须用 `model:"cn/<模型>"` 或 `X-Account` 指定 **cn 站点账号**；国际版 `maas` 后端返回 `11103 stream=true is not supported by backend [maas]`。
- 请求一旦带非空 `messages`，网关自动向上游设置 `stream:true`，不要再传 `prompt` / `images`；参考图写在 `messages[].content` 的 `image_url` 项里。
- `messages[]` 结构：`{role, content:[{type:"text",text}|{type:"image_url",image_url:{url}}], reasoning?, tool_calls?, tool_call_id?}`。
- 响应额外带 `assembled_history`（数组，3 条典型消息）、`upstream_model`（当前为 `HY-Image-3.5-Preview-4090-Tob-v1.1`）、`upstream_round`、`data[].{url,width,height}`，`usage` 为上游 token 统计（`prompt_tokens`/`completion_tokens`/`total_tokens`），**此路径不返回 `usage.credit`**。
- 上游偶发返回 `cos-internal` 内网 COS 地址，网关会自动替换为同 bucket 的公网 `cos.<region>.myqcloud.com` 签名地址（含 `assembled_history` 内的图片 URL），下游可直接下载或直接回灌。

**第 1 轮**：

```bash
curl http://127.0.0.1:8787/v1/images/edits \
  -H "Authorization: Bearer sk-local-dev" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "cn/hy-image-3.5",
    "size": "512x512",
    "messages": [{
      "role": "user",
      "content": [
        { "type": "image_url", "image_url": { "url": "data:image/png;base64,..." } },
        { "type": "text", "text": "画一只红苹果" }
      ]
    }]
  }'
```

响应（节选）：

```json
{
  "created": 1797961809,
  "data": [{ "url": "http://hunyuan-image-result-tob-...cos.ap-guangzhou.myqcloud.com/...", "width": 512, "height": 512 }],
  "usage": { "prompt_tokens": 340, "completion_tokens": 757, "total_tokens": 1097 },
  "request_id": "7b103cd10efa258d063953e9438e09d3",
  "upstream_model": "HY-Image-3.5-Preview-4090-Tob-v1.1",
  "upstream_round": 0,
  "assembled_history": [ { "role": "assistant", "reasoning": "...", "tool_calls": [...] }, ... ]
}
```

**第 2 轮**：把「原始 messages + 上一轮 `assembled_history` + 新的 user 消息」按时间顺序拼好再发一次：

```json
{
  "model": "cn/hy-image-3.5",
  "size": "512x512",
  "messages": [
    { "role": "user", "content": [ { "type": "text", "text": "画一只红苹果" } ] },
    "...上一轮 assembled_history 原样展开（3 条）...",
    { "role": "user", "content": [ { "type": "text", "text": "把苹果换成梨" } ] }
  ]
}
```

> 多轮上下文必须回灌 `assembled_history`（含 `reasoning`、`tool_calls`、`tool_call_id`、`is_generate`），只把上一轮最终图片当新参考图发会丢失多轮编辑上下文。

### 2.4 尺寸与比例规则

上游图像接口只认 `size`，没有"比例"概念。网关的处理顺序：

1. `size` 显式给出 → **直接用**，即使同时传了 `aspect_ratio`（此时若两者不一致会附一条 `warnings`）。
2. 否则用 `aspect_ratio` 查预设表：

   | 比例 | 尺寸 |
   |---|---|
   | `1:1` | 1024x1024 |
   | `3:4` | 768x1024 |
   | `4:3` | 1024x768 |
   | `9:16` | 720x1280 |
   | `16:9` | 1280x720 |

3. 表外比例按约束现算：宽高均落在 `[512, 2048]`、面积不超过 `1024×1024`、边长按 16 对齐。比例误差超过 2% 时返回 `warnings` 说明实际尺寸。

> 都不给就完全不带 `size`，由上游取默认值。`extra_parameters.aspect_ratio` / `resolution` 是上游原生字段，当前 `hy-image-3.5` 路由的支持列表为空，请使用 `size` / `aspect_ratio`。

### 2.5 能力边界（Hy Image 3.5 文章功能对照）

| 公众号文章所述能力 | 本网关（WorkBuddy 登录态） | 说明 |
|---|---|---|
| 文生图 | ✅ | `/v1/images/generations` |
| 图生图 / 多轮编辑 | ✅ | `/v1/images/edits` 单轮；`messages` + `assembled_history` 多轮（cn 站点，走 3.5-Preview 后端） |
| 视觉指代（框选/涂鸦/箭头改图） | ⚠️ 间接 | 上游 `single_local_edit` 不需要坐标/蒙版，模型结合图文定位；`mask` 字段已透传，实测可接收，但无坐标/标注图专用协议 |
| 透明图 / Alpha 通道、抠图 | ❌ | `generation_mode:"transparent_normal"` / `"transparent_local_edit"` 不在 WorkBuddy 上游 struct 中；`hunyuan-image-alpha(-edit)` 及 `background:"transparent"` 实测均只返回 RGB 白底 PNG |
| 组图（统一风格一次一套） | ❌ | `generation_mode:"multi"` / `allow_auto_multi` 不在上游 struct 中；实测始终返回 1 张 |
| 深度图 / 法线图、2.5D 互动 | ❌ | 腾讯云 TokenHub 官方 API 亦无对应生成参数，属 Agent 多步拆解与前端渲染 |

如需透明图与组图，必须改用腾讯云 TokenHub 官方接口（`https://tokenhub.tencentmaas.com/v1/wand/hunyuan-image/generation`，`model:"hy-image-v3.5"`，需独立的 `TOKENHUB_API_KEY`，WorkBuddy 登录态不能用于该接口）。

### 2.6 常见错误

| 状态 | type | 原因 |
|---|---|---|
| 400 | `invalid_request_error` | `prompt` 为空；`model` 不在 `ALLOWED_MODELS` 白名单；`seed` 越界；`messages` 用于 `/v1/images/generations` |
| 400 | `invalid_request_error` | `upstream_code:11103` + `stream=true is not supported by backend [maas]`：多轮编辑需切 cn 站点账号 |
| 400 | `invalid_request_error` | `upstream_code:14401` + `not in supported list: []`：`extra_parameters` 传入当前模型不支持的项 |
| 401 | `auth_error` | 未带密钥 / 密钥错误；或 `code:"NO_ACCOUNT"` 表示还没导入账号 |
| 401 | `auth_error` | `code:"AUTH_EXPIRED"` + `relogin:true`，登录态失效需重新导入 |
| 502 | `upstream_error` | 上游拒绝；看 `upstream_code` 定位 |

---

## 3. 视频

视频是**异步任务**：提交拿 `task_id`，再轮询取地址。网关默认帮你等到成片，也可以立刻返回。

### 3.1 提交任务

```http
POST /v1/videos/generations
Content-Type: application/json
```

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `prompt` | string | 是 | 提示词 |
| `model` | string | 否 | 缺省用 `DEFAULT_VIDEO_MODEL`（再退回本机产品配置的默认视频模型） |
| `seconds` | number | 否 | 时长（秒） |
| `resolution` | string | 否 | 如 `720P` |
| `aspect_ratio` | string | 否 | 透传上游 |
| `negative_prompt` | string | 否 | 反向提示词 |
| `enable_audio` | bool | 否 | 是否生成音轨 |
| `image` / `image_url` | string | 否 | 首帧图（data URI 或 http URL） |
| `last_image` / `last_image_url` | string | 否 | 尾帧图 |
| `wait` | bool | 否 | **默认 `true`**：等到成片再返回。`false` 立刻返回 `task_id` |

也可以用查询参数关掉等待：`?wait=0` 或 `?wait=false`。

**等待模式**（默认）响应 `status:"completed"`：

```json
{
  "id": "task_abc123",
  "object": "video",
  "status": "completed",
  "created": 1794046970,
  "model": "kling-video-v3",
  "seconds": 3,
  "resolution": "720P",
  "data": [{ "url": "https://.../out.mp4" }],
  "usage": { "credit": 77.14 },
  "request_id": "req_xxx"
}
```

**非等待模式** 响应 `status:"queued"`，没有 `data` 字段：

```json
{ "id": "task_abc123", "object": "video", "status": "queued", "created": 1794046970, "model": "kling-video-v3" }
```

等待上限由 `VIDEO_TIMEOUT_MS`（默认 10 分钟）控制。**超时返回 504，但任务在上游不会丢**，记下 `taskId` 继续轮询即可。

### 3.2 查询任务

```http
GET /v1/videos/{task_id}
Authorization: Bearer <key>
```

响应与"等待模式"同构：`status` 为 `queued` / `running` / `completed` / `failed`；`completed` 时带 `data[].url` 与 `usage.credit`。

> 查询结果里上游不一定回 `model`，所以 `model` 是**有则返回**。别把它当作"实际使用的模型"的权威来源。

### 3.3 查询任务（POST 写法）

```http
POST /v1/videos/tasks
Content-Type: application/json

{ "task_id": "task_abc123" }
```

`task_id` 也可以写成 `id`。响应与 `GET /v1/videos/{id}` 完全一致，两种写法等价。

### 3.4 计费提醒

视频比图像贵一个数量级（实测 `kling-video-v3` / 720P / 3 秒约 **77 credit**）。`usage.credit` **只出现在查询结果里**，提交响应没有——要记账必须等任务 `completed` 后按 `taskId` 去重累加。

---

## 4. 文本

### 4.1 对话补全

```http
POST /v1/chat/completions
Content-Type: application/json
```

请求体基本原样转发给上游，网关只做两件事：**强制上游走流式**、**非流式时把 SSE 拼成完整响应**。

| 字段 | 类型 | 说明 |
|---|---|---|
| `model` | string | 可用档位别名 `fast-model` / `balanced-model` / `deep-model` / `auto`（上游动态解析，以响应 `model` 字段为准），也可填不带渠道后缀的具体 id。**网关原样透传，上游按 id 查固定路由表，不做随机分配渠道**；带 `-volc` / `-lkeap` / `-taiji` / `-taco` 后缀的历史渠道 id 多数已失效（实测见 [ARCHITECTURE.md 6.3](ARCHITECTURE.md)），不建议用 |
| `messages` | array | OpenAI 格式。角色只允许 `system` / `user` / `assistant` / `tool`（`developer` 会被自动降级，见 4.2） |
| `stream` | bool | `true` 时原样转发上游 SSE；缺省或 `false` 时网关拼装后一次性返回 |
| 其余字段 | — | 透传（`temperature`、`max_tokens`、`tools` 等） |

**非流式响应**（标准 OpenAI 结构）：

```json
{
  "id": "chatcmpl-xxx",
  "object": "chat.completion",
  "created": 1794046970,
  "model": "hy-chat-xxx",
  "choices": [{ "index": 0, "message": { "role": "assistant", "content": "你好" }, "finish_reason": "stop" }],
  "usage": { "prompt_tokens": 8, "completion_tokens": 3, "total_tokens": 11 }
}
```

**流式响应**：`Content-Type: text/event-stream`，逐块转发 `data: {...}`，以 `data: [DONE]` 结束。

```bash
curl -N http://127.0.0.1:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer sk-local-dev" \
  -d '{"model":"fast-model","messages":[{"role":"user","content":"你好"}],"stream":true}'
```

### 4.2 渠道校验（11128）与自动重试

上游有一条内容/角色白名单校验，命中时返回 `code:11128`（`CHANNEL_BLOCKED`）。网关的应对分两层：

1. **角色降级**（始终生效）：`developer` 角色自动改写成 `system`。属协议转写，不受开关控制。
2. **内容归一化**（`CHANNEL_COMPAT=1`，默认开）：首行固定句式替换为中性占位语、已知片段按 `CHANNEL_REWRITES` 替换。若仍被驳回且 `CHANNEL_DEEP_RETRY` 未关，会再做一次"句界重排"深度归一化重试。

触发深度重试时，响应头会带：

```http
X-Channel-Retry: deep
```

> 排查渠道问题时优先用 `npm run diag:channel`（分层诊断）与 `npm run replay:chat`（逐字节直连上游复现），不要凭猜测改提示词。

---

## 5. 模型

### 5.1 列出模型（OpenAI 兼容）

```http
GET /v1/models
GET /v1/models?kind=image|video|chat
GET /v1/models?site=cn|intl        # 可选：只看某个站点
```

```json
{
  "object": "list",
  "data": [
    {
      "id": "cn/hunyuan-image-alpha-edit",
      "object": "model",
      "created": 1794046970,
      "owned_by": "workbuddy",
      "kind": "image",
      "site": "cn",
      "base_model": "hunyuan-image-alpha-edit",
      "architecture": {
        "modality": "text+image->image",
        "input_modalities": ["text", "image"],
        "output_modalities": ["image"]
      },
      "modalities": { "input": ["text", "image"], "output": ["image"] }
    },
    {
      "id": "intl/gpt-6.3-astra",
      "object": "model",
      "created": 1794046970,
      "owned_by": "workbuddy",
      "kind": "chat",
      "site": "intl",
      "base_model": "gpt-6.3-astra",
      "architecture": { "modality": "text->text", "input_modalities": ["text"], "output_modalities": ["text"] },
      "modalities": { "input": ["text"], "output": ["text"] },
      "tier": {
        "paid_only": true,
        "label": "Pro Only",
        "hint": "模型仅面向 Pro 用户开放。",
        "required_user_type": "standard"
      }
    },
    {
      "id": "cn/fast-model",
      "object": "model",
      "created": 1794046970,
      "owned_by": "workbuddy",
      "kind": "chat",
      "site": "cn",
      "base_model": "fast-model",
      "architecture": { "modality": "text->text", "input_modalities": ["text"], "output_modalities": ["text"] },
      "modalities": { "input": ["text"], "output": ["text"] }
    }
  ]
}
```

**能力字段怎么读**（2.5.14 起）：

| 字段 | 归属 | 用途 |
|---|---|---|
| `kind` | 网关自有扩展 | `image` / `video` / `chat`，`?kind=` 过滤与既有接入方都按它判断 |
| `site` | 网关自有扩展 | 模型所属账号体系：`cn` = 国内版（workbuddy.cn） / `intl` = 国际版（workbuddy.ai） |
| `base_model` | 网关自有扩展 | 剥离站点前缀后真正发给上游的模型 id（下游请求用完整 `id` 即可） |
| `architecture.modality` / `input_modalities` / `output_modalities` | OpenRouter 约定 | 聚合类客户端的能力探测 |
| `modalities.input` / `output` | models.dev / AI SDK 约定 | 同上，与 `architecture` 取值一致 |
| `tier` | 网关自有扩展 | **仅付费专属模型携带**：`{ paid_only:true, label, hint, required_user_type }`，来自上游 `modelTiers` 的 paywall 档位；普通模型无此字段 |

OpenAI 的 Model 对象只有 `id`/`object`/`created`/`owned_by`，**规范本身不携带模态信息**；`kind` 是网关的扩展字段，为了不破坏已接入的下游而保留。三组字段说的是同一件事，取任意一组即可，都不认时按 `kind` 兜底。

**权限标注**：目录列出某模型只代表"认识这个 id"，不代表当前账号有权限调用。`tier.paid_only=true` 的模型来自上游 `modelTiers` 的 paywall 分层，**只有付费账号能调用**，免费账号调用会返回 400 `model [x] is not allowed for user type [personal_free_user]`。控制台模型弹窗对这类模型显示 `Pro Only` 标记。标注数据跟随上游目录刷新（缓存在 `data/product-catalog-intl.json` 等文件的 `modelTiers` 字段），上游未下发时降级为"不标注"。额度是否够、模型是否在目录里、账号是否有权限是三件独立的事。

输入模态的判定只复用目录里已有的标签，不额外探测：图像模型带 `image-to-image` / `image-edit` 标签（即 `canEdit`）才声明 `image` 输入，视频模型带 `image-to-video` 才声明，文本模型**一律**只报 `text`。最后这条是有意为之——上游 `product.json` 给全部 45 个文本模型都写了 `supportsImages: true`，那是协议级标记而非真实能力，照它输出会把 DeepSeek-V3.1 这类纯文本模型标成视觉模型，下游带图请求会直接失败。总体原则是宁可少报能力，也不让客户端误判输入类型。`created` 取目录拉取时刻（本机目录回落到进程启动时刻），仅供排序 / 缓存键使用，不是模型上架时间。

`kind` 缺省为 `all`。**列表合并所有已登录站点的模型**（有 cn 账号也列 `cn/...`，有 intl 账号也列 `intl/...`），下游一次配置即可同时看到并使用两套账号体系的模型，不必在网关里切换当前账号来刷新列表。每个站点内仍按 id 取**并集**：上游 `GET /v3/config` 目录、默认站点本机 `product.json`、`KNOWN_UNLISTED_MODELS` 手工登记表；非默认站点不再把国内本地配置混进来（国际版只列上游 workbuddy.ai 实际下发的模型）。

`KNOWN_UNLISTED_MODELS` 收录的是**服务端已开通但两处目录都不列**的 id，目前只有 `hy-image-3.5`（`hy-image-3.5-preview` 不存在，请求返回 HTTP 400 / `code:14401`）。这类条目在 `/api/models` 的 `source` 里显示为 `手工登记（上游未列出）`。

图像类以当前目录为准：cn 站点有 `hunyuan-image-alpha`、`hunyuan-image-alpha-edit`（上游下发）与 `hy-image-3.5`（手工登记），intl 站点有 `hy-image-3.5`（上游下发，带 `text-to-image` + `image-to-image` 标签）；合并视图里后者表现为 `cn/hy-image-3.5` 与 `intl/hy-image-3.5`。

### 5.2 列出模型（控制台视图）

```http
GET /api/models
GET /api/models?site=cn      # 指定站点（cn / intl）；不传=当前账号所在站点
```

比 `/v1/models` 多出分类详情与诊断信息：

```json
{
  "active": "hunyuan-image-v3.0",
  "activeVideo": "kling-video-v3",
  "activeChat": "fast-model",
  "allowed": [],
  "branch": "auto",
  "site": "cn",
  "sites": ["cn", "intl"],
  "catalogSource": { "source": "upstream", "sourceLabel": "上游 /v3/config", "models": 87, "upstreamModels": 60, "extraLocal": 27, "fetchedAt": 1794046970000 },
  "catalog": [],
  "images": [{ "id": "hunyuan-image-v3.0", "name": "混元生图 3.0", "canEdit": true }],
  "videos": [],
  "texts": [],
  "internal": [],
  "errors": []
}
```

`catalog` 是 `images` 的旧字段名，为兼容保留。`site` 是本次实际返回的站点，`sites` 是当前有已登录账号的站点列表。不传 `site` 时展示**当前账号所在站点**的明细（`catalogSource.site`）；`?site=cn|intl` 可按指定站点查看（控制台模型弹窗的站点切换用），站点无账号时返回 400。对外 `/v1/models` 才是合并列表（带 `cn/`、`intl/` 前缀）。

`texts[]` 中的付费专属模型额外带 `tier: { paid_only:true, label, hint, requiredUserType }`（含义同 5.1 节的 `/v1/models` 扩展字段），非付费模型无此字段；控制台据此显示 `Pro Only` 标记。

### 5.3 刷新模型目录

```http
POST /api/catalog/refresh
```

换账号或上游上新后调用，**无需重启进程**。实际上切换账号时网关已自动刷新，此接口用于手动强制对齐。

```json
{ "ok": true, "catalogSource": { "source": "upstream" }, "counts": { "images": 5, "videos": 3, "texts": 52, "internal": 0 }, "errors": [] }
```

`ok:false` 表示这次没拿到上游目录（沿用了旧缓存），原因看 `errors`。

**多站点目录与刷新**：每个已登录站点各自维护 `GET /v3/config` 目录，缓存按站点隔离（`product-catalog.json` = 国内版，`product-catalog-intl.json` = 国际版）；本接口会刷新所有有账号的站点，`/api/models` 的 `catalogSource.site` 标明当前展示的是哪个站点；查看另一站点用 `GET /api/models?site=intl`。

### 5.4 模型命名、站点前缀与账号池

**站点前缀**：`/v1/models` 返回的 id 形如 `<site>/<model>`，例如 `cn/fast-model`、`intl/gpt-6.3-astra`。请求时直接使用该 id：

- 网关剥离前缀后发给上游，并只从该站点的账号中选账号；该站点没有登录账号时返回 400 `NO_SITE_ACCOUNT`。
- `X-Account` 仍可指定具体账号；若它属于的站点与模型前缀冲突，返回 400。
- **不带前缀的旧模型 id 继续兼容**：优先当前账号站点，当前站点目录没有该模型时自动落到有该模型的站点；`X-Account` 优先级最高。
- 白名单 `ALLOWED_MODELS` 两种写法都认（带前缀的完整 id 或裸模型 id）。

**账号池（粘性复用与故障切换）**：同一站点有多个账号时，请求不再要求人工切换/传 `X-Account`：

- 默认 `ACCOUNT_POOL=1`：每个站点自动选定一个账号后持续复用，优先跳过 `expired`、冷却中或余额缓存显示已用尽的账号；某账号因鉴权失效、额度不足、限流或未开通该模型失败时，才切换到同站点下一账号（默认冷却 `POOL_COOLDOWN_SEC=60` 秒）并继续粘住。逐请求轮询会造成上游 prompt cache 失效，已不再提供。
- **控制台调用策略（热生效）**：在控制台「账号」卡片顶部选择「粘性账号 / 优先消耗所选账号 / 仅使用所选账号」以及「自动选号排序」，或调用 `GET/POST /api/pool`（见 8.3）。策略存 `data/pool.json`，切换只影响之后的新请求。
  - `sticky`（默认）：每个站点自动选定一个账号后持续复用，不做逐请求轮询；仅在该账号额度耗尽/受限、被冷却或调用失败时才切换到下一个并继续粘住。粘住的账号按站点写入 `data/pool.json` 的 `sticky` 字段，重启进程仍保持，适合长会话需要稳定命中上游 prompt cache 的场景。同一请求内的失败重试与下一请求选中的账号相同。控制台在 sticky 模式下按站点展示：每个站点的粘性账号显示「调用中」且其「设为当前」置灰，其它账号点「设为当前」即替换该站点粘性账号。
  - `prefer`：所选账号所属站点每次优先尝试它；额度耗尽/受限或失败时自动回落到同站点其它账号。
  - `single`：所选账号所属站点只调用它，不轮换、失败不切号（适合专注消耗该账号积分）。
  - `prefer` / `single` 需要 `accountId`；`sticky` 不需要（传也会被忽略）。旧值 `pool` 作为兼容别名静默迁移到 `sticky`。
  - **自动选号排序 `order`**：`list`（默认，列表顺序）/ `credits`（积分多优先）/ `expiring`（即将过期优先）/ `smart`（过期优先+余额兜底，推荐）。决定 sticky 首次挑哪个账号与失败后的切换顺序，详见 8.3。
- `X-Account` 显式指定时只使用该账号，不轮询、不切换（人工覆盖永远优先于控制台策略）。
- `ACCOUNT_POOL=0` 关闭：退回旧行为，只使用 `X-Account` 或当前账号，控制台策略停用。
- 视频任务会记住提交时的账号（`taskId → account`），后续不带 `X-Account` 轮询仍回到同一账号。
- `/api/status` 的 `pool` 字段给出当前策略、指定账号、粘性账号（`stickyAccounts`）、轮询游标、冷却账号等运行状态；日志会打印 `账号池[站点]（粘性账号） 选用「账号」...`、策略切换与失败切换记录。

---

## 6. MCP

### 6.1 传输

```http
POST /mcp
Content-Type: application/json
Authorization: Bearer <key>
```

标准 MCP streamable HTTP：

- 请求体是单条 JSON-RPC 消息（或批量数组）。
- 有 `id` 的请求同步返回结果；通知类（无 `id`）返回 **202 + 空体**。
- `GET /mcp` 固定返回 405，提示用 POST。

```json
// 请求
{ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }

// 响应
{ "jsonrpc": "2.0", "id": 1, "result": { "tools": [ ... ] } }
```

支持的方法：`initialize`、`tools/list`、`tools/call`、`ping`。未实现的方法返回 `-32601`。

需要 stdio 时用 `mcp-server.mjs`，它是对同一个 HTTP 端点的薄桥接。

### 6.2 工具清单

| 工具 | 主要参数 | 作用 |
|---|---|---|
| `list_accounts` | — | 列出已挂账号与状态 |
| `credit_balance` | `account?` | 查积分余额 |
| `credit_expiring` | `days?`、`account?` | 查即将到期的积分明细 |
| `checkin_status` | `account?`、`live?` | 查签到状态 |
| `claim_checkin` | `account?`、`all?` | 领取签到积分 |
| `checkin_schedule` | `action`(`get`/`set`/`run`)、`enabled?`、`time?` | 查看 / 修改每日自动签到，或立即执行 |
| `generate_image` | `prompt`、`model?`、`size?`、`aspect_ratio?`、`n?`、`account?` | 生成图像 |
| `edit_image` | `prompt`、`image_path` 或 `image_url`、`model?`、`account?` | 改图 |
| `generate_video` | `prompt`、`seconds?`、`resolution?`、`image_path?`/`image_url?`、`wait?`、`account?` | 提交视频任务，`wait:false` 只拿 `task_id` |
| `video_status` | `task_id`、`account?` | 查视频进度 / 取地址 |
| `chat` | `messages` 或 `prompt`、`system?`、`account?` | 文本对话 |

工具执行失败时返回 `isError:true` 的 content（而不是 JSON-RPC error），只有参数级错误才用 `-32602`。

---

## 7. 文件上传

把本地文件转存到 [uguu.se](https://uguu.se)，换回一个 **3 小时内**可用的公网地址。核心是**内容寻址**：相同 SHA-256 在有效期内直接复用原地址，不重复请求上游。

> 上传接口全部挂在 `/api` 前缀下，受 `GATEWAY_API_KEY` 保护。**不要**拼到 `/v1` 后面。

### 7.1 数据模型

内存里维护三张索引，同增同删：

| 结构 | 键 | 值 |
|---|---|---|
| `byId` | `up_xxx` | 完整记录 |
| `bySha256` | 内容 SHA-256 | 记录 id |
| `byMd5` | 内容 MD5 | 记录 id |

单条记录：

```json
{
  "id": "up_mw691b7pq1dfg2",
  "sha256": "aaf32cdd7aa6...656",
  "md5": "62c65c7a159b0f6911f468dec0d70388",
  "url": "https://h.uguu.se/SVFVscZl.txt",
  "name": "demo.txt",
  "storedName": "SVFVscZl.txt",
  "size": 29,
  "mimetype": "text/plain",
  "uguuHash": "129400fb34268a87",
  "dupe": false,
  "uploadedAt": 1794046619653,
  "expiresAt": 1794057419653,
  "hits": 1,
  "lastAccessAt": 1794046619653,
  "accessSeq": 7
}
```

- `uguuHash` 是**上游自己的**文件 hash，与内容 `sha256` 无关，别混用。
- `hits` 是这条地址被复用/查询的次数；`accessSeq` 是内部 LRU 排序键（单调递增，不对外承诺语义）。
- 列表接口会额外补一个 `expiresInSec`。

### 7.2 上传文件

```http
POST /api/uploads
Content-Type: multipart/form-data

files=@a.png, files=@b.png        # 字段名 files / file / files[] 都接受
```

| 限制 | 默认值 | 配置项 |
|---|---|---|
| 单次请求总字节 | 64 MiB | `UPLOAD_MAX_MB`（1–128） |
| 单次文件数 | 10 | `UPLOAD_MAX_FILES`（1–20） |
| 单文件 | 继承总上限 | — |

> 限制的是**整次请求**，不是单文件。网关要把整个 body 读进内存再转发，所以内存峰值约等于请求体大小。超限返回 `413`。

响应：

```json
{
  "ok": true,
  "partial": false,
  "uploaded": [ /* 记录对象 + cached / cacheSource / requestedName */ ],
  "errors": [],
  "cacheHits": 1,
  "elapsedMs": 2248,
  "upstreamMs": 2245,
  "items": [ /* 当前完整记录列表（与 GET /api/uploads 的 items 一致）*/ ],
  "total": 3,
  "ttlSec": 10800,
  "refreshSec": 20,
  "maxTotalMb": 64,
  "maxFiles": 10,
  "maxRecords": 200,
  "stats": { "files": 3, "bytes": 88, "failed": 1, "cacheHits": 2 },
  "cache": { "hits": 2, "collisions": 0, "reuseMinSec": 60, "entries": 3 },
  "note": "记录只存在内存里，重启网关即清空……"
}
```

每个 `uploaded[]` 项在记录字段之外多三个字段：

| 字段 | 取值 | 含义 |
|---|---|---|
| `cached` | bool | 是否复用了已有地址（`false` = 这次真的传了 uguu） |
| `cacheSource` | `upload` / `memory` / `request` | `upload` 新传；`memory` 内存命中；`request` 同一请求内重复内容 |
| `requestedName` | string | 客户端这次提交的文件名（`name` 是首次上传时的名字） |

**三层去重**

1. **内存命中**：`bySha256` 有记录且未过期 → 直接返回，`upstreamMs:0`。
2. **同请求复用**：一次传多个文件、其中有相同内容 → 只传第一个，其余复用，标 `cacheSource:"request"`。
3. **都没有** → 合并成一次 uguu 请求（多文件一次发完）。

**部分成功**：若部分文件命中缓存、其余上传失败，返回 `200` + `partial:true`，`errors[]` 说明哪几个失败 —— 已经拿到的地址不会因为新文件失败而一起丢失。全部失败时才返回 `502`。

```bash
curl http://127.0.0.1:8787/api/uploads \
  -H "Authorization: Bearer sk-local-dev" \
  -F "files=@./demo.png"
```

### 7.3 上传记录列表

```http
GET /api/uploads
```

返回结构同上（不带 `uploaded` / `errors` / `cacheHits` / `elapsedMs` / `upstreamMs`），`items[]` 为当前记录，已过期的在返回前就被剔除。

### 7.4 按 hash 查缓存

```http
GET /api/uploads/by-hash/{hash}
```

`{hash}` 格式**严格校验**：

| 写法 | 说明 |
|---|---|
| `sha256:<64 位十六进制>` | 指定按 SHA-256 查 |
| `md5:<32 位十六进制>` | 指定按 MD5 查 |
| 裸 64 位十六进制 | 按 SHA-256 |
| 裸 32 位十六进制 | 按 MD5 |

其余一律 `400`。大小写不敏感（内部转小写）。`sha256:abc` 这种**长度不对**的也算格式错误，不会退化成"查不到"。

命中（`200`）：

```json
{
  "ok": true,
  "hit": true,
  "algorithm": "sha256",
  "hash": "045763c6fa85...",
  "record": { /* 记录 + expiresInSec */ },
  "ttlSec": 10800,
  "refreshSec": 20,
  "cache": { "hits": 2, "collisions": 0, "reuseMinSec": 60, "entries": 3 }
}
```

未命中（也是 `200`），`hit:false` + `reason`：

| `reason` | 含义 | 是否带 `record` |
|---|---|---|
| `miss` | 内存里没有这个 hash | 否 |
| `expired` | 记录已过期，顺手清理 | 否 |
| `expiring` | 记录在，但剩余有效期低于 `UPLOAD_REUSE_MIN_SEC`，不建议复用 | **是**（旧地址仍可用） |
| `collision` | hash 相同但大小不同，按碰撞处理 | 否 |

> 判断"能否直接复用"看 `hit`，不是看有没有 `record`。`expiring` 就是典型的"有记录但别用"。

### 7.5 批量查缓存

```http
POST /api/uploads/lookup
Content-Type: application/json

{ "hashes": ["<sha256>", "md5:<md5>", "bogus"] }
```

- 一次最多 **50** 个，超出 `400`。
- 逐项返回，单项非法不影响其他项（该条 `reason:"invalid"`）。

```json
{
  "ok": true,
  "items": [
    { "query": "sha256:abc", "hit": false, "reason": "invalid" },
    { "query": "0457...", "algorithm": "sha256", "hash": "0457...", "hit": true, "reason": null, "record": { } }
  ],
  "ttlSec": 10800,
  "refreshSec": 20,
  "cache": { }
}
```

### 7.6 按 id 查记录

```http
GET /api/uploads/{id}
```

```json
{ "ok": true, "record": { "id": "up_xxx", "url": "https://...", "expiresInSec": 10798 }, "ttlSec": 10800, "refreshSec": 20, "cache": { } }
```

记录不存在或已过期 → `404`。

### 7.7 校验地址存活

```http
POST /api/uploads/verify
```

对每条记录发 `HEAD`：

- `2xx/3xx` → `alive`（3xx 也算活着，**不跟随跳转**：上游若 302 到内网地址，跟随会变成一次 SSRF）
- `404/410` → `gone`，**直接从记录里剔除**
- 超时 / 网络异常 / 其他状态 → `unknown`，**不删**（宁可留错，不可误删）

并发 4、单请求 8 秒超时、整批 30 秒预算。

```json
{
  "ok": true,
  "checked": 3,
  "alive": 2,
  "gone": 1,
  "unknown": 0,
  "removed": ["up_mw69abc"],
  "items": [],
  "total": 2,
  "ttlSec": 10800
}
```

`removed` 是**被剔除的 id 数组**；后面的 `items` / `total` 等来自列表快照，可直接用来刷新前端。

### 7.8 删除记录

```http
DELETE /api/uploads/{id}     # 删一条
DELETE /api/uploads          # 清理已过期
DELETE /api/uploads?all=1    # 清空
```

**只删本地记录**。uguu.se 没有删除接口，远端文件会活到自然过期。

```json
// 删单条
{ "ok": true, "items": [], "total": 1 }

// 批量清理
{ "ok": true, "removed": 2, "scope": "expired", "items": [], "total": 0 }
```

`scope` 取值 `expired`（只清过期）或 `all`（清空）。删不存在的 id 返回 `404`。

### 7.9 缓存语义与过期

**命中四条件**（全部满足才算 `hit:true`）：

1. `bySha256` 里有这个 hash（按 MD5 查则走 `byMd5`）；
2. 记录未过期（`expiresAt > now`）；
3. 记录 `size` 与本次文件大小一致，否则按碰撞处理；
4. 剩余有效期 ≥ `UPLOAD_REUSE_MIN_SEC`。

**过期**：uguu 的响应里没有过期时间，也没有查询/删除接口，所以只能记账 —— `expiresAt = 上传时刻 + UGUU_TTL_MIN`（默认 180 分钟）。清理时机三处：读列表时、上传前、后台每 60 秒巡检一次。记录**只在内存**，重启即清空（远端文件不受影响）。

**淘汰**：`UPLOAD_MAX_RECORDS` 满后先清过期，再按 **LRU** 淘汰。排序键是单调递增的 `accessSeq` 而不是时间戳——同一毫秒内的连续操作会把时间戳打平，排序退化成插入顺序。

**碰撞**：同 SHA-256 不同 size（现实中不可达，但代码不盲信）——旧记录**保留**在列表里（它的 URL 仍然可用），哈希索引让给新记录，`cache.collisions++` 并打一条 warn。

> 去重省掉的是 **uguu 那次外网请求与远端存储**，本地仍要收完整文件才能算 hash。要在传输前就省流量，客户端应先 `GET /api/uploads/by-hash/...`，命中就不必上传。

### 7.10 上传相关配置

```ini
UGUU_API_URL=https://uguu.se/upload   # 换同构服务时才需要改
UGUU_TTL_MIN=180                      # 记账用的保留时长（分钟），最小 0.1
UPLOAD_MAX_MB=64                      # 单次请求总量上限（不是单文件）
UPLOAD_MAX_FILES=10
UPLOAD_MAX_RECORDS=200                # 内存记录上限，最小 10，超出按 LRU 淘汰
UPLOAD_REUSE_MIN_SEC=60               # 命中缓存要求的最小剩余有效期；0 = 未过期就复用
UPLOAD_REFRESH_SEC=20                 # 控制台列表自动刷新间隔（秒），最小 5
UGUU_TIMEOUT_MS=120000                # 单次上游请求超时
```

**上游重试**：`5xx` 与网络/超时最多试 **3 次**（退避 800ms → 1600ms）；`4xx`（含 413）一次即返回。uguu 偶发 `500 Failed to move file to destination`，实测会连续命中两次。

**出口网络**：需要能直连外网。`http_proxy` 只影响 curl 一类工具，Node 的 `fetch` 不读代理环境变量；必须走代理的网络里会返回 `无法连接 uguu（ENOTFOUND/ECONNREFUSED）`。

---

## 8. 控制台管理 API

前缀 `/api`，可用 `Authorization: Bearer` 或控制台 Cookie。这一组主要供内置网页使用，对外集成一般只需要第 7 节与 `/api/status`。

### 8.1 会话与健康检查

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/healthz` | 否 | `{ "ok":true, "provider":"workbuddy", "version":"2.7.0", "uptimeSec":123 }` |
| POST | `/api/login` | 否 | 请求体 `{ "key": "<GATEWAY_API_KEY>" }`；成功下发 `wbimg_session` Cookie |
| POST | `/api/logout` | 否 | 清 Cookie |

`/api/login` 在未设密钥时直接返回 `{ "ok":true, "note":"未设置 GATEWAY_API_KEY，无需登录" }`。

### 8.2 状态与配置

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/status` | 运行状态总览 |
| GET | `/api/api-config` | 「API 接入」弹窗的数据源；`?reveal=1` 回显明文密钥 |
| GET | `/api/mcp-config` | 「MCP 配置」弹窗的数据源（stdio/HTTP 两种写法与客户端路径） |

`GET /api/status` 主要字段：

```json
{
  "ok": true,
  "version": "2.7.0",
  "provider": "workbuddy",
  "model": "hy-image-3.5",
  "uptimeSec": 1284,
  "listen": "http://127.0.0.1:8787",
  "endpoints": { "images": "/v1/images/generations", "videos": "/v1/videos/generations", "chat": "/v1/chat/completions", "models": "/v1/models", "mcp": "/mcp", "uploads": "/api/uploads", "ui": "/" },
  "models": { "image": "hy-image-3.5", "video": "kling-video-v3", "chat": "fast-model" },
  "catalog": { "source": "upstream", "sourceLabel": "上游 /v3/config", "models": 60, "fetchedAt": 1794046970000, "ageSec": 42 },
  "keyProtected": true,
  "accounts": { "total": 1, "expired": 0, "current": { "id": "acc_xxx", "label": "主账号" } },
  "pool": { "enabled": true, "mode": "sticky", "accountId": null, "accountLabel": "", "accountSite": "", "missing": false, "effectiveMode": "sticky", "stickyAccounts": { "cn": { "id": "…", "label": "…", "site": "cn" } }, "cursors": {}, "cooling": [] },
  "expiredAccounts": [],
  "stats": {
    "requests": 12, "ok": 11, "failed": 1, "authExpired": 0, "credits": 96.5, "lastRequestAt": 1794046960000,
    "video": { "requests": 2, "ok": 2, "failed": 0, "tasks": 2 },
    "chat": { "requests": 5, "ok": 5, "failed": 0, "streamed": 4, "assembled": 1, "channelNormalized": 0, "roleDowngraded": 0, "channelRetried": 0, "channelRetryOk": 0 },
    "uploads": { "files": 3, "bytes": 88, "failed": 1, "cacheHits": 2 }
  },
  "config": { "modelBranch": "auto", "allowedModels": [], "healthIntervalMin": 10, "channelCompat": true, "logLevel": "warn" }
}
```

> `stats.credits` 是**进程内自报的累计值**，不是账单真值。视频的 `usage.credit` 只在任务 `completed` 时出现，网关按 `taskId` 去重后累加；核对真账请看 `/api/credits` 的 `used`。
>
> `autoCheckin` 字段与 `GET /api/checkin/schedule` 同形（见 8.5），用于控制台直接展示自动签到状态。

### 8.3 账号管理

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/accounts` | 列出账号（凭据加密存储，不回传明文） |
| POST | `/api/accounts` | 新增；请求体 `{ accessToken, refreshToken?, label?, uid?, domain?, type?, enterpriseId?, site?, baseUrl?, platform? }`，成功 `201`。`site` 取 `cn`/`intl`，给出时按站点表自动补 `baseUrl`/`platform` |
| PATCH | `/api/accounts/{id}` | 局部更新，未提供的字段沿用旧值 |
| DELETE | `/api/accounts/{id}` | 删除 |
| POST | `/api/accounts/{id}/activate` | 切换当前账号；模型目录跟随它的站点。**sticky 策略下同时把该账号设为所属站点的粘性账号**（真正切换该站点实际调用账号，并清除该账号冷却/余额缓存），响应 `{ account, sticky: true }`；prefer/single 或关闭池化时 `sticky: false`，仅切换当前账号 |
| POST | `/api/accounts/{id}/verify` | 探活；成功 `{ ok:true, accounts: N }`，失效 `401`，上游异常 `502` |
| POST | `/api/accounts/{id}/refresh` | 强制续期 |

新增账号后会立即探活，但**探活失败不阻断保存**（token 可能是新的、上游暂时不可达），失败原因放在响应 `warning` 里。

**调用账号策略**（粘性账号 / 指定账号优先或独占 + 自动选号排序；写入 `data/pool.json`，热生效，无需重启）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/pool` | 读取当前策略与运行状态 `{ pool: {...} }`（与 `/api/status` 的 `pool` 字段相同） |
| POST | `/api/pool` | 设置策略；请求体 `{ mode?: "sticky"｜"prefer"｜"single", order?: "list"｜"credits"｜"expiring"｜"smart", accountId?: "<账号id或名称>" }`，返回 `{ ok:true, pool:{...} }` |

- `mode=sticky`（默认）：粘性账号；每站点自动选定一个账号持续复用，仅失败/受限/额度耗尽时切到下一个并继续粘住，粘住结果写入 `data/pool.json` 的 `sticky` 字段，重启保持；`accountId` 忽略并清空。旧值 `pool` 作为兼容别名静默映射到 `sticky`。
- `mode=prefer`：「优先消耗」所选账号；它所属站点每次优先尝试该账号，额度耗尽/受限或失败时自动回落到同站点其它账号。
- `mode=single`：「仅使用」所选账号；它所属站点只用该账号，不轮换、失败不切号。
- `prefer` / `single` 只作用于所选账号所属站点，其它站点仍用粘性账号；`sticky` 作用于所有站点；`X-Account` 请求头优先级最高。

**`order` 自动选号排序**（决定 sticky 首次挑哪个账号、以及失败后按顺序切到哪个）：

| 取值 | 名称 | 规则 |
|---|---|---|
| `list` | 列表顺序（默认，兼容旧行为） | 按 `accounts.json` 顺序（创建时间升序）挑第一个健康账号 |
| `credits` | 积分多优先 | 按剩余积分降序；无余额缓存的账号排在有缓存的后面 |
| `expiring` | 即将过期优先 | 按 30 天内积分最早到期时间升序，同档按剩余积分降序；无到期数据的排后 |
| `smart` | 过期优先+余额兜底（推荐） | 优先消耗「30 天内到期且剩余 ≥ 100 credit」的账号（按到期时间升序）；尾量与无到期数据的账号靠后，兼顾不浪费积分与少切号 |

- 排序只读取 `CreditsService` 缓存与 30 天到期索引（5 分钟刷新一次，切换排序时立即预热），**不会在每次请求前额外打计费接口**；若缓存尚空则退化为列表顺序。
- 切换 `order` 会清空当前粘性账号，让新排序立即生效（下一次请求按新顺序选定并粘住）；`mode` / `accountId` 不变时不清。
- 错误：模式或排序非法 / `prefer`｜`single` 未选账号 `400`；账号不存在 `404`；`ACCOUNT_POOL=0` 时 `400`。
- `pool` 状态字段含 `enabled`、`mode`、`order`、`orderLabel`、`orders`、`expiryIndexAt`、`expiryIndexSize`、`accountId`、`accountLabel`、`accountSite`、`missing`（`prefer`｜`single` 所选账号已被删除，自动回落号池）、`effectiveMode`、`stickyAccounts`（各站点当前粘住的账号）、`cursors`、`cooling`。

示例：切到「过期优先+余额兜底」并查看当前各站点粘住的账号：

```bash
curl -X POST http://127.0.0.1:8787/api/pool \
  -H "Authorization: Bearer <GATEWAY_API_KEY>" \
  -H "Content-Type: application/json" \
  -d '{"mode":"sticky","order":"smart"}'

curl http://127.0.0.1:8787/api/pool \
  -H "Authorization: Bearer <GATEWAY_API_KEY>"
```

### 8.4 积分

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/credits` | 各账号余额；默认 60s 缓存，`?refresh=1` 强制回源 |
| GET | `/api/credits/expiring` | 即将到期的积分明细；`?days=3`（1–30）、`?refresh=1`；默认 300s 缓存 |

`/api/credits`：

```json
{
  "accounts": [{ "id": "acc_xxx", "label": "主账号", "ok": true, "plan": "个人版", "total": 500, "used": 120, "left": 380, "at": 1794046970000, "cached": true }],
  "totalLeft": 380,
  "ttlSec": 60
}
```

单账号失败时该项为 `{ ok:false, error:"..." }`，不影响其他账号（`ok` 字段必须判）。

`/api/credits/expiring`：

```json
{
  "ok": true,
  "days": 3,
  "at": 1794046970000,
  "windowEnd": 1794306170000,
  "count": 2,
  "totalLeft": 120,
  "earliestExpireAt": 1794120000000,
  "accounts": [{
    "id": "acc_xxx", "label": "主账号", "ok": true, "count": 2, "totalLeft": 120, "earliestExpireAt": 1794120000000,
    "items": [{ "resourceId": "res_1", "packageCode": "PKG", "packageName": "赠送包", "left": 100, "total": 100, "used": 0, "unit": "credits", "expireAt": 1794120000000, "hoursLeft": 20.3, "urgent": true }]
  }]
}
```

`expireAt` 取自资源包的 **`DeductionEndTime`**（消费截止时间），不是 `CycleEndTime`（周期刷新点）。

### 8.5 签到

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/checkin` | 签到状态；`?live=1` 额外查上游活动信息（慢） |
| POST | `/api/checkin/claim` | 领取；`{ "account": "<名或id>" }` 单个，`{ "all": true }` 全部 |
| GET | `/api/checkin/schedule` | 自动签到设置与运行状态 |
| POST | `/api/checkin/schedule` | 保存 `{ "enabled": true, "time": "09:05" }`；保存即生效 |
| POST | `/api/checkin/schedule/run` | 立即执行一次（不受开关与设定时间限制） |

```json
// POST /api/checkin/claim（全部）
{ "claimed": 2, "totalCredit": 30, "results": [{ "id": "acc_xxx", "label": "主账号", "ok": true, "credit": 15 }] }
```

单个领取失败返回 `502`，同时给出标准错误体与业务字段，便于控制台展示上游原因。

#### 自动签到

`GET /api/checkin/schedule` 返回当前设置与运行状态：

```json
{
  "configured": true,
  "enabled": true,
  "time": "09:05",
  "timezone": "Asia/Shanghai",
  "today": "2026-11-27",
  "state": "waiting",
  "stateText": "等待今天 09:05 自动签到（1 个账号未签）。",
  "nextRunAt": 1795741500000,
  "attempts": { "date": "2026-11-27", "count": 0, "max": 5, "retryMin": 15 },
  "lastSuccessDate": "2026-11-26",
  "lastRunAt": 1795736700000,
  "lastTrigger": "startup",
  "lastTriggerText": "启动补签",
  "lastError": "",
  "lastResult": {
    "at": 1795736700000,
    "date": "2026-11-27",
    "trigger": "startup",
    "ok": true,
    "total": 2,
    "claimed": 1,
    "already": 1,
    "failed": 0,
    "credit": 15,
    "items": [{ "id": "acc_xxx", "label": "主账号", "ok": true, "already": false, "credit": 15, "msg": "" }]
  },
  "accounts": { "total": 2, "eligible": 2, "pending": 1, "pendingLabels": ["备用"] }
}
```

`state` 取值：`disabled`（未启用）、`no-accounts`（没有账号）、`no-eligible`（账号均失效且无 refreshToken）、`waiting`（未到点）、`due`（已过点待执行）、`retrying`（失败后等重试）、`exhausted`（当日次数用完）、`done`（今日全部已签）。

`POST /api/checkin/schedule` 的响应是同一份状态再加 `run` 字段：

```json
{
  "enabled": true,
  "time": "09:05",
  "run": { "ran": false, "skipped": "not-due", "today": "2026-11-27", "scheduled": 1795741500000 }
}
```

`run.skipped` 取值：`disabled` / `no-accounts` / `no-eligible` / `done` / `not-due` / `retry-wait` / `exhausted` / `busy`；`run.ran=true` 时附带与 `lastResult` 同形的执行结果。

语义要点：

- 时间按 `Asia/Shanghai` 解释，与 `store.todayStr()` 和上游重置时区一致。
- 保存设置后立即判定一次：已过设定时间且今天仍有账号未签 → 当场补签，无需等到明天。
- 服务启动时做同样的判定（`trigger=startup`）；关机错过设定时间的情况下，下次启动会补上当天这次。
- 后台每 30 秒轮询「已过点且今天仍有未签账号」，机器休眠 / 改系统时间后醒来仍能补上；失败按 `retryMin` 重试，每天最多 `max` 次。
- 「今天是否已签」以本地 `lastCheckinDate` 为准；记录缺失时直接领一次，上游重复领取返回 `10001`，网关视为已签，因此重启与重复轮询都不会重复加分。
- 手动执行只处理今天未签的账号；全部已签时返回 `run.skipped = "done"`，不会请求上游。并发触发时返回 `409`，`run.busy = true`。
- 设置持久化在 `data/auto-checkin.json`；`.env` 的 `AUTO_CHECKIN_*` 只在状态文件尚未生成时作为默认值。

### 8.6 日志

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/logs` | 最近 120 条（`{ "logs": [...] }`） |
| GET | `/api/logs/stream` | SSE 实时流，25 秒一次 `: ping` 保活 |

### 8.7 扫码登录（OAuth 会话）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/oauth/start` | 发起登录，`{ label?, site? }`，返回 `201` + `{ session }` |
| GET | `/api/oauth/status?id=<id>` | 轮询状态；成功后附 `account` 视图 |
| POST | `/api/oauth/cancel` | 取消，`{ id }` |
| GET | `/api/oauth/sessions` | 列出进行中的会话 |

会话由网关按 `LOGIN_POLL_MS`（默认 1200ms）轮询上游，前端只需按自己的节奏查 `status`。

**站点（`site`）**：登录协议对国内版 / 国际版完全一致，差异只在域名与 `platform` 参数。`site` 取值：

| 值 | 版本 | 域名 | platform | 说明 |
|---|---|---|---|---|
| `cn`（默认，省略同此） | 国内版 | `https://www.workbuddy.cn` | `workbuddy` | 与历史行为一致 |
| `intl` | 国际版 | `https://www.workbuddy.ai` | `workbuddy-ai` | Google / GitHub OAuth 登录页 |

- 不传 `site` 时等同于 `cn`，历史调用方与接口契约不变。
- 站点在会话创建时锁定：申请 state、轮询 token、拉取账号全程使用同一站点的域名，避免跨站点串号。
- 登录成功后账号记录 `site` / `baseUrl` / `platform`，后续该账号的所有调用（续期、探活、图像/视频/文本、计费）都按此域名路由；老账号无这些字段则继续走默认国内域名。
- 两个版本账号体系相互独立，同邮箱在两版是不同账号，积分不互通。
- 可用站点清单见 `GET /api/status` 的 `config.sites`（`[{ id, label, baseUrl, platform, default }]`）；域名可用 `WB_SITES_JSON` 覆盖。

---

## 9. 状态码与错误码

### 9.1 HTTP 状态码

| 状态 | 含义 | 典型场景 |
|---|---|---|
| 200 | 成功 | 绝大多数接口 |
| 201 | 已创建 | 新增账号、发起 OAuth |
| 202 | 已接收 | MCP 通知类消息（无 `id`） |
| 204 | 无内容 | CORS 预检 |
| 400 | 请求不合法 | `prompt` 为空、hash 格式错、文件为空/超数量、lookup 超过 50 项 |
| 401 | 鉴权失败 | 密钥错、未带密钥、账号登录态过期（`relogin:true`） |
| 404 | 不存在 | 账号/记录/任务不存在 |
| 405 | 方法不支持 | `GET /mcp`、账号子路径用了未定义方法 |
| 413 | 太大 | 上传超过 `UPLOAD_MAX_MB` |
| 502 | 上游异常 | 上游拒绝、网络失败、uguu 返回 5xx |
| 504 | 超时 | 视频等待成片超时（任务不丢）、uguu 连接超时 |

### 9.2 业务错误码

| `code` | 出现位置 | 含义 | 处理 |
|---|---|---|---|
| `NO_ACCOUNT` | 图像/视频/文本 | 尚未导入任何账号 | 控制台导入登录态 |
| `NO_SITE_ACCOUNT` | 全局 | 模型带 `cn/` 或 `intl/` 前缀，但网关没有该站点的可用账号 | 登录对应站点账号，或改用已登录站点的模型 |
| `AUTH_EXPIRED` | 全局 | 登录态失效（带 `relogin:true`） | 重新登录 |
| `CHANNEL_BLOCKED` | 文本 | 上游 11128 拦截 | 见 4.2 |
| `TIMEOUT` | 视频/上传 | 上游超时 | 视频用 `task_id` 继续查 |
| `BAD_RESPONSE` | 上传 | uguu 返回非 JSON | 重试 |
| `VIDEO_FAILED` | 视频 | 上游任务失败 | 换参数重提 |
| `NO_FILE` | 上传 | 没有可上传的文件 | 检查字段名 `files` |

### 9.3 常见排查对照

| 现象 | 先看这里 |
|---|---|
| `/v1/*` 返回 404 | 基址是否写成 `http://host:8787`（缺 `/v1`）或 `/v1/v1/...` |
| 上传返回 404 | 是不是把 `/api/uploads` 拼到了 `/v1` 后面 |
| 上传返回 502 `Failed to move file to destination` | uguu 侧瞬时故障，网关已重试 3 次；稍后再试 |
| 同一个文件第二次上传仍走上游 | 剩余有效期低于 `UPLOAD_REUSE_MIN_SEC`；记录被 LRU 淘汰；进程重启过；文件字节并不完全相同 |
| 文本返回 11128 | 先跑 `npm run diag:channel` 看角色层结论，别改提示词 |
| 视频 `usage.credit` 拿不到 | 只有查询结果里才有，提交响应没有 |
| 上传列表空了 | 记录只在内存，重启即清空 |

---

## 10. 端点速查表

### 对外 API（`/v1`、`/mcp`）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/images/generations` | 生成图像（JSON） |
| POST | `/v1/images/edits` | 改图（multipart） |
| POST | `/v1/videos/generations` | 提交视频；默认等到成片，`wait:false` 只拿 `task_id` |
| GET | `/v1/videos/{task_id}` | 查进度 / 取地址 |
| POST | `/v1/videos/tasks` | 同上，POST 写法 |
| POST | `/v1/chat/completions` | 对话；`stream:true` 原样转发 SSE |
| GET | `/v1/models` | 合并站点模型列表（`?kind=image\|video\|chat`、`?site=cn\|intl`），id 带 `<site>/` 前缀 |
| POST | `/mcp` | JSON-RPC 2.0（MCP streamable HTTP） |

### 文件上传（`/api/uploads`）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/uploads` | 上传（multipart，字段 `files`） |
| GET | `/api/uploads` | 记录列表（自动剔除过期） |
| GET | `/api/uploads/by-hash/{hash}` | 按 hash 查缓存，不触发上传 |
| POST | `/api/uploads/lookup` | 批量查（≤50） |
| GET | `/api/uploads/{id}` | 按 id 查地址与剩余有效期 |
| POST | `/api/uploads/verify` | HEAD 校验存活，失效的剔除 |
| DELETE | `/api/uploads/{id}` | 删一条本地记录 |
| DELETE | `/api/uploads` | 清理过期；`?all=1` 清空 |

### 控制台管理（`/api`）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/healthz` | 健康检查（免鉴权） |
| POST | `/api/login` / `/api/logout` | 换取 / 清除会话 Cookie |
| GET | `/api/status` | 运行状态 |
| GET | `/api/models` | 模型分类详情（`?site=cn|intl` 按站点查看；不传跟随当前账号站点） |
| POST | `/api/catalog/refresh` | 刷新模型目录 |
| GET | `/api/api-config` | API 接入信息（`?reveal=1` 显示明文密钥） |
| GET | `/api/mcp-config` | MCP 配置 |
| GET/POST | `/api/pool` | 查看 / 切换调用账号策略（粘性账号 / 优先消耗 / 仅使用指定账号 + 自动选号排序） |
| GET/POST | `/api/accounts` | 列出 / 新增账号 |
| PATCH/DELETE | `/api/accounts/{id}` | 更新 / 删除账号 |
| POST | `/api/accounts/{id}/activate` | 切换当前账号；sticky 下同时设为该站点粘性账号 |
| POST | `/api/accounts/{id}/verify` | 探活 |
| POST | `/api/accounts/{id}/refresh` | 强制续期 |
| GET | `/api/credits` | 积分余额（`?refresh=1`） |
| GET | `/api/credits/expiring` | 到期明细（`?days=`、`?refresh=1`） |
| GET | `/api/checkin` | 签到状态（`?live=1`） |
| POST | `/api/checkin/claim` | 领取签到积分 |
| GET | `/api/checkin/schedule` | 自动签到设置与状态 |
| POST | `/api/checkin/schedule` | 保存自动签到设置 |
| POST | `/api/checkin/schedule/run` | 立即执行自动签到 |
| GET | `/api/logs` | 最近日志 |
| GET | `/api/logs/stream` | 日志 SSE 流 |
| POST | `/api/oauth/start` | 发起扫码登录 |
| GET | `/api/oauth/status` | 查询登录会话 |
| POST | `/api/oauth/cancel` | 取消登录 |
| GET | `/api/oauth/sessions` | 列出登录会话 |
