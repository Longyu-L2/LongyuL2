/**
 * How BNB reaches the app's wallet, inside a sheet. The address is the same on both chains: its QR
 * code and its text, a copy button and the one network a transfer must come on. On LONGYU, BNB can
 * also come over the bridge: from this wallet's own BSC balance (`onMove`) or from another wallet
 * on the bridge page.
 */
import { useEffect, useRef, useState } from "react";
import { Linking, View } from "react-native";
import * as Clipboard from "expo-clipboard";
import { walletChains } from "@/lib/core";
import { useApp } from "@/lib/app-state";
import type { ChainKey } from "@/lib/wallet-tx";
import { colors, radius, space } from "@/design/tokens";
import { Button, List, Notice, Row, Segmented, T } from "./ui";
import { QrCode } from "./QrCode";

export function Deposit({ address, onBackup, onMove, way: first = "bsc" }: {
  address: string;
  onBackup?: () => void;
  /** Opens moving BNB from this wallet on BSC to LONGYU; absent where the app does not bridge. */
  onMove?: () => void;
  /** The way shown first. */
  way?: ChainKey;
}) {
  const { t } = useApp();
  const [way, setWay] = useState<ChainKey>(first);
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const copy = async () => {
    await Clipboard.setStringAsync(address);
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1600);
  };

  return (
    <>
      <Segmented
        label={t("network")}
        value={way}
        onChange={setWay}
        options={[{ key: "bsc", label: t("chainBsc") }, { key: "longyu", label: t("chainLongyu") }]}
      />
      <View style={{ alignItems: "center", gap: space.md }}>
        <View style={{ padding: space.sm, backgroundColor: "#FFFFFF", borderRadius: radius.md, borderWidth: 1, borderColor: colors.line }}>
          <QrCode value={address} label={t("address")} />
        </View>
        {/* Two even lines, so the address never breaks a few characters from its end. */}
        <View accessible accessibilityLabel={address} style={{ alignItems: "center" }}>
          <T variant="mono" color={colors.text} selectable style={{ lineHeight: 22 }}>{address.slice(0, 21)}</T>
          <T variant="mono" color={colors.text} selectable style={{ lineHeight: 22 }}>{address.slice(21)}</T>
        </View>
      </View>
      <Button kind="secondary" icon={copied ? "check" : "copy"} title={copied ? t("copied") : t("copyAddress")} onPress={() => void copy()} />
      <Notice tone="warning">{t(way === "bsc" ? "depositNetwork" : "depositNetworkLongyu")}</Notice>
      {way === "longyu" ? (
        <List>
          {onMove ? <Row icon="move" title={t("moveToLongyu")} subtitle={t("chainBsc")} onPress={onMove} chevron /> : null}
          <Row icon="external" title={t("bridgeOtherWallet")} onPress={() => void Linking.openURL(walletChains.bridgePage)} chevron />
        </List>
      ) : null}
      <View style={{ gap: space.xs }}>
        <T variant="small" color={colors.textSoft}>{t("depositSmall")}</T>
        {onBackup ? (
          <View style={{ alignItems: "flex-start" }}>
            <Button size="sm" kind="ghost" icon="key" title={t("exportKey")} onPress={onBackup} />
          </View>
        ) : null}
      </View>
    </>
  );
}
