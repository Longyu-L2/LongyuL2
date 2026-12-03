/**
 * The few parts of the Telegram Bot API this bot uses, over plain fetch. The token is part of every
 * request's address, so no address, request or raw network error is ever logged or put in an error.
 */

export interface User {
  id: number;
  is_bot: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

export interface Chat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
  title?: string;
  username?: string;
}

export interface ChatPermissions {
  can_send_messages?: boolean;
  can_send_audios?: boolean;
  can_send_documents?: boolean;
  can_send_photos?: boolean;
  can_send_videos?: boolean;
  can_send_video_notes?: boolean;
  can_send_voice_notes?: boolean;
  can_send_polls?: boolean;
  can_send_other_messages?: boolean;
  can_add_web_page_previews?: boolean;
  can_change_info?: boolean;
  can_invite_users?: boolean;
  can_pin_messages?: boolean;
  can_manage_topics?: boolean;
}

export interface ChatFullInfo extends Chat {
  permissions?: ChatPermissions;
  linked_chat_id?: number;
}

export interface MessageEntity {
  type: string;
  offset: number;
  length: number;
  url?: string;
}

export type MessageOrigin =
  | { type: "user"; sender_user: User; date: number }
  | { type: "hidden_user"; sender_user_name: string; date: number }
  | { type: "chat"; sender_chat: Chat; date: number }
  | { type: "channel"; chat: Chat; message_id: number; date: number };

export interface InlineKeyboardButton {
  text: string;
  callback_data?: string;
  url?: string;
}

export interface InlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][];
}

export interface Message {
  message_id: number;
  message_thread_id?: number;
  is_topic_message?: boolean;
  date: number;
  chat: Chat;
  from?: User;
  sender_chat?: Chat;
  is_automatic_forward?: boolean;
  /** The message this one answers (only what the bot reads of it). */
  reply_to_message?: { message_id: number; from?: User };
  forward_origin?: MessageOrigin;
  /** Before Bot API 7.0; still read in case an old-style update arrives. */
  forward_from_chat?: Chat;
  via_bot?: User;
  text?: string;
  entities?: MessageEntity[];
  caption?: string;
  caption_entities?: MessageEntity[];
  reply_markup?: InlineKeyboardMarkup;
  new_chat_members?: User[];
  left_chat_member?: User;
}

export interface CallbackQuery {
  id: string;
  from: User;
  message?: Message;
  data?: string;
}

export type ChatMember =
  | { status: "creator" | "administrator" | "member" | "left"; user: User }
  | ({ status: "restricted"; user: User; is_member: boolean; until_date?: number } & ChatPermissions)
  | { status: "kicked"; user: User; until_date?: number };

export interface ChatMemberUpdated {
  chat: Chat;
  from: User;
  date: number;
  old_chat_member: ChatMember;
  new_chat_member: ChatMember;
}

export interface Update {
  update_id: number;
  message?: Message;
  edited_message?: Message;
  callback_query?: CallbackQuery;
  chat_member?: ChatMemberUpdated;
  my_chat_member?: ChatMemberUpdated;
}

/** The updates the bot asks for: chat_member needs the bot to be an admin and to ask by name. */
export const ALLOWED_UPDATES = ["message", "edited_message", "callback_query", "chat_member", "my_chat_member"] as const;

export class TelegramError extends Error {
  constructor(
    readonly method: string,
    /** Telegram's error_code, or 0 when Telegram was not reached. */
    readonly code: number,
    readonly description: string,
    readonly retryAfter?: number,
  ) {
    super(`${method}: ${code} ${description}`);
    this.name = "TelegramError";
  }
}

export interface TelegramOptions {
  token: string;
  fetch?: typeof fetch;
  baseUrl?: string;
  sleep?: (ms: number) => Promise<void>;
  /** A 429 asking to wait longer than this is not retried: the call fails and the bot moves on. */
  maxRetryAfterSeconds?: number;
}

export interface CallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** false: a 429 is thrown at once (the poller waits on its own). */
  retry?: boolean;
}

export interface SendMessageParams {
  chat_id: number;
  text: string;
  parse_mode?: "HTML";
  message_thread_id?: number;
  reply_parameters?: { message_id: number; allow_sending_without_reply?: boolean };
  reply_markup?: InlineKeyboardMarkup;
  link_preview_options?: { is_disabled: boolean };
}

export interface SendAnimationParams {
  chat_id: number;
  /** A file_id this bot uploaded, or an https link. */
  animation: string;
  caption?: string;
  parse_mode?: "HTML";
  message_thread_id?: number;
}

export type Telegram = ReturnType<typeof createTelegram>;

export function createTelegram(options: TelegramOptions) {
  const doFetch = options.fetch ?? fetch;
  const base = `${options.baseUrl ?? "https://api.telegram.org"}/bot${options.token}`;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const maxRetryAfter = options.maxRetryAfterSeconds ?? 10;

  async function call<T>(method: string, params: Record<string, unknown> = {}, opts: CallOptions = {}): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const timeout = AbortSignal.timeout(opts.timeoutMs ?? 15_000);
      let res: Response;
      try {
        res = await doFetch(`${base}/${method}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(params),
          signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
        });
      } catch (e) {
        // Only the error's kind: a network error's text may carry the address.
        throw new TelegramError(method, 0, e instanceof Error ? e.name : "network error");
      }
      let body: { ok?: boolean; result?: T; error_code?: number; description?: string; parameters?: { retry_after?: number } };
      try {
        body = (await res.json()) as typeof body;
      } catch {
        throw new TelegramError(method, res.status, "invalid response");
      }
      if (body.ok) return body.result as T;
      const retryAfter = body.parameters?.retry_after;
      if (body.error_code === 429 && opts.retry !== false && retryAfter !== undefined && retryAfter <= maxRetryAfter && attempt < 2) {
        await sleep(retryAfter * 1000);
        continue;
      }
      throw new TelegramError(method, body.error_code ?? res.status, String(body.description ?? "error").slice(0, 200), retryAfter);
    }
  }

  return {
    call,
    getMe: () => call<User>("getMe"),
    getWebhookInfo: () => call<{ url: string }>("getWebhookInfo"),
    deleteWebhook: () => call<true>("deleteWebhook", { drop_pending_updates: false }),
    getUpdates: (params: { offset?: number; timeout?: number; limit?: number; allowed_updates?: readonly string[] }, signal?: AbortSignal) =>
      call<Update[]>("getUpdates", params, { signal, retry: false, timeoutMs: ((params.timeout ?? 0) + 15) * 1000 }),
    setMyCommands: (commands: { command: string; description: string }[]) => call<true>("setMyCommands", { commands }),
    /** Removes the menu set for one language, so everyone sees the default one. */
    deleteMyCommands: (language_code: string) => call<true>("deleteMyCommands", { language_code }),
    sendMessage: (params: SendMessageParams) => call<Message>("sendMessage", { ...params }),
    sendAnimation: (params: SendAnimationParams) => call<Message>("sendAnimation", { ...params }),
    /** A sticker by its file_id. */
    sendSticker: (params: { chat_id: number; sticker: string; message_thread_id?: number }) => call<Message>("sendSticker", { ...params }),
    editMessageText: (params: { chat_id: number; message_id: number; text: string; parse_mode?: "HTML"; reply_markup?: InlineKeyboardMarkup; link_preview_options?: { is_disabled: boolean } }) =>
      call<Message | true>("editMessageText", params),
    deleteMessage: (chat_id: number, message_id: number) => call<true>("deleteMessage", { chat_id, message_id }),
    answerCallbackQuery: (callback_query_id: string, text?: string) => call<true>("answerCallbackQuery", { callback_query_id, ...(text ? { text } : {}) }),
    restrictChatMember: (chat_id: number, user_id: number, permissions: ChatPermissions, until_date?: number) =>
      call<true>("restrictChatMember", { chat_id, user_id, permissions, use_independent_chat_permissions: true, ...(until_date ? { until_date } : {}) }),
    banChatMember: (chat_id: number, user_id: number) => call<true>("banChatMember", { chat_id, user_id, revoke_messages: false }),
    unbanChatMember: (chat_id: number, user_id: number) => call<true>("unbanChatMember", { chat_id, user_id, only_if_banned: true }),
    getChat: (chat_id: number) => call<ChatFullInfo>("getChat", { chat_id }),
    getChatAdministrators: (chat_id: number) => call<ChatMember[]>("getChatAdministrators", { chat_id }),
    getChatMember: (chat_id: number, user_id: number) => call<ChatMember>("getChatMember", { chat_id, user_id }),
  };
}

/**
 * An error as it may be logged: Telegram's code and description, or the kind and text of an error in
 * this code. Network errors never get here with their text (see call).
 */
export function describeError(e: unknown): Record<string, unknown> {
  if (e instanceof TelegramError) return { method: e.method, code: e.code, description: e.description };
  return e instanceof Error ? { error: e.name, message: e.message.slice(0, 200) } : { error: "error" };
}
