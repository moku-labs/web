// @vitest-environment happy-dom
/**
 * @file Unit tests for `@moku-labs/web/testing` (the island test harness) — which
 * double as end-to-end coverage of the plugin-mirror island API: typed per-instance
 * state, the ctx.set → render scheduler, declarative delegated events + auto-teardown,
 * ctx.cleanup, the cross-island api seam, route/nav, and emit capture.
 */
import { h } from "preact";
import { afterEach, describe, expect, it } from "vitest";
import { createIsland } from "../../src/plugins/spa/islands";
import { mountIsland, renderIsland } from "../../src/testing";

afterEach(() => {
  document.body.innerHTML = "";
});

type CounterState = { count: number; label: string };
type CounterApi = { bump: () => void };

/** A string-render island exercising state + render + events + api + async-ish onMount. */
function makeCounter() {
  return createIsland<CounterState, CounterApi>("counter", {
    state: () => ({ count: 0, label: "idle" }),
    onMount: ctx => ctx.set({ label: "ready" }),
    render: s =>
      `<button data-inc>+</button><output data-count>${s.count}</output><span data-label>${s.label}</span>`,
    events: { "click [data-inc]": ctx => ctx.set(prev => ({ count: prev.count + 1 })) },
    api: ctx => ({ bump: () => ctx.set(prev => ({ count: prev.count + 1 })) })
  });
}

describe("mountIsland — state, render & events", () => {
  it("exposes typed state, renders it, and updates on a delegated event", async () => {
    const handle = mountIsland<CounterState, CounterApi>(makeCounter());
    await handle.settle();

    expect(handle.state).toEqual({ count: 0, label: "ready" });
    expect(handle.el.querySelector("[data-count]")?.textContent).toBe("0");
    expect(handle.el.querySelector("[data-label]")?.textContent).toBe("ready");

    handle.fire("click [data-inc]");
    handle.flush();
    expect(handle.state?.count).toBe(1);
    expect(handle.el.querySelector("[data-count]")?.textContent).toBe("1");
  });

  it("exposes the island's registered api and re-renders on api-driven state change", async () => {
    const handle = mountIsland<CounterState, CounterApi>(makeCounter());
    await handle.settle();

    handle.api?.bump();
    handle.flush();
    expect(handle.state?.count).toBe(1);
    expect(handle.el.querySelector("[data-count]")?.textContent).toBe("1");
  });

  it("batches multiple ctx.set calls in one tick into a single render", async () => {
    let renders = 0;
    const counted = createIsland<{ n: number }, { add(): void }>("counted", {
      state: () => ({ n: 0 }),
      render: s => {
        renders += 1;
        return `<i>${s.n}</i>`;
      },
      api: ctx => ({ add: () => ctx.set(prev => ({ n: prev.n + 1 })) })
    });
    const handle = mountIsland<{ n: number }, { add(): void }>(counted);
    await handle.settle();
    const baseline = renders;

    handle.api?.add();
    handle.api?.add();
    handle.api?.add();
    await Promise.resolve(); // let the single scheduled microtask render run

    expect(handle.state?.n).toBe(3);
    expect(renders - baseline).toBe(1); // three sets coalesced into one render
  });

  // Bug caught: Preact's render behind a lazy `import()` again. The first VNode commit then waits
  // for a chunk, and never happens when that chunk fails to load (LINE WebView on iOS).
  it("commits the first VNode render in the same tick, with no chunk to wait for", () => {
    const list = createIsland<{ items: string[] }>("vlist", {
      state: () => ({ items: [] }),
      onMount: ctx => ctx.set({ items: ["a", "b", "c"] }),
      render: s => h("ul", {}, ...s.items.map(item => h("li", { "data-item": "" }, item)))
    });
    const handle = mountIsland<{ items: string[] }>(list);
    handle.flush();
    expect(handle.el.querySelectorAll("[data-item]")).toHaveLength(3);
  });
});

describe("mountIsland — teardown & cross-island api", () => {
  it("runs ctx.cleanup and removes delegated listeners on unmount", () => {
    let clicks = 0;
    let disposed = 0;
    const island = createIsland("teardown", {
      onMount: ctx => ctx.cleanup(() => (disposed += 1)),
      events: { "click [data-x]": () => (clicks += 1) }
    });
    const handle = mountIsland(island, { html: `<button data-x>x</button>` });

    handle.fire("click [data-x]");
    expect(clicks).toBe(1);

    handle.unmount();
    expect(disposed).toBe(1);

    handle.fire("click [data-x]");
    expect(clicks).toBe(1); // listener was removed on destroy
  });

  it("resolves a stubbed sibling api via ctx.island (options.islands)", () => {
    let pong = "";
    const consumer = createIsland("consumer", {
      onMount: ctx => {
        pong = ctx.island<{ ping(): string }>("provider")?.ping() ?? "";
      }
    });
    mountIsland(consumer, { islands: { provider: { ping: () => "pong" } } });
    expect(pong).toBe("pong");
  });

  it("resolves ctx.require from options.plugins; a missing stub throws naming the plugin", () => {
    const probe = { name: "probe" } as never;
    const other = { name: "other" } as never;
    let pong = "";
    const consumer = createIsland("require-consumer", {
      onMount: ctx => {
        pong = (ctx.require(probe) as { ping(): string }).ping();
      }
    });
    mountIsland(consumer, { plugins: { probe: { ping: () => "pong" } } });
    expect(pong).toBe("pong");

    const missing = createIsland("require-missing", {
      onMount: ctx => {
        ctx.require(other);
      }
    });
    expect(() => mountIsland(missing, { plugins: { probe: {} } })).toThrow(
      '[web] mountIsland: no stub for plugin "other".\n  Pass it in options.plugins.'
    );
    expect(() => mountIsland(missing)).toThrow(/no stub for plugin "other"/);
  });

  it("renderIsland's base ctx.require throws naming the plugin unless overridden", () => {
    const probe = { name: "probe" } as never;
    const view = (_: object, ctx: { require: (plugin: never) => unknown }) => {
      ctx.require(probe);
      return "<i></i>";
    };
    expect(() => renderIsland(view as never, { state: {} })).toThrow(
      '[web] mountIsland: no stub for plugin "probe".\n  Pass it in options.plugins.'
    );
    const result = renderIsland(view as never, {
      state: {},
      ctx: { require: (() => ({})) as never }
    });
    expect(result.html()).toBe("<i></i>");
  });

  it("registers the island's own api so it resolves by name", () => {
    const provider = createIsland<object, { ping(): string }>("provider", {
      api: () => ({ ping: () => "pong" })
    });
    const handle = mountIsland<object, { ping(): string }>(provider);
    expect(handle.api?.ping()).toBe("pong");
  });

  it("captures spa:island-mount / -unmount emits", () => {
    const handle = mountIsland(createIsland("plain", {}));
    expect(handle.emitted.map(entry => entry.event)).toContain("spa:island-mount");
    handle.unmount();
    expect(handle.emitted.map(entry => entry.event)).toContain("spa:island-unmount");
  });
});

describe("mountIsland — route & navigation", () => {
  it("passes the route slice and fires onNavEnd on a persistent island", () => {
    const seen: string[] = [];
    const nav = createIsland("nav", {
      onMount: ctx => seen.push(`mount:${ctx.locale}:${ctx.params.id ?? ""}`),
      onNavEnd: ctx => seen.push(`navend:${ctx.params.id ?? ""}`)
    });
    const handle = mountIsland(nav, { persistent: true, params: { id: "1" }, locale: "en" });

    handle.navEnd({ params: { id: "2" } });
    expect(seen).toEqual(["mount:en:1", "navend:2"]);
  });
});

describe("renderIsland — pure view tier", () => {
  it("renders a pure view from fixture state with no kernel", () => {
    const result = renderIsland<{ items: string[] }>(
      s => h("ul", {}, ...s.items.map(item => h("li", { "data-i": "" }, item))),
      { state: { items: ["x", "y", "z"] } }
    );
    expect(result.host.querySelectorAll("[data-i]")).toHaveLength(3);
    expect(result.html()).toContain("x");
    expect(result.find("[data-i]")).not.toBeNull();

    result.unmount();
    expect(result.host.isConnected).toBe(false);
  });
});
