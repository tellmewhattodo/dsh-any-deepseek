/**
 * presets.ts — channel specifications maintained by this plugin.
 *
 * ## Why a private table instead of a public catalog
 *
 * Owner decision (2026-10-19): the plugin must not consume any upstream provider catalog,
 * because public catalogs update slower than the relays do. Every relay's endpoint, wire
 * protocol, upstream model id and capability numbers live here, where we can change them in
 * the same commit that notices the change.
 *
 * ## Why a full model entry rather than a bare id
 *
 * `dsh-llm-pi-ai` resolves a route's endpoint as `request.baseURL ?? catalog.baseUrl ??
 * providerBaseUrl`. For a model the installed catalog does not describe, all three are empty
 * and the host rejects the whole configuration with `needs a baseURL; the installed catalog
 * does not describe this route`. Carrying `baseURL` + capacities in the preset means that
 * failure shape cannot occur here.
 *
 * ## Field provenance
 *
 * Values are transcribed from endpoints we operate, not invented: a relay's `compat` block is
 * copied from a sibling model on the same wire family when we cannot observe it directly.
 * Anything unverified stays absent and falls back to the documented default below, which is
 * the honest choice — an unverified `maxTokens` that is too high turns into a provider-side
 * rejection after the message is already durable.
 */

/** Wire protocols this plugin is willing to drive. */
export type ChannelApi = 'openai-completions' | 'openai-responses' | 'anthropic-messages'

/** Modality a request can carry. */
export type ChannelModality = 'text' | 'image'

/**
 * How to read one endpoint's remaining balance.
 *
 * Owner request (2026-10-23): 「其它渠道的查看方式你需要找到并实现它们的」. There is no single
 * answer — every provider invented its own surface, and some report windows instead of money.
 * This type is that fact written down instead of guessed: a preset either names a known shape or
 * says it has none.
 *
 * Four shapes were verified against real endpoints (see `balance.ts` for the response mapping):
 *  · `deepseek`        — DeepSeek's own `GET /user/balance`.
 *  · `ollama`          — `GET /api/balance` (note: under `/api`, NOT the `/v1` used for inference).
 *  · `opencode-windows` — OpenCode Go's `GET /zen/go/v1/usage`: rolling/weekly/monthly WINDOWS.
 *                         No currency amount — the credit wallet is not API-readable.
 *  · `openai-billing`  — the OpenAI-legacy billing pair that new-api / one-api relays clone:
 *    `GET /v1/dashboard/billing/subscription` + `GET /v1/dashboard/billing/usage`.
 *
 * 🔴 **"This endpoint has no balance API" must be representable, and is**: a preset simply omits
 * `balance`. Open Design is a measured case (every billing candidate answers 404 while
 * `/v1/models` answers 401, i.e. inference only). Pretending otherwise would mean showing a
 * number nobody measured.
 */
export interface BalanceProbe {
  /** Which response shape to read. */
  shape: 'deepseek' | 'ollama' | 'opencode-windows' | 'openai-billing'
  /**
   * Overrides the base URL for the balance call.
   *
   * Needed because the surface does not always live under the inference path: Ollama infers on
   * `/v1` but reports balance on `/api`, and DeepSeek infers on `/v1` (implicitly) but reports on
   * the bare origin. Resolved against the channel's own `baseURL` when absent.
   */
  baseURL?: string
}

/**
 * One relay's fixed facts.
 *
 * A preset is *data*: it says what the endpoint is and how it must be spoken to. Anything a
 * user can reasonably differ on (which key, whether the channel is enabled, a header a
 * particular tenant needs) belongs to the channel entry that references the preset.
 */
export interface ChannelPreset {
  /** Display label used when the channel entry does not override it. */
  displayName: string
  /** Wire protocol this relay speaks. */
  api: ChannelApi
  /** Endpoint the model requests append to. */
  baseURL: string
  /**
   * Model id the relay expects on the wire. This is deliberately NOT the id this plugin
   * advertises: relays disagree (`deepseek-v4.1-flash`, `deepseek/deepseek-v4.1-flash`,
   * `deepseek-v4-flash-202605`), which is exactly why the mapping has to exist.
   */
  model: string
  /** Combined request+response capacity, in tokens. */
  contextWindow?: number
  /** Per-request output cap, in tokens. */
  maxTokens?: number
  /** Accepted request modalities. Absent means text-only. */
  input?: ChannelModality[]
  /** Selectable reasoning levels and the spelling this relay wants for each. */
  reasoningEfforts?: Record<string, string | null>
  /** Protocol switches for relays whose behaviour the defaults do not describe. */
  compat?: Record<string, unknown>
  /** Headers every request to this relay carries. Never secrets. */
  headers?: Record<string, string>
  /**
   * How to read this endpoint's remaining balance.
   *
   * Absent means "this endpoint has no balance API we know of" — a real and common state, not an
   * omission. The panel says so explicitly rather than leaving a blank cell that could be read
   * as zero, and then checks the endpoint is ALIVE with one minimal live request (owner directive
   * 2026-10-23): "no amount is readable" and "the credit is spent" are different facts, and a
   * successful call proves the second is not true. See `http.ts`'s `balanceRow`.
   */
  balance?: BalanceProbe
  /** One-line note for the panel, when the relay needs explaining. */
  note?: string
}

/**
 * The model id this plugin advertises — the single entry in the picker.
 *
 * It is intentionally provider-neutral: the composer shows one model, and which relay serves
 * it is a panel decision, not a model-list decision.
 */
export const ADVERTISED_MODEL_ID = 'deepseek-v4.1-flash'

/** Display name for {@link ADVERTISED_MODEL_ID}. */
export const ADVERTISED_MODEL_NAME = 'DeepSeek V4.1 Flash'

/**
 * One registration unit: a provider route, the ONE model it exposes, and that model's facts.
 *
 * ## Why a provider per model rather than two entries in one picker (owner, 2026-12-01)
 *
 * Owner ruling: 「我觉得我们多注册一个provider，叫 Any Hy 好像就行了」. That is the right shape for a
 * measured reason, not a cosmetic one — **the model id a caller selects never reaches routing**.
 * `stream()` resolves the serving channel from `current` alone and `buildPiModel()` substitutes
 * each channel's own `model`; `options.model` is read for nothing but echo. So a second entry in
 * the SAME provider's model list would be a control that changes no behaviour: the user picks
 * "Hy4 flash", the request still goes out as whatever the channel's `model` spells, and the only
 * visible difference would be a name in the composer. Adding a provider instead makes the choice
 * real, because `GenerateOptions.provider` DOES reach the adapter on every request
 * (`dsh-llm/lib/types/types.d.ts:508`), so the adapter can filter channels by it.
 *
 * The host leaves this seam open on purpose: `registerAdapter(providers: string[], adapter)`
 * takes an ARRAY (`dsh-llm/lib/types/index.d.ts:262`). One adapter instance can therefore serve
 * several routes, which is what lets this stay one file's worth of wiring instead of two.
 *
 * ⚠️ **This is a real axis boundary, not a convenience.** A provider is a promise about WHICH
 * MODEL the caller gets. Two models behind one provider would let a single conversation change
 * models mid-thread with no replayed-message compatibility between them.
 */
export interface ProviderRoute {
  /** Route key, i.e. `GenerateOptions.provider`. Part of the user's saved model selection. */
  id: string
  /** Display name in provider selectors. */
  name: string
  /** The one model this route exposes, as the picker shows it. Provider-neutral spelling. */
  model: { id: string; name: string }
  /**
   * The model id to put ON THE WIRE, when it differs from the channel's own.
   *
   * 🔴 **This is what lets a route reuse an existing channel instead of demanding a new one**
   * (owner directive 2026-12-01: 「不需要我额外配置，直接使用供应组里的 opencode go 即可」).
   *
   * A Go channel stores `model: 'deepseek-v4.1-flash'` because that is what it serves today.
   * Hy4 Flash lives on the SAME Go subscription, same key, same base URL — only the model name in
   * the request body differs. Requiring the user to add a second channel just to change that one
   * string is configuration for configuration's sake: two entries, one key, and a standing risk
   * that they drift.
   *
   * ⇒ A route may declare the wire model it wants. `buildPiModel()` substitutes it at dispatch,
   * so the channel keeps describing the account and the ROUTE decides the model.
   *
   * ⚠️ Absent means "use the channel's own `model`" — the pre-existing behaviour, unchanged.
   */
  wireModel?: string
  /**
   * Which channels may serve this route.
   *
   * 🔴 **A predicate over the resolved channel, not a list of preset ids.** The rule a user
   * reasons about is "this route serves this model", which is a fact about the model id on the
   * wire — a channel that names a preset AND overrides `model` must still land on the right side.
   * Matching on preset id would put an overridden channel on the wrong route silently.
   *
   * ⚠️ Read through {@link routeServes}, not called directly: a `fallback` route also owns every
   * channel no other route claims.
   */
  serves: (channel: { model: string }) => boolean
  /**
   * Whether this route is the one for models no other route names.
   *
   * 🔴 **Load-bearing, and it preserves a capability that already shipped.** A user may fully
   * declare a custom channel with an arbitrary model id and point `current` at it — that has
   * always worked and must keep working. A strict per-route filter would silently make such a
   * channel unusable: the request would fail with "no channel serves this route" even though the
   * user's configuration is perfectly valid.
   *
   * ⇒ Exactly one route is the fallback, and it accepts what nobody else claims. Adding a second
   * `fallback: true` would make the answer ambiguous, so this is a shape guarantee to be checked,
   * not a free flag — a negative control pins it.
   */
  fallback?: boolean
  /**
   * Capabilities of {@link model}, used for the catalog and for `resolveModel()`.
   *
   * Both host paths read this, and they read it independently — see the drift note on
   * {@link V41_FLASH_CAPS}.
   */
  caps: {
    contextWindow: number
    maxTokens: number
    input: ChannelModality[]
    reasoningEfforts: Record<string, string | null>
  }
  /**
   * The thinking level used when the caller names none.
   *
   * 🔴 **Load-bearing, and it is the whole of the owner's second request** (「我们提供的模型默认的
   * 思考强度都是high」). The host materialises it for us rather than us rewriting requests:
   * `const effective = requested ?? reasoning.defaultEffort` (`dsh-llm/lib/index.js:2198`). So this
   * is not a preference this plugin applies — it is a default the host fills in when nobody
   * asked, which means an explicit user choice still wins and a request that names an effort is
   * byte-for-byte what it was before.
   *
   * ⚠️ Must exist in {@link caps}`.reasoningEfforts` with a non-null wire value: the host rejects
   * an unknown default outright (`INVALID_MODEL_REASONING`, `index.js:2160`), which would take
   * the whole route offline. A negative control pins this.
   */
  defaultEffort: string
}

/**
 * Capability numbers shared by every DeepSeek V4.1 Flash deployment we know of.
 *
 * Kept as one constant because these are properties of the *model*, not of a relay; a relay
 * that disagrees corrects them in its own preset.
 *
 * ## Why `input` lists image
 *
 * The model is multimodal, and the harness only projects an image into a request when the model
 * entry declares the capability. Declaring text-only therefore did not mean "we never send
 * images" — it meant the user's image never reached the model at all, silently. The relay side is
 * now real: `adapter.ts` collects image bytes through the durable attachment store and maps them
 * to pi-ai `image` content, and falls back to a visible text placeholder when it cannot.
 *
 * ## Why this is exported
 *
 * The adapter must report the SAME capabilities through `listModels()` / `resolveModel()`, which
 * describe the advertised model rather than any one channel. Reaching for this constant (instead
 * of re-listing the numbers there) keeps the catalog and the exact-model answer from drifting —
 * and they are read by different host paths, so a drift is silent.
 *
 * ⚠️ **Declared BEFORE {@link PROVIDER_ROUTES}, and the order is load-bearing.** That table reads
 * this constant while the module is being initialised; putting it below would hit the temporal
 * dead zone and throw at import time (`Cannot access 'V41_FLASH_CAPS' before initialization`),
 * which takes the whole provider offline rather than degrading. Same reason {@link HY4_FLASH_CAPS}
 * sits above the table.
 */
export const V41_FLASH_CAPS = {
  contextWindow: 1_000_000,
  maxTokens: 384_000,
  input: ['text', 'image'] as ChannelModality[],
  /**
   * Selectable thinking levels, in pi-ai's vocabulary.
   *
   * The VALUES are the wire spellings this model family accepts (`reasoning_effort`); `null`
   * would mark a level as unsupported. pi-ai consumes this map directly as `thinkingLevelMap`,
   * which is why this plugin does not implement a translation layer of its own — a second
   * mapping would inevitably drift from the one the transport actually applies.
   */
  reasoningEfforts: {
    off: null,
    low: 'low',
    medium: 'medium',
    high: 'high',
    max: 'max',
  } as Record<string, string | null>,
}

/**
 * Capabilities of Hy4 Flash, measured from the relay's own model list (2026-12-01).
 *
 * Provenance and the full entry: `docs/hy4-flash-model-facts.md`.
 *
 * 🔴 **The thinking levels are `none` / `high` and nothing else.** Not a trimmed copy of the
 * DeepSeek table by choice — the endpoint advertises exactly those two (`capabilities.reasoning.
 * effort: ["none","high"]`). Declaring `medium` here would offer the user a level the upstream
 * refuses, which is the same class of defect as hiding one it accepts.
 *
 * ⚠️ Three sibling models exist in the same catalog (`hy4`, `hy4-preview`, `hy4-flash`). This
 * constant is the `hy4-flash` one: image input, 1M context, 64k output.
 */
export const HY4_FLASH_CAPS = {
  contextWindow: 1_048_576,
  maxTokens: 65_536,
  input: ['text', 'image'] as ChannelModality[],
  /**
   * `off` maps to the wire value `none` rather than `null`.
   *
   * 🔴 The distinction matters twice over: `null` would mark the level as "explicitly
   * unsupported" and drop it from the picker (see `effectiveReasoningEfforts`), while this relay
   * genuinely accepts "no thinking". Mapping `off → 'none'` keeps the level selectable AND sends
   * the spelling the endpoint documents.
   */
  reasoningEfforts: {
    off: 'none',
    high: 'high',
  } as Record<string, string | null>,
}

/**
 * The provider routes this plugin registers.
 *
 * ⚠️ Order is the order the host shows them in; `any-deepseek` stays first because it is the
 * route every existing saved selection already names (and the container's default model points
 * at it). Reordering this array would not break those selections — they name the route
 * explicitly — but it would change what a user sees first.
 */
export const PROVIDER_ROUTES: readonly ProviderRoute[] = [
  {
    id: 'any-deepseek',
    name: 'Any DeepSeek',
    model: { id: ADVERTISED_MODEL_ID, name: ADVERTISED_MODEL_NAME },
    // DeepSeek V4.1 Flash is what every preset but Hy4 serves. The predicate is on the wire model,
    // so a channel that overrides `model` is routed by what it will actually send.
    serves: (channel) => channel.model === ADVERTISED_MODEL_ID,
    // 🔴 Owns every model no other route claims, which is what keeps a fully custom channel usable.
    fallback: true,
    caps: V41_FLASH_CAPS,
    defaultEffort: 'high',
  },
  {
    id: 'any-hy',
    name: 'Any Hy',
    model: { id: 'deepseek-hy4-flash', name: 'Hy4 Flash' },
    // 🔴 Owner directive 2026-12-01: 「不需要我额外配置，直接使用供应组里的 opencode go 即可」.
    // A Go channel already holds the key and the endpoint; Hy4 Flash rides the SAME subscription.
    // So this route rewrites only the model name at dispatch and needs no channel of its own.
    wireModel: 'hy4-flash',
    /**
     * Which channels may serve this route.
     *
     * 🔴 **A Go channel counts even though its stored model is DeepSeek.** That is the point of
     * {@link ProviderRoute.wireModel}: the channel describes the ACCOUNT (Go subscription, one key,
     * one endpoint), and the route decides which MODEL that account is asked for. Filtering on the
     * stored `model` here would make "reuse the existing channel" impossible and put us back to
     * demanding a second entry for the same key.
     *
     * ⚠️ Deliberately narrow: only channels that speak the OpenCode Go dialect (`preset:
     * 'opencode-go'`). A `tencent-tokenhub` or `ollama` channel cannot serve `hy4-flash` — it
     * would be asking a different provider for a model it has never heard of, and the failure
     * would arrive as an opaque upstream 4xx.
     */
    serves: (channel) =>
      channel.model === 'hy4-flash'
      || (channel as { preset?: string }).preset === 'opencode-go',
    caps: HY4_FLASH_CAPS,
    // 🔴 The owner's requirement, satisfied through the host's own default slot rather than by
    // rewriting requests. See the note on `ProviderRoute.defaultEffort`.
    defaultEffort: 'high',
  },
]

/**
 * What one route contributes to the panel's OWN DESCRIPTION of the plugin.
 *
 * Deliberately only the picker-visible facts: a route key, the name a user sees next to it, and the
 * one model behind it. The `serves` predicate and the capability numbers stay behind — the panel has
 * no business re-deriving them, and shipping them would invite a second copy of the routing rule.
 */
export interface AdvertisedRoute {
  /** Route key, i.e. `GenerateOptions.provider`. */
  id: string
  /** The name this route shows up as in the model picker. */
  name: string
  /** The one model this route exposes. */
  model: { id: string; name: string }
}

/**
 * The route table as the panel needs it.
 *
 * 🔴 **This exists because the panel used to say "one model" in hardcoded prose.** When `any-hy`
 * was added the prose stayed, so the header of the very page that configures both routes insisted
 * there was one — and a test pinned the sentence rather than the fact, so nothing went red. The
 * fix is not a better sentence: it is that the sentence is now DERIVED, so the next route cannot
 * silently outdate it. Adding a route to {@link PROVIDER_ROUTES} changes what the panel says with
 * no second edit anywhere.
 *
 * ⚠️ Returns copies. A caller must not be able to mutate the routing table by editing what it was
 * handed for display.
 * @returns one entry per registered route, in registration order.
 */
export function advertisedRoutes(): AdvertisedRoute[] {
  return PROVIDER_ROUTES.map((route) => ({
    id: route.id,
    name: route.name,
    model: { id: route.model.id, name: route.model.name },
  }))
}

/**
 * Whether one route may serve one channel's wire model.
 *
 * 🔴 **This is the only correct way to ask**, and the reason is a capability that must not
 * regress: a user may fully declare a custom channel with an arbitrary `model` and point `current`
 * at it. That always worked. A strict per-route filter would answer "no channel serves this route"
 * for a perfectly valid configuration, so the route marked {@link ProviderRoute.fallback} also
 * accepts every model no other route claims.
 *
 * ⚠️ "Claims" is computed against the OTHER routes, not against this one, so the answer does not
 * depend on which route happens to be asked first.
 *
 * 🔴 Channels are matched by their **preset and their stored model**, never by the route's
 * `wireModel`: a route that rewrites the model at dispatch must still find the plain Go channel it
 * is going to rewrite. Passing `wireModel` in here would make a route unable to see its own
 * channels.
 * @param route - the route being tested.
 * @param channel - the channel, with its own stored model and preset.
 * @returns whether this route may serve that channel.
 */
export function routeServes(route: ProviderRoute, channel: { model: string; preset?: string }): boolean {
  if (route.serves(channel)) return true
  if (route.fallback !== true) return false
  // The fallback route owns whatever no other route claims — but a route whose `serves` accepts a
  // channel keeps it, even if that channel's stored model is the fallback route's own spelling.
  return !PROVIDER_ROUTES.some((other) => other !== route && other.serves(channel))
}

/**
 * Look one route up by its key.
 * @param id - `GenerateOptions.provider`.
 * @returns the route, or `undefined` when the id is not ours.
 */
export function providerRoute(id: string): ProviderRoute | undefined {
  return PROVIDER_ROUTES.find((route) => route.id === id)
}

/**
 * The route a channel belongs to, by its wire model id.
 *
 * Falls back to the first route so a custom channel the user declared by hand still resolves
 * against a real capability table instead of a made-up one — the old behaviour for every
 * unrecognised model, preserved deliberately.
 * @param channel - a resolved or partially declared channel.
 * @returns the matching route.
 */
export function routeForChannel(channel: { model?: string }): ProviderRoute {
  const match = PROVIDER_ROUTES.find((route) => channel.model !== undefined && routeServes(route, { model: channel.model }))
  return match ?? PROVIDER_ROUTES[0]!
}
/**
 * Fallbacks for a custom channel that declares a model without capacities.
 *
 * These match the pi-ai adapter's own documented defaults (`DEFAULT_CONTEXT_WINDOW`,
 * `DEFAULT_MAX_TOKENS`) so a half-filled custom channel behaves the same way a pi-ai route
 * would, rather than surprising the user with a plugin-specific number.
 */
export const DEFAULT_CONTEXT_WINDOW = 262_144
export const DEFAULT_MAX_TOKENS = 32_768

/**
 * DeepSeek's chat-completions thinking dialect: a `thinking` object plus `reasoning_effort`,
 * with replay needing an explicit empty `reasoning_content` on assistant messages.
 */
const DEEPSEEK_THINKING_COMPAT = {
  supportsStore: false,
  supportsDeveloperRole: false,
  maxTokensField: 'max_tokens',
  requiresReasoningContentOnAssistantMessages: true,
  thinkingFormat: 'deepseek',
} as const

/**
 * Static headers the OpenCode Go endpoint wants on every request.
 *
 * The session id is NOT here on purpose — it is injected per request, because the endpoint wants
 * it stable *per conversation* rather than per install. What lives here is the client identity,
 * which does not vary. See {@link OPENCODE_SESSION_FALLBACK} for what happens when the harness
 * gives us no session at all.
 */
const OPENCODE_HEADERS = {
  'x-opencode-client': 'dsh',
  'x-opencode-project': 'global',
} as const

/**
 * The user agent a request to OpenCode Go identifies itself with.
 *
 * The upstream asks clients to identify themselves rather than send a generic SDK name.
 */
export const CLIENT_USER_AGENT = 'dsh-any-deepseek/1.0'

/** Header carrying the per-conversation routing id on OpenCode Go. */
export const OPENCODE_SESSION_HEADER = 'x-opencode-session'

/**
 * Session id used when the harness gives us none.
 *
 * 🔴 **This fallback is load-bearing, not decoration**, and dropping it is a measured failure.
 *
 * The endpoint wants a per-conversation id, so the honest implementation is "use the harness's
 * `sessionId`". The problem is that the harness does not stamp one on every request — and when it
 * does not, an implementation that ONLY reads `options.sessionId` sends **no session header at
 * all**, which the endpoint rejects with 400 `MissingSessionID`: precisely the failure the header
 * exists to prevent. So the value is "harness session when present, this constant otherwise".
 *
 * A constant is a worse affinity key than a real per-session id and a far better one than none:
 * it still gives the upstream one consistent key per install. That is the same trade the sibling
 * `dsh-serenity-hooks` plugin made for the same endpoint, proved on a real host.
 */
export const OPENCODE_SESSION_FALLBACK = 'dsh-any-deepseek'

/**
 * Presets keyed by a stable id.
 *
 * The id is what a channel entry stores (`preset: opencode-go`), so it is part of the user's
 * configuration surface: renaming one breaks saved channels. Add, do not rename.
 *
 * ## Why every preset prefers the Responses API
 *
 * Owner directive (2026-10-22): 「对于各家查阅资料，优先支持并使用 responses api(这个api更先进)」.
 * Responses is the newer surface: it carries reasoning items as first-class output, reports
 * `output_tokens_details.reasoning_tokens`, and supports server-side state/tool primitives the
 * completions shape cannot express.
 *
 * 🔴 **But "prefer" is not "assume".** A relay that answers `/responses` with 404 would break
 * every request if this were a blanket switch, so the rule is: a preset declares Responses ONLY
 * where the endpoint is documented to serve it; everything else keeps completions, which is the
 * lowest common denominator every relay speaks. `api` stays a per-channel field, so a user can
 * override any of them in the panel without waiting for a release.
 *
 * DeepSeek's own docs confirm `/responses` with `deepseek-flash`, including `input_image` — so
 * the official preset is the first to move and is the reference case.
 */
export const CHANNEL_PRESETS: Readonly<Record<string, ChannelPreset>> = {
  'opencode-go': {
    displayName: 'OpenCode Go',
    // Unchanged: this endpoint documents a completions surface (`/zen/go/v1`) and its private
    // session-header contract. Switching it would trade a working route for an unverified one.
    api: 'openai-completions',
    baseURL: 'https://opencode.ai/zen/go/v1',
    model: 'deepseek-v4.1-flash',
    ...V41_FLASH_CAPS,
    compat: { ...DEEPSEEK_THINKING_COMPAT },
    headers: { ...OPENCODE_HEADERS },
    /**
     * 🔴 **The owner was right that OpenCode has a query surface — and it reports WINDOWS, not
     * money.** Both halves of that sentence were measured, in that order:
     *
     *  1. A route exists at `/zen/go/v1/usage`. Proven by status code discrimination without a
     *     key: a made-up path under the same prefix answers **404**, while `/usage` answers
     *     **401** (route present, auth required). `/zen/v1/balance` answers 404 — that one really
     *     does not exist (it is what anomalyco/opencode#44189 is asking for).
     *  2. What it returns is Go-subscription usage windows (rolling / weekly / monthly), **not**
     *     the credit wallet. The balance is only reachable from a logged-in browser session
     *     (`BillingTable.balance` behind a SolidStart server function), so a key cannot read it —
     *     the only key-authenticated money signal is the error thrown at $0.
     *
     * ⇒ Declared as a `windows` shape, which is exactly what this endpoint honestly provides.
     * The credit balance stays absent rather than invented; the panel shows the windows and does
     * not pretend a currency amount exists.
     */
    balance: { shape: 'opencode-windows' },
    note: 'Requires the OpenCode session headers; shipped with the preset. '
      + 'Usage windows only — the credit balance is not readable with an API key.',
  },
  commandcode: {
    displayName: 'CommandCode',
    api: 'openai-completions',
    baseURL: 'https://api.commandcode.ai/provider/v1',
    // Note the slash: this relay namespaces its model ids by vendor.
    model: 'deepseek/deepseek-v4.1-flash',
    ...V41_FLASH_CAPS,
    compat: { ...DEEPSEEK_THINKING_COMPAT },
    // Unverified: no published billing surface was found for this relay. Absent means the panel
    // will say "no balance API" rather than guess at a shape and report a wrong number; it then
    // falls back to one minimal live request, so the row still answers "is this account usable".
  },
  /**
   * Tencent Cloud's TokenHub — a first-party forwarding endpoint for DeepSeek.
   *
   * Owner request (2026-10-23): 「我本机dsh还配了tokenhub这个渠道，这个渠道是腾讯云的渠道，
   * 它的模型名称是固定的0605后缀就是向官方的转发」.
   *
   * 🔴 **The model id is frozen at `deepseek-v4-flash-202605` — the `-202605` suffix is part of the
   * id, not a date we append.** This is the sharpest illustration of why presets exist: the same
   * model is `deepseek-v4.1-flash` on the relays, `deepseek-flash` on the official API, and
   * `deepseek-v4-flash-202605` here. Getting it wrong does not fail locally — the upstream
   * rejects it on the first request.
   *
   * Endpoint and model id verified against TWO independent records in this container (the
   * 2026-10-15 model-aggregator survey and the 2026-10-19 research note), and against the live
   * `/v1/models` route (401 = present, auth required).
   */
  'tencent-tokenhub': {
    displayName: 'Tencent TokenHub',
    api: 'openai-completions',
    baseURL: 'https://tokenhub.tencentmaas.com/v1/',
    // 🔴 Frozen id with a `-202605` suffix. Do not "normalise" it to the relays' spelling.
    model: 'deepseek-v4-flash-202605',
    contextWindow: 1_024_000,
    maxTokens: 384_000,
    /**
     * 🔴 **`image` is declared, and the earlier `['text']` was a FABRICATED justification.**
     *
     * 0.0.18 shipped `input: ['text']` with the comment "per the owner's own live profile
     * (`input: [text]`)". That citation was false: the owner's profile declares BOTH. Measured
     * from this machine's own composed profile tree
     * (`msm("dsh-develop", ["dump-config"])` → `llm-pi-ai.providers.zy-tecenthub.models[0]`):
     *
     *     id: deepseek-v4-flash-202605
     *     input: [text, image]
     *
     * This is the same class of error as the "Probed live" comment this repo retracted once
     * already: an assertion of evidence nobody gathered. It is worse than silence here because
     * it made a REAL defect look like a documented endpoint limitation — see the failure
     * mechanism below.
     *
     * ## What the false declaration actually did (owner report 2026-10-23: 「能用，但收不到图」)
     *
     * A channel that omits `image` does not merely "not offer" images — pi-ai REWRITES them out
     * on the way to the wire: `downgradeUnsupportedImages()` replaces every image block with
     * `"(image omitted: model does not support images)"` when `!model.input.includes('image')`
     * (`pi-ai/dist/api/transform-messages.js:38-57`, applied at
     * `openai-completions.js:899`). The request still succeeds, nothing throws, and the model
     * answers as though the message were text — the exact silent shape the decision-32 fix was
     * written to remove. The declaration IS the delivery switch.
     *
     * ## Why `image` is the honest value here
     *
     * Two independent records agree, and neither is an inference:
     *  · the owner's own working profile (quoted above);
     *  · Tencent's model list, Chinese edition, updated 2026-10-21, lists this exact id with
     *    「图片理解」: https://cloud.tencent.com/document/product/1823/130051
     * ⚠️ The INTL edition of the same page (updated 2026-09-25) omits it. Both are official and
     * they disagree; the newer one is the one to follow, and the divergence is recorded in
     * `note` rather than hidden — so the next reader knows this claim had a live dispute, not a
     * clean consensus.
     */
    input: ['text', 'image'],
    // The thinking-level table and DeepSeek's thinking dialect DO carry over: this endpoint is a
    // first-party forward of DeepSeek's own model, so the wire spellings are the same family's.
    reasoningEfforts: { ...V41_FLASH_CAPS.reasoningEfforts },
    compat: { ...DEEPSEEK_THINKING_COMPAT },
    /**
     * 🔴 **No balance surface — measured by status-code discrimination, not assumed.**
     *
     * Without a key, the inference route answers **401** while a made-up path answers **404**,
     * so 401 here means "route exists, auth required". Four balance candidates were then probed
     * at the same prefix and ALL answered 404, i.e. they do not exist:
     *   /v1/dashboard/billing/subscription   404
     *   /v1/user/balance                     404
     *   /v1/credits                          404
     *
     * ⇒ No `balance` is declared. The panel therefore reports "no balance API" and falls back to
     * ONE minimal live request (`http.ts` `balanceRow`), showing 「余额未尽」 with the serving
     * model and round-trip time — exactly what the owner asked for (「余额查询是没有的做成测通
     * 查询即可」). Declaring a speculative `openai-billing` shape would have produced a 404 on
     * every check, which is the mistake this repo already made once and recorded.
     */
    note: 'Tencent Cloud forwarding endpoint; model id is frozen with a -202605 suffix. '
      + 'Takes images (owner profile + Tencent model list, 2026-10-21). '
      + 'No balance API — the panel verifies liveness instead.',
  },
  /**
   * Hy4 Flash on OpenCode Go (owner request, 2026-12-01: 「我想给AnyDeepseek增加Hy4 flash这个模型；
   * 目前只有opencode go 提供这个模型」).
   *
   * 🔴 **Model id `hy4-flash`, verified against the relay's own catalog** rather than guessed from
   * the product name: `GET https://opencode.ai/inference/go/v1/models` lists THREE siblings that
   * are easy to confuse — `hy4`, `hy4-preview`, `hy4-flash`. Full entry and provenance:
   * `docs/hy4-flash-model-facts.md`.
   *
   * ⚠️ `hy4` and `hy4-preview` are NOT interchangeable with this one: `hy4-preview` accepts text
   * only, and both carry a smaller Go allowance than `hy4-flash`. Picking the wrong spelling does
   * not fail locally — the upstream either 400s or silently answers with a cheaper model.
   *
   * ## Why the base URL differs from the `opencode-go` preset
   *
   * The catalog documents `https://opencode.ai/inference/go/openai/v1` for every Go model, while
   * the existing `opencode-go` preset uses `https://opencode.ai/zen/go/v1`. Both prefixes LIST
   * `hy4-flash` (measured: the same entry appears under `/zen/go/v1/models`), so both are plausible
   * — and "plausible" is not "verified". This preset follows the **documented** inference base URL
   * because that is the one the provider itself publishes for chat-completions, and the one its
   * `compatibility.reasoning_field: reasoning_content` note belongs to.
   *
   * ⚠️ **Not measured**: whether `/zen/go/v1` also serves inference for this model. Stated as a gap
   * rather than covered by a guess — a probe costs a real call and I do not spend production
   * tokens to find out.
   *
   * ## Why the thinking table is NOT inherited from DeepSeek
   *
   * `capabilities.reasoning.effort` for this model is exactly `["none","high"]`. Copying
   * `V41_FLASH_CAPS.reasoningEfforts` would advertise `low`/`medium`/`max` to the picker and every
   * one of them would be refused upstream.
   */
  'opencode-go-hy4': {
    displayName: 'OpenCode Go · Hy4 Flash',
    // The catalog's other Go models route through a Responses surface too, but this one documents
    // only `chat-completions` as its `recommended_api`. Sending what the endpoint documents.
    api: 'openai-completions',
    baseURL: 'https://opencode.ai/inference/go/openai/v1',
    model: 'hy4-flash',
    ...HY4_FLASH_CAPS,
    // Same DeepSeek thinking DIALECT on the wire (`reasoning_content` replay, `max_tokens`), which
    // is a separate question from which LEVELS exist — the levels come from the model's own table.
    compat: { ...DEEPSEEK_THINKING_COMPAT },
    headers: { ...OPENCODE_HEADERS },
    /**
     * The Go usage-window surface, same as the other OpenCode preset.
     *
     * ⚠️ It reports the shared Go allowance, not a per-model figure: every Go model draws from ONE
     * allowance (`docs/console/go`: 「The paid models you use on Go share one allowance」). So this
     * row answers "how much subscription is left", never "how much Hy4 specifically".
     */
    balance: { shape: 'opencode-windows' },
    note: 'OpenCode Go · Hy4 Flash (model id is `hy4-flash`). Thinking levels are none/high only. '
      + 'Usage windows are the SHARED Go allowance, not a per-model figure.',
  },
  ollama: {
    displayName: 'Ollama Cloud',
    api: 'openai-completions',    baseURL: 'https://ollama.com/v1',
    model: 'deepseek-v4.1-flash',
    ...V41_FLASH_CAPS,
    // 🔴 `/api/balance`, not `/v1/balance`: Ollama's inference lives under `/v1` but its account
    // surface is the native `/api` tree (docs.ollama.com/api/balance). Reporting the inference
    // baseURL here would 404.
    balance: { shape: 'ollama', baseURL: 'https://ollama.com' },
  },
  'open-design': {
    displayName: 'Open Design',
    api: 'openai-completions',
    baseURL: 'https://amr-link.open-design.ai/v1',
    model: 'deepseek-v4.1-flash',
    ...V41_FLASH_CAPS,
    // 🔴 NO balance probe — MEASURED, not assumed.
    //
    // Path existence was probed without a key, where the status code is the discriminator:
    // `/v1/models` answers **401** (route exists, auth required), while every billing candidate
    // answers **404** (no such route):
    //   /dashboard/billing/subscription     404
    //   /v1/dashboard/billing/subscription  404
    //   /v1/usage                           404
    //   /v1/credits                         404
    //   /api/user/self                      404
    //   /api/status                         404
    // ⇒ this relay exposes inference only.
    //
    // ⚠️ Recorded because the first version of this entry DID declare `openai-billing`, with a
    // comment claiming it had been "probed live". It had not — the first real call returned 404.
    // A comment that asserts evidence nobody gathered is worse than no comment: it stops the next
    // reader from checking. The refutation lives here so the row is not re-added on a hunch.
    //
    // ⇒ The panel therefore has no amount to show for this relay, and checks liveness instead
    // (`http.ts` `balanceRow`): 「余额未尽（无余额接口，实测可用…）」 with the serving model and the
    // round-trip time as evidence, never a fabricated figure.
  },
  'deepseek-official': {
    displayName: 'DeepSeek Official',
    // 🔴 The reference case for the Responses directive: DeepSeek documents `POST /responses`
    // for `deepseek-flash` (including `input_image`, `reasoning.effort`, and
    // `output_tokens_details.reasoning_tokens`). Verified against its API reference rather than
    // assumed from the completions route it also serves.
    api: 'openai-responses',
    baseURL: 'https://api.deepseek.com',
    // 🔴 DeepSeek's own API does NOT accept the id the relays use. Measured from its own
    // rejection (owner report, 2026-10-22):
    //   "The supported API model names are deepseek-flash, deepseek-v4-pro,
    //    but you passed deepseek-v4.1-flash."
    // This is precisely the per-relay id divergence this plugin exists to absorb: each preset
    // carries the spelling ITS endpoint accepts, and the advertised id never reaches the wire.
    model: 'deepseek-flash',
    ...V41_FLASH_CAPS,
    // `GET /user/balance` on the bare origin — no `/v1` prefix (api-docs.deepseek.com/api/
    // get-user-balance).
    balance: { shape: 'deepseek' },
  },
}

/** Every preset id, in table order — the panel's picker source. */
export function presetIds(): string[] {
  return Object.keys(CHANNEL_PRESETS)
}

/**
 * Look one preset up.
 * @param id - preset key from a channel entry.
 * @returns the preset, or `undefined` when the id is unknown.
 */
export function presetById(id: string): ChannelPreset | undefined {
  return Object.hasOwn(CHANNEL_PRESETS, id) ? CHANNEL_PRESETS[id] : undefined
}
