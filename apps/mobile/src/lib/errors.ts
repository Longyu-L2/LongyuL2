/**
 * The app's own wording for the error codes the API and the device layer report. A screen shows
 * `t(errorKeyOf(e))`, never the API's text. No native imports, so the unit tests run it.
 */
import type { StringKey } from "./i18n";

const KEYS: Record<string, StringKey> = {
  // the connection and the session
  timeout: "networkSlow",
  refresh_failed: "networkSlow",
  challenge_invalid: "stepExpired",
  user_not_found: "signInAgain",
  invalid_token: "signInAgain",
  // sign-in
  x_denied: "xDenied",
  x_failed: "xFailed",
  x_too_soon: "xTooSoon",
  x_elsewhere: "xOtherBrowser",
  x_paused: "xPaused",
  x_too_many: "xTooMany",
  ticket_invalid: "xFailed",
  sign_in_unavailable: "xFailed",
  reauth_required: "xFailed",
  reauth_invalid: "xWrongAccount",
  // account
  account_restricted: "accountRestricted",
  restricted_for_behaviour: "restrictedBehaviour",
  region_blocked: "regionBlocked",
  region_unknown: "regionBlocked",
  web_mining_unavailable: "webMiningOff",
  // device and human checks
  device_locked: "deviceLocked",
  device_unknown: "deviceCheckFailed",
  device_not_attested: "deviceCheckFailed",
  attestation_required: "deviceCheckFailed",
  attestation_failed: "deviceCheckFailed",
  attest_failed: "deviceCheckFailed",
  attest_unsupported: "deviceUnsupported",
  pulse_failed: "humanCheckCancelled",
  captcha_failed: "humanCheckCancelled",
  check_cancelled: "humanCheckCancelled",
  storage_unavailable: "storageBlocked",
  device_required: "needsDevice",
  // wallet sign-in
  no_account_for_wallet: "walletNoAccount",
  challenge_expired: "stepExpired",
  too_many_attempts: "tooManyRequests",
  x_in_use: "xInUse",
  // wallet
  invalid_key: "invalidKey",
  different_wallet: "differentWallet",
  wallet_in_use: "walletInUse",
  wallet_required: "walletRequired",
  wallet_change_cooldown: "walletCooldown",
  siwe_invalid: "walletLinkFailed",
  signature_invalid: "walletLinkFailed",
  // mining and rewards
  session_not_available: "sessionNotAvailable",
  mining_season_over: "miningSeasonOver",
  work_required: "chainCheckFailed",
  work_invalid: "chainCheckFailed",
  chain_check_failed: "chainCheckFailed",
  output_unknown: "chainCheckFailed",
  output_too_old: "chainCheckFailed",
  nothing_to_claim: "nothingToClaim",
  // sending and moving BNB from the app's wallet (wallet-tx.ts)
  no_wallet_key: "noKeyHere",
  insufficient_funds: "payLowBalance",
  fee_too_high: "payFeeHigh",
  pay_refused: "payRefused",
  wrong_chain: "payChainDown",
  rpc_failed: "payChainDown",
  bad_address: "badAddress",
  zero_address: "zeroAddress",
  contract_address: "contractAddress",
  bad_amount: "badAmount",
  over_limit: "moveLimit",
  bridge_unavailable: "bridgeUnavailable",
  tx_pending: "txPending",
  // LONGYU Nodes: the API's refusals, and buying from the app's wallet (node-tx.ts)
  nodes_off: "nodeOff",
  not_eligible: "nodeNotEligible",
  wallet_full: "nodeWalletFull",
  no_open_season: "nodeNoSeason",
  node_not_found: "nodeNotFound",
  not_your_node: "nodeNotYours",
  licence_needed: "nodeNeeded",
  low_usdt: "nodeLowUsdt",
  node_unavailable: "nodeUpdateApp",
  pass_mismatch: "nodePassMismatch",
  bnb_unavailable: "nodeBnbUnavailable",
  node_wallet_full: "nodeWalletFull",
  node_not_enough_left: "nodeNotEnoughLeft",
  node_free_claimed: "nodeFreeClaimedAlready",
  node_pass_used: "nodePassUsed",
  node_sold_out: "nodeSoldOut",
  node_season_closed: "nodeSeasonClosed",
  node_pass_expired: "nodePassExpired",
  node_free_done: "nodeFreeGone",
  node_price_moved: "nodePriceMoved",
  node_paused: "nodePaused",
  // social tasks
  not_following: "taskNotFollowing",
  not_confirmed: "taskNotConfirmed",
  x_unavailable: "taskXUnavailable",
  // profile
  verification_unavailable: "verifyNotOpen",
  appeal_open: "appealOpen",
  // session reminders
  notifications_blocked: "remindersBlocked",
  web_push_off: "remindersUnavailable",
};

/**
 * The translation key for an error code. Unknown codes get the general message, or by their status:
 * the rate limit's, or "busy" for a server error (a 5xx, or a page in front of the API).
 */
export function errorKey(code: string, status = 0): StringKey {
  // Own entries only: a code such as "constructor" is not in the table.
  if (Object.prototype.hasOwnProperty.call(KEYS, code)) return KEYS[code]!;
  if (status === 429) return "tooManyRequests";
  return status >= 500 ? "serverBusy" : "error";
}

/** A short code for the general message, so a report of it says what failed: the API's code, or the error's name. */
export function errorCodeOf(e: unknown): string {
  const v = (typeof e === "object" && e !== null ? e : {}) as { code?: unknown; name?: unknown; status?: unknown };
  const raw = typeof v.code === "string" && v.code ? v.code : typeof v.name === "string" ? v.name : "unknown";
  const code = raw.replace(/[^A-Za-z0-9_]/g, "").slice(0, 40) || "unknown";
  return typeof v.status === "number" && v.status > 0 ? `${code} ${v.status}` : code;
}

/** The same for whatever was thrown: an ApiError carries a code and a status, anything else is unknown. */
export function errorKeyOf(e: unknown): StringKey {
  const v = (typeof e === "object" && e !== null ? e : {}) as { code?: unknown; status?: unknown };
  return errorKey(typeof v.code === "string" ? v.code : "", typeof v.status === "number" ? v.status : 0);
}
