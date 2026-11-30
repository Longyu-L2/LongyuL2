/**
 * Social tasks on the Mine screen: follow LONGYU on X, repost and like its posts, post an invite.
 * Each opens X; back here, Verify confirms it, and a finished task boosts mining for a few hours.
 */
import { useEffect, useState } from "react";
import { Linking, View } from "react-native";
import { api } from "@/lib/core";
import { useApp } from "@/lib/app-state";
import { errorKeyOf } from "@/lib/errors";
import { boostPercent, fill, formatDuration } from "@/lib/format";
import { refresh, useClockOffset, useResource } from "@/lib/resources";
import { colors, space } from "@/design/tokens";
import { failure, success } from "@/design/haptics";
import { Button, ErrorText, List, Panel, Row, Section, T } from "@/components/ui";
import type { IconName } from "@/components/Icon";
import type { StringKey } from "@/lib/i18n";

interface TaskItem {
  id: string;
  kind: "follow" | "repost" | "like" | "reply" | "share" | "tg_group" | "tg_channel";
  url: string;
  opened: boolean;
  done: boolean;
  boostEndsAt: string | null;
}
export interface TaskList {
  eligible: boolean;
  reason: string | null;
  boostBps: number;
  hours: number;
  tasks: TaskItem[];
}

/** The list, with the task kinds this app shows (the API leaves comment and Telegram tasks out for apps that do not ask for them). */
export const TASKS_PATH = "/v1/tasks?with=reply,telegram";
const TITLE: Record<TaskItem["kind"], StringKey> = { follow: "taskFollow", repost: "taskRepost", like: "taskLike", reply: "taskReply", share: "taskShare", tg_group: "taskTgGroup", tg_channel: "taskTgChannel" };
const ICON: Record<TaskItem["kind"], IconName> = { follow: "user", repost: "share", like: "sparkle", reply: "reply", share: "message", tg_group: "users", tg_channel: "send" };
/** A check takes at least this long on screen, so it reads as one. */
const CHECK_MS = 1500;

export function Tasks({ panel }: { panel?: boolean }) {
  const { t } = useApp();
  const list = useResource<TaskList>(TASKS_PATH).data ?? null;
  const offset = useClockOffset();
  const [clock, setClock] = useState(Date.now() / 1000);
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const [checking, setChecking] = useState<string | null>(null);
  const [error, setError] = useState<{ id: string; text: string } | null>(null);
  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now() / 1000), 30_000);
    return () => clearInterval(timer);
  }, []);
  if (!list || list.tasks.length === 0) return null;
  const now = clock + offset / 1000;

  const go = async (task: TaskItem) => {
    setError(null);
    setOpened((o) => ({ ...o, [task.id]: true }));
    // Noted first, so the time spent on X counts from here.
    await api("POST", `/v1/tasks/${task.id}/open`).catch(() => undefined);
    await Linking.openURL(task.url).catch(() => undefined);
  };
  const verify = async (task: TaskItem) => {
    setError(null);
    setChecking(task.id);
    const started = Date.now();
    try {
      await api("POST", `/v1/tasks/${task.id}/verify`);
      await new Promise((r) => setTimeout(r, Math.max(0, CHECK_MS - (Date.now() - started))));
      success();
      await Promise.all([refresh(TASKS_PATH), refresh("/v1/mining/status")]);
    } catch (e) {
      await new Promise((r) => setTimeout(r, Math.max(0, CHECK_MS - (Date.now() - started))));
      failure();
      setError({ id: task.id, text: t(errorKeyOf(e)) });
    } finally {
      setChecking(null);
    }
  };

  const reward = fill(t("taskReward"), { pct: boostPercent(list.boostBps), h: list.hours });
  // Numbered only when more than one post is listed.
  const posts = list.tasks.filter((x) => x.kind === "repost").length;
  const rows = list.tasks.map((task) => {
    const index = task.kind === "repost" || task.kind === "like" || task.kind === "reply" ? list.tasks.filter((x) => x.kind === task.kind).indexOf(task) + 1 : 0;
    const title = posts > 1 && index ? `${t(TITLE[task.kind])} · ${index}` : t(TITLE[task.kind]);
    const left = task.boostEndsAt ? Number(task.boostEndsAt) - now : 0;
    const subtitle = task.done ? (left > 0 ? fill(t("taskBoostLeft"), { time: formatDuration(left) }) : t("taskDone")) : reward;
    const right = task.done ? (
      <T variant="label" color={left > 0 ? colors.primary : colors.textSoft}>{t("taskDone")}</T>
    ) : !list.eligible ? null : task.opened || opened[task.id] ? (
      <Button size="sm" title={checking === task.id ? t("taskChecking") : t("taskVerify")} busy={checking === task.id} disabled={checking !== null && checking !== task.id} onPress={() => void verify(task)} />
    ) : (
      <Button size="sm" kind="secondary" icon="external" title={t("taskOpen")} onPress={() => void go(task)} />
    );
    return <Row key={task.id} icon={ICON[task.kind]} title={title} subtitle={subtitle} right={right} />;
  });
  const foot = (
    <>
      {!list.eligible ? <T variant="label" color={colors.textSoft}>{t("tasksLocked")}</T> : null}
      {error ? <ErrorText>{error.text}</ErrorText> : null}
    </>
  );

  if (panel) {
    return (
      <Panel title={t("tasksTitle")}>
        <List flush>{rows}</List>
        {!list.eligible || error ? <View style={{ padding: space.lg, paddingTop: space.sm, gap: space.sm }}>{foot}</View> : null}
      </Panel>
    );
  }
  return (
    <Section title={t("tasksTitle")}>
      <List>{rows}</List>
      {foot}
    </Section>
  );
}
