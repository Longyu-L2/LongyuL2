/**
 * The time left at the open season's price, ticking every second: four figures (days, hours, minutes,
 * seconds) under one line naming the season. Counted on the server's clock, so a phone set a few minutes
 * wrong still shows the real end.
 */
import { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { useApp } from "@/lib/app-state";
import { useClockOffset } from "@/lib/resources";
import { fill } from "@/lib/format";
import { countdownParts, seasonNo, type NodeSeason } from "@/lib/node-core";
import { colors, radius, space, tabular } from "@/design/tokens";
import { T } from "./ui";

const two = (n: number) => String(n).padStart(2, "0");

export function SeasonCountdown({ season, center }: { season: Pick<NodeSeason, "id" | "n" | "end">; center?: boolean }) {
  const { t } = useApp();
  const offset = useClockOffset();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const p = countdownParts(Number(season.end), now + offset);
  const cells: [string, string][] = [
    [String(p.d), t("nodeDays")],
    [two(p.h), t("nodeHours")],
    [two(p.m), t("nodeMinutes")],
    [two(p.s), t("nodeSeconds")],
  ];
  return (
    <View style={{ gap: space.xs }}>
      <T variant="label" color={colors.textSoft} center={center}>{fill(t("nodeEndsIn"), { n: String(seasonNo(season)) })}</T>
      <View style={styles.row} accessibilityRole="timer">
        {cells.map(([value, unit]) => (
          <View key={unit} style={styles.cell}>
            <T variant="title" style={tabular}>{value}</T>
            <T variant="label" color={colors.textFaint}>{unit}</T>
          </View>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", gap: space.sm },
  cell: {
    flex: 1,
    minWidth: 0,
    alignItems: "center",
    paddingVertical: space.sm,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.line,
    backgroundColor: colors.bg,
  },
});
