/**
 * @file spa plugin — type definitions skeleton.
 * @see README.md
 */

import type { Log } from "@moku-labs/common";
import type { EmitFn as EmitFunction } from "@moku-labs/core";
import type { Api as HeadApi } from "../head/types";
import type { RouterApi, ScrollMode, TransitionMode } from "../router/types";
import type { Prefetcher } from "./prefetch";

export type { ScrollMode, TransitionMode } from "../router/types";

/**
 * When the spa preloads a linked page's HTML before the tap (`spa.prefetch`):
 * - `false` — never; the page is fetched on click, as without the option;
 * - `"intent"` — on `pointerdown` / `touchstart` at once, or after 65 ms of mouse hover;
 * - `"visible"` — as `"intent"`, plus every link that enters the viewport, drained in idle
 *   time with at most 2 preloads in flight.
 *
 * @example
 * createApp({ pluginConfigs: { spa: { prefetch: "visible" } } });
 */
export type PrefetchMode = false | "intent" | "visible";

/** Per-navigation options for the programmatic navigators (`ctx.navigate` / `app.spa.navigate`). */
export interface NavigateOptions {
  /** Override the scroll behaviour for this single navigation (else the route/app default). */
  scroll?: ScrollMode;
  /**
   * Replace the current history entry instead of adding one (`history.replaceState`), so Back
   * skips the page navigated from; e.g. the same page in another language.
   */
  replace?: boolean;
}

/** Payload map for the events `spa` emits, used to type the kernel's `emit` closure. */
export type SpaEvents = {
  /** A navigation has been intercepted and is starting. */
  "spa:navigate": { from: string; to: string };
  /** The swap completed and the new URL is active. */
  "spa:navigated": { url: string };
  /** `updateUrl` moved the address within the current route, with no navigation. */
  "spa:url": { url: string };
  /** A island instance attached to an element. */
  "spa:island-mount": { name: string; el: Element };
  /** A island instance detached from an element. */
  "spa:island-unmount": { name: string; el: Element };
};

/** Strictly-typed emit closure for the spa events (kernel overload form). */
export type SpaEmitFunction = EmitFunction<SpaEvents>;

/**
 * Structural extraction of a plugin instance's public API from its `_phantom`
 * carrier (mirrors the kernel's non-exported `ExtractPluginApi`).
 *
 * @example
 * type RApi = ExtractApi<typeof routerPlugin>;
 */
export type ExtractApi<PluginCandidate> = PluginCandidate extends {
  readonly _phantom: { readonly api: infer PluginApi };
}
  ? PluginApi
  : never;

/** Generic `require` closure: resolves a registered plugin instance to its typed public API. */
export type SpaRequire = <
  PluginCandidate extends {
    readonly name: string;
    readonly spec: unknown;
    readonly _phantom: {
      readonly config: unknown;
      readonly state: unknown;
      readonly api: unknown;
      readonly events: Record<string, unknown>;
    };
  }
>(
  plugin: PluginCandidate
) => ExtractApi<PluginCandidate>;

/**
 * The plugin-context slice the spa wiring consumes in `onInit`/`onStart`:
 * mutable `state`, resolved `config`, `require`/`emit`/`log`. Structurally
 * assignable from the framework's generic execution context.
 */
export interface SpaContext {
  /** Mutable spa state (all kernel data lives here). */
  state: SpaState;
  /** Resolved, frozen spa config. */
  readonly config: Readonly<SpaConfig>;
  /** Resolve a registered plugin instance to its public API. */
  require: SpaRequire;
  /**
   * Whether a plugin is registered (by name). Used to detect the OPTIONAL `data`
   * plugin at init — `spa` enables client DATA navigation only when `has("data")`.
   */
  has: (name: string) => boolean;
  /** Emit a spa lifecycle event (notification-only). */
  emit: SpaEmitFunction;
  /** Structured logger (core `log` API). */
  readonly log: Log.LogApi;
}

/** Configuration for the SPA runtime plugin. All fields optional; defaults applied in onInit. */
export type SpaConfig = {
  /**
   * CSS selector for the page region swapped on navigation. Defaults to
   * `"main > section"`.
   */
  swapSelector?: string;
  /**
   * The app-wide default View-Transition behaviour for navigations. Accepts a
   * boolean (legacy: `true` → `"crossfade"`, `false` → `"none"`) OR a named
   * {@link TransitionMode} (`"none" | "crossfade" | "slide" | "morph"`). A route's
   * `.transition()` overrides this per-route. Falls back to an instant swap when the
   * View Transitions API is unsupported or under `prefers-reduced-motion`. Defaults
   * to `false` (`"none"`).
   */
  viewTransitions?: boolean | TransitionMode;
  /**
   * The app-wide default scroll behaviour for forward navigations: `"top"` (reset to
   * the top, the default) or `"preserve"` (keep the current scroll). A route's
   * `.scroll()` overrides this per-route. Traverse (back/forward) always restores its
   * saved position regardless. Defaults to `"top"`.
   */
  scrollRestoration?: ScrollMode;
  /**
   * Show the in-house top progress bar during navigation. Defaults to `true`.
   */
  progressBar?: boolean;
  /**
   * Islands to auto-register at init (in addition to runtime `register`).
   * Defaults to an empty array.
   */
  islands?: IslandDef[];
  /**
   * Preload a linked page's HTML before the tap, so the swap does not wait for the network.
   * A preload is used once, lives 30 s, and is skipped with save-data on, on a 2G connection,
   * and for a route the client DATA path renders. Defaults to `false` (fetch on click only).
   */
  prefetch?: PrefetchMode;
};

/** Resolved SPA config after defaults are applied. */
export interface ResolvedSpaConfig {
  /** CSS selector for the swapped page region. */
  swapSelector: string;
  /** Whether View Transitions are enabled at all (false ⇒ always instant swap). */
  viewTransitions: boolean;
  /** The app-wide default transition mode applied when a route declares none. */
  defaultTransition: TransitionMode;
  /** The app-wide default scroll behaviour applied when a route declares none. */
  scrollRestoration: ScrollMode;
  /** Whether the progress bar is enabled. */
  progressBar: boolean;
  /** Pre-registered islands. */
  islands: IslandDef[];
  /** The validated preload mode (`false` ⇒ no preload listeners at all). */
  prefetch: PrefetchMode;
}

/**
 * What a island's `render` may return:
 * - a Preact `VNode` — committed into the host through the lazy Preact gate (`commitVNode`);
 * - a `Node` — replaces the host's children;
 * - a `string` — set as the host's `innerHTML`;
 * - `null` — render NOTHING but stay mountable: the host's Preact tree is unmounted via
 *   `render(null, host)` (NOT `innerHTML = ""`), so a later non-empty render re-commits
 *   cleanly. This is the correct "empty" for a persistent render-island (e.g. a closed
 *   overlay panel) — returning `""` instead corrupts Preact's retained vdom and the panel
 *   never re-opens;
 * - `void`/`undefined` — the render mutated the DOM itself (DOM-only islands → no Preact loaded).
 */
// biome-ignore lint/suspicious/noConfusingVoidType: a render may legitimately return nothing (DOM-only islands)
export type RenderResult = AnyVNode | Node | string | null | void;

/**
 * A Preact `VNode` of ANY props shape. A render returns `h(Component, props)`, i.e. a
 * `VNode<SomeProps>`; the props generic is invariant under `exactOptionalPropertyTypes`,
 * so the only supertype that accepts every concrete `VNode<P>` is `VNode<any>`.
 */

/**
 *
 */
export type AnyVNode = import("preact").VNode<any>;

/**
 * Factory that builds a island's typed per-instance state (mirrors a plugin's
 * `createState`). Called ONCE at mount; the returned object is stored on the
 * {@link IslandInstance} and exposed read-only as `ctx.state`.
 *
 * @param ctx - The island context for this instance (state is not yet set).
 * @returns The initial per-instance state.
 * @example
 * state: (ctx): BoardState => ({ boardId: ctx.params.id ?? "", cards: [] })
 */
export type IslandStateFactory<S extends object> = (ctx: IslandContext<S>) => S;

/**
 * Pure render of `(state, ctx)` → {@link RenderResult}. Called after mount-state-init
 * and again (microtask-batched) after every `ctx.set`. Must be free of side effects
 * beyond producing its result.
 *
 * @param state - The current per-instance state (read-only).
 * @param ctx - The island context for this instance.
 * @returns The render result to commit into the host.
 * @example
 * render: (state) => h(BoardView, { snapshot: state.snapshot })
 */
export type IslandRender<S extends object> = (
  state: Readonly<S>,
  ctx: IslandContext<S>
) => RenderResult;

/**
 * A delegated DOM event handler. `target` is the element matched by the key's selector
 * (already resolved via `closest` — no `instanceof`/`closest` ceremony in the body).
 *
 * Typed `void` for ergonomics (the void-return rule accepts async handlers returning
 * `Promise<void>` too); the kernel ignores any returned value.
 *
 * @param ctx - The island context (carries the live per-instance `state`).
 * @param event - The raw DOM event.
 * @param target - The element matched by the selector (the host when no selector).
 * @returns void (a returned promise is ignored by the kernel).
 * @example
 * (ctx, event, button) => { event.preventDefault(); ctx.set({ open: true }); }
 */
export type IslandEventHandler<S extends object> = (
  ctx: IslandContext<S>,
  event: Event,
  target: Element
) => void;

/**
 * Declarative delegated event map. Each key is `"<type> <selector>"` (the selector is
 * optional → a host-level listener). ONE real listener per event TYPE is attached to
 * the host; dispatch walks `event.target.closest(selector)` within the host. All
 * listeners are auto-removed on destroy.
 *
 * @example
 * events: {
 *   "click [data-action='delete']": (ctx, _e, btn) => ctx.set(removeCard(ctx.state, btn)),
 *   "submit [data-add]": (ctx, e) => { e.preventDefault(); add(ctx); }
 * }
 */
export type IslandEvents<S extends object> = Record<string, IslandEventHandler<S>>;

/**
 * Context handed to every island lifecycle hook, render, and event handler — the
 * bound element + page data, plus the matched route's `params`/`meta`/`locale` and a
 * link builder, so an island can read its route context (e.g. a `card` route's
 * `ctx.meta.focus` + `ctx.params.id`) directly, without the page bridging it through
 * `data-*` attributes.
 *
 * Generic over the per-instance state `S` (default `undefined` so every existing
 * hooks-only island still type-checks). The additive members (`state`/`set`/`flush`/
 * `cleanup`/`island`) are ALWAYS-PRESENT functions — never optional keys — so they
 * never trip `exactOptionalPropertyTypes`.
 */
export interface IslandContext<S = undefined> {
  /** The element the island instance is bound to. */
  el: Element;
  /** Page data extracted from the `script#__DATA__` payload. */
  data: PageData;
  /** Resolved path params of the route matched for the current URL (empty if unmatched). */
  readonly params: Record<string, string | undefined>;
  /** The matched route's `.meta()` bag (empty if unmatched). */
  readonly meta: Record<string, unknown>;
  /** Active locale for the current route (empty string if unknown). */
  readonly locale: string;
  /** Build a link to a named route by pattern substitution (same output as `app.router.toUrl`). */
  readonly url: (name: string, params?: Record<string, string>) => string;
  /**
   * Programmatically navigate the SPA to an internal path (same swap pipeline as a
   * link click; no-op without a DOM). Build `path` from the route map's `urls`/`ctx.url`,
   * never a literal. Pass `{ scroll: "preserve" }` to keep the current scroll for this nav.
   *
   * An ALWAYS-PRESENT member (like `set`/`flush`/`cleanup`) so every island can navigate
   * without an `app` handle — no synthesized anchor click.
   *
   * @param path - The internal destination path (e.g. `ctx.url("board", { id })`).
   * @param options - Optional per-navigation overrides (e.g. `{ scroll: "preserve" }`).
   * @returns void
   * @example
   * ctx.navigate(ctx.url("issue", { id, issueId }));
   */
  readonly navigate: (path: string, options?: NavigateOptions) => void;
  /**
   * Move the address to another path of the SAME route, with no navigation: no fetch, no
   * swap, no `onNavStart`/`onNavEnd`. For an island that already shows the page (a player
   * on its next episode). `ctx.params` follows the new path. Throws for another route.
   *
   * @param path - A path of the current route (e.g. `ctx.url("watch", { id, ep })`).
   * @returns void
   * @example
   * ctx.updateUrl(ctx.url("watch", { id, ep: "2" }));
   */
  readonly updateUrl: (path: string) => void;
  /** The live per-instance state (the object returned by `spec.state`). `undefined` for legacy hooks-only islands. */
  readonly state: S;
  /**
   * Merge a patch into the per-instance state, then schedule ONE batched render.
   * Accepts a partial object or an updater `(prev) => partial`. A no-op for legacy
   * islands with no `state`/`render`.
   *
   * @param patch - A partial state object, or an updater returning one.
   * @returns void
   * @example
   * ctx.set({ open: true });
   * ctx.set(prev => ({ count: prev.count + 1 }));
   */
  set(patch: Partial<S> | ((prev: Readonly<S>) => Partial<S>)): void;
  /**
   * Force a synchronous render now (drains any pending scheduled render). Rarely
   * needed in app code — `ctx.set` already schedules one; mainly a test seam.
   *
   * @returns void
   * @example
   * ctx.flush();
   */
  flush(): void;
  /**
   * Register a disposer run on `onDestroy` (subscriptions, timers, manual/global
   * listeners the declarative `events` map cannot cover). Disposers run LIFO.
   *
   * @param dispose - The teardown function.
   * @returns void
   * @example
   * ctx.cleanup(onPatch(p => applyPatch(ctx, p)));
   */
  cleanup(dispose: () => void): void;
  /**
   * Resolve another island's registered `api` by name. Returns `undefined` when no
   * provider is registered (optional-dependency semantics, mirroring `ctx.has`).
   *
   * @param name - The provider island's island name.
   * @returns The provider's api, or `undefined`.
   * @example
   * ctx.island<LightboxApi>("lightbox")?.open(slides, index);
   */
  island<T = unknown>(name: string): T | undefined;
  /**
   * Resolve any plugin registered in the app to its typed public API, by instance: the same
   * call a plugin makes in its own hooks (`ctx.require(plugin)`). Not limited to the `depends`
   * of `spa`. Throws the core "not registered" error for a plugin the app does not have.
   * Available in every hook, `state`, `render`, `api` and `events` handler (they share this ctx).
   * Islands mount after `spa` init, so a real app never hits the before-init error; a headless
   * ctx built without the plugin throws one naming the plugin (`mountIsland` takes stubs in
   * `options.plugins`).
   *
   * @param plugin - The plugin instance to resolve (e.g. `replicantPlugin`).
   * @returns The public API of the plugin, typed by the plugin.
   * @example
   * onMount: ctx => {
   *   const replicant = ctx.require(replicantPlugin); // typed ReplicantApi
   *   ctx.el.textContent = String(replicant.state().coins);
   * }
   */
  require<PluginCandidate extends Parameters<SpaRequire>[0]>(
    plugin: PluginCandidate
  ): ExtractApi<PluginCandidate>;
}

/** Lifecycle hooks a island may implement. Generic over the per-instance state `S`. */
export interface IslandHooks<S = undefined> {
  /**
   * Called once when the instance is created (before DOM attach).
   *
   * @param ctx - The island context for this instance.
   * @returns void
   * @example
   * onCreate({ el }) { el.dataset.ready = "1"; }
   */
  onCreate?(ctx: IslandContext<S>): void;
  /**
   * Called after the instance is attached to its element.
   *
   * @param ctx - The island context for this instance.
   * @returns void
   * @example
   * onMount({ el }) { el.textContent = "0"; }
   * @example
   * async onMount(ctx) { ctx.set({ items: await load() }); } // async is allowed; the harness awaits it via settle()
   */
  onMount?(ctx: IslandContext<S>): void;
  /**
   * Called when a navigation begins while this instance is mounted.
   *
   * @param ctx - The island context for this instance.
   * @returns void
   * @example
   * onNavStart({ el }) { el.dataset.loading = ""; }
   */
  onNavStart?(ctx: IslandContext<S>): void;
  /**
   * Called when a navigation completes while this instance is mounted.
   *
   * @param ctx - The island context for this instance.
   * @returns void
   * @example
   * onNavEnd({ el }) { delete el.dataset.loading; }
   */
  onNavEnd?(ctx: IslandContext<S>): void;
  /**
   * Called before the instance is detached from its element.
   *
   * @param ctx - The island context for this instance.
   * @returns void
   * @example
   * onUnMount({ el }) { el.replaceChildren(); }
   */
  onUnMount?(ctx: IslandContext<S>): void;
  /**
   * Called once when the instance is destroyed (after detach).
   *
   * @param ctx - The island context for this instance.
   * @returns void
   * @example
   * onDestroy({ el }) { delete el.dataset.ready; }
   */
  onDestroy?(ctx: IslandContext<S>): void;
}

/** Allowed hook names — single source of truth for fail-fast validation. */
export const ISLAND_HOOK_NAMES = [
  "onCreate",
  "onMount",
  "onNavStart",
  "onNavEnd",
  "onUnMount",
  "onDestroy"
] as const;

/**
 * The plugin-mirror authoring form for {@link createIsland}: typed per-instance
 * `state`, `render`, declarative `events`, and a cross-island `api` on top of the
 * lifecycle hooks. All keys optional + additive; the presence of any spec-only key
 * (`state`/`render`/`events`/`api`) selects the spec overload of `createIsland`.
 *
 * @example
 * createIsland<{ boards: Board[] }>("board-list", {
 *   state: () => ({ boards: [] }),
 *   async onMount(ctx) { ctx.set({ boards: await ctx.island<Api>("api")!.list() }); },
 *   render: (s) => h(BoardList, { boards: s.boards }),
 *   events: { "submit [data-create]": (ctx, e) => { e.preventDefault(); create(ctx); } }
 * });
 */
export interface IslandSpec<S extends object = object, A = unknown> extends IslandHooks<S> {
  /** Build typed per-instance state at mount (stored on the instance, not a module WeakMap). */
  state?: IslandStateFactory<S>;
  /** Pure render re-invoked (microtask-batched) on every `ctx.set`. */
  render?: IslandRender<S>;
  /** Declarative delegated DOM events with auto-teardown. */
  events?: IslandEvents<S>;
  /** Public api factory — registered under the island name; reached via `app.spa.island(name)`. */
  api?: (ctx: IslandContext<S>) => A;
}

/**
 * The spec extras carried on a {@link IslandDef}, type-erased to `object` state
 * (authors keep full `S` inference at the `createIsland` call site; the registry
 * stores the runtime-only erased form). Absent for legacy `(name, hooks)` defs.
 */
export interface IslandSpecExtras {
  /** Per-instance state factory. */
  state?: IslandStateFactory<object>;
  /** Render called on mount + after every `ctx.set`. */
  render?: IslandRender<object>;
  /** Declarative delegated events. */
  events?: IslandEvents<object>;
  /** Public api factory registered under the island name. */
  api?: (ctx: IslandContext<object>) => unknown;
}

/** A registered island definition (an opaque token; author inference lives on `createIsland`). */
// eslint-disable-next-line unicorn/prevent-abbreviations -- `IslandDef` is the canonical public type name per spec
export interface IslandDef {
  /** Unique island name (matched against `data-island`). */
  name: string;
  /** Lifecycle hooks (the subset shared with the legacy form). */
  hooks: IslandHooks<object>;
  /** Plugin-mirror extras (state/render/events/api). Absent for legacy `(name, hooks)` defs. */
  spec?: IslandSpecExtras;
}

/** The matched-route slice carried on a live instance (params/meta/locale + link builder). */
export type IslandRouteSlice = Pick<IslandContext, "params" | "meta" | "locale" | "url">;

/** A live, mounted island instance. */
export interface IslandInstance {
  /** The definition this instance was created from. */
  def: IslandDef;
  /** The element this instance is bound to. */
  el: Element;
  /**
   * True if the element is OUTSIDE the swap area — persists across navigations
   * and receives onNavStart/onNavEnd (never onUnMount on nav). False =
   * page-specific: full unmount/destroy on every navigation.
   */
  persistent: boolean;
  /** The single per-instance context reused by every hook, event handler, and render. */
  ctx: IslandContext<object>;
  /** Live per-instance state (the object returned by `spec.state`), or undefined for hooks-only islands. */
  state: object | undefined;
  /** This instance's public api (the object returned by `spec.api`), or undefined when none declared. */
  api: unknown;
  /** Current matched-route slice (updated on navigation; read by `ctx.params/meta/locale/url`). */
  route: IslandRouteSlice;
  /** Current page data payload (updated on navigation; read by `ctx.data`). */
  data: PageData;
  /** Disposers from `ctx.cleanup` + the declarative `events` listeners — run LIFO on destroy. */
  cleanups: Array<() => void>;
  /** Synchronously drain a pending render (the `ctx.flush` implementation). */
  flush: () => void;
  /** True while a render is queued for the next microtask — coalesces multiple `set` calls. */
  renderScheduled: boolean;
  /** Re-entrancy depth guard for the render scheduler (a render that calls `ctx.set`). */
  renderDepth: number;
  /** onMount's returned promise (+ render-module load) — awaited by the test harness's `settle()`. */
  mountPromise: Promise<void> | undefined;
}

/** Page data payload parsed from the inline `script#__DATA__` element. */
export type PageData = Record<string, unknown>;

/**
 * The OPTIONAL `data` provider reader the kernel uses for client DATA navigation —
 * a structural slice of the `data` plugin's API (fetch the persisted JSON for a
 * page path). Captured at init via `ctx.has("data")`/`ctx.require` so `spa` never
 * imports the `data` plugin or its types.
 */
export type SpaDataReader = (path: string) => Promise<unknown | null>;

/** Resolved dependency APIs the kernel reuses (router match/mode, head compose, optional data). */
export interface SpaKernelDeps {
  /** Router plugin API — used for client-side route matching (`match`) + the resolved `mode`. */
  router: RouterApi;
  /** Head plugin API — `render` composes the head on the DATA path's client head-sync. */
  head: HeadApi;
  /**
   * The OPTIONAL `data` reader. Present only when the `data` plugin is composed.
   * When present (and `router.mode() !== "ssg"`), navigation first tries the client
   * DATA path (match → `dataAt(path)` → `route.render`); otherwise
   * it always uses HTML-over-fetch.
   */
  dataAt?: SpaDataReader;
}

/** The single shared SPA kernel — pure factory over state/config/emit/deps. */
export interface SpaKernel {
  /**
   * Validate config, register config.islands, seed currentUrl.
   *
   * @returns void
   * @example
   * kernel.init();
   */
  init(): void;
  /**
   * Boot the browser runtime (router listeners + initial scan). Throws if started.
   *
   * @returns void
   * @example
   * kernel.boot();
   */
  boot(): void;
  /**
   * Register a island definition (last-registered-wins).
   *
   * @param island - The island definition to register.
   * @returns void
   * @example
   * kernel.register(counter);
   */
  register(island: IslandDef): void;
  /**
   * Process a navigation to `path`: fetch then swap then head-sync then emit.
   *
   * @param path - The target path to navigate to.
   * @param options - Optional per-navigation overrides (e.g. `{ scroll: "preserve" }`).
   * @returns void
   * @example
   * kernel.processNav("/about");
   */
  processNav(path: string, options?: NavigateOptions): void;
  /**
   * Move the address to another path of the current route, with no navigation.
   *
   * @param path - A path of the current route.
   * @returns void
   * @example
   * kernel.updateUrl("/watch/a/2/");
   */
  updateUrl(path: string): void;
  /**
   * Cross a boundary the SPA cannot swap (different layout / auth split) with a REAL
   * full-page load — detaches the interceptor first so the navigation isn't caught.
   *
   * @param url - The destination URL.
   * @returns void
   * @example
   * kernel.hardNavigate("/signin/");
   */
  hardNavigate(url: string): void;
  /**
   * Query the swap region and mount islands for matching elements.
   *
   * @returns void
   * @example
   * kernel.scan();
   */
  scan(): void;
  /**
   * Tear down router listeners, run unmount/destroy, clear instances.
   *
   * @returns void
   * @example
   * kernel.dispose();
   */
  dispose(): void;
}

/** Internal mutable state for the spa plugin (all kernel data lives here). */
export interface SpaState {
  /** Islands registered by name (last-registered-wins). */
  registeredIslands: Map<string, IslandDef>;
  /** Live island instances keyed by their bound element. */
  instances: Map<Element, IslandInstance>;
  /** Registered island apis by island name (the cross-island `ctx.island`/`app.spa.island` seam). */
  islandApis: Map<string, unknown>;
  /** The current resolved URL (pathname + search). */
  currentUrl: string;
  /** Teardown handle for the attached router listeners (null when detached). */
  destroyRouter: (() => void) | null;
  /** Whether the browser runtime has been booted. */
  started: boolean;
  /**
   * The kernel's programmatic navigator, bound at init (null until then). The island
   * context's `ctx.navigate` reads through this — the same decoupled seam `islandApis`
   * uses — so `islands.ts` never imports the kernel.
   */
  navigate: ((path: string, options?: NavigateOptions) => void) | null;
  /** The kernel's `updateUrl`, bound at init (null until then); read by `ctx.updateUrl`. */
  updateUrl: ((path: string) => void) | null;
  /**
   * The plugin context's `require`, bound at init (null until then). The island context's
   * `ctx.require` reads through this, the same seam as `navigate`, so `islands.ts` never imports core.
   */
  require: SpaRequire | null;
  /**
   * The plugin context's `log`, bound at init (null until then). A failed load of the lazy render
   * chunk is reported through it, so the error reaches the app's log sinks.
   */
  log: Log.LogApi | null;
  /** The single shared SPA kernel instance (null until onInit builds it). */
  kernel: SpaKernel | null;
  /**
   * The live HTML preloader, built by `kernel.boot()` when `spa.prefetch` is not `false`.
   * Null before boot, after stop or `hardNavigate`, and when the mode is `false`.
   */
  prefetch: Prefetcher | null;
}

/** Public API of the spa plugin (registration / control surface). */
export type SpaApi = {
  /**
   * Register a island definition for client mounting.
   *
   * @param island - The island definition created via `createIsland`.
   * @returns void
   * @example
   * app.spa.register(counter);
   */
  register(island: IslandDef): void;
  /**
   * Programmatically navigate to a path (client runtime; no-op without a DOM).
   *
   * @param path - Target path (pathname, optionally with search/hash).
   * @param options - Optional per-navigation overrides (e.g. `{ scroll: "preserve" }`).
   * @returns void
   * @example
   * app.spa.navigate("/about");
   */
  navigate(path: string, options?: NavigateOptions): void;
  /**
   * Cross a boundary the SPA cannot swap (a different layout, the auth split) with a REAL
   * full-page navigation. Detaches the SPA interceptor first, so the navigation is a true
   * document load (rendering the destination's own layout) rather than an intercepted swap.
   *
   * @param url - The destination URL (internal path or absolute).
   * @returns void
   * @example
   * app.spa.hardNavigate("/signin/"); // sign-out / 401: leave the app chrome for the auth split
   */
  hardNavigate(url: string): void;
  /**
   * Move the address to another path of the SAME route, with no navigation: no fetch, no
   * swap, no head sync, no `onNavStart`/`onNavEnd`. For a client that already shows the page.
   * Mounted islands read the new `params`; emits `spa:url`. No-op headless or for the
   * current path; throws for a path of another route.
   *
   * @param path - A path of the current route.
   * @returns void
   * @example
   * app.spa.updateUrl("/watch/a/2/"); // the player moved to episode 2
   */
  updateUrl(path: string): void;
  /**
   * Read the current resolved URL.
   *
   * @returns The current pathname + search.
   * @example
   * const url = app.spa.current(); // "/about"
   */
  current(): string;
  /**
   * Resolve a registered island's api by name (the cross-island seam). Returns
   * `undefined` when no provider with that name is currently registered.
   *
   * @param name - The provider island's island name.
   * @returns The provider's api, or `undefined`.
   * @example
   * app.spa.island<LightboxApi>("lightbox")?.open(slides, 0);
   */
  island<T = unknown>(name: string): T | undefined;
};
