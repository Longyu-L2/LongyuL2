/**
 * The Node sale on the mining page, while a season sells: the price (and the price before, while it is
 * lowered), what a Node earns, how many are left and the time left, and the way to the Node page.
 */
import { useEffect, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { router } from "expo-router";
import { useApp, useSymbol } from "@/lib/app-state";
import { useClockOffset, useResource } from "@/lib/resources";
import { fill, formatToken } from "@/lib/format";
import { NODE_DAILY_REWARD, countText, countdownParts, percentOff, seasonLeft, seasonNo, soldShare, type NodesStats } from "@/lib/node-core";
import { colors, space, tabular } from "@/design/tokens";
import { Button, Card, Progress, T } from "./ui";

export function NodeSaleCard({ wide }: { wide?: boolean }) {
  const { t } = useApp();
  const symbol = useSymbol();
  const offset = useClockOffset();
  const stats = useResource<NodesStats>("/v1/nodes/stats").data;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const season = stats?.enabled ? (stats.seasons.find((x) => x.open && seasonLeft(x) > 0) ?? null) : null;
  if (!season) return null;

  const off = percentOff(season);
  const p = countdownParts(Number(season.end), now + offset);
  const time = p.d > 0 ? `${p.d} ${t("nodeDays")} ${p.h} ${t("nodeHours")}` : `${p.h} ${t("nodeHours")} ${p.m} ${t("nodeMinutes")}`;
  const see = () => router.push("/node");

  const price = (
    <View style={styles.price}>
      <T variant="display" style={tabular}>{formatToken(season.priceUsd, 2)}</T>
      <T variant="bodyStrong" color={colors.textSoft}>USDT</T>
      {off > 0 && season.fullPriceUsd ? (
        <T variant="body" color={colors.textFaint} style={[tabular, styles.was]}>{`${formatToken(season.fullPriceUsd, 2)} USDT`}</T>
      ) : null}
    </View>
  );

  return (
    <Card padding={0}>
      <Pressable onPress={see} accessibilityRole="link" style={[styles.body, wide && styles.bodyWide]}>
        <View style={[styles.main, wide && { flex: 1 }]}>
          <T variant="label" color={colors.primary}>
            {off > 0 ? fill(t("nodeDealOff"), { pct: String(off) }) : fill(t("nodeSaleOn"), { n: String(seasonNo(season)) })}
          </T>
          {price}
          <T variant="body" color={colors.textSoft}>
            {fill(t("nodeSaleBody"), { amount: String(NODE_DAILY_REWARD), symbol, left: countText(seasonLeft(season)) })}
          </T>
        </View>
        <View style={[styles.side, wide && styles.sideWide]}>
          <Progress value={soldShare(season)} />
          <T variant="small" color={colors.textSoft} style={tabular}>{fill(t("nodeSaleEnds"), { time })}</T>
          <Button title={t("nodeSaleCta")} size="sm" onPress={see} />
        </View>
      </Pressable>
    </Card>
  );
}

const styles = StyleSheet.create({
  body: { padding: space.lg, gap: space.lg },
  bodyWide: { flexDirection: "row", alignItems: "center", gap: space.xxxl, paddingHorizontal: space.xxl },
  main: { gap: space.xs, minWidth: 0 },
  price: { flexDirection: "row", alignItems: "baseline", gap: 6, flexWrap: "wrap" },
  was: { textDecorationLine: "line-through" },
  side: { gap: space.sm },
  sideWide: { width: 300 },
});
