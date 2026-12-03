/**
 * What the bot does with each update: the human check for new members, link, forward and flood control
 * for everyone but admins, and answers to questions and commands (two of them with live numbers from
 * LONGYU's RPC).
 *
 * State is in memory. After a restart the counts start again; a check posted before it still works
 * when tapped (the bot sees the member is still held and posts a new one on the same message), but its
 * timer is gone, so a member who never taps it stays held until an admin lets them in or they rejoin.
 */
import { randomBytes } from "node:crypto";
import { COMMAND_TOPICS, isQuestion, languageOf, topicOf } from "./answers.ts";
import { createChain, formatCount, formatToken, type Chain } from "./chain.ts";
import type { Config } from "./config.ts";
import { deniedLinks, toUrl } from "./links.ts";
import {
  describeError,
  type CallbackQuery,
  type Chat,
  type ChatMember,
  type ChatMemberUpdated,
  type ChatPermissions,
  type Message,
  type SendMessageParams,
  type Telegram,
  type Update,
  type User,
} from "./telegram.ts";
import { ANSWERS, duration, EMOJIS, FALLBACK, FUN_CAPTIONS, LIVE, NOTICES, PAGES, type Lang, type Topic } from "./texts.ts";

export interface Clock {
  now(): number;
  /** Runs the task after ms milliseconds; the function returned cancels it. A task never rejects. */
  after(ms: number, task: () => Promise<unknown>): () => void;
}

export const realClock: Clock = {
  now: () => Date.now(),
  after: (ms, task) => {
    const timer = setTimeout(() => void task(), ms);
    return () => clearTimeout(timer);
  },
};

export interface BotOptions {
  api: Telegram;
  config: Config;
  /** The bot itself, from getMe. */
  me: User;
  clock?: Clock;
  log?: (entry: Record<string, unknown>) => void;
  random?: () => number;
  /** Where the live numbers come from: LONGYU's RPC (L2_RPC_URL) by default. */
  chain?: Chain;
}

const NOTHING: ChatPermissions = {
  can_send_messages: false,
  can_send_audios: false,
  can_send_documents: false,
  can_send_photos: false,
  can_send_videos: false,
  can_send_video_notes: false,
  can_send_voice_notes: false,
  can_send_polls: false,
  can_send_other_messages: false,
  can_add_web_page_previews: false,
  can_change_info: false,
  can_invite_users: false,
  can_pin_messages: false,
  can_manage_topics: false,
};

/** Used only when the group's own defaults cannot be read. */
const MEMBER: ChatPermissions = {
  can_send_messages: true,
  can_send_audios: true,
  can_send_documents: true,
  can_send_photos: true,
  can_send_videos: true,
  can_send_video_notes: true,
  can_send_voice_notes: true,
  can_send_polls: true,
  can_send_other_messages: true,
  can_add_web_page_previews: true,
  can_change_info: false,
  can_invite_users: true,
  can_pin_messages: false,
  can_manage_topics: false,
};

/** Telegram's own account: it posts the linked channel's automatic forwards. */
const TELEGRAM_SERVICE_USER = 777000;
const MINUTE = 60_000;
const CACHE_MS = 10 * MINUTE;
const CACHE_RETRY_MS = 30_000;
const NOTICE_MS = 20_000;
const MUTE_NOTICE_MS = 60_000;
/** A welcome stays 10 minutes, and the next newcomer's replaces it sooner, so the chat never fills with them. */
const WELCOME_MS = 10 * 60_000;
const COMMAND_COOLDOWN_MS = 30_000;
const PRIVATE_COOLDOWN_MS = 1500;
const STRIKE_WINDOW_MS = 24 * 60 * MINUTE;
/** How often the bot looks whether one of its own posts is due (FUN_POSTS). */
const FUN_TICK_MS = 5 * MINUTE;
const STRIKES_TO_MUTE = 3;
const STRIKE_MUTE_SECONDS = 3600;
/** A join seen as a service message and as a member update within this many seconds is one join. */
const SAME_JOIN_SECONDS = 60;
const CHECK_ATTEMPTS = 2;

/** A restriction a member already had when they joined (Telegram keeps it when someone leaves). */
interface Held {
  permissions: ChatPermissions;
  /** Unix seconds; none means until lifted. */
  until?: number;
}

interface Pending {
  chatId: number;
  userId: number;
  nonce: string;
  answer: number;
  attempts: number;
  messageId?: number;
  held?: Held;
  cancel: () => void;
}

const permissionsOf = (member: ChatPermissions): ChatPermissions =>
  Object.fromEntries(Object.keys(NOTHING).map((k) => [k, member[k as keyof ChatPermissions] === true])) as ChatPermissions;

export interface Challenge {
  options: string[];
  answer: number;
  /** What to tap, as the check names it: "dragon 🐉", "answer to 3 + 4". */
  target: string;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** An answer as HTML: escaped, with `code` shown as code. */
const rich = (s: string) => esc(s).replace(/`([^`\n]+)`/g, "<code>$1</code>");

/** A template's text escaped, with its {placeholders} filled by HTML that is already safe. */
const fill = (template: string, html: Record<string, string> = {}) => esc(template).replace(/\{(\w+)\}/g, (all, key: string) => html[key] ?? all);

function nameOf(user: User): string {
  const name = [user.first_name, user.last_name].filter(Boolean).join(" ").trim() || "there";
  return name.length > 32 ? `${name.slice(0, 31)}…` : name;
}

/** A mention that works for members without a username. */
const mention = (user: User) => `<a href="tg://user?id=${user.id}">${esc(nameOf(user))}</a>`;

function shuffle<T>(items: T[], random: () => number): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/** Four buttons, one right: a picture to tap, or a small sum. */
export function makeChallenge(random: () => number): Challenge {
  if (random() < 0.5) {
    const picks = shuffle(EMOJIS, random).slice(0, 4);
    const answer = Math.floor(random() * 4);
    const right = picks[answer]!;
    return { options: picks.map((p) => p.emoji), answer, target: `${right.name} ${right.emoji}` };
  }
  const a = 1 + Math.floor(random() * 9);
  const b = 1 + Math.floor(random() * 9);
  const sum = a + b;
  const others = shuffle([-3, -2, -1, 1, 2, 3].map((d) => sum + d).filter((n) => n > 0), random).slice(0, 3);
  const options = shuffle([sum, ...others], random);
  const question = `${a} + ${b}`;
  return {
    options: options.map(String),
    answer: options.indexOf(sum),
    target: NOTICES.sumTarget.replace("{sum}", question),
  };
}

const isIn = (m: ChatMember) => m.status === "creator" || m.status === "administrator" || m.status === "member" || (m.status === "restricted" && m.is_member);
const isAdminStatus = (m: ChatMember) => m.status === "creator" || m.status === "administrator";
const isGroup = (chat: Chat) => chat.type === "group" || chat.type === "supergroup";

/** The bot's handlers. handleUpdate never throws: one bad update is logged and the next one handled. */
export function createBot(options: BotOptions) {
  const { api, config, me } = options;
  const clock = options.clock ?? realClock;
  const log = options.log ?? ((entry) => console.log(JSON.stringify(entry)));
  const random = options.random ?? Math.random;
  const chain = options.chain ?? createChain({ rpcUrl: config.L2_RPC_URL, now: clock.now });
  const username = (me.username ?? "").toLowerCase();

  const admins = new Map<number, { ids: Set<number>; until: number }>();
  const chats = new Map<number, { permissions?: ChatPermissions; linkedChatId?: number; until: number }>();
  const pending = new Map<string, Pending>();
  const joins = new Map<string, number>();
  const strikes = new Map<string, number[]>();
  const flood = new Map<string, { at: number; id: number }[]>();
  const mutedUntil = new Map<string, number>();
  const noticeUntil = new Map<string, number>();
  const cooldowns = new Map<string, number>();
  const unlisted = new Set<number>();
  /** Messages the bot posted for a short while: deleted on time, or at once when the bot stops. */
  const cleanups = new Map<number, { run: () => Promise<unknown>; cancel: () => void }>();
  let cleanupId = 0;
  let lastSweep = clock.now();

  /**
   * The bot's own posts (FUN_POSTS): a GIF or a sticker now and then. In a chat, at most one every
   * FUN_EVERY_SECONDS, only once people have talked since the last one, and never in the middle of a
   * conversation. The first comes no sooner than FUN_EVERY_SECONDS after the bot starts.
   */
  const started = clock.now();
  const talk = new Map<number, { last: number; since: boolean }>();
  const funAt = new Map<number, number>();
  const recentFun: number[] = [];
  let funTimer: (() => void) | null = null;

  const heard = (chatId: number) => talk.set(chatId, { last: clock.now(), since: true });

  async function funTick() {
    const items = config.FUN_POSTS;
    const now = clock.now();
    for (const [chatId, t] of talk) {
      if (!t.since || now - t.last < config.FUN_QUIET_SECONDS * 1000) continue;
      if (now - (funAt.get(chatId) ?? started) < config.FUN_EVERY_SECONDS * 1000) continue;
      const fresh = items.map((_, i) => i).filter((i) => !recentFun.includes(i));
      const pool = fresh.length ? fresh : items.map((_, i) => i);
      const i = pool[Math.floor(random() * pool.length)]!;
      const item = items[i]!;
      funAt.set(chatId, now);
      talk.set(chatId, { last: t.last, since: false });
      recentFun.push(i);
      while (recentFun.length > Math.min(4, items.length - 1)) recentFun.shift();
      const caption = item.kind === "gif" ? FUN_CAPTIONS[item.name] : undefined;
      const ok = await quietly(
        "fun_post",
        () => (item.kind === "gif" ? api.sendAnimation({ chat_id: chatId, animation: item.file, ...(caption ? { caption } : {}) }) : api.sendSticker({ chat_id: chatId, sticker: item.file })),
        { chat: chatId },
      );
      if (ok) log({ event: "fun_post", chat: chatId, kind: item.kind, ...(item.kind === "gif" ? { name: item.name } : {}) });
    }
  }

  function armFun() {
    if (config.FUN_POSTS.length === 0) return;
    funTimer = clock.after(FUN_TICK_MS, async () => {
      await funTick();
      armFun();
    });
  }
  armFun();

  const quietly = async (what: string, fn: () => Promise<unknown>, context: Record<string, unknown> = {}) => {
    try {
      await fn();
      return true;
    } catch (e) {
      log({ event: "call_failed", what, ...context, ...describeError(e) });
      return false;
    }
  };

  function later(ms: number, task: () => Promise<unknown>) {
    const id = ++cleanupId;
    const cancel = clock.after(ms, () => {
      cleanups.delete(id);
      return quietly("cleanup", task);
    });
    cleanups.set(id, { run: task, cancel });
  }

  const cooldownOk = (key: string, ms: number) => {
    const now = clock.now();
    if ((cooldowns.get(key) ?? 0) > now) return false;
    if (ms > 0) cooldowns.set(key, now + ms);
    return true;
  };

  type Extra = Omit<SendMessageParams, "chat_id" | "text">;
  const send = (chatId: number, html: string, extra: Extra = {}) =>
    api.sendMessage({ chat_id: chatId, text: html, parse_mode: "HTML", link_preview_options: { is_disabled: true }, ...extra });

  const thread = (msg: Message): Extra => (msg.is_topic_message && msg.message_thread_id ? { message_thread_id: msg.message_thread_id } : {});

  /** The chat's welcome now on screen, removed when the next one is posted. */
  const welcomes = new Map<number, number>();

  /** The welcome for a newcomer: the GIF with the message as its caption, or the message alone. */
  async function welcome(chatId: number, who: User) {
    const html = fill(NOTICES.welcome, { who: mention(who) });
    const sent = config.WELCOME_ANIMATION
      ? await api.sendAnimation({ chat_id: chatId, animation: config.WELCOME_ANIMATION, caption: html, parse_mode: "HTML" }).catch((e) => {
          log({ event: "welcome_animation_failed", chat: chatId, ...describeError(e) });
          return send(chatId, html);
        })
      : await send(chatId, html);
    const before = welcomes.get(chatId);
    welcomes.set(chatId, sent.message_id);
    if (before !== undefined) await deleteMessage(chatId, before);
    later(WELCOME_MS, async () => {
      if (welcomes.get(chatId) === sent.message_id) welcomes.delete(chatId);
      await api.deleteMessage(chatId, sent.message_id);
    });
  }

  async function sendForAWhile(chatId: number, html: string, ms: number, extra: Extra = {}) {
    const sent = await send(chatId, html, extra);
    later(ms, () => api.deleteMessage(chatId, sent.message_id));
  }

  const deleteMessage = (chatId: number, messageId: number) => quietly("deleteMessage", () => api.deleteMessage(chatId, messageId), { chat: chatId });

  function allowedChat(chat: Chat): boolean {
    if (!isGroup(chat)) return false;
    if (config.CHAT_IDS.length === 0 || config.CHAT_IDS.includes(chat.id)) return true;
    if (!unlisted.has(chat.id)) {
      unlisted.add(chat.id);
      log({ event: "chat_not_listed", chat: chat.id });
    }
    return false;
  }

  async function adminIds(chatId: number): Promise<Set<number>> {
    const cached = admins.get(chatId);
    if (cached && cached.until > clock.now()) return cached.ids;
    try {
      const list = await api.getChatAdministrators(chatId);
      const ids = new Set(list.map((m) => m.user.id));
      admins.set(chatId, { ids, until: clock.now() + CACHE_MS });
      return ids;
    } catch (e) {
      log({ event: "call_failed", what: "getChatAdministrators", chat: chatId, ...describeError(e) });
      const ids = cached?.ids ?? new Set<number>();
      admins.set(chatId, { ids, until: clock.now() + CACHE_RETRY_MS });
      return ids;
    }
  }

  async function chatInfo(chatId: number) {
    const cached = chats.get(chatId);
    if (cached && cached.until > clock.now()) return cached;
    try {
      const chat = await api.getChat(chatId);
      const info = { permissions: chat.permissions, linkedChatId: chat.linked_chat_id, until: clock.now() + CACHE_MS };
      chats.set(chatId, info);
      return info;
    } catch (e) {
      log({ event: "call_failed", what: "getChat", chat: chatId, ...describeError(e) });
      const info = { ...cached, until: clock.now() + CACHE_RETRY_MS };
      chats.set(chatId, info);
      return info;
    }
  }

  /** Admins, anonymous admins (posting as the group) and the linked channel: none of the rules apply to them. */
  async function fromAdmin(msg: Message): Promise<boolean> {
    if (msg.is_automatic_forward) return true;
    if (msg.sender_chat) {
      if (msg.sender_chat.id === msg.chat.id) return true;
      const { linkedChatId } = await chatInfo(msg.chat.id);
      return linkedChatId !== undefined && msg.sender_chat.id === linkedChatId;
    }
    if (!msg.from) return false;
    if (msg.from.id === TELEGRAM_SERVICE_USER) return true;
    return (await adminIds(msg.chat.id)).has(msg.from.id);
  }

  /** A forward from another group or channel, other than the LONGYU channel and the group's own. */
  async function foreignForward(msg: Message): Promise<boolean> {
    const origin = msg.forward_origin;
    const source = origin?.type === "channel" ? origin.chat : origin?.type === "chat" ? origin.sender_chat : msg.forward_from_chat;
    if (!source || source.id === msg.chat.id) return false;
    const { linkedChatId } = await chatInfo(msg.chat.id);
    if (linkedChatId !== undefined && source.id === linkedChatId) return false;
    const official = config.OFFICIAL_CHANNELS.some((c) =>
      /^-?[0-9]+$/.test(c) ? Number(c) === source.id : source.username?.toLowerCase() === c.replace(/^@/, "").toLowerCase(),
    );
    return !official;
  }


  // ------------------------------------------------------------------ the human check

  async function kick(chatId: number, userId: number) {
    // Banned and at once unbanned: removed, and free to join again.
    if (await quietly("banChatMember", () => api.banChatMember(chatId, userId), { chat: chatId, user: userId })) {
      await quietly("unbanChatMember", () => api.unbanChatMember(chatId, userId), { chat: chatId, user: userId });
    }
  }

  /**
   * A restriction the member had before joining that is still running: a mute by an admin or by this
   * bot must not end by leaving and joining again. One that ends within 30 seconds does not count, since
   * Telegram would read so short a time as forever.
   */
  const lasting = (held: Held | undefined): held is Held => !!held && (!held.until || held.until - clock.now() / 1000 > 30);

  const restrict = (chatId: number, userId: number, permissions: ChatPermissions, until?: number) =>
    quietly("restrictChatMember", () => api.restrictChatMember(chatId, userId, permissions, until), { chat: chatId, user: userId });

  /** After a passed check: the group's defaults, or the restriction the member came back with. */
  async function letIn(chatId: number, userId: number, held?: Held) {
    if (lasting(held)) return void (await restrict(chatId, userId, held.permissions, held.until));
    const { permissions } = await chatInfo(chatId);
    await restrict(chatId, userId, permissions ?? MEMBER);
  }

  /** After a failed check: removed, or, for a member who came back restricted, left with that (a ban and unban would clear it). */
  async function remove(entry: Pending) {
    if (lasting(entry.held)) await restrict(entry.chatId, entry.userId, entry.held.permissions, entry.held.until);
    else await kick(entry.chatId, entry.userId);
  }

  function challengeText(user: User, challenge: Challenge, attempt: number): string {
    const who = mention(user);
    if (attempt > 1) {
      return fill(NOTICES.challengeRetry, { who, target: esc(challenge.target) });
    }
    const seconds = config.VERIFY_TIMEOUT_SECONDS;
    return fill(NOTICES.challenge, { who, target: esc(challenge.target), duration: esc(duration(seconds)) });
  }

  /** Posts a check (or puts a new one on messageId) and starts the member's timer if it is not running. */
  async function challenge(chatId: number, user: User, attempt: number, messageId?: number, held?: Held) {
    const key = `${chatId}:${user.id}`;
    const nonce = randomBytes(6).toString("base64url");
    const c = makeChallenge(random);
    let entry = pending.get(key);
    if (!entry) {
      const cancel = clock.after(config.VERIFY_TIMEOUT_SECONDS * 1000, () =>
        timedOut(key).catch((e) => log({ event: "timeout_failed", chat: chatId, user: user.id, ...describeError(e) })),
      );
      entry = { chatId, userId: user.id, nonce, answer: c.answer, attempts: attempt, messageId, held, cancel };
      pending.set(key, entry);
    }
    Object.assign(entry, { nonce, answer: c.answer, attempts: attempt });
    const text = challengeText(user, c, attempt);
    const reply_markup = { inline_keyboard: [c.options.map((label, i) => ({ text: label, callback_data: `v:${user.id}:${nonce}:${i}` }))] };
    try {
      if (messageId) {
        await api.editMessageText({ chat_id: chatId, message_id: messageId, text, parse_mode: "HTML", reply_markup, link_preview_options: { is_disabled: true } });
        entry.messageId = messageId;
      } else {
        entry.messageId = (await send(chatId, text, { reply_markup })).message_id;
      }
    } catch (e) {
      // The member stays held and is removed at the timeout: during a flood of joins this fails closed.
      log({ event: "call_failed", what: "challenge", chat: chatId, user: user.id, ...describeError(e) });
    }
  }

  async function timedOut(key: string) {
    const entry = pending.get(key);
    if (!entry) return;
    pending.delete(key);
    joins.delete(key);
    if (entry.messageId) await deleteMessage(entry.chatId, entry.messageId);
    await remove(entry);
    log({ event: "check_timed_out", chat: entry.chatId, user: entry.userId, held: entry.held ? true : undefined });
  }

  /**
   * Whether someone joining is an admin or the group's creator (Telegram refuses to restrict them):
   * from the member update when there is one, else the admin list, else their own status. When their
   * status cannot be read, the admin list is read again for this group before deciding.
   */
  async function joinsAsAdmin(chatId: number, userId: number, status: ChatMember["status"] | undefined, before: ChatMember | undefined): Promise<boolean> {
    if (status === "administrator" || status === "creator") return true;
    if ((await adminIds(chatId)).has(userId)) return true;
    if (before) return isAdminStatus(before);
    admins.delete(chatId);
    return (await adminIds(chatId)).has(userId);
  }

  async function onJoin(chat: Chat, user: User, actor: User | undefined, date: number, status?: ChatMember["status"]) {
    if (user.id === me.id) return;
    const key = `${chat.id}:${user.id}`;
    const previous = joins.get(key);
    // The same join arrives twice: as a service message and as a member update.
    if (previous !== undefined && Math.abs(date - previous) <= SAME_JOIN_SECONDS) return;
    joins.set(key, date);
    const byAdmin = !!actor && actor.id !== user.id && (await adminIds(chat.id)).has(actor.id);
    if (user.is_bot) {
      if (byAdmin) return log({ event: "bot_added", chat: chat.id, bot: user.id, by: actor!.id });
      await kick(chat.id, user.id);
      return log({ event: "bot_removed", chat: chat.id, bot: user.id, by: actor?.id });
    }
    if (byAdmin) return log({ event: "added_by_admin", chat: chat.id, user: user.id, by: actor!.id });
    if (pending.has(key)) return;
    let before: ChatMember | undefined;
    try {
      before = await api.getChatMember(chat.id, user.id);
    } catch (e) {
      log({ event: "call_failed", what: "getChatMember", chat: chat.id, user: user.id, ...describeError(e) });
    }
    if (await joinsAsAdmin(chat.id, user.id, status, before)) {
      // Seen joining as an admin: the cached list is out of date.
      admins.delete(chat.id);
      return log({ event: "admin_joined", chat: chat.id, user: user.id });
    }
    const held = before?.status === "restricted" ? { permissions: permissionsOf(before), until: before.until_date || undefined } : undefined;
    if (!(await restrict(chat.id, user.id, NOTHING))) return;
    await challenge(chat.id, user, 1, undefined, held);
    log({ event: "check_posted", chat: chat.id, user: user.id, held: held ? true : undefined });
  }

  async function onLeave(chatId: number, userId: number) {
    const key = `${chatId}:${userId}`;
    joins.delete(key);
    const entry = pending.get(key);
    if (!entry) return;
    pending.delete(key);
    entry.cancel();
    if (entry.messageId) await deleteMessage(chatId, entry.messageId);
    log({ event: "check_left", chat: chatId, user: userId });
  }

  async function onCallback(q: CallbackQuery) {
    const m = /^v:([0-9]{1,20}):([A-Za-z0-9_-]{1,16}):([0-9])$/.exec(q.data ?? "");
    const message = q.message;
    if (!m || !message || !allowedChat(message.chat)) {
      await quietly("answerCallbackQuery", () => api.answerCallbackQuery(q.id));
      return;
    }
    const chatId = message.chat.id;
    const userId = Number(m[1]);
    const nonce = m[2]!;
    const choice = Number(m[3]);
    const t = NOTICES;
    const answer = (text: string) => quietly("answerCallbackQuery", () => api.answerCallbackQuery(q.id, text));
    if (q.from.id !== userId) return void (await answer(t.notForYou));

    const key = `${chatId}:${userId}`;
    const entry = pending.get(key);
    if (!entry) {
      // Most likely posted before a restart. Still held (with no end date, unlike a mute): a new check.
      let member: ChatMember | undefined;
      try {
        member = await api.getChatMember(chatId, userId);
      } catch (e) {
        log({ event: "call_failed", what: "getChatMember", chat: chatId, user: userId, ...describeError(e) });
      }
      if (member?.status === "restricted" && member.is_member && member.can_send_messages === false && !member.until_date) {
        await challenge(chatId, q.from, 1, message.message_id);
        log({ event: "check_renewed", chat: chatId, user: userId });
        return void (await answer(t.renewed));
      }
      await deleteMessage(chatId, message.message_id);
      return void (await answer(member && isIn(member) ? t.alreadyIn : t.expired));
    }
    if (entry.nonce !== nonce) return void (await answer(t.expired));

    if (choice === entry.answer) {
      pending.delete(key);
      entry.cancel();
      await letIn(chatId, userId, entry.held);
      await answer(t.passed);
      await deleteMessage(chatId, message.message_id);
      if (entry.messageId && entry.messageId !== message.message_id) await deleteMessage(chatId, entry.messageId);
      log({ event: "check_passed", chat: chatId, user: userId, attempt: entry.attempts });
      await quietly("welcome", () => welcome(chatId, q.from), { chat: chatId });
      return;
    }
    if (entry.attempts < CHECK_ATTEMPTS) {
      log({ event: "check_wrong", chat: chatId, user: userId, attempt: entry.attempts });
      await challenge(chatId, q.from, entry.attempts + 1, message.message_id);
      return void (await answer(t.tryAgain));
    }
    pending.delete(key);
    joins.delete(key);
    entry.cancel();
    await answer(t.failed);
    await deleteMessage(chatId, message.message_id);
    await remove(entry);
    log({ event: "check_failed", chat: chatId, user: userId, held: entry.held ? true : undefined });
  }

  async function onChatMember(u: ChatMemberUpdated) {
    if (!allowedChat(u.chat)) return;
    if (isAdminStatus(u.old_chat_member) !== isAdminStatus(u.new_chat_member)) admins.delete(u.chat.id);
    // An admin lifted a mute: stop deleting the member's messages at once.
    if (u.old_chat_member.status === "restricted" && u.new_chat_member.status !== "restricted") mutedUntil.delete(`${u.chat.id}:${u.new_chat_member.user.id}`);
    const wasIn = isIn(u.old_chat_member);
    const nowIn = isIn(u.new_chat_member);
    if (!wasIn && nowIn) await onJoin(u.chat, u.new_chat_member.user, u.from, u.date, u.new_chat_member.status);
    else if (wasIn && !nowIn) await onLeave(u.chat.id, u.new_chat_member.user.id);
  }

  function onMyChatMember(u: ChatMemberUpdated) {
    admins.delete(u.chat.id);
    chats.delete(u.chat.id);
    const listed = config.CHAT_IDS.length === 0 || config.CHAT_IDS.includes(u.chat.id);
    log({ event: "bot_status", chat: u.chat.id, type: u.chat.type, status: u.new_chat_member.status, listed });
  }

  // ------------------------------------------------------------------ links, forwards and floods

  async function notice(msg: Message, key: string, template: string, ms: number, html: Record<string, string> = {}) {
    const now = clock.now();
    if (!msg.from || (noticeUntil.get(key) ?? 0) > now) return;
    noticeUntil.set(key, now + ms);
    await quietly("notice", () => sendForAWhile(msg.chat.id, fill(template, { who: mention(msg.from!), ...html }), ms, thread(msg)), { chat: msg.chat.id });
  }

  async function mute(chatId: number, userId: number | undefined, key: string, seconds: number) {
    mutedUntil.set(key, clock.now() + seconds * 1000);
    if (userId === undefined) return;
    const until = Math.floor(clock.now() / 1000) + seconds;
    await restrict(chatId, userId, NOTHING, until);
  }

  async function floodCheck(msg: Message, key: string, userId: number | undefined): Promise<boolean> {
    const now = clock.now();
    const recent = (flood.get(key) ?? []).filter((e) => e.at > now - config.FLOOD_SECONDS * 1000);
    recent.push({ at: now, id: msg.message_id });
    flood.set(key, recent);
    if (recent.length <= config.FLOOD_MESSAGES) return false;
    flood.delete(key);
    for (const e of recent.slice(config.FLOOD_MESSAGES)) await deleteMessage(msg.chat.id, e.id);
    await mute(msg.chat.id, userId, key, config.FLOOD_MUTE_SECONDS);
    log({ event: "flood_muted", chat: msg.chat.id, user: userId, sender: userId === undefined ? msg.sender_chat?.id : undefined, seconds: config.FLOOD_MUTE_SECONDS });
    await notice(msg, key, NOTICES.floodMuted, MUTE_NOTICE_MS, { duration: esc(duration(config.FLOOD_MUTE_SECONDS)) });
    return true;
  }

  /** Applies the rules to a message from someone who is not an admin. True when the message was removed. */
  async function moderate(msg: Message, edited: boolean): Promise<boolean> {
    const chatId = msg.chat.id;
    // Someone posting as a channel of their own is counted by that channel, and cannot be muted.
    const userId = msg.sender_chat ? undefined : msg.from?.id;
    const key = `${chatId}:${userId ?? `c${msg.sender_chat?.id}`}`;
    const now = clock.now();
    if (userId !== undefined && pending.has(`${chatId}:${userId}`)) {
      await deleteMessage(chatId, msg.message_id);
      return true;
    }
    if ((mutedUntil.get(key) ?? 0) > now) {
      await deleteMessage(chatId, msg.message_id);
      return true;
    }
    if (!edited && (await floodCheck(msg, key, userId))) return true;

    const forwarded = await foreignForward(msg);
    const links = forwarded ? [] : deniedLinks(msg, config.ALLOWED_LINK_HOSTS);
    if (!forwarded && links.length === 0) return false;
    await deleteMessage(chatId, msg.message_id);
    // The hosts only, to tune the list: never the rest of the message.
    const hosts = [...new Set(links.map((l) => toUrl(l)?.hostname ?? "unreadable"))].slice(0, 5);
    log({ event: forwarded ? "forward_removed" : "link_removed", chat: chatId, user: userId, sender: userId === undefined ? msg.sender_chat?.id : undefined, hosts: forwarded ? undefined : hosts });

    const times = (strikes.get(key) ?? []).filter((t) => t > now - STRIKE_WINDOW_MS);
    times.push(now);
    strikes.set(key, times);
    if (times.length >= STRIKES_TO_MUTE && userId !== undefined) {
      strikes.delete(key);
      await mute(chatId, userId, key, STRIKE_MUTE_SECONDS);
      log({ event: "link_muted", chat: chatId, user: userId, seconds: STRIKE_MUTE_SECONDS });
      noticeUntil.delete(key);
      await notice(msg, key, NOTICES.linkMuted, MUTE_NOTICE_MS);
    } else if (userId !== undefined) {
      await notice(msg, key, forwarded ? NOTICES.forwardRemoved : NOTICES.linkRemoved, NOTICE_MS);
    }
    return true;
  }

  // ------------------------------------------------------------------ answers

  /** The command a message starts with: undefined when it is not a command, null when it is another bot's. */
  function commandOf(text: string): string | null | undefined {
    const m = /^\/([A-Za-z0-9_]{1,32})(?:@([A-Za-z0-9_]{3,64}))?(?=\s|$)/.exec(text);
    if (!m) return undefined;
    if (m[2] && m[2].toLowerCase() !== username) return null;
    return m[1]!.toLowerCase();
  }

  /** LONG mined so far, Genesis minted and the latest block, read from LONGYU now (or within the last minute). */
  async function liveAnswer(topic: "supply" | "stats", lang: Lang): Promise<string> {
    const t = LIVE[lang];
    if (topic === "supply") {
      try {
        return t.supply.replace("{amount}", formatToken(await chain.longMined()));
      } catch (e) {
        log({ event: "rpc_failed", what: "supply", ...describeError(e) });
        return t.supplyUnavailable;
      }
    }
    const [block, genesis, long] = await Promise.allSettled([chain.blockNumber(), chain.genesisMinted(), chain.longMined()]);
    const failed = [block, genesis, long].filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    if (failed.length) log({ event: "rpc_failed", what: "stats", failed: failed.length, ...describeError(failed[0]!.reason) });
    if (failed.length === 3) return t.statsUnavailable;
    const show = (r: PromiseSettledResult<bigint>, format: (v: bigint) => string) => (r.status === "fulfilled" ? format(r.value) : t.unavailable);
    return t.stats.replace("{block}", show(block, formatCount)).replace("{genesis}", show(genesis, formatCount)).replace("{long}", show(long, formatToken));
  }

  /** The answer to a topic: in Chinese for a message written in Chinese, otherwise (and for every command) in English. */
  const answerFor = (topic: Topic, lang: Lang = "en"): Promise<string> =>
    topic === "supply" || topic === "stats" ? liveAnswer(topic, lang) : Promise.resolve(ANSWERS[lang][topic]);

  /** What a command answers with: a topic, or one of the pages. Undefined for a command the bot does not know. */
  function commandTopic(command: string, inGroup: boolean): Topic | "start" | "help" | "faq" | undefined {
    if (command === "start") return inGroup ? undefined : "start";
    if (command === "help" || command === "faq") return command;
    return COMMAND_TOPICS[command] ?? (inGroup ? undefined : "help");
  }

  const commandAnswer = (what: Topic | "start" | "help" | "faq") =>
    what === "start" || what === "help" || what === "faq" ? Promise.resolve(PAGES[what]) : answerFor(what);

  const reply = (msg: Message, text: string) =>
    send(msg.chat.id, rich(text), { reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true }, ...thread(msg) });

  async function answerInGroup(msg: Message, admin: boolean) {
    const text = msg.text;
    if (!text || msg.from?.is_bot || msg.via_bot || msg.is_automatic_forward) return;
    const command = commandOf(text);
    if (command === null) return;
    if (command !== undefined) {
      const what = commandTopic(command, true);
      // Each command on its own clock: /links and then /bridge are both answered.
      if (!what || !cooldownOk(`${msg.chat.id}:/${command}`, COMMAND_COOLDOWN_MS)) return;
      await reply(msg, await commandAnswer(what));
      log({ event: "command", chat: msg.chat.id, command });
      return;
    }
    // Admins and channels are not asking the bot, unless they mention it or answer one of its messages:
    // that is how an admin has it answer a member, or tries it out.
    const addressed = (username !== "" && text.toLowerCase().includes(`@${username}`)) || msg.reply_to_message?.from?.id === me.id;
    if ((admin || msg.sender_chat) && !addressed) return;
    const topic = topicOf(text.replace(new RegExp(`@${username}\\b`, "gi"), " "));
    if (!topic) return;
    const lang = languageOf(text);
    // Once per topic and language in the window: one English and one Chinese answer at most.
    if (!cooldownOk(`${msg.chat.id}:${topic}:${lang}`, config.REPLY_COOLDOWN_SECONDS * 1000)) return;
    await reply(msg, await answerFor(topic, lang));
    log({ event: "answered", chat: msg.chat.id, topic, lang });
  }

  async function onPrivate(msg: Message) {
    const text = msg.text;
    if (!text || !msg.from || msg.from.is_bot) return;
    if (!cooldownOk(`private:${msg.from.id}`, PRIVATE_COOLDOWN_MS)) return;
    const command = commandOf(text);
    if (command === null) return;
    let answer: string;
    let topic: string | undefined;
    if (command !== undefined) {
      answer = await commandAnswer(commandTopic(command, false)!);
      topic = `/${command}`;
    } else {
      const found = topicOf(text, { private: true });
      const lang = languageOf(text);
      answer = found ? await answerFor(found, lang) : FALLBACK[lang];
      topic = found ?? (isQuestion(text) ? "unknown_question" : "unknown");
    }
    await send(msg.chat.id, rich(answer));
    log({ event: "private_answer", topic });
  }

  // ------------------------------------------------------------------ updates

  async function onMessage(msg: Message, edited: boolean) {
    if (msg.chat.type === "private") {
      if (!edited) await onPrivate(msg);
      return;
    }
    if (!allowedChat(msg.chat)) return;
    if (msg.new_chat_members) {
      await deleteMessage(msg.chat.id, msg.message_id);
      for (const user of msg.new_chat_members) await onJoin(msg.chat, user, msg.from, msg.date);
      return;
    }
    if (msg.left_chat_member) {
      await deleteMessage(msg.chat.id, msg.message_id);
      await onLeave(msg.chat.id, msg.left_chat_member.id);
      return;
    }
    if (!edited && msg.from && !msg.from.is_bot) heard(msg.chat.id);
    const admin = await fromAdmin(msg);
    if (!admin && (await moderate(msg, edited))) return;
    if (!edited) await answerInGroup(msg, admin);
  }

  /** Forgets counts that no longer matter, so memory stays flat however long the bot runs. */
  function sweep() {
    const now = clock.now();
    lastSweep = now;
    for (const [k, times] of strikes) {
      const kept = times.filter((t) => t > now - STRIKE_WINDOW_MS);
      if (kept.length) strikes.set(k, kept);
      else strikes.delete(k);
    }
    for (const [k, list] of flood) if (!list.some((e) => e.at > now - config.FLOOD_SECONDS * 1000)) flood.delete(k);
    for (const map of [mutedUntil, noticeUntil, cooldowns]) for (const [k, until] of map) if (until <= now) map.delete(k);
    for (const [k, date] of joins) if (!pending.has(k) && date * 1000 < now - 24 * 60 * MINUTE) joins.delete(k);
  }

  async function handleUpdate(update: Update): Promise<void> {
    try {
      if (clock.now() - lastSweep > CACHE_MS) sweep();
      if (update.message) await onMessage(update.message, false);
      else if (update.edited_message) await onMessage(update.edited_message, true);
      else if (update.callback_query) await onCallback(update.callback_query);
      else if (update.chat_member) await onChatMember(update.chat_member);
      else if (update.my_chat_member) onMyChatMember(update.my_chat_member);
    } catch (e) {
      log({ event: "update_failed", update: update?.update_id, ...describeError(e) });
    }
  }

  /** Stops the check timers and deletes the short-lived messages now rather than leaving them behind. */
  async function stop(): Promise<void> {
    funTimer?.();
    funTimer = null;
    for (const entry of pending.values()) entry.cancel();
    const tasks = [...cleanups.values()];
    cleanups.clear();
    for (const t of tasks) t.cancel();
    await Promise.allSettled(tasks.map((t) => quietly("cleanup", t.run)));
  }

  return { handleUpdate, stop, pendingChecks: () => pending.size };
}

export type Bot = ReturnType<typeof createBot>;
