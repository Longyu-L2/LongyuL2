/**
 * Which question a message asks, which command answers it, and in which language. Questions are
 * understood in English, Chinese, Indonesian or Vietnamese; the answer is in Chinese when the message
 * has Chinese characters, otherwise in English (texts.ts).
 */
import type { Lang, Topic } from "./texts.ts";

interface TopicRule {
  topic: Topic;
  /** Clear enough on their own. */
  always: RegExp[];
  /** Only when the message reads as a question (in a group; in a private chat everything does). */
  asked: RegExp[];
  /** Not this topic when one of these matches as well: the message is for a later rule. */
  unless?: RegExp[];
}

/** A question mark, a question word or a "this doesn't work" phrase, in any of the four languages. */
const QUESTION = new RegExp(
  [
    "[?？]",
    "^\\s*(how|what|where|when|why|which|who|is|are|can|could|does|do|did|any|anyone|pls|plz|please|help)\\b",
    "\\b(how (do|to|can|long|much|many)|what is|what's|where is|can i|can't|cannot|not working|doesn'?t work|didn'?t|not showing|not arrived?|stuck|error|failed|problem|issue)\\b",
    "怎么|怎样|如何|哪里|哪儿|什么|吗|呢|多久|多少|能不能|可不可以|可以|是不是|为什么|没到|没有到|失败|报错|不行|不了",
    "\\b(bagaimana|gimana|cara|apa|kapan|dimana|di mana|bisa|kenapa|berapa|tidak bisa|gak bisa|nggak bisa|belum masuk|gagal)\\b",
    "(làm sao|làm thế nào|cách|ở đâu|khi nào|bao lâu|bao nhiêu|tại sao|không được|lỗi|chưa nhận|chưa về)",
  ].join("|"),
  "iu",
);

/** Whole words: \b only knows ASCII, and Vietnamese words start and end with letters such as đ and ú. */
const word = (words: string) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${words})(?![\\p{L}\\p{N}])`, "iu");

/**
 * A clear phrase of any topic wins over a topic word ("how do I trade on LONGYU Swap?" is about the
 * swap, not about trading LONG). Within each, the first in this order wins: warnings first ("is the
 * mint a scam?" is a scam question), then the specific before the general (a withdrawal's wait before
 * withdrawals, withdrawals before the bridge, the live numbers before mining).
 */
const RULES: TopicRule[] = [
  {
    // Exporting or backing up one's own key. A message about giving a key or seed phrase to someone
    // ("never share your private key", "someone asked for my private key") is a safety question instead.
    topic: "exportKey",
    always: [
      /\bexport(ing|ed)?\b.{0,20}\b(private ?)?keys?\b|\bexport (my |the )?(wallet|account)\b|\bprivate ?keys?\b|\bwhere('s| is) (the )?export\b|\b(can'?t|cannot|can not|unable to|don'?t) (see|find)\b.{0,20}\bexport\b|\bback ?up (my |the |your )?wallet\b|\bwallet back ?up\b|\bhow (to|do i|can i) (get|see|find|view|show|copy) (my )?(private )?key\b/i,
      /导出私钥|导出钱包|私钥|找不到导出|没有导出|导出在哪|备份钱包|钱包备份|怎么导出|如何导出/,
      /\b(ekspor kunci|kunci pribadi|cadangkan dompet)\b/i,
      word("xuất khóa|khóa riêng|sao lưu ví"),
    ],
    // "export" alone is not enough: "how do I export the ABI?" is a developer question.
    asked: [],
    unless: [
      /\b(share|sharing|shared|give|giving|gave|send|sending|sent|tell|telling|told|post|posting)\b.{0,40}\b(seed|private ?keys?|mnemonic|recovery phrase)\b/i,
      /\b(ask(s|ed|ing)?|request(s|ed|ing)?)\b.{0,15}\b(my|your|for)\b.{0,10}\b(seed|private ?keys?|mnemonic|recovery phrase)\b/i,
      /\b(someone|somebody|he|she|they|admin|support|team|a guy|people|scammers?)\b.{0,25}\b(wants?|needs?|asks?|asked|asking|dm'?ed|messaged)\b/i,
      /\bnever\b.{0,30}\b(share|give|send|tell)\b/i,
      /\b(private ?keys?|seed phrase)\b.{0,30}\b(to (the |an |a )?(admin|support|team|someone|anyone|him|her|them|you)|stolen|leaked|hacked)\b/i,
      /发给|发出|告诉|给别人|给他|给她|给管理员|给客服|分享|有人要|别人要|对方要|索要|私信|被盗|泄露|千万别|不要把|别把/,
    ],
  },
  {
    topic: "safety",
    always: [
      /\b(seed phrase|secret phrase|recovery phrase|private key|mnemonic)\b/i,
      /\b(admin|support|team)\b.{0,30}\b(dm|dms|dm'?ed|pm'?ed|messaged)\b|\b(dm|dms|dm'?ed|pm'?ed|messaged)\b.{0,40}\b(admin|support|team)\b/i,
      /助记词|私钥|管理员.{0,10}私信|客服.{0,10}私信|私信我/,
      /\b(frase rahasia|frase pemulihan|kunci pribadi)\b/i,
      word("cụm từ bí mật|cụm từ khôi phục|khóa riêng|admin nhắn"),
    ],
    asked: [/\b(wallet safety|keep (my )?wallet safe|is my wallet safe)\b/i, /钱包安全/],
  },
  {
    // FUD, asked or claimed: answered with what anyone can check, in the language it came in.
    topic: "fud",
    always: [
      /\b(scam|scams|scammers?|scammy|rug|rugs|rugged|rug ?pull(ed|s)?|cash ?grab|ponzi|fake|legit)\b|\bis (this|it|longyu|the project) (real|legit|fake)\b/i,
      /骗局|诈骗|骗子|骗人|割韭菜|收割|跑路|圈钱|资金盘|传销|空气币|假的|是真的吗|靠谱吗|靠不靠谱|可信吗|是不是骗/,
      /\b(penipuan|penipu|asli (gak|nggak|tidak))\b/i,
      word("lừa đảo|có thật không|uy tín không"),
    ],
    asked: [/\b(fud|real project|trust(worthy)?)\b/i, /真的吗/, /\b(palsu|beneran)\b/i, word("giả|thật không")],
  },
  {
    topic: "audit",
    always: [
      /\b(audit|audited|auditor|certik|security review)\b|\bis (this|it|longyu|the project|the contract|the bridge) (safe|secure)\b/i,
      /审计|安全吗|安不安全|安全不安全/,
      /\b(aman (gak|nggak|tidak))\b/i,
      word("kiểm toán|an toàn không"),
    ],
    asked: [/\b(secure|security)\b/i, /安全/],
  },
  {
    // Running a Node's server, before the Node itself and before deploying contracts ("deploy a node").
    topic: "nodeRun",
    always: [
      /\b(run|running|set ?up|setting up|install\w*|deploy\w*|host\w*|operate|operating)\b.{0,25}\bnodes?\b|\bnode\b.{0,15}\b(server|setup|install\w*|guide|requirements?|specs?|docker|vps|offline|not syncing|syncing|approve\w*|uptime)\b/i,
      /运行节点|跑节点|搭建节点|部署节点|安装节点|节点服务器|节点教程|节点安装|节点配置|节点离线|节点同步|批准服务器|服务器配置/,
      /\b(jalankan node|pasang node)\b/i,
      word("chạy node|cài node"),
    ],
    asked: [/\b(vps|docker|uptime|operators?)\b/i, /服务器|在线率|运营商/],
  },
  {
    topic: "nodes",
    always: [
      /\b(buy|buying|bought|purchase\w*|get|getting|price|cost|how much)\b.{0,20}\bnodes?\b|\blongyu nodes?\b|\bnodes?\b.{0,15}\b(sale|price|cost|rewards?|season|discount|limit)\b/i,
      /买节点|购买节点|节点价格|节点多少钱|节点奖励|节点收益|LONGYU\s?节点|节点售卖|节点销售/i,
      /\b(beli node|harga node)\b/i,
      word("mua node|giá node"),
    ],
    asked: [/\bnodes?\b/i, /节点/, word("node")],
  },
  {
    topic: "boost",
    always: [/\bspeed[- ]?up cards?\b|\b(paid|buy|sell(ing)?) boosts?\b/i, /加速卡|付费加速|买加速|购买加速|算力卡/],
    asked: [/\b(boosts?|speed ?up|accelerat\w*)\b/i, /加速|提速|买算力|购买算力/, /\b(percepat|beli boost)\b/i, word("tăng tốc|thẻ tăng tốc")],
  },
  {
    topic: "airdrop",
    always: [/\b(is there|any|when|where)\b.{0,15}\bairdrops?\b/i, /有空投|空投吗|什么时候空投/],
    asked: [/\bairdrops?\b/i, /空投/],
  },
  {
    // LONG's published plan: the split, the vesting, the burns, the old 10 billion figure. Before the
    // listing and the live supply: "what is the total supply?" still gets the number mined so far.
    topic: "tokenomics",
    always: [
      /\btoken ?omics\b|\b(token )?allocations?\b|\bvesting\b|\bunlock schedule\b|\bteam (tokens?|share)\b|\bbuy ?backs?\b|\b750,?000,?000\b|\b750 ?m(illion)?\b|\b(10|ten) ?b(illion)?\b/i,
      /代币经济|经济模型|代币模型|代币分配|分配比例|团队份额|锁仓|解锁计划|回购|销毁|7\.5\s*亿|100\s*亿/,
      /\btokenomik\b/i,
    ],
    asked: [/\b(burn|burns|burned|burning|treasury|community sale|mining season)\b/i, /国库|社区销售|挖矿季/],
  },
  {
    topic: "listing",
    always: [
      /\b(tge|listing|listed on|price of long|long price|token price|when (will|does|can) (long|the token) (be )?(list|listed|trade|traded|launch))\b/i,
      /上所|上交易所|上线交易|什么时候(能|可以)?(卖|交易|上线)|币价|TGE/i,
      /\b(kapan listing|harga long)\b/i,
      word("khi nào niêm yết|giá long"),
    ],
    asked: [/(?<!gas )\bprice\b|\b(sell|selling|trade|trading|binance|cex|launch date)\b/i, /(?<!gas\s?)价格|能卖|可以卖|怎么卖|交易所/i, /\b(harga|jual)\b/i, word("giá|bán")],
  },
  {
    topic: "supply",
    always: [
      /\b(total supply|max(imum)? supply|circulating supply|how (much|many) long\b)/i,
      /总量|供应量|发行量|总供应|流通量|挖出了多少|已经挖了多少/,
      /\b(total suplai|jumlah long)\b/i,
      word("tổng cung"),
    ],
    asked: [/\bsupply\b/i, /供应/],
  },
  {
    topic: "stats",
    always: [/\b(stats|statistics|block height|latest block|current block)\b|\bhow many (genesis|nfts?)\b.{0,30}\bminted\b/i, /区块高度|最新区块|链上数据|铸造了多少|已经铸造/],
    asked: [],
  },
  {
    topic: "withdrawTime",
    always: [
      /\bwhy\b.{0,40}\bwithdraw\w*\b|\bwithdraw\w*\b.{0,40}\b(so (long|slow)|takes? (so long|an hour|one hour|1 hour)|taking (so )?long|still pending|pending)\b/i,
      /为什么.{0,12}(提现|提币)|(提现|提币).{0,12}(这么慢|这么久|还没到|等了)/,
      /\bkenapa\b.{0,20}\b(penarikan|withdraw)\b/i,
      word("tại sao rút"),
    ],
    asked: [],
  },
  {
    topic: "withdraw",
    always: [/\bwithdraw\w*\b.{0,40}\b(bsc|bnb chain|smart chain|l1|back)\b|\b(back|return) to (bsc|bnb chain|bnb smart chain)\b/i, /提现|提币|提回|跨回|转回.{0,6}(BSC|bsc|币安)/],
    asked: [/\bwithdraw\w*\b/i, /\b(tarik|penarikan)\b/i, word("rút")],
  },
  {
    topic: "lost",
    always: [
      /\b(lost|missing) (my )?(bnb|funds|money|tokens?|coins?)\b|\bwrong (network|chain|address)\b|\bsent (it |my |the )?(bnb |funds |tokens? )?to (the |a )?wrong\b/i,
      /丢了|转错|发错|错误的网络|错链|资金丢失|币不见了|BNB不见了|BNB 不见了/i,
      /\b(salah jaringan|dana hilang|bnb hilang)\b/i,
      word("gửi nhầm|sai mạng|mất tiền|mất bnb"),
    ],
    asked: [],
  },
  {
    topic: "bridge",
    always: [/\b(bnb|deposit|funds?)\b.{0,30}\b(not (arrived?|showing|show(ing)? up)|missing|didn'?t (arrive|show))\b/i, /没到账|未到账|跨链.{0,6}(没|未)/],
    asked: [/\b(bridge|bridging|bridged|deposit\w*)\b/i, /跨链|跨链桥|充值|充币/, /\b(jembatan|setor)\b/i, word("cầu nối|nạp")],
  },
  {
    topic: "genesis",
    always: [/\bgenesis (nft|mint)\b|\bmint(ing)? (the )?(genesis|nft)\b/i, /创世\s*NFT|铸造创世/i],
    asked: [/\b(mint|minting|minted|genesis|nft)\b/i, /铸造|创世|NFT|mint/i, /\b(cetak)\b/i, word("đúc")],
  },
  {
    topic: "testnet",
    always: [/\btestnet (rpc|faucet|chain ?id|explorer)\b|\btbnb\b/i, /测试网|水龙头|测试币/],
    asked: [/\b(testnet|test net|faucet)\b/i],
  },
  {
    topic: "dev",
    always: [
      /\b(deploy\w*|verify(ing)? (my |a |the )?contracts?|contract verification|solidity|hardhat|foundry|forge|remix|evm[_ ]version|developer (docs|guide)|build(ing)? on longyu)\b/i,
      /部署|验证合约|开源验证|开发文档|开发者指南|solidity|hardhat|foundry/i,
    ],
    asked: [/\b(developers?|dev docs|sdk|api|abi|evm)\b/i, /开发者|开发/],
  },
  {
    topic: "contracts",
    always: [/\b(contract|token) address(es)?\b|\bofficial (contract|token|address)\w*\b|\b(wbnb|factory|router) address\b/i, /合约地址|代币地址|官方地址/],
    asked: [/\b(contracts?|addresses|wbnb|ca)\b/i, /合约/, /\balamat kontrak\b/i, word("địa chỉ hợp đồng")],
  },
  {
    topic: "swap",
    always: [/\blongyu swap\b|\badd(ing)? liquidity\b/i, /添加流动性/],
    asked: [/\b(swap|swapping|dex|liquidity|lp|pool|uniswap|pancake\w*)\b/i, /兑换|闪兑|流动性|DEX|dex/, /\b(tukar|likuiditas)\b/i, word("hoán đổi|thanh khoản")],
  },
  {
    topic: "gas",
    always: [/\bgas (fee|fees|price|cost)\b|\bgwei\b/i, /gas\s?费|矿工费|gas\s?价格/i],
    asked: [/\b(gas|fees?|transaction cost|how much (does it )?cost)\b/i, /手续费|费用/, /\bbiaya\b/i, word("phí")],
  },
  {
    topic: "network",
    always: [/\bchain ?id\b|\b(add|adding) (the )?(longyu )?network\b|\brpc (url|address|link)\b|\binternal json-?rpc error\b/i, /链\s*ID|添加网络|自定义网络/i],
    asked: [
      /\b(rpc|network settings|custom network|network name|metamask|okx wallet|trust wallet)\b/i,
      /RPC|网络设置|小狐狸/i,
      /\b(tambah jaringan|jaringan)\b/i,
      word("thêm mạng|mạng lưới"),
    ],
  },
  {
    topic: "explorer",
    always: [/\b(block explorer|tx hash|transaction hash)\b|\bcheck (my )?(transaction|tx|address|balance)\b/i, /区块浏览器|交易哈希|查询交易|查交易/],
    asked: [/\b(explorer|scan|official tick|verified badge)\b/i, /浏览器/, /\bcek transaksi\b/i, word("kiểm tra giao dịch")],
  },
  {
    topic: "app",
    always: [
      /\bapp (is )?(not working|doesn'?t work|won'?t open|crash\w*|stuck|not loading)\b|\b(can'?t|cannot|unable to) (log ?in|sign ?in|open the app)\b|\bx login\b/i,
      /(应用|APP|app)\s?(打不开|闪退|用不了|卡住)|登录不了|无法登录|登不上/i,
      /\b(aplikasi (error|tidak bisa|gak bisa)|gagal login)\b/i,
      word("ứng dụng lỗi|không đăng nhập được|không mở được"),
    ],
    asked: [/\b(app|apk|login|log in|sign in)\b.{0,20}\b(error|problem|issue|bug|broken|stuck|loading)\b/i],
  },
  {
    topic: "support",
    always: [
      /\b(can'?t|cannot|unable to) create (a |my )?wallet\b|\b(replace|change|switch) (my |the )?wallet\b|\bwallet (creation )?(failed|error)\b/i,
      /创建不了钱包|无法创建钱包|更换钱包|换钱包|换绑钱包/,
      /\b(ganti dompet|tidak bisa buat dompet)\b/i,
      word("đổi ví|không tạo được ví"),
    ],
    asked: [],
  },
  {
    topic: "mining",
    always: [/\bhow (do|can) i (mine|claim)\b/i, /怎么挖矿|如何挖矿|怎么领取|如何领取/],
    asked: [
      /\b(mining|mine|miner|claim\w*|rewards?|session)\b/i,
      /\bLONG\b/,
      /挖矿|领取|奖励|收益|LONG/,
      /\b(menambang|tambang|klaim|hadiah)\b/i,
      word("đào|khai thác|nhận thưởng|phần thưởng"),
    ],
  },
  {
    topic: "invite",
    always: [/\b(invite|referral|ref) (link|code)\b/i, /邀请链接|邀请码|推荐码/],
    asked: [/\b(invite|invitation|referral|refer)\b/i, /邀请/, /\b(undang|undangan|kode ref)\b/i, word("mời|mã giới thiệu")],
  },
  {
    topic: "about",
    always: [/\bwhat (is|'s) longyu\b|\bwhat does longyu do\b/i, /LONGYU\s?是什么|是什么项目/i, /\bapa itu longyu\b/i, word("longyu là gì")],
    asked: [/\b(layer ?2|l2|rollup|this project)\b/i, /二层|layer\s?2|L2|rollup/i],
  },
  {
    topic: "links",
    always: [/\bofficial (links?|site|website|channel|app|x|twitter)\b/i, /官方链接|官网|官方网站|官方频道/],
    asked: [
      /\b(website|links?|download|apk|android|ios|iphone|app store|play store)\b/i,
      /链接|下载|安卓|苹果|网址/,
      /\b(situs|tautan|unduh)\b/i,
      word("trang web|liên kết|tải về|tải app"),
    ],
  },
];

/** Commands and the topic each answers; /start, /help and /faq are pages of their own. */
export const COMMAND_TOPICS: Record<string, Topic> = {
  links: "links",
  about: "about",
  network: "network",
  rpc: "network",
  testnet: "testnet",
  faucet: "testnet",
  gas: "gas",
  fees: "gas",
  bridge: "bridge",
  deposit: "bridge",
  withdraw: "withdraw",
  mine: "mining",
  mining: "mining",
  claim: "mining",
  supply: "supply",
  tokenomics: "tokenomics",
  stats: "stats",
  genesis: "genesis",
  mint: "genesis",
  nft: "genesis",
  contracts: "contracts",
  contract: "contracts",
  swap: "swap",
  dex: "swap",
  dev: "dev",
  developers: "dev",
  wallet: "safety",
  safety: "safety",
  key: "exportKey",
  export: "exportKey",
  privatekey: "exportKey",
  explorer: "explorer",
  invite: "invite",
  audit: "audit",
  airdrop: "airdrop",
  node: "nodes",
  nodes: "nodes",
  runnode: "nodeRun",
  server: "nodeRun",
};

const HAN = /\p{Script=Han}/u;

/** The language of an answer to a message: Chinese when it has Chinese characters, otherwise English. */
export function languageOf(text: string): Lang {
  return HAN.test(text) ? "zh" : "en";
}

export function isQuestion(text: string): boolean {
  return QUESTION.test(text);
}

/**
 * The topic a message asks about, or null. In a group a topic word alone is not enough (people say
 * "bridge" all the time): the message must also read as a question. In a private chat it need not.
 */
export function topicOf(text: string, opts: { private?: boolean } = {}): Topic | null {
  const t = text.slice(0, 1000);
  const applies = (rule: TopicRule, patterns: RegExp[]) => patterns.some((r) => r.test(t)) && !rule.unless?.some((r) => r.test(t));
  for (const rule of RULES) if (applies(rule, rule.always)) return rule.topic;
  if (!opts.private && !isQuestion(t)) return null;
  for (const rule of RULES) if (applies(rule, rule.asked)) return rule.topic;
  return null;
}
