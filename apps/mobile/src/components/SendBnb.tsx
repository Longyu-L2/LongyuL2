/**
 * Sending BNB from the app's wallet to any address, on LONGYU or on BNB Smart Chain, inside a sheet:
 * the network, the recipient (checked, and never a contract or the zero address) and the amount (at
 * most the balance less the fee; on LONGYU the fee includes its L1 data fee), then a confirmation
 * with the network, the recipient, the amount and the fee, then the transaction and its explorer
 * link. A send cannot be undone, and says so before anything is signed.
 */
import { useEffect, useRef, useState } from "react";
import { Linking, View } from "react-native";
import { quoteSend, sendBnb, walletChains } from "@/lib/core";
import { useApp } from "@/lib/app-state";
import { errorKeyOf } from "@/lib/errors";
import { fill, formatToken, shortAddress } from "@/lib/format";
import { loadCrypto } from "@/lib/load-crypto";
import { bnbText, parseBnb, PayError } from "@/lib/wallet-base";
import type { ChainKey, SendQuote } from "@/lib/wallet-tx";
import { colors, space } from "@/design/tokens";
import { success } from "@/design/haptics";
import { AmountBox } from "./AmountBox";
import { Button, ErrorText, Input, List, Notice, Row, Segmented, T } from "./ui";

export interface SendStart {
  chain?: ChainKey;
  to?: string;
  amount?: string;
  /** Opens at the confirmation (the design preview). */
  confirm?: boolean;
}

export function SendBnb({ balances, start, onDone, onSent }: {
  /** The wallet's BNB on each chain, as the wallet last read it. */
  balances: Record<ChainKey, bigint | null>;
  start?: SendStart;
  onDone: () => void;
  onSent?: (hash: string, chain: ChainKey) => void;
}) {
  const { t, me } = useApp();
  const [chain, setChain] = useState<ChainKey>(start?.chain ?? ((balances.longyu ?? 0n) > 0n || (balances.bsc ?? 0n) === 0n ? "longyu" : "bsc"));
  const [to, setTo] = useState(start?.to ?? "");
  const [text, setText] = useState(start?.amount ?? "");
  const [quote, setQuote] = useState<SendQuote | null>(null);
  const [step, setStep] = useState<"edit" | "confirm" | "sent">("edit");
  const [amount, setAmount] = useState(0n);
  const [hash, setHash] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const bnb = (wei: bigint, places = 8) => `${formatToken(wei, places)} BNB`;
  const name = (c: ChainKey) => t(c === "longyu" ? "chainLongyu" : "chainBsc");
  const held = (c: ChainKey) => (balances[c] === null ? "–" : `${formatToken(balances[c]!, 6)} BNB`);

  const review = async (wanted = text) => {
    if (!me) return;
    setError("");
    try {
      const recipient = (await loadCrypto()).checkRecipient(to);
      const wei = parseBnb(wanted);
      if (wei === null) throw new PayError("bad_amount");
      setBusy(true);
      const q = await quoteSend(me, chain, recipient, wei);
      setQuote(q);
      if (!q.enough) throw new PayError("insufficient_funds");
      setAmount(wei);
      setTo(recipient);
      setStep("confirm");
    } catch (e) {
      setError(t(errorKeyOf(e)));
    } finally {
      setBusy(false);
    }
  };
  // The design preview opens straight at the confirmation.
  const opened = useRef(false);
  useEffect(() => {
    if (!start?.confirm || opened.current || !me) return;
    opened.current = true;
    void review(start.amount);
  });

  /** The most that can go: the balance less the fee of sending it, to the address typed or, before one is, to this wallet. */
  const max = async () => {
    if (!me?.wallet) return;
    setError("");
    try {
      const { checkRecipient } = await loadCrypto();
      let target = me.wallet;
      try {
        target = checkRecipient(to);
      } catch {
        // No address yet: a plain transfer's fee is the same.
      }
      setBusy(true);
      const q = await quoteSend(me, chain, target, null);
      setQuote(q);
      setText(q.max > 0n ? bnbText(q.max) : "");
      if (q.max === 0n) throw new PayError("insufficient_funds");
    } catch (e) {
      setError(t(errorKeyOf(e)));
    } finally {
      setBusy(false);
    }
  };

  const send = async () => {
    if (!me || busy) return;
    setBusy(true);
    setError("");
    try {
      const h = await sendBnb(me, chain, to, amount);
      success();
      setHash(h);
      setStep("sent");
      onSent?.(h, chain);
    } catch (e) {
      setError(t(errorKeyOf(e)));
    } finally {
      setBusy(false);
    }
  };

  const explorer = walletChains[chain].explorer;

  if (step === "sent" && hash) {
    return (
      <>
        <Notice tone="success">{t("sendSent")}</Notice>
        <List>
          <Row title={t("amount")} value={bnb(amount)} />
          <Row title={t("recipient")} value={shortAddress(to)} />
          <Row
            icon="external"
            title={t(chain === "longyu" ? "viewOnLongyuScan" : "viewOnBscScan")}
            subtitle={shortAddress(hash)}
            onPress={() => void Linking.openURL(`${explorer}/tx/${hash}`)}
            chevron
          />
        </List>
        <Button title={t("done")} onPress={onDone} />
      </>
    );
  }

  if (step === "confirm" && quote) {
    return (
      <>
        <List>
          <Row title={t("network")} value={name(chain)} />
          <Row title={t("amount")} value={bnb(amount)} />
          <Row title={t("networkFee")} value={`≈ ${bnb(quote.fee.total)}`} />
          <Row title={t("total")} value={bnb(amount + quote.fee.total)} />
        </List>
        <View style={{ gap: 4 }}>
          <T variant="label" color={colors.textSoft}>{t("recipient")}</T>
          {/* The whole address, in two even lines, so it can be checked character by character. */}
          <View accessible accessibilityLabel={to}>
            <T variant="mono" color={colors.text} selectable style={{ lineHeight: 22 }}>{to.slice(0, 21)}</T>
            <T variant="mono" color={colors.text} selectable style={{ lineHeight: 22 }}>{to.slice(21)}</T>
          </View>
        </View>
        <Notice tone="warning">{t("sendWarning")}</Notice>
        <ErrorText>{error}</ErrorText>
        <Button title={fill(t("sendConfirm"), { amount: formatToken(amount, 8) })} onPress={() => void send()} busy={busy} />
        <Button kind="secondary" title={t("back")} onPress={() => setStep("edit")} disabled={busy} />
      </>
    );
  }

  return (
    <>
      <Segmented
        label={t("network")}
        value={chain}
        onChange={(c) => {
          setChain(c);
          setQuote(null);
          setError("");
        }}
        options={[{ key: "longyu", label: name("longyu"), hint: held("longyu") }, { key: "bsc", label: name("bsc"), hint: held("bsc") }]}
      />
      <View style={{ gap: space.sm }}>
        <T variant="label" color={colors.textSoft}>{t("recipient")}</T>
        <Input
          value={to}
          onChangeText={(v) => {
            setTo(v);
            setError("");
          }}
          placeholder={t("recipientPlaceholder")}
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          accessibilityLabel={t("recipient")}
          style={{ fontSize: 14 }}
        />
      </View>
      <AmountBox
        label={t("amount")}
        chain={name(chain)}
        note={balances[chain] === null ? undefined : `${t("balanceShort")} ${formatToken(balances[chain]!, 6)}`}
        value={text}
        onChange={(v) => {
          setText(v);
          setError("");
        }}
        onMax={() => void max()}
        maxLabel={t("max")}
      />
      <ErrorText>{error}</ErrorText>
      <Button title={t("next")} onPress={() => void review()} busy={busy} disabled={!to.trim() || !text.trim()} />
    </>
  );
}
