// @vitest-environment happy-dom
import type { Log } from "@moku-labs/common";
import { h } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Api as HeadApi } from "../../../head/types";
import type { RouteDefinition, RouterApi } from "../../../router/types";
import { createIsland, scanAndMount, unmountAll } from "../../islands";
import { initSpa } from "../../kernel";
import { createState } from "../../state";
import type { SpaRequire, SpaState } from "../../types";

// The lazy `./render` chunk fails to load while `chunk.fail` is set, the way WebKit rejects the
// `import()` on a dropped network ("TypeError: Importing a module script failed.").
const chunk = vi.hoisted(() => ({ fail: true }));
vi.mock("../../render", async importOriginal => {
  if (chunk.fail) throw new TypeError("Importing a module script failed.");
  return importOriginal();
});

/**
 * A spa state whose log records every error.
 *
 * @returns The state and its `log.error` spy.
 * @example
 * const { state, error } = loggedState();
 */
function loggedState(): { state: SpaState; error: ReturnType<typeof vi.fn> } {
  const state = createState({ global: {}, config: {} });
  const error = vi.fn();
  state.log = { error, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as Log.LogApi;
  return { state, error };
}

/**
 * Let the mount, the import and its catch settle.
 *
 * @example
 * await flush();
 */
async function flush(): Promise<void> {
  for (let index = 0; index < 10; index += 1) await new Promise(resolve => setTimeout(resolve, 0));
}

afterEach(() => {
  document.body.innerHTML = "";
});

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

// Runs first: the render module is cached by the mock once a load succeeds.
describe("boot render chunk load failure", () => {
  it("logs spa:boot-render and still mounts the served shell's islands", async () => {
    const { unhandled, stop } = watchUnhandled();
    document.body.innerHTML = `<main><section id="page"><div data-island="mark"></div></section></main>`;
    const state = createState({ global: {}, config: {} });
    const error = vi.fn();
    const log = { error, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as unknown as Log.LogApi;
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
      "spa:boot-render",
      { url: expect.any(String) },
      expect.any(Error)
    );
    await flush();
    expect(unhandled).toEqual([]);
    state.kernel?.dispose();
    stop();
  });
});

describe("island render chunk load failure", () => {
  it("reports the failure through log.error, never as an unhandled rejection, and retries on the next mount", async () => {
    const { unhandled, stop } = watchUnhandled();
    const emit = vi.fn();
    const { state, error } = loggedState();
    state.registeredIslands.set("card", createIsland("card", { render: () => h("b", {}, "ok") }));

    // 1. The chunk fails: the mount settles, log.error names the island, nothing is unhandled.
    document.body.innerHTML = `<div data-island="card"></div>`;
    scanAndMount(state, emit, "main");
    const first = [...state.instances.values()][0];
    await expect(first?.mountPromise).resolves.toBeUndefined();
    await flush();
    expect(error).toHaveBeenCalledWith("spa:render-chunk", { island: "card" }, expect.any(Error));
    expect(unhandled).toEqual([]);
    expect(document.body.textContent).toBe("");

    // 2. The network is back: the next mount loads the chunk again and renders.
    chunk.fail = false;
    unmountAll(state, emit);
    document.body.innerHTML = `<div data-island="card"></div>`;
    scanAndMount(state, emit, "main");
    await [...state.instances.values()][0]?.mountPromise;
    await flush();
    expect(document.body.textContent).toBe("ok");
    expect(unhandled).toEqual([]);
    stop();
  });
});
