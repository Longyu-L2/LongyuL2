import { test } from "node:test";
import assert from "node:assert/strict";
import { COMMAND_TOPICS, languageOf, topicOf } from "../src/answers.ts";
import { ANSWERS, CONTRACTS, duration, EMOJIS, FALLBACK, LIVE, MENU, NOTICES, PAGES, type Lang } from "../src/texts.ts";

const HAN = /\p{Script=Han}/u;
const LANGS: Lang[] = ["en", "zh"];

/** The strings that are English only: commands' pages, notices, the human check, the menu. */
const englishOnly = (): string[] => [
  ...Object.values(PAGES),
  ...Object.values(NOTICES),
  ...MENU.flatMap((m) => [m.command, m.description]),
  ...EMOJIS.flatMap((e) => [e.emoji, e.name]),
  ...[30, 60, 90, 300, 600, 3600, 7200].map((s) => duration(s)),
];

/** The answers in one language. */
const answersIn = (lang: Lang): string[] => [...Object.values(ANSWERS[lang]), ...Object.values(LIVE[lang]), FALLBACK[lang]];

/** Everything the bot can send. */
const everything = () => [...englishOnly(), ...answersIn("en"), ...answersIn("zh")];

test("languages: a message with Chinese characters is answered in Chinese, anything else in English", () => {
  assert.equal(languageOf("怎么跨链？"), "zh");
  assert.equal(languageOf("how do I bridge 跨链"), "zh");
  assert.equal(languageOf("how do I bridge?"), "en");
  assert.equal(languageOf("bagaimana cara klaim?"), "en");
  assert.equal(languageOf("làm sao để rút về BSC?"), "en");
});

test("languages: commands, notices, the human check and the menu have no Chinese; the English answers have none either", () => {
  for (const text of [...englishOnly(), ...answersIn("en")]) assert.doesNotMatch(text, HAN, text);
});

test("languages: every answer exists in both, and every Chinese answer is in Chinese", () => {
  assert.deepEqual(Object.keys(ANSWERS.en).sort(), Object.keys(ANSWERS.zh).sort());
  assert.deepEqual(Object.keys(LIVE.en).sort(), Object.keys(LIVE.zh).sort());
  for (const [topic, text] of Object.entries(ANSWERS.zh)) {
    assert.match(text, HAN, topic);
    assert.ok(text.length > 20, topic);
  }
  for (const text of Object.values(LIVE.zh)) assert.match(text, HAN, text);
  // A link in Chinese text ends at a space or a line break: Chinese punctuation could become part of it.
  for (const text of answersIn("zh")) {
    for (const m of text.matchAll(/https?:\/\/[^\s`]+/g)) {
      assert.match(m[0], /^https?:\/\/[A-Za-z0-9.\-/_]+$/, `a link run into other text: ${m[0]}`);
    }
  }
  // The same facts in both: addresses, numbers and links.
  for (const topic of Object.keys(ANSWERS.en) as (keyof typeof ANSWERS.en)[]) {
    const facts = (t: string) => [...t.matchAll(/0x[0-9a-fA-F]{40}|https?:\/\/[A-Za-z0-9.\-/_]+[A-Za-z0-9/]|\b\d+(\.\d+)?\b/g)].map((m) => m[0].replace(/[./]+$/, "")).filter((f) => f !== "1");
    const zh = new Set(facts(ANSWERS.zh[topic]));
    for (const fact of facts(ANSWERS.en[topic])) assert.ok(zh.has(fact), `${topic}: ${fact} is missing in Chinese`);
  }
});

test("answers: questions in four languages find their topic", () => {
  const cases: [string, string][] = [
    // the bridge and withdrawals
    ["how do I bridge BNB to LONGYU?", "bridge"],
    ["my BNB deposit not arrived", "bridge"],
    ["跨链没到账", "bridge"],
    ["怎么跨链？", "bridge"],
    ["how to withdraw back to BSC", "withdraw"],
    ["how long does a withdrawal take?", "withdraw"],
    ["怎么提现到BSC", "withdraw"],
    ["làm sao để rút về BSC?", "withdraw"],
    ["why does my withdrawal take an hour?", "withdrawTime"],
    ["withdrawal still pending", "withdrawTime"],
    ["为什么提现这么慢", "withdrawTime"],
    // the network
    ["what is the chain id", "network"],
    ["RPC 是什么？", "network"],
    ["how do I add the network to metamask?", "network"],
    ["MetaMask says Internal JSON-RPC error", "network"],
    ["怎么添加网络到小狐狸钱包", "network"],
    ["what's the testnet RPC?", "testnet"],
    ["where is the faucet?", "testnet"],
    ["测试网水龙头在哪", "testnet"],
    ["how much is the gas fee?", "gas"],
    ["what gas price should I use?", "gas"],
    ["手续费多少？", "gas"],
    ["what is LONGYU?", "about"],
    ["is it a layer 2?", "about"],
    ["LONGYU是什么项目", "about"],
    ["where can I check my transaction?", "explorer"],
    ["怎么查交易哈希", "explorer"],
    // LONG and mining
    ["how can I claim my rewards?", "mining"],
    ["怎么领取奖励", "mining"],
    ["bagaimana cara klaim hadiah?", "mining"],
    ["what is the total supply?", "supply"],
    ["how many LONG have been mined?", "supply"],
    ["LONG总量多少", "supply"],
    ["latest block?", "stats"],
    ["how many genesis NFTs have been minted?", "stats"],
    ["最新区块是多少", "stats"],
    ["when can I sell LONG?", "listing"],
    ["when TGE?", "listing"],
    ["什么时候上所", "listing"],
    ["LONG 的价格是多少？", "listing"],
    // LONG's plan
    ["what are the tokenomics?", "tokenomics"],
    ["what's the token allocation?", "tokenomics"],
    ["is there vesting for the team?", "tokenomics"],
    ["wasn't the supply 10 billion?", "tokenomics"],
    ["why 750M now", "tokenomics"],
    ["when does the mining season end?", "tokenomics"],
    ["will you burn LONG?", "tokenomics"],
    ["LONG的代币经济模型是怎样的？", "tokenomics"],
    ["代币分配", "tokenomics"],
    ["回购销毁怎么做", "tokenomics"],
    ["不是100亿吗", "tokenomics"],
    ["any airdrop?", "airdrop"],
    ["有空投吗", "airdrop"],
    ["where is my invite link?", "invite"],
    ["邀请码在哪里", "invite"],
    // Genesis, contracts, swap, developers
    ["how do I mint the genesis NFT?", "genesis"],
    ["创世NFT怎么铸造？", "genesis"],
    ["what is the LONG contract address?", "contracts"],
    ["CA?", "contracts"],
    ["LONG的合约地址是什么", "contracts"],
    ["how do I trade on LONGYU Swap?", "swap"],
    ["how to add liquidity", "swap"],
    ["怎么兑换？", "swap"],
    ["how do I deploy a contract?", "dev"],
    ["how to verify my contract on the explorer", "dev"],
    ["which solidity version works?", "dev"],
    ["怎么部署合约", "dev"],
    // trouble
    ["I lost my BNB", "lost"],
    ["I sent BNB to the wrong network", "lost"],
    ["BNB转错网络了怎么办", "lost"],
    ["the app is not working", "app"],
    ["I can't log in", "app"],
    ["应用打不开", "app"],
    ["I can't create a wallet", "support"],
    ["how do I change my wallet?", "support"],
    ["怎么更换钱包", "support"],
    // warnings
    ["is this a scam", "fud"],
    ["is the mint a scam?", "fud"],
    ["这个项目靠谱吗", "fud"],
    ["apakah ini penipuan?", "fud"],
    // FUD, claimed rather than asked, in either language
    ["this is a scam", "fud"],
    ["they will rug us", "fud"],
    ["just a cash grab", "fud"],
    ["ponzi", "fud"],
    ["fake project", "fud"],
    ["骗局", "fud"],
    ["诈骗项目", "fud"],
    ["骗子", "fud"],
    ["又是割韭菜", "fud"],
    ["等着被收割吧", "fud"],
    ["迟早跑路", "fud"],
    ["就是圈钱", "fud"],
    ["资金盘", "fud"],
    ["传销", "fud"],
    ["空气币", "fud"],
    ["假的吧", "fud"],
    ["is LONGYU audited?", "audit"],
    ["is LONGYU safe?", "audit"],
    ["安全吗？有审计吗", "audit"],
    ["someone DMed me saying they're support", "safety"],
    ["should I give my seed phrase to the admin?", "safety"],
    ["有人要我的助记词", "safety"],
    // LONGYU Nodes, and running one
    ["how do I buy a node?", "nodes"],
    ["what is the node price?", "nodes"],
    ["节点多少钱？", "nodes"],
    ["怎么买节点", "nodes"],
    ["when do node rewards come?", "nodes"],
    ["how do I run my node on a vps?", "nodeRun"],
    ["node not syncing", "nodeRun"],
    ["怎么运行节点？", "nodeRun"],
    ["节点服务器要什么配置", "nodeRun"],
    ["is the node a scam?", "fud"],
    ["can I buy a speed-up card?", "boost"],
    ["哪里买加速卡", "boost"],
    ["where can I download the android app?", "links"],
    ["官网是哪个", "links"],
  ];
  for (const [text, topic] of cases) assert.equal(topicOf(text), topic, text);
});

test("answers: exporting a private key, in both languages, without taking the warnings about sharing one", () => {
  for (const text of [
    "export private key",
    "export key",
    "private key",
    "where is export",
    "can't see export",
    "cannot find export key",
    "backup wallet",
    "how to get my private key",
    "how do I back up my wallet?",
    "I want to export my private key to MetaMask",
    "导出私钥",
    "私钥",
    "找不到导出",
    "备份钱包",
    "怎么导出",
    "我想要导出私钥",
    "私钥在哪里看",
  ]) {
    assert.equal(topicOf(text), "exportKey", text);
  }
  for (const text of [
    "never share your seed phrase",
    "never share your private key",
    "don't share your private key with anyone",
    "someone asked for my private key",
    "support DMed me asking for my private key",
    "should I give my private key to the admin?",
    "should I send my seed phrase to support?",
    "有人要我的私钥",
    "不要把私钥告诉别人",
    "客服私信我要私钥",
    "有人要我的助记词",
    "what is a seed phrase?",
  ]) {
    assert.equal(topicOf(text), "safety", text);
  }
  // "export" alone is someone else's question.
  assert.equal(topicOf("how do I export the ABI?"), "dev");
  assert.equal(ANSWERS.en.exportKey, `Export private key: open LONGYU MINE on the phone or browser where you created your wallet → Wallet → Export private key.
• Created it on your phone and now on the web? Export it from the phone.
• Linked your own wallet (like MetaMask)? Your key is in that wallet app, not in LONGYU.
The app now says this on the Wallet screen when the key isn't on that device.
Never share your private key or seed phrase with anyone. Admins will never ask for it.`);
  assert.match(ANSWERS.zh.exportKey, /LONGYU MINE → 钱包 → 导出私钥/);
  assert.match(ANSWERS.zh.exportKey, /MetaMask/);
  assert.match(ANSWERS.zh.exportKey, /千万不要把私钥或助记词告诉任何人。管理员永远不会向你要。/);
});

test("answers: in a group a topic word alone is not a question; in a private chat it is", () => {
  for (const text of ["I bridged yesterday, all good", "minted mine this morning", "gm everyone", "LONG live the dragon", "nice", "swapped some BNB", "the gas is cheap here"]) {
    assert.equal(topicOf(text), null, text);
  }
  assert.equal(topicOf("bridge", { private: true }), "bridge");
  assert.equal(topicOf("mint", { private: true }), "genesis");
  assert.equal(topicOf("supply", { private: true }), "supply");
  assert.equal(topicOf("hello", { private: true }), null);
});

test("answers: every command people use has an answer", () => {
  for (const command of ["mine", "links", "supply", "tokenomics", "bridge", "network", "testnet", "gas", "stats", "genesis", "mint", "contracts", "swap", "dev", "wallet", "explorer", "withdraw", "claim", "about", "key", "export", "privatekey"]) {
    assert.ok(COMMAND_TOPICS[command], command);
  }
  const menu = MENU.map((m) => m.command);
  for (const command of ["links", "mine", "supply", "tokenomics", "bridge", "network", "stats", "genesis", "contracts", "swap", "dev", "testnet", "gas", "explorer", "wallet", "key", "faq", "help"]) {
    assert.ok(menu.includes(command), `menu: ${command}`);
    if (command !== "help") assert.ok(PAGES.help.includes(`/${command}`), `help lists /${command}`);
  }
  for (const m of MENU) assert.ok(m.command === "faq" || m.command === "help" || COMMAND_TOPICS[m.command], m.command);
});

test("texts: in both languages, none says what it must not", () => {
  for (const text of everything()) {
    assert.doesNotMatch(text, /op\s*bnb|optimism|op[ -]stack/i, text);
    // A withdrawal never takes "7 days"; the one 7 days is the notice before TGE.
    assert.doesNotMatch(text.replace(/at least 7 days in advance|至少提前 7 天/g, ""), /7 days|seven days|7\s*天|七天|一周/i, text);
    assert.doesNotMatch(text, /[—]|\b(revolutionary|massive)\b/i, text);
    // ("moon" alone is a picture in the human check.)
    assert.doesNotMatch(text, /guarantee|to the moon|mooning|100x|profit|price (will|to)|go(es)? up|max(imum)? supply|allocation/i, text);
    assert.doesNotMatch(text, /保证|稳赚|暴涨|翻倍|百倍|涨价|会涨|(价格|币价)(会|将)|收益率|回报|最大供应|供应上限|总量上限|分配|配额|私募|预售/, text);
  }
  // Boosts only ever come up to say there are none.
  for (const text of everything().filter((t) => /boost|加速/i.test(t))) assert.match(text, /no paid boosts|没有付费加速/, text);
  // Supply answers give what has been mined and the fixed total, never a date; the plan is /tokenomics.
  for (const lang of LANGS) {
    assert.doesNotMatch(LIVE[lang].supply, /20\d\d|上限/, lang);
    assert.match(LIVE[lang].supply, /750,000,000[\s\S]*\/tokenomics/, lang);
  }
});

test("texts: the facts", () => {
  const en = ANSWERS.en;
  assert.match(en.network, /Chain ID: 668800\nRPC: https:\/\/rpc\.longyu\.network\nCurrency: BNB \(18 decimals\)/);
  assert.match(en.network, /Settings → Networks → Add network manually/);
  assert.match(en.network, /Internal JSON-RPC error/);
  assert.match(en.testnet, /668801[\s\S]*rpc-testnet\.longyu\.network[\s\S]*scan-testnet\.longyu\.network[\s\S]*tBNB[\s\S]*testnet\.longyu\.network\/faucet[\s\S]*chain 97/);
  assert.match(en.about, /block every 250 ms, four a second/);
  assert.match(en.gas, /base fee is 0[\s\S]*0\.001 gwei[\s\S]*0\.00000002 BNB[\s\S]*0\.00000016 BNB/);
  assert.match(en.bridge, /after 15 BSC blocks/);
  assert.match(en.bridge, new RegExp(CONTRACTS.bscPortal));
  assert.match(en.bridge, new RegExp(CONTRACTS.bscStandardBridge));
  for (const lang of LANGS) {
    const a = ANSWERS[lang];
    for (const t of [a.bridge, a.withdraw, a.withdrawTime]) {
      assert.match(t, lang === "en" ? /1 to 1\.5 hours/ : /1 到 1\.5 小时/);
      assert.match(t, /0\.0001 BNB/);
    }
    // FUD gets the facts anyone can check.
    assert.match(a.fud, /0\.001 BNB/);
    assert.match(a.fud, /0\.00000016 BNB/);
    assert.ok(a.fud.includes(`https://explorer.longyu.network/address/${CONTRACTS.genesis}`), lang);
    assert.match(a.fud, lang === "en" ? /can't receive BNB/ : /收不了 BNB/);
    assert.match(a.fud, lang === "en" ? /never asks for your seed phrase/ : /绝不会向你要助记词/);
    assert.match(a.fud, lang === "en" ? /never have to buy anything to mine/ : /挖矿不需要购买任何东西/);
    // Nodes: the page, the most a Node earns, the price, the purchase limit and the operator's share.
    assert.ok(a.nodes.includes("https://mine.longyu.network/node"), lang);
    assert.match(a.nodes, lang === "en" ? /up to 500 LONG a day/ : /最多可得 500 LONG/);
    assert.match(a.nodes, /15 USDT/);
    assert.match(a.nodes, /50/);
    assert.match(a.nodes, /10%/);
    assert.match(a.nodeRun, /4[\s\S]*8 GB[\s\S]*250 GB/);
    assert.ok(a.nodeRun.includes("sh chain/node/install.sh") && a.nodeRun.includes("https://blog.longyu.network/running-a-longyu-node"), lang);
    assert.match(a.fud, lang === "en" ? /about a minute/ : /大约一分钟到账/);
  }
  assert.match(en.genesis, /11 Dec 2026, 13:17 UTC/);
  assert.match(ANSWERS.zh.genesis, /2026 年 12 月 11 日 13:17（UTC）/);
  assert.match(en.genesis, /0\.001 BNB/);
  assert.match(en.genesis, new RegExp(CONTRACTS.genesis));
  for (const address of Object.values(CONTRACTS).slice(0, 5)) assert.ok(en.contracts.includes(address) && ANSWERS.zh.contracts.includes(address), address);
  assert.match(en.dev, /`forge verify-contract <address> <path:Name> --verifier blockscout --verifier-url https:\/\/explorer\.longyu\.network\/api --chain-id 668800`/);
  assert.match(en.dev, /0\.8\.28[\s\S]*cancun/);
  assert.match(en.audit, /reviewed in-house; we don't claim an outside audit/);
  assert.match(LIVE.en.supply, /^LONG mined so far: \{amount\} LONG\.\n\nLONG's total supply is fixed at 750,000,000, and 60% of it goes to miners and Node runners: LONG that is never mined or earned is never created\. LONG can't be moved or traded until TGE\. The full plan: \/tokenomics$/);
  assert.match(LIVE.zh.supply, /^目前已经挖出的 LONG：\{amount\} LONG。/);
});

test("texts: LONG's plan, as published, in both languages", () => {
  for (const lang of LANGS) {
    const a = ANSWERS[lang];
    // The total, and each part with its share, its amount and its schedule.
    for (const fact of [
      /750,000,000/,
      /60%/,
      /40%(?:, |，)300,000,000 LONG/,
      /20%(?:, |，)150,000,000 LONG/,
      /15%(?:, |，)112,500,000 LONG(?:, |，)(locked 6 months|锁定 6 个月)[\s\S]{0,30}24 /,
      /10%(?:, |，)75,000,000 LONG(?:, |，)(in the DEX pools at TGE|TGE 时放入 DEX 资金池)/,
      /10%(?:, |，)75,000,000 LONG(?:, |，)(75% at TGE and 25% one month later|TGE 时释放 75%，一个月后释放 25%)/,
      /5%(?:, |，)37,500,000 LONG(?:, |，)(locked 12 months|锁定 12 个月)[\s\S]{0,30}24 /,
      lang === "en" ? /4 Dec 2026 to 4 Mar 2027/ : /2026 年 12 月 4 日持续到 2027 年 3 月 4 日/,
      lang === "en" ? /between late December 2026 and March 2027, announced at least 7 days in advance/ : /2026 年 12 月下旬到 2027 年 3 月之间，至少提前 7 天公布/,
      /1:1/,
      /https:\/\/longyu\.network\/tokenomics/,
    ]) {
      assert.match(a.tokenomics, fact, `${lang}: ${fact}`);
    }
    // The parts add up to the total.
    const parts = [...a.tokenomics.matchAll(/(\d{2},\d{3},\d{3}|\d{3},\d{3},\d{3}) LONG/g)].map((m) => Number(m[1]!.replaceAll(",", "")));
    assert.equal(parts.reduce((x, y) => x + y, 0), 750_000_000, lang);
    // Nodes: 90 days, up to 45,000 LONG, the bonus up to 90,000 LONG in all, and the rest burned.
    assert.match(a.nodes, lang === "en" ? /for 90 days: up to 45,000 LONG per Node/ : /为期 90 天：每个节点最多 45,000 LONG/);
    assert.match(a.nodes, lang === "en" ? /up to 90,000 LONG per Node in all\. What's left is burned\./ : /每个节点总共最多 90,000 LONG。剩下的全部销毁。/);
    assert.match(a.mining, lang === "en" ? /4 Dec 2026 to 4 Mar 2027/ : /2026 年 12 月 4 日持续到 2027 年 3 月 4 日/);
    assert.match(a.listing, lang === "en" ? /^TGE is planned between late December 2026 and March 2027/ : /^TGE 计划在 2026 年 12 月下旬到 2027 年 3 月之间/);
    assert.match(a.airdrop, lang === "en" ? /^There is no airdrop\./ : /^没有空投。/);
  }
  // The old figure is gone everywhere.
  for (const text of everything()) assert.doesNotMatch(text, /10 billion|10,000,000,000|\b10 ?B\b|100\s*亿|1 billion|1 B LONG|10\s*亿/, text);
  assert.match(PAGES.faq, /750,000,000[\s\S]*\/tokenomics/);
  assert.match(PAGES.faq, /4 Dec 2026 to 4 Mar 2027/);
  assert.match(PAGES.faq, /between late December 2026 and March 2027/);
});

test("texts: durations", () => {
  assert.equal(duration(300), "5 minutes");
  assert.equal(duration(60), "1 minute");
  assert.equal(duration(3600), "1 hour");
  assert.equal(duration(90), "90 seconds");
  assert.equal(duration(600), "10 minutes");
});
