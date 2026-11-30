/**
 * Where to go once signed in and set up, when a visitor who was not signed in asked for a screen that
 * needs it: only the Node page asks today. In a browser it is kept in this tab's storage, because sign-in
 * leaves the page for X and comes back as a fresh load; on a phone the app stays open meanwhile, so
 * memory is enough. Anything else stored there is ignored. No native imports, so the unit tests run it.
 */
const KEY = "longyu.returnTo";
const ALLOWED = new Set(["/node"]);

let held: string | null = null;

function tabStore(): Storage | null {
  try {
    return typeof window !== "undefined" && window.sessionStorage ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

/** Remembers the screen to open after sign-in; a path that is not one of those allowed is not kept. */
export function keepReturn(path: string): void {
  if (!ALLOWED.has(path)) return;
  held = path;
  try {
    tabStore()?.setItem(KEY, path);
  } catch {
    // Not kept in the tab: memory still has it, and a browser that loses it opens Mine.
  }
}

/** The screen to open after sign-in, or null. It stays until `forgetReturn`. */
export function returnTo(): string | null {
  let v = held;
  try {
    v = tabStore()?.getItem(KEY) ?? v;
  } catch {
    // Storage refused: memory's answer stands.
  }
  return v && ALLOWED.has(v) ? v : null;
}

export function forgetReturn(): void {
  held = null;
  try {
    tabStore()?.removeItem(KEY);
  } catch {
    // Nothing to forget.
  }
}

/** Where an account that is signed in and set up goes next: the screen it asked for, or Mine. */
export const afterSetUp = (): "/node" | "/mine" => (returnTo() === "/node" ? "/node" : "/mine");
