/**
 * LONGYU Nodes, full screen, once each time the app is opened: what a Node earns, the season on sale
 * and the way to the Node page. Never over the Node page itself, and only while the sale is on.
 */
import { useEffect, useState } from "react";
import { Modal, ScrollView, StyleSheet, View } from "react-native";
import { router, usePathname } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useApp, useSymbol } from "@/lib/app-state";
import { useResource } from "@/lib/resources";
import { fill, formatToken } from "@/lib/format";
import { NODE_DAILY_REWARD, countText, percentOff, seasonLeft, seasonNo, soldShare, type NodesStats } from "@/lib/node-core";
import { colors, radius, space, tabular } from "@/design/tokens";
import { Brand, Button, IconButton, Progress, T } from "./ui";
import { SeasonCountdown } from "./SeasonCountdown";

/** Once a launch: a module-level flag outlives screens and lasts until the app is opened again. */
let shownThisLaunch = false;

export function NodePromo() {
  const { t, ready } = useApp();
  const symbol = useSymbol();
  const path = usePathname();
  const insets = useSafeAreaInsets();
  const stats = useResource<NodesStats>("/v1/nodes/stats");
  const [open, setOpen] = useState(false);
  const s = stats.data;
  const season = s?.enabled ? (s.seasons.find((x) => x.open && seasonLeft(x) > 0) ?? null) : null;
  // The season after this one, when the sale names it: its higher price is the reason to buy now.
  const next = season && s ? ([...s.seasons].filter((x) => x.id > season.id).sort((a, b) => a.id - b.id)[0] ?? null) : null;

  useEffect(() => {
    if (shownThisLaunch || !ready || !season || path === "/node") return;
    shownThisLaunch = true;
    setOpen(true);
  }, [ready, season, path]);

  if (!open || !season) return null;
  const close = () => setOpen(false);
  const see = () => {
    setOpen(false);
    router.push("/node");
  };

  return (
    <Modal visible animationType="fade" onRequestClose={close} statusBarTranslucent>
      <View style={[styles.page, { paddingTop: insets.top + space.lg, paddingBottom: insets.bottom + space.xl }]}>
        <View style={styles.top}>
          <Brand />
          <IconButton icon="close" label={t("close")} onPress={close} />
        </View>
        <ScrollView contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false}>
          <View style={styles.column}>
            <View style={{ alignItems: "center", gap: space.xs }}>
              <T variant="headline" color={colors.textSoft} center>{t("nodePromoEarn")}</T>
              <View style={styles.figure}>
                <T variant="figure" color={colors.primary} style={tabular}>{String(NODE_DAILY_REWARD)}</T>
                <T variant="title">{`$${symbol}`}</T>
              </View>
              <T variant="title" center>{t("nodePromoBy")}</T>
            </View>
            <View style={styles.sale}>
              {percentOff(season) > 0 ? <T variant="bodyStrong" color={colors.primary} center>{fill(t("nodeDealOff"), { pct: String(percentOff(season)) })}</T> : null}
              <T variant="bodyStrong" center>{fill(t("nodePromoLeft"), { left: countText(seasonLeft(season)), n: String(seasonNo(season)), price: `${formatToken(season.priceUsd, 2)} USDT` })}</T>
              {percentOff(season) > 0 && season.fullPriceUsd ? <T variant="small" color={colors.textFaint} center style={[tabular, { textDecorationLine: "line-through" }]}>{`${formatToken(season.fullPriceUsd, 2)} USDT`}</T> : null}
              <Progress value={soldShare(season)} />
              <View style={styles.saleLine}>
                <T variant="small" color={colors.textSoft} style={[tabular, { flex: 1 }]}>{fill(t("nodeSoldLine"), { sold: countText(season.sold), cap: countText(season.cap) })}</T>
                {next ? <T variant="small" color={colors.primary}>{fill(t("nodePromoNext"), { n: String(seasonNo(next)), price: `${formatToken(next.priceUsd, 2)} USDT` })}</T> : null}
              </View>
              <SeasonCountdown season={season} center />
            </View>
            <T variant="body" color={colors.textSoft} center style={{ maxWidth: 380, alignSelf: "center" }}>{t("nodePromoBody")}</T>
          </View>
        </ScrollView>
        <View style={[styles.column, { gap: space.sm }]}>
          <Button title={t("nodePromoCta")} onPress={see} />
          <Button title={t("nodePromoLater")} kind="ghost" onPress={close} />
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: colors.bg, paddingHorizontal: space.xl },
  top: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", minHeight: 44 },
  scroll: { flexGrow: 1, justifyContent: "center", paddingVertical: space.xxl },
  column: { width: "100%", maxWidth: 440, alignSelf: "center", alignItems: "stretch", gap: space.lg },
  figure: { flexDirection: "row", alignItems: "baseline", gap: 6, justifyContent: "center" },
  sale: { gap: space.sm, padding: space.lg, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.line, backgroundColor: colors.surface },
  saleLine: { flexDirection: "row", alignItems: "center", gap: space.md },
});
