# spa

> **Isomorphic default** — the client runtime: island hydration, intercepted navigation, document-head sync, and a progress bar (inert on Node).

`spa` layers progressive client-side navigation over the static site. It intercepts in-app links, swaps a single page region without a full reload, syncs the document `<head>`, drives an in-house top progress bar, and manages island (island) lifecycles. It is a default plugin — mounted automatically at **`app.spa`** by `createApp`, so consumers reach its registration/control surface (`register`/`navigate`/`current`) without importing `spaPlugin`. Internally it depends on [`router`](../router/README.md) and [`head`](../head/README.md) (resolved via `ctx.require` in `onInit`) and optionally captures the [`data`](../data/README.md) reader by name to enable client DATA rendering. It emits five notification-only events (`spa:navigate`, `spa:navigated`, `spa:url`, `spa:island-mount`, `spa:island-unmount`) and listens to nothing.

`spa` is the **one plugin that genuinely owns a browser resource**, so it is the only default that needs `onStart`/`onStop`: `onStart` boots navigation listeners + scroll restoration + island mounting; `onStop` tears them down. Because `onStart` is a no-op when `typeof document === "undefined"`, the plugin is inert in the Node SSG/build pipeline and boots only in a browser — the isomorphic guarantee. The single most important design decision is the **pure `createSpaKernel` factory**: built once in `onInit` and stored on `ctx.state.kernel`, it closes over injected state/config/emit/deps only (never the Moku ctx, never module singletons), so it is unit-testable with a mock state and a spy emit. `index.ts` is wiring only (≤30 lines) — all logic lives in the domain files.

> [!TIP]
> To ship the client runtime, import `createApp` + `createIsland` from the node-free `@moku-labs/web/browser` entry rather than the full `.` entry. `./browser`'s static import graph references zero node-only modules, so it can never drag native code into a client bundle (a stronger guarantee than tree-shaking the `.` entry), and it pre-wires `browserEnv()` so env works with zero config.

## Example
```ts
// Browser bundle: import from the node-free "./browser" entry (env is pre-wired).
import { createApp, createIsland, defineRoutes, route } from "@moku-labs/web/browser";

const counter = createIsland("counter", {
  onMount({ el }) {
    el.textContent = "0";
    el.dataset.ready = "";
  },
  onDestroy({ el }) {
    delete el.dataset.ready;
  }
});

const app = createApp({
  pluginConfigs: {
    router: { routes: defineRoutes({ home: route("/").render(() => <Home />) }) },
    spa: { swapSelector: "main > section", islands: [counter] }
  }
});

await app.start();          // boots the browser runtime (no-op under SSR/build)
app.spa.register(counter);  // also registerable at runtime
app.spa.navigate("/about"); // fetch → swap → head-sync → emit
app.spa.current();          // "/about"
```

## API

The surface mounted at `app.spa` is the **registration / control** side. The DOM-bound runtime (navigation interception, island mounting) boots from `onStart`; every method delegates to the single shared kernel in `ctx.state.kernel`, so all are no-ops before boot or without a DOM.

| Method | Signature | Notes |
|---|---|---|
| `register` | `(island: IslandDef) => void` | Register a island (keyed by name, last-registered-wins). A duplicate name logs a `spa:island-collision` warning via `ctx.log.warn` before overwriting. |
| `navigate` | `(path: string) => void` | Programmatically navigate (pathname, optionally with search/hash). Delegates to the kernel's `processNav`; no-op without a DOM or before boot. |
| `updateUrl` | `(path: string) => void` | Move the address to another path of the SAME route, with no navigation (see [Moving the address within one route](#moving-the-address-within-one-route)). Islands call it as `ctx.updateUrl(path)`. No-op without a DOM or for the current path; throws for a path of another route. |
| `current` | `() => string` | Read the current resolved URL (`pathname + search`). Returns a copy of `ctx.state.currentUrl`; no raw state is exposed. |

### Exported helper: `createIsland(name, hooks)`

`createIsland(name: string, hooks: IslandHooks): IslandDef` is exported from both the `.` and `./browser` entries (and re-exported here from `index.ts`). It builds a validated island definition fail-fast at registration: an empty `name`, an unknown hook key (e.g. `onMout`, checked against `ISLAND_HOOK_NAMES`), or a non-function hook value throws an actionable `[web] …` error immediately. Pass the result to `app.spa.register(...)` or to `pluginConfigs.spa.islands`.

### Exported island: `lazyEmbed`

The companion of the content pipeline's `::embed` directive (see the content plugin's "Lazy iframe embeds"): a ready-made island, exported from both entries, that mounts on the emitted `[data-island="lazy-embed"]` facades and swaps them for a real `<iframe loading="lazy">` on click. Add it to `pluginConfigs.spa.islands` (or `app.spa.register(lazyEmbed)`); style the `.lazy-embed*` classes yourself.

### Navigation: HTML-over-fetch, or client DATA render

Every navigation entry point (Navigation API, History fallback, `navigate()`) funnels through one strategy in the kernel:

1. **Client DATA path** — *only* when `router.mode() !== "ssg"` and the optional [`data`](../data/README.md) plugin is composed. `spa` runs `router.match(path)` → `data.at(path)` (fetch the page's PERSISTED JSON as `unknown`, used DIRECTLY as `ctx.data` — there is NO validation step) → the matched route's OWN `render(ctx)` (the SAME island the build used for SSG) → Preact-render into the swap region, then re-mounts islands. `route.load` does NOT run on the client. The Preact `render` layer is lazy-loaded (`./render`) in its own chunk, so an app without `data` ships zero render layer. The route's `.layout()` is intentionally NOT re-applied — the chrome (TopBar/TabNav/Footer) is persistent SSG output; only the inner swap region is replaced.
2. **HTML-over-fetch** (the default + fallback) — fetch the page, swap `swapSelector`, head-sync from the fetched `<head>`. Any DATA-path miss / non-JSON / throw falls back here.
3. **`location.href`** — a failed fetch falls back to a full browser navigation.

**Client-only routes (spa mode).** In `mode: "spa"` a dynamic route with no `.generate()` (the [`router`](../router/README.md)'s `isClientOnlyRoute`) is **not** pre-rendered by the build — its concrete param paths are unknown at build time, so emitting a static shell would only write a file at the wrong path. The client renders it from the URL with `ctx.data = {}` (its islands fetch whatever they need), so the DATA path runs for it with **neither the `data` plugin nor a sidecar**. This also covers initial load: `boot()` client-renders the matched client-only route into the swap region, so a deep-link / refresh paints the right page (the host serves any SPA-fallback shell for the unmatched path; pre-rendered routes are hydrated from their own served HTML as before).

`spa` stays `depends: [router, head]` and imports neither `data` nor its types — it captures the `data` reader at init via a structural by-name `ctx.require` (only when `ctx.has("data")`) and drives the matched route's handlers structurally.

### Preloading

`spa.prefetch` loads a linked page before the tap. The swap then does not wait for the network.

What it loads follows the path the navigation takes:

| The page navigates by | The preload loads | Kept in |
|---|---|---|
| The HTML path (no `data` plugin, `ssg` mode, or a route with no `render`) | The page HTML | The spa cache below |
| The client DATA path (`data` plugin composed, a route with `render`) | The page data, through `app.data.at(path)` | The `data` plugin's cache. It shares one request per path, so the tap makes none. |
| A client-only route (dynamic, no `.generate()`) | Nothing | Nothing. It renders from the URL. |

```ts
createApp({ pluginConfigs: { spa: { prefetch: "visible" } } });
```

| Mode | A preload starts |
|---|---|
| `false` (default) | Never. No listeners, no observer. The page is fetched on click. |
| `"intent"` | On `pointerdown` or `touchstart` on a link: at once. On mouse hover: after 65 ms. Leaving the link earlier cancels it. |
| `"visible"` | As `"intent"`, plus when a link enters the viewport. These wait for idle time. At most 2 run at once. |

The rules. The numbers are fixed, not config:

- An HTML preload is used once. The navigation takes it out of the cache.
- An HTML preload lives 30 s. An older one is dropped and the page is fetched again.
- The HTML cache holds 20 pages. A new preload drops the oldest one.
- A data preload follows the `data` plugin's cache: kept for the session, a failure is not kept.
- No preload with Save-Data on, or on a `2g` or `slow-2g` connection. This is checked at every preload.
- Only links the click interceptor takes: same origin, not `target="_blank"`, not a static asset. Also not a `download` link and not the current page.
- A failed preload is dropped. The navigation then fetches the page once, as without preloading.
- A preload is not a navigation. It emits no event.

Why not `<link rel="prefetch">`: sites serve HTML with `Cache-Control: max-age=0, must-revalidate`. The browser revalidates a prefetched page on the tap, so it saves nothing. `spa` keeps the HTML in memory instead.

`app.stop()` removes the listeners, disconnects the observer and aborts the HTML preloads in flight. No new preload starts after it.

## Configuration

`pluginConfigs.spa` — all fields optional; defaults are applied and validated in `onInit`.

| Field | Type | Default | Notes |
|---|---|---|---|
| `swapSelector` | `string` | `"main > section"` | CSS selector for the DOM region replaced on each navigation. |
| `viewTransitions` | `boolean \| TransitionMode` | `false` | Opt-in `document.startViewTransition` wrapping. `true` is `"crossfade"`, `false` is `"none"`. Instant swap when unsupported or under `prefers-reduced-motion`. One transition at a time: a navigation during a transition skips the running one. A link tap that lands on `<html>` during a transition is replayed on the link under it when the transition ends. |
| `progressBar` | `boolean` | `true` | Toggle the in-house top progress bar shown during navigation. |
| `islands` | `IslandDef[]` | `[]` | Islands to auto-register at init (in addition to runtime `register`). |
| `prefetch` | `false \| "intent" \| "visible"` | `false` | Preload a linked page (its HTML, or its data on the DATA path) before the tap. See [Preloading](#preloading). |

**Validation (`onInit`, Part-3 errors):**

- `swapSelector` must be a non-empty string and a syntactically valid CSS selector — otherwise an actionable `[web] spa.swapSelector …` error is thrown.
- `islands` entries must each pass `createIsland` validation (every hook key in `ISLAND_HOOK_NAMES`; every hook value a function).
- `prefetch` must be `false`, `"intent"` or `"visible"`. Otherwise `[web] spa.prefetch must be false, "intent" or "visible". Got "hover".` is thrown.

## Dependencies

`depends: [routerPlugin, headPlugin]` — resolved via `ctx.require` in `onInit` and reused by the kernel:

| Plugin | Pulled via | Used for |
|---|---|---|
| [`router`](../router/README.md) | `ctx.require(routerPlugin)` | Client-side route matching (`match`), the resolved global `mode()`, and `toUrl` link building. |
| [`head`](../head/README.md) | `ctx.require(headPlugin)` | Client head-sync: the HTML path re-applies the composed head from the fetched document; the DATA path composes it with `head.render` and applies it the same way. |
| [`data`](../data/README.md) *(optional)* | `ctx.require(dataPlugin)`, guarded by `ctx.has("data")` | Enables the client DATA path; the reader's `at(path)` is bound as `deps.dataAt`. Absent → HTML-over-fetch only. |

## Events

`spa` emits four registered, notification-only events and listens to nothing. (Elsewhere in the framework `progress`-style consumers and `head`/analytics listen to these — those are *their* registrations, not spa's.)

| Event | Payload | When |
|---|---|---|
| `spa:navigate` | `{ from: string; to: string }` | A navigation has been intercepted and is starting. |
| `spa:navigated` | `{ url: string }` | The swap completed and the new URL is active. |
| `spa:url` | `{ url: string }` | `updateUrl` moved the address within the current route, with no navigation. |
| `spa:island-mount` | `{ name: string; el: Element }` | A island instance attached to an element. |
| `spa:island-unmount` | `{ name: string; el: Element }` | A island instance detached from an element. |

## Design notes

### Island lifecycle

A island is a `{ name, hooks }` definition (`IslandDef`) created via `createIsland` and matched at mount time against the `data-island` attribute of elements inside the swap region. Each mounted element gets a `IslandInstance`; every hook, `render` and `events` handler receives the same `IslandContext`:

| Member | What it is |
|---|---|
| `el`, `data` | The bound element; the page payload parsed from the inline `script#__DATA__` (`{}` when absent/invalid). |
| `params`, `meta`, `locale`, `url` | The matched route's slice (live across navigations). |
| `navigate`, `updateUrl` | Programmatic navigation; move the address within the same route. |
| `state`, `set`, `flush`, `cleanup` | Per-instance state, batched render, teardown disposers. |
| `island(name)` | Another island's registered `api`, or `undefined`. |
| `require(plugin)` | Any plugin registered in the app, by instance, typed by the plugin. |

`ctx.require(plugin)` is the same call a plugin makes in its own hooks. It is not limited to the `depends` of `spa`, and it throws the core "not registered" error for a plugin the app lacks. Islands mount after `spa` init, so a real app never meets the before-init error; a headless ctx built without the plugin throws `[web] spa: ctx.require("<name>") called before the spa plugin initialized.` In tests, `mountIsland(island, { plugins: { replicant: stubApi } })` resolves it from stubs keyed by plugin name.

```ts
export const coinsIsland = createIsland("coins", {
  onMount: ctx => {
    const replicant = ctx.require(replicantPlugin); // typed ReplicantApi
    ctx.el.textContent = String(replicant.state().coins);
  }
});
```

Instances are classified as **persistent** (outside the swap area — survive navigation, receive `onNavStart`/`onNavEnd`, never `onUnMount` on nav) or **page-specific** (inside the swap area — full unmount/destroy/create/mount cycle on every navigation).

| Hook | When |
|---|---|
| `onCreate` | Once when the instance is created (before DOM attach). |
| `onMount` | After the instance is attached to its element. |
| `onNavStart` | A navigation begins while this instance is mounted. |
| `onNavEnd` | A navigation completes while this instance is mounted. |
| `onUnMount` | Before the instance is detached from its element. |
| `onDestroy` | Once when the instance is destroyed (after detach). |

Hook order on a page-specific swap is `onCreate → onMount` on mount, then `onUnMount → onDestroy` on teardown; persistent instances see `onNavStart` at nav begin and `onNavEnd` at nav complete. On `dispose` (plugin stop) ALL instances run `onUnMount → onDestroy`. Prefer **data-attributes over CSS classes** to reflect state in the DOM:

```ts
import { createIsland } from "@moku-labs/web";

const article = createIsland("article", {
  onCreate({ el }) { el.dataset.ready = ""; },
  onNavStart({ el }) { el.dataset.loading = ""; },   // marks an in-flight navigation
  onNavEnd({ el }) { delete el.dataset.loading; },
  onUnMount({ el }) { el.replaceChildren(); },
  onDestroy({ el }) { delete el.dataset.ready; }
});
```

### Render chunk load failure

Preact's `render` lives in a lazy chunk. When it fails to load (a dropped network, WebKit's "Importing a module script failed."), the failure goes to `ctx.log.error`, never out as an unhandled rejection, and the page reloads once:

| Log event | When | Data |
|---|---|---|
| `spa:render-chunk` | An island with a `render` mounts, or the boot render of a client-only route starts, and the chunk fails | `{ island }` or `{ url }`, and `reload` |
| `spa:boot-render` | The boot render of a client-only route throws for another reason; no reload | `{ url }` |

A retry without a reload cannot work. WebKit and Chromium keep a failed module in the page's module map: a second `import()` of the same URL rejects at once and sends no request. The chunk URL is hashed by the app's bundler, so no other URL can be built at runtime.

So the first failure of a tab reloads the page: at once when online, on the next `online` event when offline. `sessionStorage` key `moku:render-chunk-reload` marks it, and a later failure in the same tab only logs (`reload: false`), so a chunk that is really gone never loops the page. Without `sessionStorage` there is no reload. The served shell's islands still mount after a failed boot render.

### Lifecycle and teardown

`onInit` builds the single shared kernel, validates config, registers `config.islands`, and seeds `currentUrl` from the document location (or `""` under SSR). `onStart` captures the kernel teardown + a `log` reference, then boots the browser runtime (router listeners + initial scan); a double-boot throws.

Per spec/08 §4, `onStop` receives **`{ global }` only** — no `state`, `log`, `emit`, or `require`. The handles it needs are therefore captured into factory-closure variables during `onStart`, then run inside `try/catch/finally` and cleared after (idempotent; mirrors `onStart`).

> [!NOTE]
> **Single app per process.** Because the teardown/log handles live in module scope, running two apps in one process would share them. This is the spec-sanctioned pattern for resource-managing plugins; all *kernel data* (`registeredIslands`, `instances`, `currentUrl`, …) still lives in `createState`, never module scope.

### Navigation interception

`attachRouter` prefers the **Navigation API** when supported, falling back to a **History API** click/popstate path otherwise. A programmatic navigation (`app.spa.navigate` / `ctx.navigate`) commits the URL with its own `history.pushState`; where the Navigation API exists that `pushState` fires a `navigate` event too, and the interceptor leaves exactly that one alone, so the navigation runs once, not twice. It carries its own abort signal: any later navigation (a link, back/forward, or another `navigate`) aborts it, so a page that loads late never swaps in over the one the viewer went to. Internal-link classification skips modifier-key clicks, `target="_blank"`, cross-origin URLs, and static assets (`.xml`/`.json`/images/fonts/PDF). Scroll position is saved per path in `sessionStorage` (best-effort) and restored on back/forward. A reload (`location.reload()` or the browser's own) is never intercepted: it always loads a new document.

### Moving the address within one route

`updateUrl(path)` moves the address within one route, for a client that already shows the page (a video player swiping to the next episode of `/watch/{id}/{ep}/`). It replaces the history entry with its own `history.replaceState`, which the Navigation API interceptor leaves alone, as with a programmatic `navigate`. Then it records the URL, gives every mounted island the new route slice (`ctx.params` reads the new path; `ctx.data` stays, nothing is fetched) and emits `spa:url`. No fetch, no swap, no head sync, no scroll, no progress bar, no `onNavStart`/`onNavEnd`. A path of another route throws `[web] spa.updateUrl: "<path>" is another route.`: that is a navigation, so use `navigate()`.

### Head-sync and progress bar

Head-sync re-applies the composed `<head>` from the fetched document (on the DATA path, from `head.render` for the matched route) — title, `<html lang>`, a fixed set of single-element meta/canonical selectors (replace/append/remove), and full-replace groups (JSON-LD, `hreflang` alternates, `article:*`). It is a faithful re-application of `head`'s composition, not a second implementation. The DATA path syncs from `head.render` alone, so a tag these selectors match must come from `.head()`: placed statically in a custom shell template, it is removed on the first DATA navigation. The progress bar is an in-house NProgress-style `<div data-progress>` (no `nprogress` dependency): a 150 ms start delay (so fast navs show nothing), trickle to a 90% ceiling, complete to 100% then linger 200 ms. It is a no-op shell when disabled or headless.

## Files

| File | Responsibility |
|---|---|
| `index.ts` | Wiring only (≤30 lines): `depends`, config/state/events, `onInit`/`onStart`/`onStop`, re-exports `createIsland`. |
| `kernel.ts` | The pure `createSpaKernel` factory + `initSpa` onInit helper (navigation strategy, DATA path, swap orchestration). |
| `router.ts` | Navigation interception (Navigation API + History fallback), link classification, scroll save/restore, `performNavigation`/`runSwap`/`swapRegion`. |
| `islands.ts` | `createIsland`, instance mount/unmount, hook dispatch, `script#__DATA__` extraction. |
| `chunk-failure.ts` | A failed render chunk load: `log.error` and the one reload per tab. `logError`, shared with the boot render. |
| `head.ts` | Client head-sync over `head`'s composition (`syncHead`). |
| `progress.ts` | In-house top progress bar (`createProgressBar`). |
| `prefetch.ts` | The preloader (`createPrefetcher`, `loadWithPrefetch`): press, hover and viewport triggers, the 30 s / 20-entry HTML cache, DATA-path warms through the `data` reader. |
| `render.ts` | Lazy-loaded Preact render layer (`renderVNode`) — its own chunk, reached only on the DATA path. |
| `lifecycle.ts` | `onStop` closure capture/dispose (`captureTeardown`/`disposeSpa`). |
| `state.ts` | `createState`, `defaultSpaConfig`, `resolveSpaConfig` (validation). |
| `api.ts` | `createApi` — the `register`/`navigate`/`current` surface. |
| `events.ts` | Event descriptor registration (`spaEvents`). |
| `types.ts` | Config/state/API/island/kernel type definitions. |

---

<sub>Part of <strong><a href="../../../README.md">@moku-labs/web</a></strong> — built on <a href="https://github.com/moku-labs/core">@moku-labs/core</a>.</sub>
