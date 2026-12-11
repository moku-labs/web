/**
 * @file build plugin — bundle phase END-TO-END source map gate. Runs under `bun test`
 * (NOT vitest), so the REAL `Bun.build` backs the phase's default runner, like
 * `bundle-splitting.test.ts` (same reason: vitest workers have no `Bun` global).
 *
 * Builds one fixture (an entry, a lazy chunk and a shared static chunk) twice, once with
 * `sourcemap: "none"` and once with `"external"`, and compares the two. A consumer uploads the
 * maps to an error tracker and keeps them off the host, so the maps must pair with the files
 * that ship: same hashed names, same code, and no link to a map inside the JS.
 *
 * Run it with `bun run test:build-e2e`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { bundle } from "../../phases/bundle";
import type { Config, State } from "../../types";

/** Marker that exists ONLY in the module the entry imports lazily. */
const LAZY_SENTINEL = "E2E_MAP_LAZY_SENTINEL_5d2a";
/** Marker that exists ONLY in the module the entry and the lazy chunk share. */
const SHARED_SENTINEL = "E2E_MAP_SHARED_SENTINEL_5d2a";

/** What one fixture build left behind. */
type BuiltOutput = {
  /** The publish root of this build. */
  outDir: string;
  /** The `<outDir>/assets` folder. */
  assetsDir: string;
  /** The js tag manifest the bundle phase recorded for the pages phase. */
  manifest: Record<string, string>;
  /** The complete js output list the bundle phase recorded for the cache-headers phase. */
  outputs: string[];
  /** The `.js` file names in `assetsDir`, sorted. */
  jsFiles: string[];
};

/** The temp fixture project root (removed in afterAll). */
let projectDir: string;
/** The build with `sourcemap: "none"`. */
let plain: BuiltOutput;
/** The build with `sourcemap: "external"`. */
let mapped: BuiltOutput;

/**
 * Write the fixture client source tree: an entry, a lazy module and a shared module.
 *
 * @param clientDir - The fixture's client source directory.
 */
function writeFixtureSources(clientDir: string): void {
  writeFileSync(path.join(clientDir, "shared.ts"), `export const shared = "${SHARED_SENTINEL}";\n`);
  writeFileSync(
    path.join(clientDir, "lazy.ts"),
    `import { shared } from "./shared";\nexport function lazy(): string {\n  return "${LAZY_SENTINEL}" + shared;\n}\n`
  );
  writeFileSync(
    path.join(clientDir, "main.ts"),
    [
      'import { shared } from "./shared";',
      "export const label = shared;",
      "export async function boot(): Promise<string> {",
      '  const { lazy } = await import("./lazy");',
      "  return lazy();",
      "}",
      ""
    ].join("\n")
  );
}

/**
 * Run the REAL bundle phase on the fixture with one `sourcemap` setting.
 *
 * @param clientDir - The fixture's client source directory.
 * @param name - The folder name of this build under the project root.
 * @param sourcemap - The `config.sourcemap` value to build with.
 * @returns What the build left in its publish root and in `state.buildCache`.
 */
async function buildFixture(
  clientDir: string,
  name: string,
  sourcemap: Config["sourcemap"]
): Promise<BuiltOutput> {
  const outDir = path.join(projectDir, name);
  const config: Config = {
    outDir,
    minify: true,
    feeds: false,
    sitemap: false,
    images: false,
    ogImage: false,
    ...(sourcemap === undefined ? {} : { sourcemap })
  };
  const state: State = {
    config,
    // eslint-disable-next-line unicorn/no-null -- State.manifest is `RouteDefinition[] | null`
    manifest: null,
    buildCache: new Map<string, unknown>(),
    runId: `e2e-bundle-sourcemap-${name}`,
    ogImageHashCache: new Map<string, string>(),
    renderCache: new Map()
  };
  const log = { info() {}, debug() {}, warn() {}, error() {} };
  await bundle(
    { state, config, log },
    { cssEntrypoints: [], jsEntrypoints: [path.join(clientDir, "main.ts")] }
  );

  const assetsDir = path.join(outDir, "assets");
  return {
    outDir,
    assetsDir,
    manifest: state.buildCache.get("js") as Record<string, string>,
    outputs: state.buildCache.get("js:outputs") as string[],
    jsFiles: readdirSync(assetsDir)
      .filter(file => file.endsWith(".js"))
      .toSorted()
  };
}

/**
 * Read one emitted JS file and drop a trailing `//# debugId=…` line, the one line Bun may append
 * to code built with maps.
 *
 * @param build - The build the file belongs to.
 * @param file - The JS file name inside `assets/`.
 * @returns The code without its trailing debugId line.
 */
function readCode(build: BuiltOutput, file: string): string {
  return readFileSync(path.join(build.assetsDir, file), "utf8").replace(
    /\n?\/\/# debugId=[^\n]*\n?$/,
    ""
  );
}

beforeAll(async () => {
  projectDir = mkdtempSync(path.join(tmpdir(), "moku-bundle-map-"));
  const clientDir = path.join(projectDir, "src", "client");
  mkdirSync(clientDir, { recursive: true });
  writeFixtureSources(clientDir);

  plain = await buildFixture(clientDir, "dist-none", undefined);
  mapped = await buildFixture(clientDir, "dist-external", "external");
});

afterAll(() => {
  rmSync(projectDir, { recursive: true, force: true });
});

describe("build/phases/bundle — e2e source maps (real Bun.build)", () => {
  // Bug: a chunk with no map (a stack frame in it cannot be resolved), or a linked comment that
  // makes every browser fetch the map.
  test('"external" writes one .js.map with sourcesContent per JS output and links none', () => {
    // Entry, the static shared chunk and the lazy chunk: the fixture has at least three files.
    expect(mapped.jsFiles.length).toBeGreaterThanOrEqual(3);
    for (const file of mapped.jsFiles) {
      const mapPath = path.join(mapped.assetsDir, `${file}.map`);
      const map = JSON.parse(readFileSync(mapPath, "utf8")) as { sourcesContent?: string[] };
      expect(map.sourcesContent?.length).toBeGreaterThan(0);
      expect(readFileSync(path.join(mapped.assetsDir, file), "utf8")).not.toContain(
        "sourceMappingURL"
      );
    }
    // One map per JS file and nothing else: no CSS map, no orphan.
    const maps = readdirSync(mapped.assetsDir).filter(file => file.endsWith(".map"));
    expect(maps.toSorted()).toEqual(mapped.jsFiles.map(file => `${file}.map`));
  });

  // Bug: with maps on, the content hash or the code changed, so a release's maps would not pair
  // with the files already shipped.
  test("the hashed names and the JS bytes are the same with and without maps", () => {
    expect(mapped.jsFiles).toEqual(plain.jsFiles);
    for (const file of plain.jsFiles) {
      expect(readCode(mapped, file)).toBe(readCode(plain, file));
    }
  });

  // Bug: `<script src="….map">` on every page.
  test("no .map appears in the js tag manifest, and the default build writes none", () => {
    expect(Object.keys(mapped.manifest).some(name => name.endsWith(".map"))).toBe(false);
    expect(Object.keys(mapped.manifest)).toEqual(Object.keys(plain.manifest));
    expect(readdirSync(plain.assetsDir).some(file => file.endsWith(".map"))).toBe(false);
    // The maps are real outputs, so the cache-headers phase still sees them.
    expect(mapped.outputs.filter(output => output.endsWith(".map"))).toHaveLength(
      mapped.jsFiles.length
    );
  });
});
