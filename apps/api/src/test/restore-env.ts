/**
 * Restore process.env to a snapshot WITHOUT replacing the object.
 *
 * `process.env = { ...snapshot }` swaps Node's live environment for a plain
 * object, so later writes no longer reach the process: setting `TZ` stops
 * changing the zone that Date uses. All test files share one process, so the
 * damage outlives the file that did it and depends on file order.
 */
export function restoreEnv(snapshot: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in snapshot)) delete process.env[key]
  }
  Object.assign(process.env, snapshot)
}
