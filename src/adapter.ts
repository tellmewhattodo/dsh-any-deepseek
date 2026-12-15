/**
 * adapter.ts — the harness-side `LlmAdapter` that fans one model out to many relays.
 *
 * ## The shape of the problem
 *
 * The harness asks an adapter for exactly two kinds of thing: "what models do you serve" and
 * "stream this request". Everything between — which relay is live, which key it uses, what it
 * calls the model, how it spells its thinking parameters — is this file's business, and none
 * of it is visible to the harness.
 *
 * ## Why a new pi-ai collection per call
 *
 * The pi-ai adapter makes the argument and it applies here unchanged: `streamSimple()` resolves
 * the provider lazily, after the credential await, so a collection mutated between requests
 * would let a call that started under one configuration finish under another. Building the
 * collection per call makes a settings change reach the next request and never the current one.
 * The cost is one small object graph per request, which is noise next to an HTTP call.
 *
 * ## Why the ledger is written here
 *
 * `usage` only exists at this boundary: the harness's token meter replays a session log to
 * estimate context pressure, which is a different question from "what did this relay report for
 * this request". The ledger write cannot fail the call — accounting is not allowed to be a
 * single point of failure for model traffic.
 */

import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  ResolvedRetryPolicy,
  StreamChunk,
  TokenUsage,
} from '@deepseek-ai/dsh-llm'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { ReasoningEffortId, ToolCallId, isContextWindowExceededError } from '@deepseek-ai/dsh-llm'
import { createHash } from 'node:crypto'
import {
  createModels,
  createProvider,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Context as PiContext,
  type Model,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai'
// The factories live on the lazy subpaths (the root entry does not re-export them); they defer
// the OpenAI SDK load to the first request, which is why the plugin boots quickly.
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy'
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy'

import { ADVERTISED_MODEL_ID, ADVERTISED_MODEL_NAME, CLIENT_USER_AGENT, OPENCODE_SESSION_FALLBACK, OPENCODE_SESSION_HEADER, PROVIDER_ROUTES, V41_FLASH_CAPS, providerRoute, routeForChannel, routeServes, type ChannelApi, type ChannelModality, type ProviderRoute } from './presets.js'
import type { ResolvedChannel } from './channels.js'
import { groupMembers, selectChannel, type RouteFailure } from './route.js'
import { SupplyStatus, canFallBackToGroup, canSwitchAttempt, orderWithCooldowns, shouldCoolDown, type QuotaCooldown } from './failover.js'
import type { LedgerEntry } from './usage-ledger.js'

/**
 * The provider route this plugin owns.
 *
 * Kept exported because existing saved model selections and `agent-default-model` name it, so it
 * must remain stable. It is now the FIRST of {@link PROVIDER_ROUTES}, not the only one — see
 * `presets.ts` for why a second model became a second provider.
 */
export const PROVIDER_ID = 'any-deepseek'

/** Display name for the route in provider selectors. */
export const PROVIDER_NAME = 'Any DeepSeek'

/**
 * Input modalities this provider's one model accepts.
 *
 * 🔴 **Declared at registration, because the harness asks the model — not the channel.**
 *
 * `LlmModelInfo.inputModalities` is documented as "absent means unknown" (`dsh-llm/lib/types/
 * types.d.ts:330-331`), and the host reads it at dispatch to decide whether an image survives
 * projection at all: `if (modelInfo.inputModalities !== undefined &&
 * !modelInfo.inputModalities.includes('image') && …) projectImagesForTextModel(…)`
 * (`dsh-llm/lib/index.js:2337`). Omitting it therefore did not mean "we never send images"; it
 * meant a user's screenshot was replaced by a placeholder *before* this plugin ever saw it, which
 * is why the model answered as though the message had been text.
 *
 * The value is the MODEL's capability, so it does not depend on which channel is selected, on
 * whether a key exists, or on whether `current` is set — the same rule as the catalog itself.
 * A relay that genuinely cannot carry images declares `input: ['text']` on its own channel, and
 * the transport (`pi-ai`) downgrades the image per channel; the harness-level answer stays the
 * model's.
 */
export const MODEL_INPUT_MODALITIES: readonly ChannelModality[] = V41_FLASH_CAPS.input

/**
 * Retry budget this provider asks the harness to use, per request.
 *
 * ## Why the provider owns this number at all
 *
 * The harness stores one retry policy **per registered route**, captured at registration
 * (`dsh-llm/lib/index.js:1876`: `adapter.providerRetryPolicy(provider) ?? resolveRetryPolicy(undefined, …)`),
 * and hands it to the `agent/request-error` waterfall on every failed attempt
 * (`dsh-agent-loop/lib/index.js:934`). The `dsh-llm-retry` plugin is the consumer that acts on it.
 * An adapter that does not override `providerRetryPolicy` gets the host default —
 * **5 retries** (`dsh-llm/lib/types/retry-policy.js:12`).
 *
 * Owner request (2026-11-10): 「把 dsh 的模型调用重试 patch 到 100」. Behind a relay that returns
 * intermittent 5xx (e.g. the upstream `workspace_billing_scope_unavailable` that motivated 0.0.32),
 * five attempts can all land inside one outage window and the turn dies. A larger budget costs
 * nothing when the relay is healthy — the policy is only consulted after a failure.
 *
 * ## What this deliberately does NOT change
 *
 * `retryableCodes`, `backoff` and `mode` stay at the host's values. Raising only the COUNT keeps
 * the failure taxonomy exactly as the host defines it: auth and quota are still not retried, and
 * `CONTEXT_WINDOW_EXCEEDED` still never retries (0.0.32's whole point). A policy that widened the
 * code set would be this plugin deciding which failures are recoverable — it does not get to.
 *
 * ⚠️ **This is a request, not a guarantee**: the policy reaches `dsh-llm-retry` through the host's
 * registration, so an installation without that plugin simply ignores it (still one attempt per
 * stream, as `dsh-llm` documents).
 */
export const PROVIDER_MAX_RETRIES = 100

/**
 * The resolved retry policy this route registers.
 *
 * ⚠️ **The backoff fields are FLAT here, not nested under `backoff`.** The host's INPUT shape
 * (`RetryPolicyConfig`) nests them, but its RESOLVED shape does not:
 * `ResolvedNormalRetryPolicy extends ResolvedRetryBackoff` (`dsh-llm/lib/types/retry-policy.d.ts:46-50`),
 * so the policy a `providerRetryPolicy()` implementation returns carries
 * `initialDelayMs` / `maxDelayMs` / `jitterRatio` as siblings of `mode` and `maxRetries`. The
 * distinction is only visible because TypeScript rejected the nested form — worth pinning here so
 * the next reader does not "tidy" it back into a nested object that silently fails to typecheck
 * (and, in a JavaScript build, would silently fall back to defaults instead).
 *
 * Values mirror `dsh-llm/lib/types/retry-policy.js:13-22` exactly; if the host changes those
 * defaults, this stays pinned to what it says rather than silently following.
 */
export const PROVIDER_RETRY_POLICY: ResolvedRetryPolicy = Object.freeze({
  mode: 'normal' as const,
  maxRetries: PROVIDER_MAX_RETRIES,
  retryableCodes: Object.freeze(['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT']),
  initialDelayMs: 500,
  maxDelayMs: 10_000,
  jitterRatio: 0.1,
})

/**
 * The reasoning levels in force for one channel.
 *
 * 🔴 **A channel that says nothing inherits its ROUTE's table, and that is the whole fix for the
 * missing thinking control.**
 *
 * The old code read `channel.reasoningEfforts` alone. That value only existed once a channel
 * declared it — so during first-run setup (no channel, or a channel written before the panel
 * offered levels) the answer was "no reasoning at all", and the composer's strength selector was
 * absent. But the model always had levels; the CHANNEL was merely silent about them.
 *
 * An empty map counts as silence, not as "explicitly unsupported": `z.dict()` produces `{}` when
 * the panel writes the field, and treating that as a negative capability is how the picker broke
 * with `INVALID_MODEL_REASONING` in the first place.
 *
 * ⚠️ **The fallback is the ROUTE's table, not one global set of levels.** Each route describes its
 * own model, so inheriting another route's table would offer a level that upstream refuses.
 * The route is derived from the channel's wire model id, so this holds even for a custom channel
 * that names no preset.
 * @param channel - the selected channel, when there is one.
 * @returns the levels to advertise and to send, keyed by level name.
 */
export function effectiveReasoningEfforts(
  channel: ResolvedChannel | undefined,
  route?: ProviderRoute,
): Record<string, string | null> {
  const declared = channel?.reasoningEfforts
  if (declared !== undefined && Object.keys(declared).length > 0) return declared
  // 🔴 The ROUTE wins over the channel's model id when one is given. Resolving by the stored model
  // instead would advertise levels the caller's upstream refuses — the exact defect this function's
  // fallback exists to prevent.
  if (route !== undefined) return route.caps.reasoningEfforts
  return routeForChannel(channel ?? {}).caps.reasoningEfforts
}


/** What the adapter needs from the plugin, so it can be tested without a harness context. */
export interface AdapterDeps {
  /** Enabled, resolved channels in configuration order. */
  channels: () => readonly ResolvedChannel[]
  /** The configured selection: a channel id, or {@link SUPPLY_GROUP_ID}. */
  current: () => string | undefined
  /**
   * The supply group: its ordered members and the display-only status recorder.
   *
   * 🔴 **`status` never feeds routing.** The owner's rule is "always start at member 1", so the
   * status object only records what happened (who served, what switched) for the panel to explain.
   * It is passed here rather than read from the group because the group's member list is the only
   * input a routing decision is allowed to depend on.
   */
  supply: () => { members: readonly string[]; status: SupplyStatus }
  /**
   * Which members are temporarily skipped, because they answered "out of credit" recently.
   *
   * 🔴 Owner decision 2026-11-19 (`QUOTA_COOLDOWN_MS`, 30 minutes). Without it every request paid
   * two serial quota round-trips before reaching a healthy member. ⚠️ This is an ORDERING input
   * only — it moves members to the back of one request's walk and never removes one, and it expires
   * on its own, so the configured priority is still what decides who serves.
   */
  cooldown: QuotaCooldown
  /**
   * Resolve a credential REFERENCE name to its value; undefined when unconfigured.
   *
   * Only consulted for `credential.kind === 'reference'` (a legacy entry). A literal key is
   * carried by the channel itself and never travels through this seam.
   */
  resolveKey: (ref: string) => Promise<string | undefined>
  /** Record one finished request. Must never throw. */
  record: (entry: LedgerEntry) => Promise<void>
  /**
   * Read one image's request bytes from the durable attachment store.
   *
   * 🔴 Optional, and its absence is a real state (a composition without the attachment service).
   * An `ImageBlock` in the harness carries only an `attachmentId` — never bytes — so without this
   * seam an image cannot be sent at all. When it is missing, image content is replaced by a text
   * placeholder rather than silently dropped: the model should know an image existed even when it
   * cannot see it.
   * @param ref - the block's attachment reference, passed through WHOLE.
   * @returns base64 bytes and the media type to put on the wire.
   */
  readImage?: (ref: HarnessImageRef) => Promise<{ data: string; mediaType: string } | undefined>
  /** Clock, injectable so tests are deterministic. */
  now: () => Date
  /** Monotonic-ish millisecond clock for durations. */
  elapsed: () => number
}

/** A durable image reference as a harness message block carries it. */
export interface HarnessImageRef {
  attachmentId: string
  mediaType: string
  bytes?: number
  width?: number
  height?: number
  name?: string
}

/**
 * The host's own request-image target, DERIVED from `LlmAdapter.imageRequestTarget` rather than
 * restated.
 *
 * 🔴 This existed as a hand copy (`{width, height, maxBytes}`) until 2026-12-13, and the copy went
 * stale in exactly the way a copy does: 0.3.0 renamed `maxBytes` to `maxImageBytes` and added
 * `imageTargetBytes`. Because the copy was local, our typecheck compared it against itself — green
 * — while every real image read failed with "Image request maxImageBytes must be a positive
 * integer" and silently degraded to the text placeholder. `typecheck-host` could not catch it
 * either, since there was no host type in the chain at all.
 *
 * Deriving from the host's own method signature is what makes the next rename a COMPILE error:
 * the shape is no longer something this repo can believe about the host, it is the host.
 */
export type HostImageRequestTarget = ReturnType<LlmAdapter['imageRequestTarget']>

/** One finished call, as the adapter observed it. */
interface CallOutcome {
  ok: boolean
  code?: string
  usage: TokenUsage | null
}

/**
 * Derive the value for the OpenCode session header.
 *
 * 🔴 This is THIS PLUGIN's job, not the harness's. `/zen/go` is one relay's private requirement;
 * the host cannot know about it and must not be expected to stamp anything for it. Whatever the
 * harness happens to put on a request is only an input to a decision made here.
 *
 * The id is a stable hash of the harness session id, so:
 *  · the same conversation keeps one affinity key (what the endpoint wants), and
 *  · the value is opaque rather than echoing an internal id to a third party.
 *
 * Two hard requirements, both learned from a 400:
 *  · **never absent** — the header is always sent, so a request can never go out without it;
 *  · **stable when there is no session** — falling back to a random value would give every
 *    request a different affinity key, which is worse than a constant.
 * @param sessionId - the harness session id, when it supplied one.
 * @returns a stable, non-empty session id.
 */
export function opencodeSessionId(sessionId: unknown): string {
  const raw = sessionId === undefined || sessionId === null ? '' : String(sessionId).trim()
  if (raw === '') return OPENCODE_SESSION_FALLBACK
  return createHash('sha256').update(raw).digest('hex').slice(0, 32)
}

/**
 * Build the per-request headers one channel needs.
 *
 * 🔴 **Shared by BOTH paths that talk to a relay** — the runtime `stream()` and the panel's
 * `/probe`. They used to differ: `stream()` injected the OpenCode session header and `/probe`
 * did not, so "测试" reported 400 `MissingSessionID` for a channel that worked in real use. A
 * probe that checks something other than what a real request does is not a probe; it is a second
 * implementation of the truth, and the two will disagree.
 * @param channel - the resolved channel.
 * @param sessionId - the harness session id, when the caller has one.
 * @returns headers to send, on top of whatever the channel already declares.
 */
export function requestHeadersFor(channel: ResolvedChannel, sessionId: unknown): Record<string, string> {
  const headers: Record<string, string> = {}
  // The `x-opencode-client` header is this plugin's marker for "this is an OpenCode endpoint".
  // Keying off it (rather than the channel id or the base URL) keeps the rule in one place: the
  // preset that declares the endpoint is the preset that declares its requirements.
  if (channel.headers !== undefined && Object.hasOwn(channel.headers, 'x-opencode-client')) {
    const session = opencodeSessionId(sessionId)
    headers[OPENCODE_SESSION_HEADER] = session
    headers['X-Session-ID'] = session
    headers['User-Agent'] = CLIENT_USER_AGENT
  }
  return headers
}

/**
 * Build the pi-ai model entry for one channel.
 *
 * The advertised id (`deepseek-v4.1-flash`) never reaches the wire here: each channel's own
 * `model` does. That is the whole design — the plugin advertises a provider-neutral id and every
 * relay receives the spelling ITS endpoint accepts.
 * @param channel - the resolved channel.
 * @param route - the route dispatching this request, when it is one of ours. Read for capabilities
 *   only; the wire model always comes from the channel.
 * @returns a pi-ai chat model describing that relay's view of the model.
 */
export function buildPiModel(channel: ResolvedChannel, route?: ProviderRoute): Model<Api> {
  // 🔴 The thinking map is pi-ai's own translation layer, not ours.
  //
  // The harness sends `GenerateOptions.reasoningEffort` (a level name), pi-ai takes a
  // `ThinkingLevel`, and `model.thinkingLevelMap` turns that level into whatever the relay wants
  // on the wire (`reasoning_effort: "high"`, or `null` for "not supported"). Implementing our own
  // mapping would duplicate a translation the transport already performs, and the two would
  // drift the first time either side learned a new level.
  //
  // Only levels with a real wire value are passed: `null` means "explicitly unsupported", and
  // declaring a level unsupported is a stronger claim than simply not offering it.
  //
  // 🔴 The table is resolved through {@link effectiveReasoningEfforts}, the same function
  // `resolveModel()` uses. Two readers of "which levels exist" (the picker and the wire) that
  // resolve it differently would let a user pick a level the request then drops — the picker
  // would be showing a control that does nothing, which is exactly the class of silent failure
  // this file keeps documenting.
  const thinkingLevelMap = ((): Record<string, string> | undefined => {
    const declared: Record<string, string> = {}
    for (const [level, wire] of Object.entries(effectiveReasoningEfforts(channel, route))) {
      if (typeof wire === 'string') declared[level] = wire
    }
    return Object.keys(declared).length === 0 ? undefined : declared
  })()
  const hasThinking = thinkingLevelMap !== undefined

  return {
    /**
     * 🔴 The channel's OWN model id goes on the wire.
     *
     * This used to be `route?.wireModel ?? channel.model`, because the removed `Any Hy` route rode
     * an existing Go channel and rewrote only the model name. With that route gone (owner
     * 2026-12-12) there is no rewriting left, and the substitution machinery went with it: a
     * mechanism with zero users is indistinguishable from dead code, and it would invite the next
     * route to reintroduce it without the reasoning that justified it.
     */
    id: channel.model,
    name: channel.label,
    api: channel.api as Api,
    provider: PROVIDER_ID,
    baseUrl: channel.baseURL,
    input: [...channel.input],
    // Costs are unknown here (no price table ships with this plugin) and zero is the honest
    // value: pi-ai uses `cost` only to annotate usage, never to route or size a request.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    // ⚠️ Capacities follow the MODEL. Kept route-aware because a route may still describe its own
    // model, but with one route over one model family these resolve to the channel's own numbers.
    contextWindow: route === undefined ? channel.contextWindow : route.caps.contextWindow,
    maxTokens: route === undefined ? channel.maxTokens : route.caps.maxTokens,
    reasoning: hasThinking,
    ...hasThinking ? { thinkingLevelMap: thinkingLevelMap as Record<string, string> } : {},
    ...channel.compat === undefined ? {} : { compat: channel.compat as Record<string, never> },
    ...channel.headers === undefined ? {} : { headers: { ...channel.headers } },
  }
}

/**
 * The transport implementation for one wire protocol.
 *
 * 🔴 **This table is the fix for a silent hole.** The provider was built with
 * `api: openAICompletionsApi()` — a SINGLE implementation. `createProvider` treats a single
 * implementation as "serves every model" (`models.js:529-532`: `single = input.api &&
 * typeof input.api.stream === 'function'`), so `model.api` was never consulted and every channel
 * went out over the completions wire **no matter what its `api` field said**. A channel
 * configured for `openai-responses` therefore produced completions requests: the setting was
 * accepted, shown in the panel, and silently ignored. Same class as the other defects this
 * plugin has paid for — accepted, rendered, and not in effect.
 *
 * Passing a MAP instead makes `createProvider` dispatch on `model.api` (`models.js:555`
 * `apiFor`), and a model naming an unimplemented protocol fails loudly with
 * `has no API implementation for "<api>"` rather than silently using the wrong one.
 */
const API_FACTORIES: Record<ChannelApi, () => ApiStreams> = {
  'openai-completions': openAICompletionsApi as unknown as () => ApiStreams,
  'openai-responses': openAIResponsesApi as unknown as () => ApiStreams,
  'anthropic-messages': anthropicMessagesApi as unknown as () => ApiStreams,
}

/** The shape `createProvider` accepts per protocol (an object with `stream`/`streamSimple`). */
type ApiStreams = ReturnType<typeof openAICompletionsApi>

/**
 * Build the per-protocol implementation map for the pi-ai provider.
 *
 * Every supported protocol is constructed eagerly because the factories are lazy internally
 * (they load the SDK on first use), so this costs one closure each, not one SDK download.
 */
export function apiImplementations(): Record<string, ApiStreams> {
  const table: Record<string, ApiStreams> = {}
  for (const [protocol, factory] of Object.entries(API_FACTORIES)) {
    table[protocol] = factory()
  }
  return table
}

/** One resolved image, keyed by attachment id. */
export type ImageBytes = Map<string, { data: string; mediaType: string }>

/**
 * Collect the bytes for every image in a request.
 *
 * 🔴 A separate pass, because the conversion itself is synchronous and the store is not. This is
 * also how the host's own pi-ai adapter does it, for the same reason.
 *
 * A block that cannot be read is left OUT of the map, and the converter then substitutes a text
 * placeholder. That is deliberate: dropping the block would tell the model nothing, while a
 * placeholder at least says an image was attached and names why it could not be shown. Skipping
 * it silently is the failure mode this whole change exists to remove — the user sent an image and
 * the model answered as though the message had been text only.
 * @param options - the harness request.
 * @param readImage - the attachment seam, when the composition has one.
 * @returns resolved images keyed by attachment id.
 */
export async function collectImages(
  options: GenerateOptions,
  readImage: AdapterDeps['readImage'],
): Promise<ImageBytes> {
  const images: ImageBytes = new Map()
  if (readImage === undefined) return images
  const pending: HarnessImageRef[] = []
  for (const message of options.messages) {
    if (!Array.isArray(message.content)) continue
    for (const block of message.content) {
      const candidate = block as { type?: string; attachment?: HarnessImageRef }
      if (candidate.type !== 'image') continue
      const ref = candidate.attachment
      if (ref === undefined || typeof ref.attachmentId !== 'string') continue
      if (images.has(ref.attachmentId)) continue
      if (pending.some((item) => item.attachmentId === ref.attachmentId)) continue
      // 🔴 The reference is passed through WHOLE, not reduced to id+mediaType. The store's
      // `readImageRequest` takes an `ImageAttachmentRef`, and a partial one is not a valid
      // reference — the failure mode is a rejected read, i.e. an image the model cannot see.
      pending.push(ref)
    }
  }
  const resolved = await Promise.all(pending.map(async (ref) => {
    try {
      return [ref.attachmentId, await readImage(ref)] as const
    } catch {
      // A failed read is a missing image, not a failed request: the placeholder path covers it.
      return [ref.attachmentId, undefined] as const
    }
  }))
  for (const [id, value] of resolved) if (value !== undefined) images.set(id, value)
  return images
}

/**
 * One emitted block's replay metadata, aligned with the assistant message's block positions.
 *
 * Only the reasoning signature is consumed today; the other entries exist so `blocks` stays
 * index-aligned with durable content, which the host enforces when it prunes blocks.
 */
type BlockReplay =
  | { type: 'text' }
  | { type: 'reasoning'; thinkingSignature?: string }
  | { type: 'tool-call' }

/**
 * Read the adapter-private replay envelope stored on a durable assistant message.
 *
 * The host keeps `source.replayState` opaque. Only this adapter writes and reads it, so the
 * shape stays local instead of becoming a second contract the host would have to agree with.
 * @param replayState - the host-stored value, of unknown shape.
 * @returns the recorded wire api and per-block metadata, when well-formed.
 */
function readReplayState(replayState: unknown): { api?: string; blocks?: readonly unknown[] } | undefined {
  if (typeof replayState !== 'object' || replayState === null) return undefined
  const envelope = replayState as { response?: unknown; blocks?: unknown }
  const response = typeof envelope.response === 'object' && envelope.response !== null
    ? envelope.response as { api?: unknown }
    : undefined
  return {
    ...typeof response?.api === 'string' ? { api: response.api } : {},
    ...Array.isArray(envelope.blocks) ? { blocks: envelope.blocks } : {},
  }
}

/**
 * Whether a durable assistant message came through this adapter on the current wire.
 *
 * The durable source names the route and advertised model, not the channel's wire spelling,
 * so identity is decided by route + recorded wire api. A message from before replay metadata
 * existed has no wire api; it is replayable only on the completions wire, where a thinking
 * block's field-name signature is honest rather than fabricated.
 */
function replayableFor(
  source: { provider: string },
  replay: { api?: string } | undefined,
  piModel: Pick<Model<Api>, 'api' | 'provider'> | undefined,
): boolean {
  if (piModel === undefined || source.provider !== piModel.provider) return false
  if (replay?.api !== undefined) return replay.api === piModel.api
  return piModel.api === 'openai-completions'
}

/**
 * Translate one harness request into a pi-ai context.
 *
 * @param options - the harness request.
 * @param images - image bytes collected by {@link collectImages}; omitted for a text-only request.
 * @param piModel - the pi-ai model this request is dispatched to. Required for history replay:
 *   pi-ai drops a thinking block unless the assistant message names the same provider/api/model,
 *   and its replay path only emits `reasoning_content` when a thinking block carries a field
 *   signature. Without the model, history is converted provider-neutrally (thinking dropped).
 * @returns a pi-ai context plus the one-shot system prompt, when the caller set one.
 */
export function toPiContext(
  options: GenerateOptions,
  images?: ImageBytes,
  piModel?: Pick<Model<Api>, 'api' | 'provider' | 'id'>,
): PiContext {
  // DeepSeek's API requires history `reasoning_content` when the request carries tools, and
  // ignores it otherwise — so replay metadata is attached only to tool-carrying requests.
  const toolsPresent = (options.tools?.length ?? 0) > 0
  const messages = options.messages.map((message) => {
    if (message.role === 'assistant') {
      const source = message.source
      const replay = readReplayState(source.replayState)
      const sameWire = replayableFor(source, replay, piModel)
      return {
        role: 'assistant' as const,
        content: message.content.map((block, blockIndex) => {
          if (block.type === 'text') return { type: 'text' as const, text: block.text }
          if (block.type === 'reasoning') {
            const replayBlock = sameWire && replay?.blocks !== undefined ? replay.blocks[blockIndex] : undefined
            const recorded = replayBlock !== null && typeof replayBlock === 'object'
              ? (replayBlock as { thinkingSignature?: unknown }).thinkingSignature
              : undefined
            // An old message has no recorded signature. For the completions wire the field name
            // itself is the signature pi-ai expects, so the reasoning text still replays; other
            // wires need a real provider signature and are left unsigned rather than fabricated.
            const thinkingSignature = toolsPresent && sameWire
              ? typeof recorded === 'string' && recorded.length > 0
                ? recorded
                : piModel?.api === 'openai-completions' ? 'reasoning_content' : undefined
              : undefined
            return {
              type: 'thinking' as const,
              thinking: block.text,
              ...thinkingSignature === undefined ? {} : { thinkingSignature },
            }
          }
          if (block.type === 'tool-call') {
            return {
              type: 'toolCall' as const,
              id: block.id,
              name: block.name,
              arguments: safeJson(block.arguments),
            }
          }
          // A tool-addition/removal block is a harness bookkeeping construct with no wire form
          // of its own; it is dropped rather than turned into text the model would misread.
          return undefined
        }).filter((block): block is NonNullable<typeof block> => block !== undefined),
        api: (sameWire && piModel !== undefined ? piModel.api : '') as Api,
        provider: sameWire && piModel !== undefined ? piModel.provider : source.provider,
        model: sameWire && piModel !== undefined ? piModel.id : source.model,
        usage: emptyUsage(),
        stopReason: 'stop' as const,
        timestamp: 0,
      }
    }
    if (message.role === 'tool') {
      // Harness tool results carry no tool name: the id references the call, which names it.
      //
      // 🔴 Tool results go through the SAME converter as user messages, and that is the fix for a
      // real owner-visible defect (2026-10-29). This branch used to call `textBlocks()`, which
      // kept only `type === 'text'` — so a `read_image` result arrived as its text envelope
      // ("image/jpeg image, 1280x2774 px, 137505 bytes") with the IMAGE ITSELF silently dropped.
      // The model read a description of a picture it never received.
      //
      // Why the old helper looked defensible: its comment claimed "tool results carry no images
      // once projected". That is not a rule of any layer. pi-ai's own `ToolResultMessage.content`
      // is typed `(TextContent | ImageContent)[]` (pi-ai `dist/types.d.ts:430`), and the host's
      // own pi-ai adapter converts tool messages with the same image path as user messages
      // (`dsh-llm-pi-ai/lib/index.js:1410` → `toolResultOf(…, userContent(…))`). The capability
      // existed at every layer; only this line refused to use it.
      //
      // 🔴 This is NOT the same bug as the user-image one it sat next to: a screenshot the user
      // attached travelled `userContent()` and worked, which is why "发图能看到" was verified true
      // while `read_image` stayed blind. Two delivery paths, and only one had ever been tested —
      // every image case in the suite used role `user`.
      return {
        role: 'toolResult' as const,
        toolCallId: message.toolCallId,
        toolName: 'tool',
        content: userContent(message.content, images),
        isError: message.isError ?? false,
        timestamp: 0,
      }
    }    return {
      role: 'user' as const,
      content: userContent(message.content, images),
      timestamp: 0,
    }
  })

  return {
    systemPrompt: options.system,
    messages,
    tools: options.tools?.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    })),
  } as PiContext
}

/** pi-ai's zero usage value, for synthesizing message shells. */
function emptyUsage(): AssistantMessage['usage'] {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

/** Parse a tool-call argument string into an object; an unparseable one becomes empty. */
function safeJson(raw: string): Record<string, never> {
  try {
    const parsed: unknown = JSON.parse(raw)
    return (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Record<string, never>
  } catch {
    return {}
  }
}

/** A text or image block, in pi-ai's shape. */
type WireContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }

/**
 * Map one user message's blocks to pi-ai content.
 *
 * 🔴 An image block carries an `attachmentId`, never bytes — so it can only become an image when
 * {@link collectImages} resolved it. When it did not, the block becomes a TEXT PLACEHOLDER rather
 * than disappearing: the model should be told an image was attached and that it could not be
 * read. The previous version dropped such blocks entirely, which is how a user's screenshot
 * reached the plugin and the model answered as though the message had been text only.
 * @param content - harness content blocks.
 * @param images - resolved image bytes, when any were collected.
 * @returns pi-ai content blocks.
 */
function userContent(content: readonly unknown[], images?: ImageBytes): WireContent[] {
  const out: WireContent[] = []
  for (const block of content) {
    const typed = block as {
      type?: string
      text?: string
      attachment?: { attachmentId?: string; mediaType?: string; name?: string; offloaded?: true }
      offloaded?: true
    }
    if (typed.type === 'text' && typeof typed.text === 'string') {
      out.push({ type: 'text', text: typed.text })
      continue
    }
    if (typed.type !== 'image') continue
    const id = typed.attachment?.attachmentId
    const resolved = typeof id === 'string' ? images?.get(id) : undefined
    if (resolved !== undefined) {
      out.push({ type: 'image', data: resolved.data, mimeType: resolved.mediaType })
      continue
    }
    // The harness already replaced this image with its own placeholder when it offloaded it; a
    // second one would only add noise.
    if (typed.offloaded === true || typed.attachment?.offloaded === true) continue
    const name = typed.attachment?.name === undefined ? '' : ` (${typed.attachment.name})`
    out.push({
      type: 'text',
      text: `[an image was attached${name}, but this route could not read its bytes]`,
    })
  }
  return out
}

/**
 * 🔴 **DELETED: `textBlocks()` — do not reintroduce a text-only tool-result converter.**
 *
 * It mapped tool results to `{type:'text'}[]` only, justified by a comment claiming "tool results
 * carry no images once projected". No layer enforces that: pi-ai types tool-result content as
 * `(TextContent | ImageContent)[]` and the host converts tool messages through its user-message
 * image path. The comment made a silent data loss look like a contract.
 *
 * The tool branch now uses {@link userContent}, so a `read_image` result reaches the model with
 * its bytes — and an unreadable one becomes a visible placeholder instead of vanishing.
 */
/** Map pi-ai usage onto the harness's disjoint counters. */
export function toTokenUsage(usage: AssistantMessage['usage']): TokenUsage {
  const total = usage.totalTokens ??
    (usage.input + usage.output + usage.cacheRead + usage.cacheWrite)
  return {
    inputTokens: usage.input,
    outputTokens: usage.output,
    totalTokens: total,
    cacheReadTokens: usage.cacheRead,
    cacheWriteTokens: usage.cacheWrite,
    ...usage.reasoning === undefined ? {} : { reasoningTokens: usage.reasoning },
  }
}

/**
 * Map pi-ai events onto harness stream chunks.
 *
 * The two protocols agree on the important part (indexed blocks, deltas, one terminal event),
 * so this is a rename table plus the terminal handling. Failures arrive as an `error` event
 * rather than a throw — pi-ai never throws mid-stream — which is why the terminal event is the
 * only place a failure code can be produced.
 * @param events - the pi-ai event stream.
 * @param onOutcome - called once with the terminal outcome, before the finish chunk.
 * @returns harness chunks, ending with `finish`.
 */
export async function* toStreamChunks(
  events: AsyncIterable<AssistantMessageEvent>,
  onOutcome: (outcome: CallOutcome) => void,
): AsyncGenerator<StreamChunk> {
  let sawUsage = false
  /** pi-ai block index → harness block index. */
  const indexOf = new Map<number, number>()
  let nextIndex = 0
  const toolNames = new Map<number, string>()
  const toolIds = new Map<number, string>()
  /**
   * Replay metadata in emitted-block order.
   *
   * The host aligns `replayState.blocks` with the assistant message positions and discards the
   * whole envelope when the lengths differ, so an entry is pushed exactly when a block starts.
   */
  const replayBlocks: BlockReplay[] = []

  for await (const event of events) {
    switch (event.type) {
      case 'text_start': {
        const index = reserve(event.contentIndex)
        replayBlocks[index] = { type: 'text' }
        yield { type: 'block-start', index, blockType: 'text' }
        break
      }
      case 'thinking_start': {
        const index = reserve(event.contentIndex)
        replayBlocks[index] = { type: 'reasoning' }
        yield { type: 'block-start', index, blockType: 'reasoning' }
        break
      }
      case 'toolcall_start': {
        const index = reserve(event.contentIndex)
        replayBlocks[index] = { type: 'tool-call' }
        // The id and name only become authoritative at `toolcall_end`; a placeholder here
        // keeps the harness's block-open/close pairing valid, and the close carries the truth.
        toolIds.set(event.contentIndex, `call-${event.contentIndex}`)
        yield { type: 'block-start', index, blockType: 'tool-call' }
        break
      }
      case 'text_delta': {
        const index = indexOf.get(event.contentIndex)
        if (index !== undefined) yield { type: 'text-delta', index, text: event.delta }
        break
      }
      case 'thinking_delta': {
        const index = indexOf.get(event.contentIndex)
        if (index !== undefined) yield { type: 'reasoning-delta', index, text: event.delta }
        break
      }
      case 'toolcall_delta': {
        const index = indexOf.get(event.contentIndex)
        const id = toolIds.get(event.contentIndex)
        if (index !== undefined && id !== undefined) {
          const name = toolNames.get(event.contentIndex)
          yield {
            type: 'tool-call-delta',
            index,
            id: ToolCallId(id),
            ...name === undefined ? {} : { name },
            argumentsDelta: event.delta,
          }
        }
        break
      }
      case 'text_end': {
        const index = indexOf.get(event.contentIndex)
        if (index !== undefined) {
          yield { type: 'block-end', index, block: { type: 'text', text: event.content } }
        }
        break
      }
      case 'thinking_end': {
        const index = indexOf.get(event.contentIndex)
        if (index !== undefined) {
          // pi-ai records the wire field name (or provider signature) on the partial block.
          // That signature is what lets the next request replay this reasoning instead of
          // sending an empty `reasoning_content`.
          const block = event.partial.content[event.contentIndex] as { thinkingSignature?: unknown } | undefined
          const recorded = block?.thinkingSignature
          if (typeof recorded === 'string' && recorded.length > 0) {
            replayBlocks[index] = { type: 'reasoning', thinkingSignature: recorded }
          }
          yield { type: 'block-end', index, block: { type: 'reasoning', text: event.content } }
        }
        break
      }
      case 'toolcall_end': {
        const index = indexOf.get(event.contentIndex)
        if (index !== undefined) {
          const call = event.toolCall
          toolNames.set(event.contentIndex, call.name)
          toolIds.set(event.contentIndex, call.id)
          yield {
            type: 'block-end',
            index,
            block: {
              type: 'tool-call',
              id: ToolCallId(call.id),
              name: call.name,
              arguments: JSON.stringify(call.arguments ?? {}),
            },
          }
        }
        break
      }
      case 'done': {
        const usage = toTokenUsage(event.message.usage)
        sawUsage = true
        yield { type: 'usage', usage }
        onOutcome({ ok: true, usage })
        yield {
          type: 'finish',
          reason: finishReason(event.reason),
          replayState: {
            response: {
              api: event.message.api,
              provider: event.message.provider,
              model: event.message.model,
            },
            blocks: replayBlocks,
          },
        }
        return
      }
      case 'error': {
        const message = event.error
        const code = classifyFailure(message)
        onOutcome({
          ok: false,
          code,
          usage: hasUsage(message.usage) ? toTokenUsage(message.usage) : null,
        })
        yield {
          type: 'finish',
          reason: {
            kind: event.reason === 'aborted' ? 'aborted' : 'error',
            failure: { message: message.errorMessage ?? code, code },
          },
        }
        return
      }
      case 'start':
        break
      default:
        // A newer pi-ai may add event types; unknown ones are ignored rather than fatal, so a
        // library upgrade cannot break streaming until someone classifies the addition.
        break
    }
  }

  // pi-ai guarantees a terminal event; reaching here means the stream closed early.
  const code = 'STREAM_CLOSED'
  onOutcome({ ok: false, code, usage: null })
  yield {
    type: 'finish',
    reason: { kind: 'error', failure: { message: 'the provider stream closed without a terminal event', code } },
  }

  /** Reserve the next harness block index for a pi-ai content index. */
  function reserve(contentIndex: number): number {
    const existing = indexOf.get(contentIndex)
    if (existing !== undefined) return existing
    const index = nextIndex++
    indexOf.set(contentIndex, index)
    return index
  }

  // `sawUsage` is only meaningful for the error path above; keeping the variable named makes
  // that contract visible to the next reader instead of an unexplained assignment.
  void sawUsage
}

/** Whether a pi-ai usage record carries any real counters. */
function hasUsage(usage: AssistantMessage['usage'] | undefined): usage is AssistantMessage['usage'] {
  if (usage === undefined) return false
  return usage.input + usage.output + usage.cacheRead + usage.cacheWrite > 0
}

/** Map pi-ai's stop reason onto the harness vocabulary. */
function finishReason(reason: 'stop' | 'length' | 'toolUse' | 'deferred'): { kind: 'stop' | 'tool-calls' | 'max-tokens' } {
  switch (reason) {
    case 'length':
      return { kind: 'max-tokens' }
    case 'toolUse':
      return { kind: 'tool-calls' }
    case 'stop':
    case 'deferred':
      return { kind: 'stop' }
  }
}

/**
 * Assign a provider-neutral failure code.
 *
 * The harness routes retries on these codes, so the mapping matters more than the message. A
 * relay's own wording is preserved in the message; only the class is normalized here.
 *
 * ## 🔴 Why this delegates overflow detection instead of writing its own rule
 *
 * This used to be `text.includes('context') && (… includes('exceed'))`. That is a CROSS-WORD test:
 * any sentence containing both words matches, and `CONTEXT_WINDOW_EXCEEDED` is not an ordinary
 * error code — the harness treats it as proof that the request genuinely overflowed and answers
 * with the destructive recovery path (`compactIfNeeded(…, 'context-overflow')`, which compacts
 * the whole range with retain=0 and SKIPS the context threshold). Measured consequence
 * (2026-11-10, reported by S142): an upstream `503 … context deadline exceeded (Client.Timeout
 * exceeded while awaiting headers)` — a Go HTTP timeout, unrelated to context — was classified as
 * overflow, and the host compacted a ~119K-token conversation three times in one turn against a
 * 1M window and an 800K threshold.
 *
 * ⇒ The rule is NOT "tighten the substring" but **use the authority**. The host already ships
 * `isContextWindowExceededError` (`@deepseek-ai/dsh-llm`), which recognises only wording that
 * names a context bound (`context length exceeded`, `maximum context window`, `too large for the
 * model context`, …) and is the same predicate the official adapters route on. Re-implementing it
 * here would drift from the harness on the next upstream wording — and drift in THIS direction
 * deletes conversation history rather than costing a retry.
 *
 * ## The asymmetry that orders the checks
 *
 * Classifying too much as `SERVER` costs a retry. Classifying too much as
 * `CONTEXT_WINDOW_EXCEEDED` costs data. So every other test runs FIRST and overflow is last: a
 * credential/quota/rate-limit sentence never reaches it, and an unrecognised 5xx lands on `SERVER`.
 *
 * The host's own adapter orders them the other way (`status >= 500` checked last, after the
 * wording test — `dsh-llm-deepseek/lib/index.js:1779-1781`). We deliberately invert that: for the
 * official adapter the wording rule is precise enough to be safe; ours used to be a substring, so
 * the cheap-first ordering is what makes the failure mode one retry instead of one deletion.
 * @param message - the terminal pi-ai message.
 * @returns a harness failure code.
 */
export function classifyFailure(message: AssistantMessage): string {
  // pi-ai's own terminal reason wins: an aborted attempt is never a provider failure.
  if (message.stopReason === 'aborted') return 'ABORTED'
  const text = `${message.errorMessage ?? ''} ${message.rawStopReason ?? ''}`.toLowerCase()
  if (text.includes('401') || text.includes('403') || text.includes('unauthor') || text.includes('invalid api key')) {
    return 'AUTH'
  }
  /**
   * 🔴 A SUBSCRIPTION cap, checked BEFORE the generic rate-limit test.
   *
   * Owner report (2026-11-22), with the live body: OpenCode Go answers
   * `{"type":"GoUsageLimitError","message":"OpenCode Go usage limit reached (weekly, resets in 1d 8h)…"}`
   * with HTTP 429. It reads like a rate limit (429 + 「limit」), so it used to classify as
   * `RATE_LIMIT` — and that is the one code this route asks the harness to retry 100 times. The
   * result was visible in the owner's screenshot: 「正在重试模型请求 (9/100) · 重试延迟 9329 毫秒」,
   * grinding through a quota that will not come back for a day and eight hours.
   *
   * Owner's ruling: 「这种视为没有余额 无法重试恢复的」 ⇒ it is `QUOTA`, not `RATE_LIMIT`. That single
   * reclassification fixes four things at once, which is why it is worth being precise about:
   *  · the retry layer stops retrying it (`QUOTA` is not in `retryableCodes`);
   *  · the supply group fails over to the next member (decision 95's switch set);
   *  · the group SKIPS this member for 30 minutes (decision 100's cooldown);
   *  · the balance row reads it as 「余额不足（实测被拒）」 instead of a transient blip.
   *
   * ⚠️ Positive keyword only, never "contains 429": an ordinary burst rate limit is also 429 and IS
   * worth retrying. `usage limit` / `usagelimit` name a spent allowance, which is what makes this
   * unrecoverable-by-waiting-in-seconds.
   */
  if (text.includes('usagelimit') || text.includes('usage limit')) return 'QUOTA'
  if (text.includes('rate') && text.includes('limit')) return 'RATE_LIMIT'
  if (text.includes('quota') || text.includes('balance') || text.includes('credit')) return 'QUOTA'
  // Last, and only on the host's own wording rule — see the note above about what this code
  // authorises downstream.
  if (isContextWindowExceededError(text)) return 'CONTEXT_WINDOW_EXCEEDED'
  return 'SERVER'
}

/**
 * The adapter. One instance serves the single provider route.
 */
export class AnyDeepSeekAdapter extends LlmAdapter {
  constructor(private readonly deps: AdapterDeps) {
    super()
  }

  override providerInfo(provider: string): LlmProviderInfo {
    /**
     * 🔴 The name comes from the ROUTE, not from a constant, and it survives that route's removal.
     *
     * Returning the plugin name unconditionally was correct while there was one route; once a
     * second existed it mislabelled every selector entry. The second route is gone (2026-12-12),
     * but the rule stays because a saved selection can still name it: an id we do not recognise
     * falls back to the plugin name, so the answer is never blank.
     */
    return { id: provider, name: providerRoute(provider)?.name ?? PROVIDER_NAME }
  }

  /**
   * The retry budget this route asks the harness to use.
   *
   * 🔴 Without this override the host substitutes its own default (5 retries) — and the failure is
   * completely silent: requests still work, they just give up sooner. See
   * {@link PROVIDER_RETRY_POLICY} for why 100 and what is deliberately left untouched.
   * @returns the frozen policy captured at registration.
   */
  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy {
    return PROVIDER_RETRY_POLICY
  }

  /**
   * Advertise exactly one model — **unconditionally**.
   *
   * 🔴 **This used to require a resolvable key, and that was wrong.**
   *
   * The old rule was "a relay with no key gets no catalog entry; the picker then hides the whole
   * group, which is the harness's convention for a dormant provider." That reasoning leaks the
   * provider's *credentials* into its *identity*: the provider disappeared from the model picker
   * exactly when the user most needed to see it — during first-run setup, before any key exists.
   * Measured on a real host (owner report, 2026-10-19): with the only channel disabled, the
   * catalog came back `[]`, so `any-deepseek` was registered but *invisible*, which reads as
   * "the plugin did not install" no matter what the schema or the routes say.
   *
   * ⇒ The catalog answers "what does this provider serve", which is a property of the plugin.
   * Key presence is answered per request (`MISSING_CREDENTIAL`) and per row in the panel
   * (`keyConfigured`), where the user can actually act on it.
   *
   * The same reasoning extends to `inputModalities`: it describes the model this route serves,
   * so it is reported here unconditionally rather than derived from a channel.
   */
  override async listModels(provider: string): Promise<LlmModelInfo[]> {
    const route = providerRoute(provider)
    /**
     * 🔴 **Return ONLY the requested route's model, and echo the requested provider id.**
     *
     * This was got wrong in `0.0.42` and took both routes offline — the model picker showed
     * 「加载失败：adapter returned invalid or duplicate model metadata」 for `any-deepseek` AND
     * `any-hy`, which meant the container's default model had no catalog at all.
     *
     * The host's rule, read off the source rather than guessed this time
     * (`dsh-llm/lib/index.js:2090`):
     *
     * ```js
     * if (typeof model.provider !== 'string' || model.provider !== provider || … || seen.has(model.id))
     *   throw new LlmError(`adapter returned invalid or duplicate model metadata …`, 'INVALID_CATALOG')
     * ```
     *
     * ⇒ Two constraints, both violated by "return every route and let the caller sort it out":
     *  1. `model.provider` must EQUAL the provider being asked about. Returning `any-hy`'s entry
     *     from an `any-deepseek` call is an immediate `INVALID_CATALOG`.
     *  2. `model.id` must be unique within one response.
     *
     * The lesson is the same one this file keeps re-learning: **"the answer is advisory" is a
     * statement about routing, not about validation.** A catalog is still shape-checked.
     *
     * An id we do not recognise yields `[]` rather than throwing: the host only asks about routes
     * we registered, and an empty catalog is the honest answer for one we no longer serve.
     */
    if (route === undefined) return []
    const selected = this.selectedFor(provider)
    const first = this.deps.channels()[0]
    const label = selected?.label ?? first?.label
    /**
     * ⚠️ Returning the entry ALWAYS, never filtered by whether a usable channel exists, is
     * decision 26: a provider that vanishes when unconfigured looks exactly like one that is not
     * installed, and that is precisely when the user is trying to set it up.
     *
     * ⚠️ `inputModalities` is per route, not global: routes agree today, but a route-level table is
     * the only shape that stays true if they ever diverge.
     */
    return [{
      provider,
      id: route.model.id,
      name: route.model.name,
      // Naming the route is useful when one exists; with no channel configured the honest
      // description says so instead of inventing a relay.
      description: label === undefined ? 'no channel configured yet' : `via ${label}`,
      // 🔴 Declared here as well as in `resolveModel`. Both are read by different host paths —
      // the catalog builds the picker from `listModels()`, and dispatch reads the model info
      // resolved per call — so omitting it from either half makes the two answers disagree about
      // whether this model can see images.
      inputModalities: [...route.caps.input],
    }]
  }

  override async resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const channel = this.selectedFor(provider)
    /**
     * 🔴 The route the CALLER asked for decides the capability table, not the channel that happens
     * to be live. `provider` is the route the harness will dispatch to, so answering from any
     * other route's table would describe a model the request is not going to use.
     *
     * Falls back to the first route for an unrecognised provider id so an older saved selection
     * still resolves instead of throwing — the host turns a resolve failure into a model that
     * cannot be selected at all, which is worse than a slightly wrong capability number.
     */
    const route = providerRoute(provider) ?? PROVIDER_ROUTES[0]!
    // 🔴 `reasoning` must be OMITTED, never sent as `{ efforts: [] }`.
    //
    // The host treats an empty effort list as malformed, not as "no reasoning support":
    //   if (reasoning.efforts.length === 0) throw new LlmError(…, 'INVALID_MODEL_REASONING')
    // (`dsh-llm/lib/index.js:2144`). Measured path to that state: a channel whose
    // `reasoningEfforts` is a present-but-empty map — which is exactly what `z.dict()` yields
    // when the panel writes the field as `{}`, or what a preset override can leave behind.
    // The old guard only checked `=== undefined`, so `{}` slipped through and broke the model
    // picker with "非法的 reasoning metadata".
    //
    // ⇒ Emit `reasoning` only when there is at least one real effort.
    //
    // A level mapped to `null` means "explicitly unsupported on this relay", so it is filtered
    // out of the PICKER as well — offering a level the wire will refuse is the same class of
    // mistake as hiding one the wire accepts.
    //
    // 🔴 The levels come from {@link effectiveReasoningEfforts}, NOT from the channel alone: a
    // channel that declares none inherits the model's table, so the thinking control exists from
    // first-run setup instead of appearing only after someone hand-declares a map.
    const efforts = Object.entries(effectiveReasoningEfforts(channel, route))
      .filter(([, wire]) => wire !== null)
      .map(([id]) => id)
    /**
     * 🔴 `defaultEffort` is the whole of the owner's 「默认的思考强度都是 high」 requirement.
     *
     * The host fills it in only when the caller named no effort
     * (`const effective = requested ?? reasoning.defaultEffort`, `dsh-llm/lib/index.js:2198`), so
     * an explicit choice still wins untouched. Declaring `high` is therefore a DEFAULT, not an
     * override: no request that already names an effort changes shape.
     *
     * ⚠️ Emitted ONLY when the level is actually offered by this route. The host rejects an
     * unknown default outright with `INVALID_MODEL_REASONING` (`index.js:2160`) and that takes the
     * whole route offline — so a route whose table lacks `high` must not claim it. This is why the
     * guard is `efforts.includes(...)` rather than a bare spread.
     */
    const wantsDefault = route.defaultEffort
    const defaultEffort = wantsDefault !== undefined && efforts.includes(wantsDefault)
      ? { defaultEffort: ReasoningEffortId(wantsDefault) }
      : {}
    const reasoning = efforts.length === 0
      ? {}
      : { reasoning: { efforts: efforts.map((id) => ({ id: ReasoningEffortId(id), name: id })), ...defaultEffort } }
    return {
      provider,
      id: model,
      name: route.model.name,
      description: channel === undefined ? undefined : `via ${channel.label}`,
      context: { contextWindow: channel?.contextWindow ?? route.caps.contextWindow },
      defaultMaxTokens: channel?.maxTokens ?? route.caps.maxTokens,
      inputModalities: [...route.caps.input],
      ...reasoning,
    }
  }

  /**
   * Bind the model metadata and the dispatch to one channel generation.
   *
   * The harness calls `prepareCall` before logging a request header and dispatches later; binding
   * here is what stops a panel change from landing in the middle of a recorded step.
   */
  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    }
  }

  /**
   * Stream one request, walking the supply group when a member cannot serve.
   *
   * ## The shape, and why it is a loop rather than recursion
   *
   * A request gets an ORDERED candidate list: the head (whatever `current` names, or the group's
   * sticky member) plus, when the group is serving, every remaining member after it. Each round
   * is one complete attempt — key, wire, stream, ledger line — and the loop only continues when
   * the attempt failed in a way that says "this CHANNEL cannot serve" (`shouldFailover`) *and*
   * nothing has been handed to the consumer yet.
   *
   * 🔴 **The "nothing emitted yet" precondition is not a nicety; without it this feature corrupts
   * messages.** Once a chunk has been yielded it is gone — the harness has written it to the
   * session and will show it to the user. Switching suppliers afterwards would concatenate two
   * different models' output into one message, with no way to tell which sentence came from
   * where. So a mid-stream failure is reported, never retried on another relay; only a failure
   * that happened BEFORE the first chunk is switchable.
   *
   * ## Ledger: one line per ATTEMPT
   *
   * Not one per request. "This request cost 40k tokens at relay A and then 2k at relay B" is a
   * fact about two accounts, and collapsing it into one line under B's name would make A's spend
   * invisible — the exact class of silent miscount this ledger exists to prevent (decision 3).
   */
  override async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    const supply = this.deps.supply()
    // Bind the display-only readings to this member list before anything reads them, so a stale
    // name from a previous list cannot appear in the panel mid-request.
    supply.status.bind(supply.members)
    /**
     * 🔴 **Filter by the route the caller dispatched to.** `options.provider` is the registered
     * route the harness picked (`dsh-llm/lib/types/types.d.ts:508`), so each route narrows the
     * eligible channels to the ones that serve ITS model. Without this line the picker would change
     * a title and route exactly the same requests, which is the defect class this repo keeps paying
     * for: a control that reports a choice it never applies.
     *
     * ⚠️ With one route (the second was removed 2026-12-12) this filter currently admits everything
     * the fallback claims, and is kept because removing it would silently reinstate the defect if a
     * route is ever added back.
     *
     * ⚠️ Filtering happens BEFORE selection, so `current` keeps its single meaning ("which
     * channel is live") and a route can only exclude channels, never elect one behind the user's
     * back. When nothing eligible remains the failure names the situation rather than silently
     * serving a different model.
     */
    const route = providerRoute(options.provider)
    const eligible = route === undefined
      ? this.deps.channels()
      : this.deps.channels().filter((channel) => routeServes(route, channel))
    const selection = selectChannel(eligible, this.deps.current(), supply.members)
    if (!selection.ok) {
      yield failureChunk(route !== undefined && eligible.length === 0
        ? {
          code: 'NO_CHANNELS',
          detail: `no channel serves the "${route.name}" route; add a channel whose model is `
            + `${route.model.id === undefined ? route.model.name : route.model.id} in Settings → Any DeepSeek`,
        }
        : selection.failure)
      return
    }

    const head = selection.channel
    // Whether this request is walking the group at all. A plain channel selection has one candidate
    // and no order to record, so switches are display-only there (and there are none).
    const fromGroup = selection.source.kind === 'group'

    /**
     * The walk order for THIS request.
     *
     * 🔴 Owner decision 2026-11-19 (`QUOTA_COOLDOWN_MS` = 30 min). Measured cost of the pure priority
     * order: two dry members in front of a healthy one made every request pay two serial HTTP
     * round-trips (253–964 ms each) before the real attempt — ≈0.55 s of dead time per request
     * against a 4.6 s first token. The owner's instruction was to keep the priority order but stop
     * paying that toll on every call.
     *
     * ⚠️ Members in cooldown are moved to the BACK, never dropped (`orderWithCooldowns`): a group
     * whose every member is cooling must still route somewhere, or an optimisation has taken the
     * supplier offline. With nothing cooling this is byte-for-byte the configured order — the exact
     * property 0.0.35 exists to guarantee.
     */
    const cooling = this.deps.cooldown.coolingIds(this.deps.now().getTime())
    /** Mutable on purpose: the safety net appends the group's members mid-request. */
    const candidates: ResolvedChannel[] = fromGroup
      ? orderWithCooldowns([head, ...selection.alternates], cooling).walk
      : [head]

    /**
     * The supply group as an ordered fallback list, prepared BEFORE the first attempt.
     *
     * 🔴 Owner request 2026-11-19: 「当使用非供应组渠道 用到无费用时 自动切换到供应组。目的是确保
     * token 供应不中断」. The group already knows how to walk itself; what was missing is permission
     * for a request that chose a SINGLE channel to continue inside it when that channel runs out of
     * money.
     *
     * ⛔ Empty when the group is already serving: its own walk owns that decision, and two
     * mechanisms acting on one failure would attempt the same member twice.
     *
     * ⚠️ The failed channel is excluded. It is `current`, so a user may well have put it in the
     * group too; re-attempting it immediately would spend a guaranteed second refusal on the same
     * dead account, which is not "供应不中断", it is a loop.
     *
     * 🔴 **Filtered by ROUTE as well** (same reason as the head selection). A group may legitimately
     * mix models — the user's priority order is about accounts, not about models — so without this
     * a fallback from one route's channel could continue onto a channel serving a DIFFERENT model,
     * answering with something the caller did not select. The safety net exists to keep TOKENS
     * flowing, not to silently swap the model.
     */
    const groupFallback: readonly ResolvedChannel[] = fromGroup
      ? []
      : orderWithCooldowns(
        groupMembers(this.deps.channels(), supply.members).ordered
          .filter((channel) => channel.id !== head.id)
          .filter((channel) => route === undefined || routeServes(route, channel)),
        cooling,
      ).walk

    /** Whether the safety net has already fired for this request (it may fire at most once). */
    let fellBack = false

    /** Every attempt this request made, for the message on total failure. */
    const tried: Array<{ id: string; label: string; code: string }> = []

    for (let position = 0; position < candidates.length; position++) {
      const channel = candidates[position]!
      const attemptStartedAt = this.deps.elapsed()
      let outcome: CallOutcome = { ok: false, code: 'UNKNOWN', usage: null }
      let firstTokenMs: number | undefined
      /** Whether anything reached the consumer; once true, switching is forbidden. */
      let emitted = false
      /** The terminal error, held back so a switchable one can be swallowed. */
      let failure: { message: string; code: string } | undefined

      const record = async (): Promise<void> => {
        await this.deps.record({
          at: this.deps.now().toISOString(),
          channel: channel.id,
          model: channel.model,
          ...options.sessionId === undefined ? {} : { sessionId: String(options.sessionId) },
          ...options.purpose === undefined ? {} : { purpose: options.purpose },
          ...firstTokenMs === undefined ? {} : { firstTokenMs },
          ok: outcome.ok,
          ms: Math.max(0, Math.round(this.deps.elapsed() - attemptStartedAt)),
          usage: outcome.usage === null ? null : {
            input: outcome.usage.inputTokens,
            output: outcome.usage.outputTokens,
            cacheRead: outcome.usage.cacheReadTokens ?? 0,
            cacheWrite: outcome.usage.cacheWriteTokens ?? 0,
            reasoning: outcome.usage.reasoningTokens ?? 0,
            ...outcome.usage.totalTokens === undefined ? {} : { total: outcome.usage.totalTokens },
          },
          ...outcome.code === undefined ? {} : { code: outcome.code },
        })
      }

      // 1. The key. A literal one is read from the channel entry; a legacy reference is resolved
      //    per request so a rotation reaches the next call.
      const key = channel.credential.kind === 'literal'
        ? channel.credential.value
        : channel.credential.kind === 'reference'
          ? await this.deps.resolveKey(channel.credential.ref)
          : undefined

      if (key === undefined || key === '') {
        // A channel with no key is the textbook switchable case: it cannot serve, and no retry
        // will change that. In a group the next member is a strictly better answer than an error.
        outcome = { ok: false, code: 'MISSING_CREDENTIAL', usage: null }
        failure = { message: `channel "${channel.id}" has no key configured`, code: 'MISSING_CREDENTIAL' }
      } else {
        // 2–4. Build a fresh collection and dispatch.
        //
        // 🔴 Fresh PER ATTEMPT, not hoisted out of the loop. The collection captures this channel's
        // baseURL, model and auth; reusing one across members would send the second member's
        // request to the first member's endpoint.
        const model = buildPiModel(channel, route)
        const models = createModels()
        models.setProvider(createProvider({
          id: PROVIDER_ID,
          name: PROVIDER_NAME,
          baseUrl: channel.baseURL,
          auth: { apiKey: { name: channel.label, resolve: async () => ({ auth: { apiKey: key } }) } },
          models: [model],
          // 🔴 A MAP, not a single implementation: this is what makes `channel.api` take effect.
          api: apiImplementations(),
        }))

        /**
         * Per-request headers.
         *
         * Two things OpenCode Go requires cannot live in a preset, because neither is a constant:
         *
         *  · `x-opencode-session` must be STABLE PER CONVERSATION, and it must ALWAYS be present.
         *    Both halves matter, and getting only the first produced a 400: an earlier version read
         *    `options.sessionId` and sent nothing when it was absent — and the harness does not stamp
         *    one on every request. So the value is a stable hash of the harness session id when we
         *    have one, and a constant when we do not. A hash keeps the id opaque while staying stable
         *    for the same conversation, which is all the endpoint's affinity key needs.
         *  · `User-Agent` must identify THIS client rather than the generic SDK. pi-ai sets its own,
         *    so the preset's static headers alone can never satisfy that rule.
         *
         * The construction lives in `requestHeadersFor` so the panel's probe sends the same thing.
         */
        const requestHeaders = requestHeadersFor(channel, options.sessionId)

        const streamOptions: SimpleStreamOptions = {
          apiKey: key,
          signal: options.signal,
          ...options.temperature === undefined ? {} : { temperature: options.temperature },
          ...options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens },
          // The harness's selected level goes one layer down into pi-ai's vocabulary. Passing it
          // through is the whole feature: without it `reasoning` was a boolean with no value, so
          // every request used the relay's own default and the picker's choice was discarded.
          ...options.reasoningEffort === undefined ? {} : { reasoning: options.reasoningEffort as SimpleStreamOptions['reasoning'] },
          ...Object.keys(requestHeaders).length === 0 ? {} : { headers: requestHeaders },
        }

        try {
          // 🔴 Images are collected BEFORE the conversion, because the conversion is synchronous and
          // the attachment store is not. Skipping this step is what made "the model can see images"
          // false while the panel said the model was multimodal.
          const images = await collectImages(options, this.deps.readImage)
          const events = models.streamSimple(model, toPiContext(options, images, model), streamOptions)
          for await (const chunk of toStreamChunks(events, (observed) => { outcome = observed })) {
            if (chunk.type === 'finish') {
              // The terminal chunk is NOT forwarded yet: an error that arrives before any content
              // may still be swallowed by a group switch, and yielding it first would tell the
              // harness the request is over.
              if (chunk.reason.kind === 'error') {
                failure = { message: chunk.reason.failure.message, code: chunk.reason.failure.code }
                break
              }
              yield chunk
              break
            }
            // The first block is the moment the relay started emitting content, so it is what
            // separates "slow to start" from "slow to generate".
            if (firstTokenMs === undefined && chunk.type === 'block-start') {
              firstTokenMs = Math.max(0, Math.round(this.deps.elapsed() - attemptStartedAt))
            }
            emitted = true
            yield chunk
          }
        } catch (error) {
          // A thrown transport error never emitted anything (the stream did not get going), so it
          // stays switchable — but `shouldFailover` keeps TRANSPORT out of the switch set on
          // purpose: a network blip is the retry layer's job, not a reason to abandon a relay.
          const message = error instanceof Error ? error.message : String(error)
          outcome = { ok: false, code: 'TRANSPORT', usage: null }
          failure = { message, code: 'TRANSPORT' }
        }
      }

      await record()

      // Success: the terminal chunk was already forwarded inside the loop. Record who served, for
      // the panel only — ⛔ nothing reads this back to choose the next starting member.
      //
      // 🔴 Recorded UNCONDITIONALLY (2026-11-19). `serving` means "the channel that served the last
      // successful request", and that is a fact worth having for a plain selection too: after a
      // safety-net fallback, `serving` is a group member while `current` is still the channel the
      // user chose, and that DIFFERENCE is the only way the sidebar can say 「供应组 · <member>」
      // instead of naming a channel that has no credit left — the exact wrong-name defect of
      // 2026-11-18.
      if (failure === undefined) {
        // A success CLEARS any cooldown for this member: it is demonstrably serving again, and a
        // remaining skip would hide a working relay for up to half an hour.
        this.deps.cooldown.clear(channel.id)
        supply.status.noteServed(channel.id, this.deps.current() ?? '', fellBack)
        return
      }

      const code = failure.code
      tried.push({ id: channel.id, label: channel.label, code })

      // 🔴 Start (or restart) the cooldown so the NEXT request does not pay this round-trip again.
      // Only "out of credit" earns it — see `shouldCoolDown` for why AUTH/MISSING_CREDENTIAL do not.
      if (shouldCoolDown(code)) this.deps.cooldown.noteQuota(channel.id, this.deps.now().getTime())

      const canSwitch = canSwitchAttempt({ code, emitted, hasNext: position + 1 < candidates.length })

      if (canSwitch) {
        // Display-only: 「刚才 A 因为 QUOTA 换到了 B」. The NEXT request still starts at member 1
        // (owner rule, see `route.ts`) — this line does not influence that.
        //
        // 🔴 `|| fellBack` matters (2026-11-19): once a fallback has put us INSIDE the group, the
        // remaining member→member moves are group switches just as much as they would be had the
        // group been selected. Guarding on `fromGroup` alone would leave 「最近切换」 frozen at the
        // first hop and make a three-relay walk look like a single one.
        if (fromGroup || fellBack) {
          supply.status.noteSwitch(channel.id, candidates[position + 1]!.id, code, this.deps.now().getTime())
        }
        continue
      }

      // 🔴 The safety net (owner request 2026-11-19): the directly selected channel is out of credit
      // ⇒ continue INSIDE the supply group instead of failing the request. Appended to `candidates`,
      // so the ordinary walk serves the members in priority order and every existing guard
      // (`emitted`, the switch set, one ledger line per attempt) keeps applying unchanged.
      //
      // ⚠️ Only once per request, and only for a plain-channel selection — both are checked in
      // `canFallBackToGroup`, together with the narrower trigger set (QUOTA/ACCOUNT_QUOTA only).
      if (!fellBack && canFallBackToGroup({
        code,
        emitted,
        selectionIsChannel: !fromGroup,
        groupCandidates: groupFallback.length,
      })) {
        fellBack = true
        candidates.push(...groupFallback)
        // The panel must be able to explain a request that left the chosen channel. Recorded as a
        // switch from the chosen channel to the group's first member, with the real failure code.
        supply.status.noteSwitch(channel.id, groupFallback[0]!.id, code, this.deps.now().getTime())
        continue
      }

      // Nothing switched: either the list is exhausted or the failure was not switchable. In the
      // group case the panel must stop claiming a member is serving, because none is.
      //
      // 🔴 `exhausted` is only the "ran off the end" case. A mid-stream failure on member 1 of 4
      // leaves members 2..4 perfectly usable, and reporting 「全组均不可用」 there would be a false
      // alarm that also hides the healthy alternatives.
      if (fromGroup || fellBack) supply.status.noteFailure(channel.id, position + 1 >= candidates.length)

      yield {
        type: 'finish',
        reason: { kind: 'error', failure: { message: describeFailure(failure, tried, emitted, !fromGroup), code } },
      }
      return
    }
  }

  /** The channel that will serve the next request, if any (used for model metadata). */
  private selected(): ResolvedChannel | undefined {
    const supply = this.deps.supply()
    const selection = selectChannel(this.deps.channels(), this.deps.current(), supply.members)
    return selection.ok ? selection.channel : undefined
  }

  /**
   * The channel that will serve the next request **for one provider route**.
   *
   * 🔴 Reading metadata through the route keeps the answer honest when several routes exist. With
   * one route (today, after the 2026-12-12 removal) this is nearly a pass-through; it stays because
   * dropping it would quietly make a future second route a title with no effect.
   *
   * ## Why filtering, rather than a second `current`
   *
   * `current` answers "which channel is live" and stays the single source of truth for that. A
   * provider route only narrows the SET of channels eligible to answer it. That keeps one axis:
   * adding a route can never put two settings into contradiction, and removing every route-eligible
   * channel is a visible failure (`CHANNEL_UNKNOWN` naming the available ids) rather than a silent
   * fallback to a channel serving a different model.
   *
   * @param provider - the route key the harness is dispatching to.
   * @returns the selected channel when it serves this route; otherwise the first channel that does.
   */
  private selectedFor(provider: string): ResolvedChannel | undefined {
    const route = providerRoute(provider)
    if (route === undefined) return this.selected()
    const eligible = this.deps.channels().filter((channel) => routeServes(route, channel))
    if (eligible.length === 0) return undefined
    const supply = this.deps.supply()
    const selection = selectChannel(eligible, this.deps.current(), supply.members)
    /**
     * ⚠️ The configured selection may name a channel that serves a DIFFERENT route than the one
     * being asked about. In that case `selectChannel` fails with `CHANNEL_UNKNOWN` — correct for
     * routing a request, but wrong for reading metadata, where a fallback tells the composer what
     * this route can actually do. So metadata falls back to the first eligible channel.
     */
    if (selection.ok) return selection.channel
    return eligible[0]
  }
}

/**
 * Turn a terminal failure into the message the user reads.
 *
 * 🔴 The attempt trail is appended only when more than one supplier was tried. A single-attempt
 * failure gains nothing from "tried: X" — the user already knows which supplier was live — and
 * adding it unconditionally would bury the real error under routing noise.
 *
 * ⚠️ **Which sentence is used is not cosmetic** (2026-11-19). A request that started on a plain
 * channel and fell back says "every supply-group member failed" only if the CHOSEN channel is also
 * mentioned — otherwise the reader sees a trail beginning with a channel they picked and a claim
 * about group members, and concludes the group was selected all along.
 * @param failure - the last attempt's error.
 * @param tried - every attempt, in order.
 * @param emitted - whether content had already reached the consumer.
 * @param startedOnChannel - whether the request began on a directly selected channel (not the group).
 * @returns the message to send to the harness.
 */
function describeFailure(
  failure: { message: string; code: string },
  tried: ReadonlyArray<{ label: string; code: string }>,
  emitted: boolean,
  startedOnChannel: boolean,
): string {
  if (tried.length <= 1) return failure.message
  const trail = tried.map((attempt) => `${attempt.label}(${attempt.code})`).join(' → ')
  // The `emitted` case is worth spelling out: the user will otherwise reasonably ask why the
  // group did not simply move to the next supplier like it did last time.
  if (emitted) {
    return `${failure.message} — already streaming from ${tried[tried.length - 1]!.label}, so the group did not switch (tried: ${trail})`
  }
  // The fallback shape: the user's own channel failed first, then the whole group. Naming both is
  // the only honest sentence — "every supply-group member failed" alone would omit the channel whose
  // failure caused all of this.
  if (startedOnChannel) {
    return `${failure.message} — your selected channel and every supply-group member failed (tried: ${trail})`
  }
  return `${failure.message} — every supply-group member failed (tried: ${trail})`
}

/** Turn a routing failure into a terminal chunk. */
function failureChunk(failure: RouteFailure): StreamChunk {
  return {
    type: 'finish',
    reason: { kind: 'error', failure: { message: failure.detail, code: failure.code } },
  }
}

/** Re-export the credential helper so callers build references the same way the adapter does. */
export { credentialRef }
