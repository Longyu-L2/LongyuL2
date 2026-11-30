/**
 * Whether an X account follows LONGYU, read through twitterapi.io. LONGYU's newest followers are
 * read for everyone at once and kept for a short while, so a crowd checking together costs one read;
 * someone who is not among them is asked about by name.
 */

export interface FollowChecker {
  /** True when the account follows LONGYU. Throws XUnavailable when X cannot be read now. */
  follows(account: { xId: string; username: string | null }): Promise<boolean>;
}

export class XUnavailable extends Error {}

/** How long the newest followers are reused before they are read again. */
const FRESH_MS = 20_000;
const MAX_BODY = 2_000_000;

export function twitterApiFollows(o: { apiKey: string; account: string; baseUrl?: string; timeoutMs?: number }, fetchImpl: typeof fetch = fetch): FollowChecker {
  const base = (o.baseUrl ?? "https://api.twitterapi.io").replace(/\/$/, "");
  /** Followers seen so far; following is rarely undone within a day, so the set only grows. */
  const seen = new Set<string>();
  let readAt = 0;
  let reading: Promise<void> | null = null;

  /** Reads a JSON object. Errors give the status only, never the key or the response. */
  const get = async (path: string): Promise<Record<string, unknown>> => {
    let status: number;
    let text: string;
    try {
      const res = await fetchImpl(`${base}${path}`, { headers: { "x-api-key": o.apiKey }, redirect: "error", signal: AbortSignal.timeout(o.timeoutMs ?? 10_000) });
      status = res.status;
      text = await res.text();
    } catch (e) {
      throw new XUnavailable(`twitterapi.io: ${(e as Error).name}`);
    }
    if (status !== 200 || text.length > MAX_BODY) throw new XUnavailable(`twitterapi.io: ${status}`);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new XUnavailable("twitterapi.io: not JSON");
    }
    if (typeof body !== "object" || body === null || (body as { status?: unknown }).status !== "success") throw new XUnavailable("twitterapi.io: refused");
    return body as Record<string, unknown>;
  };

  const readNewest = () => {
    reading ??= get(`/twitter/user/followers?userName=${encodeURIComponent(o.account)}&pageSize=200`)
      .then((body) => {
        const list = Array.isArray(body.followers) ? body.followers : [];
        for (const f of list) if (f && typeof (f as { id?: unknown }).id === "string") seen.add((f as { id: string }).id);
        readAt = Date.now();
      })
      .finally(() => {
        reading = null;
      });
    return reading;
  };

  return {
    async follows({ xId, username }) {
      if (seen.has(xId)) return true;
      if (Date.now() - readAt > FRESH_MS) await readNewest();
      if (seen.has(xId)) return true;
      // An older follower is not on the newest page: ask about this account by name.
      if (!username) return false;
      const body = await get(
        `/twitter/user/check_follow_relationship?source_user_name=${encodeURIComponent(username)}&target_user_name=${encodeURIComponent(o.account)}`,
      );
      const following = (body.data as { following?: unknown } | undefined)?.following === true;
      if (following) seen.add(xId);
      return following;
    },
  };
}
