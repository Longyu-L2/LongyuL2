# LONGYU API reference (v1)

All amounts are wei, as decimal strings. All times are unix seconds, as decimal strings. Errors look like `{"error":"code","message":"..."}`.

## Account

| Method and path | Auth | Body | Result |
|---|---|---|---|
| `POST /v1/auth/x/start` | – (user for `wallet-change`) | `appChallenge, purpose` (`sign-in` or `wallet-change`), `client?` (`app`, the default, or `web`) | `authorizeUrl`: the X page to open. The state behind it lasts 10 minutes. A `wallet-change` is refused with `wallet_change_cooldown` (403) while the wallet cannot change yet |
| `GET /v1/auth/x/callback` | – | query `state` and `code`, or `error` | Where X sends the browser back. Redirects (302) to the app link with `?ticket=...`, or with `?error=` and one of `denied` (the person said no at X), `failed` (X did not confirm the account), `paused` (the day's ceiling on sign-ins is reached), `too_many` (this client reached its own ceiling for the day) or `too_soon` (this X account signed in a moment ago). A flow started with `client: "web"` goes to `WEB_AUTH_REDIRECT` instead, with `#ticket=...` or `#error=...` after the address, where no server sees it. An unknown, expired or used state gets a plain 400 page |
| `POST /v1/auth/x/finish` | – | `ticket, appVerifier, installId, platform` (`ios`, `android` or `web`), `referralCode?` | `accessToken, refreshToken, newUser`. `referralCode` counts on the first sign-in only |
| `POST /v1/auth/refresh` | – | `refreshToken` | New token pair; reusing an old refresh token ends the session |
| `POST /v1/auth/logout` | – | `refreshToken` | Ends the session |
| `GET /v1/me` | user | – | Profile (`xUsername`, `avatarUrl`, `handle`, `createdAt`), `miningDays`, `invites`, tier, wallet; `deviceAttested` turns false 30 days after the last device check. `avatarUrl` is the X profile picture, an address on `pbs.twimg.com`, or null |
| `GET /v1/invites` | user | query `page?` (from 1) | The accounts that joined with this one's code, newest first, 50 to a page: `total, miningToday, bonus` (as `invites` in `/v1/mining/status`), `page, pageSize`, and `invites`, each `handle` (the X username, or the handle), `avatarUrl`, `joinedAt`, `lastMinedDay` and `lastMinedDate` (the UTC date of that mining day; both null before it first mines), `minedToday`. Whether an account counts toward the bonus is not said |

### Sign-in with X

Sign-in with X uses OAuth 2.0 authorization code with PKCE; the API holds the client secret.

1. The app makes a random `appVerifier` (43 to 128 characters from `A-Z a-z 0-9 - . _ ~`), keeps it, and sends `appChallenge`, the base64url SHA-256 of it (43 characters), to `start`.
2. The app opens `authorizeUrl` in the system browser. After the person approves, X returns to `callback`, which redirects to the app link (`APP_AUTH_REDIRECT`, by default `longyumine://auth`).
3. The app sends the `ticket` from that link with its `appVerifier` to `finish`. A ticket lasts 5 minutes and works once, whether or not the attempt passes.

**In a browser** (LONGYU MINE on the web) the page sends `client: "web"` to `start` and goes to `authorizeUrl` itself; `callback` sends it back to `WEB_AUTH_REDIRECT`, and it sends the ticket to `finish` with `platform: "web"`. A ticket from a web flow works only with `platform: "web"`, and a ticket from the app only without it. While `WEB_MINING` is off, every web step answers `web_mining_unavailable` (403).

The account is tied to the X account's numeric id; the username and the profile picture are refreshed at each sign-in. Errors: `ticket_invalid` (403), `sign_in_unavailable` (503), `region_blocked` and `region_unknown` (403).

### Sign-in with a wallet

A second key to the account: the wallet it already has (linked with `/v1/wallet/link`). Someone whose X account is suspended can still sign in, mine, claim and link a new X account afterwards. The message is in the shape of EIP-4361 (Sign-In with Ethereum), in the app's own words, so a wallet shows it as plain text; it costs nothing and sends no transaction.

| Method and path | Auth | Body | Result |
|---|---|---|---|
| `POST /v1/auth/wallet/challenge` | – | `address` | `message, nonce, expiresAt`. The answer is the same whether or not an account uses the address. The address can be in lower case or with its EIP-55 checksum (a mixed-case address must carry the correct one). A few messages per address and per client in 15 minutes |
| `POST /v1/auth/wallet/finish` | – | `address, nonce, signature, installId, platform` (`ios`, `android` or `web`) | `accessToken, refreshToken, newUser` (always false). The signature is verified as a plain EOA signing (personal_sign); smart-contract wallets are not accepted. A banned account signs in as it does with X (to appeal) and stays banned; a restricted one stays restricted. Errors: `challenge_invalid` (403: unknown, used or wrong-address nonce), `challenge_expired` (403), `signature_invalid` (403), `no_account_for_wallet` (404), `too_many_attempts` (429), `region_blocked` / `region_unknown` (403), `web_mining_unavailable` (403) |

1. The app sends the wallet's address to `challenge`.
2. The app signs the `message` with the wallet key (personal_sign).
3. The app sends the `address`, `nonce` and `signature` to `finish`.

A message works once, for 5 minutes, and only for the address it was made for.

### Linking a new X account

A signed-in account can replace its X account with a different one. This needs a fresh signature by the account's wallet, so a stolen session cannot swap in the thief's X account. A banned account cannot link.

| Method and path | Auth | Body | Result |
|---|---|---|---|
| `POST /v1/auth/x/link/challenge` | user | – | `address, message, nonce, expiresAt`. The wallet's address and a message to sign; asking again cancels the previous one |
| `POST /v1/auth/x/link/start` | user | `appChallenge, nonce, signature, client?` (`app` or `web`) | `authorizeUrl`: the X page to open, as `/v1/auth/x/start`. The wallet's signature of the link message is verified first. Errors: `challenge_invalid` (403), `challenge_expired` (403), `signature_invalid` (403), `wallet_required` (403), `account_restricted` (403) |
| `POST /v1/auth/x/link/finish` | user | `ticket, appVerifier` | `changed, xUsername, avatarUrl`. The same X account refreshes its username (changed: false). Another account using the X account gives `x_in_use` (409). A restricted account stays restricted under its new X name. Errors: `ticket_invalid` (403), `account_restricted` (403), `x_in_use` (409) |

1. The app sends a request to `link/challenge` and signs the `message` with the account's wallet.
2. The app sends `nonce`, `signature` and an `appChallenge` (as in X sign-in) to `link/start`.
3. The app opens `authorizeUrl` in the system browser; after approval, X redirects with a ticket.
4. The app sends the `ticket` and its `appVerifier` to `link/finish`.

## Device and wallet

| Method and path | Auth | Body | Result |
|---|---|---|---|
| `POST /v1/device/challenge` | user | – | `challengeId, nonce` |
| `POST /v1/device/attest` | user | `challengeId, token, keyId?` | `attested`; moves a new account to T1. From a browser, `token` is the human check's answer: a browser cannot prove its device |
| `POST /v1/wallet/challenge` | user | – | SIWE `nonce, domain, chainId` |
| `POST /v1/wallet/link` | user | `message, signature, reauthTicket?, appVerifier?` | Links the first wallet. Changing it waits out a 7-day cooldown and needs a fresh sign-in with X: `reauthTicket` and `appVerifier` from a `wallet-change` flow this user started, approved as the same X account. Errors: `reauth_required`, `reauth_invalid` (403) |
| `POST /v1/push/register` | user | `token` (Expo push token) | – |
| `GET /v1/push/web/key` | – | – | `publicKey`: the VAPID key a browser subscribes with. `web_push_off` (404) while the `WEB_PUSH_` settings are not set |
| `POST /v1/push/web/subscribe` | user | `endpoint, keys` (`p256dh, auth`), as PushSubscription.toJSON() gives them | Session reminders for this browser. `endpoint` is an https address of Google's, Mozilla's, Microsoft's or Apple's push service. An account keeps its five newest browsers; a browser another account subscribed moves to this one. `web_push_off` (404) |
| `POST /v1/push/web/unsubscribe` | user | `endpoint` | Takes the browser off this account's reminders |

## Mining and rewards

| Method and path | Auth | Body | Result |
|---|---|---|---|
| `POST /v1/mining/challenge` | user | – | `challengeId, nonce, pulseRequired, work`. The human check is decided once per user per day, and is always required in a browser; a new challenge cancels the previous one. `work.bits` is the puzzle's size; `work.output` (`index, l2Block`, or null when BSC cannot be read) is the state root to rebuild |
| `POST /v1/mining/start` | user | `challengeId, attestationToken, captchaToken?, work?` | `startedAt, endsAt, creditedDay`. A phone must send `attestationToken` (`attestation_required`, 400); a browser sends `captchaToken` and no attestation. `work`: `counter` (the puzzle's answer) and `parts` (`stateRoot, messagePasserRoot, blockHash` of the state root's block). Required of the devices in `PHONE_WORK_PLATFORMS` (`work_required`, 403); a wrong answer is refused (`work_invalid`, `chain_check_failed`, 403) |
| `POST /v1/mining/check` | user | `index, parts` | `match, counted, checks`. A state root rebuilt during a running session (`no_active_session`, 409); one of the last eight posted (`output_too_old`, `output_unknown`, 400). Each newer root counts once; parts that differ from what the API's own node rebuilds are refused (`chain_check_failed`, 403) |
| `GET /v1/mining/status` | user | – | Session, streak, tier, estimated rate, `balances` (null until the account has a wallet), `invites` (`active`: invited accounts counted today; `bps`: what they add to the rate; `bpsEach` and `capBps`: the rule, with `bpsEach` 0 while the invite bonus is off), `nodeBps` (what the account's LONGYU Node adds today, from its server's uptime so far; fixed at settlement) |
| `GET /v1/rewards` | user | – | The balances, `activeRootDay` and recent claims |
| `POST /v1/rewards/claim` | user | – | Queues a gasless claim |
| `GET /v1/rewards/proof/:address` | – | – | `chainId, distributor, day, cumulativeAmount, proof` for a direct claim |
| `GET /v1/activity` | user | query `before?` (a time) | The account's own `events`, newest first, at most 30, and `next`: the `before` of the next page, or null at the end. Each has `type` and `at`: `session` (`day`), `reward` (`day, amount`, dated by its settlement; from the first settlement with this list), `claim` (`status`, `amount` paid or null while it is not known, `txHash`), `task` (`task, kind`), `invite` (`handle`), `wallet` (`address, change`: `linked` or `changed`) |

**Balances** always add up: `earned = claimed + claimable + pending`.

| Field | Meaning |
|---|---|
| `claimed` | Paid out on chain |
| `claimable` | In the active root and not yet claimed |
| `pending` | Earned and not claimable yet: settled rewards waiting for their root, and an estimate for sessions not settled yet, the running one included |
| `entitled` | The account's cumulative entitlement in the ledger |
| `accrual` | `{ perHour, until }` while a session is running, otherwise null. The running session's part of `pending` grows at `perHour` until `until`; a client adds the time passed since `at` to `pending` and `earned` instead of asking again |
| `at` | When the numbers were taken |

## Verification

Mining does not need verification on testnet (see [MINING_SPEC.md](MINING_SPEC.md), "Tiers"). `verificationOpen` in `/v1/network` says whether an account can verify now.

| Method and path | Auth | Body | Result |
|---|---|---|---|
| `POST /v1/verification/session` | user | – | Starts a liveness and de-duplication check |
| `POST /v1/verification/webhook` | HMAC | `reference, status, uniqueKey?` | Vendor callback; header `x-longyu-signature: sha256=<hex>` |
| `POST /v1/verification/babt/challenge` | user | – | SIWE nonce for BNB Smart Chain (chain 56) |
| `POST /v1/verification/babt` | user | `message, signature` | Verifies holders of Binance's soulbound KYC token, one account each |

## Public

| Method and path | Result |
|---|---|
| `GET /health` | `ok` |
| `GET /v1/network` | Chain ID, RPC, explorer, gas token (BNB), reward token (tLONG), contract addresses, `verificationOpen` |
| `GET /v1/stats` | `miners` (accounts that can mine), `verifiedMiners`, total claimed, latest settlement |
| `GET /v1/leaderboard` | Top 100 by streak, among accounts that can mine and are not banned |
| `GET /data/roots/day-N-<hash16>.json` | A published data file, read from the store. The canonical URL is the `dataURI` in the root's on-chain `RootProposed` event |
| `POST /v1/faucet` | `address, captchaToken`; queued and sent by the relayer job; one per address per day |
| `POST /v1/appeals`, `GET /v1/appeals` | User appeals (signed in) |
| `GET /v1/orders/:orderId` | A partner order's status and, while it is open, how to pay it (router, call, arguments, and the token approval first). A mining plan order made before plans were withdrawn (27 November 2026) has no payment instructions |

## LONGYU Nodes

The design is [NODES.md](NODES.md). Everything here is off until `NODES_ENABLED` is on. A **Node** is the token a person owns (Node #123); **a server** is the machine that runs Nodes and proves it holds the chain. An account may own several Nodes, up to the sale's limit for one wallet. In this section times are unix seconds as numbers, and amounts are decimal strings (wei, or USDT units with 18 decimals). JSON fields keep the names of the design: `licence`, `licences` and `tokenId` are Nodes.

Slots are five minutes from the start of mining (288 a mining day). A server has a slot up when one of its proofs for that slot is accepted, and a Node has it up when the server running it in that slot had it up. A change of server counts from the next slot. A day's uptime gives two things. The holder's mining boost: all of `NODE_BOOST_BPS` from 90% uptime, in proportion from 50%, none below, within the boost cap; one for the account, however many of its Nodes are up. And each Node's own reward: up to 500 LONG a day (`NODE_DAILY_REWARD`) by the same rule, whether or not the holder mines, while the Node reward pool (`NODE_REWARD_POOL`) lasts; counted here and, with `NODE_REWARDS_CLAIMABLE` on (as on mainnet), added to the next mining root, so it is claimed with mining. An operator keeps `NODE_OPERATOR_FEE_BPS` of the reward for the slots its server ran someone else's Node; the boost is always the holder's.

| Method and path | Auth | Body | Result |
|---|---|---|---|
| `GET /v1/nodes/stats` | – | – | `enabled`, `sale` (`address, licence, chainId` 56, `usdt`, `mirror` (the Node mirror on LONGYU, or null); null while off), `seasons` (`id, start, end, cap, sold, priceUsd, open`), `free` (`cap, claimed`), `licences` (Nodes minted), `online` (servers with a proof accepted in the last 15 minutes), `vault` (`address, bnb, usdt`, the Liquidity Vault; null while BSC has not been read), `ops` (`address`), `rewardsTotal` (Node rewards counted on settled days), `rewardPool`. The sale is read from BSC at most every 30 seconds |
| `GET /v1/nodes` | user | – | The stats, and `offer` (`kind`: `free`, `discount` or `full`, and `discountBps`; null when `blocked`; a free Node or a discount shows here only, to the account it is for), `blocked` (null, `sale_off`, `banned`, `restricted`, `not_checked` or `wallet_full`), `canBuy` (how many more Nodes the account can buy now: the room in its wallet as the sale counts it, the free Node included, and what the open season has left), `wallet` (the account's wallet, which must buy), `licences` (its Nodes, each `tokenId, season, kind` (`free` or `paid`), `txHash`, `mirrorTxHash` (the mirror on LONGYU; null until made, or when it was there already), `runBy` (`mode`: `own` or `operator`, `server`, `operatorName`; null when no server runs it), `uptimeToday` (0 to 1, of the day's slots so far) and `rewards` (`today`, `total`)), `nodes` (the account's servers, newest first: `address, status` (`pending`, `active` or `revoked`), `version, firstSeen, lastSeen, lastProofAt, uptimeToday, hosting, hostingName, hosted` (other people's Nodes it runs), `capacity, listed`), `boostTodayBps`, `rewards` (all its Nodes: `today`, what today's uptime so far gives, a projection that settlement fixes; `total`, settled days), `operatorRewards` (the same for its fees as an operator). Refused with `wallet_required` (403) without a wallet |
| `POST /v1/nodes/pass` | user | `kind`: `buy` or `free`; `quantity?` (a buy only, 1 by default) | `pass` (`wallet, kind` 0 or 1, `discountBps, quantity, nonce` (a decimal string; never signed twice), `deadline`), `signature`, `sale, chainId` 56, `seasonId` (the open season; null for a free Node) and `price` (`usdt, bnbWei`, for the whole quantity; null for a free Node; `bnbWei` is `"0"` while the sale's BNB price feed cannot be used, and then only USDT can pay). The EIP-712 pass the sale checks (domain `LONGYU Node Sale`, version `1`), for the account's own wallet, good for 15 minutes. A free Node is one Node, once an account. The discount is for one Node: a pass for one carries it until the discounted Node is recorded; a pass for several carries none. Errors: `nodes_off` (403: off, no pass key, or the sale paused), `not_eligible` (403: banned, restricted, not past the device check, no free Node to claim, or the device already got a pass for another account), `wallet_full` (409), `quantity_too_large` (400: more than the wallet's room or the season's Nodes left), `no_open_season` (409), `nodes_unavailable` (503: BSC cannot be read), `node_pass_limit` (429, ten a day an account), `node_pass_ip_limit` (429, ten accounts a day a network) |
| `POST /v1/nodes/approve` | user | `node` | `ok`. Makes a waiting server, set up for the account's wallet, the account's; no Node is needed, to run a server or to host. The account's Nodes that no server runs run on it from the next slot, as many as it has room for. Errors: `node_not_found` (404), `not_your_node` (403) |
| `POST /v1/nodes/revoke` | user | `node` | `ok`. Drops the server: from the next slot it runs no Node, and its hosting stops |
| `POST /v1/nodes/run-own` | user | `server`, `tokenIds?` | `ok`. Runs the named Nodes (all the account's by default) on one of its own approved servers, from the next slot. Errors: `licence_needed` (403: no Node, or one named that is not the account's), `node_not_found` (404), `not_your_server` (403), `operator_full` (409) |
| `POST /v1/nodes/delegate` | user | `server`, `tokenIds?` | `ok`. Runs the named Nodes (all the account's by default) on a listed operator's server, from the next slot; on the account's own server it is `run-own`. Errors: `licence_needed` (403), `node_not_found` (404), `not_listed` (403), `operator_full` (409: the server would run more than `NODE_OPERATOR_MAX` Nodes, its owner's included) |
| `POST /v1/nodes/hosting` | user | `server, on`, `name` (with `on: true`) | `ok`. Hosting on one of the account's approved servers under a public name, or off: then the Nodes it runs for others stop from the next slot. A name is 3 to 32 letters, numbers, spaces, dots, dashes or underscores, trimmed, and one server's at a time whatever its case. Errors: `not_your_server` (403), `invalid_name` (400), `name_taken` (409) |
| `GET /v1/nodes/operators` | – | – | `operators`: the servers with hosting on and each of the last three closed days at 90% uptime or more, `server, name, hosted, capacity, uptime7d` (0 to 1), `version, since`; the most reliable first |

**The servers' endpoints.** Every body carries `node` (the node key's address), `ts` (within 60 seconds of the API's clock) and `sig`: the node key's EIP-191 signature of `keccak256(utf8("LONGYU node " + kind + "\n" + canonicalJson(body without sig)))`, as @longyu/node-proof makes it. Refusals: `node_ts_invalid` and `node_signature_invalid` (401), `nodes_off` (403), `node_rate_limited` (429, counted per server once its signature is good, and per network), `nodes_unavailable` (503).

| Method and path | Body | Result |
|---|---|---|
| `POST /v1/node-agent/hello` | `owner` (the LONGYU wallet), `version` | `status` (`pending`, `active` or `revoked`), `licence` (`tokenId, season`: its owner's first Node it runs) when it runs one of its owner's own, and `hosted`: the Nodes it runs in this slot, its owner's own included. A new server waits for its owner's approval; one that names another owner stops running Nodes and waits for that owner. Errors: `owner_unknown` (404: no account uses the wallet), `too_many_nodes` (429: ten servers a wallet) |
| `POST /v1/node-agent/challenge` | – | `slot, nonce, address, expiresAt`: a random address to prove within 60 seconds. One a slot: asked again, the same one; once answered or expired, `slot_used` (409) until the next slot. Errors: `node_not_found` (404), `node_not_active` (403: waiting for approval, or dropped) |
| `POST /v1/node-agent/proof` | `nonce, blockNumber, blockHash, accountProof` (`eth_getProof(address, [], block).accountProof`), `sync?` (the node's own view, kept for display) | `ok`, `reason` when not, `uptimeToday` (0 to 1), `hosted` (as in `hello`). Accepted when the nonce is the open challenge, within its minute, the block is LONGYU's (its hash matches the API's own node) and at most `NODE_MAX_LAG_BLOCKS` behind the safe head, and the proof verifies against that block's state root. One accepted proof marks the slot up for every Node the server runs in it. `reason`: `wrong_nonce` (the challenge stays open), `expired`, `unknown_block`, `not_canonical`, `too_old`, `bad_proof`; any of the last five closes the slot. The same answer sent again gets the same reply |

**Admin.** `GET /v1/admin/nodes` (key or session) answers `licences`, `free` (`cap, claimed`), `nodes` (`active, pending, online`), `allocations` (`id, status, requestedBy, approvedBy, createdAt`, and how many ids each list holds: `free, discount`), `rewardsTotal` and `rewardPool`; it names no account. `GET /v1/admin/nodes/candidates?after=<userId>&limit=5000` (session) answers plain facts about the accounts with a wallet, in account id order, for the admins' own review: `rows` (`userId, xId` (null for an account made with an email address), `xUsername, wallet, joinedAt, daysMined, lastMinedDay, claimed` (LONG claimed at least once, by any wallet it has had), `checked` (past the device check), `clean` (not banned or restricted, no open flag, no hold confirmed)) and `next` (the `after` of the next page, or null). The API holds no rule for choosing. `POST /v1/admin/nodes/allocations` (session) takes `free` and `discount`, lists of account ids, and answers `id, status: "pending", free, discount`; refused, with the ids named: `allocation_refused` (400: `unknown, banned, restricted, notChecked`, and `listed`, already on an approved list of the same kind), `allocation_overlap` (400: on both lists), `allocation_too_large` (400: past `NODE_FREE_COUNT` or `NODE_DISCOUNT_COUNT` with the approved lists counted), `allocation_empty` (400). `POST /v1/admin/nodes/allocations/:id/approve` needs another admin than the one who made it (`second_admin_required`, 403; `allocation_not_pending`, 404), checks the caps and the approved lists again (`allocation_too_large` or `allocation_refused`, 409) and answers `id, status: "approved"`.
