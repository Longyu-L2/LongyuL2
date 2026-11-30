/**
 * The LONGYU Genesis page: the free mint, from the visitor's own wallet. Nothing here holds a key.
 *
 * The collection's status() is read at L2_RPC_URL when the page opens and every 15 seconds: how many are
 * minted and the window. A connected wallet's BNB on LONGYU and mintedBy() are read the same way, and
 * again whenever the visitor comes back to the page. A mint is two steps: after Cloudflare's human check
 * LONGYU's API signs a pass for the wallet (POST /v1/genesis/pass), and the wallet sends
 * LongyuGenesis.mint(deadline, pass) to the collection the page was built with, never to one only the API
 * names. The call is simulated first, so a mint the contract would refuse never reaches the wallet, and the
 * token's number comes from the receipt's Transfer.
 */
import { createPublicClient, createWalletClient, custom, defineChain, encodeFunctionData, http, toHex, type Address, type EIP1193Provider, type Hex } from "viem";
import { chainConfig } from "viem/op-stack";
import { longyuGenesisAbi } from "@longyu/abis";
import { CANCELLED, DECIMALS, L2_CHAIN_ID, NATIVE, isUnknownChain, longyuChainParams, shortHex } from "./bridge-core.ts";
import {
  LOW_BALANCE,
  REFRESH_MS,
  formatCount,
  genesisLinks,
  ledeText,
  isUnauthorized,
  checkSignedMint,
  sendUnsupported,
  WALLET_CANNOT_SEND,
  sendGas,
  sendGasPrice,
  walletFailed,
  walletNodeHelp,
  mintErrorMessage,
  mintedText,
  mintedToken,
  parseGenesisConfig,
  passErrorCode,
  passErrorMessage,
  passFrom,
  passUsable,
  phaseAt,
  refusedOnChain,
  statusFrom,
  stepFor,
  todayFull,
  todayText,
  windowText,
  type GenesisConfig,
  type GenesisStatus,
  type Pass,
  type Phase,
  type RawGenesisConfig,
  type Step,
} from "./genesis-core.ts";
import { formatDisplay } from "./swap-core.ts";
import { appShell } from "./app-shell.ts";
import { closedByVisitor, walletSession } from "./wallet-modal.ts";
import { PROFILE } from "./profile.ts";

declare const __GENESIS_CONFIG__: RawGenesisConfig;

interface Turnstile {
  render(el: HTMLElement, opts: Record<string, unknown>): string;
  reset(id?: string): void;
}

const $ = (id: string) => document.getElementById(id)!;
const show = (id: string, on: boolean) => ($(id).hidden = !on);
const now = () => BigInt(Math.floor(Date.now() / 1000));
const turnstile = () => (window as { turnstile?: Turnstile }).turnstile;

const UNAVAILABLE = "LONGYU Genesis is unavailable on this address.";
const UNREADABLE = "The mint can't be read from LONGYU right now. This page tries again on its own.";
const parsed = parseGenesisConfig(typeof __GENESIS_CONFIG__ === "undefined" ? null : __GENESIS_CONFIG__);
if (parsed.ok) start(parsed.config);
else closeGenesis(parsed.problems);

/** Without a complete, valid configuration the page shows one line and no action works. */
function closeGenesis(problems: string[]): void {
  appShell();
  $("closed").textContent = UNAVAILABLE;
  show("closed", true);
  show("action", false);
  console.info(`Genesis closed: ${problems.join("; ")}.`);
}

function start(cfg: GenesisConfig): void {
  const longyu = defineChain({
    ...chainConfig,
    id: L2_CHAIN_ID,
    name: PROFILE.l2.name,
    nativeCurrency: { name: "BNB", symbol: NATIVE, decimals: DECIMALS },
    rpcUrls: { default: { http: [cfg.rpcUrl] } },
    ...(cfg.explorerUrl ? { blockExplorers: { default: { name: "LONGYU Explorer", url: cfg.explorerUrl } } } : {}),
    blockTime: 250,
    ...PROFILE.l2.chain,
  });
  // Reads go to the configured RPC, never through the wallet, so they do not depend on its network.
  const l2 = createPublicClient({ chain: longyu, transport: http(cfg.rpcUrl) });
  const links = genesisLinks(cfg.explorerUrl, cfg.contract);
  const session = walletSession();
  const shell = appShell({ session, connect: () => void run(connect), explorerUrl: cfg.explorerUrl, chainId: L2_CHAIN_ID, switchChain: () => ensureChain() });

  /** The collection as last read, and when (the visitor's clock, in seconds); whether a first read has ended. */
  let status: GenesisStatus | null = null;
  let readAt = 0n;
  let statusTried = false;
  /** The page cannot work here: L2_RPC_URL serves another chain. */
  let wrongChain = false;
  let account: Address | null = null;
  let balance: bigint | null = null;
  /** The token the connected wallet holds (mintedBy), 0n for none, null before it is read. */
  let mintedId: bigint | null = null;
  let walletUnread = false;
  /** The mint made on this page, for its transaction link. */
  let made: { id: bigint; hash: Hex } | null = null;
  let busy = false;
  /** Cloudflare's answer for the human check: good for one pass request. */
  let token: string | null = null;
  let widget: string | undefined;
  let mounted = false;
  /** A pass not yet used on chain, for another try while it lasts. */
  let held: { wallet: Address; pass: Pass } | null = null;
  const heldFor = (wallet: Address | null) => (held && wallet && held.wallet === wallet && passUsable(held.pass, now()) ? held.pass : null);

  // ---------------------------------------------------------------- reads

  /** Ties L2_RPC_URL to LONGYU before the collection is read from it. */
  let chainChecked = false;
  async function checkChain(): Promise<void> {
    if (chainChecked) return;
    const chainId = await l2.getChainId();
    if (chainId !== L2_CHAIN_ID) {
      wrongChain = true;
      console.warn(`Genesis: L2_RPC_URL serves chain ${chainId}, not ${L2_CHAIN_ID}.`);
      throw new Error("wrong chain");
    }
    chainChecked = true;
  }

  let statusReading = false;
  async function readStatus(): Promise<void> {
    if (statusReading || wrongChain) return;
    statusReading = true;
    try {
      await checkChain();
      status = statusFrom(await l2.readContract({ address: cfg.contract, abi: longyuGenesisAbi, functionName: "status" }));
      readAt = now();
    } catch (e) {
      // The last good reading stays on the page; before one, the page says it cannot read the mint.
      console.warn("Genesis status:", e);
    } finally {
      statusReading = false;
      statusTried = true;
      render();
    }
  }

  /** The connected wallet's BNB on LONGYU and its token, for the panel and the bar's wallet button. */
  let walletRun = 0;
  async function readWallet(): Promise<void> {
    const run = ++walletRun;
    const who = account;
    if (!who || wrongChain) return;
    try {
      const [bnb, id] = await Promise.all([
        l2.getBalance({ address: who }),
        l2.readContract({ address: cfg.contract, abi: longyuGenesisAbi, functionName: "mintedBy", args: [who] }),
      ]);
      if (run !== walletRun || who !== account) return;
      balance = bnb;
      mintedId = id;
      walletUnread = false;
      shell.balance(`${formatDisplay(bnb)} ${NATIVE}`);
    } catch (e) {
      if (run !== walletRun || who !== account) return;
      console.warn("Genesis wallet:", e);
      walletUnread = true;
    }
    render();
  }

  // ---------------------------------------------------------------- wallet

  function provider(): EIP1193Provider {
    // The wallet the visitor picked in the wallet dialog: every request and chain switch goes to it.
    const eth = session.provider();
    if (!eth) throw new Error("Connect a wallet first.");
    return eth;
  }

  async function connect(): Promise<void> {
    setAccount(await session.connect());
  }
  function setAccount(next: Address | null): void {
    if (next === account) return;
    account = next;
    balance = null;
    mintedId = null;
    walletUnread = false;
    made = null;
    clear();
    render();
    void readWallet();
  }

  /** Puts the wallet on LONGYU, adding the network when the wallet lacks it. */
  async function ensureChain(): Promise<void> {
    const eth = provider();
    const current = async () => Number(await eth.request({ method: "eth_chainId" }));
    if ((await current()) === L2_CHAIN_ID) return;
    setStatus(`Switch your wallet to ${PROFILE.l2.name}`);
    const chainId = toHex(L2_CHAIN_ID);
    try {
      await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
    } catch (e) {
      if (!isUnknownChain(e)) throw e;
      await eth.request({ method: "wallet_addEthereumChain", params: [longyuChainParams({ l2RpcUrl: cfg.rpcUrl, explorerUrl: cfg.explorerUrl })] });
      if ((await current()) !== L2_CHAIN_ID) await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
    }
    if ((await current()) !== L2_CHAIN_ID) throw new Error(`Switch your wallet to ${PROFILE.l2.name}.`);
  }

  // ---------------------------------------------------------------- the human check

  /** Draws Cloudflare's check once the panel first offers the mint; its script loads on its own, within ten seconds. */
  function mountCheck(tries = 0): void {
    mounted = true;
    const t = turnstile();
    if (!t) {
      if (tries > 50) return void ($("error").textContent = "The human check did not load. Reload the page.");
      return void setTimeout(() => mountCheck(tries + 1), 200);
    }
    const done = (value: string | null) => {
      token = value;
      render();
    };
    widget = t.render($("captcha"), {
      sitekey: PROFILE.genesis?.siteKey ?? "",
      action: "genesis",
      theme: "light",
      callback: (v: string) => done(v),
      "expired-callback": () => done(null),
      "timeout-callback": () => done(null),
      "error-callback": () => {
        done(null);
        $("error").textContent = "The human check did not load. Reload the page.";
      },
    });
  }
  /** Each check is good for one pass request: a used one is cleared and the check runs again. */
  function resetCheck(): void {
    token = null;
    if (widget !== undefined) turnstile()?.reset(widget);
  }

  // ---------------------------------------------------------------- mint

  /** The mint signed by the wallet and sent by this page through LONGYU's node, for wallets that will not send it. */
  async function signAndSend(from: Address, gas: bigint, gasPrice: bigint, args: readonly [bigint, Hex]): Promise<Hex> {
    setStatus("Sign the mint in your wallet");
    const data = encodeFunctionData({ abi: longyuGenesisAbi, functionName: "mint", args });
    const nonce = await l2.getTransactionCount({ address: from, blockTag: "pending" });
    let signed: unknown;
    try {
      signed = await provider().request({
        method: "eth_signTransaction",
        params: [{ from, to: cfg.contract, data, value: "0x0", gas: toHex(gas), gasPrice: toHex(gasPrice), nonce: toHex(nonce), chainId: toHex(L2_CHAIN_ID) }],
      } as never);
    } catch (e) {
      if (closedByVisitor(e) || mintErrorMessage(e) === CANCELLED) throw e;
      throw new Error(WALLET_CANNOT_SEND, { cause: e });
    }
    const raw = await checkSignedMint(signed, { to: cfg.contract, data, chainId: L2_CHAIN_ID, from });
    setStatus("Sending the mint to LONGYU…");
    return l2.sendRawTransaction({ serializedTransaction: raw });
  }

  /** Whether the wallet's own LONGYU node answers a plain read for `from`, within eight seconds. */
  async function walletNodeAnswers(from: Address): Promise<boolean> {
    const read = provider().request({ method: "eth_getTransactionCount", params: [from, "latest"] });
    const late = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 8_000));
    return Promise.race([read, late]).then(() => true, () => false);
  }

  async function mint(): Promise<void> {
    if (!account) return;
    if (cfg.humanCheck && !token && !heldFor(account)) throw new Error("Complete the human check first.");
    await ensureChain();
    // The wallet is asked for the account on LONGYU itself, after the switch and just before it is asked to
    // send: a wallet restored from an earlier visit, or one that connects a site per network, may not have
    // authorized this page here, and would refuse the mint.
    const from = await session.connect();
    if (from !== account) return setAccount(from);
    const pass = heldFor(from) ?? (await askPass(from));
    held = { wallet: from, pass };
    const call = { address: cfg.contract, abi: longyuGenesisAbi, functionName: "mint", args: [pass.deadline, pass.signature], account: from } as const;
    setStatus("Checking the mint…");
    try {
      await l2.simulateContract(call);
    } catch (e) {
      // A pass the contract refuses is not tried again.
      if (refusedOnChain(e)) held = null;
      throw e;
    }
    // The gas and its price go with the request, read from LONGYU's own node: a wallet then has nothing to
    // estimate through its own node, and cannot pick a price of its own that 0.001 BNB would not cover.
    const [gas, nodePrice] = await Promise.all([l2.estimateContractGas(call), l2.getGasPrice()]);
    const priced = { ...call, gas: sendGas(gas), gasPrice: sendGasPrice(nodePrice) };
    setStatus("Confirm the mint in your wallet");
    const send = () => createWalletClient({ chain: longyu, transport: custom(provider()) }).writeContract(priced);
    let hash: Hex;
    try {
      hash = await send();
    } catch (e) {
      if (!isUnauthorized(e) && (sendUnsupported(e) || walletFailed(e)) && (await walletNodeAnswers(from))) {
        // The wallet reads LONGYU but would not send on it (some apps sign only on their own list of chains
        // and hand the request to the node). It is asked only to sign; the page checks that what it signed is
        // this mint, then sends it through LONGYU's own node.
        hash = await signAndSend(from, priced.gas, priced.gasPrice, call.args);
      } else if (isUnauthorized(e)) {
        // Refused as not authorized: the wallet is asked once more for this site's access (as a permission
        // where it knows that request, then for the account), and the mint is tried once again.
        setStatus("Allow this site in your wallet");
        await provider().request({ method: "wallet_requestPermissions", params: [{ eth_accounts: {} }] } as never).catch(() => undefined);
        if ((await session.connect()) !== from) throw new Error("The wallet's account changed. Try again.");
      } else if (walletFailed(e)) {
        // The wallet's own LONGYU node does not answer: most often a network added before LONGYU's address
        // changed. The wallet is offered the current address (MetaMask and others update the network).
        setStatus("Update the LONGYU network in your wallet");
        await provider().request({ method: "wallet_addEthereumChain", params: [longyuChainParams({ l2RpcUrl: cfg.rpcUrl, explorerUrl: cfg.explorerUrl })] }).catch(() => undefined);
        if (!(await walletNodeAnswers(from))) throw new Error(walletNodeHelp(cfg.rpcUrl));
      } else {
        throw e;
      }
      if (!hash!) {
        setStatus("Confirm the mint in your wallet");
        hash = await send();
      }
    }
    held = null;
    setLink(hash);
    setStatus("Confirming on LONGYU…");
    const receipt = await l2.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new Error("The mint failed on LONGYU. Only the network fee was spent.");
    const id = mintedToken(receipt.logs, cfg.contract, from) ?? (await l2.readContract({ address: cfg.contract, abi: longyuGenesisAbi, functionName: "mintedBy", args: [from] }).catch(() => 0n));
    if (!id) throw new Error("Minted, but the receipt does not name the token. Check the transaction link.");
    if (from !== account) return;
    made = { id, hash };
    mintedId = id;
    setStatus("");
    show("tx", false);
    void readStatus();
  }

  /** Spends the human check on a pass for `from`, from LONGYU's API. */
  async function askPass(from: Address): Promise<Pass> {
    if (cfg.humanCheck && !token) throw new Error("Complete the human check first.");
    setStatus("Asking for your pass…");
    const captchaToken = cfg.humanCheck ? token : null;
    if (cfg.humanCheck) resetCheck();
    let answer: Response;
    try {
      answer = await fetch(`${cfg.apiUrl}/v1/genesis/pass`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(captchaToken ? { address: from, captchaToken } : { address: from }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new Error("The mint service could not be reached. Try again in a minute.");
    }
    const body: unknown = await answer.json().catch(() => null);
    if (!answer.ok) {
      // The panel follows what the API saw: a balance or a token it found, or a window that closed.
      const code = passErrorCode(body);
      if (code === "genesis_low_balance" || code === "genesis_minted") void readWallet();
      if (code === "genesis_closed") void readStatus();
      throw new Error(passErrorMessage(answer.status, body));
    }
    const pass = passFrom(body, cfg.contract, from);
    if (!pass.ok) throw new Error(pass.error);
    return pass.pass;
  }

  // ---------------------------------------------------------------- drawing

  const setStatus = (s: string) => ($("status").textContent = s);
  function setLink(hash: Hex): void {
    const link = $("tx") as HTMLAnchorElement;
    const href = links.tx(hash);
    if (href) link.href = href;
    else link.removeAttribute("href");
    link.textContent = href ? "See the transaction" : `LONGYU ${shortHex(hash)}`;
    show("tx", true);
  }
  function setHref(id: string, href: string | null): void {
    const a = $(id) as HTMLAnchorElement;
    if (href) a.href = href;
    else a.removeAttribute("href");
    show(id, href !== null);
  }
  function clear(): void {
    show("tx", false);
    setStatus("");
    $("error").textContent = "";
  }

  /** What the main button says and does in each step; null hides it. */
  const ACTIONS: Record<Step, { label: string; alt?: boolean; enabled: boolean } | null> = {
    connect: { label: "Connect wallet", enabled: true },
    checking: { label: "Checking your wallet…", enabled: false },
    minted: null,
    low: null,
    soon: { label: "Not open yet", enabled: false },
    today: { label: "Mint", enabled: false },
    ready: { label: "Mint", enabled: true },
    closed: { label: "Connect wallet", alt: true, enabled: true },
  };

  let shownPhase: Phase | null = null;
  let shownStep: Step | null = null;
  function render(): void {
    const at = now();
    const phase = status ? phaseAt(status, at) : null;
    shownPhase = phase;
    $("lede").textContent = ledeText(status, phase);
    $("max").textContent = status ? `Up to ${formatCount(status.max)}` : "–";

    const unreadable = wrongChain ? UNAVAILABLE : status || !statusTried ? "" : UNREADABLE;
    $("closed").textContent = unreadable;
    show("closed", unreadable !== "");
    show("facts", status !== null);
    if (status && phase) {
      $("count").textContent = mintedText(status.minted);
      drawWindow();
    }

    const step = status && phase && !wrongChain ? stepFor({ phase, account: account !== null, balance, mintedId, todayFull: todayFull(status, readAt, at) }) : null;
    shownStep = step;
    show("low", step === "low");
    $("low-text").textContent = step === "low" ? LOW_BALANCE : "";
    show("today", step === "today");
    $("today").textContent = step === "today" ? todayText(at) : "";

    // The human check shows with the mint it is for; the step stays "ready" while a mint is under way.
    show("captcha", cfg.humanCheck && step === "ready");
    if (cfg.humanCheck && step === "ready" && !mounted) mountCheck();

    const action = step === null ? null : step === "closed" && account ? null : ACTIONS[step];
    const button = $("action") as HTMLButtonElement;
    show("action", action !== null);
    if (action) {
      button.textContent = action.label;
      button.classList.toggle("alt", action.alt === true);
      button.disabled = busy || !action.enabled || (cfg.humanCheck && step === "ready" && token === null && !heldFor(account));
    }
    button.setAttribute("aria-busy", String(busy));
    $("note").textContent =
      step === "checking" && walletUnread ? "Your wallet could not be read on LONGYU. This page tries again on its own." :
      step === "closed" && !account ? "Connect a wallet to see the token it holds." :
      !status && !statusTried ? "Reading the mint…" : "";

    const done = step === "minted" && mintedId !== null;
    show("done", done);
    if (done) {
      const mine = made !== null && made.id === mintedId ? made : null;
      $("done-title").textContent = mine ? `Minted. LONGYU Genesis #${mintedId} is in your wallet.` : `This wallet minted LONGYU Genesis #${mintedId}.`;
      setHref("done-tx", mine ? links.tx(mine.hash) : null);
      setHref("done-token", links.token);
    }
  }

  /** The window's lines, drawn again each second for the countdown. */
  function drawWindow(): void {
    if (!status || !shownPhase) return;
    const text = windowText(status, shownPhase, now());
    $("when").textContent = text.when;
    $("left").textContent = text.left;
  }

  async function run(task: () => Promise<void>): Promise<void> {
    if (busy) return;
    busy = true;
    clear();
    render();
    try {
      await task();
      if (made && made.id === mintedId) {
        render();
        $("done-title").focus();
      }
    } catch (e) {
      setStatus("");
      // Closing the wallet dialog is not an error.
      if (!closedByVisitor(e)) $("error").textContent = mintErrorMessage(e);
    } finally {
      busy = false;
      render();
      void readWallet();
    }
  }

  $("action").onclick = () => {
    if (shownStep === "connect" || shownStep === "closed") return void run(connect);
    if (shownStep === "ready") void run(mint);
  };

  // ---------------------------------------------------------------- start

  const contract = $("contract") as HTMLAnchorElement;
  contract.textContent = shortHex(cfg.contract);
  contract.title = cfg.contract;
  if (links.contract) contract.href = links.contract;

  // A wallet connected before is used again, and a change of account in it reaches the page.
  session.onChange(() => setAccount(session.account()));

  render();
  void readStatus();
  const refresh = () => {
    if (document.hidden || busy) return;
    void readStatus();
    void readWallet();
  };
  setInterval(refresh, REFRESH_MS);
  // Back from the bridge or the wallet app: the balance is read again at once.
  document.addEventListener("visibilitychange", refresh);
  window.addEventListener("focus", refresh);
  // The countdown, and the step that follows when the window opens or closes.
  setInterval(() => {
    if (!status || document.hidden) return;
    if (phaseAt(status, now()) !== shownPhase) render();
    else drawWindow();
  }, 1_000);
}
