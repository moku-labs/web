/**
 * @file build phase 1 — bundle. Runs `Bun.build` for CSS and JS separately into
 * outDir (honoring `config.minify`) with content-hashed output naming; caches the
 * fingerprinted asset paths for the pages phase, the chunks the JS entry imports
 * statically (for `<link rel="modulepreload">`), and the complete output list for
 * the cache-headers phase.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import type { BuildCacheEntry, Config, PhaseContext } from "../types";

/** The source map modes of `build.sourcemap`, without the unset case. */
type SourcemapMode = NonNullable<Config["sourcemap"]>;
/** The source map mode when `build.sourcemap` is unset. */
const DEFAULT_SOURCEMAP: SourcemapMode = "none";

/** Conventional CSS entry candidates (project-relative). */
const CSS_ENTRY_CANDIDATES = ["src/client/styles.css", "src/styles/main.css"] as const;
/** Conventional JS entry candidates (project-relative). */
const JS_ENTRY_CANDIDATES = ["src/client/main.ts", "src/client/main.tsx", "src/main.ts"] as const;

/**
 * `Bun.build` output naming with a content hash in EVERY filename (entry points
 * included — Bun's default only hashes chunks/assets). A bundle's URL therefore
 * changes whenever its bytes change, which is what lets the cache-headers phase
 * mark each bundle immutable: a CDN/browser may cache it forever, and a deploy
 * that changes the code ships a NEW URL instead of fighting a stale cached copy.
 * Pages always embed bundle URLs via the `state.buildCache` manifest, so hashed
 * names flow through with no app-side changes (hardcoded asset URLs must move to
 * the `<!--moku:assets-->` placeholders). Chunk naming keeps Bun's default
 * `chunk-` prefix (chunks were already hash-only named).
 */
const FINGERPRINT_NAMING = {
  entry: "[dir]/[name]-[hash].[ext]",
  chunk: "chunk-[hash].[ext]",
  asset: "[name]-[hash].[ext]"
} as const;

/**
 * Font url() references the CSS pass leaves EXTERNAL instead of bundling.
 * Bun's CSS bundler cannot emit url() assets as files — every resolvable
 * font reference is inlined as a base64 data URI, ballooning the stylesheet
 * (a site vendoring a font family ships every weight/subset render-blocking
 * on every page). Marking font extensions external passes the URL through
 * verbatim, so apps reference fonts root-relative (e.g. `/fonts/x.woff2`)
 * and serve the files statically via `publicDir`. CSS-only: a font import
 * left external in JS would be an unresolvable module at runtime.
 */
const CSS_EXTERNAL_FONT_GLOBS = ["*.woff2", "*.woff", "*.ttf", "*.otf", "*.eot"] as const;

/**
 * Minimal structural view of a single `Bun.build` artifact (only the fields the
 * bundle phase records). Kept narrow so the runner is easy to fake in tests.
 *
 * @example
 * ```ts
 * const artifact: BuildArtifact = { path: "out/main-abc123.js", kind: "entry-point" };
 * ```
 */
export type BuildArtifact = {
  /** The on-disk (hashed) output path of the artifact. */
  readonly path: string;
  /** The artifact kind reported by the bundler. */
  readonly kind?: string;
  /** The loader that produced the artifact: `"file"` for an import `with { type: "file" }`. */
  readonly loader?: string;
};

/**
 * Whether an artifact gets a `<link>` or `<script>` tag on every page: an entry point, or the
 * stylesheet Bun builds from the CSS an entry imports (kind `"asset"`, the entry's loader). A file
 * imported `with { type: "file" }` or an emitted font (loader `"file"`), a chunk and a source map get
 * none: a tag would fetch them at once on every page. An output with no kind counts as an entry point;
 * an asset with no loader gets no tag.
 *
 * @param output - One `Bun.build` artifact.
 * @returns True when the pages phase tags it.
 * @example
 * ```ts
 * isTagged({ path: "out/main-ab12.css", kind: "asset", loader: "ts" }); // true
 * isTagged({ path: "out/fonts-9f8e.css", kind: "asset", loader: "file" }); // false
 * ```
 */
function isTagged(output: BuildArtifact): boolean {
  if (output.kind === undefined || output.kind === "entry-point") return true;
  const builtByEntry = output.loader !== undefined && output.loader !== "file";
  const entryCss = output.kind === "asset" && builtByEntry;
  return entryCss && output.path.endsWith(".css");
}

/**
 * Structural view of the `Bun.build` metafile (only the output import graph the
 * bundle phase reads). Output keys and import paths are relative to the bundler
 * `outdir` (e.g. `"./spa-abc123.js"`, `"./chunk-9f8e.js"`).
 *
 * @example
 * ```ts
 * const meta: BundleMetafile = {
 *   outputs: {
 *     "./spa-abc.js": { entryPoint: "src/spa.ts", imports: [{ path: "./chunk-1.js", kind: "import-statement" }] }
 *   }
 * };
 * ```
 */
export type BundleMetafile = {
  /** Every emitted file, keyed by its outdir-relative path. */
  readonly outputs: Readonly<
    Record<
      string,
      {
        /** The source entry this output was built from (entry points and lazy chunks). */
        readonly entryPoint?: string;
        /** The other outputs this file imports, with the import kind. */
        readonly imports?: readonly { readonly path: string; readonly kind: string }[];
      }
    >
  >;
};

/**
 * Structural view of a `Bun.build` result (the subset the bundle phase reads).
 *
 * @example
 * ```ts
 * const result: BuildRunnerResult = { success: true, outputs: [] };
 * ```
 */
export type BuildRunnerResult = {
  /** Whether the build succeeded. */
  readonly success: boolean;
  /** The produced artifacts (entry points first). */
  readonly outputs: readonly BuildArtifact[];
  /** The build metafile when requested (an object, or its JSON string in some Bun versions). */
  readonly metafile?: BundleMetafile | string;
};

/**
 * Injectable bundler runner. Defaults to `Bun.build`; unit tests inject a fake to
 * assert the entrypoints + `minify`/`splitting`/`target` flags without invoking
 * the real bundler.
 *
 * @example
 * ```ts
 * const runner: BundleRunner = async () => ({ success: true, outputs: [] });
 * ```
 */
export type BundleRunner = (options: {
  /** Entry files for this build. */
  entrypoints: string[];
  /** Output directory. */
  outdir: string;
  /** Whether to minify. */
  minify: boolean;
  /** Whether to split dynamic `import(...)`s into separate lazy chunks. */
  splitting: boolean;
  /** The bundling target platform. */
  target: "browser";
  /** Output naming templates (content-hashed; see {@link FINGERPRINT_NAMING}). */
  naming: { entry: string; chunk: string; asset: string };
  /** Import/url() globs left unresolved (see {@link CSS_EXTERNAL_FONT_GLOBS}). */
  external: string[];
  /** Global names replaced with constant expressions (see {@link envDefines}). */
  define: Record<string, string>;
  /** Whether to return the metafile (the JS pass reads its import graph for preloads). */
  metafile: boolean;
  /** Source maps: `"none"`, `"external"` (`.map` files, no link in the JS) or `"linked"` (with the link). */
  sourcemap: SourcemapMode;
}) => Promise<BuildRunnerResult>;

/**
 * The optional dependency-injection seam for {@link bundle}.
 *
 * @example
 * ```ts
 * await bundle(ctx, { runner, cssEntrypoints: ["a.css"], jsEntrypoints: ["b.ts"] });
 * ```
 */
export type BundleOptions = {
  /** Override the bundler runner (defaults to `Bun.build`). */
  runner?: BundleRunner;
  /** Override the resolved CSS entrypoints (defaults to the conventional scan). */
  cssEntrypoints?: string[];
  /** Override the resolved JS entrypoints (defaults to the conventional scan). */
  jsEntrypoints?: string[];
};

/**
 * The default bundler runner — adapts the built-in `Bun.build`.
 *
 * @param options - Entry/outdir/minify/splitting/target/naming settings forwarded to `Bun.build`.
 * @param options.entrypoints - Entry files for this build.
 * @param options.outdir - Output directory.
 * @param options.minify - Whether to minify.
 * @param options.splitting - Whether to split dynamic imports into lazy chunks.
 * @param options.target - The bundling target platform.
 * @param options.naming - Output naming templates (content-hashed filenames).
 * @param options.naming.entry - Naming template for entry-point outputs.
 * @param options.naming.chunk - Naming template for lazy split chunks.
 * @param options.naming.asset - Naming template for additional emitted assets.
 * @param options.external - Import/url() globs left unresolved in the output.
 * @param options.define - Global names replaced with constant expressions.
 * @param options.metafile - Whether to return the build metafile.
 * @param options.sourcemap - Source maps: `"none"`, `"external"` or `"linked"`.
 * @returns The structural build result.
 * @example
 * ```ts
 * await defaultRunner({ entrypoints: ["a.css"], outdir: "dist", minify: true, splitting: true, target: "browser", naming: FINGERPRINT_NAMING, external: [], define: {}, metafile: false, sourcemap: "none" });
 * ```
 */
async function defaultRunner(options: {
  entrypoints: string[];
  outdir: string;
  minify: boolean;
  splitting: boolean;
  target: "browser";
  naming: { entry: string; chunk: string; asset: string };
  external: string[];
  define: Record<string, string>;
  metafile: boolean;
  sourcemap: SourcemapMode;
}): Promise<BuildRunnerResult> {
  const bun = (globalThis as { Bun?: { build: BundleRunner } }).Bun;
  if (!bun) {
    return { success: false, outputs: [] };
  }
  return bun.build(options);
}

/**
 * The bundle-time constants for the `build.env` names. Each name becomes `process.env.<NAME>` and
 * `import.meta.env.<NAME>`, and the whole `import.meta.env` object is set too, because
 * `browserEnv()` spreads it. The value is the build process's own variable, or `""` when unset.
 * With `minify`, a branch on an unset flag is removed together with the dynamic `import()` chunk
 * it guards, so developer-only code never ships in a build without the flag.
 *
 * @param names - The `build.env` names.
 * @param source - Where the values come from; the build process's environment by default.
 * @returns The `define` map for `Bun.build`; empty without names.
 * @example
 * ```ts
 * envDefines(["IS_DEVELOPMENT"], { IS_DEVELOPMENT: "true" });
 * // { "process.env.IS_DEVELOPMENT": "\"true\"", "import.meta.env.IS_DEVELOPMENT": "\"true\"",
 * //   "import.meta.env": "{\"IS_DEVELOPMENT\":\"true\"}" }
 * ```
 */
export function envDefines(
  names: readonly string[],
  source: Readonly<Record<string, string | undefined>> = process.env
): Record<string, string> {
  if (names.length === 0) return {};

  // Each name's value in the build process; an unset one is "", so its branch is dead code.
  const values = Object.fromEntries(names.map(name => [name, source[name] ?? ""]));

  // The whole object for browserEnv(), then each name under both access forms.
  const define: Record<string, string> = { "import.meta.env": JSON.stringify(values) };
  for (const [name, value] of Object.entries(values)) {
    define[`process.env.${name}`] = JSON.stringify(value);
    define[`import.meta.env.${name}`] = JSON.stringify(value);
  }
  return define;
}

/**
 * Resolve the first existing entry file from a candidate list (project-relative).
 *
 * @param candidates - Ordered candidate paths to probe.
 * @returns A one-element entrypoint array when found, else an empty array.
 * @example
 * ```ts
 * resolveEntrypoints(["src/main.ts"]);
 * ```
 */
function resolveEntrypoints(candidates: readonly string[]): string[] {
  for (const candidate of candidates) {
    if (existsSync(candidate)) return [candidate];
  }
  return [];
}

/**
 * Resolve the authoritative JS client entrypoint (#8): when `config.clientEntry` is
 * set, use it directly (the authoritative override); otherwise fall back to the
 * conventional candidate scan. When neither yields an entry, `ctx.log.warn` (no
 * client bundle is produced) and an empty list is returned.
 *
 * @param ctx - Plugin context (provides `config`, `log`).
 * @returns The resolved JS entrypoint list (possibly empty).
 * @example
 * ```ts
 * resolveJsEntrypoints(ctx);
 * ```
 */
function resolveJsEntrypoints(ctx: Pick<PhaseContext, "config" | "log">): string[] {
  const { clientEntry } = ctx.config;
  const isClientEntrySet = typeof clientEntry === "string" && clientEntry.length > 0;
  if (isClientEntrySet) return [clientEntry];
  const scanned = resolveEntrypoints(JS_ENTRY_CANDIDATES);
  if (scanned.length === 0) {
    ctx.log.warn("build:bundle", { clientEntry: "none", scanned: JS_ENTRY_CANDIDATES });
  }
  return scanned;
}

/**
 * Convert an artifact's on-disk path into the web URL the page phase will embed:
 * relative to the publish root with POSIX separators (e.g. "assets/main-abc123.css"),
 * which `buildAssetTags` then prefixes with "/". `Bun.build` reports absolute output
 * paths, so embedding `output.path` verbatim would yield a broken protocol-relative
 * URL like "//Users/.../main.css" — relativizing against `outDir` is what keeps it
 * a site-rooted path.
 *
 * @param absolutePath - The artifact's on-disk output path (may be absolute).
 * @param outDir - The publish root the web path is relativized against.
 * @returns The publish-root-relative path with forward-slash separators.
 * @example
 * ```ts
 * normalizeAssetPath("/abs/dist/assets/main-abc123.css", "dist"); // "assets/main-abc123.css"
 * ```
 */
function normalizeAssetPath(absolutePath: string, outDir: string): string {
  return path.relative(path.resolve(outDir), path.resolve(absolutePath)).split(path.sep).join("/");
}

/**
 * Parse the runner's metafile into the structural view (object or JSON string).
 *
 * @param metafile - The metafile as the runner returned it (possibly absent).
 * @returns The parsed metafile, or `undefined` when absent or unreadable.
 * @example
 * ```ts
 * parseMetafile('{"outputs":{}}'); // { outputs: {} }
 * ```
 */
function parseMetafile(metafile: BuildRunnerResult["metafile"]): BundleMetafile | undefined {
  if (typeof metafile !== "string") return metafile;
  try {
    return JSON.parse(metafile) as BundleMetafile;
  } catch {
    return undefined;
  }
}

/**
 * Normalize an outdir-relative output path into one graph key ("./a.js" and "a.js"
 * are the same file; Windows separators become "/").
 *
 * @param file - An outdir-relative output path.
 * @returns The normalized POSIX key.
 * @example
 * ```ts
 * toKey("./chunk-1.js"); // "chunk-1.js"
 * ```
 */
function toKey(file: string): string {
  return path.posix.normalize(file.split(path.sep).join("/"));
}

/**
 * Collect the chunks the JS entry points import STATICALLY, transitively, from the
 * metafile import graph. Only `import-statement` edges are followed: a chunk reached
 * only through a dynamic `import()` stays lazy and is never preloaded. These are the
 * files the browser would otherwise discover only after the entry finished
 * downloading (a request waterfall); the pages phase emits one
 * `<link rel="modulepreload">` per path so they load in parallel with the entry.
 * The walk starts from the `entry-point` artifacts, not from the metafile: Bun also
 * tags each lazy chunk with an `entryPoint`, and a lazy chunk may import the entry.
 *
 * @param result - The JS pass result (artifacts + metafile; no metafile → no preloads).
 * @param outdir - The bundler output directory the metafile paths are relative to.
 * @param outDir - The publish root the web paths are made relative to.
 * @returns The publish-root-relative paths of the static chunks (entries excluded).
 * @example
 * ```ts
 * staticEntryChunks(result, "dist/assets", "dist"); // ["assets/chunk-9f8e.js"]
 * ```
 */
export function staticEntryChunks(
  result: BuildRunnerResult,
  outdir: string,
  outDir: string
): string[] {
  const metafile = parseMetafile(result.metafile);
  if (!metafile) return [];

  // Static import edges per output, keyed by normalized outdir-relative path.
  const graph = new Map(
    Object.entries(metafile.outputs).map(([file, output]) => [
      toKey(file),
      (output.imports ?? [])
        .filter(edge => edge.kind === "import-statement")
        .map(edge => toKey(edge.path))
    ])
  );

  // Start from the real entry points (artifact kind), outdir-relative.
  const entries = result.outputs
    .filter(output => output.kind === "entry-point" && output.path.endsWith(".js"))
    .map(output => toKey(path.relative(path.resolve(outdir), path.resolve(output.path))));

  // Walk static edges transitively; every newly reached output is a chunk to preload.
  const seen = new Set(entries);
  const queue = [...entries];
  const chunks: string[] = [];
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    for (const target of graph.get(file) ?? []) {
      if (seen.has(target)) continue;
      seen.add(target);
      queue.push(target);
      chunks.push(normalizeAssetPath(path.join(outdir, target), outDir));
    }
  }
  return chunks;
}

/**
 * Run one bundler pass for a single asset kind and record the hashed output
 * paths under `state.buildCache` keyed by the original entry basename. Lazy
 * split chunks are emitted to disk but excluded from the recorded manifest
 * (they must never be embedded as eager `<script>` tags).
 *
 * @param ctx - The phase context (state + log).
 * @param runner - The bundler runner to invoke.
 * @param kind - The asset kind label (`"css"` / `"js"`) — used as the cache key.
 * @param entrypoints - Resolved entry files (skipped when empty).
 * @param outDir - The publish root; stored asset paths are made relative to it.
 * @param outdir - The bundler output directory (`<outDir>/assets`).
 * @param minify - Whether to minify.
 * @param define - Global names replaced with constant expressions.
 * @param sourcemap - The source map setting; only the JS pass uses it, the CSS pass always gets none.
 * @example
 * ```ts
 * await runOne(ctx, runner, "css", ["a.css"], "dist", "dist/assets", true, {}, "none");
 * ```
 */
async function runOne(
  ctx: Pick<PhaseContext, "state" | "log">,
  runner: BundleRunner,
  kind: "css" | "js",
  entrypoints: string[],
  outDir: string,
  outdir: string,
  minify: boolean,
  define: Record<string, string>,
  sourcemap: SourcemapMode
): Promise<void> {
  // Nothing to bundle for this kind — skip the pass entirely.
  if (entrypoints.length === 0) return;

  // Run the bundler pass; a failed build aborts the whole phase. `splitting`
  // must be ON: `Bun.build` defaults to splitting:false, which INLINES local
  // dynamic imports — an app's lazy chunks and the data
  // plugin's node-only writer (with a silent node:fs shim) would ship in every
  // client bundle. With splitting on, dynamic imports become separate chunks
  // fetched only when actually reached. `target: "browser"` is explicit because
  // these passes only ever produce client assets. `naming` content-hashes every
  // output filename so each bundle URL is unique per content (cache busting).
  // The CSS pass leaves font url()s external — Bun would otherwise inline every
  // font file as a base64 data URI in the stylesheet (CSS_EXTERNAL_FONT_GLOBS).
  // `define` replaces the `build.env` variables with constants; with minify, a dead branch and
  // the dynamic import it guards are dropped from the output. `sourcemap` is for JS only: an error
  // tracker needs JS maps, and a CSS map would be served as well.
  const result = await runner({
    entrypoints,
    outdir,
    minify,
    splitting: true,
    target: "browser",
    naming: FINGERPRINT_NAMING,
    external: kind === "css" ? [...CSS_EXTERNAL_FONT_GLOBS] : [],
    define,
    metafile: kind === "js",
    sourcemap: kind === "js" ? sourcemap : "none"
  });
  if (!result.success) {
    throw new Error(`[web] build.bundle ${kind} build failed`);
  }

  // Map each hashed artifact basename to its embeddable web path. Lazy split
  // chunks (kind "chunk") are deliberately NOT recorded: this manifest feeds the
  // pages phase's <link>/<script> injection, and script-tagging a chunk would
  // eagerly load it on every page — the entry's rewritten `import("./chunk-…")`
  // already fetches it on demand. `isTagged` says which outputs get a tag.
  const hashed: BuildCacheEntry = {};
  for (const output of result.outputs) {
    if (!isTagged(output)) continue;
    hashed[path.basename(output.path)] = normalizeAssetPath(output.path, outDir);
  }

  // Publish the kind's asset map for downstream phases and record the count. The
  // COMPLETE output list (entries, chunks AND source maps, all content-hash named) is published
  // separately under `<kind>:outputs` — the cache-headers phase emits a per-file
  // immutable rule for every fingerprinted file, chunks and maps included.
  ctx.state.buildCache.set(kind, hashed);
  ctx.state.buildCache.set(
    `${kind}:outputs`,
    result.outputs.map(output => normalizeAssetPath(output.path, outDir))
  );

  // The chunks the JS entry imports statically, published under `js:preload`: the pages
  // phase emits a `<link rel="modulepreload">` per chunk so the browser fetches them in
  // parallel with the entry instead of after it. Dynamic-import-only chunks stay lazy.
  if (kind === "js") {
    ctx.state.buildCache.set("js:preload", staticEntryChunks(result, outdir, outDir));
  }
  ctx.log.debug("build:bundle", { kind, count: result.outputs.length });
}

/**
 * Bundles CSS and JS into the output directory via two separate runner passes
 * (dodging Bun's mixed-entrypoint segfault), honoring `config.minify`, and caches
 * the resulting hashed asset paths in `state.buildCache` for downstream phases. The
 * two passes run CONCURRENTLY (`Promise.all`) — they target disjoint hashed outputs
 * and distinct `buildCache` keys (`css`/`js`), so overlapping them ~halves bundle
 * wall-time with no shared-state hazard. The CSS pass is still dispatched first, so
 * the runner's invocation order stays css-then-js.
 *
 * @param ctx - Plugin context (provides `state`, `config`, `log`).
 * @param options - Optional dependency-injection seam (runner + entrypoints).
 * @returns A promise resolving once both bundle passes complete.
 * @example
 * ```ts
 * await bundle(ctx);
 * ```
 */
export async function bundle(
  ctx: Pick<PhaseContext, "state" | "config" | "log">,
  options: BundleOptions = {}
): Promise<void> {
  // The runner, the output settings and the bundle-time constants, shared by both passes.
  const runner = options.runner ?? defaultRunner;
  const { minify, outDir } = ctx.config;
  const sourcemap = ctx.config.sourcemap ?? DEFAULT_SOURCEMAP;
  const define = envDefines(ctx.config.env ?? []);
  const assetsDir = path.join(outDir, "assets");

  // Resolve the entrypoints, then bundle CSS and JS concurrently.
  const cssEntrypoints = options.cssEntrypoints ?? resolveEntrypoints(CSS_ENTRY_CANDIDATES);
  const jsEntrypoints = options.jsEntrypoints ?? resolveJsEntrypoints(ctx);
  await Promise.all([
    runOne(ctx, runner, "css", cssEntrypoints, outDir, assetsDir, minify, define, sourcemap),
    runOne(ctx, runner, "js", jsEntrypoints, outDir, assetsDir, minify, define, sourcemap)
  ]);
}
