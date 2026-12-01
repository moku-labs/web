/**
 * @file spa plugin — pure SPA kernel factory + onInit wiring helper.
 *
 * `createSpaKernel(state, config, emit, deps)` is a PURE factory: it closes over
 * the injected state/config/emit/deps only — never the Moku ctx, never module
 * singletons. It is unit-testable with a mock state object and a spy emit. The one
 * document-wide exception is the view-transition tracker (`transition.ts`), which the
 * kernel releases on teardown.
 * @see README.md
 */

import { dataPlugin } from "../data";
import { headPlugin } from "../head";
import type { ResolvedRoute } from "../head/types";
import { routerPlugin } from "../router";
import { isClientOnlyRoute } from "../router/iso-match";
import type {
  RouteContext,
  RouteDefinition,
  RouteState,
  ScrollMode,
  TransitionMode
} from "../router/types";
import { logError, renderChunkFailed } from "./chunk-failure";
import { syncHead } from "./head";
import {
  notifyNavEnd,
  notifyNavStart,
  type RouteSlice,
  scanAndMount,
  unmountAll,
  unmountPageSpecific,
  updateRoute
} from "./islands";
import { createPrefetcher, loadWithPrefetch, type PrefetchKind } from "./prefetch";
import { createProgressBar, type ProgressBar } from "./progress";
import {
  attachRouter,
  type NavigateFunction,
  performNavigation,
  type RouterHandlers,
  runSwap,
  type SwapTransition,
  saveScrollPosition,
  swapRegion
} from "./router";
import { resolveSpaConfig } from "./state";
import { resetTransitionTracking } from "./transition";
import type {
  // eslint-disable-next-line unicorn/prevent-abbreviations -- canonical public type name per spec
  IslandDef,
  NavigateOptions,
  SpaConfig,
  SpaContext,
  SpaEmitFunction,
  SpaKernel,
  SpaKernelDeps,
  SpaState
} from "./types";

/** Emit signature handed to the kernel (spy-able in unit tests). */
export type SpaEmit = SpaEmitFunction;

/** Error prefix for spa kernel failures (spec/11 Part-3). */
const ERROR_PREFIX = "[web]";

/**
 * Registers a island definition into state (last-registered-wins).
 *
 * @param state - The plugin state holding registeredIslands.
 * @param island - The island definition to register.
 * @example
 * registerIsland(state, counter);
 */
export function registerIsland(state: SpaState, island: IslandDef): void {
  state.registeredIslands.set(island.name, island);
}

/**
 * Resolve the current document URL (pathname + search), or `""` when headless.
 *
 * @returns The current URL string.
 * @example
 * const url = currentLocationUrl();
 */
function currentLocationUrl(): string {
  if (typeof document === "undefined") return "";
  return location.pathname + location.search;
}

/**
 * How a navigation to `path` loads the page, so the preload warms the same source.
 *
 * @param deps - The router and the optional data reader.
 * @param path - The page path (pathname + search).
 * @returns `"html"` for the HTML path, `"data"` for the client DATA path, `undefined` for a
 *   client-only route (it renders from the URL, nothing to load).
 * @example
 * prefetchKind(deps, "/en/about/"); // "data" when the data plugin is composed
 */
function prefetchKind(deps: SpaKernelDeps, path: string): PrefetchKind | undefined {
  // Mirrors `resolveDataRender` without its fetch.
  if (deps.router.mode() === "ssg") return "html";
  const route = deps.router.match(path.split("?")[0] ?? path)?.route;
  if (!route?._handlers.render) return "html";
  if (isClientOnlyRoute(deps.router.mode(), route)) return undefined;
  return deps.dataAt ? "data" : "html";
}

/**
 * The route a URL matches, by its pathname (search stripped).
 *
 * @param deps - The router.
 * @param url - The URL (pathname + optional search).
 * @returns The matched route, or `undefined` when none matches.
 * @example
 * routeOf(deps, "/watch/a/2/?t=1"); // the watch route
 */
function routeOf(deps: SpaKernelDeps, url: string): RouteDefinition | undefined {
  return deps.router.match(url.split("?")[0] ?? url)?.route;
}

/**
 * Apply the matched route's `head` config to the live document on the DATA path.
 * Composes the page's head through `head.render` (the SAME composition the build
 * wrote into the page's HTML) and hands it to {@link syncHead}, so title, meta,
 * canonical, JSON-LD, hreflang and `<html lang>` follow exactly the HTML path.
 *
 * @param head - The head plugin API (composes the page's head).
 * @param pathname - The destination pathname.
 * @param name - The matched route's name (builds the canonical and hreflang URLs).
 * @param route - The matched route definition.
 * @param routeContext - The render context (params/data/locale).
 * @example
 * syncDataHead(deps.head, "/en/hello/", hit.name, hit.route, { params, data, locale });
 */
function syncDataHead(
  head: SpaKernelDeps["head"],
  pathname: string,
  name: string,
  route: RouteDefinition,
  routeContext: RouteContext<RouteState>
): void {
  // The same route descriptor the build's pages phase composes from.
  const resolved: ResolvedRoute = {
    path: pathname,
    name,
    params: routeContext.params,
    locale: routeContext.locale
  };
  const headConfig = route._handlers.head?.(routeContext);
  if (headConfig) resolved.head = headConfig;

  // A document shaped like a fetched page, so both navigation paths share one sync.
  const html = head.render(resolved, routeContext.data);
  const doc = new DOMParser().parseFromString(`<head>${html}</head>`, "text/html");
  doc.documentElement.lang = routeContext.locale;
  syncHead(head, doc);
}

/**
 * Builds the single shared SPA kernel — a pure factory over state/config/emit.
 * Unit-testable with a mock state object and a spy emit; no Moku ctx involved.
 *
 * @param state - The plugin state (all kernel data lives here).
 * @param config - The raw spa config (defaults resolved internally on init).
 * @param emit - The event emitter for spa lifecycle events.
 * @param deps - Resolved router + head APIs reused by the kernel.
 * @returns The single shared {@link SpaKernel}.
 * @example
 * const kernel = createSpaKernel(state, config, emit, { router, head });
 */
export function createSpaKernel(
  state: SpaState,
  config: SpaConfig,
  emit: SpaEmit,
  deps: SpaKernelDeps
): SpaKernel {
  const resolved = resolveSpaConfig(config);
  let progress: ProgressBar | undefined;
  // Scroll intent for the in-flight navigation, applied as the swap's `beforeCapture`
  // (just before the View Transition snapshot). `true` for forward navs (scroll to top),
  // `false` for traverse (back/forward keeps its restored position). Set by `navigate`.
  let pendingScrollToTop = true;
  // View-Transition intent for the in-flight navigation's swap. Resolved per-nav from the
  // destination route's `.transition()` (falling back to the app default), set by `navigate`.
  let pendingTransition: SwapTransition = resolveTransition(resolved.defaultTransition);
  // True only while `navigateProgrammatic` runs its own `history.pushState` / `replaceState`: the
  // `navigate` event the Navigation API fires for it is that same navigation, so the router lets it
  // pass.
  let pushingOwnUrl = false;
  // The programmatic navigation still loading. The next navigation of any kind aborts it, so it can
  // never swap in over the page the viewer went to (a tap, then back before the page loaded).
  let programmatic: AbortController | undefined;

  /**
   * Aborts the programmatic navigation still loading, if any.
   *
   * @example
   * supersedeProgrammatic(); // a link click or back/forward starts
   */
  const supersedeProgrammatic = (): void => {
    programmatic?.abort();
    programmatic = undefined;
  };

  /**
   * Resolve a {@link TransitionMode} into the runtime {@link SwapTransition} the swap
   * consumes: `"none"` ⇒ disabled; `"crossfade"` ⇒ enabled, no named types (default root
   * crossfade); any other mode ⇒ enabled with that name as the View-Transition type. The
   * app-wide `viewTransitions` enabled flag gates everything: when it is off AND the route
   * declares no transition, no transition runs.
   *
   * @param mode - The effective transition mode for this navigation.
   * @returns The resolved swap descriptor (enabled + named types).
   * @example
   * pendingTransition = resolveTransition("slide");
   */
  function resolveTransition(mode: TransitionMode): SwapTransition {
    if (mode === "none") return { enabled: false, types: [] };
    if (mode === "crossfade") return { enabled: true, types: [] };
    return { enabled: true, types: [mode] };
  }

  /**
   * Resolve the per-navigation scroll + transition intent from the DESTINATION route,
   * falling back to the app-wide defaults. A route's `.scroll()`/`.transition()` win; an
   * explicit per-call `scrollOverride` (from `ctx.navigate`/`app.spa.navigate`) wins over
   * the route. `forwardScrollToTop` carries the navigation-type intent (forward ⇒ `true`,
   * traverse ⇒ `false`); a `"preserve"` resolution forces no scroll-to-top either way.
   *
   * @param pathname - The destination pathname (search stripped for matching).
   * @param forwardScrollToTop - Whether this nav would scroll to top by default (forward vs traverse).
   * @param scrollOverride - An explicit per-call scroll override, if any.
   * @example
   * applyNavIntent("/board/abc/issue/1", true, undefined);
   */
  const applyNavIntent = (
    pathname: string,
    forwardScrollToTop: boolean,
    scrollOverride: ScrollMode | undefined
  ): void => {
    const route = deps.router.match(pathname.split("?")[0] ?? pathname)?.route;
    const scrollMode: ScrollMode = scrollOverride ?? route?._scroll ?? resolved.scrollRestoration;
    pendingScrollToTop = forwardScrollToTop && scrollMode !== "preserve";
    pendingTransition = resolveTransition(route?._transition ?? resolved.defaultTransition);
  };

  /**
   * Apply the in-flight navigation's scroll intent — the swap's `beforeCapture` hook.
   * For a forward nav it scrolls to top BEFORE the swap (and, with view transitions on,
   * before the "old" snapshot is captured), so the old and new states share scrollY=0:
   * no delta for a transition to animate → a `position: sticky` header never un-pins.
   * Traverse (back/forward) sets `pendingScrollToTop = false` and restores its saved
   * position after the swap instead.
   *
   * The reset is ALWAYS `"instant"`, never the CSS-driven `"auto"`. It runs synchronously
   * immediately before the swap, and the swap mutates document height (the outgoing page is
   * usually taller than the incoming one). A smooth scroll — from `behavior: "smooth"` or a
   * page `scroll-behavior: smooth` that `"auto"` would inherit — is still animating when that
   * height change lands; the browser clamps scrollY to the new, smaller maximum and cancels
   * the in-flight animation there (worst on WebKit), stranding the page near the OLD position
   * instead of the top. Instant lands scrollY=0 before the swap, every time. (A smooth
   * scroll-to-top on the SAME page is unaffected — the router's same-page handler animates
   * it, where there is no swap to race.)
   *
   * @example
   * runSwap(renderAndMount, viewTransitions, applyPendingScroll);
   */
  const applyPendingScroll = (): void => {
    if (!pendingScrollToTop) return;
    // ALWAYS instant — a smooth reset would race the synchronous, height-changing swap and
    // get cancelled at the clamp point (see above). Never `"auto"`/CSS-driven here.
    window.scrollTo({ top: 0, behavior: "instant" });
  };

  /**
   * Build the matched-route slice (params/meta/locale/url) for the island context at `path`,
   * so islands read their route's params/meta directly. An unmatched path yields an empty slice.
   *
   * @param path - The URL (pathname + search) to match.
   * @returns The route slice for the matched route.
   * @example
   * scanAndMount(state, emit, resolved.swapSelector, islandRouteContext(pathname));
   */
  const islandRouteContext = (path: string): RouteSlice => {
    const matchPath = path.split("?")[0] ?? path;
    const hit = deps.router.match(matchPath);
    const locale =
      hit?.params.lang ??
      (typeof document === "undefined" ? "" : document.documentElement.lang) ??
      "";
    return {
      params: hit?.params ?? {},
      meta: hit?.route._meta ?? {},
      locale,
      // eslint-disable-next-line jsdoc/require-jsdoc -- inline link builder; delegates to router.toUrl
      url: (name, params = {}) => deps.router.toUrl(name, params)
    };
  };

  /**
   * Process one navigation: head-sync, unmount, swap, re-mount, emit navigated.
   * When the region cannot be swapped (either document lacks the swap selector)
   * the SPA nav cannot complete — the head is already synced and the islands torn
   * down, so finishing would leave the OLD body under a NEW URL with a `spa:navigated`
   * claiming success. Fall back to a full browser navigation instead (mirroring
   * {@link performNavigation}'s fetch-error fallback).
   *
   * @param html - The fetched page HTML.
   * @param pathname - The destination pathname.
   * @example
   * handleEnd("<html>…</html>", "/about");
   */
  const handleEnd = (html: string, pathname: string): void => {
    const doc = new DOMParser().parseFromString(html, "text/html");
    syncHead(deps.head, doc);
    unmountPageSpecific(state, emit);
    const swapped = swapRegion(
      doc,
      resolved.swapSelector,
      pendingTransition,
      () => {
        const routeSlice = islandRouteContext(pathname);
        scanAndMount(state, emit, resolved.swapSelector, routeSlice);
        notifyNavEnd(state, routeSlice);
        // Here, not after swapRegion: with view transitions the swap runs later, inside
        // startViewTransition, and the new links exist only from this point.
        state.prefetch?.observe();
      },
      applyPendingScroll
    );
    if (!swapped) {
      handleError();
      location.href = pathname;
      return;
    }
    state.currentUrl = pathname;
    progress?.done();
    emit("spa:navigated", { url: pathname });
  };

  /**
   * Begin a navigation: start progress, notify islands, emit navigate.
   *
   * @param pathname - The destination pathname.
   * @example
   * handleStart("/about");
   */
  const handleStart = (pathname: string): void => {
    progress?.start();
    notifyNavStart(state);
    emit("spa:navigate", { from: state.currentUrl, to: pathname });
  };

  /**
   * Finish the progress bar after a failed navigation (full-reload fallback).
   *
   * @example
   * handleError();
   */
  const handleError = (): void => {
    progress?.done();
  };

  // `navigate` announces the nav (handleStart) ONCE, up front, before either path runs its
  // fetch — so the DATA path shows progress during its JSON load, not only after it. The HTML
  // fallback goes through `performNavigation`, which also calls `onStart`; the kernel passes a
  // no-op here so the same navigation is never announced twice.
  const handlers: RouterHandlers = {
    // eslint-disable-next-line jsdoc/require-jsdoc -- nav-start is done once by navigate()
    onStart: () => {},
    onEnd: handleEnd,
    onError: handleError
  };

  /**
   * The product of a successful {@link resolveDataRender}: the matched route, the
   * VNode produced by its `render`, the route context (for head-sync), and the
   * live swap-region element to render into.
   */
  interface ResolvedDataRender {
    /** The matched route definition (its `render`/`head` handlers are reused). */
    route: RouteDefinition;
    /** The Preact VNode produced by the route's own `render`. */
    vnode: ReturnType<NonNullable<RouteDefinition["_handlers"]["render"]>>;
    /** The matched route's name (builds the canonical and hreflang URLs in head-sync). */
    name: string;
    /** The render context (params/data/locale/url) reused for head-sync. */
    routeContext: RouteContext<RouteState>;
    /** The live swap-region element the VNode renders into. */
    region: Element;
  }

  /**
   * Phase 1 of the client DATA path (no side effects): match `pathname`, fetch the
   * page's PERSISTED data via the `data` reader, build the {@link RouteContext}, run
   * the route's OWN `render` (the same component the build used for SSG), and locate
   * the live swap region. The fetched JSON is used DIRECTLY as `ctx.data` (no
   * validation step — `route.parse` was removed). Returns `false` (committing
   * nothing) on no-`data`-reader / no-match / no-render / no-region / fetch-miss,
   * so the caller falls back to HTML-over-fetch.
   *
   * @param pathname - The destination pathname (search stripped for matching).
   * @returns The resolved render inputs, or `false` when the DATA path cannot run.
   * @example
   * const resolved = await resolveDataRender("/en/world/");
   */
  const resolveDataRender = async (pathname: string): Promise<ResolvedDataRender | false> => {
    const matchPath = pathname.split("?")[0] ?? pathname;
    const hit = deps.router.match(matchPath);
    if (!hit?.route._handlers.render) return false;

    // Resolve this page's `ctx.data`:
    //   • spa client-only route (dynamic, no `.generate()`) — the build emitted no static HTML and
    //     no data sidecar for it (HTML-over-fetch would 404), and it has no build-time data. Render
    //     from the URL with `{}`; its islands fetch whatever they need. Works with no `data` plugin.
    //   • any other route — read the persisted sidecar via the `data` reader (the build wrote it from
    //     `.load()`). No reader, or a miss, degrades to HTML-over-fetch (the route's real static HTML).
    let data: unknown = {};
    if (!isClientOnlyRoute(deps.router.mode(), hit.route)) {
      if (!deps.dataAt) return false;
      const persisted = await deps.dataAt(pathname); // persisted JSON (unknown) — null on miss
      if (persisted === null) return false;
      data = persisted;
    }

    // Build the render context directly from the resolved payload (no validation step):
    // the build wrote this JSON from `load()`, so it IS this page's `ctx.data`.
    const locale = hit.params.lang ?? document.documentElement.lang ?? "";
    const routeContext: RouteContext<RouteState> = {
      params: hit.params,
      data,
      locale,
      meta: hit.route._meta,
      // eslint-disable-next-line jsdoc/require-jsdoc -- inline link builder; delegates to router.toUrl
      url: (routeName, routeParams = {}) => deps.router.toUrl(routeName, routeParams)
    };

    // Render the route's OWN component (the same one SSG used) and locate its swap region.
    // NB: the route's `.layout()` is intentionally NOT applied here. The layout
    // chrome (TopBar/TabNav/Footer) is persistent — rendered once by SSG and left
    // in place across navigations. Client nav replaces ONLY the inner swap region
    // (`resolved.swapSelector`); re-running the layout would destroy and recreate
    // the chrome. The layout is therefore an SSG-only concern (see build/pages).
    const vnode = hit.route._handlers.render(routeContext);
    const region = document.querySelector(resolved.swapSelector);
    if (!region) return false;

    return { route: hit.route, name: hit.name, vnode, routeContext, region };
  };

  /**
   * Phase 2 of the client DATA path (all side effects): begin the navigation,
   * lazy-load the Preact render layer, sync the document head, unmount the
   * outgoing page-specific islands, swap the VNode into the region, re-mount, then
   * record the new URL and emit `spa:navigated`.
   *
   * @param pathname - The destination pathname (recorded as the new current URL).
   * @param resolvedRender - The inputs produced by {@link resolveDataRender}.
   * @param signal - Aborts when this navigation is superseded (`navEvent.signal`).
   * @example
   * await commitDataRender("/en/world/", resolved);
   */
  const commitDataRender = async (
    pathname: string,
    resolvedRender: ResolvedDataRender,
    signal?: AbortSignal
  ): Promise<void> => {
    // A superseded navigation must never apply its swap: the abort can land while
    // resolveDataRender awaited the data fetch — bail before any side effect.
    if (signal?.aborted) return;

    // The nav was already announced by `navigate` (before the data fetch); here just lazy-load
    // the Preact render layer on demand.
    const { route, name, vnode, routeContext, region } = resolvedRender;
    const { renderVNode } = await import("./render");

    // Re-check after the async import: the abort can also land while it loads.
    if (signal?.aborted) return;

    // Sync the document head and tear down the outgoing page-specific islands.
    syncDataHead(deps.head, pathname, name, route, routeContext);
    unmountPageSpecific(state, emit);
    const routeSlice = islandRouteContext(pathname);
    // Set when the render threw and the page loads in full: no swap completed to announce.
    let renderFailed = false;

    /**
     * Render the VNode into the region and re-mount its islands in one paint — the
     * swap body handed to `runSwap` (optionally wrapped in a View Transition).
     *
     * @example
     * ```ts
     * runSwap(renderAndMount, resolved.viewTransitions, applyPendingScroll);
     * ```
     */
    const renderAndMount = (): void => {
      // `renderVNode` clears the static SSR children on first render into this region,
      // then lets Preact own + diff it on subsequent navs (clearing again would desync
      // Preact's retained vdom from the live DOM → a blank region on the next nav).
      try {
        // The live region, looked up when the swap runs: an HTML swap queued before this one
        // may have replaced the element `region` points at.
        renderVNode(vnode, document.querySelector(resolved.swapSelector) ?? region);
      } catch (error) {
        // renderVNode cleared the region before the throw. Inside a view transition the throw only
        // rejects the transition's promises, so report it and load the page in full instead of
        // leaving the region empty.
        renderFailed = true;
        reportError(error);
        handleError();
        location.href = pathname;
        return;
      }
      scanAndMount(state, emit, resolved.swapSelector, routeSlice);
      notifyNavEnd(state, routeSlice);
      state.prefetch?.observe();
    };
    runSwap(renderAndMount, pendingTransition, applyPendingScroll);
    // An instant swap ran right here: a failed render is already loading the page in full.
    if (renderFailed) return;

    // Record the new URL and announce the completed navigation.
    state.currentUrl = pathname;
    progress?.done();
    emit("spa:navigated", { url: pathname });
  };

  /**
   * The client DATA path: resolve the matched route's render inputs from the
   * page's PERSISTED data ({@link resolveDataRender}), then commit the Preact swap
   * ({@link commitDataRender}). The fetched JSON is used DIRECTLY as `ctx.data`
   * (no validation step). `route.load` does NOT run on the client — the build
   * already persisted its output. Returns `false` (touching nothing the fallback
   * cares about) on no-match / no-render / null / throw, so the caller falls back
   * to HTML-over-fetch.
   *
   * @param pathname - The destination pathname (search stripped for matching).
   * @param signal - Aborts when this navigation is superseded (`navEvent.signal`).
   * @returns `true` if the route was rendered from its data, else `false`.
   * @example
   * if (await tryDataRender("/en/world/")) return;
   */
  const tryDataRender = async (pathname: string, signal?: AbortSignal): Promise<boolean> => {
    try {
      const resolvedRender = await resolveDataRender(pathname);
      if (resolvedRender === false) return false;
      await commitDataRender(pathname, resolvedRender, signal);
      return true;
    } catch {
      // The DATA path threw mid-flight → fall back to HTML-over-fetch. The progress bar that
      // `navigate` already started stays up and is cleared by the fallback's handleEnd/onError.
      return false;
    }
  };

  /**
   * Initial-load render for a spa client-only route (dynamic, no `.generate()`): the build emitted
   * no static HTML for it, so the host served a fallback shell. Client-render the matched route into
   * the swap region from the URL, then mount its islands — the deep-link / refresh paint. Unlike a
   * navigation there is nothing to unmount and no `spa:navigated` to emit. If the route cannot be
   * resolved (defensive — a matched client-only route always resolves), fall back to mounting the
   * served body so boot still wires up whatever islands the shell does carry. The same fallback
   * runs when the render chunk fails to load (a dropped network): the failure goes to `log.error`
   * as `spa:render-chunk` and starts the one reload of the session. A throwing route render is
   * logged as `spa:boot-render`, with no reload. Neither escapes as an unhandled rejection.
   *
   * @param pathname - The current document path (pathname + search).
   * @example
   * await bootRender("/b/abc123");
   */
  const bootRender = async (pathname: string): Promise<void> => {
    const routeSlice = islandRouteContext(pathname);

    // Client-render the route. A failed chunk load starts the one reload; a throwing render is
    // only logged, because a reload cannot fix it.
    try {
      const resolvedRender = await resolveDataRender(pathname);
      if (resolvedRender !== false) {
        const chunk = await import("./render").catch((error: unknown): undefined => {
          renderChunkFailed(state, "spa:render-chunk", { url: pathname }, error);
        });
        chunk?.renderVNode(resolvedRender.vnode, resolvedRender.region);
      }
    } catch (error) {
      logError(state, "spa:boot-render", { url: pathname }, error);
    }

    // Mount the islands of whatever is on the page: the client render, or the served shell.
    scanAndMount(state, emit, resolved.swapSelector, routeSlice);
    state.prefetch?.observe();
  };

  /**
   * Unified navigation: try the client DATA path first (only when the `data`
   * plugin is composed), then fall back to HTML-over-fetch (which itself falls
   * back to a full `location.href` reload). Injected into the router so every
   * navigation entry point (Navigation API, History, programmatic) goes through it.
   *
   * @param pathname - The destination pathname.
   * @param scrollToTop - Whether the swap should scroll to top before its snapshot
   *   (default `true`; forward navs). Traverse passes `false` to keep its restored scroll.
   * @param signal - Aborts when this navigation is superseded (`navEvent.signal`);
   *   a superseded navigation never applies its swap (no stale last-write-wins).
   * @param scrollOverride - An explicit per-call scroll override (from `ctx.navigate`/
   *   `app.spa.navigate`); wins over the destination route's `.scroll()` + the app default.
   * @returns A promise resolving once the swap (or fallback) is dispatched.
   * @example
   * await navigate("/en/world/");
   */
  const navigate: NavigateFunction = async (
    pathname: string,
    scrollToTop = true,
    signal?: AbortSignal,
    scrollOverride?: ScrollMode
  ): Promise<void> => {
    // Record the scroll + transition intent for this navigation's swap from the destination
    // route (`.scroll()`/`.transition()`) + app defaults, with an explicit per-call scroll
    // override winning. Read by `applyPendingScroll` (just before the snapshot) + the swap.
    applyNavIntent(pathname, scrollToTop, scrollOverride);
    // Announce the nav (progress bar + onNavStart + `spa:navigate`) NOW, before either path
    // runs its fetch. The DATA path awaits the persisted JSON inside `resolveDataRender`; doing
    // this here — not in `commitDataRender`, which runs AFTER that fetch — means the user sees
    // feedback during the network load instead of a dead pause. Mirrors the HTML path's onStart.
    handleStart(pathname);
    if (deps.router.mode() !== "ssg" && (await tryDataRender(pathname, signal))) return;
    // Superseded while the DATA path resolved — never start the HTML fallback.
    if (signal?.aborted) return;
    // Serve a preloaded page first (`spa.prefetch`). The one funnel of the Navigation API path,
    // the History fallback and programmatic navigation, so all three use the cache.
    await performNavigation(pathname, handlers, signal, (path, loadSignal) =>
      loadWithPrefetch(state.prefetch, path, loadSignal)
    );
  };

  /**
   * Programmatic navigation entry (`app.spa.navigate` / `ctx.navigate`). A link click or the
   * Navigation API commits the address bar before the interceptor calls {@link navigate}; a
   * programmatic call does NOT, so it must commit the URL itself first — otherwise the content
   * swaps but the address bar (and the back button / refresh / deep link) stays on the old URL.
   * Where the Navigation API exists, `history.pushState` fires a `navigate` event synchronously
   * (Chrome, Edge, Safari 26): `pushingOwnUrl` marks it, so the interceptor does not run this
   * navigation a second time. The current scroll is saved first so a later back restores it. It
   * carries its own abort signal: any later navigation aborts it before it can swap.
   *
   * `options.replace` swaps the current history entry (`replaceState`) instead of adding one.
   *
   * @param path - The destination path (pathname + optional search).
   * @param options - Optional per-call overrides: `scroll`, `replace`.
   * @example
   * navigateProgrammatic("/board/abc/issue/1", { scroll: "preserve" });
   */
  const navigateProgrammatic = (path: string, options: NavigateOptions = {}): void => {
    if (typeof document === "undefined") return;
    const { scroll, replace = false } = options;
    if (path !== currentLocationUrl()) {
      saveScrollPosition(currentLocationUrl());
      pushingOwnUrl = true;
      try {
        if (replace) history.replaceState({}, "", path);
        else history.pushState({}, "", path);
      } finally {
        pushingOwnUrl = false;
      }
    }
    supersedeProgrammatic();
    const controller = new AbortController();
    programmatic = controller;
    navigate(path, true, controller.signal, scroll)
      .catch(() => {})
      .finally(() => {
        if (programmatic === controller) programmatic = undefined;
      });
  };

  /**
   * Move the address to another path of the current route, with no navigation: the client
   * already shows the page. `pushingOwnUrl` marks the `history.replaceState`, so the Navigation
   * API interceptor leaves its `navigate` event alone. Mounted islands get the new route slice
   * (`params`) without a fetch, so `ctx.data` stays. No hooks, no swap, no scroll, no head sync.
   *
   * @param path - A path of the current route (pathname + optional search).
   * @example
   * updateUrl("/watch/a/2/");
   */
  const updateUrl = (path: string): void => {
    // Nothing to move headless or onto the current path.
    if (typeof document === "undefined") return;
    if (path === state.currentUrl) return;

    // Only within one route: a different route is a navigation.
    const route = routeOf(deps, path);
    if (!route || route !== routeOf(deps, state.currentUrl)) {
      throw new Error(
        `${ERROR_PREFIX} spa.updateUrl: "${path}" is another route.\n  Use navigate() to change routes.`
      );
    }

    // Replace the history entry as our own write, so the interceptor does not navigate.
    pushingOwnUrl = true;
    try {
      history.replaceState(history.state, "", path);
    } finally {
      pushingOwnUrl = false;
    }

    // Record the URL, hand the islands its params, announce it.
    state.currentUrl = path;
    updateRoute(state, islandRouteContext(path));
    emit("spa:url", { url: path });
  };

  return {
    /**
     * Register config islands and seed currentUrl from the document.
     *
     * @example
     * kernel.init();
     */
    init(): void {
      for (const island of resolved.islands) registerIsland(state, island);
      state.currentUrl = currentLocationUrl();
      // Bind the island-context navigator (read by `ctx.navigate` through state — the same
      // decoupled seam `islandApis` uses, so islands.ts never imports the kernel). A forward
      // nav (scrollToTop=true); the per-call `options` (`scroll`, `replace`) flow through.
      // eslint-disable-next-line jsdoc/require-jsdoc -- inline navigator binding (delegates to navigateProgrammatic)
      state.navigate = (path: string, options?: NavigateOptions): void => {
        navigateProgrammatic(path, options);
      };
      state.updateUrl = updateUrl;
    },
    /**
     * Boot navigation interception + initial scan (throws if already started).
     *
     * @example
     * kernel.boot();
     */
    boot(): void {
      // Boot is a client-only, single-shot operation — no-op headless, throw on re-boot.
      if (typeof document === "undefined") return;
      if (state.started) {
        throw new Error(
          `${ERROR_PREFIX} spa kernel already started.\n  Call app.stop() before booting again (single boot per app).`
        );
      }

      // Stand up the progress bar and seed the current URL from the live document.
      progress = createProgressBar(resolved.progressBar);
      state.currentUrl = currentLocationUrl();
      // A link click or back/forward first aborts a programmatic navigation still loading.
      state.destroyRouter = attachRouter(
        handlers,
        (pathname, scrollToTop, signal, scrollOverride) => {
          supersedeProgrammatic();
          return navigate(pathname, scrollToTop, signal, scrollOverride);
        },
        () => pushingOwnUrl
      );
      if (resolved.prefetch !== false) {
        state.prefetch = createPrefetcher({
          mode: resolved.prefetch,
          // eslint-disable-next-line jsdoc/require-jsdoc -- binds the path kind check to these deps
          kindOf: path => prefetchKind(deps, path),
          loadData: deps.dataAt
        });
      }

      // Initial island mount. In spa mode a client-only route (dynamic, no `.generate()`) was NOT
      // pre-rendered — the host served a fallback shell — so client-render the matched route from the
      // URL before mounting, so a deep-link / refresh paints the right page. Every pre-rendered route
      // (static, or dynamic WITH `.generate()`) is hydrated directly from its own served HTML.
      const matchPath = state.currentUrl.split("?")[0] ?? state.currentUrl;
      const hit = deps.router.match(matchPath);
      if (hit?.route._handlers.render && isClientOnlyRoute(deps.router.mode(), hit.route)) {
        void bootRender(state.currentUrl);
      } else {
        scanAndMount(state, emit, resolved.swapSelector, islandRouteContext(state.currentUrl));
        state.prefetch?.observe();
      }
      state.started = true;
    },
    /**
     * Register a island definition (last-registered-wins).
     *
     * @param island - The island definition to register.
     * @example
     * kernel.register(counter);
     */
    register(island): void {
      registerIsland(state, island);
    },
    /**
     * Process a navigation to `path` (fetch then swap; full reload on error). Optional per-call
     * overrides: `scroll` for the swap's scroll intent, `replace` to replace the history entry.
     *
     * @param path - The target path to navigate to.
     * @param options - Optional per-navigation overrides (e.g. `{ scroll: "preserve", replace: true }`).
     * @example
     * kernel.processNav("/about");
     */
    processNav(path, options?: NavigateOptions): void {
      navigateProgrammatic(path, options);
    },
    /**
     * Move the address to another path of the current route, with no navigation.
     *
     * @param path - A path of the current route.
     * @example
     * kernel.updateUrl("/watch/a/2/");
     */
    updateUrl(path): void {
      updateUrl(path);
    },
    /**
     * Cross a boundary the SPA cannot swap (a different layout, the auth split) with a REAL
     * full-page navigation. The click / Navigation-API interceptor catches even
     * `location.assign`, converting it to a region swap — so this DETACHES that interceptor
     * first (the same teardown `dispose` runs) and only THEN assigns, guaranteeing a true
     * document load that renders the destination's own layout. No-op headless.
     *
     * @param url - The destination URL (internal path or absolute).
     * @example
     * kernel.hardNavigate("/signin/");
     */
    hardNavigate(url): void {
      if (typeof document === "undefined") return;
      state.destroyRouter?.();
      // eslint-disable-next-line unicorn/no-null -- `destroyRouter` is `(() => void) | null`
      state.destroyRouter = null;
      state.prefetch?.dispose();
      // eslint-disable-next-line unicorn/no-null -- `prefetch` is `Prefetcher | null`
      state.prefetch = null;
      resetTransitionTracking();
      location.assign(url);
    },
    /**
     * Scan the swap region and mount islands for matching elements.
     *
     * @example
     * kernel.scan();
     */
    scan(): void {
      scanAndMount(state, emit, resolved.swapSelector, islandRouteContext(state.currentUrl));
    },
    /**
     * Tear down router listeners, dispose all instances, reset boot state.
     *
     * @example
     * kernel.dispose();
     */
    dispose(): void {
      state.destroyRouter?.();
      // eslint-disable-next-line unicorn/no-null -- `destroyRouter` is `(() => void) | null`; nulled to mirror onStart
      state.destroyRouter = null;
      state.prefetch?.dispose();
      // eslint-disable-next-line unicorn/no-null -- `prefetch` is `Prefetcher | null`
      state.prefetch = null;
      resetTransitionTracking();
      unmountAll(state, emit);
      progress = undefined;
      state.started = false;
    }
  };
}

/**
 * Builds the shared kernel from the plugin context, stores it on `ctx.state`,
 * and runs its init step (validate config, register config.islands, seed
 * currentUrl). Captures the OPTIONAL `data` reader when the `data` plugin is
 * composed (enabling client DATA navigation) — resolved by instance via
 * `ctx.require(dataPlugin)`, guarded by `ctx.has("data")` so `data` stays optional
 * (`spa`'s `depends` is `[router, head]`).
 *
 * @param ctx - The plugin context (state/config/emit/require/has/log).
 * @example
 * initSpa(ctx);
 */
export function initSpa(ctx: SpaContext): void {
  const deps: SpaKernelDeps = {
    router: ctx.require(routerPlugin),
    head: ctx.require(headPlugin)
  };
  // OPTIONAL: enable client DATA navigation only when the `data` plugin is composed.
  if (ctx.has("data")) {
    const reader = ctx.require(dataPlugin);
    // eslint-disable-next-line jsdoc/require-jsdoc -- thin adapter binding the reader's `at`
    deps.dataAt = (path: string) => reader.at(path);
  }
  const kernel = createSpaKernel(ctx.state, ctx.config, ctx.emit, deps);
  ctx.state.kernel = kernel;
  // The island context's `ctx.require` reads through state (the same seam as `state.navigate`).
  ctx.state.require = ctx.require;
  ctx.state.log = ctx.log;
  kernel.init();
}

/** Re-export the config defaults + resolver for the kernel test surface. */
export { defaultSpaConfig, resolveSpaConfig } from "./state";
