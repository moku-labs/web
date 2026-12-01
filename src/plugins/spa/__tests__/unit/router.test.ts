// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  attachHistoryFallback,
  attachNavigationApi,
  attachRouter,
  isInternalLink,
  performNavigation,
  type RouterHandlers,
  resolveClickTarget,
  restoreScrollPosition,
  runSwap,
  saveScrollPosition,
  swapRegion
} from "../../router";
import { resetTransitionTracking } from "../../transition";

beforeEach(() => {
  document.body.innerHTML = "";
  document.head.innerHTML = "";
  sessionStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  // Undo `vi.stubGlobal` between tests: same-page scroll now reads `matchMedia` (reduced-
  // motion), so a leaked `matches: true` stub would otherwise flip later tests to "instant".
  vi.unstubAllGlobals();
  sessionStorage.clear();
  // Runs even when a test fails: no stubbed transition API and no tracked transition leaks on.
  delete (document as unknown as { startViewTransition?: unknown }).startViewTransition;
  delete (document as unknown as { elementsFromPoint?: unknown }).elementsFromPoint;
  resetTransitionTracking();
});

/** A fake NavigateEvent that records intercept() registration. */
function fakeNavEvent(overrides: Record<string, unknown> = {}) {
  return {
    destination: { url: "http://localhost:3000/about" },
    canIntercept: true,
    hashChange: false,
    // eslint-disable-next-line unicorn/no-null -- mirrors the native NavigateEvent.downloadRequest shape
    downloadRequest: null,
    navigationType: "push",
    signal: new AbortController().signal,
    intercept: vi.fn(),
    scroll: vi.fn(),
    ...overrides
  };
}

/** Run the handler registered with the first `intercept(...)` call on a fake event. */
function runIntercept(event: { intercept: { mock: { calls: unknown[][] } } }): Promise<void> {
  const options = event.intercept.mock.calls.at(0)?.at(0) as { handler: () => Promise<void> };
  return options.handler();
}

/** A fetched page whose `main > section#page` region holds the given text. */
function pageDoc(text: string): Document {
  return new DOMParser().parseFromString(
    `<html><body><main><section id="page">${text}</section></main></body></html>`,
    "text/html"
  );
}

/** Attach the Navigation API to a mock and return the registered navigate listener. */
function attachAndCapture(handlers: RouterHandlers): (e: unknown) => void {
  let captured: ((e: unknown) => void) | undefined;
  const navMock = {
    addEventListener: (_t: string, l: (e: unknown) => void) => {
      captured = l;
    },
    removeEventListener: vi.fn()
  };
  attachNavigationApi(navMock as never, handlers);
  return captured as (e: unknown) => void;
}

describe("isInternalLink", () => {
  it("accepts internal pages; rejects static assets and external origins", () => {
    expect(isInternalLink(new URL("/about", location.origin))).toBe(true);
    expect(isInternalLink(new URL("/data.json", location.origin))).toBe(false);
    expect(isInternalLink(new URL("https://other.example/x"))).toBe(false);
  });
});

describe("resolveClickTarget", () => {
  it("returns undefined for modifier-key clicks and new-tab links", () => {
    document.body.innerHTML = `<a href="/about" id="a">x</a>`;
    const anchor = document.querySelector("#a") as Element;
    expect(
      resolveClickTarget({ metaKey: true, target: anchor } as unknown as MouseEvent)
    ).toBeUndefined();
  });

  it("returns the internal URL for a plain anchor click", () => {
    document.body.innerHTML = `<a href="/about" id="a">x</a>`;
    const anchor = document.querySelector("#a") as Element;
    const url = resolveClickTarget({
      target: anchor,
      preventDefault() {}
    } as unknown as MouseEvent);
    expect(url?.pathname).toBe("/about");
  });
});

describe("scroll restoration", () => {
  it("saves and restores a prior scroll position; new nav resets to top", () => {
    Object.defineProperty(globalThis, "scrollY", { value: 250, configurable: true });
    saveScrollPosition("/list");
    expect(sessionStorage.getItem("spa:scroll:/list")).toBe("250");

    const scrollTo = vi.fn();
    vi.stubGlobal("scrollTo", scrollTo);
    restoreScrollPosition("/list"); // back/forward restores prior position
    expect(scrollTo).toHaveBeenCalledWith(0, 250);

    restoreScrollPosition("/never-saved"); // no entry → no restore call
    expect(scrollTo).toHaveBeenCalledTimes(1);
  });
});

describe("attachHistoryFallback (fetch error → full browser navigation)", () => {
  it("falls back to location.href when fetch fails", async () => {
    const hrefSetter = vi.fn();
    Object.defineProperty(globalThis, "location", {
      value: {
        origin: "http://localhost:3000",
        pathname: "/",
        search: "",
        get href() {
          return "";
        },
        set href(v: string) {
          hrefSetter(v);
        }
      },
      configurable: true
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("network")))
    );
    const onError = vi.fn();
    const dispose = attachHistoryFallback({ onStart() {}, onEnd() {}, onError });

    document.body.innerHTML = `<a href="/about" id="a">x</a>`;
    const anchor = document.querySelector("#a") as HTMLAnchorElement;
    Object.defineProperty(anchor, "href", { value: "http://localhost:3000/about" });
    anchor.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

    await vi.waitFor(() => {
      expect(onError).toHaveBeenCalled();
      expect(hrefSetter).toHaveBeenCalledWith("/about");
    });
    dispose();
  });

  it("same-page click scrolls to top without fetching", () => {
    Object.defineProperty(globalThis, "location", {
      value: { origin: "http://localhost:3000", pathname: "/here", search: "" },
      configurable: true
    });
    const scrollTo = vi.fn();
    vi.stubGlobal("scrollTo", scrollTo);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const dispose = attachHistoryFallback({ onStart() {}, onEnd() {}, onError() {} });

    document.body.innerHTML = `<a id="a" href="/here">x</a>`;
    const anchor = document.querySelector("#a") as HTMLAnchorElement;
    Object.defineProperty(anchor, "href", { value: "http://localhost:3000/here" });
    anchor.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: "smooth" });
    expect(fetchSpy).not.toHaveBeenCalled();
    dispose();
  });

  it("same-page click honours reduced-motion (scrolls INSTANT, not smooth)", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    Object.defineProperty(globalThis, "location", {
      value: { origin: "http://localhost:3000", pathname: "/here", search: "" },
      configurable: true
    });
    const scrollTo = vi.fn();
    vi.stubGlobal("scrollTo", scrollTo);
    const dispose = attachHistoryFallback({ onStart() {}, onEnd() {}, onError() {} });

    document.body.innerHTML = `<a id="a" href="/here">x</a>`;
    const anchor = document.querySelector("#a") as HTMLAnchorElement;
    Object.defineProperty(anchor, "href", { value: "http://localhost:3000/here" });
    anchor.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: "instant" });
    dispose();
  });

  it("same-page hash link is NOT intercepted (native anchor jump)", () => {
    Object.defineProperty(globalThis, "location", {
      value: { origin: "http://localhost:3000", pathname: "/here" },
      configurable: true
    });
    const scrollTo = vi.fn();
    vi.stubGlobal("scrollTo", scrollTo);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const pushState = vi.spyOn(history, "pushState");
    const dispose = attachHistoryFallback({ onStart() {}, onEnd() {}, onError() {} });

    document.body.innerHTML = `<a id="a" href="#section">x</a>`;
    const anchor = document.querySelector("#a") as HTMLAnchorElement;
    Object.defineProperty(anchor, "href", { value: "http://localhost:3000/here#section" });
    const notPrevented = anchor.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true })
    );

    // No preventDefault → the browser performs the native jump-to-anchor + hash update.
    expect(notPrevented).toBe(true);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(pushState).not.toHaveBeenCalled();
    dispose();
  });

  it("hash link to a DIFFERENT page is still intercepted and navigated", async () => {
    Object.defineProperty(globalThis, "location", {
      value: { origin: "http://localhost:3000", pathname: "/here" },
      configurable: true
    });
    vi.stubGlobal("scrollTo", vi.fn());
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("<p>ok</p>", { status: 200 })))
    );
    const onEnd = vi.fn();
    const dispose = attachHistoryFallback({ onStart() {}, onEnd, onError() {} });

    document.body.innerHTML = `<a id="a" href="/next#section">x</a>`;
    const anchor = document.querySelector("#a") as HTMLAnchorElement;
    Object.defineProperty(anchor, "href", { value: "http://localhost:3000/next#section" });
    const notPrevented = anchor.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true })
    );

    expect(notPrevented).toBe(false); // intercepted: preventDefault was called
    await vi.waitFor(() => expect(onEnd).toHaveBeenCalledWith("<p>ok</p>", "/next"));
    dispose();
  });

  it("cross-page click pushes history and hands off to navigate WITHOUT scrolling", async () => {
    Object.defineProperty(globalThis, "location", {
      value: { origin: "http://localhost:3000", pathname: "/", search: "" },
      configurable: true
    });
    // Forward nav no longer scrolls in the router: the scroll-to-top is the swap's job
    // (runSwap's `beforeCapture`), fired just before the View Transition snapshot and
    // after the fetch — so there is no scroll delta (no header flicker) and no pre-fetch
    // "scroll up, then load" pause. The kernel's swap-time scroll is covered in kernel.test.
    const scrollTo = vi.fn();
    vi.stubGlobal("scrollTo", scrollTo);
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("<p>ok</p>", { status: 200 })))
    );
    const pushState = vi.spyOn(history, "pushState");
    const onEnd = vi.fn();
    const dispose = attachHistoryFallback({ onStart() {}, onEnd, onError() {} });

    document.body.innerHTML = `<a id="a" href="/next">x</a>`;
    const anchor = document.querySelector("#a") as HTMLAnchorElement;
    Object.defineProperty(anchor, "href", { value: "http://localhost:3000/next" });
    anchor.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

    await vi.waitFor(() => expect(onEnd).toHaveBeenCalledWith("<p>ok</p>", "/next"));
    expect(pushState).toHaveBeenCalled();
    expect(scrollTo).not.toHaveBeenCalled();
    dispose();
  });

  it("query-only change is a real navigation: history and fetch keep the search", async () => {
    Object.defineProperty(globalThis, "location", {
      value: { origin: "http://localhost:3000", pathname: "/search", search: "?q=a" },
      configurable: true
    });
    const scrollTo = vi.fn();
    vi.stubGlobal("scrollTo", scrollTo);
    const fetchSpy = vi.fn(() => Promise.resolve(new Response("<p>b</p>", { status: 200 })));
    vi.stubGlobal("fetch", fetchSpy);
    const pushState = vi.spyOn(history, "pushState");
    const onEnd = vi.fn();
    const dispose = attachHistoryFallback({ onStart() {}, onEnd, onError() {} });

    document.body.innerHTML = `<a id="a" href="/search?q=b">x</a>`;
    const anchor = document.querySelector("#a") as HTMLAnchorElement;
    Object.defineProperty(anchor, "href", { value: "http://localhost:3000/search?q=b" });
    anchor.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

    // /search?q=a → /search?q=b is NOT same-page: the query is part of page identity, so
    // the address bar, the fetch, and the handlers must all carry "?q=b" (not lose it).
    await vi.waitFor(() => expect(onEnd).toHaveBeenCalledWith("<p>b</p>", "/search?q=b"));
    expect(pushState).toHaveBeenCalledWith({ scrollY: 0 }, "", "/search?q=b");
    expect(fetchSpy).toHaveBeenCalledWith("/search?q=b", { signal: expect.any(AbortSignal) });
    expect(scrollTo).not.toHaveBeenCalled();
    dispose();
  });

  it("same-page click matches on pathname + search (identical query scrolls to top)", () => {
    Object.defineProperty(globalThis, "location", {
      value: { origin: "http://localhost:3000", pathname: "/search", search: "?q=a" },
      configurable: true
    });
    const scrollTo = vi.fn();
    vi.stubGlobal("scrollTo", scrollTo);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const dispose = attachHistoryFallback({ onStart() {}, onEnd() {}, onError() {} });

    document.body.innerHTML = `<a id="a" href="/search?q=a">x</a>`;
    const anchor = document.querySelector("#a") as HTMLAnchorElement;
    Object.defineProperty(anchor, "href", { value: "http://localhost:3000/search?q=a" });
    anchor.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: "smooth" });
    expect(fetchSpy).not.toHaveBeenCalled();
    dispose();
  });

  it("popstate re-runs navigation for the current location", async () => {
    Object.defineProperty(globalThis, "location", {
      value: { origin: "http://localhost:3000", pathname: "/back", search: "" },
      configurable: true
    });
    vi.stubGlobal("scrollTo", vi.fn());
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("<p>b</p>", { status: 200 })))
    );
    const onEnd = vi.fn();
    const dispose = attachHistoryFallback({ onStart() {}, onEnd, onError() {} });

    globalThis.dispatchEvent(new Event("popstate"));
    await vi.waitFor(() => expect(onEnd).toHaveBeenCalledWith("<p>b</p>", "/back"));
    dispose();
  });

  it("popstate carries the query string and restores scroll by the full path", async () => {
    Object.defineProperty(globalThis, "location", {
      value: { origin: "http://localhost:3000", pathname: "/list", search: "?page=2" },
      configurable: true
    });
    const scrollTo = vi.fn();
    vi.stubGlobal("scrollTo", scrollTo);
    sessionStorage.setItem("spa:scroll:/list?page=2", "120");
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("<p>p2</p>", { status: 200 })))
    );
    const onEnd = vi.fn();
    const dispose = attachHistoryFallback({ onStart() {}, onEnd, onError() {} });

    globalThis.dispatchEvent(new Event("popstate"));
    await vi.waitFor(() => expect(onEnd).toHaveBeenCalledWith("<p>p2</p>", "/list?page=2"));
    await vi.waitFor(() => expect(scrollTo).toHaveBeenCalledWith(0, 120));
    dispose();
  });

  it("dispose removes the click + popstate listeners", () => {
    const remove = vi.spyOn(document, "removeEventListener");
    const dispose = attachHistoryFallback({ onStart() {}, onEnd() {}, onError() {} });
    dispose();
    expect(remove).toHaveBeenCalledWith("click", expect.any(Function));
  });
});

describe("swapRegion / runSwap (View Transitions)", () => {
  it("wraps the swap in startViewTransition when enabled and supported", () => {
    const startViewTransition = vi.fn((cb: () => void) => {
      cb();
      return {};
    });
    (
      document as unknown as { startViewTransition: typeof startViewTransition }
    ).startViewTransition = startViewTransition;
    vi.stubGlobal("matchMedia", () => ({ matches: false }));

    let ran = false;
    runSwap(
      () => {
        ran = true;
      },
      { enabled: true, types: [] }
    );
    expect(startViewTransition).toHaveBeenCalledTimes(1);
    expect(ran).toBe(true);
    delete (document as unknown as { startViewTransition?: unknown }).startViewTransition;
  });

  it("swallows a superseded transition's `ready` AbortError (no unhandled rejection)", async () => {
    // A transition preempted before it paints rejects `ready` with AbortError while `finished` still
    // resolves. runSwap must attach a handler to `ready` so it never surfaces as an "Uncaught (in
    // promise)" — otherwise every consumer leaks this on rapid/overlapping navigation.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const skipError = Object.assign(new Error("Transition was skipped"), { name: "AbortError" });
    const ready = Promise.reject(skipError);
    const finished = Promise.resolve();
    const startViewTransition = vi.fn((cb: () => void) => {
      cb();
      return { finished, ready };
    });
    (
      document as unknown as { startViewTransition: typeof startViewTransition }
    ).startViewTransition = startViewTransition;
    vi.stubGlobal("matchMedia", () => ({ matches: false }));

    let ran = false;
    runSwap(
      () => {
        ran = true;
      },
      { enabled: true, types: [] }
    );

    // Let the microtask + macrotask queues drain so any unhandled-rejection detection would fire.
    await new Promise(resolve => setTimeout(resolve, 0));
    process.off("unhandledRejection", onUnhandled);
    delete (document as unknown as { startViewTransition?: unknown }).startViewTransition;

    expect(ran).toBe(true); // the swap still applied
    expect(unhandled).toHaveLength(0); // the `ready` rejection was owned by runSwap
  });

  it("does an instant swap (no throw) when View Transitions are unsupported", () => {
    delete (document as unknown as { startViewTransition?: unknown }).startViewTransition;
    let ran = false;
    expect(() =>
      runSwap(
        () => {
          ran = true;
        },
        { enabled: true, types: [] }
      )
    ).not.toThrow();
    expect(ran).toBe(true);
  });

  it("runs beforeCapture synchronously BEFORE the snapshot+swap (scroll-before-snapshot)", () => {
    const order: string[] = [];
    const startViewTransition = vi.fn((cb: () => void) => {
      order.push("capture"); // the "old" snapshot is taken here, before the DOM mutates
      cb();
      return {};
    });
    (
      document as unknown as { startViewTransition: typeof startViewTransition }
    ).startViewTransition = startViewTransition;
    vi.stubGlobal("matchMedia", () => ({ matches: false }));

    runSwap(
      () => order.push("swap"),
      { enabled: true, types: [] },
      () => order.push("beforeCapture")
    );
    // beforeCapture (e.g. scroll to top) must precede the capture, so scrollY=0 is baked
    // into the "old" snapshot → no scroll delta → the sticky header never un-pins.
    expect(order).toEqual(["beforeCapture", "capture", "swap"]);
    delete (document as unknown as { startViewTransition?: unknown }).startViewTransition;
  });

  it("runs beforeCapture before an instant swap when View Transitions are unsupported", () => {
    delete (document as unknown as { startViewTransition?: unknown }).startViewTransition;
    const order: string[] = [];
    runSwap(
      () => order.push("swap"),
      { enabled: true, types: [] },
      () => order.push("beforeCapture")
    );
    expect(order).toEqual(["beforeCapture", "swap"]);
  });

  it("a named transition drives the dictionary form + a :root data-view-transition marker", async () => {
    let resolveFinished!: () => void;
    const finished = new Promise<void>(r => {
      resolveFinished = r;
    });
    const startViewTransition = vi.fn((arg: unknown) => {
      // The named path uses the dictionary form { update, types }.
      (arg as { update: () => void }).update();
      return { finished };
    });
    (
      document as unknown as { startViewTransition: typeof startViewTransition }
    ).startViewTransition = startViewTransition;
    vi.stubGlobal("matchMedia", () => ({ matches: false }));

    runSwap(() => {}, { enabled: true, types: ["slide"] });
    // The dictionary form was used with the named type.
    expect(startViewTransition).toHaveBeenCalledWith(expect.objectContaining({ types: ["slide"] }));
    // The CSS marker is present for the transition's lifetime…
    expect(document.documentElement.dataset.viewTransition).toBe("slide");
    // …and cleared once it settles.
    resolveFinished();
    await finished;
    await Promise.resolve();
    expect(document.documentElement.dataset.viewTransition).toBeUndefined();
    delete (document as unknown as { startViewTransition?: unknown }).startViewTransition;
  });

  it("a disabled transition does an instant swap and sets no marker", () => {
    const startViewTransition = vi.fn();
    (
      document as unknown as { startViewTransition: typeof startViewTransition }
    ).startViewTransition = startViewTransition;
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    let ran = false;
    runSwap(
      () => {
        ran = true;
      },
      { enabled: false, types: [] }
    );
    expect(ran).toBe(true);
    expect(startViewTransition).not.toHaveBeenCalled();
    expect(document.documentElement.dataset.viewTransition).toBeUndefined();
    delete (document as unknown as { startViewTransition?: unknown }).startViewTransition;
  });

  it("falls back to the bare callback form when the dictionary form throws (older engines)", () => {
    const startViewTransition = vi.fn((arg: unknown) => {
      if (typeof arg !== "function") throw new TypeError("no dictionary form");
      (arg as () => void)();
      return {};
    });
    (
      document as unknown as { startViewTransition: typeof startViewTransition }
    ).startViewTransition = startViewTransition;
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    let ran = false;
    runSwap(
      () => {
        ran = true;
      },
      { enabled: true, types: ["slide"] }
    );
    expect(ran).toBe(true); // the swap still happened via the bare form
    expect(startViewTransition).toHaveBeenCalledTimes(2); // dictionary (threw) → bare
    delete (document as unknown as { startViewTransition?: unknown }).startViewTransition;
  });

  it("swapRegion replaces the matched region, runs onSwapped, and reports success", () => {
    document.body.innerHTML = `<main><section id="page">old</section></main>`;
    const doc = new DOMParser().parseFromString(
      `<html><body><main><section id="page">new</section></main></body></html>`,
      "text/html"
    );
    const onSwapped = vi.fn();
    expect(swapRegion(doc, "main > section", { enabled: false, types: [] }, onSwapped)).toBe(true);
    expect(document.querySelector("#page")?.textContent).toBe("new");
    expect(onSwapped).toHaveBeenCalledTimes(1);
  });

  it("swapRegion returns false (no swap) when the live document lacks the region", () => {
    document.body.innerHTML = `<div>no region</div>`;
    const doc = new DOMParser().parseFromString(`<main><section>x</section></main>`, "text/html");
    const onSwapped = vi.fn();
    expect(swapRegion(doc, "main > section", { enabled: false, types: [] }, onSwapped)).toBe(false);
    expect(onSwapped).not.toHaveBeenCalled();
  });

  it("a tap that lands on <html> during a transition replays on the link under it once the transition ends", async () => {
    // WebKit/Blink hit-test to the ::view-transition pseudo-elements while a transition runs, so
    // a tab tap 50–300 ms after a card tap reaches <html>, never the link: the navigation is lost.
    document.body.innerHTML = `<nav><a id="tab" href="/mylist">マイリスト</a></nav>`;
    const tab = document.querySelector<HTMLAnchorElement>("#tab");
    const tabClicks: number[] = [];
    tab?.addEventListener("click", event => {
      event.preventDefault();
      tabClicks.push(1);
    });
    const elementsFromPoint = vi.fn((_x: number, _y: number) => [tab, document.body]);
    (document as unknown as { elementsFromPoint: typeof elementsFromPoint }).elementsFromPoint =
      elementsFromPoint;
    let resolveFinished!: () => void;
    const finished = new Promise<void>(r => {
      resolveFinished = r;
    });
    const startViewTransition = vi.fn((cb: () => void) => {
      cb();
      return { finished };
    });
    (
      document as unknown as { startViewTransition: typeof startViewTransition }
    ).startViewTransition = startViewTransition;
    vi.stubGlobal("matchMedia", () => ({ matches: false }));

    runSwap(() => {}, { enabled: true, types: [] });
    document.documentElement.dispatchEvent(
      new MouseEvent("click", { bubbles: true, clientX: 40, clientY: 700 })
    );
    expect(tabClicks).toHaveLength(0); // nothing replays while the transition still runs

    resolveFinished();
    await finished;
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(elementsFromPoint).toHaveBeenCalledWith(40, 700);
    expect(tabClicks).toHaveLength(1);

    // After the transition a tap on <html> is a plain tap again: nothing is replayed.
    document.documentElement.dispatchEvent(
      new MouseEvent("click", { bubbles: true, clientX: 40, clientY: 700 })
    );
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(tabClicks).toHaveLength(1);
  });

  it("a swap started while a transition runs skips the running one first: never two at once", async () => {
    const skipFirst = vi.fn();
    const transitions = [
      { finished: new Promise<void>(() => {}), skipTransition: skipFirst },
      { finished: Promise.resolve(), skipTransition: vi.fn() }
    ];
    let skippedBeforeSecondStart = false;
    const startViewTransition = vi.fn((cb: () => void) => {
      const call = startViewTransition.mock.calls.length;
      if (call === 2) skippedBeforeSecondStart = skipFirst.mock.calls.length === 1;
      cb();
      return transitions[call - 1];
    });
    (
      document as unknown as { startViewTransition: typeof startViewTransition }
    ).startViewTransition = startViewTransition;
    vi.stubGlobal("matchMedia", () => ({ matches: false }));

    runSwap(() => {}, { enabled: true, types: [] });
    runSwap(() => {}, { enabled: true, types: [] });
    expect(startViewTransition).toHaveBeenCalledTimes(2);
    expect(skippedBeforeSecondStart).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 0));
  });

  it("swapRegion finds the region when its swap runs: a swap queued behind another still lands", () => {
    // Two navigations back to back: the first swap's update has not run yet when the second
    // swapRegion is called. The second must replace the region the first one put in, not the
    // detached old one, or the page shows the wrong (or no) content.
    document.body.innerHTML = `<main><section id="page">old</section></main>`;
    const queued: Array<() => void> = [];
    const startViewTransition = vi.fn((cb: () => void) => {
      queued.push(cb); // the browser runs the update later, after it captured the old state
      return { finished: new Promise<void>(() => {}), skipTransition: vi.fn() };
    });
    (
      document as unknown as { startViewTransition: typeof startViewTransition }
    ).startViewTransition = startViewTransition;
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    const vt = { enabled: true, types: [] };

    expect(swapRegion(pageDoc("series"), "main > section", vt, vi.fn())).toBe(true);
    expect(swapRegion(pageDoc("mylist"), "main > section", vt, vi.fn())).toBe(true);
    for (const update of queued) update();
    expect(document.querySelector("#page")?.textContent).toBe("mylist");
  });

  it("swapRegion returns false (no swap) when the fetched document lacks the region", () => {
    document.body.innerHTML = `<main><section id="page">old</section></main>`;
    const doc = new DOMParser().parseFromString(`<div>no region</div>`, "text/html");
    const onSwapped = vi.fn();
    expect(swapRegion(doc, "main > section", { enabled: false, types: [] }, onSwapped)).toBe(false);
    expect(onSwapped).not.toHaveBeenCalled();
    expect(document.querySelector("#page")?.textContent).toBe("old");
  });
});

describe("performNavigation", () => {
  it("calls onStart then onEnd with the fetched HTML on success", async () => {
    const onStart = vi.fn();
    const onEnd = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("<p>hi</p>", { status: 200 })))
    );
    await performNavigation("/page", { onStart, onEnd, onError() {} });
    expect(onStart).toHaveBeenCalledWith("/page");
    expect(onEnd).toHaveBeenCalledWith("<p>hi</p>", "/page");
  });

  it("passes the navigation's abort signal to fetch", async () => {
    const fetchSpy = vi.fn(() => Promise.resolve(new Response("<p>x</p>", { status: 200 })));
    vi.stubGlobal("fetch", fetchSpy);
    const controller = new AbortController();
    await performNavigation("/page", { onStart() {}, onEnd() {}, onError() {} }, controller.signal);
    expect(fetchSpy).toHaveBeenCalledWith("/page", { signal: controller.signal });
  });

  it("never applies the swap once the signal has aborted (abort lands mid-fetch)", async () => {
    const controller = new AbortController();
    const onEnd = vi.fn();
    // The stub ignores the signal and still resolves with HTML — the hostile case:
    // the explicit aborted check before onEnd must stop the swap, not the fetch rejection.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        controller.abort();
        return Promise.resolve(new Response("<p>stale</p>", { status: 200 }));
      })
    );
    await performNavigation("/stale", { onStart() {}, onEnd, onError() {} }, controller.signal);
    expect(onEnd).not.toHaveBeenCalled();
  });

  it("an aborted fetch does NOT trigger the full-reload fallback", async () => {
    const hrefSetter = vi.fn();
    Object.defineProperty(globalThis, "location", {
      value: {
        origin: "http://localhost:3000",
        pathname: "/",
        search: "",
        get href() {
          return "";
        },
        set href(v: string) {
          hrefSetter(v);
        }
      },
      configurable: true
    });
    const controller = new AbortController();
    controller.abort();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new DOMException("The operation was aborted.", "AbortError")))
    );
    const onError = vi.fn();
    await performNavigation("/stale", { onStart() {}, onEnd() {}, onError }, controller.signal);
    // Superseded ≠ failed: falling back here would full-reload the STALE destination.
    expect(onError).not.toHaveBeenCalled();
    expect(hrefSetter).not.toHaveBeenCalled();
  });

  // Bug: the navigation ignores a preloaded page and fetches it again.
  it("swaps the HTML of an injected load and never calls fetch", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const onEnd = vi.fn();
    const controller = new AbortController();
    const load = vi.fn(() => Promise.resolve("<p>preloaded</p>"));
    await performNavigation(
      "/page",
      { onStart() {}, onEnd, onError() {} },
      controller.signal,
      load
    );
    expect(load).toHaveBeenCalledWith("/page", controller.signal);
    expect(onEnd).toHaveBeenCalledWith("<p>preloaded</p>", "/page");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("calls onError when the response is not ok", async () => {
    const onError = vi.fn();
    const hrefSetter = vi.fn();
    Object.defineProperty(globalThis, "location", {
      value: {
        origin: "http://localhost:3000",
        pathname: "/",
        search: "",
        get href() {
          return "";
        },
        set href(v: string) {
          hrefSetter(v);
        }
      },
      configurable: true
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("nope", { status: 500 })))
    );
    await performNavigation("/x", { onStart() {}, onEnd() {}, onError });
    expect(onError).toHaveBeenCalled();
    expect(hrefSetter).toHaveBeenCalledWith("/x");
  });
});

describe("Navigation API path", () => {
  it("attachRouter uses the Navigation API when present and intercepts internal nav", () => {
    Object.defineProperty(globalThis, "location", {
      value: { origin: "http://localhost:3000", pathname: "/", search: "" },
      configurable: true
    });
    const listeners: Array<(e: unknown) => void> = [];
    const navMock = {
      addEventListener: (_t: string, l: (e: unknown) => void) => listeners.push(l),
      removeEventListener: vi.fn()
    };
    vi.stubGlobal("navigation", navMock);
    const handlers: RouterHandlers = { onStart: vi.fn(), onEnd: vi.fn(), onError: vi.fn() };

    const dispose = attachRouter(handlers);
    const event = fakeNavEvent();
    listeners[0]?.(event);
    expect(event.intercept).toHaveBeenCalledTimes(1);
    dispose();
    expect(navMock.removeEventListener).toHaveBeenCalled();
  });

  it("ignores non-interceptable and external navigations", () => {
    Object.defineProperty(globalThis, "location", {
      value: { origin: "http://localhost:3000", pathname: "/", search: "" },
      configurable: true
    });
    let listener: ((e: unknown) => void) | undefined;
    const navMock = {
      addEventListener: (_t: string, l: (e: unknown) => void) => {
        listener = l;
      },
      removeEventListener: vi.fn()
    };
    const handlers: RouterHandlers = { onStart: vi.fn(), onEnd: vi.fn(), onError: vi.fn() };
    attachNavigationApi(navMock as never, handlers);

    const blocked = fakeNavEvent({ canIntercept: false });
    listener?.(blocked);
    expect(blocked.intercept).not.toHaveBeenCalled();
  });

  it("leaves the navigate event of the kernel's own pushState alone, and intercepts the rest", () => {
    Object.defineProperty(globalThis, "location", {
      value: { origin: "http://localhost:3000", pathname: "/", search: "" },
      configurable: true
    });
    let listener: ((e: unknown) => void) | undefined;
    const navMock = {
      addEventListener: (_t: string, l: (e: unknown) => void) => {
        listener = l;
      },
      removeEventListener: vi.fn()
    };
    let ownPush = true;
    const handlers: RouterHandlers = { onStart: vi.fn(), onEnd: vi.fn(), onError: vi.fn() };
    attachNavigationApi(navMock as never, handlers, undefined, () => ownPush);

    const own = fakeNavEvent();
    listener?.(own);
    ownPush = false;
    const click = fakeNavEvent();
    listener?.(click);

    expect(own.intercept).not.toHaveBeenCalled();
    expect(click.intercept).toHaveBeenCalledTimes(1);
  });
});

describe("Navigation API intercept handlers", () => {
  it("same-page navigation scrolls to top via the intercept handler", async () => {
    Object.defineProperty(globalThis, "location", {
      value: { origin: "http://localhost:3000", pathname: "/about", search: "" },
      configurable: true
    });
    const scrollTo = vi.fn();
    vi.stubGlobal("scrollTo", scrollTo);
    const listener = attachAndCapture({ onStart: vi.fn(), onEnd: vi.fn(), onError: vi.fn() });
    const event = fakeNavEvent({ destination: { url: "http://localhost:3000/about" } });

    listener(event);
    await runIntercept(event);
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: "smooth" });
  });

  it("same-page navigation honours reduced-motion (scrolls INSTANT, not smooth)", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    Object.defineProperty(globalThis, "location", {
      value: { origin: "http://localhost:3000", pathname: "/about", search: "" },
      configurable: true
    });
    const scrollTo = vi.fn();
    vi.stubGlobal("scrollTo", scrollTo);
    const listener = attachAndCapture({ onStart: vi.fn(), onEnd: vi.fn(), onError: vi.fn() });
    const event = fakeNavEvent({ destination: { url: "http://localhost:3000/about" } });

    listener(event);
    await runIntercept(event);
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: "instant" });
  });

  it("query-only change fetches the new query (not treated as same-page)", async () => {
    Object.defineProperty(globalThis, "location", {
      value: { origin: "http://localhost:3000", pathname: "/search", search: "?q=a" },
      configurable: true
    });
    const scrollTo = vi.fn();
    vi.stubGlobal("scrollTo", scrollTo);
    const fetchSpy = vi.fn(() => Promise.resolve(new Response("<p>b</p>", { status: 200 })));
    vi.stubGlobal("fetch", fetchSpy);
    const onEnd = vi.fn();
    const listener = attachAndCapture({ onStart: vi.fn(), onEnd, onError: vi.fn() });
    const event = fakeNavEvent({ destination: { url: "http://localhost:3000/search?q=b" } });

    listener(event);
    await runIntercept(event);
    // /search?q=a → /search?q=b must fetch "?q=b" — not short-circuit to a scroll-to-top.
    expect(fetchSpy).toHaveBeenCalledWith("/search?q=b", { signal: event.signal });
    expect(onEnd).toHaveBeenCalledWith("<p>b</p>", "/search?q=b");
    expect(scrollTo).not.toHaveBeenCalledWith({ top: 0, behavior: "smooth" });
  });

  it("same-page check matches on pathname + search (identical query scrolls to top)", async () => {
    Object.defineProperty(globalThis, "location", {
      value: { origin: "http://localhost:3000", pathname: "/search", search: "?q=a" },
      configurable: true
    });
    const scrollTo = vi.fn();
    vi.stubGlobal("scrollTo", scrollTo);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const listener = attachAndCapture({ onStart: vi.fn(), onEnd: vi.fn(), onError: vi.fn() });
    const event = fakeNavEvent({ destination: { url: "http://localhost:3000/search?q=a" } });

    listener(event);
    await runIntercept(event);
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: "smooth" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("traverse navigation defers scroll restoration to the browser", async () => {
    Object.defineProperty(globalThis, "location", {
      value: { origin: "http://localhost:3000", pathname: "/", search: "" },
      configurable: true
    });
    vi.stubGlobal("scrollTo", vi.fn());
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("<p>x</p>", { status: 200 })))
    );
    const onEnd = vi.fn();
    const listener = attachAndCapture({ onStart: vi.fn(), onEnd, onError: vi.fn() });
    const event = fakeNavEvent({ navigationType: "traverse" });

    listener(event);
    await runIntercept(event);
    expect(onEnd).toHaveBeenCalledWith("<p>x</p>", "/about");
    expect(event.scroll).toHaveBeenCalledTimes(1);
  });

  it("push navigation hands off to navigate WITHOUT scrolling (scroll is the swap's job)", async () => {
    Object.defineProperty(globalThis, "location", {
      value: { origin: "http://localhost:3000", pathname: "/", search: "" },
      configurable: true
    });
    // Forward nav doesn't scroll in the router; the kernel scrolls to top as part of the
    // swap (just before the snapshot, after the fetch). See kernel.test for that assertion.
    const scrollTo = vi.fn();
    vi.stubGlobal("scrollTo", scrollTo);
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("<p>x</p>", { status: 200 })))
    );
    const onEnd = vi.fn();
    const listener = attachAndCapture({ onStart: vi.fn(), onEnd, onError: vi.fn() });
    const event = fakeNavEvent({ navigationType: "push" });

    listener(event);
    await runIntercept(event);
    expect(onEnd).toHaveBeenCalledWith("<p>x</p>", "/about");
    expect(scrollTo).not.toHaveBeenCalled();
  });

  // Bug: LIFF's liff.state redirect calls location.replace() and waits for a new document; a swap
  // in place leaves liff.init() pending forever and the app never boots.
  it("leaves a script location.replace to another page to the browser", () => {
    Object.defineProperty(globalThis, "location", {
      value: { origin: "http://localhost:3000", pathname: "/", search: "" },
      configurable: true
    });
    const listener = attachAndCapture({ onStart: vi.fn(), onEnd: vi.fn(), onError: vi.fn() });
    const event = fakeNavEvent({
      navigationType: "replace",
      userInitiated: false,
      destination: { url: "http://localhost:3000/about", sameDocument: false }
    });

    listener(event);
    expect(event.intercept).not.toHaveBeenCalled();
  });

  // Bug: WebKit reports `userInitiated: false` for a link tap. A tap on the open URL is a replace,
  // so the guard took it for a script and the browser loaded the whole page again.
  it("keeps a WebKit tap on a link to the open page in the document: scroll to top", async () => {
    Object.defineProperty(globalThis, "location", {
      value: { origin: "http://localhost:3000", pathname: "/mypage/", search: "" },
      configurable: true
    });
    const scrollTo = vi.fn();
    vi.stubGlobal("scrollTo", scrollTo);
    const onStart = vi.fn();
    const listener = attachAndCapture({ onStart, onEnd: vi.fn(), onError: vi.fn() });
    const event = fakeNavEvent({
      navigationType: "replace",
      userInitiated: false,
      sourceElement: {} as Element,
      destination: { url: "http://localhost:3000/mypage/", sameDocument: false }
    });

    listener(event);
    expect(event.intercept).toHaveBeenCalledOnce();
    await runIntercept(event);
    expect(scrollTo).toHaveBeenCalledOnce();
    expect(onStart).not.toHaveBeenCalled();
  });

  // Bug: `location.reload()` is a navigate event of type "reload" to the open URL. The router took
  // it for a same-page link and only scrolled to the top, so no reload ever loaded the page again
  // (the reload after a failed render chunk, an app's own retry).
  it("leaves location.reload() to the browser: a reload loads a new document", () => {
    Object.defineProperty(globalThis, "location", {
      value: { origin: "http://localhost:3000", pathname: "/mypage/", search: "" },
      configurable: true
    });
    const listener = attachAndCapture({ onStart: vi.fn(), onEnd: vi.fn(), onError: vi.fn() });
    const event = fakeNavEvent({
      navigationType: "reload",
      userInitiated: false,
      destination: { url: "http://localhost:3000/mypage/", sameDocument: false }
    });

    listener(event);
    expect(event.intercept).not.toHaveBeenCalled();
  });

  // Each row breaks one condition of the script-replace guard; each must still be swapped.
  it.each([
    {
      name: "a link a script clicks (a push)",
      navigationType: "push",
      userInitiated: false,
      sameDocument: false
    },
    {
      name: "a replace the person started",
      navigationType: "replace",
      userInitiated: true,
      sameDocument: false
    },
    {
      name: "a script replace inside the document",
      navigationType: "replace",
      userInitiated: false,
      sameDocument: true
    }
  ])("still swaps $name", ({ navigationType, userInitiated, sameDocument }) => {
    Object.defineProperty(globalThis, "location", {
      value: { origin: "http://localhost:3000", pathname: "/", search: "" },
      configurable: true
    });
    const listener = attachAndCapture({ onStart: vi.fn(), onEnd: vi.fn(), onError: vi.fn() });
    const event = fakeNavEvent({
      navigationType,
      userInitiated,
      destination: { url: "http://localhost:3000/about", sameDocument }
    });

    listener(event);
    expect(event.intercept).toHaveBeenCalledOnce();
  });

  it("threads navEvent.signal into the default navigate's fetch", async () => {
    Object.defineProperty(globalThis, "location", {
      value: { origin: "http://localhost:3000", pathname: "/" },
      configurable: true
    });
    const fetchSpy = vi.fn(() => Promise.resolve(new Response("<p>x</p>", { status: 200 })));
    vi.stubGlobal("fetch", fetchSpy);
    const listener = attachAndCapture({ onStart: vi.fn(), onEnd: vi.fn(), onError: vi.fn() });
    const controller = new AbortController();
    const event = fakeNavEvent({ signal: controller.signal });

    listener(event);
    await runIntercept(event);
    expect(fetchSpy).toHaveBeenCalledWith("/about", { signal: controller.signal });
  });
});

describe("superseded navigation (rapid back→forward race)", () => {
  it("a stale swap that resolves LAST never lands — only the live navigation swaps", async () => {
    const hrefSetter = vi.fn();
    Object.defineProperty(globalThis, "location", {
      value: {
        origin: "http://localhost:3000",
        pathname: "/",
        search: "",
        get href() {
          return "";
        },
        set href(v: string) {
          hrefSetter(v);
        }
      },
      configurable: true
    });
    // Each fetch hangs until its release function is called — resolution order is ours.
    const release: Array<(html: string) => void> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>(resolve => {
            release.push((html: string) => resolve(new Response(html, { status: 200 })));
          })
      )
    );
    const onEnd = vi.fn();
    const listener = attachAndCapture({ onStart: vi.fn(), onEnd, onError: vi.fn() });

    // Back navigation A begins (its URL commits, fetch in flight)…
    const abortA = new AbortController();
    const eventA = fakeNavEvent({
      navigationType: "traverse",
      destination: { url: "http://localhost:3000/page-a" },
      signal: abortA.signal
    });
    listener(eventA);
    const pendingA = runIntercept(eventA);

    // …then a rapid forward B supersedes it: the browser aborts A's signal and
    // dispatches B's navigate event.
    abortA.abort();
    const eventB = fakeNavEvent({
      navigationType: "traverse",
      destination: { url: "http://localhost:3000/page-b" },
      signal: new AbortController().signal
    });
    listener(eventB);
    const pendingB = runIntercept(eventB);

    // B's fetch resolves first; A's STALE fetch resolves last (the racy ordering).
    release[1]?.("<p>B</p>");
    await pendingB;
    release[0]?.("<p>A</p>");
    await pendingA;

    // Last-write-wins is dead: only the live navigation swapped; the stale one
    // neither swapped, nor restored scroll, nor fell back to a full reload.
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(onEnd).toHaveBeenCalledWith("<p>B</p>", "/page-b");
    expect(eventB.scroll).toHaveBeenCalledTimes(1);
    expect(eventA.scroll).not.toHaveBeenCalled();
    expect(hrefSetter).not.toHaveBeenCalled();
  });
});

describe("superseded navigation via History fallback (rapid popstate race)", () => {
  it("a stale swap that resolves LAST never lands — only the live navigation swaps", async () => {
    const hrefSetter = vi.fn();
    const loc = {
      origin: "http://localhost:3000",
      pathname: "/page-a",
      search: "",
      get href() {
        return "";
      },
      set href(v: string) {
        hrefSetter(v);
      }
    };
    Object.defineProperty(globalThis, "location", { value: loc, configurable: true });
    const scrollTo = vi.fn();
    vi.stubGlobal("scrollTo", scrollTo);
    // B has a saved scroll position — if the stale navigation poked restoration it
    // would re-restore it, so the scrollTo call count exposes the guard.
    sessionStorage.setItem("spa:scroll:/page-b", "111");
    // Each fetch hangs until its release function is called — resolution order is ours.
    const release: Array<(html: string) => void> = [];
    const fetchSpy = vi.fn(
      (_path: string, _options?: { signal?: AbortSignal }) =>
        new Promise<Response>(resolve => {
          release.push((html: string) => resolve(new Response(html, { status: 200 })));
        })
    );
    vi.stubGlobal("fetch", fetchSpy);
    const onEnd = vi.fn();
    const dispose = attachHistoryFallback({ onStart() {}, onEnd, onError() {} });

    // Back navigation A begins (popstate fired, fetch in flight)…
    globalThis.dispatchEvent(new Event("popstate"));
    // …then a rapid forward B supersedes it: the fallback aborts A's controller
    // and starts B's fetch-and-swap.
    loc.pathname = "/page-b";
    globalThis.dispatchEvent(new Event("popstate"));
    expect(fetchSpy.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);

    // B's fetch resolves first; its swap lands and its scroll position is restored.
    release[1]?.("<p>B</p>");
    await vi.waitFor(() => expect(scrollTo).toHaveBeenCalledWith(0, 111));
    // A's STALE fetch resolves last (the racy ordering); let its chain fully settle.
    release[0]?.("<p>A</p>");
    await new Promise<void>(resolve => setTimeout(resolve, 0));

    // Last-write-wins is dead: only the live navigation swapped; the stale one
    // neither swapped, nor restored scroll, nor fell back to a full reload.
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(onEnd).toHaveBeenCalledWith("<p>B</p>", "/page-b");
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(hrefSetter).not.toHaveBeenCalled();
    dispose();
  });
});
