import { describe, expect, it, vi } from "vitest";
import type { BundleRunner } from "../../phases/bundle";
import { bundle, envDefines, staticEntryChunks } from "../../phases/bundle";
import { makeCtx } from "../helpers";

describe("build/phases/bundle", () => {
  it("invokes the bundler with correct entrypoints + minify flag (CSS and JS separately)", async () => {
    const runner = vi.fn(async (opts: Parameters<BundleRunner>[0]) => ({
      success: true,
      outputs: [{ path: `out/${opts.entrypoints[0]}-abc123.out`, kind: "entry-point" }]
    }));
    const ctx = makeCtx({ config: { outDir: "./dist", minify: false } });
    await bundle(ctx, {
      runner,
      cssEntrypoints: ["styles.css"],
      jsEntrypoints: ["main.ts"]
    });
    expect(runner).toHaveBeenCalledTimes(2);
    // Separate CSS + JS passes (mixed-entrypoint segfault avoidance).
    expect(runner.mock.calls[0]?.[0].entrypoints).toEqual(["styles.css"]);
    expect(runner.mock.calls[1]?.[0].entrypoints).toEqual(["main.ts"]);
    // minify flag honored.
    expect(runner.mock.calls[0]?.[0].minify).toBe(false);
  });

  it("enables code splitting + an explicit browser target on every pass", async () => {
    // Regression: `Bun.build` defaults to splitting:false, which INLINED local
    // dynamic imports — the spa lazy render chunk (Preact `render`) and the data
    // plugin's node-only writer (with a silently shimmed node:fs/promises) shipped
    // in every deployed client bundle instead of being split into lazy chunks.
    const runner = vi.fn(async (_opts: Parameters<BundleRunner>[0]) => ({
      success: true,
      outputs: []
    }));
    const ctx = makeCtx({ config: { outDir: "./dist", minify: false } });
    await bundle(ctx, { runner, cssEntrypoints: ["styles.css"], jsEntrypoints: ["main.ts"] });
    expect(runner).toHaveBeenCalledTimes(2);
    for (const call of runner.mock.calls) {
      expect(call[0].splitting).toBe(true);
      expect(call[0].target).toBe("browser");
    }
  });

  it("caches hashed asset paths in state.buildCache keyed by kind (web-relative to outDir)", async () => {
    const runner = vi.fn(async () => ({
      success: true,
      outputs: [{ path: "dist/assets/styles-9f8e.css", kind: "entry-point" }]
    }));
    const ctx = makeCtx({ config: { outDir: "./dist", minify: true } });
    await bundle(ctx, { runner, cssEntrypoints: ["styles.css"], jsEntrypoints: [] });
    const css = ctx.state.buildCache.get("css") as Record<string, string>;
    // Stored RELATIVE to outDir ("assets/…"), NOT the raw runner path — `buildAssetTags`
    // prepends "/" to make a valid root-absolute URL.
    expect(css).toEqual({ "styles-9f8e.css": "assets/styles-9f8e.css" });
    // JS pass had no entrypoints → not invoked, nothing cached.
    expect(ctx.state.buildCache.has("js")).toBe(false);
  });

  it("normalizes an ABSOLUTE runner output path to a web-relative asset path", async () => {
    // Regression: Bun.build returns absolute paths. Storing them verbatim produced a broken
    // protocol-relative URL ("//Users/.../main.css") that no browser could load.
    const runner = vi.fn(async () => ({
      success: true,
      outputs: [{ path: "/Users/me/proj/dist/assets/main-abc123.css", kind: "entry-point" }]
    }));
    const ctx = makeCtx({ config: { outDir: "/Users/me/proj/dist", minify: true } });
    await bundle(ctx, { runner, cssEntrypoints: ["styles.css"], jsEntrypoints: [] });
    const css = ctx.state.buildCache.get("css") as Record<string, string>;
    expect(css).toEqual({ "main-abc123.css": "assets/main-abc123.css" });
    // No leading slash → "/" + value is a single-slash root-absolute URL.
    expect(Object.values(css)[0]?.startsWith("/")).toBe(false);
  });

  it("excludes lazy split chunks from the recorded asset manifest (entry stays)", async () => {
    // With splitting on, the runner emits chunk artifacts alongside the entry. The
    // manifest feeds the pages phase's <script> injection — recording a chunk would
    // eagerly load it on every page, defeating the lazy split.
    const runner = vi.fn(async () => ({
      success: true,
      outputs: [
        { path: "dist/assets/main.js", kind: "entry-point" },
        { path: "dist/assets/chunk-render-1a2b.js", kind: "chunk" },
        { path: "dist/assets/chunk-writer-3c4d.js", kind: "chunk" }
      ]
    }));
    const ctx = makeCtx({ config: { outDir: "./dist", minify: true } });
    await bundle(ctx, { runner, cssEntrypoints: [], jsEntrypoints: ["main.ts"] });
    const js = ctx.state.buildCache.get("js") as Record<string, string>;
    expect(js).toEqual({ "main.js": "assets/main.js" });
  });

  // Bug: a file the bundle imports `with { type: "file" }` (a stylesheet loaded later) came out as
  // an "asset" artifact, landed in the manifest and was injected as `<script type="module">`: the
  // browser fetched it at once. Source maps likewise.
  it("records only entry points: assets and source maps get no tag", async () => {
    const runner = vi.fn(async () => ({
      success: true,
      outputs: [
        { path: "dist/assets/spa-ab12.js", kind: "entry-point" },
        { path: "dist/assets/fonts-9f8e.css", kind: "asset" },
        { path: "dist/assets/spa-ab12.js.map", kind: "sourcemap" }
      ]
    }));
    const ctx = makeCtx({ config: { outDir: "./dist", minify: true } });
    await bundle(ctx, { runner, cssEntrypoints: [], jsEntrypoints: ["spa.ts"] });
    expect(ctx.state.buildCache.get("js")).toEqual({ "spa-ab12.js": "assets/spa-ab12.js" });
  });

  // Bug (2.4.25): the stylesheet Bun builds from the CSS an entry imports is also kind "asset", so
  // the entry-points-only filter dropped it and no page had its <link>. Bun tells the two apart by
  // loader: the entry's loader for the entry CSS, "file" for an import `with { type: "file" }`.
  it('tags the entry\'s own stylesheet, not a file imported with { type: "file" }', async () => {
    const runner = vi.fn(async () => ({
      success: true,
      outputs: [
        { path: "dist/assets/main-ab12.js", kind: "entry-point", loader: "ts" },
        { path: "dist/assets/main-cd34.css", kind: "asset", loader: "ts" },
        { path: "dist/assets/fonts-9f8e.css", kind: "asset", loader: "file" }
      ]
    }));
    const ctx = makeCtx({ config: { outDir: "./dist", minify: true } });
    await bundle(ctx, { runner, cssEntrypoints: [], jsEntrypoints: ["main.ts"] });
    expect(ctx.state.buildCache.get("js")).toEqual({
      "main-ab12.js": "assets/main-ab12.js",
      "main-cd34.css": "assets/main-cd34.css"
    });
  });

  it("requests content-hashed naming for EVERY output kind (entry points included)", async () => {
    // Bun's default naming only hashes chunks/assets — entry points keep stable
    // names ("main.css"), which a CDN/browser can cache stale across deploys.
    // Fingerprinted entry names are what make the immutable cache rules safe.
    const runner = vi.fn(async (_opts: Parameters<BundleRunner>[0]) => ({
      success: true,
      outputs: []
    }));
    const ctx = makeCtx({ config: { outDir: "./dist", minify: true } });
    await bundle(ctx, { runner, cssEntrypoints: ["styles.css"], jsEntrypoints: ["main.ts"] });
    expect(runner).toHaveBeenCalledTimes(2);
    for (const call of runner.mock.calls) {
      expect(call[0].naming).toEqual({
        entry: "[dir]/[name]-[hash].[ext]",
        chunk: "chunk-[hash].[ext]",
        asset: "[name]-[hash].[ext]"
      });
    }
  });

  it("turns every build.env name into a bundle constant on both passes", async () => {
    // A branch on an env constant is dead-code eliminated with its dynamic import chunk.
    const runner = vi.fn(async (_opts: Parameters<BundleRunner>[0]) => ({
      success: true,
      outputs: []
    }));
    const ctx = makeCtx({
      config: { outDir: "./dist", minify: true, env: ["MOKU_TEST_UNSET_FLAG"] }
    });
    await bundle(ctx, { runner, cssEntrypoints: ["styles.css"], jsEntrypoints: ["main.ts"] });
    const define = {
      "import.meta.env": '{"MOKU_TEST_UNSET_FLAG":""}',
      "process.env.MOKU_TEST_UNSET_FLAG": '""',
      "import.meta.env.MOKU_TEST_UNSET_FLAG": '""'
    };
    expect(runner.mock.calls.map(call => call[0].define)).toEqual([define, define]);
  });

  it("passes no constants without build.env", async () => {
    const runner = vi.fn(async (_opts: Parameters<BundleRunner>[0]) => ({
      success: true,
      outputs: []
    }));
    const ctx = makeCtx({ config: { outDir: "./dist", minify: true } });
    await bundle(ctx, { runner, cssEntrypoints: ["styles.css"], jsEntrypoints: ["main.ts"] });
    expect(runner.mock.calls.map(call => call[0].define)).toEqual([{}, {}]);
  });

  it("marks font url() globs external on the CSS pass only (JS pass bundles everything)", async () => {
    // Regression: Bun's CSS bundler cannot emit url() assets as files — every
    // resolvable font reference was inlined as a base64 data URI, shipping a
    // site's whole vendored font set (every weight + subset) render-blocking in
    // the stylesheet. External font globs pass the URLs through verbatim; the
    // JS pass keeps an empty list because an external import in a JS bundle
    // would be an unresolvable module at runtime.
    const runner = vi.fn(async (_opts: Parameters<BundleRunner>[0]) => ({
      success: true,
      outputs: []
    }));
    const ctx = makeCtx({ config: { outDir: "./dist", minify: true } });
    await bundle(ctx, { runner, cssEntrypoints: ["styles.css"], jsEntrypoints: ["main.ts"] });
    expect(runner).toHaveBeenCalledTimes(2);
    expect(runner.mock.calls[0]?.[0].external).toEqual([
      "*.woff2",
      "*.woff",
      "*.ttf",
      "*.otf",
      "*.eot"
    ]);
    expect(runner.mock.calls[1]?.[0].external).toEqual([]);
  });

  it("records the COMPLETE per-kind output list (chunks included) under `<kind>:outputs`", async () => {
    // The embeddable manifest excludes chunks, but the cache-headers phase needs
    // EVERY fingerprinted file to emit its per-file immutable rule.
    const runner = vi.fn(async () => ({
      success: true,
      outputs: [
        { path: "dist/assets/spa-abc1.js", kind: "entry-point" },
        { path: "dist/assets/chunk-def2.js", kind: "chunk" }
      ]
    }));
    const ctx = makeCtx({ config: { outDir: "./dist", minify: true } });
    await bundle(ctx, { runner, cssEntrypoints: [], jsEntrypoints: ["main.ts"] });
    expect(ctx.state.buildCache.get("js:outputs")).toEqual([
      "assets/spa-abc1.js",
      "assets/chunk-def2.js"
    ]);
    expect(ctx.state.buildCache.get("js")).toEqual({ "spa-abc1.js": "assets/spa-abc1.js" });
  });

  it("runs the CSS + JS passes concurrently (both in flight before either resolves)", async () => {
    let active = 0;
    let peak = 0;
    const runner = vi.fn(async (_opts: Parameters<BundleRunner>[0]) => {
      active += 1;
      peak = Math.max(peak, active);
      // Yield a microtask so the sibling pass can start before this one resolves.
      await Promise.resolve();
      active -= 1;
      return { success: true, outputs: [] };
    });
    const ctx = makeCtx({ config: { outDir: "./dist", minify: false } });
    await bundle(ctx, { runner, cssEntrypoints: ["styles.css"], jsEntrypoints: ["main.ts"] });
    expect(runner).toHaveBeenCalledTimes(2);
    // Both passes overlapped (sequential awaits would peak at 1).
    expect(peak).toBe(2);
    // CSS is still dispatched first (runner invocation order preserved).
    expect(runner.mock.calls[0]?.[0].entrypoints).toEqual(["styles.css"]);
    expect(runner.mock.calls[1]?.[0].entrypoints).toEqual(["main.ts"]);
  });

  it("skips a pass with no entrypoints (no runner call)", async () => {
    const runner = vi.fn(async () => ({ success: true, outputs: [] }));
    const ctx = makeCtx({});
    await bundle(ctx, { runner, cssEntrypoints: [], jsEntrypoints: [] });
    expect(runner).not.toHaveBeenCalled();
  });

  it("throws an actionable error when a bundler pass fails", async () => {
    const runner = vi.fn(async () => ({ success: false, outputs: [] }));
    const ctx = makeCtx({});
    await expect(
      bundle(ctx, { runner, cssEntrypoints: ["styles.css"], jsEntrypoints: [] })
    ).rejects.toThrow(/\[web\] build\.bundle/);
  });

  // Bug: a map option that reached the CSS pass (CSS maps would be served too), or never reached Bun.
  it("passes config.sourcemap to the JS pass and none to the CSS pass", async () => {
    const runner = vi.fn(async (_opts: Parameters<BundleRunner>[0]) => ({
      success: true,
      outputs: []
    }));
    const ctx = makeCtx({ config: { outDir: "./dist", sourcemap: "external" } });
    await bundle(ctx, { runner, cssEntrypoints: ["styles.css"], jsEntrypoints: ["main.ts"] });
    expect(runner.mock.calls[0]?.[0].sourcemap).toBe("none");
    expect(runner.mock.calls[1]?.[0].sourcemap).toBe("external");
  });

  // Bug: maps written for every consumer who never asked for them.
  it("defaults sourcemap to none", async () => {
    const runner = vi.fn(async (_opts: Parameters<BundleRunner>[0]) => ({
      success: true,
      outputs: []
    }));
    const ctx = makeCtx({ config: { outDir: "./dist" } });
    await bundle(ctx, { runner, cssEntrypoints: ["styles.css"], jsEntrypoints: ["main.ts"] });
    expect(runner.mock.calls.map(call => call[0].sourcemap)).toEqual(["none", "none"]);
  });

  // Bug: a union value mapped wrongly on its way to the JS pass.
  it('passes "linked" to the JS pass and none to the CSS pass', async () => {
    const runner = vi.fn(async (_opts: Parameters<BundleRunner>[0]) => ({
      success: true,
      outputs: []
    }));
    const ctx = makeCtx({ config: { outDir: "./dist", sourcemap: "linked" } });
    await bundle(ctx, { runner, cssEntrypoints: ["styles.css"], jsEntrypoints: ["main.ts"] });
    expect(runner.mock.calls[0]?.[0].sourcemap).toBe("none");
    expect(runner.mock.calls[1]?.[0].sourcemap).toBe("linked");
  });
});

describe("build/phases/bundle envDefines", () => {
  it("is empty without names", () => {
    expect(envDefines([], { IS_DEVELOPMENT: "true" })).toEqual({});
  });

  it("maps each name under process.env and import.meta.env, and the whole import.meta.env", () => {
    expect(envDefines(["IS_DEVELOPMENT", "IS_LOCAL"], { IS_DEVELOPMENT: "true" })).toEqual({
      "import.meta.env": '{"IS_DEVELOPMENT":"true","IS_LOCAL":""}',
      "process.env.IS_DEVELOPMENT": '"true"',
      "import.meta.env.IS_DEVELOPMENT": '"true"',
      "process.env.IS_LOCAL": '""',
      "import.meta.env.IS_LOCAL": '""'
    });
  });

  it("reads the build process's environment by default", () => {
    vi.stubEnv("MOKU_TEST_SET_FLAG", "yes");
    expect(envDefines(["MOKU_TEST_SET_FLAG"])["process.env.MOKU_TEST_SET_FLAG"]).toBe('"yes"');
    vi.unstubAllEnvs();
  });

  it("records js:preload from a JSON-string metafile and asks only the JS pass for one", async () => {
    // Bug caught: some Bun versions return the metafile as a JSON string; reading it as an
    // object silently dropped every modulepreload.
    const runner = vi.fn(async (opts: Parameters<BundleRunner>[0]) => ({
      success: true,
      outputs: [{ path: `${opts.outdir}/spa-1.js`, kind: "entry-point" }],
      metafile: JSON.stringify({
        outputs: {
          "spa-1.js": {
            entryPoint: "spa.ts",
            imports: [{ path: "chunk-a.js", kind: "import-statement" }]
          },
          "chunk-a.js": { imports: [] }
        }
      })
    }));
    const ctx = makeCtx({ config: { outDir: "./dist", minify: true } });
    await bundle(ctx, { runner, cssEntrypoints: ["styles.css"], jsEntrypoints: ["spa.ts"] });
    expect(runner.mock.calls.map(call => call[0].metafile)).toEqual([false, true]);
    expect(ctx.state.buildCache.get("js:preload")).toEqual(["assets/chunk-a.js"]);
  });

  it("records no preloads when the metafile is absent or unreadable", () => {
    // Bug caught: a runner without metafile support must degrade to "no preloads", not throw.
    const outputs = [{ path: "dist/assets/spa-1.js", kind: "entry-point" }];
    expect(staticEntryChunks({ success: true, outputs }, "dist/assets", "dist")).toEqual([]);
    expect(
      staticEntryChunks({ success: true, outputs, metafile: "{not json" }, "dist/assets", "dist")
    ).toEqual([]);
  });

  it("follows static imports transitively from the entry", () => {
    // Bug caught: a static chunk that itself imports another chunk statically left the
    // second one undiscovered until the first had loaded (a two-step waterfall).
    const chunks = staticEntryChunks(
      {
        success: true,
        outputs: [{ path: "/abs/dist/assets/spa-1.js", kind: "entry-point" }],
        metafile: {
          outputs: {
            "./spa-1.js": {
              entryPoint: "spa.ts",
              imports: [{ path: "./chunk-a.js", kind: "import-statement" }]
            },
            "./chunk-a.js": { imports: [{ path: "./chunk-b.js", kind: "import-statement" }] },
            "./chunk-b.js": { imports: [{ path: "./chunk-a.js", kind: "import-statement" }] }
          }
        }
      },
      "/abs/dist/assets",
      "/abs/dist"
    );
    expect(chunks).toEqual(["assets/chunk-a.js", "assets/chunk-b.js"]);
  });
});
