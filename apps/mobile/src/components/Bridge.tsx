/**
 * Moving BNB between BNB Smart Chain and LONGYU, as one swap-style form: what leaves and from where,
 * a button that switches the direction, what arrives and where, the fee and the time, one button.
 * To LONGYU it lands in a few minutes. To BNB Smart Chain it pays a small bridge fee on LONGYU and
 * LONGYU finishes it on BSC (jobs/withdrawals.ts in the API): it lands about an hour and a half later,
 * with nothing more to do. Only the latest quote is shown: an answer that comes back after
 * the direction or the amount changed is dropped.
 */
import { useEffect, useRef, useState } from "react";
import { Linking, Pressable, StyleSheet, View } from "react-native";
import { bridgeToLongyu, quoteBridge, quoteWithdraw, walletChains, withdrawToL1 } from "@/lib/core";
import { useApp } from "@/lib/app-state";
import { errorKeyOf } from "@/lib/errors";
import { fill, formatToken, shortAddress } from "@/lib/format";
import { bnbText, MAX_BRIDGE, parseBnb } from "@/lib/wallet-base";
import type { ChainKey, SendQuote } from "@/lib/wallet-tx";
import { colors, space, tabular } from "@/design/tokens";
import { success } from "@/design/haptics";
import { AmountBox } from "./AmountBox";
import { Icon } from "./Icon";
import { Button, ErrorText, List, Notice, Row, T } from "./ui";

export type BridgeDirection = "deposit" | "withdraw";

/** Where a withdrawal from LONGYU can be followed until it lands on BSC. */
export const finishUrl = (hash: string) => `${walletChains.bridgePage}?withdrawal=${hash}`;

export function Bridge({ initialDirection = "deposit", balances, onDone, onSent }: {
  initialDirection?: BridgeDirection;
  /** The wallet's BNB as last read, shown until the quote has its own. */
  balances?: Record<ChainKey, bigint | null>;
  onDone: () => void;
  onSent?: (hash: string) => void;
}) {
  const { t, me } = useApp();
  const [direction, setDirection] = useState<BridgeDirection>(initialDirection);
  const [text, setText] = useState("");
  const [quote, setQuote] = useState<SendQuote | null>(null);
  const [sent, setSent] = useState<{ hash: string; amount: bigint } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const typed = useRef("");
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (debounce.current) clearTimeout(debounce.current);
  }, []);

  const deposit = direction === "deposit";
  const from: ChainKey = deposit ? "bsc" : "longyu";
  const name = (c: ChainKey) => t(c === "longyu" ? "chainLongyu" : "chainBsc");
  const bnb = (wei: bigint, places = 8) => `${formatToken(wei, places)} BNB`;
  const amount = parseBnb(text);

  const load = (dir: BridgeDirection, wei: bigint | null) => {
    if (!me) return;
    const n = ++seq.current;
    (dir === "deposit" ? quoteBridge : quoteWithdraw)(me, wei).then(
      (q) => {
        if (n !== seq.current) return;
        setQuote(q);
        setError("");
      },
      (e) => {
        if (n !== seq.current) return;
        // A quote sends nothing: a refusal here is not one of a transaction.
        const key = errorKeyOf(e);
        setError(t(key === "payRefused" ? "loadFailed" : key));
      },
    );
  };

  useEffect(() => {
    load(direction, parseBnb(typed.current));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me, direction]);

  const change = (v: string) => {
    typed.current = v;
    setText(v);
    if (debounce.current) clearTimeout(debounce.current);
    debounce.current = setTimeout(() => load(direction, parseBnb(v)), 350);
  };

  const flip = () => {
    if (debounce.current) clearTimeout(debounce.current);
    seq.current++;
    setQuote(null);
    setError("");
    setDirection((d) => (d === "deposit" ? "withdraw" : "deposit"));
  };

  const max = () => {
    if (!quote || quote.max <= 0n) return;
    change(bnbText(quote.max));
  };

  const go = async () => {
    if (!me || busy || amount === null) return;
    setBusy(true);
    setError("");
    try {
      const hash = await (deposit ? bridgeToLongyu : withdrawToL1)(me, amount);
      success();
      setSent({ hash, amount });
      onSent?.(hash);
    } catch (e) {
      setError(t(errorKeyOf(e)));
    } finally {
      setBusy(false);
    }
  };

  if (sent) {
    return (
      <>
        <Notice tone="success">{t(deposit ? "moveSent" : "withdrawSent")}</Notice>
        <List>
          <Row title={t("amount")} value={bnb(sent.amount)} />
          <Row
            icon="external"
            title={t(deposit ? "viewOnBscScan" : "viewOnLongyuScan")}
            subtitle={shortAddress(sent.hash)}
            onPress={() => void Linking.openURL(`${walletChains[from].explorer}/tx/${sent.hash}`)}
            chevron
          />
        </List>
        <Button title={t("done")} onPress={onDone} />
      </>
    );
  }

  const held = quote?.balance ?? balances?.[from] ?? null;
  const over = deposit && amount !== null && amount > MAX_BRIDGE;
  const low = amount !== null && quote !== null && quote.balance < amount + quote.fee.total + (quote.service ?? 0n);
  const empty = amount === null && quote !== null && quote.max === 0n;
  const ready = amount !== null && quote !== null && !over && !low;
  const hint = over ? t("moveLimit") : low ? t("payLowBalance") : empty ? fill(t("bridgeEmpty"), { network: name(from) }) : "";

  return (
    <>
      <View>
        <AmountBox
          label={t("from")}
          chain={name(from)}
          note={held === null ? undefined : `${t("balanceShort")} ${formatToken(held, 6)}`}
          value={text}
          onChange={change}
          onMax={max}
          maxLabel={t("max")}
          accessibilityLabel={t("amount")}
        />
        <View style={s.switchRow}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("switchDirection")}
            hitSlop={6}
            onPress={flip}
            style={(st) => [s.switch, (st.pressed || (st as { hovered?: boolean }).hovered) && { backgroundColor: colors.sky }]}
          >
            <Icon name="swap" size={16} color={colors.primary} strokeWidth={2} />
          </Pressable>
        </View>
        <AmountBox label={t("to")} chain={name(deposit ? "longyu" : "bsc")} value={amount === null ? "" : formatToken(amount, 8)} />
      </View>

      {hint ? <T variant="small" color={empty ? colors.textSoft : colors.danger}>{hint}</T> : null}

      <View style={s.details}>
        <Detail label={t("networkFee")} value={quote ? `≈ ${bnb(quote.fee.total)}` : "–"} />
        {quote?.service ? <Detail label={t("bridgeFee")} value={bnb(quote.service)} /> : null}
        <Detail label={t("arrives")} value={t(deposit ? "inFewMinutes" : "aboutTwoHours")} />
      </View>

      <ErrorText>{error}</ErrorText>
      <Button
        title={amount === null ? t("bridgeShort") : fill(t(deposit ? "moveConfirm" : "withdrawConfirm"), { amount: formatToken(amount, 8) })}
        onPress={() => void go()}
        busy={busy}
        disabled={!ready}
      />
    </>
  );
}

function Detail({ label, value }: { label: string; value: string }) {
  return (
    <View style={s.detail}>
      <T variant="label" color={colors.textSoft}>{label}</T>
      <T variant="label" color={colors.text} style={tabular} numberOfLines={1}>{value}</T>
    </View>
  );
}

const s = StyleSheet.create({
  // The switch sits on the seam between the two boxes, over both.
  switchRow: { height: 8, alignItems: "center", justifyContent: "center", zIndex: 2 },
  switch: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: colors.bgRaised,
    borderWidth: 1,
    borderColor: colors.lineStrong,
    alignItems: "center",
    justifyContent: "center",
  },
  details: { gap: space.sm, paddingHorizontal: 2 },
  detail: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.md },
});
