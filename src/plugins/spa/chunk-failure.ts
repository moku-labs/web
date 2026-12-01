/**
 * @file spa plugin — what happens when the lazy render chunk fails to load.
 *
 * WebKit and Chromium keep a failed module in the document's module map: a second `import()` of
 * the same URL rejects at once and never reaches the network. The chunk URL is hashed by the app's
 * bundler, so no retry URL can be built at runtime. A page reload is the only way to load it again;
 * it runs once per session, so a chunk that is really gone never loops the page. Also holds
 * `logError`, the `log.error` helper the boot render uses for its other failures.
 */

import type { SpaState } from "./types";

/** sessionStorage key: this tab already reloaded once for a failed render chunk. */
export const RENDER_CHUNK_RELOAD_KEY = "moku:render-chunk-reload";

/**
 * Report a failure through the plugin's `log.error` (bound at init; a no-op before it), so it
 * reaches the app's log sinks instead of escaping as an unhandled rejection.
 *
 * @param state - The plugin state (for the bound `log`).
 * @param event - The log event name, e.g. `spa:render-chunk`.
 * @param data - Context for the entry.
 * @param error - The caught value.
 * @example
 * logError(state, "spa:render-chunk", { island: "card" }, new TypeError("Importing a module script failed."));
 */
export function logError(
  state: SpaState,
  event: string,
  data: Record<string, unknown>,
  error: unknown
): void {
  state.log?.error(event, data, error instanceof Error ? error : new Error(String(error)));
}

/**
 * Reload the page once per session, at once when online, else on the next `online` event. No
 * reload without `sessionStorage`: without the mark a missing chunk would reload forever.
 *
 * @returns `true` when a reload was started or scheduled, `false` when this session already had one.
 * @example
 * // The render chunk failed to load:
 * reloadOnce(); // true the first time in a tab; false after that, or without sessionStorage
 */
export function reloadOnce(): boolean {
  try {
    if (sessionStorage.getItem(RENDER_CHUNK_RELOAD_KEY)) return false;
    sessionStorage.setItem(RENDER_CHUNK_RELOAD_KEY, "1");
  } catch {
    return false;
  }

  if (navigator.onLine) {
    location.reload();
  } else {
    addEventListener("online", () => location.reload(), { once: true });
  }
  return true;
}

/**
 * Handle a failed render chunk load: start the one reload of the session and log the failure.
 * The entry's `reload` field is `true` when this failure started the reload.
 *
 * @param state - The plugin state (for the bound `log`).
 * @param event - The log event name: `spa:render-chunk` or `spa:boot-render`.
 * @param data - Context for the entry, e.g. `{ island: "card" }`.
 * @param error - The caught value.
 * @example
 * renderChunkFailed(state, "spa:render-chunk", { island: "card" }, new TypeError("Importing a module script failed."));
 */
export function renderChunkFailed(
  state: SpaState,
  event: string,
  data: Record<string, unknown>,
  error: unknown
): void {
  logError(state, event, { ...data, reload: reloadOnce() }, error);
}
