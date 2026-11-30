/**
 * The testnet faucet page: one drip of tBNB a day per address, behind Cloudflare's human check.
 * The API queues the request (POST /v1/faucet) and its relayer job sends it.
 */
import { PROFILE } from "./profile.ts";

declare const __API_URL__: string;

interface Turnstile {
  render(el: HTMLElement, opts: Record<string, unknown>): string;
  reset(id?: string): void;
}

/** What each of the API's faucet errors means to the person asking. */
export const FAUCET_MESSAGES: Readonly<Record<string, string>> = {
  address_invalid: "That is not an address. It starts with 0x and has 40 more characters.",
  faucet_unavailable: "The faucet is closed right now. Try again later.",
  captcha_failed: "The human check did not pass. Try it again.",
  faucet_address_limit: "This address already had its drip today. Come back tomorrow.",
  faucet_ip_limit: "This network already had today's drips. Come back tomorrow.",
  region_blocked: "The faucet is not available in your region.",
  region_unknown: "The faucet is not available in your region.",
};

export const isAddress = (s: string) => /^0x[0-9a-fA-F]{40}$/.test(s);

if (typeof document !== "undefined") {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const input = $<HTMLInputElement>("address");
  const send = $<HTMLButtonElement>("send");
  const status = $("status");
  const siteKey = PROFILE.faucet?.siteKey ?? "";
  let token: string | null = null;
  let widget: string | undefined;

  const say = (text: string, kind = "") => {
    status.textContent = text;
    status.className = kind;
  };
  const ready = () => {
    send.disabled = !(token && isAddress(input.value.trim()));
  };
  input.addEventListener("input", ready);

  // Cloudflare's script loads on its own; wait for it, for up to ten seconds.
  let tries = 0;
  const mount = () => {
    const t = (window as { turnstile?: Turnstile }).turnstile;
    if (!t) {
      if (++tries > 50) return say("The human check did not load. Reload the page.", "error");
      return void setTimeout(mount, 200);
    }
    widget = t.render($("captcha"), {
      sitekey: siteKey,
      action: "faucet",
      callback: (v: string) => {
        token = v;
        ready();
      },
      "expired-callback": () => {
        token = null;
        ready();
      },
      "error-callback": () => {
        token = null;
        ready();
        say("The human check did not load. Reload the page.", "error");
      },
    });
  };
  mount();

  send.addEventListener("click", async () => {
    const to = input.value.trim();
    if (!isAddress(to) || !token) return;
    send.disabled = true;
    say("Sending…");
    try {
      const res = await fetch(`${__API_URL__}/v1/faucet`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address: to, captchaToken: token }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (res.ok) say(`Sent. 0.0002 tBNB is on its way to ${to.slice(0, 6)}…${to.slice(-4)} and arrives shortly.`, "done");
      else if (res.status === 429 && !body.error?.startsWith("faucet_")) say("Too many requests. Wait a minute and try again.", "error");
      else say(FAUCET_MESSAGES[body.error ?? ""] ?? "The faucet could not send. Try again later.", "error");
    } catch {
      say("The faucet could not be reached. Try again later.", "error");
    }
    // Each check is good for one request.
    token = null;
    (window as { turnstile?: Turnstile }).turnstile?.reset(widget);
    ready();
  });
}
