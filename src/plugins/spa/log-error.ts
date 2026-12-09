/**
 * @file spa plugin — `logError`, the `log.error` helper of the boot render.
 */

import type { SpaState } from "./types";

/**
 * Report a failure through the plugin's `log.error` (bound at init; a no-op before it), so it
 * reaches the app's log sinks instead of escaping as an unhandled rejection.
 *
 * @param state - The plugin state (for the bound `log`).
 * @param event - The log event name, e.g. `spa:boot-render`.
 * @param data - Context for the entry.
 * @param error - The caught value.
 * @example
 * logError(state, "spa:boot-render", { url: "/b/abc123" }, new Error("route render failed"));
 */
export function logError(
  state: SpaState,
  event: string,
  data: Record<string, unknown>,
  error: unknown
): void {
  state.log?.error(event, data, error instanceof Error ? error : new Error(String(error)));
}
