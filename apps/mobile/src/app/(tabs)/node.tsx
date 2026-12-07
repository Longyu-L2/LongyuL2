/**
 * LONGYU Node, the one Node page (mine.longyu.network/node and the Android app). Opened from Mine and
 * from Profile inside the tabs, and by anyone from a link: a visitor who is not signed in sees the public
 * overview (Nodes sold by season, free Nodes claimed, servers online, the Liquidity Vault, the reward pool,
 * the community operators, running a server) and signs in to get a Node, coming back here afterwards.
 *
 * Signed in, the page adds the account's own part: buying Nodes from the app's wallet on BNB Smart Chain
 * (in USDT or BNB, several at a time) or claiming a free one, its Nodes with their totals, how they run (on
 * its own servers or with community operators), its servers and their hosting, and its operator fees.
 * Money moves only from this device's key, to the build's own sale (node-tx.ts); the API gives the pass
 * and lists the Nodes once BSC has them.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Linking, Platform, Pressable, StyleSheet, Switch, View } from "react-native";
import * as Clipboard from "expo-clipboard";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { api, buyNode, claimFreeNode, loadWallet, nodeSale, quoteNode, sentNode, walletChains } from "@/lib/core";
import { useApp, useSymbol } from "@/lib/app-state";
import { errorKeyOf } from "@/lib/errors";
import { fill, formatToken, shortAddress } from "@/lib/format";
import { SeasonCountdown } from "@/components/SeasonCountdown";
import {
  agentOutdated,
  agoText,
  boostText,
  checkPass,
  clampQuantity,
  countText,
  discountText,
  feeGas,
  GUIDE_URL,
  hostingName,
  idsText,
  INSTALL_COMMAND,
  INSTALL_COMMAND_WIN,
  licencesShown,
  maxWeiFor,
  NODE_DAILY_REWARD,
  NODES_PATH,
  nextSeason,
  nodeLinks,
  nodesKey,
  nodeStep,
  nodeTotals,
  offerKey,
  OPERATOR_FEE_BPS,
  operatorFull,
  operatorsShown,
  OPERATORS_PATH,
  percentText,
  runByText,
  runGroups,
  percentOff,
  seasonKey,
  seasonLeft,
  seasonNo,
  serverState,
  shownServers,
  soldShare,
  usdtText,
  type NodeLicence,
  type NodeOperator,
  type NodePassAnswer,
  type NodeSeason,
  type NodeServer,
  type NodesAccount,
  type NodesStats,
} from "@/lib/node-core";
import type { NodePay, NodeQuote, NodeStage } from "@/lib/node-tx";
import { useClockOffset, useResource } from "@/lib/resources";
import { forgetReturn, keepReturn } from "@/lib/return-to";
import { isWalletOf, PayError } from "@/lib/wallet-base";
import type { SentTx } from "@/lib/wallet-tx";
import { colors, radius, space, tabular, tones } from "@/design/tokens";
import { useWide } from "@/design/layout";
import { success } from "@/design/haptics";
import { Brand, Button, Card, Col, Columns, Empty, ErrorText, Header, IconButton, Input, List, Metrics, Notice, Panel, Progress, Row, Screen, Section, Segmented, Skeleton, T, TopBar, type Metric } from "@/components/ui";
import { Icon } from "@/components/Icon";
import { Sheet } from "@/components/Sheet";

type Busy = "pass" | NodeStage | "claim" | "server" | "run" | null;
type SheetName = "buy" | "claim" | "revoke" | "run" | null;
type Operators = { operators: NodeOperator[] };

/** How often, and how many times, the page asks again while Nodes bought here are on their way to the API's list. */
const FOLLOW_MS = 8000;
const FOLLOWS = 45;
/** A buy older than this is not followed any more. */
const FOLLOW_FOR_MS = 15 * 60_000;

// Sale dates in UTC, as the announcements give them.
const dateOf = (s: number) => new Date(s * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const feePct = discountText(OPERATOR_FEE_BPS);
const open = (url: string | null) => url && void Linking.openURL(url);

/** The Node page: the account's own part when signed in, the public overview otherwise. */
export default function NodeScreen() {
  const { signedIn } = useApp();
  return signedIn ? <AccountNode /> : <PublicNode />;
}

// ------------------------------------------------------------------ public

function PublicNode() {
  const { t } = useApp();
  const symbol = useSymbol();
  const wide = useWide();
  const stats = useResource<NodesStats>("/v1/nodes/stats");
  const operators = useResource<Operators>(OPERATORS_PATH);
  const s = stats.data ?? null;
  const offset = useClockOffset();
  const now = Math.floor((Date.now() + offset) / 1000);
  const season = s?.enabled ? s.seasons.find((x) => x.open) ?? null : null;
  const signIn = () => {
    keepReturn("/node");
    router.push("/sign-in");
  };
  const refresh = () => Promise.all([stats.refresh(), operators.refresh()]);

  let body: ReactNode;
  if (s && !s.enabled) body = <Empty icon="server" text={t("nodeOff")} />;
  else if (!s) body = stats.error ? <Empty icon="server" text={t(errorKeyOf(stats.error))} /> : <Skeleton height={wide ? 320 : 420} rounded={radius.lg} />;
  else {
    const list = operators.data?.operators ?? null;
    body = (
      <>
        <Hero stats={s} sold={s.licences} season={season} wide={wide} symbol={symbol} title>
          <Button title={t("nodeSignIn")} onPress={signIn} />
          {Platform.OS === "web" ? (
            // The site that serves this page also holds the app (apps/mobile/site/server.mjs).
            <Button title={t("getAndroidApp")} kind="ghost" size="sm" icon="download" onPress={() => window.location.assign("/download/android")} />
          ) : null}
        </Hero>
        {wide ? (
          <Columns>
            <Col flex={1.75}>
              <SeasonsBlock seasons={s.seasons} now={now} wide />
              <OperatorsBlock operators={list} wide />
            </Col>
            <Col>
              <RunBlock wide />
              <VaultBlock stats={s} wide />
            </Col>
          </Columns>
        ) : (
          <>
            <SeasonsBlock seasons={s.seasons} now={now} wide={false} />
            <OperatorsBlock operators={list} wide={false} />
            <RunBlock wide={false} />
            <VaultBlock stats={s} wide={false} />
          </>
        )}
      </>
    );
  }

  return (
    <Screen onRefresh={refresh}>
      {/* A visitor who is not signed in has no tabs or side rail: the page carries the brand itself. */}
      <View style={{ minHeight: 44, justifyContent: "center" }}><Brand /></View>
      {body}
    </Screen>
  );
}

// ------------------------------------------------------------------ signed in

function AccountNode() {
  const { t, me } = useApp();
  const symbol = useSymbol();
  const wide = useWide();
  const { from } = useLocalSearchParams<{ from?: string }>();
  const loaded = useResource<NodesAccount>(NODES_PATH);
  const statsLoaded = useResource<NodesStats>("/v1/nodes/stats");
  const operatorList = useResource<Operators>(OPERATORS_PATH);
  const a = loaded.data ?? null;
  const licences = Array.isArray(a?.licences) ? a.licences : [];
  // Times from the API are the server's: they are compared with the server's clock.
  const offset = useClockOffset();
  const [clock, setClock] = useState(() => Date.now());
  const now = Math.floor((clock + offset) / 1000);
  const [keyHere, setKeyHere] = useState(false);
  const [quote, setQuote] = useState<NodeQuote | null>(null);
  const [pay, setPay] = useState<NodePay>("usdt");
  const [quantity, setQuantity] = useState(1);
  const [sheet, setSheet] = useState<SheetName>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  // The buy or claim this device sent last, and how many Nodes the account holds once it lands.
  const [sent, setSent] = useState<SentTx | null>(null);
  const [expect, setExpect] = useState<number | null>(null);
  const [done, setDone] = useState<string | null>(null);
  // Choosing how Nodes run: the way, all Nodes or some, which, and the server picked.
  const [runMode, setRunMode] = useState<"own" | "operator">("own");
  const [applyAll, setApplyAll] = useState(true);
  const [chosen, setChosen] = useState<number[]>([]);
  const [picked, setPicked] = useState<string | null>(null);

  // Signed in and here: the sign-in that started on this page has come back to it.
  useEffect(() => forgetReturn(), []);
  useEffect(() => {
    const id = setInterval(() => setClock(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);
  // A server's state changes while the page is open: read it again every minute.
  const refreshNodes = loaded.refresh;
  useEffect(() => {
    const id = setInterval(() => void refreshNodes(), 60_000);
    return () => clearInterval(id);
  }, [refreshNodes]);

  useFocusEffect(useCallback(() => {
    if (!me) return;
    void loadWallet(me).then((w) => setKeyHere(w !== null && isWalletOf(me, w.address)), () => setKeyHere(false));
    // A buy that failed on BSC is said once (the wallet then forgets it); nothing was bought.
    if (me.wallet) void sentNode(me).then((s) => {
      setSent(s);
      if (s?.state === "failed") setError(t("payRefused"));
    }, () => undefined);
  }, [me, t]));

  const step = a ? nodeStep(a) : null;
  const buyable = step?.kind === "buy" ? step : null;
  const canPay = Boolean(me?.wallet && keyHere && nodeSale);
  const servers = a ? shownServers(a.nodes) : [];
  const ownActive = servers.filter((n) => n.status === "active");
  const qty = buyable ? clampQuantity(quantity, buyable.max) : 1;

  // The sale's own price for this account and quantity, and the wallet's USDT and BNB on BNB Smart Chain.
  const quoteFor = buyable ? `${buyable.season.id}:${buyable.discountBps}:${qty}` : null;
  useEffect(() => {
    if (!me || !quoteFor || !canPay) return;
    const [id, bps, n] = quoteFor.split(":").map(Number);
    let live = true;
    void quoteNode(me, id!, bps!, n!).then((q) => live && setQuote(q), () => live && setQuote(null));
    return () => {
      live = false;
    };
  }, [me, quoteFor, canPay, sheet]);

  // Nodes bought here show once the API has read them from BSC: the page asks again until then.
  const waiting = Boolean(sent && sent.state !== "failed" && (sent.state === "pending" || (expect !== null && licences.length < expect && Date.now() - sent.at < FOLLOW_FOR_MS)));
  useEffect(() => {
    if (!waiting || !me) return;
    let n = 0;
    const id = setInterval(() => {
      if (++n > FOLLOWS) return clearInterval(id);
      void loaded.refresh();
      void sentNode(me).then((s) => s && setSent(s), () => undefined);
    }, FOLLOW_MS);
    return () => clearInterval(id);
  }, [waiting, me, loaded.refresh]);

  const back = () => router.navigate(from === "profile" ? "/profile" : "/mine");
  const bscTx = (hash: string) => `${walletChains.bsc.explorer}/tx/${hash}`;

  /** The API's pass for the account's own wallet, checked against this build before it is used. */
  const pass = async (kind: "buy" | "free", n: number): Promise<NodePassAnswer> => {
    const answer = await api<unknown>("POST", "/v1/nodes/pass", kind === "buy" ? { kind, quantity: n } : { kind });
    const ok = me?.wallet && nodeSale ? checkPass(answer, { wallet: me.wallet, sale: nodeSale.sale, chainId: walletChains.bsc.chainId, kind, quantity: n, now: Math.floor(Date.now() / 1000) }) : null;
    if (!ok) throw new PayError("pass_mismatch");
    return ok;
  };

  const run = async (more: number, fn: () => Promise<string>) => {
    if (!me || busy) return;
    setError("");
    setMsg("");
    try {
      const hash = await fn();
      success();
      setDone(hash);
      setExpect(licences.length + more);
      setSent({ hash: hash as SentTx["hash"], state: "pending", at: Date.now(), chain: "bsc" });
      void loaded.refresh();
    } catch (e) {
      setError(t(errorKeyOf(e)));
    } finally {
      setBusy(null);
    }
  };
  const buy = () =>
    run(qty, async () => {
      setBusy("pass");
      const answer = await pass("buy", qty);
      return buyNode(me!, pay, qty, answer, setBusy);
    });
  const claim = () =>
    run(1, async () => {
      setBusy("pass");
      const answer = await pass("free", 1);
      setBusy("claim");
      return claimFreeNode(me!, answer);
    });

  /** One of the API's Node calls; what it says when it worked shows on the page. */
  const call = async (path: string, body: object, said: string, kind: Busy = "server"): Promise<boolean> => {
    if (busy) return false;
    setBusy(kind);
    setError("");
    setMsg("");
    try {
      await api("POST", path, body);
      success();
      setMsg(said);
      setSheet(null);
      await loaded.refresh();
      return true;
    } catch (e) {
      setError(t(errorKeyOf(e)));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const openSheet = (s: Exclude<SheetName, null>) => {
    setError("");
    setDone(null);
    setSheet(s);
  };
  const closeSheet = () => {
    // A buy on its way keeps its sheet open until it has an answer.
    if (busy) return;
    setSheet(null);
    setDone(null);
    setError("");
  };
  const chooseRun = () => {
    const first = licences.find((l) => l.runBy)?.runBy ?? null;
    setRunMode(first?.mode ?? "operator");
    setApplyAll(true);
    setChosen([]);
    setPicked(null);
    void operatorList.refresh();
    openSheet("run");
  };
  const applyRun = () => {
    if (!picked) return;
    if (!applyAll && chosen.length === 0) return setError(t("nodeChooseNodes"));
    const body = applyAll ? { server: picked } : { server: picked, tokenIds: [...chosen].sort((x, y) => x - y) };
    void call(runMode === "own" ? "/v1/nodes/run-own" : "/v1/nodes/delegate", body, t("nodeRunChanged"), "run");
  };

  // ---------------------------------------------------------------- pieces

  const total = (p: NodePay): string => {
    if (!buyable) return "–";
    if (p === "usdt") return usdtText(quote?.usdt ?? buyable.price * BigInt(qty));
    return quote && quote.bnbWei > 0n ? `${formatToken(quote.bnbWei, 4)} BNB` : "–";
  };
  const fee = quote ? `≈ ${formatToken(quote.gasPrice * feeGas(pay, qty), 6)} BNB` : "–";
  const usdtAmount = formatToken(quote?.usdt ?? (buyable ? buyable.price * BigInt(qty) : 0n), 2);
  // The sale quotes 0 BNB while it cannot price BNB: the sheet offers USDT alone then.
  const bnbOff = quote !== null && quote.bnbWei === 0n;
  useEffect(() => {
    if (bnbOff) setPay("usdt");
  }, [bnbOff]);

  /** What the account can do: claim, buy, or why not. An account with Nodes sees this only while it may buy more. */
  /** What the account can do: claim, buy, or why not. An account with Nodes sees this only while it may buy more. */
  const offer = ((): { title: string; body: ReactNode } | null => {
    if (!a || !step) return null;
    const owns = licences.length > 0;
    const title = t(owns ? "nodeBuyMore" : "nodeBuy");
    const notes: ReactNode[] = [];
    if (!me?.wallet) notes.push(<Notice key="wallet">{t("walletRequired")}</Notice>);
    else if (!keyHere) notes.push(<Notice key="key">{t("noKeyHere")}</Notice>);
    else if (!nodeSale) notes.push(<Notice key="update">{t("nodeUpdateApp")}</Notice>);
    if (step.kind === "claim") {
      return {
        title: t("nodeFreeTitle"),
        body: (
          <>
            <T variant="body" color={colors.textSoft}>{t("nodeFreeBody")}</T>
            {notes}
            <Button title={t("nodeClaimFree")} onPress={() => openSheet("claim")} disabled={!canPay} />
          </>
        ),
      };
    }
    if (step.kind === "buy") {
      const label = offerKey(a.offer);
      const discount = a.offer?.kind === "discount";
      return {
        title,
        body: (
          <>
            {/* The top card already shows the season's price: the account's own shows when it differs, and in the panel. */}
            {owns || discount ? (
              <View style={styles.line}>
                <View style={{ flex: 1, gap: 2 }}>
                  <T variant="label" color={colors.textSoft}>{t(discount ? "nodeYourPrice" : "nodePricePerNode")}</T>
                  <T variant="display" style={tabular} numberOfLines={1}>{usdtText(step.price)}</T>
                </View>
                {label ? <T variant="bodyStrong" color={discount ? colors.primary : colors.textSoft}>{fill(t(label), { pct: discountText(step.discountBps) })}</T> : null}
              </View>
            ) : null}
            {discount ? <T variant="label" color={colors.textSoft}>{fill(t("nodeDiscountBody"), { pct: discountText(step.discountBps) })}</T> : null}
            {notes}
            <Button title={title} onPress={() => openSheet("buy")} disabled={!canPay} />
            <T variant="small" color={colors.textFaint} center>{step.max > 1 ? `${t("nodePaidFrom")} ${fill(t("nodeCanBuy"), { n: String(step.max) })}` : t("nodePaidFrom")}</T>
          </>
        ),
      };
    }
    // Holding Nodes already, the account hears only about more it could buy.
    if (owns && !(step.kind === "blocked" && step.key === "nodeWalletFull") && step.kind !== "wait") return null;
    const why = step.kind === "off" ? t("nodeOff") : t(step.key);
    const upcoming = step.kind === "wait" && step.key === "nodeNoSeason" ? nextSeason(a.seasons, now) : null;
    return {
      title,
      body: (
        <>
          <T variant="body" color={colors.textSoft}>{why}</T>
          {upcoming ? <T variant="label" color={colors.textSoft}>{fill(t("nodeNextSeason"), { n: String(upcoming.id), date: dateOf(upcoming.start) })}</T> : null}
        </>
      ),
    };
  })();

  /** The account's Nodes, one row each: a table in a wide window, a list on a phone. */
  const yours = (() => {
    if (!a || licences.length === 0) return null;
    const shown = licencesShown(licences);
    const links = (l: NodeLicence) => nodeLinks(l, a.sale, { bsc: walletChains.bsc.explorer, longyu: walletChains.longyu.explorer });
    return (
      <Block title={t(licences.length === 1 ? "nodeYours" : "nodeYoursMany")} wide={wide} flush>
        {wide ? <NodesTable licences={shown} links={links} symbol={symbol} /> : shown.map((l, i) => <NodeItem key={l.tokenId} licence={l} links={links(l)} symbol={symbol} first={i === 0} />)}
        <View style={[styles.pad, styles.rule]}>
          <T variant="small" color={colors.textFaint}>{`${t("nodeRewardsPaid")} ${t("nodeLives")}`}</T>
        </View>
      </Block>
    );
  })();

  /** How the Nodes run, grouped by server: one Change for all of them. */
  const runs = (() => {
    if (licences.length === 0) return null;
    const groups = runGroups(licences);
    return (
      <Block title={t("nodeRunsTitle")} wide={wide}>
        {groups.map((g) => (
          <View key={`${g.key}:${g.server ?? ""}`} style={{ gap: 2 }}>
            <T variant="bodyStrong">{fill(t(g.key), g.vars ?? {})}</T>
            <T variant="label" color={colors.textSoft}>
              {`${fill(t(g.ids.length === 1 ? "nodeIdsOne" : "nodeIdsMany"), { ids: idsText(g.ids, t("nodeAnd")) })}${g.server ? ` · ${shortAddress(g.server)}` : ""}`}
            </T>
          </View>
        ))}
        {groups.some((g) => g.key === "nodeRunsOperator") ? <T variant="small" color={colors.textFaint}>{fill(t("nodeRunsOperatorNote"), { pct: feePct })}</T> : null}
        <Button kind={groups.every((g) => g.key === "nodeRunsNone") ? "primary" : "secondary"} size={wide ? "sm" : "lg"} title={t(groups.every((g) => g.key === "nodeRunsNone") ? "nodeChoose" : "nodeChange")} onPress={chooseRun} />
      </Block>
    );
  })();

  /** The account's servers: running Nodes, hosting others', or waiting for approval. */
  const serverBlocks = (() => {
    if (!a) return null;
    if (servers.length === 0) {
      const ownWay = licences.some((l) => !l.runBy || l.runBy.mode === "own");
      if (licences.length === 0 || !ownWay) return null;
      return wide ? (
        <Block title={t("nodeServer")} wide>
          <T variant="body" color={colors.textSoft}>{t("nodeNoServer")}</T>
        </Block>
      ) : (
        <Section title={t("nodeServer")}>
          <Empty icon="server" text={t("nodeNoServer")} />
        </Section>
      );
    }
    return servers.map((n) => (
      <ServerBlock
        key={n.address}
        node={n}
        now={now}
        wide={wide}
        busy={busy === "server"}
        onApprove={() => void call("/v1/nodes/approve", { node: n.address }, t("nodeApproved"))}
        onRevoke={() => {
          setRevoking(n.address);
          openSheet("revoke");
        }}
        onHosting={(on, name) => call("/v1/nodes/hosting", name ? { server: n.address, on, name } : { server: n.address, on }, t(on ? "nodeHostingOn" : "nodeHostingOff"))}
      />
    ));
  })();

  // What the account's servers earned hosting other owners' Nodes.
  const fees = a?.operatorRewards && (servers.some((n) => n.hosting) || a.operatorRewards.total !== "0") ? (
    <Block title={t("nodeOperatorFees")} wide={wide}>
      <View style={styles.line}>
        <Figure label={t("nodeRewardsTotal")} value={formatToken(a.operatorRewards.total, 4)} unit={symbol} />
        <Figure label={t("nodeRewardsToday")} value={formatToken(a.operatorRewards.today, 4)} unit={symbol} />
      </View>
      <T variant="small" color={colors.textFaint}>{t("nodeRewardsPaid")}</T>
    </Block>
  ) : null;

  // A buy or a claim sent here, on its way to the API's list.
  const onItsWay = sent && waiting ? (
    <List>
      <Row icon="clock" title={t("nodeOnItsWay")} subtitle={shortAddress(sent.hash)} onPress={() => open(bscTx(sent.hash))} chevron />
    </List>
  ) : null;

  // The servers Nodes may run on: the account's own approved ones, or the community operators with room.
  const mine = new Set(a?.nodes.map((n) => n.address.toLowerCase()) ?? []);
  const operators = operatorList.data?.operators ?? null;
  const choices = runMode === "own"
    ? ownActive.map((n) => ({ server: n.address, title: shortAddress(n.address), subtitle: n.version ? `${t("nodeVersion")} ${n.version}` : undefined, full: false }))
    : operatorsShown(operators ?? []).map((o) => ({
        server: o.server,
        title: o.name,
        subtitle: `${fill(t("nodeHostedOf"), { hosted: countText(o.hosted), capacity: countText(o.capacity) })} · ${fill(t("nodeUptime7d"), { pct: percentText(o.uptime7d) })}`,
        full: operatorFull(o),
      }));

  const sheets = (
    <>
      <Sheet visible={sheet === "buy" || sheet === "claim"} title={t(sheet === "claim" ? "nodeClaimFree" : licences.length > 0 ? "nodeBuyMore" : "nodeBuy")} onClose={closeSheet} closeLabel={t("close")}>
        {done ? (
          <>
            <Notice tone="success">{t("nodeSent")}</Notice>
            <List>
              <Row icon="external" title={t("viewOnBscScan")} subtitle={shortAddress(done)} onPress={() => open(bscTx(done))} chevron />
            </List>
            <Button title={t("done")} onPress={closeSheet} />
          </>
        ) : sheet === "claim" ? (
          <>
            <T variant="body" color={colors.textSoft}>{t("nodeFreeBody")}</T>
            {busy ? <T variant="label" color={colors.textSoft} center>{t(busy === "pass" ? "nodeStagePass" : "nodeStageClaim")}</T> : null}
            <ErrorText>{error}</ErrorText>
            <Button title={t("nodeClaimFree")} onPress={() => void claim()} busy={busy !== null} />
          </>
        ) : (
          <>
            {bnbOff ? (
              // The sale cannot price BNB now (its price feed is not usable): USDT only.
              <Notice>{t("nodeBnbUnavailable")}</Notice>
            ) : (
              <Segmented
                label={t("nodePayWith")}
                value={pay}
                onChange={(p) => {
                  setPay(p);
                  setError("");
                }}
                options={[
                  { key: "usdt", label: "USDT", hint: quote ? `${t("balanceShort")} ${formatToken(quote.usdtBalance, 2)}` : undefined },
                  { key: "bnb", label: "BNB", hint: quote ? `${t("balanceShort")} ${formatToken(quote.bnbBalance, 4)}` : undefined },
                ]}
              />
            )}
            {buyable && buyable.max > 1 ? (
              <View style={styles.stepper}>
                <T variant="body" style={{ flex: 1 }}>{t("nodeQuantity")}</T>
                <IconButton icon="minus" label={t("nodeFewer")} onPress={() => setQuantity(clampQuantity(qty - 1, buyable.max))} />
                <T variant="number" style={[tabular, styles.count]} accessibilityRole="text">{String(qty)}</T>
                <IconButton icon="plus" label={t("nodeMore")} onPress={() => setQuantity(clampQuantity(qty + 1, buyable.max))} />
              </View>
            ) : null}
            <List>
              <Row title={t("nodePricePerNode")} value={buyable ? usdtText(buyable.price) : "–"} />
              <Row title={t("nodeYouPay")} value={total(pay)} />
              <Row title={t("networkFee")} value={fee} />
            </List>
            <T variant="small" color={colors.textFaint}>
              {[
                pay === "usdt" ? fill(t("nodeUsdtSteps"), { amount: usdtAmount }) : fill(t("nodeBnbMax"), { amount: quote && quote.bnbWei > 0n ? formatToken(maxWeiFor(quote.bnbWei), 6) : "–" }),
                buyable && buyable.discountBps > 0 ? fill(t("nodeDiscountOne"), { pct: discountText(buyable.discountBps) }) : "",
              ].filter(Boolean).join(" ")}
            </T>
            {busy ? (
              <T variant="label" color={colors.textSoft} center>
                {busy === "approve" ? fill(t("nodeStageApprove"), { amount: usdtAmount }) : t(busy === "pass" ? "nodeStagePass" : qty > 1 ? "nodeStageBuyMany" : "nodeStageBuy")}
              </T>
            ) : null}
            <ErrorText>{error}</ErrorText>
            <Button title={fill(t("nodeBuyFor"), { price: total(pay) })} onPress={() => void buy()} busy={busy !== null} disabled={pay === "bnb" && !(quote && quote.bnbWei > 0n)} />
          </>
        )}
      </Sheet>

      <Sheet visible={sheet === "run"} title={t("nodeRunsTitle")} onClose={closeSheet} closeLabel={t("close")}>
        <Segmented
          label={t("nodeRunsTitle")}
          value={runMode}
          onChange={(m) => {
            setRunMode(m);
            setPicked(null);
            setError("");
          }}
          options={[{ key: "own", label: t("nodeModeOwn") }, { key: "operator", label: t("nodeModeOperator") }]}
        />
        {runMode === "operator" ? <T variant="label" color={colors.textSoft}>{fill(t("nodeRunsOperatorNote"), { pct: feePct })}</T> : null}
        {licences.length > 1 ? (
          <>
            <Segmented
              label={t("nodeApplyTo")}
              value={applyAll ? "all" : "some"}
              onChange={(v) => {
                setApplyAll(v === "all");
                setError("");
              }}
              options={[{ key: "all", label: t("nodeAllNodes") }, { key: "some", label: t("nodeSomeNodes") }]}
            />
            {applyAll ? null : (
              <View style={styles.chips}>
                {[...licences].sort((x, y) => x.tokenId - y.tokenId).map((l) => {
                  const on = chosen.includes(l.tokenId);
                  return (
                    <Button
                      key={l.tokenId}
                      size="sm"
                      kind={on ? "primary" : "secondary"}
                      icon={on ? "check" : undefined}
                      title={`#${l.tokenId}`}
                      onPress={() => setChosen((c) => (c.includes(l.tokenId) ? c.filter((x) => x !== l.tokenId) : [...c, l.tokenId]))}
                    />
                  );
                })}
              </View>
            )}
          </>
        ) : null}
        {runMode === "operator" && operators === null ? (
          <Skeleton height={120} rounded={radius.lg} />
        ) : choices.length === 0 ? (
          <Notice>{t(runMode === "own" ? "nodeNoOwnServer" : "nodeOperatorsEmpty")}</Notice>
        ) : (
          <List>
            {choices.map((c) => {
              const on = (picked ?? "").toLowerCase() === c.server.toLowerCase();
              return (
                <Row
                  key={c.server}
                  title={c.title}
                  subtitle={c.subtitle}
                  right={c.full ? <T variant="label" color={colors.textFaint}>{t("nodeOperatorFull")}</T> : on ? <Icon name="check" size={18} color={colors.primary} strokeWidth={2.2} /> : undefined}
                  onPress={c.full ? undefined : () => setPicked(c.server)}
                />
              );
            })}
          </List>
        )}
        <ErrorText>{sheet === "run" ? error : ""}</ErrorText>
        <Button title={t("nodeRunHere")} busy={busy === "run"} disabled={!picked} onPress={applyRun} />
      </Sheet>

      <Sheet visible={sheet === "revoke"} title={t("nodeRevokeTitle")} onClose={closeSheet} closeLabel={t("close")}>
        <T variant="body" color={colors.textSoft}>{t("nodeRevokeBody")}</T>
        {revoking ? <T variant="mono" selectable color={colors.textSoft}>{revoking}</T> : null}
        <ErrorText>{sheet === "revoke" ? error : ""}</ErrorText>
        <Button kind="danger" title={t("nodeRevokeConfirm")} onPress={() => revoking && void call("/v1/nodes/revoke", { node: revoking }, t("nodeRevoked"))} busy={busy === "server"} />
        <Button kind="secondary" title={t("cancel")} onPress={closeSheet} disabled={busy !== null} />
      </Sheet>
    </>
  );

  // ---------------------------------------------------------------- the page

  const off = loaded.error && (loaded.error as { code?: string }).code === "nodes_off";
  const failed = !a && loaded.error && !off ? t(errorKeyOf(loaded.error)) : "";
  const feedback = (
    <>
      <Notice tone="success">{msg}</Notice>
      {sheet ? null : <ErrorText>{error}</ErrorText>}
    </>
  );
  let body: ReactNode;
  if (off || (a && !a.enabled)) {
    body = <Empty icon="server" text={t("nodeOff")} />;
  } else if (!a) {
    body = failed ? <Empty icon="server" text={failed} /> : <Skeleton height={wide ? 320 : 420} rounded={radius.lg} />;
  } else {
    const owns = licences.length > 0;
    const openSeason = a.seasons.find((x) => x.open && seasonLeft(x) > 0) ?? null;
    // The top card: the account's own figures once it holds a Node, the sale until then.
    const top = owns ? (
      <AccountHero licences={licences} servers={servers} boostBps={a.boostTodayBps} pool={a} now={now} wide={wide} symbol={symbol} />
    ) : (
      <Hero stats={a} sold={statsLoaded.data?.licences ?? null} season={openSeason} wide={wide} symbol={symbol}>
        {offer?.body ?? null}
      </Hero>
    );
    const offerPanel = owns && offer ? <Block title={offer.title} wide={wide}>{offer.body}</Block> : null;
    const seasonsBlock = <SeasonsBlock seasons={a.seasons} now={now} wide={wide} />;
    const operatorsBlock = <OperatorsBlock operators={operators} wide={wide} />;
    body = wide ? (
      <>
        {top}
        <Columns>
          <Col flex={1.75}>
            {onItsWay}
            {yours}
            {runs}
            {serverBlocks}
            {seasonsBlock}
            {operatorsBlock}
          </Col>
          <Col>
            {offerPanel}
            {fees}
            <RunBlock wide />
            <VaultBlock stats={a} wide />
          </Col>
        </Columns>
      </>
    ) : (
      <>
        {top}
        {onItsWay}
        {yours}
        {runs}
        {offerPanel}
        {serverBlocks}
        {fees}
        {seasonsBlock}
        {operatorsBlock}
        <RunBlock wide={false} />
        <VaultBlock stats={a} wide={false} />
      </>
    );
  }

  return (
    <Screen onRefresh={() => Promise.all([loaded.refresh(), statsLoaded.refresh(), operatorList.refresh()])}>
      {/* A tab of its own; opened from another screen, it has the way back. */}
      {from ? <TopBar title={t("nodeTitle")} onBack={back} backLabel={t("back")} /> : <Header title={t("nodeTitle")} />}
      {feedback}
      {body}
      {sheets}
    </Screen>
  );
}

// ------------------------------------------------------------------ pieces

const units = (v: string | null | undefined): bigint => (v && /^\d+$/.test(v) ? BigInt(v) : 0n);

/** A large LONG amount in a few characters: "1.00B", "250.50M", "12.5K". */
function compactLong(wei: bigint): string {
  const n = Number(wei / 10n ** 18n);
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e4) return `${(n / 1e3).toFixed(1)}K`;
  return n.toLocaleString("en-US");
}

/** The top card's two halves side by side in a wide window, one over the other on a phone. */
function HeroCard({ wide, main, side, metrics }: { wide: boolean; main: ReactNode; side: ReactNode; metrics: Metric[] }) {
  return (
    <Card padding={0} style={{ gap: 0 }}>
      <View style={wide ? styles.heroWide : styles.heroPhone}>
        <View style={[{ minWidth: 0, gap: space.md }, wide && { flex: 1 }]}>{main}</View>
        <View style={[styles.heroSide, wide && { width: 360 }]}>{side}</View>
      </View>
      <Metrics bare columns={wide ? 4 : 2} items={metrics} />
    </Card>
  );
}

/** The open season: its price, how much is sold and until when. */
function SaleFigures({ season }: { season: NodeSeason }) {
  const { t } = useApp();
  return (
    <View style={{ gap: space.sm }}>
      <T variant="label" color={colors.textSoft}>{fill(t("nodeSaleOpen"), { n: String(seasonNo(season)) })}</T>
      {percentOff(season) > 0 ? <T variant="bodyStrong" color={colors.primary}>{fill(t("nodeDealOff"), { pct: String(percentOff(season)) })}</T> : null}
      <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6, flexWrap: "wrap" }}>
        <T variant="hero" style={tabular}>{formatToken(season.priceUsd, 2)}</T>
        <T variant="bodyStrong" color={colors.textSoft}>USDT</T>
        {percentOff(season) > 0 && season.fullPriceUsd ? <T variant="body" color={colors.textFaint} style={[tabular, { textDecorationLine: "line-through" }]}>{`${formatToken(season.fullPriceUsd, 2)} USDT`}</T> : null}
        <T variant="label" color={colors.textFaint}>{t("nodePerNode")}</T>
      </View>
      <Progress value={soldShare(season)} />
      <View style={styles.line}>
        <T variant="small" color={colors.textSoft} style={[tabular, { flex: 1 }]}>{fill(t("nodeSoldLine"), { sold: countText(season.sold), cap: countText(season.cap) })}</T>
        <T variant="small" color={colors.textSoft}>{fill(t("nodeUntil"), { date: dateOf(season.end) })}</T>
      </View>
      <SeasonCountdown season={season} />
    </View>
  );
}

/** The page's top card before the account holds a Node: what a Node earns, the sale with its button, the network in four figures. */
function Hero({ stats, sold, season, wide, symbol, title, children }: {
  stats: Pick<NodesStats, "online" | "vault" | "rewardPool" | "rewardsTotal">;
  sold: number | null;
  season: NodeSeason | null;
  wide: boolean;
  symbol: string;
  /** The page has no bar of its own (a visitor): the card carries the title. */
  title?: boolean;
  children: ReactNode;
}) {
  const { t } = useApp();
  const left = stats.rewardPool ? units(stats.rewardPool) - units(stats.rewardsTotal) : null;
  return (
    <HeroCard
      wide={wide}
      main={
        <>
          {title ? <T variant="hero">{t("nodeTitle")}</T> : null}
          <T variant="label" color={colors.textSoft}>{t("nodeEarnsUpTo")}</T>
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
            <T variant="figure" color={colors.primary} style={tabular}>{String(NODE_DAILY_REWARD)}</T>
            <T variant="headline" color={colors.textSoft}>{fill(t("nodeADay"), { symbol })}</T>
          </View>
          <T variant="body" color={colors.textSoft} style={{ maxWidth: 460 }}>{t("nodeRuleServer")}</T>
        </>
      }
      side={
        <>
          {season ? <SaleFigures season={season} /> : null}
          {children}
        </>
      }
      metrics={[
        { label: t("nodeNodesSold"), value: sold === null ? "–" : countText(sold) },
        { label: t("nodeServersOnline"), value: countText(stats.online) },
        { label: t("nodePoolLeft"), value: left === null ? "–" : compactLong(left), unit: symbol },
        { label: t("nodeVaultUsdt"), value: stats.vault ? formatToken(stats.vault.usdt, 2) : "–", unit: "USDT" },
      ]}
    />
  );
}

/** The page's top card once the account holds Nodes: what they earned, today's uptime, and where they run. */
function AccountHero({ licences, servers, boostBps, pool, now, wide, symbol }: {
  licences: NodeLicence[];
  servers: NodeServer[];
  boostBps: number;
  pool: Pick<NodesStats, "rewardPool" | "rewardsTotal">;
  now: number;
  wide: boolean;
  symbol: string;
}) {
  const { t } = useApp();
  const sum = nodeTotals(licences);
  const own = servers.find((n) => n.status === "active") ?? servers[0] ?? null;
  const state = own ? serverState(own, now) : null;
  const operator = licences.find((l) => l.runBy?.mode === "operator")?.runBy ?? null;
  const where =
    state === "online" ? t("nodeOnline")
    : state === "syncing" ? t("nodeSyncing")
    : state === "offline" ? t("nodeOffline")
    : state === "pending" ? t("nodeServerWaiting")
    : operator ? (runByText(operator).vars?.name ?? t("nodeModeOperator"))
    : t("nodeNoServerShort");
  const left = pool.rewardPool ? units(pool.rewardPool) - units(pool.rewardsTotal) : null;
  return (
    <HeroCard
      wide={wide}
      main={
        <>
          <T variant="label" color={colors.textSoft}>{t("nodeHeroLabel")}</T>
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
            <T variant="figure" style={tabular} numberOfLines={1}>{formatToken(sum.total, 2)}</T>
            <T variant="headline" color={colors.textSoft}>{symbol}</T>
          </View>
          <T variant="bodyStrong" color={colors.primary} style={tabular}>{fill(t("nodeHeroToday"), { amount: formatToken(sum.today, 2), symbol })}</T>
          <T variant="small" color={colors.textFaint}>{t("nodeRewardsPaid")}</T>
        </>
      }
      side={
        <>
          <T variant="label" color={colors.textSoft}>{t("nodeUptimeToday")}</T>
          <T variant="hero" style={tabular}>{percentText(sum.uptime)}</T>
          <Progress value={sum.uptime} />
          <T variant="small" color={colors.textFaint}>{t("nodeUptimeRule")}</T>
        </>
      }
      metrics={[
        { label: t("nodeYoursMany"), value: countText(sum.count) },
        { label: t("nodeServerState"), value: where, color: state === "offline" ? colors.danger : colors.text },
        { label: t("nodeBoostToday"), value: boostText(boostBps), color: boostBps > 0 ? colors.primary : colors.text },
        { label: t("nodePoolLeft"), value: left === null ? "–" : compactLong(left), unit: symbol },
      ]}
    />
  );
}

/** A titled surface: a panel with a head in a wide window, a section over a card on a phone. `flush` leaves its padding to the content. */
function Block({ title, wide, flush, children }: { title: string; wide: boolean; flush?: boolean; children: ReactNode }) {
  if (wide) {
    return (
      <Panel title={title}>
        {flush ? children : <View style={{ padding: space.xl, gap: space.lg }}>{children}</View>}
      </Panel>
    );
  }
  return (
    <Section title={title}>
      <Card padding={flush ? 0 : space.lg} style={flush ? { gap: 0 } : { gap: space.md }}>{children}</Card>
    </Section>
  );
}

/** One figure of a block, its label over it. */
function Figure({ label, value, unit }: { label: string; value: string; unit?: string }) {
  return (
    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
      <T variant="label" color={colors.textSoft} numberOfLines={1}>{label}</T>
      <View style={{ flexDirection: "row", alignItems: "baseline", gap: 4 }}>
        <T variant="number" style={[tabular, { flexShrink: 1 }]} numberOfLines={1}>{value}</T>
        {unit ? <T variant="small" color={colors.textSoft}>{unit}</T> : null}
      </View>
    </View>
  );
}

/** The account's Nodes as a table, for a wide window. */
function NodesTable({ licences, links, symbol }: { licences: NodeLicence[]; links: (l: NodeLicence) => { bsc: string | null; longyu: string | null }; symbol: string }) {
  const { t } = useApp();
  return (
    <>
      <View style={styles.tableRow}>
        <T variant="small" color={colors.textFaint} style={{ width: 84 }}>{t("nodeCol")}</T>
        <T variant="small" color={colors.textFaint} style={{ flex: 1 }}>{t("nodeRunsOnCol")}</T>
        <T variant="small" color={colors.textFaint} style={styles.cellNarrow}>{t("nodeUptimeCol")}</T>
        <T variant="small" color={colors.textFaint} style={styles.cellNarrow}>{t("nodeRewardsToday")}</T>
        <T variant="small" color={colors.textFaint} style={styles.cellWide}>{t("nodeRewardsTotal")}</T>
        <View style={styles.cellLinks} />
      </View>
      {licences.map((l) => {
        const by = runByText(l.runBy);
        const at = links(l);
        return (
          <View key={l.tokenId} style={[styles.tableRow, styles.rule]}>
            <View style={{ width: 84 }}>
              <T variant="bodyStrong" style={tabular}>{`#${l.tokenId}`}</T>
              <T variant="small" color={colors.textSoft} numberOfLines={1}>{fill(t(seasonKey(l.season)), { n: String(l.season) })}</T>
            </View>
            <T variant="body" color={l.runBy ? colors.text : colors.textSoft} numberOfLines={1} style={{ flex: 1, minWidth: 0 }}>
              {l.runBy ? (l.runBy.mode === "own" ? t("nodeOwnServerShort") : (by.vars?.name ?? t("nodeModeOperator"))) : t("nodeNotRunning")}
            </T>
            <T variant="body" style={[styles.cellNarrow, tabular]}>{percentText(l.uptimeToday)}</T>
            <T variant="body" color={colors.primary} style={[styles.cellNarrow, tabular]} numberOfLines={1}>{`+${formatToken(l.rewards?.today ?? "0", 1)}`}</T>
            <T variant="bodyStrong" style={[styles.cellWide, tabular]} numberOfLines={1}>{`${formatToken(l.rewards?.total ?? "0", 2)} ${symbol}`}</T>
            <View style={[styles.cellLinks, { flexDirection: "row", justifyContent: "flex-end", gap: space.md }]}>
              {at.bsc ? <TextLink label="BscScan" onPress={() => open(at.bsc)} /> : null}
              {at.longyu ? <TextLink label="LONGYU" onPress={() => open(at.longyu)} /> : null}
            </View>
          </View>
        );
      })}
    </>
  );
}

/** A small link in the brand's blue, inside a table. */
function TextLink({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="link" onPress={onPress} hitSlop={6}>
      <T variant="label" color={colors.primary}>{label}</T>
    </Pressable>
  );
}

/** Every season: its price, how much of it is sold, and when it sells. A table in a wide window. */
function SeasonsBlock({ seasons, now, wide }: { seasons: NodeSeason[]; now: number; wide: boolean }) {
  const { t } = useApp();
  if (seasons.length === 0) return null;
  const sorted = [...seasons].sort((a, b) => a.id - b.id);
  const status = (s: NodeSeason): string => {
    if (seasonLeft(s) === 0) return t("nodeSoldOutShort");
    if (s.open) return fill(t("nodeOnSaleUntil"), { date: dateOf(s.end) });
    return now < s.start ? fill(t("nodeOpensOn"), { date: dateOf(s.start) }) : t("nodeEnded");
  };
  if (wide) {
    return (
      <Block title={t("nodeSeasons")} wide flush>
        <View style={styles.tableRow}>
          <T variant="small" color={colors.textFaint} style={{ flex: 1 }}>{t("nodeSeasonCol")}</T>
          <T variant="small" color={colors.textFaint} style={styles.cellWide}>{t("nodePriceCol")}</T>
          <T variant="small" color={colors.textFaint} style={{ width: 200 }}>{t("nodeSoldCol")}</T>
          <T variant="small" color={colors.textFaint} style={{ width: 170, textAlign: "right" }}>{t("nodeStatusCol")}</T>
        </View>
        {sorted.map((s) => {
          const current = s.open && seasonLeft(s) > 0;
          const tone = current ? colors.text : colors.textSoft;
          return (
            <View key={s.id} style={[styles.tableRow, styles.rule]}>
              <T variant="bodyStrong" color={tone} style={{ flex: 1 }}>{fill(t(seasonKey(seasonNo(s))), { n: String(seasonNo(s)) })}</T>
              <T variant="body" color={tone} style={[styles.cellWide, tabular]}>{usdtText(s.priceUsd)}</T>
              <View style={{ width: 200, gap: 6, paddingRight: space.xl }}>
                <T variant="small" color={colors.textSoft} style={tabular}>{`${countText(s.sold)} / ${countText(s.cap)}`}</T>
                <Progress value={soldShare(s)} />
              </View>
              <T variant="label" color={current ? colors.primary : colors.textSoft} style={{ width: 170, textAlign: "right" }}>{status(s)}</T>
            </View>
          );
        })}
      </Block>
    );
  }
  return (
    <Block title={t("nodeSeasons")} wide={false} flush>
      {sorted.map((s, i) => {
        const when = status(s);
        const current = s.open && seasonLeft(s) > 0;
        return (
          <View key={s.id} style={[styles.pad, { gap: space.sm }, i > 0 && styles.rule]}>
            <View style={styles.line}>
              <T variant="bodyStrong" color={current ? colors.text : colors.textSoft} style={{ flex: 1 }}>{fill(t(seasonKey(seasonNo(s))), { n: String(seasonNo(s)) })}</T>
              <T variant="bodyStrong" color={current ? colors.text : colors.textSoft} style={tabular}>{usdtText(s.priceUsd)}</T>
            </View>
            <Progress value={soldShare(s)} />
            <View style={styles.line}>
              <T variant="small" color={colors.textSoft} style={[tabular, { flex: 1 }]}>{fill(t("nodeSoldOf"), { sold: countText(s.sold), cap: countText(s.cap) })}</T>
              <T variant="small" color={colors.textSoft}>{when}</T>
            </View>
          </View>
        );
      })}
    </Block>
  );
}

/** The Liquidity Vault's balances and the rule that guards it, and the Node reward pool. */
function VaultBlock({ stats, wide }: { stats: Pick<NodesStats, "vault" | "rewardPool" | "rewardsTotal">; wide: boolean }) {
  const { t } = useApp();
  const symbol = useSymbol();
  const v = stats.vault;
  const pool = stats.rewardPool ? fill(t("nodePool"), { pool: formatToken(stats.rewardPool, 0), symbol, paid: formatToken(stats.rewardsTotal ?? "0", 0) }) : "";
  return (
    <Block title={t("nodeVault")} wide={wide} flush>
      <List bare>
        <Row title="USDT" value={v ? usdtText(v.usdt) : "–"} />
        <Row title="BNB" value={v ? `${formatToken(v.bnb, 4)} BNB` : "–"} />
        {v ? <Row icon="external" title={t("viewOnBscScan")} subtitle={shortAddress(v.address)} onPress={() => open(`${walletChains.bsc.explorer}/address/${v.address}`)} chevron /> : null}
      </List>
      <View style={[styles.pad, styles.rule, { gap: space.sm }]}>
        <T variant="small" color={colors.textSoft}>{fill(t("nodeVaultBody"), { symbol })}</T>
        {pool ? <T variant="small" color={colors.textFaint} style={tabular}>{pool}</T> : null}
      </View>
    </Block>
  );
}

/** The community operators, steadiest first. */
function OperatorsBlock({ operators, wide }: { operators: NodeOperator[] | null; wide: boolean }) {
  const { t } = useApp();
  const list = operators ? [...operators].sort((a, b) => b.uptime7d - a.uptime7d || a.hosted - b.hosted) : null;
  return (
    <Block title={t("nodeOperatorsTitle")} wide={wide} flush>
      <View style={styles.pad}>
        <T variant="label" color={colors.textSoft}>{fill(t("nodeOperatorsBody"), { pct: feePct })}</T>
      </View>
      {list === null ? (
        <View style={styles.pad}><Skeleton height={60} /></View>
      ) : list.length === 0 ? (
        <View style={[styles.pad, styles.rule]}><T variant="label" color={colors.textSoft}>{t("nodeOperatorsEmpty")}</T></View>
      ) : (
        <>
          <View style={[styles.tableRow, styles.rule]}>
            <T variant="small" color={colors.textFaint} style={{ flex: 1 }}>{t("nodeOperatorCol")}</T>
            <T variant="small" color={colors.textFaint} style={wide ? styles.cellWide : styles.cellNarrow}>{t("nodeHostedCol")}</T>
            <T variant="small" color={colors.textFaint} style={wide ? styles.cell : styles.cellNarrow}>{t("nodeUptime7dCol")}</T>
          </View>
          {list.map((o) => (
            <View key={o.server} style={[styles.tableRow, styles.rule]}>
              <T variant="bodyStrong" numberOfLines={1} style={{ flex: 1, minWidth: 0 }}>{o.name}</T>
              <T variant="body" style={[wide ? styles.cellWide : styles.cellNarrow, tabular]}>{wide ? `${countText(o.hosted)} / ${countText(o.capacity)}` : countText(o.hosted)}</T>
              <T variant="body" style={[wide ? styles.cell : styles.cellNarrow, tabular]}>{percentText(o.uptime7d)}</T>
            </View>
          ))}
        </>
      )}
    </Block>
  );
}

/** Running a server: what it needs, the install command for Linux or Windows, the wallet, and the guide. */
function RunBlock({ wide }: { wide: boolean }) {
  const { t, me } = useApp();
  const [os, setOs] = useState<"linux" | "windows">(() =>
    Platform.OS === "web" && typeof navigator !== "undefined" && /Win/i.test(navigator.platform) ? "windows" : "linux",
  );
  const [copied, setCopied] = useState<"" | "command" | "wallet">("");
  const command = os === "linux" ? INSTALL_COMMAND : INSTALL_COMMAND_WIN;
  const copy = async (what: "command" | "wallet", text: string) => {
    await Clipboard.setStringAsync(text);
    setCopied(what);
    setTimeout(() => setCopied(""), 1600);
  };
  return (
    <Block title={t("nodeRunTitle")} wide={wide} flush>
      <List bare>
        <Row title={t("nodeSpecCpu")} value={t("nodeSpecCpuValue")} valueColor={colors.textSoft} />
        <Row title={t("nodeSpecRam")} value={t("nodeSpecRamValue")} valueColor={colors.textSoft} />
        <Row title={t("nodeSpecDisk")} value={t("nodeSpecDiskValue")} valueColor={colors.textSoft} />
        <Row title={t("nodeSpecSoftware")} value="Docker" valueColor={colors.textSoft} />
      </List>
      <View style={[styles.pad, styles.rule]}>
        <Segmented
          label={t("nodeRunOs")}
          value={os}
          onChange={(v) => { setOs(v); setCopied(""); }}
          options={[{ key: "linux", label: "Linux" }, { key: "windows", label: "Windows" }]}
        />
        <View style={styles.code}>
          <T variant="mono" selectable style={styles.codeText}>{command}</T>
          <IconButton icon={copied === "command" ? "check" : "copy"} label={copied === "command" ? t("copied") : t("copy")} onPress={() => void copy("command", command)} />
        </View>
        {os === "windows" ? <T variant="small" color={colors.textFaint}>{t("nodeRunWinNote")}</T> : null}
        {me?.wallet ? (
          <View style={{ gap: 4 }}>
            <T variant="label" color={colors.textSoft}>{t("nodeRunWallet")}</T>
            <View style={[styles.code, { alignItems: "center", paddingVertical: space.sm }]}>
              <T variant="mono" selectable numberOfLines={1} style={{ flex: 1, minWidth: 0 }}>{me.wallet}</T>
              <IconButton icon={copied === "wallet" ? "check" : "copy"} label={copied === "wallet" ? t("copied") : t("copy")} onPress={() => void copy("wallet", me.wallet!)} />
            </View>
          </View>
        ) : null}
        <Button size="sm" kind="secondary" icon="external" title={t("nodeGuide")} onPress={() => open(GUIDE_URL)} />
      </View>
    </Block>
  );
}

/** One of the account's Nodes: its number, season and how it runs, its uptime and rewards today, and where to see it. */
function NodeItem({ licence: l, links, symbol, first }: { licence: NodeLicence; links: { bsc: string | null; longyu: string | null }; symbol: string; first?: boolean }) {
  const { t } = useApp();
  const by = runByText(l.runBy);
  const kind = t(l.kind === "free" ? "nodeKindFree" : "nodeKindPaid");
  const amount = (v: string) => `${formatToken(v, 2)} ${symbol}`;
  return (
    <View style={[styles.pad, !first && styles.rule, { gap: space.sm }]}>
      <View style={styles.line}>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <T variant="headline" style={tabular}>{fill(t("nodeNumber"), { n: String(l.tokenId) })}</T>
          <T variant="small" color={colors.textSoft} numberOfLines={2}>{[fill(t(seasonKey(l.season)), { n: String(l.season) }), kind, fill(t(by.key), by.vars ?? {})].join(" · ")}</T>
        </View>
        <View style={{ alignItems: "flex-end", gap: 2 }}>
          <T variant="small" color={colors.textSoft}>{t("nodeUptimeToday")}</T>
          <T variant="bodyStrong" style={tabular}>{percentText(l.uptimeToday)}</T>
        </View>
      </View>
      <Progress value={l.uptimeToday} />
      <T variant="small" color={colors.textSoft} style={tabular}>{`${fill(t("nodeTodayAmount"), { amount: amount(l.rewards?.today ?? "0") })} · ${fill(t("nodeSoFarAmount"), { amount: amount(l.rewards?.total ?? "0") })}`}</T>
      <View style={styles.links}>
        {links.bsc ? <Button size="sm" kind="ghost" icon="external" title={t("viewOnBscScan")} onPress={() => open(links.bsc)} /> : null}
        {links.longyu ? <Button size="sm" kind="ghost" icon="external" title={t("viewOnLongyuScan")} onPress={() => open(links.longyu)} /> : <T variant="small" color={colors.textFaint}>{t("nodeMirrorSoon")}</T>}
      </View>
    </View>
  );
}

/** A command on one line in a code box, with its copy button. */
function CommandLine({ label, command }: { label: string; command: string }) {
  const { t } = useApp();
  const [copied, setCopied] = useState(false);
  return (
    <View style={{ gap: 4 }}>
      <T variant="small" color={colors.textSoft}>{label}</T>
      <View style={styles.code}>
        <T variant="mono" selectable style={styles.codeText}>{command}</T>
        <IconButton
          icon={copied ? "check" : "copy"}
          label={copied ? t("copied") : t("copy")}
          onPress={() => void Clipboard.setStringAsync(command).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1600); })}
        />
      </View>
    </View>
  );
}

/** What to paste on a server that stopped reporting or runs old node software: one command updates it for good. */
function FixServer({ offline }: { offline: boolean }) {
  const { t } = useApp();
  return (
    <View style={[styles.pad, styles.rule, offline ? styles.fixOffline : styles.fix]}>
      <T variant="bodyStrong" color={offline ? colors.danger : colors.text}>{t(offline ? "nodeFixOffline" : "nodeFixUpdate")}</T>
      <T variant="label" color={colors.textSoft}>{t("nodeFixBody")}</T>
      <CommandLine label="Linux" command={INSTALL_COMMAND} />
      <CommandLine label="Windows" command={INSTALL_COMMAND_WIN} />
    </View>
  );
}

function ServerBlock({ node, now, wide, busy, onApprove, onRevoke, onHosting }: {
  node: NodeServer;
  now: number;
  wide: boolean;
  busy: boolean;
  onApprove: () => void;
  onRevoke: () => void;
  /** Turns hosting other owners' Nodes on (with its public name) or off; true when it worked. */
  onHosting: (on: boolean, name?: string) => Promise<boolean>;
}) {
  const { t } = useApp();
  // Turning hosting on asks for the public name first.
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState(node.hostingName ?? "");
  const [nameError, setNameError] = useState("");
  const state = serverState(node, now);
  if (state === "pending") {
    return (
      <Block title={t("nodeServerWaiting")} wide={wide}>
        <T variant="body" color={colors.textSoft}>{t("nodeServerWaitingBody")}</T>
        <View style={{ gap: 2 }}>
          <T variant="small" color={colors.textSoft}>{t("nodeServerAddress")}</T>
          <T variant="mono" selectable>{node.address}</T>
          {node.version ? <T variant="small" color={colors.textFaint}>{`${t("nodeVersion")} ${node.version}`}</T> : null}
        </View>
        <Button title={t("nodeApprove")} onPress={onApprove} busy={busy} />
      </Block>
    );
  }
  const ago = node.lastProofAt === null ? null : agoText(now, node.lastProofAt);
  const last = node.lastProofAt === null ? t("nodeNotYet") : ago === null ? t("nodeJustNow") : fill(t("nodeAgo"), { time: ago });
  const online = state === "online";
  const hosting = Boolean(node.hosting);
  const start = async () => {
    const clean = hostingName(name);
    if (!clean) return setNameError(t("nodeHostingNameBad"));
    setNameError("");
    if (await onHosting(true, clean)) setNaming(false);
  };
  return (
    <Block title={t("nodeServer")} wide={wide} flush>
      <View style={styles.pad}>
        <View style={styles.line}>
          {/* The state in words, nothing more: no coloured badge or light. */}
          <T variant="title" color={online ? colors.text : colors.textSoft}>{t(online ? "nodeOnline" : state === "syncing" ? "nodeSyncing" : "nodeOffline")}</T>
          <View style={{ flex: 1 }} />
          <Button size="sm" kind="ghost" title={t("nodeRevoke")} onPress={onRevoke} />
        </View>
        <View style={{ gap: space.sm }}>
          <View style={styles.line}>
            <T variant="label" color={colors.textSoft} style={{ flex: 1 }}>{t("nodeUptimeToday")}</T>
            <T variant="bodyStrong" style={tabular}>{percentText(node.uptimeToday)}</T>
          </View>
          <Progress value={node.uptimeToday} />
          <T variant="small" color={colors.textFaint}>{t("nodeUptimeRule")}</T>
        </View>
      </View>
      {state === "offline" || agentOutdated(node.version) ? <FixServer offline={state === "offline"} /> : null}
      <List bare>
        <Row title={t("nodeRunningFor")} value={agoText(now, node.firstSeen) ?? "< 1m"} valueColor={colors.textSoft} />
        <Row title={t("nodeLastProof")} value={last} valueColor={colors.textSoft} />
        <Row title={t("nodeServerAddress")} right={<T variant="mono" color={colors.textSoft}>{shortAddress(node.address)}</T>} />
        {node.version ? <Row title={t("nodeVersion")} value={node.version} valueColor={colors.textSoft} /> : null}
        <Row
          title={t("nodeHosting")}
          right={
            <Switch
              value={hosting || naming}
              onValueChange={(v) => {
                if (v && !hosting) return setNaming(true);
                if (!v && naming && !hosting) return setNaming(false);
                void onHosting(false);
              }}
              disabled={busy}
              accessibilityLabel={t("nodeHosting")}
              trackColor={{ false: colors.lineStrong, true: colors.primary }}
              thumbColor={colors.surface}
              ios_backgroundColor={colors.lineStrong}
              // A browser draws the thumb of a switch that is on in its own colour unless told: it stays white.
              {...({ activeThumbColor: colors.surface } as object)}
            />
          }
        />
        {hosting ? <Row title={t("nodeHostingName")} value={node.hostingName ?? "–"} valueColor={colors.textSoft} /> : null}
        {hosting ? <Row title={t("nodeHostedLabel")} value={fill(t("nodeHostedOf"), { hosted: countText(node.hosted ?? 0), capacity: countText(node.capacity ?? 0) })} valueColor={colors.textSoft} /> : null}
        {hosting ? <Row title={t(node.listed ? "nodeListed" : "nodeNotListed")} /> : null}
      </List>
      {naming && !hosting ? (
        <View style={[styles.pad, styles.rule]}>
          <T variant="label" color={colors.textSoft}>{fill(t("nodeHostingBody"), { pct: feePct })}</T>
          <Input value={name} onChangeText={(v) => { setName(v); setNameError(""); }} placeholder={t("nodeHostingPlaceholder")} maxLength={32} autoCorrect={false} accessibilityLabel={t("nodeHostingName")} />
          <ErrorText>{nameError}</ErrorText>
          <Button title={t("nodeHostingStart")} onPress={() => void start()} busy={busy} disabled={name.trim().length < 3} />
        </View>
      ) : null}
    </Block>
  );
}

const styles = StyleSheet.create({
  line: { flexDirection: "row", alignItems: "center", gap: space.md },
  pad: { padding: space.lg, gap: space.md },
  rule: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.lineStrong },
  links: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm, marginLeft: -space.sm },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  stepper: { flexDirection: "row", alignItems: "center", gap: space.md },
  count: { minWidth: 36, textAlign: "center" },
  tableRow: { flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: space.xl, paddingVertical: 14 },
  cellWide: { width: 110, textAlign: "right" },
  cell: { width: 84, textAlign: "right" },
  cellLinks: { width: 124 },
  cellNarrow: { width: 64, textAlign: "right" },
  fix: { backgroundColor: tones.primary.bg },
  fixOffline: { backgroundColor: tones.danger.bg },
  // A command has long words (the repository's address): it breaks anywhere rather than widen the page.
  codeText: { flex: 1, minWidth: 0, lineHeight: 20, ...({ wordBreak: "break-all" } as object) },
  heroWide: { flexDirection: "row", alignItems: "center", gap: 48, paddingHorizontal: 40, paddingVertical: 36 },
  heroPhone: { gap: space.xl, padding: space.xl },
  heroSide: { gap: space.md, padding: space.xl, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.bg },
  code: { flexDirection: "row", borderRadius: radius.md, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.surfaceHigh, paddingHorizontal: space.md, paddingVertical: space.md },
});
