/** A stand-in for the Telegram Bot API (reached through an injected fetch) and a clock the tests move by hand. */
import { createBot, type Clock } from "../src/bot.ts";
import { createChain } from "../src/chain.ts";
import { loadConfig, LONGYU_CHAT } from "../src/config.ts";
import { createTelegram, type ChatPermissions, type InlineKeyboardMarkup, type Message, type Update, type User } from "../src/telegram.ts";
import { CONTRACTS } from "../src/texts.ts";

export const TOKEN = "123456789:test-token-abcdefghijklmnopqrstuvwxyz";
/** LONGYU chat itself: the group the bot looks after by default. */
export const CHAT = Number(LONGYU_CHAT);
export const LINKED_CHANNEL = -1009876543210;
export const ME: User = { id: 999, is_bot: true, first_name: "LONGYU", username: "LongyuChatBot" };
export const ADMIN: User = { id: 10, is_bot: false, first_name: "Admin" };
export const ALICE: User = { id: 20, is_bot: false, first_name: "Alice", username: "alice", language_code: "en" };
export const BOB: User = { id: 30, is_bot: false, first_name: "Bob", language_code: "zh-hans" };
export const SPAMBOT: User = { id: 40, is_bot: true, first_name: "Free Coins", username: "freecoins_bot" };
/** The group's own defaults: no polls, no links in previews. */
export const DEFAULTS: ChatPermissions = { can_send_messages: true, can_send_photos: true, can_send_polls: false, can_add_web_page_previews: false, can_invite_users: true };

export class FakeError {
  constructor(
    readonly code: number,
    readonly description: string,
    readonly retryAfter?: number,
  ) {}
}

export interface Call {
  method: string;
  params: Record<string, any>;
  result?: any;
}

type Handler = (params: Record<string, any>) => unknown;

export function fakeTelegram() {
  const calls: Call[] = [];
  const urls: string[] = [];
  const handlers = new Map<string, Handler>();
  const state = { admins: [ADMIN.id], members: new Map<number, Record<string, unknown>>() };
  let nextMessageId = 5000;
  const defaults: Record<string, Handler> = {
    getMe: () => ME,
    getChatAdministrators: () => state.admins.map((id) => ({ status: "administrator", user: { id, is_bot: false, first_name: "Admin" } })),
    getChat: (p) => ({ id: p.chat_id, type: "supergroup", permissions: DEFAULTS, linked_chat_id: LINKED_CHANNEL }),
    getChatMember: (p) => state.members.get(p.user_id) ?? { status: "member", user: { id: p.user_id, is_bot: false, first_name: "x" } },
    sendMessage: (p) => ({ message_id: nextMessageId++, date: 0, chat: { id: p.chat_id, type: "supergroup" }, text: p.text }),
    sendAnimation: (p) => ({ message_id: nextMessageId++, date: 0, chat: { id: p.chat_id, type: "supergroup" }, caption: p.caption }),
    editMessageText: (p) => ({ message_id: p.message_id, date: 0, chat: { id: p.chat_id, type: "supergroup" }, text: p.text }),
  };
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    urls.push(url);
    const method = url.split("/").pop()!;
    const params = JSON.parse(String(init?.body ?? "{}")) as Record<string, any>;
    const call: Call = { method, params };
    calls.push(call);
    const handler = handlers.get(method) ?? defaults[method];
    const result = handler ? await handler(params) : true;
    call.result = result;
    const body =
      result instanceof FakeError
        ? { ok: false, error_code: result.code, description: result.description, ...(result.retryAfter ? { parameters: { retry_after: result.retryAfter } } : {}) }
        : { ok: true, result };
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  };
  return {
    fetch: fetch as typeof globalThis.fetch,
    calls,
    urls,
    state,
    on: (method: string, handler: Handler) => handlers.set(method, handler),
    of: (method: string) => calls.filter((c) => c.method === method).map((c) => c.params),
    clear: () => (calls.length = 0),
  };
}

/** A stand-in for LONGYU's RPC: LONG's and Genesis's totalSupply and the latest block. */
export function fakeRpc() {
  const calls: { method: string; params: any[] }[] = [];
  const state = {
    down: false,
    /** 1,234,567.89 LONG */
    longWei: 1_234_567n * 10n ** 18n + 890_000_000_000_000_000n,
    genesis: 4321n,
    block: 9_876_543n,
  };
  const word = (v: bigint) => `0x${v.toString(16).padStart(64, "0")}`;
  const fetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body)) as { id: number; method: string; params: any[] };
    calls.push({ method: body.method, params: body.params });
    if (state.down) throw new TypeError("fetch failed");
    let result: string | undefined;
    if (body.method === "eth_blockNumber") result = `0x${state.block.toString(16)}`;
    if (body.method === "eth_call") {
      const to = String(body.params[0].to).toLowerCase();
      result = to === CONTRACTS.long.toLowerCase() ? word(state.longWei) : to === CONTRACTS.genesis.toLowerCase() ? word(state.genesis) : "0x";
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { headers: { "content-type": "application/json" } });
  };
  return { fetch: fetch as typeof globalThis.fetch, calls, state };
}

export function fakeClock(start = 1_800_000_000_000) {
  let now = start;
  let tasks: { at: number; run: () => Promise<unknown> }[] = [];
  const clock: Clock & { advance(ms: number): Promise<void>; waiting(): number } = {
    now: () => now,
    after(ms, run) {
      const task = { at: now + ms, run };
      tasks.push(task);
      return () => {
        tasks = tasks.filter((t) => t !== task);
      };
    },
    /** Moves time on, running each task that falls due, in order, to the end. */
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        tasks.sort((a, b) => a.at - b.at);
        const next = tasks[0];
        if (!next || next.at > end) break;
        tasks.shift();
        now = next.at;
        await next.run();
      }
      now = end;
    },
    waiting: () => tasks.length,
  };
  return clock;
}

/** A small seeded generator, so every run draws the same checks. */
export function seeded(seed = 42) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The button a person would tap: the named picture, or the sum's answer. */
export function solve(params: { text: string; reply_markup: InlineKeyboardMarkup }): number {
  const buttons = params.reply_markup.inline_keyboard[0]!;
  const sum = /answer to ([0-9]+) \+ ([0-9]+)/.exec(params.text);
  if (sum) return buttons.findIndex((b) => b.text === String(Number(sum[1]) + Number(sum[2])));
  const picture = /tap the \S+ (\S+) below/.exec(params.text);
  if (!picture) throw new Error(`no check in: ${params.text}`);
  return buttons.findIndex((b) => b.text === picture[1]);
}

/** A bot wired to the stand-ins, and helpers that feed it updates. */
export function harness(env: Record<string, string> = {}) {
  const tg = fakeTelegram();
  const clock = fakeClock();
  const logs: Record<string, unknown>[] = [];
  const api = createTelegram({ token: TOKEN, fetch: tg.fetch, sleep: async () => {} });
  const config = loadConfig({ TELEGRAM_BOT_TOKEN: TOKEN, ...env });
  const rpc = fakeRpc();
  const chain = createChain({ rpcUrl: "https://rpc.example", fetch: rpc.fetch, now: clock.now });
  const bot = createBot({ api, config, me: ME, clock, log: (e) => logs.push(e), random: seeded(), chain });
  let updateId = 1;
  let messageId = 1;
  const seconds = () => Math.floor(clock.now() / 1000);

  const message = (over: Partial<Message> = {}): Message => ({
    message_id: messageId++,
    date: seconds(),
    chat: { id: CHAT, type: "supergroup", title: "LONGYU chat" },
    from: ALICE,
    ...over,
  });
  const update = (u: Omit<Update, "update_id">) => bot.handleUpdate({ update_id: updateId++, ...u });
  const say = async (over: Partial<Message> = {}) => {
    const m = message(over);
    await update({ message: m });
    return m;
  };
  const dm = (user: User, text: string) => say({ chat: { id: user.id, type: "private" }, from: user, text });
  const join = (user: User, by: User = user) => say({ from: by, new_chat_members: [user] });
  const memberUpdate = (user: User, from: string, to: string, by: User = user) =>
    update({
      chat_member: {
        chat: { id: CHAT, type: "supergroup" },
        from: by,
        date: seconds(),
        old_chat_member: { status: from, user, is_member: false } as never,
        new_chat_member: { status: to, user, is_member: true } as never,
      },
    });
  /** The check last posted or put on a message for a member, and the message it is on. */
  const checkFor = (user: User) => {
    const call = tg.calls
      .filter((c) => (c.method === "sendMessage" || c.method === "editMessageText") && c.params.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data?.startsWith(`v:${user.id}:`))
      .at(-1);
    if (!call) return undefined;
    const messageId: number = call.method === "editMessageText" ? call.params.message_id : call.result.message_id;
    return { ...(call.params as { chat_id: number; text: string; reply_markup: InlineKeyboardMarkup }), messageId };
  };
  const checkMessageId = (user: User) => checkFor(user)!.messageId;
  const tap = (user: User, owner: User, button: number) => {
    const check = checkFor(owner)!;
    const data = check.reply_markup.inline_keyboard[0]![button]!.callback_data!;
    return update({ callback_query: { id: `q${updateId}`, from: user, data, message: message({ message_id: checkMessageId(owner), from: ME }) } });
  };
  return { tg, rpc, clock, logs, bot, config, say, dm, join, memberUpdate, update, message, checkFor, checkMessageId, tap };
}
