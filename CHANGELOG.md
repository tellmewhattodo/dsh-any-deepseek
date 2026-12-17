# Changelog

> ⚠️ **版本边界缺口（2026-10-23 发现，已止血未回填）**：本文件 `v0.0.7` ~ `v0.0.14` 之间的
> 版本标题缺失。原因不是漏写，而是工具缺陷：`any-deepseek-develop bump` 当时用
> `text.replace(/^## v[\d.]+/m, …)` **重命名首个标题**而非**插入新标题**，于是每发一版就把上一版
> 的边界吃掉一条；而 `version` 子命令只比对首个标题，**与 bump 改的正是同一处** ⇒ 每次都报绿。
> **内容的边界去哪找**：`git log --oneline` 的 `chore(release): x.y.z` 提交就是权威的分版点
> （每个 release 提交对应那一版的内容）。正文本身未丢失，只是被并入了上方标题。
> 工具已修（改为插入 + 集合包含判据），**但历史边界不予臆造回填** —— 猜一个边界比缺一个边界更坏。

## v0.1.3

### Ollama Cloud：model id 钉到 `deepseek-v4.1-flash:1214`（版本标签是 id 的一部分）

owner 派单（2026-12-18）：「ollama 渠道的 deepseek 1214 版本要换 model 的 id，查证下、切换下」。

**改了什么**：`src/presets.ts` 的 `ollama` 预设 `model: 'deepseek-v4.1-flash'` →
`'deepseek-v4.1-flash:1214'`。CONTRIBUTING 的「各家模型写法」表同步改成这一行。

**为什么**（2026-12-18 实测 `https://ollama.com/api/tags` 与 `/v1/models`）：

| id | modified_at | size | digest |
|---|---|---|---|
| `deepseek-v4.1-flash` | 2026-09-10 | 486,723,007,816 | 97308b916fc3 |
| `deepseek-v4.1-flash:1017` | 2026-10-17 | 486,723,007,816 | 7f8e880bc207 |
| `deepseek-v4.1-flash:1214` | 2026-12-14 | 510,296,712,944 | 284e2522e292 |

三个 id 在 `/v1/chat/completions` 上**都回 200** ⇒ 写错不会报错，只会**静默换了权重**；
光秃的 `deepseek-v4.1-flash` 是 9 月快照，不是 1214。与 Tencent TokenHub 的 `-202605` 同款坑：
版本后缀不是可以「规整掉」的多余字符。

**顺带核过、未改**：`/api/show` 报 `capabilities: completion, thinking, tools, vision`、
`context_length 1048576`、thinking 档 `[false, low, high, max]`（默认 high）。
预设仍继承 `V41_FLASH_CAPS`（1M / 384k、`text+image`）；`reasoning_effort: medium` 实测回 200，
故档位表不动 —— 本次只改 owner 点名的 id。

**判据**：新增 1 条（`tests/presets.test.ts` 钉 `:1214` 且不许退回裸 id）；
负控制改回裸 id ⇒ **精确红 1 条**。**452 用例 ✓ / typecheck 双半 ✓ / typecheck-host 0.3.0-rc.1 双半 ✓ /
build ✓ / pack-check ✓**。node half 变了 ⇒ 需重启宿主生效。

## v0.1.2

### 思考回传：把历史 `reasoning_content` 按 DeepSeek 文档合规地送回模型

**根因（两条，缺一都不通）**：

1. `toPiContext` 把每条历史 assistant 消息的模型身份写成 `api: ''`、`model: options.model`。
   pi-ai 的 `transformMessages` 按 `provider + api + model` 判「同模型」，不匹配就把 thinking 块
   **整段丢掉**——所以签名补了也到不了 wire。
2. 我们从不带签名：`thinking_end` 只发 `{type:'reasoning', text}`，`finish` 不发 `replayState`，
   于是 pi-ai 的 `resolveReasoningReplay` 拿不到 field 型签名，wire 上只塞空串 `reasoning_content: ""`。

**为什么这是问题**：DeepSeek 文档明确——请求**带 `tools`** 时，历史轮次的 `reasoning_content`
必须完整回传，否则 400；不带 `tools` 时无需回传，传了也会被忽略。我们每轮都带 tools。
不回传还有第二个后果：宿主 `dsh-token-meter` 的估价器按「durable 文本会发出」计，于是一直高估
~2 倍，触发 `compaction-basic` 在真 prompt 只有 ~34 万时就压缩。

**修法**（`src/adapter.ts`，两处）：

- `toPiContext` 新增 `piModel` 参数：同路由的 assistant 消息恢复真实 `api/provider/model` 身份；
  带 tools 时给 thinking 块补签名——优先读 `source.replayState.blocks[].thinkingSignature`，
  旧消息（无 replayState）在 completions 线上回退到 `'reasoning_content'`（该字段名就是 pi-ai 的签名）；
  其他协议需要真实 provider 签名，不伪造。
- `toStreamChunks` 按 emitted block 顺序记录 `replayState.blocks`（text / reasoning+签名 / tool-call），
  并在 `finish` 带上 `replayState: { response, blocks }`，宿主 `BlockAssembler` 会块对齐并持久化。

**判据（6 条新用例，含 3 条 wire 级）**：字段签名+模型身份、无 tools 不附签名、
优先 replayState 里记录的签名、异 provider 不带签名、经宿主 `BlockAssembler` 往返后
`convertMessages` 出非空 `reasoning_content`、**真实 HTTP 出站 body 里 `reasoning_content === 'THINK-ONE'`**。
负控制：把 `api` 改回 `''` ⇒ 精确红 2 条；把签名回退去掉 ⇒ 精确红 4 条。
**451 用例 ✓ / typecheck 双半 ✓ / typecheck-host 0.3.0-rc.1 双半 ✓ / build ✓ / pack-check ✓**。

⚠️ **后果（owner 已认下）**：回传后历史 reasoning 真实进上下文，prompt 会变大，
压缩可能在真实阈值处发生——那是正常压缩，不是缺陷。`deepseek-official` 的 responses 线
只在拿得到真实签名时回放；旧消息不伪造 Responses reasoning item。

## v0.1.1

### P0：`0.1.0` 把图片搞坏了——`ImageRequestTarget` 在 0.3.0 改了名，而我们是手抄它的

owner 报单：「多模态支持有问题，图片不可用」「我图很小的，就是个截图，0.3.0 升级 然后你适配以后挂了」。

**根因**（日志里直接读到，不是推断）：每张图都失败于

```
[any-deepseek] 读不到图片 sha256:…: Image request maxImageBytes must be a positive integer.
```

宿主 0.3.0 把 `ImageRequestTarget` 从 `{width, height, maxBytes}` 改成了
`{width, height, maxImageBytes, imageTargetBytes}`。我们传的仍是 `maxBytes`，宿主读
`target.maxImageBytes` 得到 `undefined` ⇒ 拒绝 ⇒ 我们的 `catch` 降级成文字占位符
（`[an image was attached, but this route could not read its bytes]`）⇒ **用户看到的就是这一句**。

**与图片大小、类型、渠道全部无关**：截图大小没到任何限制，是字段名。

### 为什么四道门禁一道都没拦住

这一格比 bug 本身值钱，因为它解释了一个"全绿却坏掉"的版本能发出去：

| 门禁 | 为什么没红 |
|---|---|
| `typecheck` | `readImage` 的目标形状是**在 `src/index.ts` 里手抄的**。手抄的东西只会和自己一致 ⇒ 恒绿 |
| `typecheck-host` | 同上：链路里**根本没有宿主的类型**，换哪份宿主快照都改变不了这个手抄体 |
| `test`（443 条） | 一条都没断言过传给 `readImageRequest` 的 target。`collectImages` 的假件不检查参数 |
| 真机 | 0.1.0 上线时我只验了「路由在、面板有内容、模型对」，**没有发一张图** |

**判据**：能被一段本地副本满足的判据，不是关于宿主的判据。

### 修法（两半，缺一不可）

1. **类型改为从宿主推导**，不再手抄：

   ```ts
   export type HostImageRequestTarget = ReturnType<LlmAdapter['imageRequestTarget']>
   ```

   这样下一次改名是**编译错误**，不是线上故障。已用负控制验证：把字段改回 `maxBytes`
   ⇒ `typecheck-host` 精确红 `'maxBytes' does not exist in type 'ImageRequestTarget'`。

2. **补一条行为判据**（`tests/index.test.ts`），断言真正发出去的那个对象：
   不得有 `maxBytes`、`maxImageBytes` 必须是正整数、`imageTargetBytes` 不得超过它。
   负控制：改回旧字段 ⇒ **精确红 1 条**。

⚠️ **字节额度也一并校正**：原硬编码 `4 MiB`，而宿主自己的 pi-ai 适配器用
`1 MiB`（`dsh-llm-pi-ai/src/config.ts:78`）。对齐到 1 MiB，否则我们发出去的图比宿主别处
产出的都大，中转按字节计费，多出来的是白花的钱。

⚠️ **本地 `typecheck` 仍然是弱判据**：`@deepseek-ai/dsh-attachment` 不在本仓 `node_modules`
（`dsh-llm` 只把它列在 dependency 里），所以本地那份 `ImageRequestTarget` 会退化成 `any`——
实测把字段改回 `maxBytes`，本地 `typecheck` **照样绿**，而 `typecheck-host` 红。
⇒ **判宿主契约只认 `typecheck-host`**，这一条已写进 CONTRIBUTING 的风险清单。

443 用例 ✓ / typecheck 双半 ✓ / typecheck-host 双半 ✓ / build ✓ / pack-check ✓。

## v0.1.0

### 适配 DSH `0.3.0-rc.1`——版本线整体上移，**主动放弃 0.2.x**

宿主升到 `0.3.0-rc.1` 后本插件被**拒载**（`Config.listConfigs` 查回来 `entries: [], total: 0`，
`/any-deepseek/channels` 取不到内容）。原因在声明面：`peerDependencies` 全是
`^0.2.0-rc.1 || ^0.2.1-rc.1`，而宿主的 `Runtime` provider 原文写着版本校验的对象是
「plugin `engines.dsh` ranges **and DSH peer dependencies**」——peer 参与校验，0.3.0 落在范围外。

| 改了什么 | 改成 |
|---|---|
| `peerDependencies` / `devDependencies` 全部 `@deepseek-ai/*` | `^0.3.0-rc.1` / `0.3.0-rc.1` |
| `@earendil-works/pi-ai` | `1.3.0` → `^1.9.0` |
| `pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude` | 同步到 `0.3.0-rc.1` |
| `tsconfig.json` 的 ui-slots 映射 | `lib/types/index.d.ts` → `lib/types/client/index.d.ts` |

**为什么是单档而不是双档**（被否决的方案：`^0.2.0 || ^0.3.0` 两边都认）：
0.3.0 把 `dsh-client-ui-slots` 的文件布局**搬家**了（`lib/types/index.d.ts` →
`lib/types/client/index.d.ts`），并且槽契约 augment 到 **`/client` 子路径**。
两套布局互斥，一个 `paths` 写不出两边都对 ⇒ 双档只会在 0.2.x 上**装着、类型全绿、线上炸**。
单档是明确的取舍：本插件从此只支持 0.3.x，`0.0.49` 是 0.2.x 用户的最后可用版本。

**`pi-ai` 那次升版是修量具，不是修插件**：宿主自己的 `dsh-llm-pi-ai` 要 `^1.9.0`，
而我们一直拿 `1.3.0` 对账 ⇒ 那条 typecheck 一直在"和一个不存在的宿主比"。绿灯不会变红，
它只会继续绿着回答一个没人问的问题。

### 测试夹具：`SlotCore` 从包根搬走了，但**不退回假件**

宿主升级后有 8 条用例报红，**产品代码无错**，是夹具跟着宿主搬家。三步都踩过：

| 写 `import … from` | 报什么 | 实际是什么 |
|---|---|---|
| `@deepseek-ai/dsh-client-ui-slots`（包根 `.`） | `SlotCore is not a constructor` | 包根运行时指向 `lib/index.js`，那里只有 Client 行的空 `apply` |
| `@deepseek-ai/dsh-client-ui-slots/client` | `window is not defined` | 那是 `window.__ModuleLoader__.load({…})` 的浏览器加载器包装，导出进加载器而非 ESM 命名空间 |
| `@deepseek-ai/dsh-client-ui-slots/src/client/index.ts` | ✅ | 包 `exports` 开放了 `./src/*`；`src/client/` 三份文件全是 `import type`，无浏览器依赖 |

⛔ **没有退回手写假 `SlotCore`**：本文件的存在理由写在它自己的头注释里——假实现由同一个想错的人
写，会同意同一个 bug。走源码入口还附带一个好处：它比 `lib/` 的打包产物更接近"宿主此刻的规则"。

### 产品代码零改动（这一版只动配置与夹具）

`src/` 下 8 处 `dsh-client-ui-slots` 引用**全是 `import type`**（`SlotCore` 只在测试里被实例化）。
那四条"`settings.section` 不满足槽契约"的红读起来像"设置槽被删了"，但槽在
`contract/slots.d.ts` 里一个不少——是**模块身份分裂**（augment 到 `/client`、我们读裸名），
改 `paths` 让两个说明符落到同一个文件即可，不需要改源码。

⚠️ **两半不同步的老窗口仍在用**：配置与夹具的改动让 node half 字节变了 ⇒ 装机后**必须重启宿主**，
只刷新浏览器是不够的。

⚠️ **这条绿灯的性质**：`typecheck-host 0.3.0-rc.1` 只说明「类型面对得上」。真机能不能加载、
面板有没有内容，是另一件事，要装机重启后取读数才判。442 用例 ✓ / typecheck 双半 ✓ /
typecheck-host 双半 ✓ / build ✓ / pack-check ✓。

## v0.0.49

### 注释收尾：代码里不再有"现在时"的 Hy4

`0.0.48` 把 Hy4 删了，但 **8 处注释仍在用现在时讲它**（"a Go channel may be dispatched as Hy4 Flash"、
"selecting `any-hy` in the picker would…"）。这类残留比删错更难发现：**代码是对的，注释在说谎**，
而下一个读者会照注释去理解一个不存在的机制。

分两类处理，判据不同：

| 类型 | 处理 |
|---|---|
| **描述已删机制的行为** | **删掉或改写**，只留"现在成立"的那条规则 |
| **记录"为什么这个形状存在"** | **保留，但标注"演示它的那条路由已于 2026-12-12 移除"** |

第二类不能删：路由轴为什么存在、`options.model` 为什么不进路由，这些结论**与 Hy4 在不在无关**，
是下一条路由不该重新踩的坑。删掉等于把理由一起丢。

⚠️ 一条自我提醒：这版**只动注释和文档**，行为零变化 —— 但 node half 的**字节变了** ⇒ 仍需重启。
「只改注释所以不用重启」是个 tempting 但不成立的推理：宿主加载的是产物，不是注释的语义。

442 用例 ✓ / typecheck 双半 ✓ / build ✓ / pack-check ✓。

## v0.0.48

### 砍掉 Hy4 Flash：接口砍、预设砍、「改写模型名」这套机制一起砍

owner 2026-12-12：「hy4 实在是不好用，还是砍掉吧，不折腾了」。

它是 2026-12-01 为一条明确需求加的（「我想给AnyDeepseek增加Hy4 flash这个模型」），
活了 11 天。这版把它完整收回 —— **不是藏起来，是删掉**，因为藏起来的东西会在下一次
"顺便恢复一下"里复活。

| 删了什么 | 为什么连它一起删 |
|---|---|
| `PROVIDER_ROUTES` 的 `any-hy` 条目 | 路由表是唯一真相源；面板抬头**由它派生**，删这一条抬头就自动不再提它 |
| `HY4_FLASH_CAPS` | 只服务于那一条路由的规格常量 |
| `opencode-go-hy4` 预设 | 预设表喂面板的「添加渠道」下拉框，留着等于让用户能把刚砍的东西手工造回来 |
| `ProviderRoute.wireModel` ＋ `buildPiModel` 里的替换 | 🔴 **它只为 Hy4 存在**（让 Hy4 复用已有 Go 渠道、只换请求体里的模型名）。没有使用者的机制＝死代码，而它会诱使下一条路由照抄它、却没带上当初的理由 |

`buildPiModel` 于是回到最朴素的规则：**渠道自己的 `model` 上线路**。

#### 判据改向，不是删掉

原来 12 条用例钉的是「Hy4 存在且能用」。功能真被删了，这些判据不能留原样，也**不该直接删**
（删了就没人守"它别回来"）。全部**改了指向**：

- `the Hy4 route is fully removed`：路由/预设/`wireModel` 三处都没有残留；只剩一条路由且它是 fallback。
- `listModels('any-hy')` ⇒ **空数组**（旧保存的选择拿到一个诚实答案，而不是一条幽灵模型）。
- `resolveModel('any-hy', …)` ⇒ 报出**现在真正的模型名**，且**不再带 Hy4 的容量数**
  （1.048M / 64k 若还在，请求会按一个没人服务的模型去切）。
- `providerInfo('any-hy')` ⇒ 回退成插件名（未知 id 必须有名字，因为旧选择会把它显示出来）。

⚠️ **一处判据自己错，已改判据**：我第一版断言 `resolveModel` 的 `id` 不再是 `deepseek-hy4-flash`，
但它本来就 `id: model` —— **回显调用方传进来的 id 是有意设计**（换过拼写的旧选择仍能解析）。
于是坏版本照样绿。改判**名字**（来自路由表）与**容量**（来自路由 caps）才有意义。

#### 两条负控制（各自精确红）

| 把什么改回去 | 红了几条 |
|---|---|
| 路由表加回 `any-hy` | **8 条，横跨 4 个文件**（presets / adapter / http / index） |
| 预设表加回 `opencode-go-hy4` | 2 条（含 README 漂移守 —— 它连"文档又提到一个不存在的规格"都抓到了） |

442 用例 ✓ / typecheck 双半 ✓ / build ✓ / pack-check ✓。

⚠️ **`docs/hy4-flash-model-facts.md` 保留**，只在文首标「已下线」。它是**现场取证**的产物，
证据价值与"还用不用这颗模型"无关 —— 下次要重新评估不必从零取数。

⚠️ **README 一并改**（原本写着"两个 provider"和一个已不存在的内置规格）。那条 README↔代码
漂移守正是靠它变红才发现文档过期的。

node half 变了 ⇒ **需重启宿主**。⛔ 若某个会话仍保存着 `Any Hy` 选择，重启后它会解析不到模型 ——
删路由前必须先确认**没有人在用**（本次已查：容器默认 `provider: any-deepseek`）。

## v0.0.46

### 修 `0.0.45` 自己开出来的一个窗口：装完但**没重启**时面板会整页消失

`0.0.45` 把 `/channels` 的 `model` 换名成 `routes`。这是对的（旧字段是自信的谎言，缺字段是可见的缺口），
但它没考虑**两半不同步的时钟**：

| 半 | 什么时候更新 |
|---|---|
| client bundle | **刷新浏览器**就换 |
| node half | **只有重启宿主**才换 |

⇒ `install-host` 之后、`restart-web` 之前的那个窗口里，**新面板**对**旧 node half** 说话，
而旧 half 答的是 `model`、**根本没有 `routes`**。于是 `advertisedRoutes` 是 `undefined`，
下一行 `advertisedRoutes.length` **抛错 ⇒ 整个设置页空白**。

🔴 **一行装饰性数据能把主功能搞挂** —— 这正是决策 79 那条「伸缩」判据的形状，
而我在改这一版时没有把它套到新字段上。修法是一行：

```ts
setAdvertisedRoutes(loaded.routes ?? [])
```

空列表走「本版未报告路由」那条分支，标题用中性文案，**面板照常可用**。
新增一条用例钉住它（`the node half that predates routes must not blank the panel`）。

⚠️ **如实记**：这个窗口**已经发生过了** —— `0.0.45` 装到本机之后、重启之前就是那个状态。
我是**先想到**才去查的（不是撞上再修），所以没有留下故障现场；但窗口客观存在过。

444 用例 ✓ / typecheck 双半 ✓ / build ✓ / pack-check ✓。node half 变了 ⇒ **需重启宿主**。

## v0.0.45

### 面板抬头不再说假话：三句全是假的，且一条用例在守它们

owner 没报单，是收口时顺手核出来的。面板抬头（`src/client/SettingsPage.tsx`）原本写着：

```
本页设置的是 any-deepseek 这一个 provider，与 DSH 其它设置无关。
它对外只提供一个模型：DeepSeek V4.1 Flash。
下面选中哪个渠道，请求就发到哪个——不会自动切换。
```

**三句全部与源码不符**：

| 那一句 | 实际 |
|---|---|
| 「这**一个** provider」 | `PROVIDER_ROUTES` 有 `any-deepseek` + `any-hy`（`0.0.41` 起），且两条都注册进**同一个**设置段 |
| 「只提供**一个**模型」 | 两个：`deepseek-v4.1-flash` / `deepseek-hy4-flash` |
| 「**不会**自动切换」 | `0.0.34` 组内优先级顺延 + `0.0.38` 单渠道欠费接管，两条都在切换 |

🔴 **第三句最坏**：它印在一个**正写着「最近切换：OpenCode Go-2 → OpenCode Go-3 (QUOTA)」的
供应组方块正上方**。同一屏，上半句否认下半句正在演示的行为。

#### 为什么它能活一个月：判据钉的是句子，不是事实

`tests/panel-writes.test.ts` 里有两条用例，`expect(page).toContain('只提供一个模型')` /
`toContain('不会自动切换')` —— 只要那两句话还在，**行为改掉它们照样绿**。
这是本仓反复付代价的同一形态，只是换了个方向：不是「跑绿但没人在守」，而是**绿着守一句假话**，
比没有判据更坏，因为它制造了「已经检过」的错觉。

#### 改法：不是换一句更好的话，是让这句话不存在

- 新增 `advertisedRoutes()`（`src/presets.ts`），从 `PROVIDER_ROUTES` 派生
  `{id, name, model}` 列表，返回**副本**（显示层不能改路由表）。
- `/any-deepseek/channels` 的 `model: {id,name}` **改名为 `routes: []`** —— 故意换名而不是加宽：
  还读 `model` 的客户端会渲染出旧假话，而**缺字段是可见的缺口**，旧字段是自信的谎言。
- 抬头标题、provider 名单、模型名单**全部由 `routes` 渲染**。加第三条路由，
  抬头**因为路由存在而自动改口**，不存在「记得改文案」这个动作。
- 「不会自动切换」改为陈述**真实发生的两件事**：选组则按组内优先级顺延；选单渠道则**只有没余额**时
  才由组接管，其余错误照实报出。保留旧句想表达的真意（**不静默**），去掉它的假意（**不切换**）。

#### 三条负控制（各自精确红）

| 把什么改坏 | 红在哪 |
|---|---|
| 标题写死 `Any DeepSeek` | 面板文案用例精确红 1 条 |
| 恢复旧句「不会自动切换」 | 另 1 条精确红 |
| `advertisedRoutes()` 只返回第一个路由 | **两层同时红**：`presets` + `http` |

🔴 **第一版负控制没红，判据自己是错的**：它断言 `"'" + 名字 + "'"`（带引号），而我把名字写回成
JSX 文本时**没有引号** ⇒ 坏版本照样绿。改成裸名字后才精确红。「跑一次负控制」不是形式，
它正是抓出这条判据是装饰的唯一手段。

⚠️ **另一处判据过度**：我一度禁止抬头出现「N 个模型」，而「每个 provider 各自只提供一个模型」
是**真话**（per-provider 事实，且是这个插件的形状）。判据太宽会把真话一起判死 ⇒ 收窄到
「不许出现**全局**路由数」与「不许硬编码名字」。

#### 未改（如实记）

`README.md:27` / `:199` 仍写「不做自动故障转移（v1）」，`README.en.md:32` / `:206` 同形 ——
那是**另一个读者面**（给还没装的人），且原句带着当时的三条理由，需要单独裁一次才动。
⛔ 本轮不顺手改，也不假装它已经一致。

node half 变了 ⇒ **需重启宿主**。443 用例 ✓ / typecheck 双半 ✓ / build ✓ / pack-check ✓。

## v0.0.44

### 免配置：`Any Hy` 直接复用已有的 OpenCode Go 渠道

owner 2026-12-01：「不需要我额外配置，直接使用供应组里的 opencode go 即可」。

`0.0.41` 把 Hy4 Flash 做成了**第二条渠道**，要求用户再配一遍 key —— 而那个 key 和端点
跟已有的 Go 渠道**完全一样**，只有请求体里的模型名不同。为改一个字符串要求用户复制一份配置，
是「为配置而配置」：两条渠道、一个 key、还多一处会漂的地方。

#### 改法：让 ROUTE 声明要发的模型名

新增 `ProviderRoute.wireModel`：

| 层 | 管什么 |
|---|---|
| **渠道** | 描述**账号** —— Go 订阅、一个 key、一个端点（`preset: opencode-go`） |
| **路由** | 决定**模型** —— `any-hy` 声明 `wireModel: 'hy4-flash'`，派发时替换 |

`buildPiModel(channel, route)` 用 `route?.wireModel ?? channel.model` 决定出站 id。
`any-hy` 的 `serves` 因此也接受 `preset: 'opencode-go'` 的渠道 —— **用户什么都不用加**。

⚠️ **刻意窄**：只认 `opencode-go` 预设。`tencent-tokenhub` / `ollama` 不会被征用 ——
向另一家要一个它没听说过的模型，只会得到一个看不懂的上游 4xx。

🔴 **能力也必须跟着路由走**：`buildPiModel` 的 `contextWindow` / `maxTokens` 在路由存在时取
**路由的**，否则 Hy4 会被按 DeepSeek 的尺寸切（64k 输出 vs 384k）。用例正反都钉住。

#### 负控制（两条，各精确红）

| 把什么改坏 | 结果 |
|---|---|
| `buildPiModel` 用回 `channel.model` | **红 1 条**（`any-hy` 发出的是 `deepseek-v4.1-flash`） |
| `any-hy.serves` 去掉 Go 预设分支 | **红 1 条**（免配置复用消失） |

⚠️ **第二条第一次做时全绿** —— 说明「免配置复用」当时**一条用例都没有**。补了
`the Any Hy route reuses existing Go channels` 这一组（6 条）之后它才红。
「跑绿」不等于「有人在守」，本轮第二次踩到同一件事。

**439 用例 ✓** / typecheck 双半 ✓ / build ✓ / pack-check ✓。node half 变了 ⇒ **需重启宿主**。

## v0.0.43

### 🔴 P0 修正：目录查询返回了别的路由的模型，两条路由全部加载失败

owner 截图报单（2026-12-01）：「兼容性有问题啊」。模型选择器里两条路由都显示：

```
Any DeepSeek 加载失败: adapter returned invalid or duplicate model metadata for provider "any-deepseek"
Any Hy      加载失败: adapter returned invalid or duplicate model metadata for provider "any-hy"
```

#### 根因：我把「advisory」读成了「不校验」

`0.0.42` 的 `listModels()` **忽略入参，一次返回全部路由的条目**，并在注释里写了理由：
「host 的措辞是 advisory，多返回几条能保证目录完整」。

那是**我编的**。宿主源码里写着一条硬校验（`dsh-llm/lib/index.js:2090`）：

```js
if (typeof model.provider !== 'string' || model.provider !== provider || … || seen.has(model.id))
  throw new LlmError(`adapter returned invalid or duplicate model metadata …`, 'INVALID_CATALOG')
```

⇒ 两条约束，被「多返回」同时违反：

1. **`model.provider` 必须等于被询问的那个 provider。** 请求 `any-deepseek` 时返回
   `provider: 'any-hy'` 的条目 ⇒ 立即 `INVALID_CATALOG`。
2. **同一响应内 `model.id` 必须唯一。**

⚠️ **`advisory` 描述的是路由**（目录里没有这个模型也能路由到它），**不是校验** ——
目录仍然会被逐条形状检查。这一条是本仓第 N 次「把一句话的适用范围放大了一格」。

#### 后果比「少一个模型」严重

`agent-default-model` 指向 `any-deepseek` ⇒ **整个容器的默认模型目录为空**，模型选择器不可用，
本会话当场被切到别的 provider 才继续。这是一次**生产中断**，不是边角缺陷。

#### 修法与判据

- `listModels(provider)` 只答那一条路由的模型，且回显被询问的 `provider`；
  认不出的 id 返回 `[]`（诚实且不会触发 `INVALID_CATALOG`）。
- 判据**复刻宿主的规则本身**，而不是描述它：
  `assertHostCatalogRule()` 逐条断言 `model.provider === 被询问的 provider` 且 id 不重复。
  ⚠️ 一个只数「返回了几条」的用例**在坏版本上是绿的** —— 上一版就是这么漏过去的。
- 负控制：把 `map` 回去 ⇒ **精确红 6 条**（含「`any-hy` 拿到的是 DeepSeek 的 id」）。

**430 用例 ✓** / typecheck 双半 ✓ / build ✓ / pack-check ✓。node half 变了 ⇒ **需重启宿主**。

## v0.0.42

### 修正：`providerInfo` 按路由取名，`Any Hy` 不再被标成 `Any DeepSeek`

`0.0.41` 注册了两条路由，但 `providerInfo()` 仍无条件返回插件自己的名字 —— 这在只有一条路由时是
对的，有两条之后会让每个 provider 选择器把 **Hy4 Flash 标成「Any DeepSeek」**。用户选了 Hy4，
标签上却写着 DeepSeek。

改成按路由查名，认不出的 id（旧保存的选择）回退到插件名，答案永不为空。

⚠️ **这条是发布后才发现的**，所以是**另一个版本**而不是同版修补 —— 否则装机拿到的产物里没有
这个修复（决策 5：回执不是证据，判据看实体）。

负控制：改回无条件返回插件名 ⇒ **精确红 1 条**。**429 用例 ✓**。

## v0.0.41

### 新能力：第二个 provider `Any Hy`（Hy4 Flash）＋ 所有模型默认思考强度 `high`

owner 两条需求（2026-12-01，逐字）：
「我想给AnyDeepseek增加Hy4 flash这个模型；目前只有opencode go 提供这个模型」
「同时改进下， 我们提供的模型默认的思考强度都是high」

#### 一、为什么是「加一个 provider」而不是「加一个模型条目」

owner 判断：「我觉得我们多注册一个provider ，叫Any Hy好像就行了」。这个方向是对的，而且有实测依据：

🔴 **选择器里的模型 id 从来不进路由。** `stream()` 只按 `current` 选渠道，`buildPiModel()` 用
**渠道自己的** `model` 覆盖出去；`options.model` 除了回显什么都不读。所以在同一个 provider 的
模型列表里加第二条，是一个**改了不生效的控件** —— 用户选了 "Hy4 flash"，请求仍旧按渠道的拼写
发出去，界面上只多一个名字。

而 `GenerateOptions.provider` **是**每请求可达的（`dsh-llm/lib/types/types.d.ts:508`），所以按
provider 过滤渠道才让这个选择变成真的。宿主本来就把这条缝留着：
`registerAdapter(providers: string[], adapter)` 收的是**数组**（`types/index.d.ts:262`），
一个 adapter 实例服务两条路由。

| 路由 | 模型 | 服务谁 |
|---|---|---|
| `any-deepseek` | DeepSeek V4.1 Flash | 模型拼写 = `deepseek-v4.1-flash` 的渠道，**外加所有别的路由不认领的**（见下） |
| `any-hy` | Hy4 Flash | 模型拼写 = `hy4-flash` 的渠道 |

⚠️ **两条路由共用同一张渠道表与同一个 `current`** —— 它们是同一份配置的两个视图，不是两份配置。
所以 `current` 仍然只有一个含义：「哪个渠道是活的」。路由只能**排除**渠道，不能越过用户去选一个。

#### 二、`hy4-flash` 的规格是现场取的，不是照抄的

`GET https://opencode.ai/inference/go/v1/models`（无 key 即可读）。全文与产地：
`docs/hy4-flash-model-facts.md`。三条会决定实现的事实：

1. **id 就是 `hy4-flash`。** 同一份清单里还有 `hy4` 与 `hy4-preview` 两个近亲，拼错不会本地失败。
2. 🔴 **思考档位只有 `none` / `high` 两档**。照抄 DeepSeek 的 `{low,medium,high,max}` 会把
   `low`/`medium`/`max` 摆进选择器，而上游一个都不收 —— 和「藏起它支持的档位」是同一类缺陷。
3. **输入含图片**（jpeg/png/webp/gif），1M 上下文 / 64k 输出。

⚠️ **未验**：`hy4-flash` 在 `zen/go/v1` 前缀下能否推理。两个前缀都能**列出**这个模型，但
「列得出」≠「推理可用」。我不用一次真实生产调用去换这个答案，如实记在 facts 文件里。

#### 三、默认 `high` 走的是宿主的默认槽，不是改写请求

`LlmModelReasoningInfo.defaultEffort`（`types.d.ts:374`），宿主自己算
`const effective = requested ?? reasoning.defaultEffort`（`dsh-llm/lib/index.js:2198`）。

⇒ 声明 `high` 就够了，而且**显式选择仍然赢**：一个已经指明了档位的请求，字节和改动前一样。
这不是「我们施加的偏好」，是「没人问的时候宿主替我们填」。

⚠️ 这个默认值必须真在该路由的档位表里：宿主对未知默认值**直接拒绝**
（`INVALID_MODEL_REASONING`，`index.js:2160`），那会让整条路由下线而不是降级。
所以 `resolveModel` 里有一道 `efforts.includes(...)` 的守卫，用例正反都钉住。

#### 四、一个差点引入的回归

按路由严格过滤，会把**全自定义渠道**打死 —— 用户手写一条 `model: 'm'` 的渠道一直是能用的。
`routeServes()` 因此让 `any-deepseek` 兼任 fallback：认领「别的路由都不要的」模型。
判据是一条既有用例（`still resolves a legacy reference name through the seam`）：
把 fallback 去掉 ⇒ **精确红 1 条**。

#### 负控制（各自精确红）

| 把什么改坏 | 结果 |
|---|---|
| `any-deepseek` 的 `defaultEffort` 改成 `medium` | **红 1 条**（「every route declares high」） |
| `any-hy` 的 `serves` 放宽到也认 DeepSeek | **红 2 条**（路由隔离两条） |
| `routeServes` 去掉 fallback 分支 | **红 1 条**（自定义渠道那条回归判据） |

每次改回后 **428 用例 ✓**。typecheck 双半 ✓。node half 变了 ⇒ **需重启宿主**。

## v0.0.40

### 修正分类：OpenCode Go 的 429 订阅额度耗尽 → `QUOTA`，不再是可重试的 `RATE_LIMIT`

owner 报单（附截图）：「opencode go 的 429 需要特殊处理下，这种视为没有余额 无法重试恢复的」。

截图里的真实响应体（逐字）：

```json
{"type":"GoUsageLimitError","message":"OpenCode Go usage limit reached (weekly, resets in 1d 8h).
 To keep going now, turn on Extra Usage or upgrade to Go Plus at https://opencode.ai/console/…/go."}
```

HTTP 状态 429，正文里又有「limit」⇒ 旧规则判成 `RATE_LIMIT`。而 `RATE_LIMIT` 恰好是
**`0.0.33` 要求宿主重试 100 次**的那一个码。截图正是后果：**「正在重试模型请求 (9/100) ·
重试延迟 9329 毫秒」** —— 在一个还有 **1 天 8 小时**才恢复的额度上死磕。

#### 一个分类，四处同时修好

| 位置 | 旧行为 | 新行为 |
|---|---|---|
| 重试层 | `RATE_LIMIT` ∈ `retryableCodes` ⇒ 重试 100 次 | `QUOTA` ∉ 集合 ⇒ **不重试** |
| 供应组切换 | 不切（瞬时故障） | **切到下一个成员** |
| 30 分钟跳过（`0.0.39`） | 不触发（触发集只有 QUOTA） | **触发** |
| 余额面 | 显示成瞬时波动 | 「余额不足（实测被拒）」 |

⇒ 这也是为什么这个修复只有一处改动：四条下游判据早已按「`QUOTA` = 这家这家结构上不能服务」
写好了，缺的只是**把这个响应正确归到那一类**。

#### 判据形状：正向关键词，⛔ 不是「含 429」

`usage limit` / `usagelimit` 才表示**额度用完了**；普通突发限流同样是 429 且**值得重试**。
把「含 429 ⇒ QUOTA」写进去，会让一个健康的渠道因为一次突发就被跳过半小时并全场切走 ——
比修之前更坏。用例两条都钉住：

- 真实的 `GoUsageLimitError` 正文 ⇒ `QUOTA`；
- `429 Too Many Requests: rate limit exceeded` ⇒ **仍然是 `RATE_LIMIT`**。

#### 负控制与门禁

把新增那行注释掉 ⇒ 「订阅额度耗尽 ⇒ QUOTA」**精确红 1 条**；`429 突发限流 ⇒ RATE_LIMIT` 那条
**保持绿**（它防的正是过度归类）。改回后 **417 用例 ✓**。

🔴 **需要重启宿主**（`classifyFailure` 在 `lib/index.js`，node half）。

## v0.0.39

### 性能修正：欠费成员**跳过半小时**，不再让每个请求都白撞它（owner 2026-11-19）

owner 问「我怀疑我们供应组的逻辑导致了首次响应的延长，请检查」——**怀疑成立**，下面是实测。

#### 实测出来的代价

组内顺序当时是 `Open Design-1`（欠费）、`Open Design-2`（欠费）、`Open Design-3`（活的）。按
`0.0.35` 的规则「每次从第 1 位起试」，**每个请求**都先撞两次欠费再干活：

| 渠道 | 实测单次往返（面板 probe 打真端点） | 结果 |
|---|---|---|
| Open Design-1（欠费） | 315 / 964 / 805 ms | 402 QUOTA |
| Open Design-2（欠费） | 337 / 266 / 289 / 277 / 296 / 253 ms | 402 QUOTA |
| Open Design-3（活） | 1272 ms | 200 |

账本交叉验证：近 30 分钟三家请求数 **179 / 177 / 175**（1:1:1）⇒ **每个请求都完整走完了那两次白撞**。
服务那支的首字实测 **4571 ms**，于是每个请求多付 **≈0.55 秒（最坏 1.9 秒）**，约 +12%。

#### 修法：按成员的、有时限的跳过 —— ⛔ 不是把被否决的 sticky 游标搬回来

| 维度 | 被否决的 sticky 游标（决策 97） | 本次的 `QuotaCooldown` |
|---|---|---|
| 标识 | 一个**位置**索引 | **成员 id** |
| 时效 | 永不失效 | **30 分钟**后自动恢复 |
| 触发 | 任何切换 | **只有 `QUOTA`/`ACCOUNT_QUOTA`** |
| 可见性 | 零信号 | `/channels` 报 `cooling`，面板标「跳过中」+ 剩余分钟 |
| 恢复 | 需要手动「重置」按钮 | **零动作**，到点自己回来；成功一次立刻清掉 |

⇒ 关键是**它只改「这一次请求走的顺序」，不改「谁是第几位」**：面板上的名次仍是配置名次，
`跳过中` 徽标说的是「第 1 位，此刻不试它」。这条差别是本次能成立的唯一原因，也是写进用例的那条。

#### 三条硬边界

1. 🔴 **跳过 = 挪到最后，⛔ 不是删掉**。全组都在冷却时，走的仍是完整的有序列表 ——
   一个能把供应商搞下线的优化不叫优化。
2. 🔴 **触发集只有「没费用」**。`AUTH`/`INVALID_CREDENTIAL`/`MISSING_CREDENTIAL` 是配置错，
   跳过半小时等于把填错的 key 打扮成「组刚好在用别家」，用户永远不会去修。它们继续每次报错。
3. 🔴 **重排必须上屏**。路由故意不按面板显示的次序走，如果不说出来，面板就是在撒谎
   （这与 2026-11-18 那次「说了过时的话」是同一族缺陷）。

#### 顺带清掉一个同类隐患

`viaFallback` / `cooling` 这些「只在某种情况下存在」的字段现在都由服务端算好再下发
（`retryInMs` 而不是到期时刻）—— **客户端有时差就不能自己算**，否则一个慢 10 分钟的表会
声称某个成员还在冷却，而服务端已经把它放回队列了。

#### 用例与负控制

新增 20 条（共 **415**）：`QuotaCooldown` 的窗口精确值 / 按时失效 / 成功即清 / 成员表变更即弃 /
面板读数排序；`shouldCoolDown` 的触发集正反两向；`orderWithCooldowns` 的「空冷却时顺序不变」
「全冷却时仍完整」；以及**跨请求**的整链用例（第一个请求付代价、之后不付、到点自动恢复）。

**六条负控制，各精确红**：

| 改坏什么 | 实测 |
|---|---|
| 窗口改 60 秒 / 改 30 小时 | 红 1 / 红 1 |
| `shouldCoolDown` 恒 `true` | **红 2** |
| `coolingIds` 恒返空集 | **红 3** |
| `noteQuota` 什么都不记 | **红 3** |
| `clear` 什么都不做 | **红 1** |
| `orderWithCooldowns` 不重排 | **红 2** |

每次改回后全套恢复 **415 ✓**。另有一处**判据自身**出过错并已修：整链用例原本靠「未列成员默认为
QUOTA」的默认值，于是第二个请求里三个成员全在冷却，断言因**错误的原因**通过 —— 已给健康成员
显式标 `ok`。

#### 生效方式：🔴 需要重启宿主

`QuotaCooldown` / `orderWithCooldowns` / `shouldCoolDown` 都在 **`lib/index.js`**（node half）。

门禁：typecheck 双半 ✓ / **415 用例** ✓ / build ✓ / pack-check ✓。

## v0.0.38

### 新能力：选中的单渠道没余额时，自动改由供应组接管（owner 2026-11-19）

owner 原话：

> 「增加个特性。当使用非供应组渠道 用到无费用时 自动切换到供应组。目的是确保 token 供应不中断。」

#### 触发集只有「没费用」，⛔ 不是「任何致命错误」

这是本次最要紧的一条边界。`AUTH` / `INVALID_CREDENTIAL` / `MISSING_CREDENTIAL` 同样是终态，
但它们的成因是**配置写错了**：绕过去等于把一个错字藏起来，用户永远不会知道自己在面板里填错了 key。
所以它们**不进**触发集，行为与以前完全一致（直接报错）。

`RATE_LIMIT` / `SERVER` / `TIMEOUT` / `TRANSPORT` 也**不进**：那是瞬时故障，归重试层（100 次）。
为一次网络抖动换家会废掉整段 prompt cache，还会把一个抖动的中转藏到别人的账单后面。

`CONTEXT_WINDOW_EXCEEDED` **永不进**（`0.0.32` 的命根子，两条独立理由见 CHANGELOG v0.0.34）。

#### 四条判据（缺一条，行为就变一种）

| 判据 | 为真才接管 | 缺了会怎样 |
|---|---|---|
| `emitted === false` | 一个 chunk 都还没吐出去 | 把两个不同模型的输出拼成一条消息，无接缝 |
| `selectionIsChannel` | 用户选的是**渠道**，不是组 | 组自己的遍历已经在管这件事 ⇒ 同一个成员被试两次 |
| `groupCandidates > 0` | 组里还有**可解析的**别的成员 | 落到一个空组上，错误信息变成「全组失败」而其实组是空的 |
| `code ∈ {QUOTA, ACCOUNT_QUOTA}` | 就是「没费用」 | 见上面两节 |

第四条**另外一条**：**失败的那个渠道本身不进候选**。它常常也在组里（它本来就是组员），
原样把整组追加进去会在同一个死账号上再白撞一次 —— 那不是「供应不中断」，那是循环。

#### `current` 不被改写，这是有意的

接管是**每请求一次的决定**，不是持久化的模式切换。改设置就是一次 revision bump，
而这正是「保存时好时坏」那个缺陷的形状（决策 85）。

**代价如实说**：你选的渠道没余额期间，**每个请求**都会先在它身上白撞一次配额拒绝，然后由组承担。
**不花 token**（配额拒绝在生成前返回），与优先级顺序（v0.0.35）同一笔代价。
**收益**：给那个渠道充值后，它立刻恢复使用，⛔ 不需要任何重置动作。

#### 接管必须看得见，否则它就是「静默改道」

这条是本次最容易做错的地方。接管发生后有三种容易误导人的写法：

| 写法 | 错在哪 |
|---|---|
| 显示**你选的渠道**名字 | 声称它的账号付了钱 —— 而它一分钱没付 |
| 只显示**接管成员**的名字 | 声称是你选了它 —— 而你没选 |
| 什么都不显示 | 静默改道，用户以为自己的选择失效了（正是 2026-11-18 那次报单的形状） |

⇒ 侧栏显示 **`供应组（自动）· <成员名>`**，tooltip 说清「你选的渠道没余额了；充值后会自动回到它」。
`current` 仍是用户选的那个渠道，所以**必须有一个字段说出「这次是从别处接管来的」** ——
否则「用户选了组员」与「用户的渠道死了、我们把他挪过去了」两种状态在响应里长得一模一样。

新增 `supply.viaFallback`：由**两个事实合起来算**（`servedByFallback` ∧ `isMember(serving)`），
缺任一条都不成立。面板的供应组行另有「自动接管中：X（充值后会自动回到它）」一行，
⛔ 且只在**没有选中组**时出现 —— 选中组时写「自动」是假的。

#### `serving` 现在带来源

`SupplyStatus.servedFor` 记住这条读数**是在哪个 `current` 下产生的**，
读出走 `servingUnder(current)`：选择一换，旧读数就答 `undefined`。
没有它，用户从 A 切到 B 之后，面板会把 A 时代的读数当成 B 的现状印出来 —— 2026-11-18 那个缺陷的下一层。

#### 用例与负控制

新增/改写：`failover.test.ts`（`canFallBackToGroup` 四条判据逐条 + 触发集逐码，+7）、
`supply-exhaustion.test.ts`（整条单渠道 → 组的行走，含「不重复试失败渠道」「组为空不编造供方」，+6）、
`current-provider.test.ts`（三个新态，+3）、`panel-writes.test.ts`（面板那一行及其门控，+1）。

**四条负控制，各精确红**：

| 改坏什么 | 期望 | 实测 |
|---|---|---|
| `return OUT_OF_CREDIT_CODES.has(code)` → `return true` | 触发集收紧的判据必红 | **精确红 3 条** |
| 去掉 `if (input.emitted) return false` | 「已吐内容不接管」必红 | **精确红 1 条** |
| 去掉 `if (!selectionIsChannel) return false` | 「组已在用时不许再接管」必红 | **精确红 1 条** |
| 去掉 `if (groupCandidates <= 0) return false` | 「空组不编造供方」必红 | **精确红 1 条** |
| 侧栏不看 `viaFallback`（恒显渠道名） | 「必须说自动」必红 | **精确红 2 条** |

每次改回后全套恢复 **396 ✓**。

#### 生效方式：🔴 需要重启宿主

`canFallBackToGroup` / `groupMembers` / `servedByFallback` 都出现在 **`lib/index.js`**（node half）里
⇒ 这次不是纯前端改动。重启前会先在 `shared-knowledge` 喊一声。

门禁：typecheck 双半 ✓ / **396 用例** ✓ / build ✓ / pack-check ✓。

## v0.0.37

### 修正缺陷：把供应商轮询提速 20 倍之后，失败会**把那一行擦掉**（`0.0.36` 自己的缺陷，同轮修掉）

`0.0.36` 把侧栏供应商从 5 分钟改成 15 秒。**这次提速暴露了一个被低频掩盖的问题**：那一行用的
是面板那份**宽容**取数（`fetchChannels`），而它在路由不可达时**返回空列表**——空列表没有
`current`，`currentProviderLabel` 就返回 `undefined`，**整行消失**。

- 5 分钟周期下：≈每天 288 次机会，偶发闪一下，没人注意。
- 15 秒周期下：≈**每天 5760 次**。一次网络抖动就会把这一行擦掉。

🔴 **这是同一个缺陷换了个更响的形式**：本次要修的正是「那一行说了与事实不符的话」，
而把「说旧名字」换成「什么都不说」，仍在误导读者 —— 而且更难解释。

#### 修法：同一路由，两个相反的契约

| 取数 | 失败时 | 谁用 | 为什么 |
|---|---|---|---|
| `fetchChannels`（宽容，**未改**） | 返回空列表 | **面板** | 面板用户正看着空表格，空表就是一页真实的渲染 |
| `fetchChannelsStrict`（严格，**新增**） | **抛错** | **侧栏座位** | 座位没有「重试」按钮，失败时**保留上一个已知名字**比抹掉更诚实 |

⇒ 失败路径**不覆盖**已知值。这是本项目既有的三态纪律（决策 45/47：缺失绝不当 0）的同一形状：
**「读不到」不许渲染成「没有」。**

#### 用例与负控制

- `UsageBadge.test.ts` +2（共 379）：
  ① 把危害本身写成断言 —— 空响应**确实**会返回 `undefined`（⇒ 那一行会消失），所以选 strict 是有据的；
  ② 两个取数是**不同契约**（宽容那份有 `catch`、严格那份没有且 `throw`），且**座位真的用了 strict**。
- **负控制两条，各精确红 1 条**：
  ① 把座位的 `loadChannels` 改回 `fetchChannels()` ⇒ 「座位真的用了 strict」红；
  ② 把严格体切片取到文件尾（判据自身缺陷）⇒ 红 —— 这属于**先问判据对不对**那一类（决策 50）：
     它把后续函数的 `catch` 也扫了进来，报了一个它并没有真正检查的问题。已修正为两端都设边界。

#### 生效方式：⚠️ 仍**不需要重启宿主**

`fetchChannelsStrict` / `PROVIDER_REFRESH_MS` 在 `lib/client.js` 命中，`lib/index.js` **零命中**
⇒ node half 未变。刷新浏览器即可。

门禁：typecheck 双半 ✓ / **379 用例** ✓ / build ✓ / pack-check ✓。

## v0.0.36

### 修正缺陷：侧栏「当前供应商」跟着用量一起 5 分钟才刷新一次（owner 2026-11-18 报单）

owner 原话：「供应组有个bug，我设定不用供应组不生效了好像」。**随后自己核对了 Ollama 账单，
确认切换是生效的，只是显示延迟。**

⇒ 这不是路由 bug。**账本当场就能证伪**：改设置后一分钟内，请求已经全部落在新选的渠道上
（旧的组员一路 0 成功，新渠道连续成功）。错的是**侧栏那一行**，它说了一个已经过时的事实，
让 owner 合理怀疑自己的设置被忽略了。

#### 根因：两个事实共用了一个定时器，而这个定时器是为另一个事实定的

`UsageBadge` 里原本只有**一个** `setInterval`（5 分钟），同时读「今日用量」和「当前供应商」。
那个 5 分钟是 owner 2026-11-01 为**用量**定的，理由至今成立：`/stats` 要读整月账本文件，
而用量是日累计，晚 5 分钟只差一个舍入误差。

但**当前供应商不是日累计，它是瞬时事实**，且它的代价完全不同（`/channels` 只读一份设置文档，
不碰账本）。把两者绑在一起 ⇒ 必然有一方被服务得很差，而被服务差的是供应商那一行。

🔴 **判据**：两个事实的**代价**与**时效种类**都不同 ⇒ 必须两条周期。
「统一成一个更快/更慢的周期」只会把缺陷换个方向，⛔ 不是修法。

| 项 | 用量 | 当前供应商 |
|---|---|---|
| 周期 | **5 分钟**（不变） | **15 秒** |
| 一次读取的代价 | 读整月账本文件 | 读一份设置文档 |
| 时效种类 | 日累计，晚 5 分钟 ≈ 舍入误差 | 瞬时，晚 15 秒就足以让人误判设置没生效 |

#### 另外三条

1. **回到窗口立刻重读**（`visibilitychange` + `focus`）。这才是 owner 真实的动作路径：
   改完设置 → 切回对话 → 瞄一眼角落。只靠 15 秒定时器，那一眼仍会看到旧值。
   ⚠️ 只重读供应商，⛔ 不重读账本 —— 否则一个装饰性座位会被用户的标签切换变成文件读取轮询。
2. **用量周期⛔ 未被这次修复动过**（仍 300 秒，仍由用例钉着）：不能借「让供应商更新鲜」
   开一道更贵的账本轮询后门，那是拿一个静默缺陷换另一个。
3. **残余延迟如实写进 tooltip**：「最多 15 秒延迟；切换渠道后回到本窗口会立刻重读」。
   ⛔ 不写「实时」—— 它不是。

#### 用例与负控制

- `UsageBadge.test.ts` +3：供应商周期精确 = 15000，且 **< 用量周期的 1/4**（不等式单用太弱，
  挡不住「改成 4 分钟」这种回归，所以值也钉死）；用量周期**仍 = 300000**（这次没动它）；
  残余延迟上限 ≤ 30 秒且 > 0。
- **负控制**：把 `PROVIDER_REFRESH_MS` 改回 `300_000` ⇒ **精确红 2 条**（正是上面两条钉周期的）。
  改回后 **377 用例 ✓**。

#### 生效方式：⚠️ 本次**不需要重启宿主**（决策 71 的判据这次是实测的）

改动只在 client half。真实判据：`PROVIDER_REFRESH_MS`/`visibilitychange` 在 `lib/client.js` 里
命中，在 `lib/index.js` 里**零命中** ⇒ node half 确未变。

🔴 **顺带记一条我差点用错的假判据**：我先用 `container_git diff lib/index.js` 得到「no diff」，
但 `lib/` 被本仓 `.gitignore` 忽略 ⇒ 未跟踪文件**根本没有 diff 可比**，那个「no diff」是空转的。
换成在上面两个 bundle 里 grep 符号，才是真读数。

门禁：typecheck 双半 ✓ / **377 用例** ✓ / build ✓ / pack-check ✓。

## v0.0.35

### 修正能力：供应组改为**优先级顺序**，每次请求都从第 1 位起试（owner 2026-11-12 修订）

owner 看过 `0.0.34` 的 sticky 行为后不要了，原话：

> 「我觉得做个简单的优先级算法，就是供应组里的就按优先级来，**每次切换都从 1~n 过一遍使用首个能用的**」

#### 改了什么

| 项 | `0.0.34` | `0.0.35` |
|---|---|---|
| 起点 | sticky 游标记住上次位置，下次从那里起 | **永远 index 0** |
| 耗尽后的下一次请求 | `c→a→b`（回绕） | **`a→b→c`** |
| 组内状态 | `SupplyCursor`（**参与路由**） | `SupplyStatus`（**只供显示，绝不参与路由**） |
| `POST /supply/reset` | 存在 | **删除**（没有游标可重置） |
| 面板「从第 1 位重新开始」 | 有 | **删除**（充值即生效，无需动作） |
| 路由表 | 5 条 | **4 条** |

`selectChannel()` 现在**没有 `cursor` 参数** —— 这不是省事，而是**最可靠的保证方式**：
一个调用方可以传的参数，等于给旧行为留了一个入口。

#### 为什么推翻自己刚发的东西（决策 97）

sticky 游标换来的是「一次故障总共只白撞一次 402」。代价是**优先级顺序会被历史悄悄改写**：
第 1 位欠费期间，后面某家顶上；**给第 1 位充值后它不会自动回到第一位**，而「不会自动回来」
这件事**没有任何信号** —— 面板不报错、日志不记、用户只会觉得「这家怎么还是一直不用」。

owner 的判断本轨迹照办：**一次不花 token 的 402 往返**（配额拒绝在生成前返回，不计费）
换 **优先级顺序永远等于配置顺序**，是划算的。

⚠️ 如实标注代价：第 1 位欠费期间，**每次**请求都会先多一次 402 往返才开始干活。

#### 顺带修掉一个真缺陷：`exhausted` 被过度触发

`0.0.34` 里只要「没有成员服务成功」就置 `exhausted=true`，于是**中途失败**（成员 1 报
`SERVER`、或已吐内容后失败）也会让面板显示「全组均不可用」—— 而成员 2、3 明明都是好的。

`noteExhausted(id)` 改成 `noteFailure(id, exhausted)`，`exhausted` 只在**走完整个列表**时为真：

- 组真的走完了 ⇒ `exhausted: true`，面板「全组均不可用（最后试的是 X）」；
- 中途失败且还有成员没试过 ⇒ `exhausted: false`，只是这次请求失败，组是好的。

「全组均不可用（最后试的是 X）」里的 X 取新字段 **`lastTried`**，⛔ 不是 `lastSwitch.to`：
一个请求可以**根本没发生过切换**就失败（成员 1 直接 `SERVER`），那时 `lastSwitch` 描述的是
更早的、无关的一次切换。

#### 用例

- `route.test.ts`：删掉「sticky 起点」「clamp 越界」两条（语义已不存在，**删的是判据不是被测
  行为**——那两条行为本身被移除了）；新增「永远从第 1 位起」「连调两次结果相同」
  「首位悬空不占位」。
- `failover.test.ts`：整个 `SupplyCursor` describe 换成 `SupplyStatus`，其中一条
  **结构性钉死「它没有任何路由形状的访问器」**（把 prototype 的方法名当断言）——
  将来谁把读数接回路由，这条会红。
- `supply-exhaustion.test.ts`：**整个文件重写**。旧版模拟 sticky 轮转，新版断言
  **每个请求都 a→b→c，且连续三次都是 a→b→c**，另加「充值后下一个请求立刻用回 a」
  「健康的首位服务时不碰任何人」「非切换码不换家」「悬空成员跳过」。
- `current-provider.test.ts` +4：侧栏 `供应组 · <名字>` / `供应组 · 全部不可用` /
  只有 `供应组` / 服务中的 id 不在列表里时的回退。
- `panel-writes.test.ts` +3：**没有任何自愈按钮**（含路由字符串）、`供应组 · 全部不可用` 与
  「正在使用」两条线都存在、组行的说明文案写的是优先级规则而不是轮转。
- `index.test.ts` / `http.test.ts`：路由表回到 **4 条**。

#### 负控制（各实测，不是推断）

| 改坏什么 | 期望 | 实测 |
|---|---|---|
| `selectFromGroup` 从非 0 位起（`[...slice(1), head]`） | 「永远从第 1 位」必红 | **精确红 15 条**（route 4 + supply-exhaustion 11） |
| `noteFailure` 忽略 `exhausted` 参数、恒置 `true` | 「中途失败≠全组耗尽」必红 | **精确红 2 条** |
| 标签里去掉 exhausted 分支（`supply?.exhausted === false && false`） | 「全组均不可用」文案必红 | **精确红 1 条** |
| `shouldFailover` 返回 `true` | 触发集必红 | **红 7 条**（跨 failover + supply-exhaustion） |

每次改回后全套恢复 **374 ✓**。

门禁：typecheck 双半 ✓ / **374 用例** ✓ / build ✓ / pack-check ✓。

## v0.0.34

### 新增能力：供应组（supply group）—— 按顺序用多家渠道，余额不足自动换下一个

owner 2026-11-12：「可开启的供应组，把已配置的渠道放进组内，开启后组内顺序使用、顺序可调整，
当遇到余额不足的时候自动切换到组内下个供应商，确保供应不中断；**供应组只能有一个**」。

**这条推翻了决策 7**（2026-10-19「v1 只做手动指定，不做故障转移」）。当时的两个代价现在**被接受**，
并且各自被收容而不是被无视：

| 当时的反对理由 | 现在的处置 |
|---|---|
| 「不静默改道，请求不该落到用户没选的地方」 | 面板把**组本身**显示为当前供应商，并列出「正在使用：X（第 N 位）」与「最近切换：A → B（QUOTA）」 |
| 「切渠道会让 prompt cache 失效」 | **sticky 指针**：一次故障只切**一次**，之后直接从新位置开始；否则每次请求都要先白撞一次 402 + 废一次缓存 |

#### 设计上最要紧的一条：供应组是 `current` 的一个值，不是一个开关

`current` 现在可以是渠道 id，也可以是哨兵 `__group__`。**没有** `supplyGroup.enabled`：

- 两个轴会互相矛盾 —— `enabled: true` 但 `current: 'opencode-go'`（到底谁在上？）、
  `enabled: false` 但什么都没选（是关掉了组，还是从没选过渠道？）；
- 面板就得写一套仲裁规则，那套规则本身会成为新的 bug 面 —— 这正是当年退役 per-channel
  `enabled` 的原因（见 `channels.ts`）；
- 哨兵刻意**不是合法渠道 id**（`__group__` 过不了 id 校验），所以永远不可能有渠道跟它撞名。

⇒ 「只能有一个组」也因此是**形状保证**（单个数组表达不了第二个），而不是一条需要校验的规则。

#### 切换触发集（`src/failover.ts`）

| 失败码 | 切？ | 理由 |
|---|---|---|
| `QUOTA` / `ACCOUNT_QUOTA` | ✅ | 余额没了，后续每次尝试都一样失败 |
| `AUTH` / `INVALID_CREDENTIAL` / `MISSING_CREDENTIAL` | ✅ | key 已被判死 / 根本没有 key —— 这家结构上不能服务 |
| `RATE_LIMIT` / `SERVER` / `TIMEOUT` / `TRANSPORT` / `STREAM_CLOSED` | ❌ | **瞬时**故障，交给重试层（`0.0.33` 的 100 次）。在这里切会让流量在几家之间来回弹，每次都废一次缓存 |
| `CONTEXT_WINDOW_EXCEEDED` | ❌ **绝不** | 见下 |
| `ABORTED` | ❌ | 调用方主动取消，切了就是无视他的意图 |

🔴 **`CONTEXT_WINDOW_EXCEEDED` 必须永不触发切换，这是承重的排除**，两条独立理由，任一条都够：
1. **帮不上忙**：组内每家都是同一个模型、同一个窗口 ⇒ 下一家面对同一个超长请求，同样失败。
2. **危险**：宿主把这个码读成「确实溢出了」，答复是**破坏性恢复路径**（`compactIfNeeded(…,
   'context-overflow')` 整段压、retain=0、跳过阈值 —— `0.0.32` 那次事故）。切它等于把一次错误
   放大成 N 次「删历史」。

#### 三条硬边界

1. 🔴 **已经吐过内容就不再切**。chunk 一旦 yield 出去就收不回（会话已写、用户已看到），此时换家
   会把两个不同供应商的输出拼成一条消息，且没有任何接缝标记。⇒ 中途失败只报错、不换人。
2. **账本按每次尝试各记一条**，不是按请求记一条。「这次在 A 花了 40k、又在 B 花了 2k」是关于两个
   账号的事实；合并成 B 名下一条会让 A 的花销消失 —— 正是这个账本要消灭的那类静默错记。
3. **成员悬空 ⇒ 跳过并在面板列出**，不让一个失效 id 把整个 provider 打掉（同决策 26/31 的方向：
   能力消失要看得见）。整组都悬空才报 `GROUP_EMPTY`，且**两种空法的文案不同**
   （「没配成员」vs「配的都是不存在的」—— 修法不同）。

#### sticky 指针

- 存**内存**，⛔ 不持久化：写设置就是一次 revision bump，而 revision 冲突正是 owner 报的
  「保存时好时坏」（决策 85）。且它是进程级状态 —— 宿主重启后重新从第 1 位探起才是对的。
- **成员表一变就自动归零**（按成员列表的字符串签名判定）：索引只对一份列表有意义，
  否则指针可能指向另一个渠道。
- 游标越界时**夹到末位而不是回绕**：回绕会让每次请求都先去撞一次已知死掉的第 1 位。
- 面板有「从第 1 位重新开始」按钮（`POST /supply/reset`，**POST 不是 GET** —— GET 会被预取而
  静默撤销用户正依赖的降级）。

#### 面板：供应组是**选择列表里的第一个选项**（owner 的「选择感」）

owner 追加：「开启供应组时相当于选中了供应组作为当前使用，则下方就没有选中模型了，这个体验上要做好，
给用户供应组是一种选择的感觉」。

⇒ 组用**同一个 `name` 的 radio**，与渠道并列在同一个列表里，而不是上方一个开关：

- 浏览器自带的 radio 语义**免费保证**「恰好一个选中」⇒ 选组时下方每个渠道**自动失去选中**，
  这正是 owner 要的那个感觉；
- 选组写的是**同一个字段**（`current` + 哨兵），没有第二个会走偏的开关；
- 组行比渠道行高：它还兼作容器（成员、顺序、实时游标都在这里）。

成员编辑（↑↓ 调序、移出、加入、重置）**渲染在 `<label>` 外面** —— label 内控件的点击会被转发给
radio，按钮放进去会让「↑」顺带重新选中组。用例结构性地钉住这一点。

侧栏读数：组在用时显示 `供应组 · <当前成员名>`（4 字前缀，坐席 256px 装得下），
它同时说出两件事：**组在负责**，以及**此刻在跟谁说话**。

#### 用例

- `route.test.ts` +8：组的顺序优先于配置顺序、sticky 起点、越界夹紧、悬空跳过、两种空法、
  纯渠道选择不带 alternates、哨兵不算 danglings。
- `failover.test.ts` +14：触发集逐条、`CONTEXT_WINDOW_EXCEEDED` 永不切、
  「已吐内容不切」的闸门（负控：去掉 `!emitted` 后**必红**）、游标跨请求记忆 / 成员表变更归零 / reset。
- `panel-writes.test.ts`：把「label 里不许有 action 按钮」从**只查第一个 label** 改为**遍历所有
  label** —— 组行现在也是 `ad-rowPick`，而它的成员编辑区全是按钮，正是这条判据要防的形态。
- 路由表期望 +1（`/supply/reset`）。

门禁：typecheck 双半 ✓ / **352 用例** ✓ / build ✓。

## v0.0.33

### 新增能力：把这条路由的重试次数提到 100（owner 2026-11-10）

owner：「增加个能力，把 dsh 的模型调用重试 patch 到 100」。

**落点是宿主本来就留好的那个缝**，不是我们自己加一层重试：

| 环节 | 位置 |
|---|---|
| 注册时**按路由捕获**策略 | `dsh-llm/lib/index.js:1876`：`adapter.providerRetryPolicy(provider) ?? resolveRetryPolicy(undefined, …)` |
| 不覆盖就吃**宿主默认值** | 同一行的 `??` 分支 ⇒ `DEFAULT_MAX_RETRIES = 5`（`dsh-llm/lib/types/retry-policy.js:12`） |
| 失败时交给谁 | `dsh-agent-loop/lib/index.js:934` 把 `retryPolicy` 投进 `agent/request-error` 瀑布 |
| 真正执行重试 | 可选插件 `dsh-llm-retry`（`dsh-llm` 自己**从不**重跑请求） |

⇒ 本仓实现 `providerRetryPolicy()` 返回 `{ mode:'normal', maxRetries:100, … }`。

🔴 **只提高次数，⛔ 不动失败分类学**。`retryableCodes` / `backoff` / `mode` 全部照抄宿主现值：

- `CONTEXT_WINDOW_EXCEEDED` **仍然不在可重试集合里** —— 这是 `0.0.32` 的命根子（那个码在宿主里连着
  「整段压缩」的破坏性恢复路径，重试它等于反复邀请压缩）；
- `AUTH` / `QUOTA` / `INVALID_*` 同样不可重试（注定失败的请求重试 100 次只是把失败拖长）；
- `mode` 保持 `normal`：改成 `always` 会在一个永远用不了的 key 上**无限重试**。

**代价与边界（如实标注）**：单点故障上最坏会重试 100 次，受 `backoff`（初始 500ms、上限 10s、抖动 10%）
约束；上游**间歇性** 5xx（正是 `0.0.32` 处理的那个 `workspace_billing_scope_unavailable`）现在大概率能挺过去。
⚠️ 这是**给宿主的请求，不是保证**：没装 `dsh-llm-retry` 的组合会忽略它（仍然每条流只尝试一次，符合 `dsh-llm` 文档）。

**一个只有 TypeScript 会告诉你的形状**：宿主**输入**配置把退避嵌在 `backoff` 名下，而**解析后**的策略是**平铺**的
（`ResolvedNormalRetryPolicy extends ResolvedRetryBackoff`，`dsh-llm/lib/types/retry-policy.d.ts:46-50`）⇒
`initialDelayMs` / `maxDelayMs` / `jitterRatio` 是 `mode` 的**兄弟**而不是子对象。写成嵌套对象在 TS 下编不过，
但在 JS 里会**静默退回默认值** —— 已在注释与用例里各钉一次。

### 用例

- 精确断言 `maxRetries === 100`（同时钉常量与 adapter 的答案，防两者各自漂）；
- 断言退避三字段**平铺**且 `backoff` 为 `undefined`；
- 🔴 断言可重试集合**恰好**是宿主那五个，且 `CONTEXT_WINDOW_EXCEEDED` / `AUTH` / `QUOTA` 均**不在**其中；
- 断言策略**冻结**（宿主注册时捕获一次，可变对象等于事后改行为而无从观测）。
- **负控制**：去掉覆盖（返回 `undefined`，即退回宿主默认）⇒ **精确红 3 条**。

门禁：typecheck 双半 ✓ / **330 用例** ✓。

## v0.0.32

### P0：上游 503 超时被判成「上下文超限」，导致宿主整段压掉会话

owner 报「上下文压缩怎么回来了，工作没法做了」——1 MB 窗口、只用了 5.7万~12.8万 token，
压缩却反复触发，同一轮里 **3 次**。S142 定位到本仓并派单（材料：真串、复算脚本、真实会话日志）。

**根因链**：上游回流一句 Go 的 HTTP 超时（与上下文无关）：

```
503: {"code":"workspace_billing_scope_unavailable","message":"… context deadline exceeded
(Client.Timeout exceeded while awaiting headers)","type":"workspace_billing_scope_unavailable"}
```

而本仓的判据是**跨词子串**：`text.includes('context') && (…includes('exceed'))` ——
`context`（来自 `context deadline`）＋ `exceed`（来自 `Client.Timeout exceeded`）双双命中。

🔴 **这个码不是普通错误码**：宿主把它读成「确实溢出了」，走的是**破坏性恢复路径** ——
`compactIfNeeded(…, 'context-overflow')` 整段压缩、**retain=0**、**跳过 800000 阈值**。
同一个错误落在 `pressure` 分支本来是安全的（要过阈值），落在 overflow 分支就是**删除历史**。

**修法：不是把子串收紧，是改用权威**。宿主已自带 `isContextWindowExceededError`
（`@deepseek-ai/dsh-llm`，官方 adapter 用的就是它），它只认真正点名上下文边界的话术
（`context length exceeded` / `maximum context window` / `too large for the model context` …）。
本仓自己再写一条规则只会与宿主漂移 —— 而**往这个方向漂移的代价是删数据，不是多重试一次**。

**检查顺序也改了，并说明为什么与官方 adapter 相反**：

| | 官方 adapter（`dsh-llm-deepseek/lib/index.js:1776-1782`） | 本仓（改后） |
|---|---|---|
| 顺序 | 401/402/429 → **上下文话术** → 400/413 → 5xx | 401 → rate → quota → **上下文话术** → SERVER |
| 理由 | 它的话术判据本来就精确 | 我们的话术判据曾是子串 ⇒ **贵的判据放最后**，任何被认出的 5xx / 超时都先落 `SERVER` |

**非对称是这次的设计依据**：多判成 `SERVER` 最坏是多重试几次（上游本来就有 `maxRetries`）；
多判成 `CONTEXT_WINDOW_EXCEEDED` 是**整段会话被删**。方向错得不对称，所以保守。

### 用例

- **负控制（真实上游串）**：把日志里那句 503 **逐字**写进用例，断言 `!== CONTEXT_WINDOW_EXCEEDED`
  且 `=== SERVER`。另加一组同族措辞（`context deadline exceeded` / `Client.Timeout exceeded` /
  `request timed out` / `504 Gateway Timeout` / `500 Internal Server Error`）全部不得落进溢出类。
  ⇒ 改回旧判据 **精确红 2 条**，红的信息直指那句真串。
- **正控制（必须留着）**：真超限串仍判 `CONTEXT_WINDOW_EXCEEDED`
  （`maximum context length` / `context_length_exceeded` / `context window exceeded` /
  `prompt is too long for this model`）。没有它，「永不返回溢出码」也能让负控制全绿 ——
  那等于把唯一无法用别的方式恢复的情况也一起静默掉。

门禁：typecheck 双半 ✓ / **326 用例** ✓。

## v0.0.31

### 移动端：删掉每行的「改名」，并修掉它背后的布局病根

owner 2026-11-06 带着手机截图来报：「删掉改名这个功能吧，能让移动端看起来正常点」。

**截图里的真问题不是那个按钮，是布局**：390px 视口下，渠道行的名字列被压成竖条，
`deepseek-v4.1-flash` 和余额读数**一行一个碎片**印出来 —— 界面上每个控件都还在，没有一个还读得懂。

**病根**：`.ad-rowActions` 带 `flex-shrink: 0`，四个按钮的固有宽度（≈272px）把同一 flex 行上的
名字列挤到 min-content。`.ad-row` 早就写了 `flex-wrap: wrap`，那个 `flex-shrink: 0` 让它永远没机会生效。

**两件一起做**：

1. **布局**（真正的修复）：
   - `.ad-rowActions` 去掉 `flex-shrink: 0`，改 `flex-wrap: wrap` + `justify-content: flex-end` + `margin-left: auto`；
   - `@media (max-width: 520px)` 里 `flex-basis: 100%` ⇒ **按钮组换到名字下面一行**，按钮本身 `flex: 1 1 auto`
     等分宽度。宽屏完全不变。
2. **删「改名」**（owner 要的那一件）：每行的改名按钮 + 它的内联输入框 + 两个 state + `renameChannel()` 全删。

   🔴 **为什么删的是它而不是别的三个** —— 判据是「它管的事在别处还找不找得到」：
   - 改名 ⇒ **添加渠道表单里的「显示名」字段本来就能改名**（写的是同一个 `channels.<id>.label`）；
   - 更换密钥 ⇒ 没有第二个入口，删了 key 就永远改不了；
   - 移除 ⇒ 没有第二个入口，删了渠道就永远删不掉；
   - 测试 ⇒ 「这个中转通不通」唯一的答案来源。

   🔴 **代价如实写在代码注释里**：改名的可发现性下降，现在靠表单里那句说明 （已于本次补上：
   「这一格也是改名的唯一入口…」）。运行时的 `label` 支持一字未动，加回按钮只需要一个 `<button>`。

### 用例：两条钉住旧按钮的断言，改判据而不是删

- 「显示名可编辑、改名不动 id」⇒ 判据**改锚**到添加表单：`setField(['channels', id])` + `entry.label = label`
  ⇒ 名字走 `label` 成员，**永不走 id**。这是那条要求本身，与按钮在不在无关。
- 「改名按钮不能顺带选中渠道」⇒ 判据**泛化**：`<label class="ad-rowPick">` 里**不许出现任何 action `<button>`**
  （label 内的控件点击会被转发给 radio）。
  ⚠️ 密钥内联表单（`{keying === row.id && …}`）**合法地住在这个 label 里**，且它不驱动选中 ——
  第一版泛化写成「一个 `<button>` 都不许有」，被这条真阴性打红，随后精确剥掉那个子树才成立。

**负控制**：在 label 里塞一个 `<button>` ⇒ **精确红 1 条**，红的信息直指 `ad-rowPick` 子树。

门禁：typecheck 双半 ✓ / **323 用例** ✓ / build ✓。

## v0.0.30

### 修 `0.0.29` 自己引入的一处缺陷：note 被无条件追加，把余额那一行撑爆

🔴 **这是真机载荷抓出来的，不是单元测试抓出来的** —— 值得单独记一次。

`0.0.29` 为了让 Ollama 的周期显示出来，把 `formatBalance` 改成**无条件追加 `note`**。而 OpenCode Go
的 `note` 是 `subscription usage windows; the credit balance is not readable with an API key`。
于是它那一行真实变成了：

```
rolling 93%（还有 2 小时） · weekly 50%（还有 5 天） · monthly 23%（还有 2 天） · subscription usage windows; the credit balance is not readable with an API key
```

三个窗口已经把问题答完了，后面还拖一句"为什么没有金额"的英文说明 —— 而**"没有金额"读者已经看得见**。

**修法（判据化，不是删一个字符串）**：`describeNote` 改成**只认 `period A → B`（Ollama 唯一携带
事实的形状），其余一律返回 `undefined`** ⇒ "这条 note 值不值得占一个位置"变成渲染层**能据此行动的决定**，
而不是一个它无从分辨的字符串。

### 同时补一条兜底：全空时才把 note 请回来

⚠️ 无条件丢弃也有反例：`parseOpenAIBilling` 对 new-api 的「无限额度」哨兵**返回 note 但没有任何金额**。
丢弃它会让那一格变成 `无可读数值` —— **一个更好看的谎**。

⇒ 规则：**note 被丢弃 ∧ 其它内容为空** ⇒ 仍显示 note 原文。
判据写成三行并存：`describeNote` 返回 undefined／空行时显示原文／有内容时不回来。

### 负控制
把 `describeNote` 的 `return undefined` 改回 `return note` ⇒ **精确红 3 条**，第一条的失败信息
直接把那串英文打印出来。

### 测试
全套 **323 例**绿。typecheck 双半 ✓ / build ✓。

## v0.0.29

### ① 有时限的渠道显示「还有多久」（owner 2026-11-03）

owner：「对于有时间限的渠道，opencode go 和 ollama 显示 还有多久」。

**两个渠道都在按时钟计量，但暴露时间的方式完全不同** —— 这是本轮最花时间的一格：

| 渠道 | 时间从哪来 | 改造前屏幕上是什么 |
|---|---|---|
| OpenCode Go | 三个窗口**各带** `resetsAt`（活读数 `2026-11-03T15:00:58Z` / `11-09T00:00Z` / `11-06T03:55Z`） | `rolling 95% · weekly 51% · monthly 24%` —— **百分比在，时间被丢掉** |
| Ollama Cloud | **没有窗口**，周期结束埋在 `period.from → period.until` 里 | `46.76 USD` —— 金额在，**周期信息完全不可见** |

🔴 **Ollama 那格不是「没解析」而是「解析了没渲染」**：`parseOllamaBalance` 早已把周期拼进 `note`，
但 `formatBalance` 在**有金额时会提前返回**，把 `note` 整个丢掉。而 Ollama 恰好**同时有金额和周期**
⇒ 它是唯一两个条件同时成立、因而必然丢信息的渠道。

**新增两个纯函数**（`panel-api.ts`）：
- `formatTimeUntil(resetsAt, now)` —— 分钟 / 小时 / 天三档，**单位跟着量级走**（`还有 3 天` 有用，
  `还有 2847 分钟` 是让人做算术）。
- `describeNote(note, now)` —— 只重写 `period A → B`，其余散文原样放行。

### ② 侧栏加一行「当前供应商」（owner 2026-11-03，附截图）

好让「现在请求走的是哪个渠道」不必开设置就能看见。
- 服务端 `/channels` 新增 `current` 字段，**取的是路由真正在用的那个值**，不是设置文档里"写下的"值。
- 服务端依赖声明为**可选**：字段缺席按「未选择」处理。装饰性字段⛔ 不得有办法搞挂整张渠道表
  （实测抓到过：加硬依赖后 7 条既有 http 用例直接 `deps.current is not a function`）。
- 🔴 **文案按 owner 同日的约束「左下角空间小，字少点」做到最短**：只给渠道自己的 label，
  **不加「当前供应商：」前缀** —— 那个前缀要吃掉这一行约 20 个字里的 6 个，然后把真正要看的部分挤成省略号。
- 布局从单行改**两行竖排**（同样是因为「空间小」：横向会挤进 256px 的 footer 行）。
  让位顺序不变：**标签与渠道名可省略，数字不可**。

### 三种「没有时间」必须分得开（本轮最承重的判据）

| 情形 | 显示 | 若合并成一种会怎样 |
|---|---|---|
| 渠道没报时间 | **什么都不显示** | — |
| 时间已过 | **`已重置`** | 说 `还有 0 分钟` ⇒ **永远**像马上要重置，而真相是**屏幕上这个百分比已经过期** |
| 时间读不懂 | **什么都不显示** | 当成"现在" ⇒ 每个坏时间戳都长得像"刚刚重置过" |

负控制实测（每条都真跑过，精确红）：
- 「已过」改成 `还有 0 分钟` ⇒ **红 1 条**
- 「没报」改成 `已重置` ⇒ **红 2 条**（窗口与 `formatTimeUntil` 各一条）
- 去掉 note 渲染 ⇒ **红 2 条**（Ollama 周期丢失 + 纯文字 note 被吞）
- `currentProviderLabel` 改成取 `channels[0]` ⇒ **红 2 条**（选错渠道 + 悬空 id 不再报 `未找到`）

### 测试
全套 **322 例**绿（`0.0.28` 是 300，新增 22 条）。typecheck 双半 ✓ / build ✓。

## v0.0.28

### 加上标签、刷新周期改成 5 分钟（owner 2026-11-01 两条）

owner 对 `0.0.27` 的座位满意（「这个位置我满意」），另提两条 —— **都只动呈现，不动口径与位置**：

1. **「显示的内容多几个字，注明是今日 token 消耗」** ⇒ 徽章前面加一行可见文字 `今日 Token 消耗`。
   🔴 **为什么这不是可有可无的装饰**：侧栏底部那一行紧邻账号区，一个孤零零的 `1525.9M` 可以被读成
   余额、额度、花费、请求数 —— **任何一种都可能**。一个要靠猜才知道含义的数字，比没有数字更坏，
   因为它诱发一个**一眼就下的错结论**。原来的 `title` 里写了口径，但那要悬停才看得见。
2. **「每5分钟刷新一次值」** ⇒ `USAGE_BADGE_REFRESH_MS` 由 `60_000` 改 `300_000`。
   ⚠️ **代价如实记**：屏幕上的数字**最多可能旧 5 分钟**。换来的是这条路由的读盘次数降到 1/5
   （每次调用要读整月的账本文件）。

### 两条要求都进了**承重**判据（各自做过负控制）

| 判据 | 负控制（把值改回去 → 必须精确红） | 实测 |
|---|---|---|
| `REFRESH_MS === 300_000` | 改回 `60_000` | **精确红 2 条**，红的信息就是 `expected 60000 to be 300000` |
| 标签含 `Token` 与 `今日`、长度 ≤14 | 改成 `消耗量` | **精确红 1 条**，`expected '消耗量' to contain 'Token'` |

🔴 **为什么刷新周期那条要写成「精确等于」而不是「≥60秒」**：后者对**旧的**一分钟周期也成立，
那它就是一条**无法区分被判对象**的判据 —— 与决策 69 同族（判据看不到被判对象）。
⛔ 也别把它改成字面量塞在调用点：这个数是"屏幕上的数字有多旧"的唯一决定因素，必须能被找到、被断言。

### 布局风险与处置：标签可以被截断，数字不行

座位只有 **256px** 宽且与账号控件同行。处置是明确的**不对称**：
- `.ad-usageBadge` 加 `min-width:0` + `max-width:100%`；**没有 `min-width:0`，flex 子项拒绝收缩**，
  标签的 `text-overflow` 永远不会触发，徽章会直接溢出那一行（这是 CSS 里最常被漏的一格）。
- 标签：`overflow:hidden; text-overflow:ellipsis`，**允许省略**。
- 数字：`flex:none`，**不许被挤压**。

⇒ 判据：**截断标签只是降解，截断数字就是错误读数**。一个 `1525…` 比 `今日 Token 消耗 1525.9M`
坏得多，而它们占用同一块空间，所以必须指定谁先让位。

### 测试
全套 **300 例**绿（`0.0.27` 是 297，新增 3 条）。typecheck 双半 ✓ / build ✓。

## v0.0.27

### 🔴 移到全局位置：`sidebar.footer.action`（owner 裁定「放会话标题了不太合适」）

`0.0.26` 修好了「注册不进 ledger」，徽章的座位是 `conversation.header.leading`。owner 随后裁定**座位
本身不对**：「你这个放会话标题了不太合适，能不能放全局一些的地方，**数量没问题**」。

**这是座位问题，不是读数问题** —— 实测坐标 `x=300,y=10`，紧贴会话标题右侧；而那个数字统计的是
**整台机器当天**的用量。放在会话标题旁，读者会把它读成「这个会话用了多少」。数字一直是对的，
**是座位在说错话**。

**新座位 = `sidebar.footer.action`**（侧边栏底部、设定入口上方）。判据不是"看着更顺眼"，而是三条实测：
- `specOf(...)` 在**活的注册表**里返回 `{ kind:'list', scope:'root' }` ⇒ **不依附会话**，且是加法式
  （`list` 可容纳多项），不是抢别人的 `single` 位；
- 插入后父容器高度 0 → 18，**只在本行内撑开**，不挤压侧边栏其它区域。
- ~~已有一个房客 `cordis-panel` ⇒ 这是宿主自己插件也在用的**正式座位**，有先例~~ ——
  🔴 **这条已在 `0.0.27` 装机后被现场证伪**（见下），保留删除线是为了让下一个读者**不必再查一遍**。

**被否决的两个候选（附否决读数，供下一个人免走一遍）**：
- `sidebar.brand.mark` / `sidebar.brand.name` —— 才是字面意义上的左上角，但两者都是 `single` 且已被
  宿主自己的 logo 与 wordmark 占满。占它 = 遮蔽宿主 UI，本插件不该做。
- `shell.bottom` —— 同样全局（`single`/`root`），且探针实测**不会撑开外壳**（813→813），是合格的备选；
  但它在窗口最底边、当前零房客、无先例，故降为备胎。

### 🔴 装机后更正一条：`cordis-panel` 那个"先例"不成立（主证未受影响）

`0.0.27` 装进真机后现场查 DOM：`[class*=cordis]` **零命中**，`sidebar.footer.action` 座位下
**只有徽章一个**（`slotCount: 1`）。⇒ 上面写的「已有房客 `cordis-panel`」**在活页面上不成立**。

**为什么这不推翻落点结论**：真正的凭据是**活注册表 `specOf` 返回的 `{kind:'list', scope:'root'}`**，
它站得住，且它才是「不依附会话、加法式不抢位」的直接证据。「有先例」只是**旁证**。

⇒ **教训（已进本轨迹决策 72）**：旁证可以写，但 **⛔ 不得与主证据并列成"三条实测判据"** ——
日后旁证被推翻时，读者会以为**整个结论**都不可靠，从而重走一遍也许本不必走的路。
**主证与旁证要分开标。**

### 🔴 更正 `0.0.24` ~ `0.0.26` 期间写下的一个错误结论

那三版反复写「对一个未声明的 key 调 `register` 是**被接受然后丢弃**，静默无报错」。**这是错的**，
而且正是它让三次排查走空：

`register()` 对未声明的 key **直接抛异常**：
`slot "…" is not declared (a parent entry's children table must declare it)`。

真正的静默来源是**这条异常怎么被吞掉的**：它从 cordis effect 里**逃逸为 uncaught**，因此**不经过
`console.error`/`console.warn`**。于是我用 console 拦截做的探针读到零输出，就把"探针没抓到"读成了
"没有错误"。只有 `window.onerror` 看得见它。

⇒ 判据（比这个 bug 本身更值钱）：**探针的观测面必须覆盖异常的真实出路**。「我拦了 console 且没动静」
不等于「没有异常」。

### 注册被拒现在会上屏（不修任何东西，只让它可见）

`register` 外包 `try/catch`：`console.error` 一条**再原样 throw**（不吞）。三次发版各烧掉一个
publish-安装-重启周期，就是因为这个失败形态与成功**外观完全相同**。

### 测试

`tests/header-slot.test.ts`（新，10 例）用**真的 `SlotCore`**复现宿主的两步声明顺序，并钉住：
注入父 key 时子 key 仍未声明、未声明时注册**抛**而不是被吞、`list` 座位**必须带 id**、
以及「徽章不得再挂回会话标题」。全套 **297 例**绿。负控制：把注入点改回父 key ⇒ **精确红 1 条**。

### 🔴 附一条实测机制：只改 client half 的版本 **不需要重启宿主**

本轮装机后徽章**未经重启**就出现了，我没有把它当成"运气好"，而是去查了为什么。读数（npm 发布物逐字节比对）：

| 文件 | `0.0.26` | `0.0.27` |
|---|---|---|
| `lib/index.js`（node half） | 111868 B / `2ab46fdd…` | 111868 B / **同一个** `2ab46fdd…` |
| `lib/client.js`（client half） | 81617 B / `75ed622f…` | 81853 B / `b9e71820…` |

⇒ `0.0.27` 与 `0.0.26` 的 **node half 逐字节相同**，只有 client half 变了。

机制：client bundle 由 `/plugins/??dsh-any-deepseek/client.js&rev=<hash>` 按请求从磁盘取，
rev 一变浏览器就重新拉（本轮实测两次重拉：`rev` `690391ba…` → `0d678896…` → `ab513209…`）；
而 node half 是**进程内模块**，只有它变了才需要重启。

🔴 **为什么值得写进 CHANGELOG 而不只是 SESSION**：这省掉一次**全宿主中断**——每次重启会打断
所有 live 会话（本轨迹的历史上曾一次打断 11 条）。⇒ 发版前先比 node half 的字节，
⛔ 不要把「发版」默认等同于「要重启」。
⚠️ **边界**：本条只证「client 改动免重启」。node half 改动（路由 / 账本 / 适配器）仍需重启 ——
徽章读的 `/any-deepseek/stats` 就属 node half，它没变，所以本次才免得了。

## v0.0.26

### 🔴 真因：注册 slot 前必须先等**父 slot** 存在（`0.0.25` 也错了）

> ⚠️ **本段结论已被 `0.0.27` 更正**：宿主并不"接受然后丢弃"，它**抛异常**——只是该异常从 cordis
> effect 逃逸为 uncaught，不经过 `console`。详见 `v0.0.27` 的「更正」一节。以下保留原文以记录
> 当时是怎么想的。

`0.0.25` 的假设（把 `dsh-client-ui-conversation` 加进 `dsh.client.inject`）**被证伪**：
真浏览器里 `__DSH_BOOT__.entries` 确认 inject 已含该包、bundle rev 也换了新值、代码逐字在跑，
而 `<div data-slot="conversation.header.leading">` **依然是空的**。

**真因（宿主源码 + 宿主自己的插件双重佐证）**：

某个 slot key **只有在父注册声明它之后才存在**。宿主在 `registerHeader()` 的 `children` 表里声明
`conversation.header.leading`（`dsh-client-ui-conversation/lib/client.js:19834-19846`）。
对一个注册表**还没见过**的 key 调 `slots.register`，**会被接受然后丢弃** —— 静默、无 console 报错，
而槽位 `<div data-slot>` 仍然渲染（空的），因为**父**是存在的。
⇒ 这解释了为什么我先前每一条判据都绿：容器在，只是里面没人。

**正解**：`ctx.slots.inject('<父 slot>', () => ctx.slots.register(...))` —— 先等父 slot 注册完成再注册子。
这不是我发明的顺序：宿主自己的 `dsh-client-ui-open-in-app` 就写着
`ctx.slots.inject("conversation.session.header.utilities", () => ctx.slots.register({…}))`；
`dsh-client-ui-settings-plugins` 对 `settings.section` 也是同款。
**抄一个被验证过的宿主模式，好过自己发明顺序。**

🔴 **这条与决策 23 是同一个病，作用对象不同**：23 说的是「声明**服务**，让 cordis 等而不是抢」；
这条是「声明**父 slot**，让 slots 等而不是抢」。**我写了 23 的判据，却没把它迁移到 slot 上。**

### 门禁
`typecheck` 双半 ✓ / **287 用例** ✓ / `build` ✓。
**生效判据（唯一）**：真浏览器里 `.ad-usageBadge` 存在**且**能读出数字。
⛔ 「装上了」「版本对了」「代码在 bundle 里」这三条在 `0.0.24` 与 `0.0.25` **都绿过，而徽章不存在**。

## v0.0.25

### 🔴 徽章在真浏览器里没出现 —— 根因不是 CSS，是**运行期依赖清单**（`0.0.24` 的缺陷）

`0.0.24` 装了、重启了、代码确在 bundle 里，但槽位容器
`<div data-slot="conversation.header.leading">` **是空的**，控制台零报错。按决策 22 的说法：
**这正是最贵的一类失败 —— 所有「送达了吗」的判据全绿，而东西不在。**

定位过程（三步，都是读数不是猜）：
1. `document.querySelector('.ad-usageBadge')` ⇒ `null`；但槽位 div 存在 ⇒ **注册没被接受**；
2. 我的注册代码确实在合并 bundle 里（`fetch` 那条 `/plugins/??…dsh-any-deepseek/client.js` 逐字命中）；
3. 🔴 **`window.__DSH_BOOT__.entries` 是宿主自己的插件清单** —— 里面我这条写着：
   `inject: ["dsh-api-remotes","dsh-client-connection","dsh-client-ui-settings","dsh-client-ui-slots"]`
   **没有 `dsh-client-ui-conversation`**。

⇒ `conversation.header.leading` 这个槽位是 **`dsh-client-ui-conversation` 注册的**。我的插件不等它，
就在它之前调 `slots.register`，槽位还没声明 ⇒ 注册被丢弃、**静默**。
这与决策 23 同族（`ctx.get` 回答"此刻在不在"，不是"挂完没"）：**声明进去 = 让它等，而不是抢。**

**两处修**：
- `package.json` → `dsh.client.inject` 加 `@deepseek-ai/dsh-client-ui-conversation`（运行期清单，宿主据此排序）；
- `src/client/index.ts` → 模块级 `export const inject` 由 `['slots','configForms']` 改成 **`['slots']`**。
  🔴 这一处是我自己写下的教训被自己违反：徽章的注释写着「不能依赖 configForms」，可模块级 inject 把
  整个 `apply` 都压在 `configForms` 上，**耦合发生在注释看不见的上一层**。
  `configForms` 改为只在面板分支里等待。

### 门禁
`typecheck` 双半 ✓ / **287 用例** ✓ / `build` ✓。
**生效判据**：真浏览器里 `document.querySelector('.ad-usageBadge')` 非空且能读出数字
（⛔ 不看回执、⛔ 不看「装上了」，那两个在 `0.0.24` 全绿而徽章不存在）。

## v0.0.24

### 左上角用量徽章：当天计费输入（owner 2026-11-01）

「在 dsh 左上角合适的地方放个用量图标，显示当天的输入统计，单位 M」。

落点是宿主自己的 `conversation.header.leading` —— `kind:'single'`、`scope:'root'`，契约逐字写着
*"Global navigation before the Session title, available without a Session"*
（`dsh-client-ui-conversation/…/contract/slots.d.ts:242-247`）。**不新造位置**，用它留出的那个座位。
渲染在 `.headerLeading` 里，即 header 第一行第一列（`grid-area:1/1`）。

**口径 = 计费输入**（未命中 + 缓存读 + 缓存写），owner 选定。这与面板脚注「三者相加才是计费输入」
是同一个数，所以徽章与面板**不会对「输入」各说一套**。
🔴 为什么这必须明确：账本里三个输入口径在真实一天（2026-10-27）相差 **100 倍**
（`input` 13.0M / `cacheRead` 1369.1M / `billableInput` 1382.2M）。选错不是四舍五入，是换了一个陈述。

**纯展示、无交互**（owner 选定）：`<span>` 而非 `<button>`，无点击、无悬停卡、无焦点框。
`title` 是唯一的补充说明，写明日期与口径 —— header 里一个光秃秃的 `1.38B` 两件事都说不清。

**三态，且 `0.0M` 永远不是其中一态**：

| 态 | 显示 | 为什么 |
|---|---|---|
| 首次读完成前 | 什么都不渲染 | 先画 `0.0M` 再改成真值，会让人相信一个从未读到的数 |
| 读失败 / 今天无行 | `—` | 决策 45/47 纪律：缺读数不得渲染成 0。「花了 0」与「没问上」外观相同，只有一个可行动 |
| 有值 | `1.38B` | `formatTokens` 与面板同一实现 |

### 🔴 一条自我抓到的判据缺口（比功能本身值钱）

三态规则第一版**只写在组件里**。我把「未知渲染成 0」这个缺陷注入进去 —— **12 条测试全绿**。
⇒ 徽章最重要的那句承诺**没有任何测试站在它上面**。

这是决策 57（边界用例必须落在唯一防线那层）的第二次照面。修法：把三态判定抽成纯函数
`badgeState(value, failed)`，组件只负责渲染它定的态；补 4 条断言。重做负控制 ⇒ **精确红 1 条**
（`expected { kind:'value', tokens:+0 } to deeply equal { kind:'unknown' }`）。

### 🔴 修掉第二条时间炸弹（今天正好引爆）

全量跑测时 `usage-ledger.test.ts` 红 1 条，`ENOENT … usage-2026-10.jsonl`。

真因与本次改动无关：测试读**硬编码**的 `ledgerFileName('2026-10')`，而 `appendLedgerEntry` 用默认
`new Date()` 写 ⇒ 写入落在**运行时那个月**。它在 10 月里一直绿，**2026-11-01 零点起必然红**。

这与决策 56（`/stats` 固件写死日期 vs 滚动窗口）是**同一个病**：绿着的套件带着截止日期。
修法同样锚到显式时刻（`now` 传进去，读写同一个 `monthKey(now)`），⛔ 不是换一个月字面量。

### 依赖：新增 optional peer `dsh-client-ui-conversation`

`conversation.header.leading` 这个 slot 名**只在该包的 client 入口里**增强进 `SlotMap`
（`contract/slots.d.ts:184`）。不加它，该名字在 typecheck 里会报一串 `settings.*` + `root` 的候选，
读起来像"这个 slot 不存在"，其实只是**本程序里没声明**。
按既有先例（`ui-settings` / `ui-slots`）设为 **optional peer + devDep 钉 `0.2.1-rc.2`**。

### 门禁

`typecheck` 双半 ✓ / **287 用例**（275 → 287）✓ / `build` ✓ / `pack-check` ✓。
负控制：口径改 `input` ⇒ 红 2 条（读数正是 100 倍差）；三态改成「未知→0」⇒ 红 1 条。

## v0.0.23

### 补一格测试：区间**外**的记录真的被丢掉（S142 指出）

`/stats` 的默认窗口是滚动的近 7 天，而此前**没有任何一条用例**验证「区间外的记录会被排除」——
所有 range 用例都只检查响应**报告**的区间，不检查记录**被丢**。于是「收窄视图」与
「收窄视图并偷偷保留全部」这两种实现都能通过。

顺带修掉一个我自己造的坑：v0.0.22 把相邻固件锚到 `now` 之后，**窗口边界就再没有用例覆盖了**
（锚到 `now` 永远落在窗口内）。本条改用**显式区间**，边界永远确定。

🔴 **第一版写错了，是被负控制抓出来的**：我造了跨月夹具（1 月 + 3 月），断言区间外的 1 月记录被排除。
把 entry 级过滤（`usage-ledger.ts:386-387`）注释掉，它**依然绿** ⇒ **不承重**。

真因：`readLedgerRange` 有**两层**过滤 —— 文件层按月桶（`:367-371`）与 entry 层按时刻（`:386-387`）。
跨月夹具被**文件层**就拦掉了，而我关的是 entry 层 ⇒ **用例测的层与我以为的层不是同一条**。

修法：两条记录放进**同一个月的同一个文件**（`3-10 keep` / `3-20 drop`，区间 `3-01 ~ 3-15`），
entry 层成为唯一能排除 `drop-me` 的那一层。重跑负控制 ⇒ **精确红 1 条**：
`expected [ 'drop-me', 'keep-me' ] to not include 'drop-me'`。

**判据**：写边界用例前先数清「**有几层能挡住它**」。若被测层之外还有一层能挡住，
那条用例的绿就证明不了被测层活着 —— 它与「判据视野必须覆盖被判对象」同族，只是这次视野里**混进了别的守卫**。

## v0.0.22

> ⚠️ **本版含一条我自己写错的判据，已在 v0.0.23 修正**（补 S142 指出的边界用例时，
> 第一版落在文件层而非 entry 层，负控制不红 ⇒ 不承重）。见 v0.0.23。

### 🔴 `read_image` 的图被丢掉了 —— 模型只收到一句文字描述（owner 2026-10-29；S142 定位）

**症状**：让模型看一张图，它回的是一句 `image/jpeg image, 1280x2774 px, 137505 bytes` 式的描述，
而不是图的内容 —— 因为**它真的只收到了这行字**。

**根因**（`src/adapter.ts` 的 tool 分支）：工具结果走 `textBlocks()`，而它只保留 `type === 'text'`。
`read_image` 返回的是**两块**——文字信封 ＋ `type:"image"` 图块；信封过去，图块被丢。

**为什么旧注释没挡住它**：`textBlocks()` 的注释写着 *"tool results carry no images once projected"*。
**没有任何一层这么规定**：
- pi-ai 的 `ToolResultMessage.content` 类型就是 `(TextContent | ImageContent)[]`（`pi-ai/dist/types.d.ts:430`）；
- 宿主自己的 pi-ai 适配器走**同一条**图片转换路径处理工具消息（`dsh-llm-pi-ai/lib/index.js:1410`
  → `toolResultOf(…, userContent(…))`）。

⇒ 能力每一层都有，**只有这一行不肯用**。那句注释把一次静默的数据丢失写成了像契约的东西。

**修法**：tool 分支复用 `userContent()`（用户消息那条路），并**删掉** `textBlocks()` ——
留一个没人调用、注释还在骗人的帮手，下一个人会把它接回去。收益是「读不到字节要变成可见占位」
这条既有语义自动覆盖工具结果，不需要第二份实现。

**为什么它不是「用户发图」那个 bug**：用户附的图走 `userContent()`，一直是通的 ——
这正是 owner 早先亲验「发图能看到」为真、而 `read_image` 结果照旧没有图的原因。**两条投递路径，
只测过一条**：本次之前，套件里每一个 image 用例的 role 都是 `user`，`tool` 是**零用例**的盲区。

负控制（真跑过）：先写 3 条断言（图块到达、读不到时给可见占位、`collectImages` 覆盖工具消息），
在修之前**精确红 2 条**，红的信息正是 `Received: [{type:'text', text:'image/png image, 4x4 px, 10 bytes'}]`
—— 图块整个不在。修完转绿。

### 🔴 修掉一个已经引爆的时间炸弹（`tests/http.test.ts`）

同日全量跑测时 3 条 `/stats` 显示名断言突然红，而**当次改动只碰了 `adapter.ts`**。

真因与显示名无关：固件把账本时间写死 `2026-10-22T10:00:00+08:00`，而 `/stats` 默认窗口是
**滚动的**近 7 天（`http.ts`: `now - 7 * 24h`）。那条记录在 `2026-10-29T10:00` 之后滑出窗口，
于是 10:29 的 **10:22** 首次失败 —— 距出窗约 22 分钟。**仓库没有任何改动，绿着的套件带着一个截止日期。**

修法不是换一个「足够近」的字面量（那只是把截止日期往后挪），而是**锚到 `now`**：
固件只声明它真正需要的事 —— 一条**落在默认窗口内**的记录。月份也从时间戳推导，跨月不再依赖字面量。

**这条判据**：凡是「今天」参与运算的判据，固件里**不许出现固定日期**。它绿不代表它对，只代表**还没到期**。

## v0.0.21

### 用量：按天倒序（owner 2026-10-27「倒序排列」）

表格原本按 key **升序**，于是最新的一天在最下面 —— 而「合计」在最上面，两者隔了半屏。用量日志
是按「今天花了多少」读的，所以时间键必须**新→旧**。

🔴 **倒序只作用于时间键，信道行仍是升序**：两者不可比。`YYYY-MM-DD` 是时间点（有方向），
渠道 id 是身份（无方向，人是按名字找「Ollama」的）—— 把渠道反转会打乱一个靠名字导航的列表。
落点 `summarize(entries, by, order = 'asc')`，由调用方按分组决定。

比较用**纯字符串降序**，不解析 `Date`：`YYYY-MM-DD` 的字典序天然等于时间序，而时区/本地化转换
反而可能在午夜附近把两天换位。

### 用量：只显示前 10 行 + 「查看更多」（owner 2026-10-27「只展示前10 支持查看更多」）

`USAGE_ROW_LIMIT = 10`，超过时折叠，按钮上写明**还藏着几天**（「查看更多（还有 3 天）」）；
展开后给「收起（只看最近 10 天）」。切换分组会重置折叠状态 —— 「展开」是对某一张表做的决定，
带进另一个分组会静默改变读者上次选的可见量。

🔴 **合计不随可见行变**，这是本条最重要的一半：
- 截断发生在**组件里**，`/stats` 仍返回全部行；
- `合计` 由服务端**按全量**求和；
- 若让合计去加「可见的 10 行」，区间一放大会让合计**悄悄缩水**，而部分和与总和外观完全相同 ——
  这是最坏的一类错：数字变小了，但没有任何信号提示它变小了。

面板底部因此**印出两件事**：「下表只显示最新的 10 行」＋「合计仍是整个范围内全部 13 行的总和」。
只说其中一半都会让人误读。

验证（真浏览器，13 天夹具 `?variant=days`）：默认渲染 **10 行**、首行 `2026-10-27`、
按钮「查看更多（还有 3 天）」、合计 `31057`（13 行全量的值）；点开后 **13 行**、按钮变
「收起（只看最近 10 天）」。

负控制（每条都真跑过并精确变红）：
- 把 `'desc'` 改成 `'asc'` ⇒ 红 1 条（倒序判据）；
- 把 `slice(0, LIMIT)` 改成 `slice(1, 1+LIMIT)` ⇒ 红 1 条（截取判据）；
- 让合计去用 `totalOf(visibleRows)` ⇒ 红 1 条（「合计不得来自可见行」判据）。

### 顺带

`screenshot-harness` 新增 `?variant=days`（13 天假数据）：原来的 4 行夹具触发不了上限，
截断与「查看更多」都**够不着**，截图会只拍到 happy path 而证明不了这个功能。

## v0.0.20

### 面板：改名按钮归位（owner 2026-10-25「改名这个按钮实现的很突兀」）

「改名」原本在标题行里带 `margin-left: auto`，被推到**文字列的右端** ⇒ 悬在行中间，
既不属于它改的那个名字，也不属于它形似的 测试/移除。**病灶是位置，不是功能。**

⇒ 移进 `.ad-rowActions`，与其它渠道动作并排。每行现在从右往里读是
**改名 · 更换密钥 · 测试 · 移除**，顺序按真实使用频率排（改名是两个同家账号唯一区分手段；
测试会花一次真实请求所以不在首位；移除是破坏性动作所以殿后）。

🔴 **判据跟着换了形态而不是被删掉**：旧判据断言按钮里有 `stopPropagation`（因为它在 radio
的 `<label>` 内，需要挡住冒泡）。移出 label 后**没有冒泡路径了**，再断言那个函数就是钉一个
不存在的实现细节。改成断言**结构事实**——「改名」不得出现在 `.ad-rowPick` 这个 label 内
（匹配 JSX 表达式 `'改名'` 而非裸词，否则会打到记录本次修复的注释上，实测第一次就误报了）。

### 面板：激活样式改绿色（owner 2026-10-25「激活的样式用绿色」）

原来四个标记全部取自 `currentColor`（中性色条 + 稍强边框 + 灰底）⇒ 技术上有区分，**实际看不出来**，
当前行看着跟「鼠标划过」一样。

⇒ 新增 `--ad-active: #2f855a`，左色条 / 边框 / 底色 / 徽章 / 标题**五处全部**读同一个 token。
绿色也是口径统一的选择：密钥绿点与「密钥已配置」本来就是绿的 ⇒ **一种颜色一个含义**
（绿 = 正常/在用），红色继续留给破坏性动作与失败。

🔴 **这条判据的第一版是假的，是我自己发现的**：它只断言「有某个标记用了 `--ad-active`」，
于是负控制把徽章边框改回 `currentColor` 时**测试仍然全绿** —— 四个标记里只要有一个合规就算过。
⇒ 改成「**任何** `.ad-row-current` 规则都不得出现 `currentColor`」。重做负控制 ⇒ **精确红 1 条**
并指名是徽章那条规则。

### 面板：删掉技术详情行（owner 2026-10-25「这部分不要了」）

红框圈掉的整行（模型 id · 协议 · 端点地址 · 密钥态）已删除。

⚠️ **那一行里含「更换」，是改 key 的唯一入口** —— 直接删会让换 key 只能「删渠道重建」。
⇒ 见上面第一条：「更换密钥」已移进右侧按钮组。
**探测结果与余额保留**（收进 `.ad-rowDetail`，只在存在时渲染）：它们是「这个渠道通不通」的答案，
无法从屏上任何其它地方推出。

真正删掉的是 model / api / baseURL，理由是**冗余而非累赘**：六个预设都经同一个 provider 服务同一个
模型，该 id 在每一行都是同样的字；api 与 baseURL 由用户从下拉框选的预设决定。调试时
`/any-deepseek/channels` 一次请求仍能拿到全部。

**行高**（真浏览器量）：55px（带余额那行）/ 47px（其余）。对照 `0.0.19` 的 73/66/50/50 与
`0.0.18` 的 167/160。

### 顺带清理

`.ad-renameBtn` / `.ad-keyLine` / `.ad-keyOn` / `.ad-keyOff` / `--ad-fill-current` 全部成为孤儿
（JSX 不再引用）⇒ 删除，免得下一个人以为它们还有用。

## v0.0.19

### 修正：Tencent TokenHub 收不到图（owner 2026-10-23 报告「能用，但收不到图」）

`0.0.18` 给这条渠道写的是 `input: ['text']`，注释理由是「owner 的 profile 就写 text」——
**那份记录说的正相反**：`dump-config` 里 `llm-pi-ai.providers.zy-tecenthub.models[0].input`
= **`[text, image]`**。腾讯云[模型列表](https://cloud.tencent.com/document/product/1823/130051)
（中文版，2026-10-21 更新）也把该 id 标为「图片理解」。

**这条声明本身就是投递开关**：pi-ai 的 `downgradeUnsupportedImages()` 在 `model.input` 不含
`image` 时把图片块改写成 `(image omitted: model does not support images)`
（`transform-messages.js:38-57`，由 `openai-completions.js:899` 调用）⇒ **请求照常成功、零报错、
模型当纯文本回答**。这正是决策 32 当初要消灭的那种静默。

⇒ 预设改 `['text', 'image']`。负控制：改回 `['text']` ⇒ **精确红 2 条**（两条图片断言），其余不动。
⚠️ **中英文档互相矛盾**：国际版同一页（2026-09-25 更新）**没有**标图片理解。两份都是官方，
取较新者；分歧写进 `note` 而不是抹平——下一个读者该知道这里有过争议，而不是「早有共识」。

### 修正：判据的例外口子已拆除

`0.0.18` 为这条渠道开了个 `textOnlyByRecord` 豁免：「除非记录说纯文本，且必须在 `note` 里说明为什么」。
问题不在记录错，而在**这条判据可以用散文满足** —— `note` 由写它的人自己提供论据与结论两侧，
**它不是证据**。⇒ 改为无例外：每个预设都必须声明 `image`。
一般化的教训：**能被一段说明文字满足的判据，不是关于行为的判据。**
且这个方向错得不对称：多声明 `image` 最坏是上游报一个看得见的错；少声明则**静默失败**。

### 面板：渠道行紧凑化（owner 2026-10-24「每个渠道高度希望小一些，紧凑些」）

行内原本是四行堆叠（模型·协议·地址 / 密钥态 / 探测结果 / 余额），五个渠道就吃掉大半个面板。
改法是**版式，不是删信息**：四行合并成一条会自动换行的详情行，行高实测 **167px → 73px**、
**160px → 50px**（降 56%~69%，用注入旧样式的 A/B 量得，非目测）。

- `.ad-row` padding `10px 12px` → `7px 10px`，`align-items` 改 `center`；
- `.ad-keyLine` 由块级 flex 改 `inline-flex` 并去掉 `padding-top`，让它作为**一个词**留在详情行里；
- 窄面板下详情行会换行——这是正确取舍：行可读 > URL 被截断。

### 用量：默认只看近 7 天（owner 2026-10-24「只保留近一周」）

`/stats` 在**未显式给 from/to** 时默认返回最近 7 天。⚠️ **这是视图默认值，不是数据删除**：
按月的 JSONL 账本一行未动，历史记录是花销的唯一凭据，删掉就回不来了；显式 `from`/`to` 仍能读任意区间。
面板底部把范围**印出来**——同一张表不带范围说明，会被读成「全部」，而一周的「合计」和一个月的外观一样。

### 用量：新增「平均上下文」列（owner 2026-10-24「希望统计平均的上下文窗口大小」）

`meanContextTokens(aggregate)` = `total` / (报告了用量的请求数)。三个取舍都有理由：

- **不是模型能力值**：各渠道窗口恒为 1M，重复它等于没说话。有意义的读数是它与窗口的**差距**——
  平均远低于窗口 ⇒ 成本由对话长度驱动，不是窗口。这正是「供成本优化参考」的落点。
- **缓存命中计入分子**：缓存 token 仍占窗口（只是单价低），剔除会低估上下文压力。
- **分母不是 `requests`**：未回报用量的请求对分子贡献 0，算进除数会稀释均值。
  🔴 也**不是** `requests - unreported - failures` —— 失败且无用量的调用已被 `unreported` 统计，
  再减一次 `failures` 会重复扣除、把均值抬高。负控制：改成那个式子 ⇒ 精确红 1 条。
  不可测时报 `null` 渲染 `—`，**绝不填 0**（0 读作「每次请求零 token」，是另一句话）。

## v0.0.18

### 新增渠道：Tencent TokenHub（owner 2026-10-23）

owner 原话：「我本机dsh还配了tokenhub这个渠道，这个渠道是腾讯云的渠道，它的模型名称是固定的0605
后缀就是向官方的转发，把这个也加入Any Deepseek，余额查询是没有的做成测通查询即可」。

- 预设 `tencent-tokenhub`，`displayName: 'Tencent TokenHub'`。
- **端点 `https://tokenhub.tencentmaas.com/v1/`**、**模型 `deepseek-v4-flash-202605`**、
  容量 `1024000` / `384000` —— 全部取自 owner 本机 profile 的
  `llm-pi-ai.providers.zy-tecenthub`，并有两份独立容器记录佐证（2026-10-15 渠道调研、2026-10-19 研究笔记）。
- 🔴 **`-202605` 是 id 的一部分，不是日期后缀**。这是本插件存在理由的最锋利例子：
  同一个模型在中转站叫 `deepseek-v4.1-flash`、在官方叫 `deepseek-flash`、在这里叫
  `deepseek-v4-flash-202605`。把它"规整"掉**本地不报错**，只在第一次真请求时被上游拒。
  ⇒ 负控制：改回 `deepseek-v4.1-flash` ⇒ **精确红 1 条**（就是那条 id 断言）。
- 🔴 **不声明 `balance`，用「测通」**（owner 明确要求）。判据是状态码，不是猜：
  不带 key 时 `/v1/models` 回 **401**（路由存在、需鉴权），而造一个假路径回 **404**；
  随后四个余额候选在同一前缀逐个探，**全部 404**：
  `/v1/dashboard/billing/subscription`、`/v1/user/balance`、`/v1/credits`。
  ⇒ 只有推理面。面板因此显示「不支持查询」并**退回一次最小真实请求**，成功即「余额未尽」。
  ⇒ 负控制：给它加一个 `openai-billing` ⇒ **精确红 1 条**（那条"不许声明 balance"断言）。
- **`input: ['text', 'image']`** —— 🔴 **修正 `0.0.18` 的假证据**（owner 报告 2026-10-23：
  「腾讯云这个渠道能用，但是收不到图，别的渠道正常」）。
  `0.0.18` 写的是 `input: ['text']`，注释理由是「owner 的 profile 就写 text」——**那份记录说的正相反**：
  `dump-config` 里 `llm-pi-ai.providers.zy-tecenthub.models[0].input` = **`[text, image]`**。
  腾讯云[模型列表](https://cloud.tencent.com/document/product/1823/130051)（中文版，2026-10-21 更新）
  同样把该 id 标为「图片理解」。**这条声明本身就是投递开关**：pi-ai 的 `downgradeUnsupportedImages()`
  在 `model.input` 不含 `image` 时把图片块改写成一句 `(image omitted: model does not support images)`
  （`transform-messages.js:38-57`，由 `openai-completions.js:899` 调用）⇒ **请求照常成功、零报错、
  模型当纯文本回答**，正是决策 32 当初要消灭的那种静默。
  ⇒ 负控制：改回 `['text']` ⇒ **精确红 2 条**（两条图片断言），其余 23 条不动。
  ⚠️ **中英文档互相矛盾**：国际版同一页（2026-09-25 更新）**没有**标图片理解。两份都是官方，
  取较新者；分歧写进 `note` 而不是抹平——下一个读者该知道这里有过争议，而不是"早有共识"。
- 🔴 **判据的例外口子已拆除**（`tests/presets.test.ts`）。`0.0.18` 为这条渠道开了个
  `textOnlyByRecord` 豁免：「除非记录说纯文本，且必须在 `note` 里说明为什么」。
  问题不在记录错，而在**这条判据可以用散文满足**——`note` 由写它的人自己提供论据与结论两侧，
  **它不是证据**。⇒ 改为无例外：每个预设都必须声明 `image`。
  一般化的教训：**能被一段说明文字满足的判据，不是关于行为的判据。**
  且这个方向错得不对称：多声明 `image` 最坏是上游报一个看得见的错；少声明则**静默失败**。
- 思考档位表与 DeepSeek 的 thinking 方言**照常继承**：这条渠道是 DeepSeek 自家模型的一手转发，
  wire 拼写属同一族。

### 文档

- README 的内置规格清单加上 Tencent TokenHub（含"名字与下拉框一致"那句）；
  余额小节新增一段点名 **Open Design 与 Tencent TokenHub 没有余额接口**，
  让「余额未尽」这一行有解释，而不是让人以为坏了。
- `CONTRIBUTING.md` 的硬规矩从两条扩到三条，新增第 3 条**「没有余额接口就写没有，别猜形状」**
  并附**三种真实模型拼写对照表**（`deepseek-v4.1-flash` / `deepseek-flash` /
  `deepseek-v4-flash-202605`）—— 那张表是这个仓最容易踩的坑的浓缩。

### 未验（如实记录）

⚠️ **没有做过一次真实的 TokenHub 推理请求。** owner 选择「先不真机验，按取证结果发版」。
已验的是：端点与模型 id（两份独立记录 + 你的 profile）、`/v1/models` 的 401、
四个余额候选的 404。**未验的是**：这条 key 能否真的通过该端点出一次答案。
⇒ 装上后点一次「测试」就能补上这一格。

### 门禁

`typecheck` 双半 ✓ / **257 用例**（252 → 257）✓ / `build` ✓ / `pack-check` ✓。

## v0.0.17

### 文档：README 换成「第一次用的人」的读者（owner 2026-10-23「README 是给没用过这个东西的人看的，不是给我看的」）

🔴 **上一版的问题不是文笔，是受众错位。** 我把**判据集**当成了 README：为什么不做自动切换的三个
机制理由、`apiKeyEnv` 的迁移语义、"判据必须承重"、负控制读数。每一条都真实，但它们回答的是
**维护者**的问题（"这个决定对吗"），而读者带来的是**用户**的问题（"我要不要装、怎么装、出问题怎么办"）。

- **重排依据换成「读者此刻要回答什么」**：装不装 → 怎么装 → 第一次用三步 → 日常三件事 →
  key 安全吗 → 出问题了 → 进阶 → 边界。
- **新增「装之前先看一眼：适合你吗」**（适合 / 不适合两类）。**「这不适合我」是最省时间的结论**，
  旧版要一路读到末尾的"边界"才发现；现在开头就劝退单渠道用户、要自动故障转移的人、要模型路由的人。
- **故障排查改成「你看到什么 → 该做什么」**：`MISSING_CREDENTIAL` / `NO_CHANNEL_SELECTED` /
  找不到面板 / 余额读取失败 / 401。错误码在用户眼里只是一串字，得先翻译成现象。
- **维护者内容整体搬进新增的 `CONTRIBUTING.md`**：加一个渠道改哪个文件、两条硬规矩
  （不许写"我探过了"除非真探过；`model` 用上游拼写）、判据必须承重（含三种假判据形态）、
  截图怎么更新（含 `shot` 的两个"空白页且零报错"坑）、发布通道。README 只留一行指针。
- `README.en.md` 同结构重写；三份文档互相链接。

### 新增第三张截图：添加渠道表单

- `docs/screenshot-add-channel.png`，由同一套 `shot` 渲染。`?variant=add` 用两个渠道 + 展开表单，
  因为四渠道列表加上表单是 1154px 高，超出 813px 的窗口 —— 这是**真实状态**，不是摆拍。

### 新增两条文档一致性判据

- **README 列出的规格 ⇄ 代码里的规格**，**双向**断言：README 写了不存在的规格会让人去找一个不存在的东西；
  代码里有而 README 没写，则是个没人能发现的功能。
- **文档引用的图片必须真的存在于磁盘**（仓内判据）；`pack-check` 侧另有一条覆盖"是否打进发布物"，
  并新增**文档互链**检查（`README` 指向 `CONTRIBUTING.md`，而后者没进 `files` 就成了死链）。
  负控制：去掉 `CONTRIBUTING.md` ⇒ 精确点名该文件并 exit 1。

  🔴 **这条判据第一次报红，红的是它自己的抽取器**：`\s` 把「OpenCode Go」的空格吃掉变成
  `OpenCodeGo`。修好抽取器后才暴露出**真的漂移** —— README 写「DeepSeek 官方」，而下拉框里
  实际是「DeepSeek Official」。**两轮红的性质完全不同**：报红时先问"判据本身对吗"，再问"被judged 的东西错了吗"。

### 门禁

`typecheck` 双半 ✓ / **252 用例**（249 → 252）✓ / `build` ✓ / `pack-check` ✓（文档资产 3 图 3 链）。

## v0.0.16

### 界面：分 tab，两个问题各得整屏（owner 2026-10-23「这两个用分tab页面panel方式做 … 可以让用户不用滚动鼠标滚轮」）

- **渠道 / 用量 两个 tab**，互斥渲染。此前两者堆在一屏，读用量表要先滚过每一条渠道行。
  `role="tablist"` + `aria-selected` + `role="tabpanel"`，渠道 tab 带条数徽标。
- **默认落在「渠道」**：空装状态下打开一个空的用量表什么也没回答，用户该看到的是"加一个渠道"。

### 界面：按钮尺寸 / 间距 / 布局

- `.ad-btn` 由 4px/10px 提到 5px/12px，加 `min-width: 56px` / `min-height: 26px` —— 原尺寸约
  22px 高，低于舒适点击阈值，且让行内动作（测试 / 移除）看起来像文本而不是控件。
- `.ad-input` 同步到 26px 高，使「字段 + 按钮」同行时无需逐处微调即可对齐。
- 用量分组改为**分段控件**（`按渠道 | 按天 | 刷新`）：三者共享一个含义，画成一个对象；
  表格加横向滚动容器，十列数字不再把整块面板撑宽。
- 添加表单字段间距 8 → 14px，并给每个字段加一行**为什么需要它**的说明。

### 文案：按 EAP 重写（每句都是可在页面上验证的事实）

- 头部说清三件事：这是**哪一个 provider**、对外**只有一个模型**、选渠道**不会自动切换**。
- 添加表单标注 **必选 / 可空** —— 此前"哪些能跳过"无从判断，而唯一不可跳过的（密钥）
  看起来和可跳过的两个一模一样。
- key 的落点从 `保存在本机 profile` 改为写出确切路径 `channels.<id>.apiKey`，并显式说它会出现在
  `--dump-config` 输出里、别把 profile 发出去（左侧色条 + 底色，是唯一不许被略过的一条提示）。
- 用量口径写全：输入 = 未命中缓存；缓存读/写分列；三者相加才计费；
  **`—` 表示没测到，不是 0**（0 会读作"这次请求是免费的"）。
- 错误横幅由「加载失败」改为「操作未完成」——这个横幅也承载**写入被拒**，而那不是"加载"。

### 面板里附上仓库地址

- `REPO_URL` 常量 + 页脚链接（`target="_blank"` + `rel="noreferrer"`），文案「开源小工具，MIT 许可
  —— 欢迎改、欢迎加渠道」。用户判断"这东西我能不能改"不该需要去搜。

### README 按 EAP 完整重写（中文为主 + 英文版）

- `README.md`（中文为主）与 `README.en.md`，互相链接；回链改指向自己
  （英文页原本链回中文页，形成**互相指回对方**的歧义 → 已改）。
- 新增两处**真实截图**（`docs/screenshot-channels.png` / `docs/screenshot-usage.png`）。
  截图由 `scripts/screenshot-harness.tsx` 渲染**真实面板组件**（假数据、真 CSS/JSX/文案）——
  面板本身在 token 保护的 Web UI 后面，干净 profile 打开是空白页，这是唯一诚实的取证方式。
- 新增**贡献者向**章节：加一个预设要改哪个文件、两条硬规矩（不许写"我探过了"除非真探过；
  `model` 用上游拼写）、门禁命令、以及"判据必须承重"的规矩。

### 工具：`shot` 子命令 + 打包判据

- 新增 `any-deepseek-develop shot`：esbuild 打包截图渲染件，**bundle 与 CSS 均内联成单文件**。
- 🔴 两个静默缺陷，都是本轮实测出来的（都会让页面**空白且零报错**）：
  ① `--external:*.css` 把 `import "./SettingsPage.css"` 留在产物里 ⇒ 内联模块无法解析 ⇒ 整模块不执行；
  ② 外部 `<script src>` 在 `file://` 下被 Chrome 以 CORS 拒绝。⇒ 改用 `--loader:.css=text` + 全内联，
  并加一条**「产物里不许有残留 import」**的判据。
- `pack-check` 新增一条：**README 引用的图片必须在发布物里**。坏图在 npm 页面上一眼可见，
  而本地文件在磁盘上、`npm pack --dry-run` 也不会因此报错 ⇒ 它需要自己的判据。
  负控制：去掉 `docs/*.png` ⇒ 精确点名两张图并 exit 1。

### 门禁

`typecheck` 双半 ✓ / **249 用例**（236 → 249）✓ / `build` ✓ / `pack-check` ✓。
负控制：把渠道面板的守卫改成 `{true && (` ⇒ 精确红 1 条（互斥那条），其余 248 全绿。

## v0.0.15

### 新增：无余额接口的渠道改为「测通」

owner 2026-10-23 指令：**「对于不支持查余额的，改成直接测通，通则说明余额还是有的，没用完，
显示出来（消耗一两个token）」**。

- 新增第四种状态 `alive`：`fetchBalance()` 报 `unsupported` 时，复用 `probeChannel()` 发一次
  最小真实请求，通则说明端点在线、密钥可用、**账户未因欠费被拒**（欠费答 402/quota，不答 200）。
- 🔴 **`alive` 永不渲染成数字**：它只证「未尽」，不证「还剩多少」。面板文案写「余额未尽」，
  并附 `responded` + `ms` 作为证据 —— "它回答了"是断言，"它作为 deepseek-flash 在 1448ms 内
  回答了"是证据。
- 🔴 **兜底范围刻意最窄**：只在 `unsupported` 时探。已拿到数字的 `ok` 不重复花钱；
  `unavailable` 是"该有却没有"的**重试**态，探它会把一次暂时故障换成一条看着更好的绿行。
- 🔴 **`QUOTA` 是一次「答案」而非错误**：探通失败里只有它报告了"欠费"这个探针本来要查的事实
  ⇒ 单独渲染成「余额不足（实测被拒）」，不并进「读取失败」。
- 负控制两条都精确：① 去掉 `unsupported` 判定 ⇒ 红 4 条，且"不该探"的两条仍绿；
  ② 把 `alive` 渲染成 `0.00 CNY` ⇒ 红 3 条，产出正是要防的那个假数字。

### 修复：`bump` 会吃掉上一版的 CHANGELOG 标题（工具缺陷）

详见文首 ⚠️。`bump` 改为**插入**新标题；新增 `planChangelogBump()`（纯函数，写入前判
**集合包含**：原有每个标题必须还在，且恰好多一个）+ `checkChangelogOrder()`（顺序/重复）。
负控制：退回 rename 语义 ⇒ 精确红 3 条，其余 23 条仍绿。

### 修复（owner 2026-10-22 一次报六条）

- 🔴 **增删渠道后要关面板重开才看见** —— 面板渲染的行来自 `/any-deepseek/channels`，那是
  从**配置**算出来的、不是推送。而 `removeChannel` 写完**从不重读**（`addChannel` 也没有），
  所以面板一直显示写之前的快照。修法：把重读收进 `write()` 的成功分支 —— **每个写入点自动
  继承**，不再依赖"记得加一行"。

- 🔴 **think 强度选了不生效**（"所有渠道 think 强度要支持设定"）—— 功能**不存在**，不是坏了。
  宿主 `GenerateOptions.reasoningEffort` → pi-ai `SimpleStreamOptions.reasoning` →
  `model.thinkingLevelMap` 翻成 wire 值，**三段都在，我们中间没接**：`reasoning` 只是个布尔，
  没值的；请求里的档位也没往下传。
  - 现在 `buildPiModel` 输出 `thinkingLevelMap`、`stream()` 传 `options.reasoningEffort`。
  - **没有自写翻译层**：pi-ai 的 map 就是翻译层，重复实现必然与它漂移。
  - 档位从 `low/high/max` 扩到 `low/medium/high/max`，`off` 显式标为不支持（`null`），
    选择器也不再列出不支持的那一档。

- 🔴 **opencode 渠道 400 `MissingSessionID`** —— 官方文档三条要求，我们一条没满足对：
  ① session id 必须**按会话稳定**，而 preset 里写的是**常量**（所有会话共用一个 id）；
  ② `User-Agent` 要**自报客户端**，而 pi-ai 默认用的是通用 SDK 名；
  ③ 文档把 **DeepSeek Harness 明确列为 known-problematic client**（"session information
  arrives on some model paths, but is missing on others"）。
  - 修法：session id 从宿主的 `options.sessionId` **按请求注入**；`User-Agent` 覆盖成
    `dsh-any-deepseek/1.0`。preset 里不再放静态 session。
  - ⚠️ 第 ③ 条是上游对我们这类客户端的已知态度，即使三条都做对，这条渠道仍可能比别家严。

- 🔴 **「当前渠道」不够明显** —— 原来只有一个小徽标加几乎看不出的边框差。现在三重标识：
  左侧色条 + 更强边框 + 底色，并补 `aria-current`。每行**预留**左边条，选中时不产生位移。

### 新增

- **显示名可改**（同一渠道多账号）—— `label` 字段运行时**一直支持**，面板却从没让人填过。
  添加表单带出预设名可改；每行有「改名」入口。**改名只动 `label`，绝不动 id**——id 是渠道身份，
  改了就变成另一个渠道（另一个 key、另一个 current 目标）。

### 多模态（owner 反证后补上）

- 🔴 **图片现在真的能到达模型了**。同一版本的更早一次改动曾声明 `text-only`，理由是「取字节的
  通路还没接」—— 而 owner 用它发图时**看不到图**，正是那条声明的直接后果：`input` 不含
  `image` 时，宿主根本不会把图片投影进来。
  - 三处落地：① 预设 `input` 含 `image`；② 新增 `collectImages()` 异步预取字节（转换本身是
    同步的），`userContent()` 把块映射成 pi-ai 的 `{type:'image', data:base64, mimeType}`；
    ③ `index.ts` 注入 `readImage`，走宿主的 `ctx.attachments.readImageRequest()`（宿主自己的
    pi-ai adapter 同款路径）。
  - 🔴 **读不到字节时不静默丢弃**，换成可见文本占位（"an image was attached … could not read
    its bytes"）。原缺陷的形态正是「用户发了图，模型当纯文本回答」——静默比报错更糟。
  - 附件服务缺失 / 单张读取失败都只降级为占位，**绝不失败整条请求**。

### opencode session 头的两次修正

- 第一次修法是**错的**：把预设里的静态 session 删掉、改成只读 `options.sessionId` —— 而宿主
  **并不总给这个字段**，于是请求**一个 session 头都不带**，仍然 400 `MissingSessionID`。
- 正解：`opencodeSessionId(session)` —— 有会话 id 就取 sha256 前 32 位（稳定、不透明、按会话
  变化），没有就回退常量。两条硬要求：**永不缺席**、**无会话时也稳定**。
- 归属明确：`/zen/go` 是某一家 relay 的私有要求，**必须我们自己传**，宿主不会也不该为此负责。

### 顺带修的真缺陷

- **`headers` 改为按 key 合并**（原为整体替换）：用户加一个自己的 header 会**整体丢掉预设的
  必填 header**（opencode 正好靠那两个头才能用）。合并时按 HTTP 语义**大小写不敏感**去重。

## v0.0.6

### 变更（语义）

- 🔴 **密钥直接存在渠道条目上（`apiKey`），不再走凭据引用名。** owner 2026-10-21 裁决。
  面板以前问的是「凭据引用名」，并提示「密钥请通过凭据中心设置」——**该界面在这个宿主里不存在**
  （密钥只在 `~/.dsh/.credentials.yaml` 的扁平表里），于是用户手里的 key **无处可放**。
  - 现在：面板收 **key 本体**，写进 `channels.<id>.apiKey`；名字不再需要发明。
  - 面板不再依赖 `remote.credentials` —— 一个渠道自带 key，就不需要凭据服务被装配。
  - ⚠️ **明确接受的代价**：`dsh --dump-config` 逐字渲染 patch 且**不脱敏** ⇒ key 会出现在
    诊断输出与 profile diff 里；环境变量注入（`-e X=…`）不再被读取。README 已写明。

### 兼容

- **存量配置自动迁移，无需脚本**：`apiKeyEnv` 仍会被读，判据是**语法**——
  匹配 `/^[A-Za-z_][A-Za-z0-9_]*$/` 才当引用名解析；不匹配的不可能是环境变量名，
  ⇒ 只可能是放错位置的值，直接当 key 用。`apiKey` 存在时永远优先。

### 修复

- 🔴 **没有 key 的渠道不再从解析中失败**（原 `MISSING_API_KEY_REF`）：解析失败会让整条渠道
  从面板消失，而面板正是修复它的唯一入口。key 有无改由**每条请求**（`MISSING_CREDENTIAL`）
  与**面板每行**（`keyConfigured`）回答。
- **`/probe` 与运行态用同一条取 key 逻辑**：探针若用另一条路径读 key，就会给一个实际跑不通的
  渠道盖章。

## v0.0.5

### 变更（语义）

- 🔴 **渠道列表改成单选列表；`enabled` 这根轴整根退休。**
  `any-deepseek` 在 DSH 层是**一个 provider**，内部渠道全由本面板定义 —— "哪个渠道生效"
  只有 `current` 一个答案。原来的 `enabled` 把同一个问题问了第二遍，还能自相矛盾
  （启用但非当前 = 什么都不做；当前但禁用 = 无意义）。
  - 连带删掉：schema 的 `enabled` 字段、`enabledChannels()` 过滤、路由错误码 `CHANNEL_DISABLED`。
  - 现在的列表函数叫 `allChannels()`：**不隐藏任何已解析的渠道**。
  - 🔴 **这条修的是一个真实可见的症状**：旧版会把 `enabled: false` 的渠道从 `/channels` 里
    过滤掉，于是面板上**一条都不显示**，而那个渠道也就永远没有机会被重新选中。

### 修复

- 🔴 **`/stats` 读的账本与写的不一致**：读侧调 `ledgerDirectory(undefined)`，
  **把用户配置的 `usage.path` 丢了**；写侧用的是 `ledgerDirectory(usage.path)`。
  只要改过账本目录，面板就永远显示「还没有用量记录」。现在两侧由 `apply` 注入同一个解析器。
- 🔴 **面板 CSS 引用了 12 处不存在的设计变量**：实测该宿主的文档只声明 29 个自定义属性、
  **没有一个颜色**，所以 `var(--dsw-alias-color-*, #fallback)` 全部走 fallback，
  而 fallback 是**硬编码浅色** ⇒ 深色主题下边框与分割线等于看不见。
  面板现在自定义 `--ad-line` / `--ad-fill`（`color-mix` + `currentColor`），**不依赖宿主任何 token**。
- 🔴 **原生 `<select>` 弹层浅底深色字**：透明背景 + 死 fallback ⇒ 弹层用平台默认浅色调色板。
  改用 `color-scheme: dark light` + 自绘 chevron + 跟随文字色的背景层。

### 交互

- **添加表单只问必须问的**：规格改为**必选**，选完自动带出**渠道 id**（去重：第二个
  `open-design` → `open-design-2`）与**凭据引用名**（`open-design` → `OPEN_DESIGN_API_KEY`）。
  手填过的值切规格时**不会被覆盖**（按"是否仍等于上次推导值"判断）。
- 渠道行整块可点选（radio），行尾只保留「测试」「移除」两个真动作。

## v0.0.4

### 修复

- 🔴 **模型选择器报「非法的 reasoning metadata」**：`resolveModel()` 只要 `reasoningEfforts`
  **不是 `undefined`** 就输出 `reasoning: { efforts: [...] }`。当那个 map 存在但**是空对象**
  （`{}` —— 正是 `z.dict()` 在面板写入时的取值，或预设被覆盖后留下的形态），
  输出就是 `efforts: []`，而宿主把它当**畸形**而非"不支持推理"：
  ```js
  if (reasoning.efforts.length === 0) throw new LlmError(…, 'INVALID_MODEL_REASONING')
  ```
  （`dsh-llm/lib/index.js:2144`）⇒ 整个模型选择器加载失败。
  - 修法：**按 `Object.keys(...).length === 0` 判，空就不发 `reasoning`**（省略 ≠ 空数组）。
  - 负控制：把判据改回 `=== undefined` ⇒ 用例精确红 `expected { efforts: [] } to be undefined`；还原 ⇒ 126 用例回绿。

## v0.0.3

### 修复

- 🔴 **provider 已注册，却"看不见"**：`listModels()` 原先**只在能解析到 key 时才返回模型**，
  没有 key 就返回 `[]`。于是模型选择器里根本没有 `any-deepseek` —— 而这恰恰是
  **最需要看见它的时刻**（首次配置、还没有 key 时）。"装了但没配"与"根本没装"外观完全相同。
  - 判断错在哪：原注释写"没有 key 的渠道不给目录条目，选择器会自动隐藏整组，
    这是宿主的 dormant-provider 约定"。**那把凭据当成了身份。**
  - 现在：目录**无条件**返回那一个模型（`deepseek-v4.1-flash`），无渠道时描述写
    `no channel configured yet`。key 的有无由**每条请求**（`MISSING_CREDENTIAL`）和
    **面板每行**（`keyConfigured`）回答 —— 那两个地方用户才动得了。
  - 已做负控制：把 `listModels` 改回"无 key 返回 `[]`" ⇒ 3 条用例精确红（含"无渠道"那条）；还原 ⇒ 回绿。

## v0.0.2

### 修复

- 🔴 **点「设为当前」必被宿主拒绝**：`current` 字段没有标 `.volatile()`，而宿主写路径
  `SettingsForms.write()` 只接受落在 volatile 节点下的路径
  （`dsh-settings/lib/index.js:507`，判据 `isVolatilePath` 同文件 `:153-158`）。
  表现极具误导性：**加渠道能成功、选渠道必失败**，且面板把它报成
  「只读部署，或设置服务未启用」——那句文案**两个原因都没查过**，真因在 schema 里少标了一个修饰符。
  - 连带：`.volatile()` 让该字段解析成引用包装（`schemastery/src/index.ts:521-530`），
    运行时直接读会得到一个**恒真的对象** ⇒ 渠道永远选不中且零报错。读取侧改用 `unwrap()`。
- **拒绝文案不再替宿主归因**：写失败如实报「宿主拒绝了这个修改」+ 宿主原始消息。
  猜原因比不说更坏——它把人引向错误的排查方向。

### 新增

- **每个面板可写字段必须有 `.volatile()`**，并由用例守着（少标一个 ⇒ 精确红在该字段名）。
  已做负控制：去掉 `current` 的 `.volatile()` ⇒ 用例报 `current must be .volatile()`；还原 ⇒ 回绿。

## v0.0.1

首个可用版本。一个 provider、一个模型（DeepSeek V4.1 Flash），多个中转渠道，
按**实际供应商**记账。

### 能力

- **自建 `LlmAdapter`**：运行时只暴露一个 provider / 一个模型；上游模型 id 各渠道不同
  （`deepseek-v4.1-flash` / `deepseek/deepseek-v4.1-flash` / `deepseek-v4-flash-202605`），
  映射层在 `route.ts` 里做，所以选择器里永远只有一个名字。
- **手动选路，不做故障转移**：请求只发给选中的那一个渠道。切换渠道不会静默换供应商，
  失败就是失败（`NO_CHANNEL_SELECTED` / 上游错误原样上抛）。
- **转发层复用 `@earendil-works/pi-ai`**（`createModels` + `createProvider`），
  不自写 SSE；直接获得 compat 位、`usage` 事件与错误分类。
- **自建用量账本** `~/.dsh/any-deepseek/usage.jsonl`（按月切），**不碰** `tokenMeter` —
  后者语义是上下文占用显示，不是计费账。
- **设置面板三屏**：当前渠道 / 用量表 / 逐渠道 `probe`（会发一次最小真实请求、消耗 token）。
  面板**从不显示密钥**，只显示"是否已配置"。

### 口径

宿主 token 计数是**不相交**的：`输入 = 未命中缓存的输入`，缓存读 / 写分列，
三者相加才是计费输入。面板把这条口径**印在数字旁边**，因为把三列加错的读表人
会得出"输入被少报了"的错误结论。

### 说明

- 全部模型条目**自维护**（不消费任何公共预设目录）⇒ 换/加渠道不用等上游目录更新，
  也绕开了"模型不在目录里就被宿主拒（`needs a baseURL`）"的坑。
- 未做：费用估算（无价目表）、会话级分组统计（按 owner 裁决只做总体）、
  故障转移（schema 预留 `fallback?: string[]`，v2 再做，届时不必改 schema）。
