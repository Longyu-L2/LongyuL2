# Telegram bot

The bot for [LONGYU chat](https://t.me/LongyuNetwork_chat). It asks Telegram for updates by long polling, so it needs no public address and no webhook, and it keeps its state in memory.

## What it does

| | |
|---|---|
| New members | Held (no messages) and asked to tap one of four buttons: a named picture or the answer to a small sum. The right tap lets them in with the group's own default permissions and shows a welcome with the official links for a minute. A wrong tap gets one new check; a second removes them. No tap within `VERIFY_TIMEOUT_SECONDS` removes them too. Removed means banned and unbanned at once, so they can join again. Only the member the check is for can answer it; anyone else is told "This check is not for you". Members added by an admin, and admins or the creator joining, are not checked. Someone who left while muted and joins again gets the mute back after the check, and keeps it rather than being removed if they fail (a ban and unban would clear it) |
| Bots | A bot added by anyone but an admin is removed |
| Join and leave messages | Deleted |
| Links | A message from anyone but an admin with a link that is not on the list is deleted, with a notice that deletes itself after 20 seconds. The bot reads url and text_link entities (the hidden address of a text link too), domains written as plain text, and the addresses of buttons. Mentions are not links. Edited messages are checked as well |
| Forwards | Forwards from another group or channel are deleted, except from the LONGYU channel and the group's linked channel |
| Strikes | The third link or forward in 24 hours mutes the member for an hour |
| Floods | More than `FLOOD_MESSAGES` messages in `FLOOD_SECONDS` mutes the member for `FLOOD_MUTE_SECONDS`; the extra messages are deleted |
| Questions | Questions in English, Chinese, Indonesian or Vietnamese get a short answer with the right link: in Simplified Chinese when the message has Chinese characters, otherwise in English. Topics: what LONGYU is, the official links, adding the network to a wallet (and the "Internal JSON-RPC error"), the testnet, gas, the bridge, withdrawals and why they take an hour, mining and claiming, LONG mined so far, live numbers, the Genesis NFT, official contracts, LONGYU Swap, building on LONGYU, the explorer, wallet safety, exporting a private key (where to find it, and why a key made on the phone is not on the web), FUD (claims of a scam, a rug, a cash grab and the like, in English or Chinese, answered calmly with what anyone can check on the explorer), audits, listing and TGE questions, airdrops, lost BNB or the wrong network, the app not working, wallet problems, invites, and boosts (there are none). In the group a topic word must come with a question (a question mark, or a question word in any of the four languages, such as "how", "bagaimana" or "làm sao"); a clear phrase ("chain id", "contract address", "I lost my BNB") is enough on its own. Each answer is given at most once per `REPLY_COOLDOWN_SECONDS` in each language |
| Commands | `/links`, `/about`, `/network`, `/bridge`, `/withdraw`, `/gas`, `/mine` (or `/claim`), `/supply`, `/stats`, `/genesis` (or `/mint`), `/contracts`, `/swap`, `/explorer`, `/dev`, `/testnet`, `/wallet`, `/key` (or `/export`, `/privatekey`), `/faq`, `/help`, and `/start` in a private chat; they make up the menu next to the message box. In the group each command is answered at most once in 30 seconds, each on its own clock (so `/links` and then `/bridge` are both answered); a command addressed to another bot (`/links@OtherBot`) is left alone |
| Live numbers | `/supply` (and supply questions) reads LONG's `totalSupply` from LONGYU: before the TGE LONG is created only by mining and Node rewards, so that is what has been earned. `/stats` adds the latest block and the Genesis NFTs minted. Read from `L2_RPC_URL` with a 5-second timeout and kept for a minute (the block for 30 seconds); when the RPC cannot be reached the bot says so. `/tokenomics` gives only the published supply (750,000,000), its split and the TGE window |

Admins are the group's administrators (read from Telegram every 10 minutes and whenever an admin is added or removed), anonymous admins posting as the group, and the linked channel's automatic forwards. None of the rules apply to them, and the bot does not answer their questions.

Every text the bot sends is in [src/texts.ts](src/texts.ts). Answers to questions are in English and Simplified Chinese (the Chinese one for a message written in Chinese); everything else is English only, whatever language someone writes in or their Telegram app is set to: commands, `/help`, `/faq`, `/start`, the notices, the human check, the welcome and the menu. Tests check both: no Chinese character in the English-only texts, and Chinese answers that carry the same addresses, numbers and links as the English ones. The command menu is set once, in English; at start the bot also removes a Chinese menu an earlier version had set.

Logs are JSON lines: what happened, the chat and user ids, and for a removed link only its host. They never hold the token or what members wrote.

After a restart the counts start again. A check posted before it still works when tapped: the bot sees the member is still held and puts a new check on the same message. A member who never taps an old check stays held until an admin lets them in, or they leave and join again.

## Setting it up in the group

1. Create the bot with [@BotFather](https://t.me/BotFather) and keep its token for `TELEGRAM_BOT_TOKEN`.
2. Add the bot to the group and make it an admin with these rights:
   - **Delete messages**: links, forwards, floods, join and leave messages, its own notices;
   - **Ban users**: holding new members, muting, removing;
   - **Invite users via link** (optional: the bot does not use it).

   It needs no other right.
3. BotFather's privacy mode does not matter once the bot is an admin: admins get every message. Telegram also sends member updates (`chat_member`) only to admins, which is how the bot sees joins in a large group that shows no join messages.
4. The bot looks after LONGYU chat (`-1006036504858`) and no other group unless `CHAT_IDS` says so. A group's id is in the bot's log when it is added or made an admin (`{"event":"bot_status","chat":-100…}`).

## Settings

| Variable | Meaning |
|---|---|
| `TELEGRAM_BOT_TOKEN` | From @BotFather. A secret; never logged |
| `CHAT_IDS` | The groups the bot looks after, comma-separated: LONGYU chat, `-1006036504858`, by default. `any`: every group it is in |
| `L2_RPC_URL` | Where the live numbers are read: `https://rpc.longyu.network` |
| `VERIFY_TIMEOUT_SECONDS` | How long a new member has to pass the check: 300 |
| `ALLOWED_LINK_HOSTS` | The links members may post, comma-separated: `host`, `*.host` for every subdomain, or `host/path` for that path and below it. By default `longyu.network`, `*.longyu.network` (explorer.longyu.network and the other pages), `x.com/LongyuNetwork`, `twitter.com/LongyuNetwork`, `t.me/LongyuNetwork_chat`, `t.me/LongyuNetwork_BNB` and `bscscan.com`. `www.` is ignored, and telegram.me counts as t.me |
| `OFFICIAL_CHANNELS` | Channels whose posts may be forwarded in, by username or id: `LongyuNetwork_BNB` |
| `FLOOD_MESSAGES`, `FLOOD_SECONDS`, `FLOOD_MUTE_SECONDS` | 6 messages, 10 seconds, 600 seconds |
| `REPLY_COOLDOWN_SECONDS` | How long before the same answer is given again in the group: 180 |
| `PORT`, `HOST` | `GET /health` listens here: 8080, every address |

Defaults are in [src/config.ts](src/config.ts). `GET /health` answers 200, or 503 once Telegram has not answered a poll for 5 minutes.

## Run

```sh
npm test -w @longyu/tgbot
npm run typecheck -w @longyu/tgbot
TELEGRAM_BOT_TOKEN=… npm start -w @longyu/tgbot
```

The image builds from the repository root: `docker build -f apps/tgbot/Dockerfile .`. Run one copy only: Telegram hands updates to one poller at a time.
