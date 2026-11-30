import { z } from "zod";
import { parseRules, RULE } from "./links.ts";

/** Official links people may post: the site and its subdomains, the project's own X and Telegram, and BscScan. */
export const DEFAULT_LINKS = [
  "longyu.network",
  "*.longyu.network",
  "x.com/LongyuNetwork",
  "twitter.com/LongyuNetwork",
  "t.me/LongyuNetwork_chat",
  "t.me/LongyuNetwork_BNB",
  "bscscan.com",
].join(",");

/** LONGYU chat, https://t.me/LongyuNetwork_chat. */
export const LONGYU_CHAT = "-1006036504858";

const list = (fallback: string) =>
  z
    .string()
    .default(fallback)
    .transform((v) => v.split(",").map((s) => s.trim()).filter(Boolean));
const seconds = (fallback: number, min: number, max: number) => z.coerce.number().int().min(min).max(max).default(fallback);

export const ConfigSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  HOST: z.string().default("::"),
  /** From @BotFather. A secret: it is never logged. */
  TELEGRAM_BOT_TOKEN: z.string().regex(/^[0-9]{5,20}:[A-Za-z0-9_-]{20,100}$/, "a bot token from @BotFather"),
  /** The groups the bot looks after: LONGYU chat by default; "any" for every group it is in. */
  CHAT_IDS: list(LONGYU_CHAT)
    .transform((ids) => (ids.length === 1 && ids[0]!.toLowerCase() === "any" ? [] : ids))
    .pipe(z.array(z.string().regex(/^-?[0-9]{1,20}$/, "chat ids are numbers, such as -1001234567890, or any")).transform((ids) => ids.map(Number))),
  /** LONGYU's public RPC, for the live numbers (/supply, /stats). */
  L2_RPC_URL: z
    .string()
    .url()
    .refine((v) => /^https?:\/\//.test(v), "must be an http(s) URL")
    .default("https://rpc.longyu.network"),
  /** A new member who has not passed the check by then is removed (and may join again). */
  VERIFY_TIMEOUT_SECONDS: seconds(300, 30, 3600),
  /** "host", "*.host" (every subdomain) or "host/path" (that path and below it). */
  ALLOWED_LINK_HOSTS: list(DEFAULT_LINKS).pipe(z.array(z.string().regex(RULE, "a host, *.host or host/path, such as x.com/LongyuNetwork")).min(1).transform(parseRules)),
  /** The welcome GIF: a Telegram file_id this bot uploaded (or an https link to an MP4/GIF). Unset: a welcome without one. */
  WELCOME_ANIMATION: z.string().regex(/^([A-Za-z0-9_-]{20,200}|https:\/\/\S{8,500})$/, "a Telegram file_id or an https link").optional(),
  /** Channels whose posts may be forwarded into the group, by @username or id. The group's linked channel always may. */
  OFFICIAL_CHANNELS: list("LongyuNetwork_BNB").pipe(z.array(z.string().regex(/^(@?[A-Za-z0-9_]{5,32}|-?[0-9]{1,20})$/, "a channel @username or id"))),
  /** More than FLOOD_MESSAGES in FLOOD_SECONDS mutes the sender for FLOOD_MUTE_SECONDS. */
  FLOOD_MESSAGES: z.coerce.number().int().min(2).max(100).default(6),
  FLOOD_SECONDS: seconds(10, 1, 600),
  /** Telegram treats a restriction under 30 seconds as permanent, so the shortest is a minute. */
  FLOOD_MUTE_SECONDS: seconds(600, 60, 86_400),
  /** The same answer is given in a group at most once in this time. */
  REPLY_COOLDOWN_SECONDS: seconds(180, 0, 86_400),
});

export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Blank values mean "not set", never an empty secret.
  return ConfigSchema.parse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v.trim() !== "")));
}
