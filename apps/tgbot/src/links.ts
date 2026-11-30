/**
 * Which links a member may post. A message's links are its url and text_link entities (a text_link's
 * hidden address included), domains written as plain text, and the addresses of any buttons on it.
 * Mentions are not links. Anything that does not parse as an address on the list counts as not allowed.
 */
import type { Message, MessageEntity } from "./telegram.ts";

/** One allowed place: a host, every subdomain of one ("*.host"), or a host's path and what is below it ("x.com/LongyuNetwork"). */
export interface LinkRule {
  host: string;
  subdomains: boolean;
  path?: string;
}

export const RULE = /^(\*\.)?([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(\/[A-Za-z0-9_.~-]+(?:\/[A-Za-z0-9_.~-]+)*)?$/i;

export function parseRules(entries: string[]): LinkRule[] {
  return entries.map((entry) => {
    const m = RULE.exec(entry.trim());
    if (!m) throw new Error(`not a link rule: ${entry}`);
    return { host: m[2]!.toLowerCase(), subdomains: !!m[1], ...(m[3] ? { path: m[3] } : {}) };
  });
}

/** Other names for the same site. */
const ALIASES: Record<string, string> = { "telegram.me": "t.me", "telegram.dog": "t.me" };

/**
 * Top-level domains that count as a link when written without http(s)://. Telegram already marks most
 * addresses as url entities; this catches the rest. Endings that are also common words, code or file
 * names (.id, .in, .is, .it, .to, .my, .us, .at, .no, .md, .sh, .py, .rs, .js) are left out, so that
 * ordinary text and code are not taken for links.
 */
const TLDS = new Set(
  (
    "com net org info biz io co me app xyz top site online link live pro club vip shop store fun space website tech " +
    "finance exchange money cash network ai gg ly tv cc ws im la one icu buzz cyou cfd sbs bond click lol pw win bid " +
    "loan work today world email cloud digital media news blog page wiki zone mobi asia life city games bet casino trade " +
    "market markets capital fund global group ltd solutions services support help best plus run lat rest monster quest " +
    "ink red blue pink black gold chat social foundation community wallet tokens tips " +
    "uk ru cn vn jp kr hk tw sg th ph de fr es pl nl cz ro ch se fi dk pt gr hu sk bg hr lt lv ee by ge az uz kg tj mn " +
    "br ar mx cl pe za ae sa qa eg il tr ir ng pk bd lk np kh mm ua kz eu ca au nz su be fm am cx nu vc lc bz ps tk ml ga cf gq"
  ).split(" "),
);

/** A domain written in text: ASCII labels, so a domain right after Chinese text is still found on its own. */
const PLAIN = /(?<![a-z0-9@._-])(https?:\/\/)?((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,24}))(?![a-z0-9-])(?::[0-9]{1,5})?(?:[/?#]\S*)?/gi;
const TG = /\btg:\/\/\S+/gi;

/** Every link in a text and its entities. */
export function linksInText(text: string | undefined, entities: MessageEntity[] | undefined): string[] {
  const found: string[] = [];
  for (const e of entities ?? []) {
    if (e.type === "url" && text) found.push(text.slice(e.offset, e.offset + e.length));
    else if (e.type === "text_link" && e.url) found.push(e.url);
  }
  if (text) {
    for (const m of text.matchAll(PLAIN)) if (m[1] || TLDS.has(m[3]!.toLowerCase())) found.push(m[0]);
    for (const m of text.matchAll(TG)) found.push(m[0]);
  }
  return found;
}

/** Every link in a message: its text or caption, and the addresses of its buttons. */
export function linksInMessage(message: Message): string[] {
  const buttons = (message.reply_markup?.inline_keyboard ?? []).flat().flatMap((b) => (b.url ? [b.url] : []));
  return [...linksInText(message.text, message.entities), ...linksInText(message.caption, message.caption_entities), ...buttons];
}

/** A link as an address, or null when it cannot be read as one (which is never allowed). */
export function toUrl(link: string): URL | null {
  const s = link.trim();
  try {
    if (/^tg:/i.test(s)) {
      // tg://resolve?domain=name opens t.me/name; tg://user?id= is a mention of a member.
      const u = new URL(s);
      if (u.hostname === "user") return null;
      const domain = u.hostname === "resolve" ? u.searchParams.get("domain") : null;
      return domain && /^[A-Za-z0-9_]{1,64}$/.test(domain) ? new URL(`https://t.me/${domain}`) : null;
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^https?:\/\//i.test(s) && !/^[a-z0-9.-]+:[0-9]/i.test(s)) return null;
    const u = new URL(/^https?:\/\//i.test(s) ? s : `http://${s}`);
    return u.protocol === "http:" || u.protocol === "https:" ? u : null;
  } catch {
    return null;
  }
}

/** A member mention written as a link (tg://user?id=…), which is not a link to anywhere. */
const isMention = (link: string) => /^tg:\/\/user\?id=[0-9]+$/i.test(link.trim());

export function linkAllowed(link: string, rules: LinkRule[]): boolean {
  if (isMention(link)) return true;
  const url = toUrl(link);
  if (!url || url.username || url.password) return false;
  let host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("www.")) host = host.slice(4);
  host = ALIASES[host] ?? host;
  const path = url.pathname.toLowerCase();
  return rules.some((r) => {
    const hostOk = host === r.host || (r.subdomains && host.endsWith(`.${r.host}`));
    if (!hostOk) return false;
    if (!r.path) return true;
    const prefix = r.path.toLowerCase().replace(/\/+$/, "");
    // A whole path segment: /LongyuNetwork and /LongyuNetwork/status/1, never /LongyuNetworkFake.
    return path === prefix || path.startsWith(`${prefix}/`);
  });
}

/** The links in a message that are not on the list. */
export function deniedLinks(message: Message, rules: LinkRule[]): string[] {
  return linksInMessage(message).filter((link) => !linkAllowed(link, rules));
}
