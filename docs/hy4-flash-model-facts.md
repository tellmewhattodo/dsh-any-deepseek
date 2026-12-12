# Hy4 Flash 的实测规格（2026-12-01 取）

> 🔴 **已下线（2026-12-12）。本插件不再提供 Hy4 Flash。**
> owner 原话：「hy4 实在是不好用，还是砍掉吧，不折腾了」。
> 这份文件**保留**而不是删除，理由是：它是**一次现场取证的产物**（下面这些数字是读上游
> 公开清单读来的，不是猜的），而那份证据的价值与"我们还用不用它"无关 —— 下次有人想重新评估
> 这颗模型，不必再从零取一遍数。⚠️ 但**别把它当现行行为**：`presets.ts` 里已无 `hy4-flash`，
> `PROVIDER_ROUTES` 也已无 `Any Hy`，用例钉住"它们不会回来"。
>
> 产地：`GET https://opencode.ai/inference/go/v1/models`（无 key 即可读公开清单，HTTP 200）。
> 同时用 `GET https://opencode.ai/zen/go/v1/models` 复核，两个端点给出**同一份** hy4-flash 条目。
>
> 🔴 **为什么必须现场取而不能照抄别家**：本仓付过一次代价 —— 模型 id 拼写各家不同
> （`deepseek-v4.1-flash` / `deepseek/deepseek-v4.1-flash` / `deepseek-v4-flash-202605`），
> 写错不会在本地失败，只会在上游 400。**拼写是数据，不是常识。**

## 条目原文（关键字段）

```json
{
  "id": "hy4-flash",
  "name": "Hy4 flash",
  "canonical_id": "tencent/hy4-flash",
  "family": "hy-flash",
  "type": "chat",
  "release_date": "2026-11-30",
  "modalities": { "input": ["text", "image/jpeg", "image/png", "image/webp", "image/gif"], "output": ["text"] },
  "capabilities": {
    "tools": { "supported": true },
    "reasoning": { "supported": true, "effort": ["none", "high"] },
    "cache": { "implicit": true },
    "structured_output": true
  },
  "limit": { "context": 1048576, "input": 983040, "output": 65536 },
  "api": { "chat-completions": {
    "base_url": "https://opencode.ai/inference/go/openai/v1",
    "compatibility": { "reasoning_field": "reasoning_content" }
  } },
  "recommended_api": "chat-completions",
  "go": { "monthly_usage": { "go": 100, "go-plus": 200, "go-teams": 105 } }
}
```

## 四条会影响实现的读数

1. **`id` 就是 `hy4-flash`** —— 不是 `hy4`，不是 `tencent/hy4-flash`（那是 canonical_id），
   不是 `hy4-preview`（那是另一个模型，context 一样但只吃 text、effort 只有 none/high、`monthly_usage` 更低）。
   ⚠️ 同一份清单里 `hy4` / `hy4-preview` / `hy4-flash` **三个并存**，选错就是选错模型。

2. **思考档位只有两档：`none` / `high`。** 没有 low / medium / max。
   ⇒ 模型表里**不能**照抄 DeepSeek 的 `{low,medium,high,max}` —— 声明上游不认的档位，
   用户选了就会被上游拒。

3. **输入含图片**（jpeg/png/webp/gif），`output` 只有 text。⇒ `input: ['text','image']`。
   与本仓决策 51 同族：**声明本身就是投递开关**，不声明则图到不了模型且无报错。

4. **base URL 是 `https://opencode.ai/inference/go/openai/v1`，与现有 opencode-go 预设
   （`https://opencode.ai/zen/go/v1`）不同。** ⚠️ 但 `/zen/go/v1/models` 也列出了 hy4-flash，
   说明两套前缀都能列模型；**能否推理未实测**（我不为此付一次真实调用做探针）。
   ⇒ 结论只到「同一份清单」，⛔ 不写成「两个端点等价」。

## 未验的格子（如实记）

- `hy4-flash` 在 `zen/go/v1` 前缀下**是否真的能推理**：未测。模型清单能读到 ≠ 推理可用。
- 本机当前**没有任何渠道配过这个模型**，所以「面板里选得到、发了能用」这一整条链未验。
