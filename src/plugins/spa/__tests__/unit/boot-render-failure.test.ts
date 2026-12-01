// @vitest-environment happy-dom
import type { Log } from "@moku-labs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Api as HeadApi } from "../../../head/types";
import type { RouteDefinition, RouterApi } from "../../../router/types";
import { createIsland } from "../../islands";
import { initSpa } from "../../kernel";
import { createState } from "../../state";
import type { SpaRequire } from "../../types";

afterEach(() => {
  document.body.innerHTML = "";
  sessionStorage.clear();
  vi.restoreAllMocks();
});

describe("boot render that throws", () => {
  it("logs spa:boot-render, never reloads, still mounts the served shell's islands", async () => {
    const reload = vi.spyOn(location, "reload").mockImplementation(() => {});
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
    // The chunk loads fine here: the route's own render throws, which a reload cannot fix.
    const route = {
      pattern: "/b/{id}/",
      _meta: {},
      _handlers: {
        render: () => {
          throw new Error("route render failed");
        }
      }
    } as unknown as RouteDefinition;
    const router = {
      mode: () => "spa",
      match: () => ({ params: { id: "x" }, route })
    } as unknown as RouterApi;
    const head = { render: () => "<title></title>" } as unknown as HeadApi;
    initSpa({
      state,
      config: {},
      require: (plugin => (plugin.name === "router" ? router : head)) as SpaRequire,
      has: () => false,
      emit: vi.fn(),
      log
    });

    state.kernel?.boot();

    await vi.waitFor(() =>
      expect(document.querySelector("[data-island=mark]")?.textContent).toBe("mounted")
    );
    expect(error).toHaveBeenCalledWith(
      "spa:boot-render",
      { url: expect.any(String) },
      expect.any(Error)
    );
    expect(reload).not.toHaveBeenCalled();
    state.kernel?.dispose();
  });
});
