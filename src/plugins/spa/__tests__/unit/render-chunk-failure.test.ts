// @vitest-environment happy-dom
import type { Log } from "@moku-labs/common";
import { h } from "preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Api as HeadApi } from "../../../head/types";
import type { RouteDefinition, RouterApi } from "../../../router/types";
import { RENDER_CHUNK_RELOAD_KEY } from "../../chunk-failure";
import { createIsland, scanAndMount, unmountAll } from "../../islands";
import { initSpa } from "../../kernel";
import { createState } from "../../state";
import type { SpaRequire, SpaState } from "../../types";

// The lazy `./render` chunk always fails to load, the way WebKit rejects the `import()` on a
// dropped network ("TypeError: Importing a module script failed.") and keeps rejecting it.
vi.mock("../../render", () => {
  throw new TypeError("Importing a module script failed.");
});

/**
 * A log whose `error` is a spy.
 *
 * @returns The log and its `error` spy.
 * @example
 * const { log, error } = spyLog();
 */
function spyLog(): { log: Log.LogApi; error: ReturnType<typeof vi.fn> } {
  const error = vi.fn();
  const log = { error, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as Log.LogApi;
  return { log, error };
}

/**
 * A spa state whose log records every error.
 *
 * @returns The state and its `log.error` spy.
 * @example
 * const { state, error } = loggedState();
 */
function loggedState(): { state: SpaState; error: ReturnType<typeof vi.fn> } {
  const state = createState({ global: {}, config: {} });
  const { log, error } = spyLog();
  state.log = log;
  return { state, error };
}

/**
 * Mount one render island named `card` and wait for its mount to settle.
 *
 * @param state - The spa state.
 * @example
 * await mountCard(state);
 */
async function mountCard(state: SpaState): Promise<void> {
  unmountAll(state, vi.fn());
  document.body.innerHTML = `<div data-island="card"></div>`;
  scanAndMount(state, vi.fn(), "main");
  await [...state.instances.values()][0]?.mountPromise;
}

/**
 * Collect every unhandled rejection until the returned stop function runs.
 *
 * @returns The collected reasons and the stop function.
 * @example
 * const { unhandled, stop } = watchUnhandled();
 */
function watchUnhandled(): { unhandled: unknown[]; stop: () => void } {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  return { unhandled, stop: () => process.off("unhandledRejection", onUnhandled) };
}

let reload: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  sessionStorage.clear();
  reload = vi.spyOn(location, "reload").mockImplementation(() => {});
});

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("boot render chunk load failure", () => {
  it("logs spa:render-chunk, reloads once, still mounts the served shell's islands", async () => {
    const { unhandled, stop } = watchUnhandled();
    document.body.innerHTML = `<main><section id="page"><div data-island="mark"></div></section></main>`;
    const state = createState({ global: {}, config: {} });
    const { log, error } = spyLog();
    state.registeredIslands.set(
      "mark",
      createIsland("mark", {
        onMount: ctx => {
          ctx.el.textContent = "mounted";
        }
      })
    );
    const route = {
      pattern: "/b/{id}/",
      _meta: {},
      _handlers: { render: () => h("p", {}, "board") }
    } as RouteDefinition;
    const router = {
      mode: () => "spa",
      match: () => ({ params: { id: "x" }, route })
    } as unknown as RouterApi;
    const head = { render: () => "<title></title>" } as unknown as HeadApi;
    // initSpa, not createSpaKernel: the log reaches the kernel only through the init binding.
    initSpa({
      state,
      config: {},
      require: (plugin => (plugin.name === "router" ? router : head)) as SpaRequire,
      has: () => false,
      emit: vi.fn(),
      log
    });

    state.kernel?.boot();

    // The boot render is fire-and-forget: wait for the fallback mount, not a fixed tick count.
    await vi.waitFor(() =>
      expect(document.querySelector("[data-island=mark]")?.textContent).toBe("mounted")
    );
    expect(error).toHaveBeenCalledWith(
      "spa:render-chunk",
      { url: expect.any(String), reload: true },
      expect.any(Error)
    );
    expect(reload).toHaveBeenCalledTimes(1);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(unhandled).toEqual([]);
    state.kernel?.dispose();
    stop();
  });
});

describe("island render chunk load failure", () => {
  it("logs spa:render-chunk and reloads once per session, never as an unhandled rejection", async () => {
    const { unhandled, stop } = watchUnhandled();
    const { state, error } = loggedState();
    state.registeredIslands.set("card", createIsland("card", { render: () => h("b", {}, "ok") }));

    // 1. The first failure of the session reloads the page.
    await mountCard(state);
    expect(error).toHaveBeenLastCalledWith(
      "spa:render-chunk",
      { island: "card", reload: true },
      expect.any(Error)
    );
    expect(reload).toHaveBeenCalledTimes(1);

    // 2. The chunk still fails after that reload: logged, no second reload, so no loop.
    await mountCard(state);
    expect(error).toHaveBeenLastCalledWith(
      "spa:render-chunk",
      { island: "card", reload: false },
      expect.any(Error)
    );
    expect(reload).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(RENDER_CHUNK_RELOAD_KEY)).toBe("1");

    await new Promise(resolve => setTimeout(resolve, 0));
    expect(unhandled).toEqual([]);
    stop();
  });

  it("waits for the network before the reload when offline", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const { state } = loggedState();
    state.registeredIslands.set("card", createIsland("card", { render: () => h("b", {}, "ok") }));

    await mountCard(state);
    expect(reload).not.toHaveBeenCalled();

    dispatchEvent(new Event("online"));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("never reloads without sessionStorage, so a gone chunk cannot loop the page", async () => {
    // A private window or blocked site data: reading sessionStorage throws.
    vi.stubGlobal("sessionStorage", undefined);
    const { state, error } = loggedState();
    state.registeredIslands.set("card", createIsland("card", { render: () => h("b", {}, "ok") }));

    await mountCard(state);
    expect(reload).not.toHaveBeenCalled();
    expect(error).toHaveBeenLastCalledWith(
      "spa:render-chunk",
      { island: "card", reload: false },
      expect.any(Error)
    );
  });
});
