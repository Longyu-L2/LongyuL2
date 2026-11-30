/**
 * The free boost: what today's session has earned from its chain checks and from running on the
 * Android app, and how to earn the rest. Nothing is bought; settlement counts it like every bonus.
 */
import { Platform, Pressable, StyleSheet, View } from "react-native";
import { useApp } from "@/lib/app-state";
import { boostPercent, fill } from "@/lib/format";
import { colors, radius, space, tabular, tones } from "@/design/tokens";
import { Icon } from "./Icon";
import { Progress, T } from "./ui";

export interface Bonuses {
  checks: number;
  checkBps: number;
  perCheckBps: number;
  checkCapBps: number;
  androidBps: number;
  androidOfferBps: number;
  capBps: number;
}

/** Whether the API offers any free bonus at all. */
export const bonusesOffered = (b: Bonuses | undefined | null): b is Bonuses => Boolean(b && (b.perCheckBps > 0 || b.androidOfferBps > 0));

export function FreeBoost({ bonuses, bare }: { bonuses: Bonuses; bare?: boolean }) {
  const { t } = useApp();
  const total = bonuses.checkBps + bonuses.androidBps;
  const most = bonuses.perCheckBps > 0 ? Math.ceil(bonuses.checkCapBps / bonuses.perCheckBps) : 0;
  const web = Platform.OS === "web";
  return (
    <View style={[s.card, bare && s.bare]}>
      <View style={s.head}>
        <View style={s.icon}>
          <Icon name="bolt" size={18} color={colors.onPrimary} strokeWidth={2} />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          <T variant="bodyStrong">{t("freeBoost")}</T>
          <T variant="small" color={colors.textSoft}>{t("freeBoostSub")}</T>
        </View>
        <T variant="number" color={colors.primary} style={tabular}>{boostPercent(total)}</T>
      </View>
      {bonuses.perCheckBps > 0 ? (
        <View style={s.part}>
          <View style={s.line}>
            <T variant="label" style={{ flex: 1 }}>{t("chainChecks")}</T>
            <T variant="label" color={colors.textSoft} style={tabular}>{fill(t("checksOf"), { n: Math.min(bonuses.checks, most), max: most })}</T>
            <T variant="label" color={colors.primary} style={[tabular, s.amount]}>{boostPercent(bonuses.checkBps)}</T>
          </View>
          <Progress value={most > 0 ? Math.min(1, bonuses.checks / most) : 0} />
          <T variant="small" color={colors.textFaint}>{fill(t("checksHint"), { bps: boostPercent(bonuses.perCheckBps) })}</T>
        </View>
      ) : null}
      {bonuses.androidOfferBps > 0 ? (
        <View style={[s.line, s.part]}>
          <T variant="label" style={{ flex: 1 }}>{t("androidApp")}</T>
          {bonuses.androidBps > 0 ? (
            <T variant="label" color={colors.primary} style={[tabular, s.amount]}>{boostPercent(bonuses.androidBps)}</T>
          ) : web ? (
            <Pressable accessibilityRole="link" hitSlop={6} onPress={() => window.location.assign("/download/android")}>
              <T variant="label" color={colors.primary}>{fill(t("androidGet"), { bps: boostPercent(bonuses.androidOfferBps) })}</T>
            </Pressable>
          ) : (
            <T variant="label" color={colors.textFaint} style={[tabular, s.amount]}>{boostPercent(bonuses.androidOfferBps)}</T>
          )}
        </View>
      ) : null}
    </View>
  );
}

const s = StyleSheet.create({
  card: { backgroundColor: tones.primary.bg, borderWidth: 1, borderColor: tones.primary.line, borderRadius: radius.lg, padding: space.lg, gap: space.md },
  bare: { backgroundColor: "transparent", borderWidth: 0, padding: 0 },
  head: { flexDirection: "row", alignItems: "center", gap: space.md },
  icon: { width: 36, height: 36, borderRadius: 18, backgroundColor: colors.primary, alignItems: "center", justifyContent: "center" },
  part: { gap: space.sm, paddingTop: space.md, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: tones.primary.line },
  line: { flexDirection: "row", alignItems: "center", gap: space.md },
  amount: { minWidth: 44, textAlign: "right" },
});
