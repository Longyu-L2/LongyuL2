/**
 * The wallet: mined LONG and its claim, and, when this device keeps the linked wallet's key, the
 * wallet itself: its assets on LONGYU and on BNB Smart Chain, and a toolbar to receive, send and
 * bridge. A bridge to LONGYU lands in minutes; one to BNB Smart Chain lands about an hour and a half
 * later, finished by LONGYU for the bridge fee, and a row here shows it on its way. Without the key
 * here the screen is the rewards and the claim only.
 */
import { useCallback, useState } from "react";
import { Linking, Pressable, StyleSheet, View, useWindowDimensions } from "react-native";
import * as Clipboard from "expo-clipboard";
import { router, useFocusEffect } from "expo-router";
import { api, loadWallet, previewOpen, recall, sentBridge, sentSend, sentWithdraw, walletBalances, walletChains, walletTokenBalance } from "@/lib/core";
import { useApp, useSymbol } from "@/lib/app-state";
import { errorKeyOf } from "@/lib/errors";
import type { ChainKey, SentTx } from "@/lib/wallet-tx";
import { followClaim, useResource } from "@/lib/resources";
import { openClaim, type Claim } from "@/lib/rewards";
import { isWalletOf } from "@/lib/wallet-base";
import { fill, formatToken, shortAddress } from "@/lib/format";
import { colors, radius, space, tabular } from "@/design/tokens";
import { useRoomy, useWide } from "@/design/layout";
import { success } from "@/design/haptics";
import { Button, Card, Col, Columns, Empty, ErrorText, Header, List, Notice, Panel, Row, Screen, Section, Skeleton, T } from "@/components/ui";
import { Bridge, finishUrl, type BridgeDirection } from "@/components/Bridge";
import { Deposit } from "@/components/Deposit";
import { Icon, type IconName } from "@/components/Icon";
import { LiveAmount, LiveFigure, RewardBar, TgeLock, UnlockNote, partColor } from "@/components/Rewards";
import { SendBnb, type SendStart } from "@/components/SendBnb";
import { Sheet } from "@/components/Sheet";

interface Rewards {
  address: string;
  claimable: string;
  claims: Claim[];
  /** Restricted for bad behaviour: nothing can be claimed. Absent from an older API. */
  restricted?: boolean;
}

type WalletSheet = "receive" | "move" | "send";

/** A withdrawal lands on BSC about this long after it landed on LONGYU: a state root within 15 minutes, then the hour's wait. */
const ARRIVES_MS = 90 * 60_000;
/** How long the wallet shows a withdrawal on its way to BSC. */
const SHOWN_MS = 3 * 60 * 60_000;

/** The design preview may open a sheet at once (src/preview/core.ts); a real build never does. */
const PREVIEW_SEND: SendStart = { chain: "longyu", to: "0x8C0a6E6827BA2bd65D35366ee734cD69f02bF463", amount: "0.02", confirm: true };
const firstSheet = (): WalletSheet | null =>
  previewOpen === "send-confirm" ? "send" : previewOpen === "move-out" ? "move" : previewOpen === "receive" || previewOpen === "move" ? previewOpen : null;

export default function WalletScreen() {
  const { t, network, me } = useApp();
  const symbol = useSymbol();
  const wide = useWide();
  const roomy = useRoomy();
  // A phone's three reward figures share the card's width (a column at most 560 wide, 20 a side, 12 a cell side).
  const cell = (Math.min(useWindowDimensions().width, 560) - 42) / 3 - 24;
  const rewards = useResource<Rewards>("/v1/rewards");
  const r = rewards.data;
  const address = me?.wallet ?? r?.address ?? null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // The claim this screen asked for, until the next one: how it ended is said under the button.
  const [asked, setAsked] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // Whether this device holds the key of the linked wallet. A browser may mine for a wallet whose key is
  // kept elsewhere, and a wallet replaced on another device leaves only the old one's key here.
  const [keyHere, setKeyHere] = useState(false);
  // Whether the device has been asked yet: until then neither the export nor the "elsewhere" row shows.
  const [keyKnown, setKeyKnown] = useState(false);
  // Until the person says the key is saved somewhere else, its row carries a warning.
  const [backedUp, setBackedUp] = useState(true);
  // The wallet itself: shown only for the linked wallet, when its key is here.
  const full = keyHere && Boolean(me?.wallet);
  const [bnb, setBnb] = useState<Record<ChainKey, bigint | null>>({ bsc: null, longyu: null });
  const [long, setLong] = useState<bigint | null>(null);
  const [sheet, setSheet] = useState<WalletSheet | null>(firstSheet);
  const [bridgeDir, setBridgeDir] = useState<BridgeDirection>(previewOpen === "move-out" ? "withdraw" : "deposit");
  // A move to LONGYU, a withdrawal to BSC (on its way, or landed and still to finish), and a send.
  const [moving, setMoving] = useState<SentTx | null>(null);
  const [withdrawing, setWithdrawing] = useState<SentTx | null>(null);
  const [sending, setSending] = useState<SentTx | null>(null);

  useFocusEffect(useCallback(() => {
    if (!me) return;
    void loadWallet(me).then((w) => setKeyHere(w !== null && isWalletOf(me, w.address)), () => setKeyHere(false)).finally(() => setKeyKnown(true));
    if (me.wallet) void recall(`backup.${me.wallet.toLowerCase()}`).then((v) => setBackedUp(v === "1"));
  }, [me]));

  const tokenAddress = network?.rewardToken?.address ?? null;
  const readChains = useCallback(() => {
    if (!full || !me?.wallet) return;
    void walletBalances(me.wallet).then(setBnb, () => undefined);
    if (tokenAddress) void walletTokenBalance(tokenAddress, me.wallet).then(setLong, () => setLong(null));
    void sentBridge(me).then((m) => setMoving(m?.state === "pending" ? m : null), () => undefined);
    void sentWithdraw(me).then(
      (m) => setWithdrawing(m && (m.state === "pending" || (m.state === "success" && Date.now() - m.at < SHOWN_MS)) ? m : null),
      () => undefined,
    );
    void Promise.all([sentSend(me, "longyu"), sentSend(me, "bsc")]).then(
      ([a, b]) => setSending(a?.state === "pending" ? a : b?.state === "pending" ? b : null),
      () => undefined,
    );
  }, [full, me, tokenAddress]);
  useFocusEffect(useCallback(() => readChains(), [readChains]));

  const claim = async () => {
    setBusy(true);
    setError("");
    setAsked(null);
    try {
      const { claimId } = await api<{ claimId: string }>("POST", "/v1/rewards/claim");
      success();
      setAsked(claimId);
      await followClaim();
    } catch (e) {
      setError(t(errorKeyOf(e)));
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (!address) return;
    await Clipboard.setStringAsync(address);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  const explorer = (path: string) => network && Linking.openURL(`${network.explorerUrl}/${path}`);
  const claimTitle = (s: Claim["status"]) =>
    ({ queued: t("claimStatusQueued"), sent: t("claimStatusSent"), confirmed: t("claimStatusConfirmed"), skipped: t("claimStatusSkipped"), failed: t("claimStatusFailed") })[s];
  const date = (s: string, year?: boolean) => new Date(Number(s) * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric", ...(year ? { year: "numeric" } : null) });
  // A claim on its way holds the button until it has landed: the rewards are read again by themselves.
  const claiming = openClaim(r?.claims) !== null;
  const msg = claiming ? t("claimQueued") : "";
  const failed = asked !== null && r?.claims.find((c) => c.id === asked)?.status === "failed";
  const shown = error || (failed ? t("claimStatusFailed") : !r && rewards.error ? t(errorKeyOf(rewards.error)) : "");
  // A restricted account may press it: the API says why nothing can be claimed.
  const canClaim = Boolean(r && (r.claimable !== "0" || r.restricted));
  // Claims are listed here; everything else the account did is on the activity screen.
  const allActivity = <Button size="sm" kind="ghost" title={t("viewAll")} onPress={() => router.push({ pathname: "/activity", params: { from: "wallet" } })} />;

  const refresh = async () => {
    readChains();
    await rewards.refresh();
  };
  const openSheet = (s: WalletSheet, dir: BridgeDirection = "deposit") => {
    setBridgeDir(dir);
    setSheet(s);
    readChains();
  };
  const closeSheet = () => {
    setSheet(null);
    readChains();
  };
  const openTx = (tx: SentTx) => void Linking.openURL(`${walletChains[tx.chain].explorer}/tx/${tx.hash}`);
  const bnbOf = (c: ChainKey) => (bnb[c] === null ? "–" : formatToken(bnb[c]!, 6));
  const arrivesAt = (tx: SentTx) => tx.at + ARRIVES_MS;

  // ----------------------------------------------------------- the wallet's parts

  const assets = [
    <Asset key="long" symbol={symbol} network={t("chainLongyu")} amount={long === null ? "–" : formatToken(long, 4)} note={t("longLockedNote")} />,
    <Asset key="bnb-l2" symbol="BNB" network={t("chainLongyu")} amount={bnbOf("longyu")} />,
    <Asset key="bnb-bsc" symbol="BNB" network={t("chainBsc")} amount={bnbOf("bsc")} />,
    moving ? <Row key="moving" icon="move" title={t("movePending")} subtitle={t("inFewMinutes")} onPress={() => openTx(moving)} chevron /> : null,
    withdrawing?.state === "pending" ? (
      <Row key="withdrawing" icon="move" title={t("withdrawPending")} subtitle={shortAddress(withdrawing.hash)} onPress={() => openTx(withdrawing)} chevron />
    ) : null,
    withdrawing?.state === "success" ? (
      <Row
        key="arriving"
        icon="move"
        title={t("withdrawOnWay")}
        subtitle={Date.now() < arrivesAt(withdrawing)
          ? fill(t("arrivesAround"), { time: new Date(arrivesAt(withdrawing)).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) })
          : t("arrivingSoon")}
        onPress={() => void Linking.openURL(finishUrl(withdrawing.hash))}
        chevron
      />
    ) : null,
    sending ? <Row key="sending" icon="send" title={t("sendPending")} subtitle={shortAddress(sending.hash)} onPress={() => openTx(sending)} chevron /> : null,
  ];
  const toolbar = (
    <Toolbar
      items={[
        { icon: "receive", label: t("receive"), onPress: () => openSheet("receive") },
        { icon: "send", label: t("send"), onPress: () => openSheet("send") },
        ...(walletChains.bridge ? [{ icon: "swap" as const, label: t("bridgeShort"), onPress: () => openSheet("move") }] : []),
      ]}
    />
  );
  const keyRow = keyHere ? (
    <Row
      key="key"
      icon="key"
      title={t("exportKey")}
      subtitle={t("exportKeyHint")}
      right={backedUp ? undefined : (
        <View accessible accessibilityLabel={t("notBackedUp")}>
          <Icon name="alert" size={18} color={colors.warning} strokeWidth={2} />
        </View>
      )}
      onPress={() => router.push("/export-key")}
      chevron
    />
  ) : keyKnown && me?.wallet ? (
    // The key of this wallet is not in this browser or phone: say where it is, rather than leave the option missing.
    <Row key="key" icon="key" title={t("keyElsewhere")} subtitle={t("keyElsewhereHint")} />
  ) : null;
  const links = [
    address && network ? <Row key="explorer" icon="external" title={t("viewOnExplorer")} onPress={() => void explorer(`address/${address}`)} chevron /> : null,
    full && address ? <Row key="bscscan" icon="external" title={t("viewOnBscScan")} onPress={() => void Linking.openURL(`${walletChains.bsc.explorer}/address/${address}`)} chevron /> : null,
    keyRow,
  ];
  const parts = ([["claimable", t("available")], ["pending", t("pending")], ["claimed", t("claimed")]] as const).map(([key, label], i) => (
    <View key={key} style={[wide ? styles.partWide : styles.part, i > 0 && styles.partLeft]}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: partColor[key] }} />
        <T variant={wide ? "label" : "small"} color={colors.textSoft} numberOfLines={1}>{label}</T>
      </View>
      <LiveAmount part={key} variant={wide ? "number" : "bodyStrong"} room={wide ? undefined : cell} />
    </View>
  ));
  const sheets = full && me?.wallet ? (
    <>
      <Sheet visible={sheet === "receive"} title={t("receive")} onClose={closeSheet} closeLabel={t("close")}>
        <Deposit
          address={me.wallet}
          way={previewOpen === "receive-longyu" ? "longyu" : "bsc"}
          onMove={walletChains.bridge ? () => openSheet("move") : undefined}
          onBackup={() => {
            setSheet(null);
            router.push("/export-key");
          }}
        />
      </Sheet>
      <Sheet visible={sheet === "move"} title={t("bridgeShort")} onClose={closeSheet} closeLabel={t("close")}>
        <Bridge initialDirection={bridgeDir} balances={bnb} onDone={closeSheet} onSent={() => readChains()} />
      </Sheet>
      <Sheet visible={sheet === "send"} title={t("sendBnb")} onClose={closeSheet} closeLabel={t("close")}>
        <SendBnb balances={bnb} start={previewOpen === "send-confirm" ? PREVIEW_SEND : undefined} onDone={closeSheet} onSent={() => readChains()} />
      </Sheet>
    </>
  ) : null;

  if (wide) {
    const balance = (
      <Card padding={0} style={{ gap: 0 }}>
        <View style={{ gap: space.xl, paddingHorizontal: space.xxl, paddingTop: space.xxl, paddingBottom: 28 }}>
          <View style={{ gap: 2 }}>
            <T variant="label" color={colors.textSoft}>{t("miningRewards")}</T>
            <LiveFigure part="earned" unit={symbol} size="figure" />
            <TgeLock />
          </View>
          <RewardBar />
        </View>
        <View style={[styles.rule, { flexDirection: "row" }]}>{parts}</View>
        <View style={[styles.rule, styles.claimWide]}>
          <View style={{ flex: 1, minWidth: 0 }}>
            {msg ? <Notice tone="success">{msg}</Notice> : shown ? <ErrorText>{shown}</ErrorText> : <UnlockNote center={false} />}
          </View>
          <Button title={t("claim")} onPress={() => void claim()} busy={busy || claiming} disabled={!canClaim} />
        </View>
      </Card>
    );
    const activity = (
      <Panel title={t("activity")} action={allActivity}>
        {!r && !rewards.error ? (
          <View style={{ padding: space.xl, gap: space.md }}>
            <Skeleton height={18} />
            <Skeleton height={18} width="70%" />
          </View>
        ) : !r || r.claims.length === 0 ? (
          <View style={styles.none}>
            <Icon name="activity" size={22} color={colors.textFaint} strokeWidth={1.6} />
            <T variant="label" color={colors.textSoft} center>{t("noActivity")}</T>
          </View>
        ) : (
          <>
            <View style={[styles.line, { minHeight: 38 }]}>
              <T variant="small" color={colors.textFaint} style={styles.status}>{t("status")}</T>
              <T variant="small" color={colors.textFaint} style={styles.tx}>{t("transaction")}</T>
              <T variant="small" color={colors.textFaint} style={styles.date}>{t("date")}</T>
              <View style={{ width: 16 }} />
            </View>
            {r.claims.map((c) => {
              const open = c.tx_hash && network ? () => void explorer(`tx/${c.tx_hash}`) : undefined;
              return (
                <Pressable
                  key={c.id}
                  accessibilityRole={open ? "link" : undefined}
                  disabled={!open}
                  onPress={open}
                  style={(s) => [styles.line, styles.entry, open && (s as { hovered?: boolean }).hovered ? { backgroundColor: "rgba(10, 31, 61, 0.03)" } : null]}
                >
                  <T variant="bodyStrong" color={c.status === "failed" ? colors.danger : colors.text} style={styles.status} numberOfLines={1}>{claimTitle(c.status)}</T>
                  <T variant="mono" color={colors.textSoft} style={styles.tx} numberOfLines={1}>{c.tx_hash ? shortAddress(c.tx_hash) : "–"}</T>
                  <T variant="label" color={colors.textSoft} style={styles.date} numberOfLines={1}>{date(c.created_at, true)}</T>
                  <View style={{ width: 16 }}>{open ? <Icon name="external" size={15} color={colors.textFaint} /> : null}</View>
                </Pressable>
              );
            })}
          </>
        )}
      </Panel>
    );
    // The address is set in two even lines, so it never breaks a few characters from its end.
    const where = (
      <Panel
        title={t("address")}
        action={address ? <Button size="sm" kind="ghost" icon={copied ? "check" : "copy"} title={copied ? t("copied") : t("copy")} onPress={() => void copy()} /> : undefined}
      >
        <View style={{ padding: space.xl }}>
          {address ? (
            <View accessible accessibilityLabel={address}>
              <T variant="mono" color={colors.text} selectable style={{ lineHeight: 22 }}>{address.slice(0, 21)}</T>
              <T variant="mono" color={colors.text} selectable style={{ lineHeight: 22 }}>{address.slice(21)}</T>
            </View>
          ) : <Skeleton height={44} />}
        </View>
        <List bare>{links}</List>
      </Panel>
    );
    const wallet = full ? (
      <Panel title={t("inYourWallet")}>
        <List flush>{assets}</List>
        {toolbar}
      </Panel>
    ) : null;

    return (
      <Screen onRefresh={refresh}>
        <Header title={t("tabWallet")} />

        {roomy ? (
          <Columns>
            <Col flex={1.75}>
              {balance}
              {wallet}
              {activity}
            </Col>
            <Col>{where}</Col>
          </Columns>
        ) : (
          <>
            {balance}
            <Columns>
              <Col flex={1.35}>
                {wallet}
                {activity}
              </Col>
              <Col>{where}</Col>
            </Columns>
          </>
        )}
        {sheets}
      </Screen>
    );
  }

  return (
    <Screen onRefresh={refresh}>
      <Header
        title={t("tabWallet")}
        right={address ? (
          <Pressable accessibilityRole="button" accessibilityLabel={t("copy")} onPress={() => void copy()} style={styles.chip}>
            <T variant="mono" color={colors.textSoft} style={{ fontSize: 12 }}>{copied ? t("copied") : shortAddress(address)}</T>
            <Icon name={copied ? "check" : "copy"} size={13} color={copied ? colors.positive : colors.textSoft} />
          </Pressable>
        ) : null}
      />

      <Card padding={0} style={{ gap: 0 }}>
        <View style={{ padding: space.xl, gap: space.lg }}>
          <View style={{ gap: 2 }}>
            <T variant="label" color={colors.textSoft}>{t("miningRewards")}</T>
            <LiveFigure part="earned" unit={symbol} />
            <TgeLock />
          </View>
          <RewardBar />
        </View>
        <View style={[styles.rule, { flexDirection: "row" }]}>{parts}</View>
        <View style={[styles.rule, { padding: space.lg, gap: space.md }]}>
          <Button title={t("claim")} onPress={() => void claim()} busy={busy || claiming} disabled={!canClaim} />
          <Notice tone="success">{msg}</Notice>
          <ErrorText>{msg ? "" : shown}</ErrorText>
          {!msg && !shown ? <UnlockNote /> : null}
        </View>
      </Card>

      {full ? (
        <Section title={t("inYourWallet")}>
          <Card padding={0} style={{ gap: 0 }}>
            <List flush>{assets}</List>
            {toolbar}
          </Card>
        </Section>
      ) : null}

      <Section title={t("activity")} action={allActivity}>
        {!r ? (
          rewards.error ? <Empty icon="activity" text={t("noActivity")} /> : <Skeleton height={150} rounded={radius.lg} />
        ) : r.claims.length === 0 ? (
          <Empty icon="activity" text={t("noActivity")} />
        ) : (
          <List>
            {r.claims.map((c) => (
              <Row
                key={c.id}
                title={claimTitle(c.status)}
                subtitle={c.tx_hash ? shortAddress(c.tx_hash) : undefined}
                right={<T variant="label" color={colors.textSoft}>{date(c.created_at)}</T>}
                onPress={c.tx_hash && network ? () => void explorer(`tx/${c.tx_hash}`) : undefined}
                chevron={Boolean(c.tx_hash && network)}
                danger={c.status === "failed"}
              />
            ))}
          </List>
        )}
      </Section>

      <List>{links}</List>
      {sheets}
    </Screen>
  );
}

/** One asset the wallet holds: its symbol and chain, the amount, and a note when it has one. */
function Asset({ symbol, network, amount, note }: { symbol: string; network: string; amount: string; note?: string }) {
  return (
    <View style={styles.asset} accessible accessibilityLabel={`${symbol}, ${network}, ${amount}${note ? `. ${note}` : ""}`}>
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6 }}>
          <T variant="bodyStrong">{symbol}</T>
          <T variant="small" color={colors.textSoft} numberOfLines={1} style={{ flexShrink: 1 }}>{network}</T>
        </View>
        {note ? <T variant="small" color={colors.textFaint}>{note}</T> : null}
      </View>
      <T variant="bodyStrong" style={[tabular, { textAlign: "right" }]} numberOfLines={1}>{amount}</T>
    </View>
  );
}

/** The wallet's actions across the foot of its card, split by hairlines. */
function Toolbar({ items }: { items: { icon: IconName; label: string; onPress: () => void }[] }) {
  return (
    <View style={styles.toolbar}>
      {items.map((it, i) => (
        <Pressable
          key={it.label}
          accessibilityRole="button"
          accessibilityLabel={it.label}
          onPress={it.onPress}
          style={(s) => [styles.tool, i > 0 && styles.partLeft, (s.pressed || (s as { hovered?: boolean }).hovered) && { backgroundColor: "rgba(11, 111, 219, 0.06)" }]}
        >
          <Icon name={it.icon} size={20} color={colors.primary} strokeWidth={2} />
          <T variant="label" color={colors.text} numberOfLines={1}>{it.label}</T>
        </Pressable>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  rule: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.lineStrong },
  part: { flex: 1, minWidth: 0, gap: 4, paddingHorizontal: space.md, paddingVertical: space.md },
  partWide: { flex: 1, minWidth: 0, gap: 6, paddingHorizontal: space.xxl, paddingVertical: space.lg },
  partLeft: { borderLeftWidth: StyleSheet.hairlineWidth, borderLeftColor: colors.lineStrong },
  claimWide: { flexDirection: "row", alignItems: "center", gap: space.lg, paddingHorizontal: space.xxl, paddingVertical: space.lg },
  none: { alignItems: "center", justifyContent: "center", gap: space.sm, paddingVertical: space.xxxl, paddingHorizontal: space.xl },
  line: { flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: space.xl },
  entry: { minHeight: 52, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.lineStrong },
  status: { flex: 1, minWidth: 0 },
  tx: { flex: 1, minWidth: 0 },
  date: { width: 104, textAlign: "right" },
  chip: { flexDirection: "row", alignItems: "center", gap: 6, backgroundColor: colors.surfaceHigh, borderRadius: radius.pill, paddingHorizontal: 12, paddingVertical: 7 },
  asset: { flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: space.lg, paddingVertical: space.md, minHeight: 56 },
  toolbar: { flexDirection: "row", borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.lineStrong },
  tool: { flex: 1, minWidth: 0, alignItems: "center", justifyContent: "center", gap: 6, paddingVertical: space.md, minHeight: 66 },
});
