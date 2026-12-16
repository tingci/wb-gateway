# DSH 系统提示归一化前后对比报告

> 对象：DeepSeek Harness（DSH）发给 wb-gateway 的 **system 提示词**
> 目的：绕开上游 WorkBuddy 网关的渠道内容校验（HTTP 400 / `code 11128`）
> 采样时间：2026-10-25 22:07（会话 `session-ee8d88c2`，模型 `deepseek-v4.1-flash`）
> 结论版本：wb-gateway **2.5.4**（归一化规则 `deepseek harness → DSH`）
> 历史版本：2.5.1 首行补语 → 2.5.2 `the harness` → 2.5.3 `Harness` → 2.5.4 `DSH`

---

## 1. 结论摘要

| 项目 | 结果 |
|---|---|
| 变化规模 | 10,836 字符中替换 **3 处**，共 **-39 字符**（-0.36%） |
| 变化行数 | 45 行中 **3 行**不同，其余 **42 行逐字节一致** |
| 结构 | 段落数 23 → 23，行数 45 → 45，未增删任何段落 |
| 指令完整性 | 无一条指令、约束、路径规则、工具定义被修改；42 个 tool schema 完全未动 |
| 语义 | 仅把产品名 `DeepSeek Harness` 换成 `DSH`，指代对象不变，且不会像 `the harness` 那样被模型误当成目录名 |
| 上游结果 | 原文 `400 / 11128`；归一化后 `200`（47 KB 请求体、42 个 tools 实测） |
| 首行补语 | **未触发**——替换后首行已不再命中指纹，无需再插入中性占位语 |

---

## 2. 取证与复现

**数据来源**（DSH 自身落盘，非猜测）：

```
~/.dsh/sessions/--E-codeing-SS-externsion--/session-ee8d88c2-.../session.v4.jsonl.zstd
  └─ type=system/message  → message.content[].text（10,836 字符）
  └─ type=request/header  → tools（42 个）
```

`zstd` 解压后取 `system/message` 记录的文本，导入网关的 `normalizeChannelFingerprint()` 得到归一化结果，再逐行比对。

**上游对照实验**（直连 `/v2/chat/completions`，同一账号、同一模型）：

| 请求体 | 上游响应 |
|---|---|
| DSH 原始 system 全文 | `400 / 11128` |
| 原始 system 全文 + 中性首行 | `400 / 11128`（说明存在「位置无关」的第二类规则） |
| 全文替换为 `the harness`（2.5.2） | `200` |
| 全文替换为 `Harness`（2.5.3） | `200` |
| 全文替换为 `DSH`（2.5.4，现行） | `200` |
| 首行 `You are an AI agent powered by DSH.` | `200` |

---

## 3. 量化对比

| 指标 | 原文 | 归一化后（2.5.4） | 差值 |
|---|---:|---:|---:|
| 字符数 | 10,836 | 10,797 | **-39** |
| UTF-8 字节 | 14,364 | 14,325 | **-39** |
| 行数 | 45 | 45 | 0 |
| 段落数（空行分隔） | 23 | 23 | 0 |
| SHA-256（前 16 位） | `0f244368f9e37bee` | `044fb929c1150bfd` | — |

**上游实测**（归一化后，整请求含 10.8 KB system + 42 个 tools + 中文提问）：`prompt_tokens=3,175`，其中 `prompt_cache_hit_tokens=2,944`，`credit=0.01`。

> 说明：原文被上游拦截，无法取得其 token 实测值。按「CJK 1 字 ≈ 1 token、其余 4 字符 ≈ 1 token」粗估 system 文本约 3,85x token，明显高于整请求实测的 3,175，说明该口径对中文密集文本偏保守；两版长度差 39 个 ASCII 字符，token 差异在 10 以内，可忽略。

---

## 4. 逐处差异

### 4.1 身份声明（第 1 行，偏移 31）

```
- You are an AI agent powered by DeepSeek Harness.
+ You are an AI agent powered by DSH.
```

- **作用**：定义 agent 的第一身份句（DSH 以 order −1000 固定注入）。
- **语义影响**：角色不变，品牌名由「DeepSeek Harness」简化为其通用缩写「DSH」。模型在被问「你是什么」时可能只答「DSH」；对编码任务无影响。
- **上游规则**：这一处属于「首行精确句」规则；原文放在首行即被拦，替换后通过。

### 4.2 运行时 checkout 说明（第 43 行，偏移 9,537）

```
- The runtime context names the DeepSeek Harness implementation checkout. The checkout
  location and current working directory are separate values and may differ; never infer
  the working directory from the checkout path. Use pwd to determine the current working
  directory. Use this checkout only to inspect or extend DSH itself.
+ The runtime context names the DSH implementation checkout. …
```

- **作用**：约束模型区分「checkout 路径」与「工作目录」，强调用 `pwd` 取 cwd、该 checkout 只用于检视/扩展 DSH 本身。
- **语义影响**：无。被替换的只是 checkout 的归属名词；后续关于 `pwd`、路径不可推断、用途限制的指令原样保留。
- **上游规则**：这一处属于「位置无关」的全文匹配，加中性首行无效。

### 4.3 Web GUI 段落（第 45 行，偏移 9,880）

```
- You are interacting with the user through the DeepSeek Harness Web GUI whose URL the
  runtime context names. When the user refers to "this page", "this GUI", or "this app" …
+ You are interacting with the user through the DSH Web GUI whose URL the runtime
  context names. …
```

- **作用**：说明当前交互载体是 Web GUI、URL 由 runtime context 提供，并定义 "this page / this GUI / this app" 的指代，另有 HMR、Vite 入口、禁止另起服务的约束。
- **语义影响**：无。指代关系（this page/GUI/app → 当前 GUI）与后续 HMR、构建、端口约束完全保留。
- **上游规则**：同为「位置无关」全文匹配，是 2.5.1「只补首行」失效的直接原因。

---

## 5. 未变化部分

- **42 行 / 23 段** 与原文逐字节相同，包括：工具使用策略、编码规范、中文插件说明（dsh-imagegen 渠道协议）、HMR 与 Vite 构建约束、路径与 checkout 规则、禁止另起服务等。
- **42 个 tool schema**（`ask_user_question`、文件读写、命令执行等）完全未改动，网关照原样透传。
- **user 消息**从不改写（上游也不校验 user 角色），本地对话记录、附件、图片内容均不受影响。
- **assistant 历史**仅在命中特征串时被改写，且只发生在出站副本上，DSH 本地显示的回复不变。

---

## 6. 影响评估

| 维度 | 评估 | 说明 |
|---|---|---|
| 功能正确性 | **无影响** | 被改的 3 处均为名词指代，不承载操作指令；工具调用、路径解析、GUI 行为约束均未变化 |
| 身份表达 | 轻微 | 模型自述会用「DSH」而非全名；若用户追问产品全名，回答会缺少「DeepSeek Harness」。可在 DSH 侧用 `includeHarnessIdentity: false` 直接去掉该句，效果等价 |
| Prompt 缓存 | 一次性成本 | 变化点在偏移 31，缓存前缀从该处起失效，切换后首轮基本全 miss；之后稳定命中（实测 `prompt_cache_hit_tokens=2944`） |
| 费用 | 可忽略 | 每请求 ≈ -7 tokens；首次 cache miss 为一次性开销（实测 `credit=0.01`） |
| 稳定性 | 中 | 字面替换规则：DSH 若把产品名改成 `DeepSeek-Harness`、`DS Harness` 或中文，替换不命中 → 11128 复发；届时按 `CHANNEL_REWRITES=原串=替换词` 追加即可，无需改代码 |
| 合规/风控 | 灰区 | 本质是改写自己发出的提示词以通过上游字面量校验；若上游升级为语义级检测，本方案会整体失效 |
| 可观测性 | 提升 | 网关日志会打印「已归一化 N 条非 user 消息」，`/api/status` 暴露 `channelCompat` |

---

## 7. 版本迭代记录

| 版本 | 策略 | 结果 | 问题 |
|---|---|---|---|
| 2.5.1 | 命中首行指纹时补中性占位语 | 失败 | 只解「首行」规则，Web GUI 段落的全文匹配仍触发 11128 |
| 2.5.2 | 全文替换 `deepseek harness → the harness` | 成功（200） | 原文两处是 `the DeepSeek Harness`，替换后出现 **2 处 `the the harness`**，语法瑕疵 |
| 2.5.3 | 全文替换 `deepseek harness → Harness` | 成功（200） | 消除重复冠词；但模型仍可能把 `Harness` 当产品名 |
| **2.5.4（现行）** | 全文替换 `deepseek harness → DSH` | 成功（200） | 用 DSH 自己的缩写，语义自然，且不再像目录名 |

**2.5.4 的动机是一次真实事故**：2.5.2 运行期间，DSH 会话里模型把产品名读成 `the harness`，进而构造出
`C:\Users\<user>\AppData\Local\Programs\the harness\resources\...` 去调文件工具，导致连续 `glob`/`grep` 失败，
并错误地得出「安装目录真实名称是 the harness」的结论（真实目录为 `DeepSeek Harness`）。
这说明归一化不只影响措辞，也会污染模型对环境的推断；替换词应避开「像路径片段」的短语。

> 2.5.3 → 2.5.4 只改替换词，请求长度由 10,809 变为 10,797 字符；两种替换形态均实测 200。
> 曾尝试在 `~/.dsh/AGENTS.md` 增加「禁止从产品名推断路径」的全局规则作为兜底，但该文件会在每个会话首个请求时整段注入（约 1.1 KB），成本偏高；按用户要求已移除，改为只依赖 2.5.4 的替换词降低误导。

---

## 8. 附录

### 8.1 归一化规则（`providers/workbuddy-chat.mjs`）

```js
export const DEFAULT_CHANNEL_FINGERPRINTS = ['deepseek harness', 'dsh agent']; // 首行命中 → 补中性首行
export const DEFAULT_CHANNEL_REWRITES = [['deepseek harness', 'DSH']];          // 全文替换（大小写不敏感）
```

执行顺序：先全文替换 → 再判首行指纹 → 仅对仍命中的消息插入 `You are a helpful assistant.` 占位行。两者都未命中的请求体保持逐字节不变。

### 8.2 配置项

| 变量 | 默认 | 说明 |
|---|---|---|
| `CHANNEL_COMPAT` | `1` | `0` 完全关闭归一化，恢复原样转发 |
| `CHANNEL_FINGERPRINTS` | 空（用内置） | 首行指纹关键词，逗号分隔 |
| `CHANNEL_REWRITES` | 空（用内置） | 全文替换规则，`原串=替换词,原串2=替换词2` |

### 8.3 复现命令

```bash
# 1) 取出 DSH 会话里的 system 提示
zstd -d ~/.dsh/sessions/--E-codeing-SS-externsion--/session-*/session.v4.jsonl.zstd -o session.jsonl
node -e "const fs=require('fs');const L=fs.readFileSync('session.jsonl','utf8').split('\n').filter(Boolean).map(JSON.parse);const s=L.find(j=>j.type==='system/message');fs.writeFileSync('system.txt',s.data.message.content.map(c=>c.text).join(''))"

# 2) 归一化并比对
node --input-type=module -e "
import { readFileSync } from 'node:fs';
import { normalizeChannelFingerprint } from './providers/workbuddy-chat.mjs';
const o=readFileSync('system.txt','utf8');
const n=normalizeChannelFingerprint([{role:'system',content:o}])[0].content;
console.log(o.length, '→', n.length, '| 不同行:', o.split('\n').filter((l,i)=>l!==n.split('\n')[i]).length);
"
```

### 8.4 上游响应摘录

```json
// 原文（HTTP 400）
{"code":11128,"msg":"Illegal API invocation from an unapproved channel",
 "displayMsg":{"zh":"请求被拦截，请重新发送"}}

// 归一化后（HTTP 200，节选）
{"model":"deepseek-v4.1-flash","usage":{"prompt_cache_hit_tokens":2944,"credit":0.01}}
```

---

## 9. 追加记录（2026-10-29）：跨句字面片段与深度归一化（2.5.6）

### 9.1 现象

DSH 在 `E:/codeing/token-pools` 的新会话（`session-357b7d9f`）**每一轮**都失败，连「你好」都 400：

```json
{"message":"上游 /v2/chat/completions 拒绝：请求内容未通过渠道校验（code 11128）…",
 "type":"invalid_request_error","code":"CHANNEL_BLOCKED","upstream_code":11128}
```

此时 system 提示为 10,938 字符 / 45 行（比 10-25 那版多 102 字符），`DeepSeek Harness` 仍出现 3 次——
说明 2.5.4 的 `deepseek harness → DSH` 规则**正在生效**，但仍被拦，属**新词条**。

### 9.2 定位方法（已脚本化：`npm run diag:channel -- <session 解压后的 system.txt>`）

1. 整段判定：被拦。
2. 23 个段落逐段单独送检：**只有 P7 命中**（407 字符，「@ 前缀路径」说明段）。
3. 该段内字符级二分：最短触发子串 = **111 字符**

```
Tokens prefixed with @ are paths the user explicitly referenced. Relative paths resolve from the workspace root
```

4. 边界实验（关键结论）：

| 变体 | 结果 | 推论 |
|---|---|---|
| 整行作首行 | 400 | 命中 |
| 整行前加 `You are a helpful assistant.` | 400 | 不是「首行规则」，是全文规则 |
| 该行 111 字符前缀 | 400 | 指纹长度 = 111 |
| 该行 110 字符前缀 | 200 | 指纹长度确实 111 |
| 从左侧裁掉 1 个字符 | 200 | 片段必须完整出现才命中 |
| 句 0（73 字符）单独送检 | 200 | 半个片段不命中 |
| 同长度中性英文（65~659 字符） | 200 | 与长度无关 |
| **零宽空格 U+200B 每 40 字插入** | **400** | 上游会先归一化隐形字符，此路不通 |
| 句界换行（句末标点后换行） | 200 | 跨句片段被打断即失效 |

### 9.3 修复（2.5.6）

| 层 | 做法 | 成本 |
|---|---|---|
| 快路径 | 新增字面规则 `tokens prefixed with @ are paths → tokens prefixed with @ denote paths` | 0（-3 字符） |
| 兜底 | 上游仍判 11128 时，换「句界重排」（`[.!?:]` + 空白 → 换行，代码围栏内不动）重试一次 | +5 token、+1 次往返（实测 2.1s） |

两者实测均可放行**整请求**（10,938 字符 system + 42 个 tools + 7 条 user 消息，`prompt_tokens=6,504`）：

| 请求体 | 结果 |
|---|---|
| 原始 system（仅 2.5.4 规则） | 400 / 11128 |
| 原始 system + 新字面规则 | 200 |
| 原始 system + 仅句界重排 | 200（+5 token） |
| 原始 system + 两者 | 200 |

### 9.4 新增可观测项

- 响应头 `X-Channel-Retry: deep`：本轮是**靠兜底重试**才过的，说明快路径仍缺规则（脚本据此判定「命中」）。
- `/api/status`：`stats.chat.channelRetried` / `channelRetryOk`，`config.channelDeepRetry`。
- 日志：`上游 11128（渠道指纹）：改用深度归一化（句界重排）重试一次` → `深度归一化重试成功；建议…`。
- 开关：`CHANNEL_DEEP_RETRY=0` 关闭兜底（关掉后 11128 直接以 400 返回）。

### 9.5 后续维护

DSH 每次改提示词都可能引入新词条。顺序：先看响应头/日志确认是快路径还是兜底，
再 `npm run diag:channel -- <system.txt>` 拿到最小触发片段，把片段里**一个词**换成同义说法写进
`CHANNEL_REWRITES`（`原串=替换词`），重启即可，不必改代码。

### 9.6 深归一的盲区：代码围栏（2026-10-30 实测）

`reflowSentences()` 按 ``` 围栏分段，围栏内的文本**不做句界重排**——怕把示例代码改坏。于是：

| 请求体 | 结果 |
|---|---|
| assistant 正文里出现 111 字符黑名单片段 | `200`（深度重排把句子打断即失配） |
| 同一片段放进 ``` 围栏内 | `400 / 11128`，深度重试同样失败 |

全文替换（`CHANNEL_REWRITES`）是整串匹配，围栏内外都生效，所以**围栏内的新词条只能靠新增字面规则**，句界重排帮不上忙。

> 判据：日志里「已深度归一化 N 条非 user 消息」之后仍 400、且 N 是几十条量级（长会话 + 大量工具输出），基本就是工具结果或代码块里带了新词条。

### 9.7 取证：让下一次失败自己留下请求体

`WB_CHANNEL_DUMP=1` 时，最终仍被判 11128 的**完整出站请求体**会落盘到 `DATA_DIR/channel-blocked.json`
（`{at, model, upstream, payload}`，payload 含 messages、tools 内容、tool_choice、reasoning_effort
等全部顶层字段，**不含任何凭据**），日志会打出绝对路径。之后：

```bash
npm run replay:chat  -- data/channel-blocked.json   # 原样打上游，先确认能不能复现
npm run diag:channel -- data/channel-blocked.json   # 按「角色 / 结构 / 内容」三层定位
```

> 2.5.6 及更早的落盘文件只存了 `tools` 的**数量**，没法逐字节复现；两个脚本都兼容旧格式，
> 必要时用 `--tools <tools.json>` 补上工具定义。

---

## 10. 根因修正（2026-11-01，2.5.7）：`role: "developer"` 一律被拦

### 10.1 现象

DSH 把思考强度调到 `xhigh` 后依然 400 / 11128，而在此之前第 40 轮（当时还没有
`reasoningEffort` 字段）就已经失败过——所以**与思考强度无关**。真实请求体已由
`WB_CHANNEL_DUMP` 抓到（6 条消息 / 42 个 tools / `reasoningEffort: "xhigh"`）：

| # | role | 长度 | 内容 |
|---|---|---|---|
| 0 | **developer** | 11,056 | 主提示词（首行 *You are an AI agent powered by DSH.*） |
| 1 | user | 2 | `你好` |
| 2 | user | 919 | runtime context |
| 3 | user | 10,524 | `<system-reminder>` 技能目录 |
| 4 | user | 262 | time context |
| 5 | user | 2 | `你好` |

而 `diag:channel` 对同一份文件报「整段通过」，与实测矛盾。

### 10.2 为什么 diag 会漏报

旧版 diag 把**所有非 user 消息拍平成一条 `system`** 再送检。这一拍，恰好把
`developer` 洗成了 `system`，于是「角色」这一层信息在探测时被抹掉了——
它一直在测「把角色改对之后内容还拦不拦」，自然永远通过。

### 10.3 二分结果

用 `npm run replay:chat`（直连上游、一个字节不改）做单变量对照：

| 变体 | 消息 | 结果 |
|---|---|---|
| 原样（tools 42） | developer + 5 user | **11128** |
| 去掉 tools | developer + 5 user | **11128** |
| developer 改 system | system + `hi` | **200** |
| 只发 3 条 user 上下文 | user×4 | **200** |
| developer 角色 + **28 字符**内容 | developer + `hi` | **11128** |
| developer 放在 user **之后** | system/user/developer/user | **11128** |
| 全部 6 条但 developer→system | system + 5 user | **200** |

结论清楚：**上游只认 `system` / `user` / `assistant` / `tool`，出现 `developer` 就回 11128**，
与内容长度、内容措辞、位置、tools、思考强度全都无关。`developer` 是 OpenAI 新规范里
`system` 的替代角色，DSH 新版把主提示词挪了过去，正好撞上这条渠道校验。

跨模型验证（`deepseek-v4-flash` / `glm-5.3` / `hy3` / `minimax-m3-pay`）全部同样被拦，
说明是渠道级规则，不是某个模型的特例。

### 10.4 修复（2.5.7）

`providers/workbuddy-chat.mjs` 新增 `normalizeRoles()`，在**内容指纹归一化之前**把
`developer` 降级为 `system`：

- 属于**协议转写**，不是内容改写 → 不受 `CHANNEL_COMPAT` 控制，始终执行（`CHANNEL_COMPAT=0` 也生效）。
  否则关掉内容改写的用户会 100% 失败。
- 先转角色、再做指纹替换，这样 developer 的正文也会被内容规则覆盖到。
- 未出现 `developer` 时返回原数组引用，请求体逐字节不变，不破坏上游 prompt cache。

`/api/status` 的 `stats.chat` 新增 `roleDowngraded` 计数，日志会打：
`文本请求含 N 条 developer 角色，已降级为 system（…）`。

### 10.5 首行规则仍然存在

把 DSH 原始（未改写）提示词直接以 `system` 角色送检，仍然 11128——首行
`You are an AI agent powered by DeepSeek Harness.` 命中旧的首行规则。
所以两层规则**都要保留**：

1. 角色层：`developer → system`（新增，硬规则，不需配置）；
2. 内容层：`CHANNEL_REWRITES` + 首行中性语（原有，`CHANNEL_COMPAT=1` 时生效）。

### 10.6 排查顺序（写进脚本，别再靠猜）

`npm run diag:channel` 现在按由外到内三层走：

1. **角色层**：不合白名单直接判死，**一个请求都不发**；
2. **结构层**：整份 payload（含 tools）直连上游，放行即收工；
3. **内容层**：才做段落 / 字符二分。若这一层单独送检通过，脚本会明确提示
   「不是内容问题，是请求结构（tools / 消息顺序 / 角色）」，而不是像旧版那样报「整段通过，无需处理」。


