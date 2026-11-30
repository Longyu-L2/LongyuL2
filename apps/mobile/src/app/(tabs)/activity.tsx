/**
 * The account's activity, newest first: sessions, settled rewards, claims, finished tasks, friends
 * joining with its invite and wallet links. Opened from Profile and Wallet, inside the tabs (their
 * layout checks the sign-in).
 */
import { useState } from "react";
import { Linking, Pressable, StyleSheet, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { api } from "@/lib/core";
import { useApp, useSymbol } from "@/lib/app-state";
import { activityLine, appendPage, dayOf, type ActivityEvent, type ActivityLine, type ActivityPage } from "@/lib/activity";
import { errorKeyOf } from "@/lib/errors";
import { useResource } from "@/lib/resources";
import { fill, formatToken, shortAddress } from "@/lib/format";
import { colors, radius, space, tabular } from "@/design/tokens";
import { useWide } from "@/design/layout";
import { Button, Col, Columns, Empty, ErrorText, List, Panel, Row, Screen, Skeleton, T, TopBar } from "@/components/ui";
import { Icon } from "@/components/Icon";
import { LiveFigure, RewardBar, RewardLine } from "@/components/Rewards";

const PATH = "/v1/activity";
export default function ActivityScreen() {
  const { t, network } = useApp();
  const symbol = useSymbol();
  const wide = useWide();
  const { from } = useLocalSearchParams<{ from?: string }>();
  const first = useResource<ActivityPage>(PATH);
  // The balances beside the list in a wide window.
  const rewards = useResource<object>("/v1/rewards");
  // Pages after the first, kept while the first ends where it did when they were read.
  const [more, setMore] = useState<{ after: string; events: ActivityEvent[]; next: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const data = first.data;
  const extra = data && more && more.after === data.next ? more : null;
  const events = data ? appendPage(data.events, extra?.events ?? []) : [];
  const next = extra ? extra.next : data?.next ?? null;
  const lines = events.map(activityLine).filter((l): l is ActivityLine => l !== null);

  const loadMore = async () => {
    if (!data?.next || !next) return;
    setBusy(true);
    setError("");
    try {
      const page = await api<ActivityPage>("GET", `${PATH}?before=${encodeURIComponent(next)}`);
      setMore({ after: data.next, events: appendPage(extra?.events ?? [], page.events), next: page.next });
    } catch (e) {
      setError(t(errorKeyOf(e)));
    } finally {
      setBusy(false);
    }
  };

  // Opened from Wallet (?from=wallet) or Profile: back goes there, and NavBar keeps that tab lit.
  const back = () => router.navigate(from === "wallet" ? "/wallet" : "/profile");
  const explorer = (hash: string) => network && void Linking.openURL(`${network.explorerUrl}/tx/${hash}`);
  const title = (l: ActivityLine) => fill(t(l.title), l.vars);
  const amount = (l: ActivityLine) => (l.amount ? `${l.amount.plus ? "+" : ""}${formatToken(l.amount.wei, 4)} ${symbol}` : "");
  const time = (at: string) => {
    const d = new Date(Number(at) * 1000);
    const clock = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    const day = dayOf(Number(at), Date.now());
    if (day) return fill(t(day === "today" ? "todayAt" : "yesterdayAt"), { time: clock });
    const date = d.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(d.getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : null) });
    return `${date} ${clock}`;
  };
  const detail = (l: ActivityLine) => (l.day !== null ? fill(t("dayN"), { n: l.day }) : l.address ? shortAddress(l.address) : "");
  // The wide table's middle column: the detail, or a claim's transaction.
  const middle = (l: ActivityLine) => detail(l) || (l.tx ? shortAddress(l.tx) : "");
  const shown = error || (!data && first.error ? t(errorKeyOf(first.error)) : "");
  const loadMoreButton = next ? (
    <View style={wide ? styles.moreWide : null}>
      <Button kind="secondary" size={wide ? "sm" : "lg"} title={t("loadMore")} onPress={() => void loadMore()} busy={busy} />
    </View>
  ) : null;

  if (wide) {
    const balances = rewards.data ? (
      <Panel title={t("rewards")} action={<Button size="sm" kind="ghost" title={t("tabWallet")} onPress={() => router.navigate("/wallet")} />}>
        <View style={{ padding: space.xl, gap: space.lg }}>
          <View style={{ gap: 2 }}>
            <T variant="label" color={colors.textSoft}>{t("mined")}</T>
            <LiveFigure part="earned" unit={symbol} size="display" />
          </View>
          <RewardBar />
          <View style={{ gap: space.sm }}>
            <RewardLine part="claimable" label={t("available")} />
            <RewardLine part="pending" label={t("pending")} />
            <RewardLine part="claimed" label={t("claimed")} />
          </View>
        </View>
      </Panel>
    ) : null;

    return (
      <Screen onRefresh={first.refresh}>
        <TopBar title={t("activity")} onBack={back} backLabel={t("back")} />

        <Columns>
          <Col flex={1.75}>
            <Panel title={t("activity")}>
              {!data && !first.error ? (
                <View style={{ padding: space.xl, gap: space.md }}>
                  <Skeleton height={18} />
                  <Skeleton height={18} width="70%" />
                  <Skeleton height={18} width="85%" />
                </View>
              ) : lines.length === 0 ? (
                <View style={styles.none}>
                  <Icon name="activity" size={22} color={colors.textFaint} strokeWidth={1.6} />
                  <T variant="label" color={colors.textSoft} center>{shown || t("noActivity")}</T>
                </View>
              ) : (
                <>
                  {lines.map((l, n) => {
                    const open = l.tx && network ? () => explorer(l.tx!) : undefined;
                    return (
                      <Pressable
                        key={l.key}
                        accessibilityRole={open ? "link" : undefined}
                        disabled={!open}
                        onPress={open}
                        style={(s) => [styles.line, styles.entry, n > 0 && styles.rule, open && (s as { hovered?: boolean }).hovered ? { backgroundColor: "rgba(10, 31, 61, 0.03)" } : null]}
                      >
                        <Icon name={l.icon} size={18} color={l.failed ? colors.danger : colors.textSoft} />
                        {/* A line without a detail gives its title the detail's room too. */}
                        <T variant="body" color={l.failed ? colors.danger : colors.text} style={[styles.title, !middle(l) && styles.titleOnly]} numberOfLines={1}>{title(l)}</T>
                        {middle(l) ? <T variant={l.address ? "mono" : "label"} color={colors.textSoft} style={styles.detail} numberOfLines={1}>{middle(l)}</T> : null}
                        <T variant="bodyStrong" color={l.amount?.plus ? colors.primary : colors.text} style={[styles.amount, tabular]} numberOfLines={1}>{amount(l)}</T>
                        <T variant="label" color={colors.textSoft} style={[styles.time, tabular]} numberOfLines={1}>{time(l.at)}</T>
                        <View style={{ width: 16 }}>{open ? <Icon name="external" size={15} color={colors.textFaint} /> : null}</View>
                      </Pressable>
                    );
                  })}
                  {loadMoreButton}
                </>
              )}
            </Panel>
            {data && lines.length > 0 ? <ErrorText>{error}</ErrorText> : null}
          </Col>

          <Col>{balances}</Col>
        </Columns>
      </Screen>
    );
  }

  return (
    <Screen onRefresh={first.refresh}>
      <TopBar title={t("activity")} onBack={back} backLabel={t("back")} />

      {!data ? (
        first.error ? <Empty icon="activity" text={shown} /> : <Skeleton height={220} rounded={radius.lg} />
      ) : lines.length === 0 ? (
        <Empty icon="activity" text={t("noActivity")} />
      ) : (
        <List>
          {lines.map((l) => (
            <Row
              key={l.key}
              icon={l.icon}
              title={title(l)}
              subtitle={[time(l.at), detail(l)].filter(Boolean).join(" · ")}
              value={amount(l) || undefined}
              valueColor={l.amount?.plus ? colors.primary : undefined}
              onPress={l.tx && network ? () => explorer(l.tx!) : undefined}
              chevron={Boolean(l.tx && network)}
              danger={l.failed}
            />
          ))}
        </List>
      )}
      {loadMoreButton}
      {data ? <ErrorText>{error}</ErrorText> : null}
    </Screen>
  );
}

// The wide window's table.
const styles = StyleSheet.create({
  line: { flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: space.xl },
  entry: { minHeight: 52 },
  rule: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.lineStrong },
  title: { flex: 1.4, minWidth: 0 },
  titleOnly: { flex: 2.4 },
  detail: { flex: 1, minWidth: 0 },
  amount: { width: 150, textAlign: "right" },
  time: { width: 132, textAlign: "right" },
  moreWide: { alignItems: "center", paddingVertical: space.lg, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.lineStrong },
  none: { alignItems: "center", justifyContent: "center", gap: space.sm, paddingVertical: space.xxxl, paddingHorizontal: space.xl },
});
