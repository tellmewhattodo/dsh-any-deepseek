# 参与改进 dsh-any-deepseek

这是个实用小工具，改动从「一个字段的文案」到「接一家新渠道」都欢迎。

**先读 [README.md](README.md)** —— 那里讲的是怎么用；这一份讲怎么改。

---

## 最有价值的三种贡献

### 1. 接一个新渠道

内置 5 家，接别家通常只改 [`src/presets.ts`](src/presets.ts) 一个文件。

```ts
'your-relay': {
  displayName: 'Your Relay',
  api: 'openai-completions',
  baseURL: 'https://your-relay.example/v1',
  // 🔴 用**这家自己的**拼写。各家模型名不同：
  //    deepseek-v4.1-flash / deepseek/deepseek-v4.1-flash / deepseek-flash
  //    抄错不会在本地报错 —— 会在第一次真请求时被上游拒。
  model: 'deepseek-v4.1-flash',
  ...V41_FLASH_CAPS,
  // 可选：这家有没有余额接口、是哪种形状（见 src/balance.ts 的四种 shape）
  // balance: { shape: 'openai-billing' },
},
```

加完这一条，面板的规格下拉里就有它了 —— 不需要改别处。

**三条硬规矩**（都是付过代价的）：

1. **注释里不要写「我探过了」，除非真的探过。**
   这个仓里曾经有一条 `Probed live: the billing pair answers` 的注释，而那个路由**从没被调用过**，
   第一次真调用就 404。**假证据比没有注释更坏** —— 它让下一个读者不再去查。

2. **`model` 填上游的拼写，不是我们的 id。**
   我们对外只暴露 `deepseek-v4.1-flash` 一个 id，各家的拼写由预设吸收。
   **这正是这个插件存在的理由** —— 所以别在预设里图省事写我们的 id。

   三种拼写的真实例子（都在仓内）：

   | 渠道 | 它要的写法 | 说明 |
   |---|---|---|
   | OpenCode Go / Open Design | `deepseek-v4.1-flash` | 中转站的写法 |
   | **Ollama Cloud** | **`deepseek-v4.1-flash:1214`** | **版本标签是 id 的一部分**（光秃的 `deepseek-v4.1-flash` 是 2026-09-10 的旧快照，且三个 id 都回 200 ⇒ 写错不报错、静默换了权重） |
   | DeepSeek Official | `deepseek-flash` | 官方自己的短拼写 |
   | **Tencent TokenHub** | **`deepseek-v4-flash-202605`** | **`-202605` 是 id 的一部分，不是日期** |

   ⚠️ 最后那一行是最典型的坑：把后缀"规整"掉看起来像在清理，实际是让每条请求都被上游拒。

3. **没有余额接口就写「没有」，别猜一个形状。**
   判法用状态码，不用猜：不带 key 时，**真路由回 401**（存在、需鉴权），**假路径回 404**。
   然后逐个探候选路径 —— 全 404 就是真的没有。此时**不声明 `balance`**，
   面板会自动退回「测通」模式（发一次最小真实请求，成功就显示「余额未尽」）。
   反面教材：仓里 open-design 那条曾声明过 `openai-billing` 并注释"已探过"，实际每次 404。

### 2. 修一处文案

面板上的每一句都应该是一个**能在页面上验证的事实**。读到含糊、过时、或替宿主猜原因的，直接改。

判断标准（本项目一直在用）：

- ❌ 「已安全保存」—— 读者无法验证。
- ✅ 「存在 `channels.<id>.apiKey`，会出现在 `--dump-config` 输出里」—— 可验证。
- ❌ 「只读部署，或设置服务未启用」—— 替宿主猜了两个**没查过**的原因。
- ✅ 「宿主拒绝了这个修改」+ 宿主自己的错误信息 —— 只说知道的事。

### 3. 报一个「装了但没反应」

**静默失效是本项目最贵的一类缺陷** —— 装了不生效、写了没保存、功能存在但不可达，
全都零报错。复现步骤比任何猜测都值钱。

这类问题通常有这几个藏身处，如果你能指出是哪一处，修起来会快很多：

| 现象 | 可能的位置 |
|---|---|
| 面板整块不出现，控制台零错误 | `SETTINGS_NS` 与 `cordis.patch.yml` 的条目 id 不一致 |
| 面板在，但每次请求都失败、表格显示「还没有渠道」 | `inject` 里少了 `webServer`，路由被静默跳过 |
| 设置写不进去，但看不出原因 | schema 少了 `.volatile()`，或写入被 `.catch` 吞了 |
| provider 装了但模型选择器里没有 | 注册元数据（`inputModalities` / `reasoning`）没声明 |

## 加一种余额形状（少见）

如果某家有余额接口但形状是新的，改 [`src/balance.ts`](src/balance.ts)：

1. 给 `BalanceProbe.shape` 加一个值；
2. 写一个 `parseXxx()`；
3. 在 `balanceUrls()` 里给它路径；
4. 在 `readBalance()` 里分发。

`balanceUrls()` 是**唯一**知道路径的地方 —— 这样预设就不可能和传输层意见相左。

还有一条底线：**缺数字就报缺，绝不填 0。**
「读不到」和「是空的」导致相反的行动，而只有一个是真的。

## 开发

```bash
pnpm install
pnpm run typecheck     # 两个 tsconfig：node 半 + client 半
pnpm run test          # 纯函数层，不需要装上 harness
pnpm run build         # lib/index.js + lib/client.js
```

纯函数层（`presets` / `channels` / `route` / `usage-ledger` / `balance`）不 import harness，
所以单测跑得很快。适配器与面板只通过宿主的公开接缝和它说话。

## 判据必须承重

**每条新判据都要附一次「把它弄红」的实验结果。**

把修复回滚，那条用例必须红；否则它只是装饰。这个仓的 CHANGELOG 里每个结论都带着它的负控制读数
（例如「去掉 `percent` 取反 ⇒ 精确红 3 条」）。

三种特别容易写成**假判据**的形态，本项目都踩过：

1. **判据与被判对象同源**。例：`bump` 改的是 CHANGELOG 首个标题，而 `version` 只读首个标题 ⇒
   永远读绿。要抓这类缺陷，判据必须碰**别的不变式**（现在是「集合包含」：原有每个标题都在，且恰好多一个）。
2. **假传输层掩盖走错协议**。测试里传输层是假的，走错协议照样「通」。
   分发决策要用**结构判据**钉住（断言 `api: apiImplementations()` 存在、旧形态不回来）。
3. **自写抽取器出错时不喊**。手写的 YAML 正则抽空了，用例照样绿。
   ⇒ 抽取要**如实落盘原文**再看，不要在抽取器里顺手「清洗」。

## 判宿主契约只认 `typecheck-host`

**本仓的 `typecheck` 是弱判据，`typecheck-host <ver>` 才是判宿主契约的那把尺。**

它们不是「同一件事的两种跑法」，因为 `paths` 指向不同的宿主：

- `typecheck` 对着本仓 `node_modules` 里的 devDeps 对账；
- `typecheck-host` 把 `paths` 重定向到 `_tmp/host-<ver>/` 的解包快照。

🔴 **实测过一次假绿**（`0.1.1` 的图片 P0）：`@deepseek-ai/dsh-attachment` 不在本仓
`node_modules`（`dsh-llm` 只把它列在 dependency 里），于是它导出的 `ImageRequestTarget`
在本地退化成 `any`。把 `readImageRequest` 的字段从 `maxImageBytes` 改回 0.2.x 的 `maxBytes`：
**`typecheck` 照样绿，`typecheck-host` 精确红**。也就是说，改了宿主契约的那一半，
本地那张量具从来不参与。

### 由此推出的两条硬规矩

1. **不要手抄宿主的类型形状。** 手抄的东西只会和自己一致 —— 它能恒绿，而线上在按真形状校验。
   能推导就推导（`ReturnType<LlmAdapter['imageRequestTarget']>` 就是这么来的），
   推导不了就 `import type`；两者都做不到时，**必须**加一条断言**真正发出去的那个对象**的用例。
2. **判据里要有一个「来自宿主」的量。** 否则它测的是本仓对自己的一致性，
   宿主一改名，全绿，功能消失。

### 发布前的门禁顺序（`0.1.1` 起）

```bash
msm("any-deepseek-develop", ["typecheck"])                  # 本仓内部一致性
msm("any-deepseek-develop", ["typecheck-host", "<宿主版本>"]) # ← 判宿主契约，不可省
msm("any-deepseek-develop", ["test"])
msm("any-deepseek-develop", ["build"])
msm("any-deepseek-develop", ["pack-check"])
```

⚠️ **升级宿主后第一步就是 `typecheck-host <新版本>`**，而且**先把快照补齐**
（`dsp-develop host-fetch <ver>`）。不完整的快照会伪造报错 —— 缺一个传递依赖，
`skipLibCheck` 就把类型退化成 `any`，报出来的是「插件有隐式 any」而不是「快照缺件」。

## 截图怎么更新

README 里的三张图来自 `scripts/screenshot-harness.tsx`，它渲染**真实面板组件**
（假数据、真 CSS/JSX/文案）—— 面板本身在 token 保护的 Web UI 后面，干净 profile 打开是空白页，
所以直拍拿不到。

```bash
msm("any-deepseek-develop", ["shot"])        # 打包成单文件页面
```

生成的页面在 `_tmp/shot/screenshot-harness.html`，用浏览器打开后截图即可。
加 `?variant=add` 可以拍「添加渠道」表单那一种状态。

> ⚠️ 打包时有两个坑，都会让页面**空白且零报错**：产物里残留 `import`（内联模块无法解析）、
> 或外部 `<script src>` 在 `file://` 下被 CORS 拒。`shot` 已自带「不许有残留 import」的判据。

## 发布

维护者用的开发通道是 CCC 的 MSM `any-deepseek-develop`（safe-mode 下没有 bash）。
`stage check` 是「能不能装」的唯一判据 —— **`npm publish` 的退出码 0 不代表可安装**，
新版本要一两分钟后才在 registry 上出现。

## 许可

MIT
