# 部署与运维

> 安装与快速上手见 [../README.md](../README.md)；接口契约见 [API.md](API.md)；内部实现见 [ARCHITECTURE.md](ARCHITECTURE.md)。

---

## 1. 部署场景

| 场景 | 做法 |
|---|---|
| Windows 后台启动（推荐） | 双击 `gateway.cmd` → 菜单选 `1`：隐藏窗口拉起 node，独立于 WorkBuddy，**关掉那个窗口才停** |
| Windows 前台调试 | 双击 `start-server.cmd`：先跑 `doctor` 自检，未通过即中止，窗口会停住 |
| 通用 | `npm start`（等价于 `node --env-file-if-exists=.env server.mjs`），默认 `http://127.0.0.1:8787` |
| Linux / macOS 常驻 | `pm2 start server.mjs --name wb-gateway -- --env-file=.env` + `pm2 save` |
| 局域网共享 | `API_HOST=0.0.0.0` + 防火墙白名单 + **必须设 `GATEWAY_API_KEY`**；公网不建议 |

要求 Node ≥ 20.6。仓库零依赖，不需要 `npm install`。

### 1.1 界面截图

控制台与客户端接入的界面示意，统一放在 [`images/`](images/)（账号名、UID、token 尾号、密钥与本机用户名均已打码）：

| 内容 | 截图 |
|---|---|
| 控制台总览（服务状态 / 账号池策略 / 账号列表） | [console-overview.png](images/console-overview.png) |
| 浏览器登录卡片 | [console-login.png](images/console-login.png) |
| API 接入弹窗 | [api-access-dialog.png](images/api-access-dialog.png) |
| MCP 配置弹窗 | [mcp-config-dialog.png](images/mcp-config-dialog.png) |
| `npm start` 启动 | [npm-start.png](images/npm-start.png) |
| `start-server.cmd` 启动（含 `doctor` 自检输出） | [start-server-cmd.png](images/start-server-cmd.png) |
| 在 WorkBuddy 中配置 OpenAI 兼容服务 | [setup-workbuddy.png](images/setup-workbuddy.png) |
| 在 Cherry Studio 中配置 | [setup-cherry-studio.png](images/setup-cherry-studio.png) |

---

## 2. 日常启停

根目录的 `gateway.cmd`：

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

### 2.1 进程生命周期（重要）

网关是**普通 node 进程，不是系统服务**，存活期 = 宿主存活期。

- 双击 `gateway.cmd` 启动 → 父级是该 cmd 窗口，**关掉窗口才停**；
- 在终端 / WorkBuddy / 工具里 `npm start` → 父级是那个会话，**会话结束即被连带回收**。

后者是「服务莫名中断」的典型成因：由客户端、终端或工具拉起的 node 会继承宿主的 Job Object，宿主退出时整棵进程树被 `TerminateProcess` 终止，退出码 `0xFFFFFFFF`，**不产生任何崩溃日志**。当前实例属于哪种情况，看 `gateway.cmd status` 里的「父」一栏。排查父子链可用 `Get-WinEvent Security 4688/4689`（需开启审计）。

另外，`Start-Process` 在工具会话里拉起的进程活不过该次命令调用（日志写了「已启动」，端口随即消失）。

确实需要「开机自启、无人值守」时再考虑计划任务或 nssm 服务：代价是状态藏在任务计划程序里，启停不如 `gateway.cmd` 顺手。若用 Windows 计划任务，注意三点：`RestartOnFailure` 对运行中被杀无效（必须用每分钟重复触发器当看门狗）；`-RepetitionDuration` 不能用 `[TimeSpan]::MaxValue`（超 XML 范围），用 `New-TimeSpan -Days 3650`；`wscript.exe` / VBS 包装会被安全策略判为 LOLBin 拦截。

### 2.2 备份与升级

- **备份**：整个 `data/` 目录（含密钥）。换机器要连 `secret.key` 一起带走，否则密文解不开。
- **升级**：客户端大版本更新后可能改上游协议，升级后跑一次 `npm run doctor:live`，再打开控制台点「探活」。
- 迁移 / 路径约定见 [ARCHITECTURE.md §2](ARCHITECTURE.md)。

---

## 3. 日志

三条通道并存：

| 通道 | 说明 |
|---|---|
| 文件 | `logs/gateway-YYYY-MM-DD.log`：全量、与级别过滤无关、默认留 7 天 |
| 进程 stdout | 详细程度由 `WB_LOG_LEVEL` 决定（默认 `warn`） |
| 控制台 SSE | 最近 300 条，`GET /api/logs` / `/api/logs/stream` |

### 3.1 日志级别（`WB_LOG_LEVEL`）

| 项 | 说明 |
|---|---|
| 参数名 | `WB_LOG_LEVEL` 是生效值；`WB_LOG_LEVEL_DEFAULT` 是 `start-server.cmd` 顶部的兜底默认值 |
| 取值范围 | `info` / `warn` / `error` / `silent`，大小写不敏感、首尾空格忽略；`debug`/`trace`/`verbose` 等价 `info`，`warning` 等价 `warn`，`fatal` 等价 `error`，`off`/`none`/`quiet` 等价 `silent` |
| 默认值 | `warn`（不输出 `info` 类日志） |
| 作用范围 | 仅进程 stdout / stderr；控制台网页日志面板、`GET /api/logs`、SSE 与文件落盘始终全量 |
| 不适用 | `scripts/*.mjs`（doctor / probe / diag 直接写 stdout）、`mcp-server.mjs`（诊断写 stderr，stdout 留给 JSON-RPC） |

**优先级**（从高到低）：① 进程环境变量 `WB_LOG_LEVEL`；② `.env` 里的 `WB_LOG_LEVEL`；③ `start-server.cmd` 里的 `WB_LOG_LEVEL_DEFAULT`；④ 代码内置 `warn`。

**为什么拆成两个变量**：`.env` 由 `node --env-file-if-exists` 和 `lib/paths.mjs` 的 `loadDotenv()` 读入，两者都**不覆盖已存在的环境变量**。脚本若直接写 `WB_LOG_LEVEL`，它就会永远压住 `.env`，变成「改了 `.env` 没反应」。拆名后脚本只提供兜底值。非法值回落 `warn` 并打一行 `[WARN ] WB_LOG_LEVEL="..." 不是合法级别`，不静默。

调用示例：

```bat
:: ① 改脚本兜底默认（改一行，双击即生效）
set "WB_LOG_LEVEL_DEFAULT=info"

:: ② 临时开 info 排查，不动任何文件
set WB_LOG_LEVEL=info && start-server.cmd

:: ③ PowerShell
$env:WB_LOG_LEVEL = 'error'; .\start-server.cmd

:: ④ 写进 .env，对所有启动方式生效
WB_LOG_LEVEL=info

:: ⑤ 完全静音，只在控制台面板看日志
WB_LOG_LEVEL=silent
```

`createLogger()` 不传 `level` 时仍是 `info`（等于不过滤），只有 `server.mjs` 会传值；不改任何 `logger.info/warn/error` 调用点。当前级别可从 `GET /api/status` 的 `config.logLevel` 读到。

> 默认 `warn` 下，启动横幅（`网关已启动 http://...`、`项目根 ... 数据目录 ...`）不再打印，窗口在 `starting gateway...` 之后保持安静，这是预期行为、不是启动失败。确认存活看控制台页面或 `GET /healthz`。

### 3.2 日志落盘（`LOG_DIR` / `LOG_KEEP_DAYS`）

内存环形缓冲只有 300 条，进程一旦被强杀就全部消失——这正是「服务莫名中断、翻不到任何报错」的根源。所以每条日志同时追加到文件：

| 项 | 说明 |
|---|---|
| 目录 | `LOG_DIR`，相对路径按项目根解析，默认 `logs/`；不存在自动创建 |
| 文件 | `gateway-YYYY-MM-DD.log`，按本地日期切分，跨天自动换文件 |
| 格式 | `2026-11-10 01:46:47.188 [INFO ] 网关已启动 ...` |
| 保留 | `LOG_KEEP_DAYS`，默认 7 天，启动时清理；`0` 表示不清理 |
| 级别 | 与 `WB_LOG_LEVEL` **无关**：设成 `silent` 只闭嘴，文件照写 |
| 失败降级 | 目录不可写时只在启动阶段提示一次，之后退回纯内存，不影响服务 |

排查「又断了」的标准动作：

```powershell
Get-Content logs\gateway-$(Get-Date -Format 'yyyy-MM-dd').log -Tail 50
```

- 末尾是 `收到 SIGINT/SIGHUP 信号` → 正常的控制台关闭流程终止（人为或宿主退出）；
- 末尾是 `uncaughtException` / `unhandledRejection` → 代码层问题，栈里直接指位置；
- **末尾是正常业务日志、戛然而止、没有任何退出记录** → 被 `TerminateProcess` 强杀，几乎都是宿主 Job Object 回收（见 §2.1）。

由 `gateway.cmd` 拉起的实例是隐藏窗口、没有控制台，stdout 不会出现在任何窗口里，排障一律看文件。

---

## 4. 自检工具

发布版本不带测试脚本（开发期回归用例已剥离），仓库保留五个运维自检入口：

| 命令 | 作用 |
|---|---|
| `npm run doctor` | 配置自检：监听地址、鉴权前缀、账号库、`GATEWAY_API_KEY`、模型白名单 |
| `npm run doctor:live` | 追加真实连通性：登录态探活 + 一次最小出图 |
| `npm run probe` | 通道探针：确认上游图像 / 视频 / 文本路由仍在、参数形状没变（`--text` 额外跑一次最小流式对话） |
| `npm run replay:chat -- <文件>` | 11128 复现器：把落盘请求体**逐字节**直连上游（不经网关归一化），先确认能否复现，再 `--messages` / `--tools` / `--no-tools` / `--effort` 做单变量二分 |
| `npm run diag:channel -- <文件>` | 11128 定位器：按「角色 → 结构 → 内容」三层走，角色不在白名单直接判定且零请求，最后给 `CHANNEL_REWRITES` 写法 |

`start-server.cmd` 会自动先跑 `doctor`，未通过即中止启动。本地自检只覆盖配置与本地逻辑，真实上游需 `doctor:live` 与控制台「探活」确认。

---

## 5. `start-server.cmd` 一闪而过 / `.cmd` 编码约定

脚本在所有失败分支都会 `pause`，所以「窗口直接消失」基本只有一种原因：**文件本身被编辑器存坏了**。

| 症状 | 原因 | 处理 |
|---|---|---|
| 窗口一闪而过、看不到任何输出 | `.cmd` 被存成 **LF** 行尾 | 改回 CRLF（仓库已用 `.gitattributes` 锁定；手工可 `unix2dos start-server.cmd`） |
| 提示文字乱码 | 文件被存成 **UTF-8** | 改回 ANSI(GBK)，中文 Windows 控制台默认 936 |
| `找不到可用的 node` | 本机无 node 或不在 PATH | 装 Node.js 20.6+，或设 `WB_NODE=<node.exe 绝对路径>` |
| 提示 `bad option` | node 版本低于 20.6 | 升级 node |

机制：`cmd.exe` 按 CRLF 切分批次行，纯 LF 时会把相邻行错位拼接，导致注释里的中文碎片、`cd /d`、`"%NODE%"` 被当成命令执行，脚本在跑到 `pause` 之前就退出——与业务逻辑无关。

**维护约定**：改 `.cmd` / `.bat` 必须保持 **CRLF + ANSI(GBK)**。用会把行尾改成 LF / 编码改成 UTF-8 的工具直接保存，就会重现该故障；推荐用 Python `open(...,'wb')` 写 `str.encode('gbk')` 并强制 `\r\n`。

---

## 6. 故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| 点「打开登录页并等待结果」没反应、也没有新标签页 | ① 进程仍是旧版本，`/api/oauth/start` 返回 404；② 浏览器拦截弹窗 | 先看页面顶部是否有「服务端 vX 与页面 vY 不一致」红条；有就重启网关。没红条则点「复制登录链接」手动打开 |
| 页面顶部提示版本不一致 | 改了代码但进程没重启（Node 不会热加载） | 在运行网关的终端 `Ctrl+C` 再 `npm start`；Windows 双击 `start-server.cmd` 同样有效 |
| 登录页打开了，但控制台一直「等待登录…」 | 还没在页面上完成登录；或登录页要求客户端环境 | 完成登录即可；超时后重新点一次，日志里能看到每次轮询 |
| 登录成功后账号立即变「已过期」 | token 权限或环境不匹配（如企业域） | 点「探活」看具体报错；企业账号可手动填「域」再保存 |
| 想登另一个账号却没新增 | 当前浏览器旧会话抢先消耗一次性 state | 用「生成链接（无痕登其他号）」，见 [ARCHITECTURE.md §3.1](ARCHITECTURE.md) |
| `npm run doctor -- --live` 报连不上 | 网关没启动，或 `API_HOST/API_PORT` 与访问地址不一致 | 先 `npm start`，再核对 `.env` 里的端口 |
| 改了模型名却没生效 | 进程启动时才读取 `DEFAULT_IMAGE_MODEL` / `DEFAULT_VIDEO_MODEL` / `DEFAULT_CHAT_MODEL` | 改 `.env` 后重启；或请求体里直接带 `model` 覆盖（图像受白名单约束） |
| 视频一直 `in_progress` | 上游排队或模型资源紧张 | 用 `GET /v1/videos/{taskId}` 继续等；超过 10 分钟网关返回 `VIDEO_TIMEOUT`，但任务不会丢 |
| 跑一段时间后自己消失，8787 不再监听，且没有任何报错 | 进程被宿主 Job Object 连带回收，不是代码崩溃；退出码通常 `0xFFFFFFFF` | 改用 `gateway.cmd` 在独立窗口启动。查 `logs/gateway-*.log` 末尾：无退出记录即被强杀 |
| 启动后立刻退出，日志只有「端口已被占用」 | 已有实例在跑（含旧窗口残留） | `Get-NetTCPConnection -LocalPort 8787` 找 PID 后 `Stop-Process -Id <PID>`；或改 `API_PORT` 跑第二实例 |
| 文本请求返回 `code:11101` | 有人直接打上游且没带 `stream:true` | 走网关即可——网关永远发流式，对外按需拼装 |
| 文本返回 `code:11128` / `CHANNEL_BLOCKED` | 三种成因：① 非法角色 `developer`（必被拦，与内容无关）；② 首行精确句；③ 全文 100+ 字符跨句字面片段。与账号、额度、网络无关 | 先看 `npm run diag:channel` 的角色层结论。① 已由 v2.5.7 自动降级（`developer → system`，不受 `CHANNEL_COMPAT` 控制）；②③ 保持 `CHANNEL_COMPAT=1`，内置 `CHANNEL_REWRITES` 已覆盖已知词条，被驳回还会自动换「句界重排」深度归一化重试一次。仍失败就是新词条：把原句加进 `CHANNEL_REWRITES`（`原串=替换词`）后重启；`CHANNEL_DEEP_RETRY=0` 可关闭自动重试 |
| 视频返回 `14407 route config not found` | 该模型在当前账号 / 灰度下没开通 | 换 `/api/models` 里「视频模型」一组的其它 id，或换 `minimax-video-h3` |
| 上游报「使用量已超出频率限制」 | `账号 × 模型` 双维度配额，与 IP 无关 | 换模型 / 换档位立刻绕过；单纯切账号不保证解锁。见 [ARCHITECTURE.md §5.5](ARCHITECTURE.md) |
| 上传返回 413 `本次上传超过 N MB 上限` | 整次请求超过 `UPLOAD_MAX_MB`（默认 64 MiB，含 multipart 开销） | 调大 `UPLOAD_MAX_MB` 后重启；或分几次传（uguu 单文件上限 128 MiB） |
| 上传返回 502 `无法连接 uguu（ENOTFOUND/ECONNREFUSED）` | 网关所在机器不能直连外网；Node 的 `fetch` 不读 `http_proxy` | 换能直连的网络，或在本机做透明代理；curl 能通不代表网关能通 |
| 上传记录突然空了 | 记录只存内存：重启即清空；或已过 TTL 被清理 | 属预期行为；要长期保存地址请自己落库 |
| 同一个文件第二次上传仍请求了 uguu | ① 剩余有效期低于 `UPLOAD_REUSE_MIN_SEC`；② 记录被 LRU 淘汰或进程重启；③ 文件字节并不完全相同 | 看响应里的 `cacheHits` 与 `reason`；阈值设为 0 可「未过期就复用」 |
| `cache.collisions` 大于 0 | SHA-256 相同但大小不同，通常是上游 / 客户端异常 | 查运行日志里的碰撞 warn；旧记录仍在列表可按 id 取，但不再被 hash 命中 |
| 图像返回 `14402 output image size is not supported` | `size` 超出上游约束（宽高 ∈ `[512,2048]`，乘积 ≤ `1024×1024`） | 不扣费，直接改 `size`；或只传 `aspect_ratio`，让网关按约束现算 |
| 新加的账号一直不被消耗，总是反复用列表前几个 | 默认选号排序 `order=list` 按 `data/accounts.json` 列表顺序，健康时 sticky 一直复用同一个账号 | 在控制台「账号池」面板把排序改为 `smart`（过期优先+余额兜底），或调用 `POST /api/pool` 传 `{"mode":"sticky","order":"smart"}`。见 §6.1 |

### 6.1 账号池选号顺序（`sticky` + `order`）

`mode=sticky`（唯一默认自动策略）负责「健康就不换号、失败才切下一个并继续粘住」；`order` 是与之正交的排序开关，决定**首次选号**与**失败切换**的候选顺序，持久化在 `data/pool.json`：

| `order` | 含义 | 适用场景 |
|---|---|---|
| `list`（默认） | 按 `data/accounts.json` 列表顺序 | 兼容旧行为；新账号追加在列表尾部时长期轮不到 |
| `credits` | 剩余积分多的优先 | 想让高余额账号承担主要负载 |
| `expiring` | 30 天内最早到期的优先 | 有明确过期时间、优先消耗临期积分 |
| `smart`（推荐） | 30 天内到期且剩余 ≥ 100 credit 的账号按到期时间升序优先；临期尾量与无到期数据靠后 | 兼顾「别浪费快过期积分」与「别把小额尾量卡在首位」 |

排序复用 `CreditsService` 的余额缓存与 30 天到期索引，**不逐请求打上游计费接口**；切换 `order` 会清空 sticky 映射使新顺序立即生效。控制台与 `/api/pool` 均可热切换，无需重启；`X-Account` 请求头始终优先于自动策略，不做池化。详见 [API.md §8.3](API.md)。

**排查顺序建议**：先看页面顶部横幅（版本 / 过期），再看控制台「运行日志」（每条请求与续期都有记录），最后才去翻上游协议。

---

## 7. 风险与边界

1. **合规**：`/v2/*` 是产品内接口，不是开放 API。包装自用可以，对外分发或转售可能违反服务条款。使用前请自行确认适用条款。
2. **凭证即身份**：`accessToken` / `refreshToken` 属个人凭据，泄漏等于账号被接管。控制台不显示明文，但没有硬件级隔离。
3. **续期不是万能**：`refreshToken` 本身也会过期，届时必须人工换 token——这是设计边界，不是 bug。
4. **协议漂移**：上游改字段、改头、改分支都会让网关失效；本地自检只覆盖配置与本地逻辑，真实上游需 `npm run doctor:live` 与「探活」确认。
5. **额度共享**：所有调用方共用账号额度，网关只做汇总统计，不提供租户级配额。
6. **并发**：未内置限流，高并发会被账号级风控拦截。
7. **签到与余额都是产品内接口**：`/billing/meter/*` 同样是客户端在用的内部接口，不是对外开放的积分 API。自动每天定时领取属于脚本化使用个人账号，账号数量多、频率高时同样有被风控或判定异常的风险，自行权衡。余额查询有 60s 缓存，正常使用不会形成压力。
8. **视频比图片贵得多**：实测 `kling-video-v3` / 720P / 3 秒一条消耗 **77.14 credit**，而普通对话几乎为 0。默认「等到成片」意味着一次调用可能占用连接数分钟，且失败重试会重复扣费——上线前想清楚超时与重试策略。
9. **视频 URL 有时效**：COS 预签名链接会过期，生成后要立刻下载或转存，别把 URL 当永久资产存起来。
10. **上传即公开**：uguu.se 的链接任何拿到的人都能访问，且无删除接口，别传敏感文件。
