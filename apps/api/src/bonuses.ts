/**
 * Free bonuses on a mining day, earned by the work that helps the network rather than bought: chain
 * checks (the phone rebuilding LONGYU's state root posted on BSC while the app is open, each newer
 * root once) and mining from the Android app (a device the hardware attests). They join the day's
 * boost like the social tasks' bonus, so the reward rules' boost cap bounds them with everything else
 * and the most one session can earn stays within the distributor's per-user bound. The day's session
 * is the one credited to it; checks it counts after the day is settled do not change that day.
 */
import type { Config } from "./config.ts";

export interface FreeBonus {
  checks: number;
  checkBps: number;
  androidBps: number;
}

/** What a day's session earns from its chain checks and its platform, in bps. */
export function freeBonus(config: Pick<Config, "CHECK_BONUS_BPS" | "CHECK_BONUS_CAP_BPS" | "ANDROID_BONUS_BPS">, session: { checks: number; platform: string | null } | null): FreeBonus {
  if (!session) return { checks: 0, checkBps: 0, androidBps: 0 };
  const checks = Math.max(0, Math.floor(session.checks));
  return {
    checks,
    checkBps: Math.min(config.CHECK_BONUS_CAP_BPS, checks * config.CHECK_BONUS_BPS),
    androidBps: session.platform === "android" ? config.ANDROID_BONUS_BPS : 0,
  };
}
