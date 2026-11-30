/**
 * The accounts that joined with this account's invite: who they are, when they joined and whether
 * they mine, with what today's invites add. Opened from Profile, inside the tabs (their layout
 * checks the sign-in).
 */
import { useState } from "react";
import { StyleSheet, View } from "react-native";
import * as Clipboard from "expo-clipboard";
import { router } from "expo-router";
import { api } from "@/lib/core";
import { useApp } from "@/lib/app-state";
import { errorKeyOf } from "@/lib/errors";
import { useResource } from "@/lib/resources";
import { boostPercent, fill } from "@/lib/format";
import { inviteMining, type InvitedAccount } from "@/lib/invite";
import { inviteLinkFor } from "@/lib/invite-link";
import { colors, radius, space, tabular } from "@/design/tokens";
import { useWide } from "@/design/layout";
import { Avatar, Button, Card, Col, Columns, Empty, ErrorText, Metrics, Panel, Screen, Section, Skeleton, T, TopBar } from "@/components/ui";
import { Icon } from "@/components/Icon";

interface Invites {
  total: number;
  miningToday: number;
  /** What today's counted invites add; `bpsEach` 0 while the invite bonus is off. */
  bonus: { active: number; bps: number; bpsEach: number; capBps: number };
  page: number;
  pageSize: number;
  invites: InvitedAccount[];
}

const PATH = "/v1/invites";

/** "Nov 21", with the year when it is not this one. */
const shortDate = (d: Date) =>
  d.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(d.getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : null) });

export default function InvitesScreen() {
  const { t, me } = useApp();
  const wide = useWide();
  const first = useResource<Invites>(PATH);
  const data = first.data;
  // Pages after the first, kept while the total is the one they were read with.
  const [more, setMore] = useState<{ total: number; page: number; invites: InvitedAccount[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);

  const extra = data && more?.total === data.total ? more : null;
  const invites = data ? [...data.invites, ...(extra?.invites ?? [])] : [];
  const shownPages = extra?.page ?? 1;
  const hasMore = Boolean(data && shownPages * data.pageSize < data.total);

  const loadMore = async () => {
    if (!data) return;
    setBusy(true);
    setError("");
    try {
      const next = await api<Invites>("GET", `${PATH}?page=${shownPages + 1}`);
      setMore({ total: next.total, page: next.page, invites: [...(extra?.invites ?? []), ...next.invites] });
    } catch (e) {
      setError(t(errorKeyOf(e)));
    } finally {
      setBusy(false);
    }
  };

  const status = (i: InvitedAccount) => {
    const m = inviteMining(i);
    return m.key === "lastMined" ? fill(t("lastMined"), { date: shortDate(m.date) }) : t(m.key);
  };
  const joined = (i: InvitedAccount) => shortDate(new Date(Number(i.joinedAt) * 1000));

  // Shown while the invite bonus is running.
  const bonus = data && data.bonus.bpsEach > 0 ? data.bonus : null;
  const figures = [
    { label: t("invited"), value: data ? data.total.toLocaleString("en-US") : "–" },
    { label: t("miningToday"), value: data ? data.miningToday.toLocaleString("en-US") : "–" },
    ...(bonus ? [{ label: t("inviteBonus"), value: bonus.bps > 0 ? boostPercent(bonus.bps) : "–" }] : []),
  ];
  const rule = bonus ? fill(t("inviteRule"), { each: boostPercent(bonus.bpsEach), cap: boostPercent(bonus.capBps) }) : "";
  const shown = error || (!data && first.error ? t(errorKeyOf(first.error)) : "");
  const loadMoreButton = hasMore ? (
    <View style={wide ? styles.moreWide : null}>
      <Button kind="secondary" size={wide ? "sm" : "lg"} title={t("loadMore")} onPress={() => void loadMore()} busy={busy} />
    </View>
  ) : null;
  const back = () => router.navigate("/profile");

  const rows = invites.map((i, n) => {
    const mining = i.minedToday;
    return (
      <View key={`${i.joinedAt}:${i.handle}:${n}`} style={[styles.line, styles.entry, (wide || n > 0) && styles.rule, wide && styles.lineWide]}>
        <Avatar name={i.handle} uri={i.avatarUrl} size={wide ? 32 : 36} />
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          <T variant="bodyStrong" numberOfLines={1}>{i.handle}</T>
          {wide ? null : <T variant="small" color={colors.textSoft} numberOfLines={1}>{fill(t("joined"), { date: joined(i) })}</T>}
        </View>
        {wide ? <T variant="label" color={colors.textSoft} style={[styles.joined, tabular]} numberOfLines={1}>{joined(i)}</T> : null}
        <T variant="label" color={mining ? colors.primary : colors.textSoft} style={[styles.status, wide && styles.statusWide]} numberOfLines={1}>{status(i)}</T>
      </View>
    );
  });

  if (wide) {
    // In a browser an invite is a link to this site; the app shares the code.
    const link = me ? inviteLinkFor(me.referralCode) : "";
    const copy = async () => {
      if (!me) return;
      await Clipboard.setStringAsync(link || me.referralCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    };
    return (
      <Screen onRefresh={first.refresh}>
        <TopBar title={t("invitesTitle")} onBack={back} backLabel={t("back")} />

        <Metrics size="lg" columns={figures.length === 3 ? 3 : 2} items={figures} />

        <Columns>
          <Col flex={1.75}>
            <Panel title={t("invitedAccounts")}>
              {!data && !first.error ? (
                <View style={{ padding: space.xl, gap: space.md }}>
                  <Skeleton height={18} />
                  <Skeleton height={18} width="70%" />
                  <Skeleton height={18} width="85%" />
                </View>
              ) : invites.length === 0 ? (
                <View style={styles.none}>
                  <Icon name="users" size={22} color={colors.textFaint} strokeWidth={1.6} />
                  <T variant="label" color={colors.textSoft} center>{shown || t("noInvites")}</T>
                </View>
              ) : (
                <>
                  <View style={[styles.line, styles.lineWide, { minHeight: 38 }]}>
                    <View style={{ width: 32 }} />
                    <T variant="small" color={colors.textFaint} style={{ flex: 1 }}>{t("account")}</T>
                    <T variant="small" color={colors.textFaint} style={styles.joined}>{t("joinedColumn")}</T>
                    <T variant="small" color={colors.textFaint} style={[styles.status, styles.statusWide]}>{t("status")}</T>
                  </View>
                  {rows}
                  {loadMoreButton}
                </>
              )}
            </Panel>
            {data && invites.length > 0 ? <ErrorText>{error}</ErrorText> : null}
          </Col>

          <Col>
            <Panel
              title={t("inviteCode")}
              action={me ? <Button size="sm" kind="ghost" icon={copied ? "check" : link ? "link" : "copy"} title={copied ? t("copied") : t(link ? "copyLink" : "copyCode")} onPress={() => void copy()} /> : undefined}
            >
              <View style={{ padding: space.xl, gap: space.md }}>
                <T variant="mono" selectable numberOfLines={1} style={{ fontSize: 20, lineHeight: 26, letterSpacing: 3 }}>{me?.referralCode ?? "–"}</T>
                {rule ? <T variant="small" color={colors.textFaint}>{rule}</T> : null}
              </View>
            </Panel>
          </Col>
        </Columns>
      </Screen>
    );
  }

  return (
    <Screen onRefresh={first.refresh}>
      <TopBar title={t("invitesTitle")} onBack={back} backLabel={t("back")} />

      <View style={{ gap: space.sm + 2 }}>
        <Metrics columns={figures.length === 3 ? 3 : 2} items={figures} />
        {rule ? <T variant="small" color={colors.textFaint}>{rule}</T> : null}
      </View>

      <Section title={t("invitedAccounts")}>
        {!data ? (
          first.error ? <Empty icon="users" text={shown} /> : <Skeleton height={180} rounded={radius.lg} />
        ) : invites.length === 0 ? (
          <Empty icon="users" text={t("noInvites")} />
        ) : (
          <Card padding={0} style={{ gap: 0 }}>{rows}</Card>
        )}
        {loadMoreButton}
        {data ? <ErrorText>{error}</ErrorText> : null}
      </Section>
    </Screen>
  );
}

const styles = StyleSheet.create({
  line: { flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: space.lg },
  entry: { minHeight: 58, paddingVertical: 11 },
  // Between rows, and under the table's head.
  rule: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.lineStrong },
  status: { maxWidth: 132, textAlign: "right" },
  // In a wide window the list is a table with a panel's margins.
  lineWide: { paddingHorizontal: space.xl },
  joined: { width: 112 },
  statusWide: { width: 148, maxWidth: undefined },
  moreWide: { alignItems: "center", paddingVertical: space.lg, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.lineStrong },
  none: { alignItems: "center", justifyContent: "center", gap: space.sm, paddingVertical: space.xxxl, paddingHorizontal: space.xl },
});
