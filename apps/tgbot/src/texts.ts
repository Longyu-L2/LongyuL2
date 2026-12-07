/**
 * Everything the bot says. Edit freely: the texts are plain (the bot escapes them), `backticks` show as
 * code, and {who}, {duration}, {target}, {amount}, {block}, {genesis} and {long} are filled in where
 * they appear.
 *
 * Languages: answers to questions (ANSWERS, LIVE, FALLBACK) are in Simplified Chinese when the message
 * has Chinese characters, so FUD in Chinese gets a real reply; everything else (commands, /help, /faq,
 * notices, the human check, the menu) is English only.
 *
 * House rules for these texts, in both languages: short and plain; no hype and no promise of value or
 * price; mining is free and needs nothing bought (no paid boosts or speed-up cards; LONGYU Nodes are
 * optional, "up to 500 LONG a day", never a sure amount); the chain is "LONGYU" or "a Layer
 * 2 on BNB Smart Chain", and the software under it is not named; a withdrawal takes about 1 to 1.5
 * hours; LONG's supply, its split, the mining season and the TGE window only as published (the
 * tokenomics answer), and no TGE date, price or listing beyond that. In Chinese, a link is followed by
 * a space or a line break, never by Chinese punctuation.
 */

export type Lang = "en" | "zh";

/** Questions with a fixed answer, by what they are about. */
export type StaticTopic =
  | "links"
  | "about"
  | "network"
  | "testnet"
  | "gas"
  | "bridge"
  | "withdraw"
  | "withdrawTime"
  | "mining"
  | "genesis"
  | "contracts"
  | "swap"
  | "dev"
  | "safety"
  | "exportKey"
  | "explorer"
  | "fud"
  | "audit"
  | "listing"
  | "airdrop"
  | "lost"
  | "app"
  | "support"
  | "invite"
  | "boost"
  | "nodes"
  | "nodeRun"
  | "tokenomics";

/** Questions answered with numbers read from the chain at the time. */
export type LiveTopic = "supply" | "stats";

export type Topic = StaticTopic | LiveTopic;

/** Official contracts on LONGYU mainnet, and the bridge's on BSC. */
export const CONTRACTS = {
  long: "0x227d09Ed52A9aaB1c58CeA205E31DFc7d7cb7D13",
  genesis: "0xeAfd490DA1a0e7970f9869D3ae3df4CA63CA1e9F",
  wbnb: "0x4200000000000000000000000000000000000006",
  swapFactory: "0xbCb5dFD7F8FBcB63eF4438E62F3b8456F08Ee693",
  swapRouter: "0x39232e1F40a70e1B9d6c78945a5Bc0aE769646B5",
  bscPortal: "0x09BD641f8A55cDC49851f828cb392134c9aE35eb",
  bscStandardBridge: "0xA44A484bfDBfB97951A172fC798389Dd37599a5a",
} as const;

const C = CONTRACTS;
const GENESIS_ON_EXPLORER = `https://explorer.longyu.network/address/${C.genesis}`;

const COMMANDS = `/links official links
/about what LONGYU is
/network add LONGYU to your wallet
/bridge move BNB in and out
/withdraw back to BSC
/gas fees on LONGYU
/mine mining and claiming
/node LONGYU Nodes
/runnode run your Node on a server
/supply LONG mined so far
/tokenomics LONG's supply and plan
/stats live numbers
/genesis the Genesis NFT
/contracts official addresses
/swap LONGYU Swap
/explorer the explorer
/dev build on LONGYU
/testnet the testnet
/wallet keep your wallet safe
/key export your private key
/faq common questions`;

const EN: Record<StaticTopic, string> = {
  links: `Official LONGYU links:
Website: https://longyu.network
Mining app: https://mine.longyu.network
Android app: https://mine.longyu.network/download/android
LONGYU Nodes: https://mine.longyu.network/node
Run a Node: https://blog.longyu.network/running-a-longyu-node
Bridge: https://bridge.longyu.network
Explorer: https://explorer.longyu.network
Genesis NFT: https://app.longyu.network/genesis
Swap: https://dex.longyu.network
Developers: https://longyu.network/developers
Blog: https://blog.longyu.network
X: https://x.com/LongyuNetwork
Channel: https://t.me/LongyuNetwork_BNB

Only use these. Admins never DM you first.`,
  about: `LONGYU is a Layer 2 that settles on BNB Smart Chain (chain 56). Transactions run on LONGYU, cheap and fast: a block every 250 ms, four a second. LONGYU posts its data to BSC, which is where it settles.

It's EVM-compatible: the same Solidity, wallets and tools as BSC and Ethereum. Gas is BNB bridged from BSC: https://bridge.longyu.network`,
  network: `LONGYU mainnet:
Network name: LONGYU
Chain ID: 668800
RPC: https://rpc.longyu.network
Currency: BNB (18 decimals)
Explorer: https://explorer.longyu.network

MetaMask: Settings → Networks → Add network manually, then fill in the above. Or use "Add LONGYU to wallet" on https://explorer.longyu.network or https://longyu.network.

"Internal JSON-RPC error"? Edit the LONGYU network in your wallet and make sure the RPC is exactly https://rpc.longyu.network: an old address from launch day no longer works. Some wallet apps show added networks but won't sign on them. MetaMask, OKX Wallet and Trust Wallet work.`,
  testnet: `LONGYU Testnet, for testing only (tBNB has no value):
Chain ID: 668801
RPC: https://rpc-testnet.longyu.network
Explorer: https://scan-testnet.longyu.network
Currency: tBNB
Faucet: https://testnet.longyu.network/faucet
It settles on BSC testnet (chain 97).`,
  gas: `Gas on LONGYU is paid in BNB, and it's tiny. The base fee is 0 and the node suggests 0.001 gwei. A BNB transfer costs about 0.00000002 BNB, a Genesis mint about 0.00000016 BNB.`,
  bridge: `Bridge: https://bridge.longyu.network
BSC → LONGYU: deposits arrive about a minute later (after 15 BSC blocks).
LONGYU → BSC: withdrawals take about 1 to 1.5 hours and are finished automatically for a 0.0001 BNB fee, sent to the same address on BSC.

Deposit didn't arrive? The balance is on LONGYU, not BSC: switch your wallet to LONGYU (chain ID 668800) and check your address on https://explorer.longyu.network.

Bridge contracts on BSC: the bridge's portal ${C.bscPortal} and the standard bridge ${C.bscStandardBridge}.`,
  withdraw: `Withdraw from LONGYU to BSC on https://bridge.longyu.network. It takes about 1 to 1.5 hours and is finished automatically for a 0.0001 BNB fee. The BNB arrives at the same address on BSC.`,
  withdrawTime: `A withdrawal waits out a proof window. LONGYU posts its state to BSC, and a withdrawal can be finished on BSC only after the state that includes it is posted and its window has passed: that's what lets BSC check it.

In all it takes about 1 to 1.5 hours, and it's finished automatically for a 0.0001 BNB fee. The BNB arrives at the same address on BSC.`,
  mining: `Mine at https://mine.longyu.network (web) or with the Android app: https://mine.longyu.network/download/android

Start a session each day. Rewards are published once a day and you claim them to your own wallet on LONGYU (chain ID 668800). The mining season runs from 4 Dec 2026 to 4 Mar 2027.

Mining is free. While the season runs, a LONGYU Node counts your mining double on the days it's online: /node
Your invite link is on the Profile tab.`,
  genesis: `The Genesis NFT is free, one per wallet, open until 11 Dec 2026, 13:17 UTC: https://app.longyu.network/genesis

You need at least 0.001 BNB on LONGYU to mint. That's a balance check, not a price: it stays in your wallet. The mint costs about 0.00000016 BNB in gas. No BNB on LONGYU yet? Bridge some: https://bridge.longyu.network

It has no utility and comes with no promises. It's proof you were early.
Contract: ${C.genesis}

Wallet error? Check that its LONGYU network uses the RPC https://rpc.longyu.network. MetaMask, OKX Wallet and Trust Wallet work.`,
  contracts: `Official contracts on LONGYU:
LONG: ${C.long}
Genesis: ${C.genesis}
WBNB: ${C.wbnb}
LONGYU Swap factory: ${C.swapFactory}
LONGYU Swap router: ${C.swapRouter}

Check any address on https://explorer.longyu.network: official tokens carry "Official" and LONGYU's own tokens a tick. Anything else using the LONGYU name is not ours.`,
  swap: `LONGYU Swap: https://dex.longyu.network
Swap tokens and add liquidity on LONGYU; gas is BNB.

LONG can't be traded until TGE. Tokens other people launch aren't checked by LONGYU: do your own research.`,
  dev: `Developer guide: https://longyu.network/developers

Deploy with Foundry or Hardhat to RPC https://rpc.longyu.network, chain ID 668800. Solidity up to 0.8.28, with evm_version cancun.

Verify with Foundry:
\`forge verify-contract <address> <path:Name> --verifier blockscout --verifier-url https://explorer.longyu.network/api --chain-id 668800\`
Explorer API: https://explorer.longyu.network/api-docs

Common contracts (Safe multisig, ERC-4337 EntryPoint) are already deployed: see the guide. Test on the testnet first (/testnet), with tBNB from its faucet.`,
  safety: `Keep your wallet safe:
Your seed phrase and private key are yours alone. Never share them, and never type them into a site someone sends you.
Admins never DM you first, and this bot never asks you for anything.
"Support", "airdrop" or "recovery" offers in your DMs are scams.
Only use the official links: /links`,
  explorer: `Explorer: https://explorer.longyu.network
Search any address, transaction hash, block or token. Official tokens carry "Official" and LONGYU's own tokens a tick: anything else using the LONGYU name is not ours.

For BSC, use https://bscscan.com.`,
  fud: `Fair to ask. Here's what you can check yourself:

Mining is free, and you never have to buy anything to mine.
The Genesis mint is free. The 0.001 BNB only has to be held: it never leaves your wallet. The mint costs about 0.00000016 BNB in gas, and the contract can't receive BNB. It's verified here: ${GENESIS_ON_EXPLORER}
LONGYU's contracts are public and verified on https://explorer.longyu.network
Bridge deposits arrive in about a minute, and anyone can check them on the explorer.
60% of LONG's 750,000,000 goes to miners and Node runners, and there are no private investors: /tokenomics
The team never DMs you first and never asks for your seed phrase.`,
  audit: `The contracts are public and verified on https://explorer.longyu.network, so anyone can read them. They were reviewed in-house; we don't claim an outside audit. Mining and the Genesis mint are free.`,
  listing: `TGE is planned between late December 2026 and March 2027. The date will be announced at least 7 days in advance, first on the channel: https://t.me/LongyuNetwork_BNB

Until TGE, LONG is locked: it can't be moved or traded. No price or listing has been announced. The full plan: /tokenomics`,
  airdrop: `There is no airdrop. LONG comes from mining and LONGYU Nodes: start a session in the app each day (/mine). A "LONGYU airdrop" in your DMs or on another site is a scam.`,
  lost: `Let's find it. Look up your address or the transaction hash on the right explorer: https://explorer.longyu.network for LONGYU, https://bscscan.com for BSC.

Bridged BNB is on LONGYU, not BSC: switch your wallet to LONGYU (chain ID 668800) to see it.

Sent to your own address on another network? The same key controls that address on every EVM chain: add that network to your wallet and it's there. Sent to an exchange on a network it doesn't support? Only the exchange can help.

Nobody can reverse a transaction. Anyone offering to recover funds for a fee is a scammer.`,
  app: `Sorry about that. Try the web app at https://mine.longyu.network, or get the latest Android app from https://mine.longyu.network/download/android. Clearing the browser or app cache often helps, and check that you're signed in with X.

Still stuck? Post here with a screenshot and an admin will help.`,
  support: `Post here with a screenshot of what you see and an admin will help. Never post or send your seed phrase or private key, and don't trust anyone who DMs you offering help.`,
  invite: `Your invite link is in the LONGYU MINE app: open Profile, then Copy link or Share invite.`,
  exportKey: `Export private key: open LONGYU MINE on the phone or browser where you created your wallet → Wallet → Export private key.
• Created it on your phone and now on the web? Export it from the phone.
• Linked your own wallet (like MetaMask)? Your key is in that wallet app, not in LONGYU.
The app now says this on the Wallet screen when the key isn't on that device.
Never share your private key or seed phrase with anyone. Admins will never ask for it.`,
  boost: `Mining is free: there are no paid boosts and no speed-up cards. Anyone selling one isn't LONGYU. The one thing LONGYU sells is the optional LONGYU Node: /node`,
  nodes: `LONGYU Nodes: https://mine.longyu.network/node

Each Node earns up to 500 LONG a day, by its server's uptime, for 90 days: up to 45,000 LONG per Node. Nodes bought up to 4 Dec 2026 start their 90 days on 4 Dec 2026. Node rewards are claimed daily together with mining.

At the end of the 90 days, Node rewards the pool didn't pay out are shared among Node runners by how many days each ran, up to as much again as each Node earned: up to 90,000 LONG per Node in all. What's left is burned.

While the mining season runs, your mining also counts double on the days your Node is online.

Get one in LONGYU MINE, on the Nodes tab: on the web at https://mine.longyu.network/node or in the Android app https://mine.longyu.network/download/android
You pay from your app wallet on BNB Smart Chain, in USDT or BNB. Season 2 is 15% off until 14 Dec, 03:00 UTC: 16.15 USDT per Node instead of 19 USDT. Later seasons cost more. Buy as many as you like, up to 50 in one purchase.

Then it needs a server: run your own (/runnode), or pick a community operator on the Nodes tab who runs it for 10% of the Node rewards. Your double mining stays yours in full.

A Node is optional: mining stays free.`,
  nodeRun: `Run your LONGYU Node on a server that stays on, Linux or Windows: 4 CPUs, 8 GB of memory, 250 GB of SSD, and Docker.

Linux:
\`git clone https://github.com/Longyu-L2/LongyuL2.git\`
\`cd LongyuL2\`
\`sh chain/node/install.sh\`
Windows: install Docker Desktop, then in the LongyuL2 folder run \`chain\\node\\install.bat\`

The installer asks for your LONGYU wallet address and prints the server's address. Then open the Nodes tab in LONGYU MINE and approve that server. A new server starts from a recent snapshot, so it catches up quickly. No port needs to be opened.

Step by step: https://blog.longyu.network/running-a-longyu-node
Full guide: https://github.com/Longyu-L2/LongyuL2/tree/main/chain/node

No server? Pick a community operator on the Nodes tab instead.`,
  tokenomics: `LONG's total supply is 750,000,000, fixed for good. 60% goes to miners and Node runners. No airdrops, no private investors.

Node rewards: 40%, 300,000,000 LONG
Mining: 20%, 150,000,000 LONG
Treasury: 15%, 112,500,000 LONG, locked 6 months, then released over 24 months
Liquidity: 10%, 75,000,000 LONG, in the DEX pools at TGE
Community sale: 10%, 75,000,000 LONG, 75% at TGE and 25% one month later
Team: 5%, 37,500,000 LONG, locked 12 months, then released over 24 months

The mining season runs from 4 Dec 2026 to 4 Mar 2027. LONG that is never mined or earned is never created, and every week LONGYU buys back and burns LONG from its revenue (gas, withdrawal and DEX fees), each burn a public transaction.

TGE is planned between late December 2026 and March 2027, announced at least 7 days in advance. Until then LONG is locked. On 7 December 2026 LONG moved to its new contract, with 750,000,000 as its maximum: 0x227d09Ed52A9aaB1c58CeA205E31DFc7d7cb7D13. Every balance moved over 1:1, with nothing for you to do.

More: https://longyu.network/tokenomics`,
};

const ZH: Record<StaticTopic, string> = {
  links: `LONGYU 官方链接：
官网：https://longyu.network
挖矿应用：https://mine.longyu.network
安卓应用：https://mine.longyu.network/download/android
LONGYU 节点：https://mine.longyu.network/node
运行节点：https://blog.longyu.network/running-a-longyu-node
跨链桥：https://bridge.longyu.network
区块浏览器：https://explorer.longyu.network
创世 NFT：https://app.longyu.network/genesis
兑换：https://dex.longyu.network
开发者：https://longyu.network/developers
博客：https://blog.longyu.network
X：https://x.com/LongyuNetwork
频道：https://t.me/LongyuNetwork_BNB

请只认准以上链接。管理员不会主动私信你。`,
  about: `LONGYU 是一条结算在 BNB 智能链（链 ID 56）上的二层网络（Layer 2）。交易在 LONGYU 上执行，便宜又快：每 250 毫秒出一个块，也就是每秒四个。LONGYU 把数据发布到 BSC，最终在 BSC 上结算。

它兼容 EVM，Solidity、钱包和开发工具都和 BSC、以太坊一样。Gas 用从 BSC 跨过来的 BNB 支付：
https://bridge.longyu.network`,
  network: `LONGYU 主网：
网络名称：LONGYU
链 ID：668800
RPC：https://rpc.longyu.network
货币：BNB（18 位小数）
区块浏览器：https://explorer.longyu.network

MetaMask：设置 → 网络 → 手动添加网络，把上面的信息填进去就行。也可以在 https://explorer.longyu.network 或 https://longyu.network 上点「Add LONGYU to wallet」直接添加。

钱包提示「Internal JSON-RPC error」？在钱包里编辑 LONGYU 网络，确认 RPC 正好是 https://rpc.longyu.network
上线当天用过的旧地址已经停用了。有些钱包应用能显示你添加的网络，却不能在上面签名。MetaMask、OKX Wallet 和 Trust Wallet 都没问题。`,
  testnet: `LONGYU 测试网，只用来测试（tBNB 没有任何价值）：
链 ID：668801
RPC：https://rpc-testnet.longyu.network
区块浏览器：https://scan-testnet.longyu.network
货币：tBNB
水龙头：https://testnet.longyu.network/faucet
测试网结算在 BSC 测试网（链 ID 97）上。`,
  gas: `LONGYU 上的 gas 用 BNB 支付，而且非常便宜。基础费用是 0，节点建议 0.001 gwei。转一笔 BNB 大约 0.00000002 BNB，铸造一个创世 NFT 大约 0.00000016 BNB。`,
  bridge: `跨链桥：https://bridge.longyu.network
BSC → LONGYU：充值大约一分钟后到账（等 15 个 BSC 区块确认）。
LONGYU → BSC：提现大约要 1 到 1.5 小时，会自动完成，手续费 0.0001 BNB，BNB 会到你在 BSC 上的同一个地址。

充值没看到？余额在 LONGYU 上，不在 BSC 上。把钱包切换到 LONGYU 网络（链 ID 668800），再到 https://explorer.longyu.network 查一下你的地址。

BSC 上的跨链合约：跨链桥入口合约 ${C.bscPortal}，标准桥 ${C.bscStandardBridge}。`,
  withdraw: `从 LONGYU 提回 BSC 用的也是跨链桥：
https://bridge.longyu.network

大约需要 1 到 1.5 小时，会自动完成，手续费 0.0001 BNB。BNB 会到你在 BSC 上的同一个地址。`,
  withdrawTime: `提现要等一个证明窗口。LONGYU 会把自己的状态发布到 BSC，只有包含这笔提现的状态已经发布、并且窗口期过了，提现才能在 BSC 上完成，这样 BSC 才能核验它。

整个过程大约 1 到 1.5 小时，会自动完成，手续费 0.0001 BNB。BNB 会到你在 BSC 上的同一个地址。`,
  mining: `挖矿用 LONGYU MINE：
网页版：https://mine.longyu.network
安卓版：https://mine.longyu.network/download/android

每天开始一次挖矿。奖励每天公布一次，你可以领取到自己在 LONGYU（链 ID 668800）上的钱包里。本挖矿季从 2026 年 12 月 4 日持续到 2027 年 3 月 4 日。

挖矿完全免费。挖矿季期间，LONGYU 节点在线的日子里，你的挖矿按双倍计算：/node
邀请链接在「我的」页面。`,
  genesis: `创世 NFT 免费铸造，每个钱包限一个，开放到 2026 年 12 月 11 日 13:17（UTC）：
https://app.longyu.network/genesis

铸造时钱包在 LONGYU 上要有至少 0.001 BNB。这只是余额检查，不是价格，BNB 一直留在你自己的钱包里。铸造本身只花约 0.00000016 BNB 的 gas。LONGYU 上还没有 BNB？先从这里跨过来：
https://bridge.longyu.network

它没有用途，也不附带任何承诺，只是你早期参与的证明。
合约：${C.genesis}

钱包报错？检查一下钱包里 LONGYU 网络的 RPC 是否为：
https://rpc.longyu.network
MetaMask、OKX Wallet 和 Trust Wallet 都可以用。`,
  contracts: `LONGYU 上的官方合约：
LONG：${C.long}
创世 NFT：${C.genesis}
WBNB：${C.wbnb}
LONGYU Swap 工厂合约：${C.swapFactory}
LONGYU Swap 路由合约：${C.swapRouter}

任何地址都可以在 https://explorer.longyu.network 上核对：官方代币带「Official」标记，LONGYU 自己的代币带勾号。其他打着 LONGYU 名号的都不是我们的。`,
  swap: `LONGYU Swap：https://dex.longyu.network
在 LONGYU 上兑换代币、添加流动性，gas 用 BNB。

LONG 在 TGE 之前不能交易。别人发行的代币 LONGYU 不做审核，请自己做好研究。`,
  dev: `开发者指南：https://longyu.network/developers

用 Foundry 或 Hardhat 部署：链 ID 668800，RPC https://rpc.longyu.network
Solidity 最高支持 0.8.28，evm_version 设为 cancun。

用 Foundry 验证合约：
\`forge verify-contract <address> <path:Name> --verifier blockscout --verifier-url https://explorer.longyu.network/api --chain-id 668800\`
浏览器 API 文档：https://explorer.longyu.network/api-docs

常用合约（Safe 多签、ERC-4337 EntryPoint）已经部署好了，详见开发者指南。建议先在测试网上试（/testnet），tBNB 去水龙头领。`,
  safety: `保护好你的钱包：
助记词和私钥只属于你自己。不要告诉任何人，也不要输入到别人发给你的网站里。
管理员不会主动私信你，这个机器人也不会向你要任何东西。
私信里所谓的「客服」「空投」「找回资产」都是骗局。
只使用官方链接：/links`,
  explorer: `区块浏览器：https://explorer.longyu.network
可以搜地址、交易哈希、区块或代币。官方代币带「Official」标记，LONGYU 自己的代币带勾号；其他打着 LONGYU 名号的都不是我们的。

BSC 上的交易请用 https://bscscan.com 查询。`,
  fud: `有疑问很正常，下面这些都可以自己查证：

挖矿是免费的，挖矿不需要购买任何东西。
创世 NFT 免费铸造。那 0.001 BNB 只需要放在钱包里，不会被转走；铸造只花约 0.00000016 BNB 的 gas，而且这个合约本身收不了 BNB。合约已公开验证：
${GENESIS_ON_EXPLORER}
LONGYU 的合约都是公开的，并已在区块浏览器上验证：
https://explorer.longyu.network
跨链充值大约一分钟到账，任何人都能在区块浏览器上查到。
LONG 总量 750,000,000，其中 60% 给矿工和节点运行者，也没有私人投资者：/tokenomics
团队不会主动私信你，也绝不会向你要助记词。`,
  audit: `合约都是公开的，已在 https://explorer.longyu.network 上验证，谁都可以看。合约经过团队内部审查；我们没有声称做过外部审计。挖矿和创世 NFT 铸造都是免费的。`,
  listing: `TGE 计划在 2026 年 12 月下旬到 2027 年 3 月之间。具体日期至少提前 7 天公布，会第一时间发在频道：
https://t.me/LongyuNetwork_BNB

TGE 之前 LONG 是锁定的，不能转账，也不能交易。目前没有公布任何价格或上所消息。完整计划：/tokenomics`,
  airdrop: `没有空投。LONG 来自挖矿和 LONGYU 节点：每天在应用里开始一次挖矿（/mine）。私信里或其他网站上的「LONGYU 空投」都是骗局。`,
  lost: `我们一起查一下。先在对应的区块浏览器上查你的地址或交易哈希：
LONGYU：https://explorer.longyu.network
BSC：https://bscscan.com

跨过来的 BNB 在 LONGYU 上，不在 BSC 上：把钱包切换到 LONGYU（链 ID 668800）就能看到。

转到了自己在另一个网络上的地址？同一个私钥在所有 EVM 链上控制同一个地址，在钱包里添加那个网络就能看到。转到了交易所不支持的网络？这种情况只有交易所能处理。

交易没有人能撤回。说能收费帮你找回资产的，都是骗子。`,
  app: `抱歉遇到问题了。可以试试网页版：
https://mine.longyu.network
或者下载最新的安卓应用：
https://mine.longyu.network/download/android

清一下浏览器或应用的缓存通常就能解决，也请确认你已经用 X 登录。

还是不行？在群里发一张截图，管理员会帮你看。`,
  support: `在群里发一张你看到的画面截图，管理员会帮你。千万不要发出或私信你的助记词和私钥，也别相信私信说要帮你的人。`,
  invite: `邀请链接在 LONGYU MINE 应用里：打开「我的」，点「复制链接」或「分享邀请」。`,
  exportKey: `导出私钥：在你创建钱包的那台手机或那个浏览器上打开 LONGYU MINE → 钱包 → 导出私钥。
• 在手机上创建的，现在用的是网页版？请回到手机上导出。
• 绑定的是你自己的钱包（比如 MetaMask）？私钥在那个钱包应用里，不在 LONGYU 里。
私钥不在当前设备上时，应用的「钱包」页面现在也会这样提示你。
千万不要把私钥或助记词告诉任何人。管理员永远不会向你要。`,
  boost: `挖矿是免费的：没有付费加速，也没有加速卡。卖这些的都不是 LONGYU。LONGYU 唯一出售的是可选的 LONGYU 节点：/node`,
  nodes: `LONGYU 节点：https://mine.longyu.network/node

每个节点每天最多可得 500 LONG，按服务器的在线时间计算，为期 90 天：每个节点最多 45,000 LONG。2026 年 12 月 4 日及之前购买的节点，90 天从 2026 年 12 月 4 日开始计算。节点奖励每天和挖矿奖励一起领取。

90 天结束时，奖励池没有发出的节点奖励会按每个节点运行的天数分给节点运行者，每个节点最多再得一份和它已得奖励一样多的 LONG：每个节点总共最多 90,000 LONG。剩下的全部销毁。

挖矿季期间，节点在线的日子里，你的挖矿还会按双倍计算。

在 LONGYU MINE 的「节点」页面购买。网页版：
https://mine.longyu.network/node
安卓应用：
https://mine.longyu.network/download/android
用应用里的钱包在 BNB 智能链上支付，USDT 或 BNB 都可以。第 2 季限时优惠 15%，截至 12 月 14 日 03:00 UTC：每个节点 16.15 USDT（原价 19 USDT），之后每一季的价格更高。数量不限，每次最多买 50 个。

买好之后需要一台服务器来运行：可以自己运行（/runnode），也可以在「节点」页面选择社区运营商代为运行，运营商收取节点奖励的 10%。双倍挖矿完全归你。

节点是可选的，挖矿始终免费。`,
  nodeRun: `在一台一直开着的服务器上运行你的 LONGYU 节点，Linux 或 Windows 都可以：4 核 CPU、8 GB 内存、250 GB SSD，并安装 Docker。

Linux：
\`git clone https://github.com/Longyu-L2/LongyuL2.git\`
\`cd LongyuL2\`
\`sh chain/node/install.sh\`
Windows：先安装 Docker Desktop，然后在 LongyuL2 文件夹里运行 \`chain\\node\\install.bat\`

安装程序会让你填写 LONGYU 钱包地址，最后显示这台服务器的地址。然后在 LONGYU MINE 的「节点」页面批准这台服务器。新服务器会从最近的快照开始，很快就能追上链。不需要开放任何端口。

图文教程：
https://blog.longyu.network/running-a-longyu-node
完整指南：
https://github.com/Longyu-L2/LongyuL2/tree/main/chain/node

没有服务器？在「节点」页面选一个社区运营商就行。`,
  tokenomics: `LONG 的总量是 750,000,000，永久固定。其中 60% 给矿工和节点运行者。没有空投，也没有私人投资者。

节点奖励：40%，300,000,000 LONG
挖矿：20%，150,000,000 LONG
国库：15%，112,500,000 LONG，锁定 6 个月，之后在 24 个月内逐步释放
流动性：10%，75,000,000 LONG，TGE 时放入 DEX 资金池
社区销售：10%，75,000,000 LONG，TGE 时释放 75%，一个月后释放 25%
团队：5%，37,500,000 LONG，锁定 12 个月，之后在 24 个月内逐步释放

本挖矿季从 2026 年 12 月 4 日持续到 2027 年 3 月 4 日。从未被挖出或赚到的 LONG 永远不会被创造出来。LONGYU 每周用自己的收入（gas 费、提现手续费和 DEX 手续费）回购并销毁 LONG，每一次销毁都是公开的链上交易。

TGE 计划在 2026 年 12 月下旬到 2027 年 3 月之间，至少提前 7 天公布。在那之前 LONG 是锁定的。2026 年 12 月 7 日 LONG 已迁移到新合约，总量固定为 750,000,000：0x227d09Ed52A9aaB1c58CeA205E31DFc7d7cb7D13。所有余额已按 1:1 自动迁移，你不需要做任何操作。

详细说明：
https://longyu.network/tokenomics`,
};

/** Answers to questions, in the language they were asked in. */
export const ANSWERS: Record<Lang, Record<StaticTopic, string>> = { en: EN, zh: ZH };

/** The answers with numbers read from LONGYU at the time. */
export const LIVE: Record<Lang, { supply: string; supplyUnavailable: string; stats: string; statsUnavailable: string; unavailable: string }> = {
  en: {
    supply: `LONG mined so far: {amount} LONG.

LONG's total supply is fixed at 750,000,000, and 60% of it goes to miners and Node runners: LONG that is never mined or earned is never created. LONG can't be moved or traded until TGE. The full plan: /tokenomics`,
    supplyUnavailable: `LONG's supply can't be read right now. Try again in a minute, or look up the token on the explorer: https://explorer.longyu.network/token/${C.long}`,
    stats: `LONGYU right now:
Latest block: {block}
Genesis NFTs minted: {genesis}
LONG mined so far: {long} LONG
Explorer: https://explorer.longyu.network`,
    statsUnavailable: `The live numbers can't be read right now. Try again in a minute, or see https://explorer.longyu.network`,
    unavailable: `can't be read right now`,
  },
  zh: {
    supply: `目前已经挖出的 LONG：{amount} LONG。

LONG 的总量固定为 750,000,000，其中 60% 给矿工和节点运行者：从未被挖出或赚到的 LONG 永远不会被创造出来。TGE 之前 LONG 不能转账或交易。完整计划：/tokenomics`,
    supplyUnavailable: `现在读不到 LONG 的数量，请过一分钟再试，或者直接在区块浏览器上看这个代币：
https://explorer.longyu.network/token/${C.long}`,
    stats: `LONGYU 实时数据：
最新区块：{block}
已铸造的创世 NFT：{genesis}
已挖出的 LONG：{long} LONG
区块浏览器：https://explorer.longyu.network`,
    statsUnavailable: `现在读不到实时数据，请过一分钟再试，或者直接看区块浏览器：
https://explorer.longyu.network`,
    unavailable: `暂时读不到`,
  },
};

/** A private message the bot could not place, in the language it was written in. */
export const FALLBACK: Record<Lang, string> = {
  en: `I'm not sure about that one. Try /help to see everything I can answer, or ask about mining, the bridge, the network or the Genesis NFT.`,
  zh: `这个问题我不太确定。可以问我挖矿、跨链桥、网络或创世 NFT 的问题，也可以发 /help 看看所有命令。`,
};

/** Command pages: English only. */
export const PAGES = {
  start: `Hi! I answer questions about LONGYU. Ask me something, or try one of these:
${COMMANDS}`,
  help: `I look after LONGYU chat: I check that new members are human, remove links that aren't official and answer questions.
${COMMANDS}`,
  faq: `Common questions

What is LONGYU? A Layer 2 on BNB Smart Chain: /about
How do I add it to my wallet? /network
How do I get BNB onto LONGYU? /bridge
Why does a withdrawal take an hour? It waits out a proof window, then finishes on its own: /withdraw
How do I mine and claim? /mine
What is a LONGYU Node and how do I get one? /node
How do I run my Node on a server? /runnode
How much LONG exists? /supply
What is LONG's total supply? 750,000,000, fixed for good, and 60% goes to miners and Node runners: /tokenomics
When does the mining season end? It runs from 4 Dec 2026 to 4 Mar 2027.
When can LONG be traded? At TGE, planned between late December 2026 and March 2027 and announced at least 7 days in advance.
Do I have to buy anything to mine? No. There are no paid boosts or speed-up cards. LONGYU Nodes are optional.
Is there an airdrop? No. LONG comes from mining and LONGYU Nodes.
Is it audited? The contracts are public and verified on the explorer and were reviewed in-house; we don't claim an outside audit.
How do I export my private key? In LONGYU MINE, on the device where you created the wallet: /key
Lost BNB or used the wrong network? Ask here and I'll walk you through it.
Developers: /dev · Testnet: /testnet · Links: /links

Admins never DM you first.`,
};

/** The menu Telegram shows next to the message box: English only. */
export const MENU: { command: string; description: string }[] = [
  { command: "links", description: "Official links" },
  { command: "about", description: "What LONGYU is" },
  { command: "network", description: "Add LONGYU to your wallet" },
  { command: "bridge", description: "Move BNB in and out" },
  { command: "withdraw", description: "Back to BSC" },
  { command: "gas", description: "Fees on LONGYU" },
  { command: "mine", description: "Mining and claiming" },
  { command: "node", description: "LONGYU Nodes" },
  { command: "runnode", description: "Run your Node on a server" },
  { command: "supply", description: "LONG mined so far" },
  { command: "tokenomics", description: "LONG's supply and plan" },
  { command: "stats", description: "Live numbers" },
  { command: "genesis", description: "The Genesis NFT" },
  { command: "contracts", description: "Official addresses" },
  { command: "swap", description: "LONGYU Swap" },
  { command: "explorer", description: "The explorer" },
  { command: "dev", description: "Build on LONGYU" },
  { command: "testnet", description: "The testnet" },
  { command: "wallet", description: "Keep your wallet safe" },
  { command: "key", description: "Export your private key" },
  { command: "faq", description: "Common questions" },
  { command: "help", description: "What this bot does" },
];

/** Captions of the bot's own GIF posts (FUN_POSTS), by the GIF's name: English only, short, no promises. */
export const FUN_CAPTIONS: Record<string, string> = {
  gm: `GM, LONGYU ☀️ Start today's session: https://mine.longyu.network`,
  gn: `GN, LONGYU 🌙 Your Node keeps going while you sleep.`,
  lfg: `LFG 🚀`,
  moon: `Next stop: the moon 🌕`,
  hodl: `HODL 🤝`,
  mining: `Tap, mine, repeat ⛏ https://mine.longyu.network`,
  node: `Node online. Every five minutes, one more proof 🟦`,
  claimed: `Claimed ✨`,
  wen: `Wen? Mining first ⏳`,
  wagmi: `WAGMI 💙`,
  ty: `Thank you for being here 💙`,
  bullish: `Feeling bullish 📈`,
};

/** Messages about the group's rules and the human check: English only. */
export const NOTICES = {
  challenge: `{who}, welcome to LONGYU chat! To start chatting, tap the {target} below within {duration}.`,
  challengeRetry: `{who}, not quite. One more try: tap the {target} below.`,
  sumTarget: `answer to {sum}`,
  welcome: `Welcome to LONGYU, {who} 👋

Glad you're here. A good place to start:
⛏ Mine for free: https://mine.longyu.network
💎 Genesis NFT, free to mint: https://app.longyu.network/genesis
🌉 Bridge BNB from BSC: https://bridge.longyu.network
📢 Official news: https://t.me/LongyuNetwork_BNB

Ask anything here, or type /help. Admins never DM you first.`,
  linkRemoved: `{who}, links aren't allowed here. Official links: /links`,
  forwardRemoved: `{who}, forwards from other chats aren't allowed here. Official links: /links`,
  linkMuted: `{who} is muted for 1 hour for posting links.`,
  floodMuted: `{who}, that's a lot of messages at once. You're muted for {duration}.`,
  notForYou: `This check is not for you.`,
  expired: `This check has expired.`,
  renewed: `That check had expired. Here's a new one.`,
  alreadyIn: `You're already verified.`,
  passed: `Thanks, you're in!`,
  tryAgain: `Not quite. Try the new one.`,
  failed: `That wasn't right. You can join again and retry.`,
};

/** The pictures of the human check, each with the name the check asks for. */
export const EMOJIS: { emoji: string; name: string }[] = [
  { emoji: "🐉", name: "dragon" },
  { emoji: "🍎", name: "apple" },
  { emoji: "🚗", name: "car" },
  { emoji: "🐱", name: "cat" },
  { emoji: "🌙", name: "moon" },
  { emoji: "⭐", name: "star" },
  { emoji: "🐟", name: "fish" },
  { emoji: "🌸", name: "flower" },
  { emoji: "🎈", name: "balloon" },
  { emoji: "🌲", name: "tree" },
  { emoji: "🐶", name: "dog" },
  { emoji: "☕", name: "coffee" },
];

/** "5 minutes", "1 hour", "90 seconds". */
export function duration(seconds: number): string {
  const [n, unit] = seconds % 3600 === 0 ? [seconds / 3600, "hour"] : seconds % 60 === 0 ? [seconds / 60, "minute"] : [seconds, "second"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}
