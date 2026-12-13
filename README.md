# B站首页美食过滤器

在首页推荐**渲染之前**把美食类视频拿掉，可选低频自动“不感兴趣”。不修改账号设置，不影响其他页面，不需要每天手动操作。

- 脚本：`bilibili-food-filter.user.js`（Tampermonkey / Violentmonkey 用户脚本）
- 适用：`https://www.bilibili.com/` 首页推荐流
- 实测账号：2026-11-30，登录态，108 条推荐样本

---

## 1. 安装

1. 浏览器安装 **Tampermonkey**（Chrome / Edge 商店均可）或 **Violentmonkey**。
2. 打开扩展面板 → “添加新脚本” → 删除模板内容 → 粘贴 `bilibili-food-filter.user.js` 全文 → `Ctrl+S` 保存。
   - 也可以把 `.user.js` 文件直接拖进浏览器窗口，扩展会弹出安装页。
3. 打开/刷新 `https://www.bilibili.com/`，左下角出现 `🍜 已过滤 N` 即生效。

脚本通过 `@grant none` 运行在页面上下文，只读取页面自身的登录态，不额外保存 Cookie，不发往任何第三方域名。

## 2. 四种能力

| 能力 | 默认 | 说明 |
|---|---|---|
| 隐藏美食卡片 | 开 | 首屏、滚动加载、换一换都会处理；实测删条目后网格自动重排，不留白 |
| 分区校验 | 开 | 对不确定的卡片查一次视频分区（`tid`），美食区才隐藏；一个视频只查一次，本地永久缓存 |
| 大模型判定 | 关 | 把标题批量发给 OpenAI 兼容接口，让模型判断是否美食；结果按 bvid 缓存，一个视频只花一次钱 |
| 自动“不感兴趣” | 关 | 需要对**分区或大模型已确认是美食**的条目提交负反馈；有每日上限与随机间隔 |

判定优先级：**大模型 > 分区 > 关键词**。大模型判为不是美食时会还原关键词的误判（例如标题像美食、实际是故事片的“蛋糕店”）。

### 大模型判定怎么配

1. 点左下角徽标打开面板 → 勾选“启用大模型判定”。
2. API 地址填 OpenAI 兼容的 base（不带 `/chat/completions`）：
   - DeepSeek：`https://api.deepseek.com/v1`
   - OpenAI：`https://api.openai.com/v1`
   - SiliconFlow：`https://api.siliconflow.cn/v1`
   - 阿里千问兼容模式：`https://dashscope.aliyuncs.com/compatible-mode/v1`
   - Moonshot：`https://api.moonshot.cn/v1`
   - 本地 Ollama：`http://localhost:11434/v1`
3. 填 API Key（只存本机 `localStorage`），点“获取模型”，下拉选择。
4. 点“测试判定”，应显示：`烤鸡=美食 / 三角洲=非美食(对)`。

**跨域限制**：面板用的是页面内 `fetch`，服务必须允许 `https://www.bilibili.com` 跨域。上面几家实测都行；智谱 `open.bigmodel.cn` 没有返回 CORS 头，会报 `Failed to fetch`，需要本地代理。

**关于 JEv（TypeSafe Jev）**：它是 MCP 工具（stdio），不是浏览器可直接调用的 HTTP 接口；底层走 TypeSafe / OpenRouter `/alpha/decisions`，也不是 OpenAI 兼容协议，所以不能直接填进 API 地址。要用 JEv 有两条路：

- 在本机跑一个很小的 OpenAI 兼容桥（把 `/v1/chat/completions` 转发到 JEv 的 decisions 接口），面板填这个桥的地址；
- 或者把 JEv 当离线批量标注器：先用它跑一批真实标题，把结论固化成 `upBlacklist` / `extraKeywords`，日常浏览就不需要再调模型。

### 为什么默认关闭自动负反馈

实测 `POST /x/web-interface/feedback/dislike` 在**未登录、csrf 随便填**的情况下也返回 `{"code":0,"message":"OK"}`。也就是说：

- 返回成功 ≠ 反馈真的被记录；
- 无法通过响应判断是否生效；
- 批量自动提交属于非人类行为，频率高时有风控风险。

所以它只能作为“长期驯化”的辅助手段。建议顺序：

1. 先只开“隐藏”，用两三天；
2. 把“自动不感兴趣”切到 **仅记录**，在控制台看 `[BFF] would-dislike` 的标题是否都是真美食；
3. 确认误判可接受后，再切 **开启**（默认每天最多 10 条）。

## 3. 怎么确认它工作正常

打开 F12 控制台：

```js
__bff.state          // { total, matched, disliked, ... }
__bff.log            // 最近 100 条判定：标题、分数、命中词、动作
__bff.test('山姆新品全部买一遍')   // 手动测一条标题
__bff.tid('BV1xxxxxxxxx')          // 查某个视频缓存的分区
__bff.config                       // 当前配置
__bff.set('strict', false)         // 临时关掉分区校验
__bff.sweep()                      // 立即重扫一遍 DOM
```

判定日志里的 `action` 含义：

- `hide-dom`：关键词命中，直接隐藏
- `hide-tid`：关键词没命中，分区确认是美食后补杀
- `unhide-tid`：关键词命中但分区证明不是美食，已还原
- `hide-fetch`：在接口响应里删除，页面根本不会渲染
- `would-dislike`：仅记录模式，未发送
- `skip-not-login`：未登录，跳过负反馈

## 4. 配置

配置持久化在 `localStorage['bff:config:v1']`，也可以直接改：

```js
__bff.set('upBlacklist', ['某美食UP主', '12345678']); // 名字片段或 mid，命中直接隐藏
__bff.set('titleWhitelist', ['游戏', '三角洲']);        // 标题含这些词一律保留
__bff.set('extraKeywords', ['螺蛳粉', '探店']);         // 追加关键词
__bff.set('extraNegative', ['吃亏', '菜单栏']);         // 追加"例外词"（命中降分）
```

完整默认值：

```js
{
  hide: true,
  strict: true,
  dislike: 'off',        // off | dry | on
  maxPerPage: 0,         // 0 = 不限（v1.4.1 起强制为 0）
  maxPerDay: 0,          // 0 = 不限（强制）
  backfillMax: 0,        // 0 = 不限（强制）
  minGapMs: 3000,
  maxGapMs: 8000,
  showBadge: true,
  extraKeywords: [],
  extraNegative: [],
  upBlacklist: [],
  titleWhitelist: []
}
```

> v1.4.1 起，`maxPerPage` / `maxPerDay` / `backfillMax` 在加载时会被**强制写成 0（不限）**，覆盖 localStorage 里的旧值。若要恢复限额，需要改代码里的强制段，而不是改配置。

## 5. 实现要点（维护时看）

1. **首屏是 SSR**：HTML 里已经渲染好卡片，数据在 `window.__pinia.feed`，不经过 `fetch`。只 hook `fetch` 会漏掉首屏。
2. **滚动/换一换走 `fetch`**：`/x/web-interface/wbi/index/top/feed/rcmd`，响应 `data.item[]` 带 `id`(aid)、`bvid`、`owner.mid`、`track_id`、`title`。卡片 DOM 里没有这些字段。
3. **美食分区 tid**：`{76, 211, 212, 213, 214, 215}`。首页接口不返回分区，只有 `/x/web-interface/view?bvid=` 返回 `tid`（`tname` 为空）。
4. **节点会被复用**：Vue 虚拟列表会把同一个卡片节点换绑到新视频，且可能只改文本节点。所以清扫必须幂等 + 监听 `characterData` + 2.5 秒兜底全扫。
5. **不能只用关键词**：真实样本里关键词只覆盖 2/7 的美食，剩下 5 条靠分区补杀；“蛋糕店”这类标题则会被分区证伪并还原。

## 6. 已知限制

- 只处理**首页推荐**。搜索页、热门页、播放页相关推荐不在范围内（需要的话可把 `isHome()` 放开并补选择器）。
- 分区属于“三农”“户外”“美食”边界的内容（赶海、采菌子、种植）按 B 站自己的分区判断，可能保留。
- 分区查询每个视频一次，单页上限 40 次；超出的卡片只靠关键词，准确率会降。
- B 站前端改版会改类名与接口字段，脚本需要跟着更新；核心兜底是 `hide-tid`，只要 `tid` 体系不变就能工作。
- 广告卡、直播卡、番剧卡不处理。

## 7. 回滚

- 关闭：Tampermonkey 里禁用/删除脚本，刷新页面。
- 临时关闭隐藏但保留统计：面板里取消“隐藏美食卡片”。
- 清空统计与缓存：`localStorage.removeItem('bff:state:v1'); localStorage.removeItem('bff:tid:v1');`
- 调试开关（所有卡片都判定为美食，用于验证链路）：`localStorage['bff:force-all']='1'`，用完记得删。

## 8. 常见问题

### 面板显示“反馈 0”，但“今日命中”很大

按顺序检查三件事：

1. **模式是不是“关闭”**。默认是关闭的，面板统计行会显示 `反馈 0（关闭）`。
   下拉切到“开启”后，已隐藏的卡片会在下一轮清扫时补发，不需要刷新。
2. **是否登录**。看统计行有没有 `未登录跳过 N`。
   脚本用 `/x/web-interface/nav` 判断登录态，`bili_jct` 取 CSRF；**不再依赖 `SESSDATA`**（它是 HttpOnly，页面 JS 读不到）。
3. **是否到上限**。默认单页 6 条、每天 10 条，超出会显示 `超上限 N`。

### v1.3.1 修复了什么

- 修复：`isLoggedIn()` 读 `SESSDATA` 永远失败（HttpOnly），导致反馈恒为 0。改用 `bili_jct` + `nav` 校验。
- 修复：负反馈逻辑放在“隐藏分支”里，先隐藏后开启模式不会补发。现在独立判定。
- 收紧：只有**分区或大模型确认**的条目才自动反馈，关键词单独命中不写账号。
- 收紧：fetch 层只删“决定性证据”（分区/大模型/高分 ≥6），模糊命中放行交给分区校验，避免渲染前误删。
- 新增：`吃` 的俗语反向词（吃亏/吃惊/吃力…），减少关键词误判。
- 新增：发送失败后 10 分钟内不重试；面板显示跳过原因与失败数。

### v1.3.3 / v1.3.4 修复了什么

- **反馈卡住不涨**：确认条件原先只有“分区 / 大模型”两条通道，而分区查询每页有上限、大模型有每日额度（旧默认 300）。额度用完后，新卡片仍会被关键词隐藏，但不再满足“确认”条件 → 过滤涨、反馈不动。现在 **关键词评分 ≥5 也算确认**，不再受这两条通道限流影响；面板新增 `未确认 N` 计数。
- **大模型额度取消**：`llm.maxPerDay` / `llm.maxPerPage` 默认改为 `0`（不限）；旧配置里的 `300 / 40` 会自动迁移为 0。想重新限额就手动设成正整数。
- 分区查询每页上限从 40 提到 80。

### 关键词学习（增量，按错误类型分阈值）

关键词表从日志里自己长出来，但**精度错误和召回错误走不同通道**：

| 情况 | 含义 | 处理时机 | 学成什么 |
|---|---|---|---|
| 关键词命中 → 分区/大模型否决 | 误杀（FP） | **单样本立即** | 该标题加入 `titleWhitelist`；同时按命中词归因，若同一词被否决 3 次会在面板提示 |
| 关键词未命中 → 分区/大模型判定为美食 | 漏网（FN） | **一次点击处理全部新标注** | 候选新词，需在 ≥2 条标题出现（增量模式下跨批提出也算一次证据）才采纳 |
| 关键词命中且复核也命中 | 正确（TP） | 只累计计数 | 作为负样本/正样本的统计基础 |

- **例外词**：FP 里反复出现（≥2 次）的上下文片段，会作为**否定词**候选（如 `吃了`），采纳后写入 `extraNegative`，命中则降分——不是删除原关键词。
- **增量**：每条标签带 `m` 标记，学过就不再处理；n-gram 计数累计在 `bff:mine`，不重跑全量。
- **增量学习按钮**：一次点击处理**全部**未学标注；大模型按 20 正 + 10 负一批串行跑完，面板显示 `1/9` 进度。
- **全量学习按钮**：把所有标注（含已学）**一次提交**给大模型，不设候选数量上限，由模型按区分度决定；失败自动重试一次。上下文足够大时，一次调用就能拿到比分批更多的候选。
- **人工把关**：候选先展示，点「应用候选关键词」才写入；新词进 `extraKeywords`，例外进 `extraNegative`。
- **清洗**：停用词表 + 子串去重（有「钵钵鸡」就不要「钵钵」「钵鸡」）。

入口：面板 →「关键词学习」→「增量学习（新标注 N 条）」或「全量学习（全部 N 条 · 一次提交）」。

调试：

```js
__bff.labels()      // 当前标签
__bff.mineState()   // counts / cand / kwFp / exBg
__bff.mine()        // 立即跑一轮增量学习
__bff.mineFull()    // 立即跑一轮全量学习（一次提交全部标注）
```

### 更新脚本

Tampermonkey 面板 → 找到本脚本 → 编辑 → 全选删除 → 粘贴新版 `bilibili-food-filter.user.js` → `Ctrl+S`。刷新 B 站首页。

### 补发历史反馈

旧版本把过滤过的 bvid 存在 `state.matchedIds` 里，但没存 `track_id`。**后台会自动补发**：打开首页 8 秒后先补一次，之后每 2 分钟检查一次；也可以点面板里的 **“补发历史（仅美食区，不限条数）”** 手动触发：

- 逐条用 `bvid → /x/web-interface/view` 取回 `aid`、`mid`、`tid`；
- **只对 tid 属于美食区**的条目发送，旧版的关键词误判会被跳过；
- `track_id` 传空字符串（官方前端对缺失值就是空串）；
- 每条间隔 2.2–4 秒，**不限条数**，直到 `counted - seen` 补齐；
- 面板下方会实时显示 `已发 / 跳过 / 失败 / 已查`。

### v1.4.1：取消全部上限

- **隐藏即反馈**：删掉了“分区/大模型确认才发”的前置条件。以前分数 2–4 的条目会被隐藏但不反馈，导致“已过滤涨、已反馈不动”。
- **三个上限强制为 0**：`maxPerPage` / `maxPerDay` / `backfillMax` 在加载时覆盖旧配置，0 = 不限。
- **自动补发**：每次打开首页 8 秒后，若 `已过滤 > 已反馈`，自动把缺口排队补发。
- 保留的唯一节流是每条之间 2–4 秒（补发）/ 3–8 秒（页面队列），避免瞬时并发。

### 本地模型（magpie :3425）报 `Failed to fetch`

不是接口坏了，是 **CORS**：

- `GET http://127.0.0.1:3425/v1/models` 直接请求能返回 200 和模型列表；
- 但它**不返回 `Access-Control-Allow-Origin`**，且 `OPTIONS` 预检返回 **403**；
- 浏览器从 `https://www.bilibili.com` 发请求、又带 `Authorization` 头，必然先发预检 → 被拒 → `Failed to fetch`。

解决：跑同目录下的 CORS 代理。

```powershell
node magpie-cors-proxy.js      # 或双击 start-proxy.bat
```

然后在面板里填：

- API 地址：`http://127.0.0.1:8790/v1`
- API Key：`magpie`
- 模型：点“获取模型”后选，例如 `auto/minimax-m3.1-flash`

代理会把预检、`Authorization`、`Content-Type` 都放行，并带上 `Access-Control-Allow-Private-Network`。实测从 B 站页面直连 8790：51 个模型、批量判定 19 条 0 失败。

代理需要保持运行；关掉窗口就停了。介意多开一个进程的话，可以把它做成开机启动项或计划任务。