// LONGYU admin console. Served by the API from the same origin, under a strict CSP.
// Every value from the server is rendered as text (never as HTML): user handles, appeal messages
// and flag details are attacker-controlled.

// The session token (from key and authenticator code) lives in this tab only; the key is never kept.
const SESSION_STORE = "longyu-admin-session";
const state = { token: "", admin: "", tab: "health", userId: null, payCfg: null, filters: {}, health: null };
try {
  state.token = sessionStorage.getItem(SESSION_STORE) ?? "";
} catch {
  // Storage blocked: the session lives in memory for this page only.
}
const authHeaders = () => ({ authorization: "Bearer " + state.token });

// ------------------------------------------------------------------ helpers

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (k === "value") el.value = v;
    else if (k === "disabled" || k === "hidden" || k === "selected") el[k] = Boolean(v);
    else el.setAttribute(k, String(v));
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid === undefined || kid === null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

const $ = (id) => document.getElementById(id);

function setStatus(message, kind = "") {
  const el = $("status");
  el.textContent = message ?? "";
  el.className = `status${message ? " show" : ""}${kind ? ` ${kind}` : ""}`;
}

class ApiError extends Error {}

async function api(method, path, body) {
  const headers = authHeaders();
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: "same-origin", cache: "no-store" });
  let json = {};
  try {
    json = await res.json();
  } catch {
    // Non-JSON error page.
  }
  if (res.status === 401) {
    signOut("Your session ended. Please sign in again.");
    throw new ApiError("unauthorized");
  }
  if (!res.ok) {
    const detail = json.issues ? json.issues.map((i) => `${i.path}: ${i.message}`).join("; ") : json.message;
    throw new ApiError(`${json.error ?? `HTTP ${res.status}`}${detail ? ` (${detail})` : ""}`);
  }
  return json;
}

const when = (ts) => {
  if (ts === null || ts === undefined || ts === "") return "";
  const n = Number(ts);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString().slice(0, 16).replace("T", " ") : String(ts);
};

/** Formats an integer amount string with `decimals` places, keeping full precision. */
function units(value, decimals = 18) {
  if (value === null || value === undefined || value === "") return "";
  const s = String(value);
  if (!/^-?\d+$/.test(s)) return s;
  const neg = s.startsWith("-");
  const digits = (neg ? s.slice(1) : s).padStart(decimals + 1, "0");
  const int = decimals ? digits.slice(0, -decimals) : digits;
  const frac = decimals ? digits.slice(-decimals).replace(/0+$/, "") : "";
  return `${neg ? "-" : ""}${int.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${frac ? `.${frac}` : ""}`;
}

const short = (hex) => (typeof hex === "string" && hex.length > 18 ? `${hex.slice(0, 10)}…${hex.slice(-6)}` : hex ?? "");
const cssToken = (s) => String(s ?? "").toLowerCase().replace(/[^a-z_]/g, "");
const pill = (text) => h("span", { class: `pill ${cssToken(text)}` }, text ?? "");
const mono = (text, full) => h("span", { class: "mono", title: full ?? text }, text);

function table(columns, rows, emptyText = "Nothing here.") {
  if (!rows.length) return h("p", { class: "empty" }, emptyText);
  return h("div", { class: "table-wrap" }, h("table", {},
    h("thead", {}, h("tr", {}, columns.map((c) => h("th", {}, c.label)))),
    h("tbody", {}, rows.map((r) => h("tr", {}, columns.map((c) => h("td", { class: c.num ? "num" : "" }, c.render(r))))))));
}

function select(name, options, current, onchange) {
  return h("select", { name, onchange: (e) => onchange(e.target.value) },
    options.map((o) => h("option", { value: o, selected: o === current }, o)));
}

/** Runs an admin action, reports the result and reloads the current view. */
async function act(description, fn) {
  setStatus(`${description}…`);
  try {
    await fn();
    setStatus(`${description}: done.`, "ok");
  } catch (e) {
    if (!(e instanceof ApiError && e.message === "unauthorized")) setStatus(`${description} failed: ${e.message}`, "error");
    return;
  }
  await render();
}

function ask(question, { min = 1, pattern, hint } = {}) {
  const v = window.prompt(question);
  if (v === null) return null;
  const t = v.trim();
  if (t.length < min || (pattern && !pattern.test(t))) {
    setStatus(hint ?? `Please enter at least ${min} characters.`, "error");
    return null;
  }
  return t;
}

const TX = /^0x[0-9a-fA-F]{64}$/;
const explorerTx = (chainId, hash) => {
  if (!TX.test(hash ?? "")) return null;
  // Payments are made on BSC; some older ones were made on LONGYU.
  const base = { 56: "https://bscscan.com/tx/", 97: "https://testnet.bscscan.com/tx/", 668800: "https://explorer.longyu.network/tx/", 668801: "https://scan-testnet.longyu.network/tx/" }[String(chainId)] ?? null;
  return base ? h("a", { href: base + hash.toLowerCase(), target: "_blank", rel: "noopener noreferrer" }, short(hash)) : mono(short(hash), hash);
};

const userLink = (id, handle) =>
  h("button", { class: "secondary", type: "button", onclick: () => { state.userId = id; state.tab = "user"; render(); } }, handle ?? short(id));

// ------------------------------------------------------------------- views

const TABS = [
  ["health", "Monitor"], ["access", "Access"], ["flags", "Flags"], ["bans", "Bans"], ["appeals", "Appeals"], ["settlements", "Settlements"], ["orders", "Orders"], ["payments", "Payments"], ["nodes", "Nodes"],
];

const filter = (tab, fallback) => state.filters[tab] ?? fallback;
const setFilter = (tab) => (v) => { state.filters[tab] = v; render(); };

/** Opens the account an X username signed in with. */
async function findByX(name) {
  const username = String(name ?? "").trim().replace(/^@/, "");
  if (!/^[A-Za-z0-9_]{1,15}$/.test(username)) return setStatus("That is not an X username.", "error");
  try {
    const { id } = await api("GET", `/v1/admin/users/by-x/${encodeURIComponent(username)}`);
    state.userId = id;
    state.tab = "user";
    await render();
  } catch (e) {
    if (!(e instanceof ApiError && e.message === "unauthorized")) setStatus(`No account signed in with @${username}.`, "error");
  }
}

async function viewFlags() {
  const status = filter("flags", "open");
  const { flags } = await api("GET", `/v1/admin/flags?status=${encodeURIComponent(status)}`);
  return h("section", { class: "card" },
    h("form", { class: "row", onsubmit: (e) => { e.preventDefault(); void findByX(e.target.elements.x.value); } },
      h("input", { name: "x", placeholder: "X username, e.g. @name", autocomplete: "off", spellcheck: "false", "aria-label": "X username" }),
      h("button", { class: "secondary", type: "submit" }, "Find account")),
    h("div", { class: "row" }, h("h2", {}, "Risk flags"), select("status", ["open", "confirmed", "cleared"], status, setFilter("flags"))),
    table([
      { label: "Raised", render: (f) => when(f.created_at) },
      { label: "Account", render: (f) => userLink(f.user_id, f.handle) },
      { label: "Rule", render: (f) => f.kind },
      { label: "Severity", render: (f) => pill(f.severity) },
      { label: "Day", render: (f) => f.day, num: true },
      { label: "Detail", render: (f) => h("pre", { class: "mono" }, JSON.stringify(f.detail ?? {})) },
      { label: "", render: (f) => f.status !== "open" ? `by ${f.resolved_by ?? ""}` : h("div", { class: "row" },
        h("button", { class: "secondary", onclick: () => act("Clear flag", () => api("POST", `/v1/admin/flags/${f.id}/resolve`, { action: "clear" })) }, "Clear"),
        h("button", { onclick: () => act("Confirm flag", () => api("POST", `/v1/admin/flags/${f.id}/resolve`, { action: "confirm" })) }, "Confirm"),
        h("button", { class: "danger", onclick: () => requestBan(f.user_id, f.handle) }, "Request ban")) },
    ], flags, "No flags with this status."));
}

function requestBan(userId, handle) {
  const reason = ask(`Why ban ${handle}? A second admin must approve.`, { min: 5 });
  if (reason) act("Request ban", () => api("POST", "/v1/admin/bans", { userId, reason }));
}

async function viewBans() {
  const status = filter("bans", "pending");
  const { bans } = await api("GET", `/v1/admin/bans?status=${encodeURIComponent(status)}`);
  return h("section", { class: "card" },
    h("div", { class: "row" }, h("h2", {}, "Ban requests"), select("status", ["pending", "executed", "rejected"], status, setFilter("bans"))),
    h("p", { class: "muted" }, "A ban needs two admins: one requests it, a different one approves it."),
    table([
      { label: "Requested", render: (b) => when(b.created_at) },
      { label: "Account", render: (b) => userLink(b.target_user, b.handle) },
      { label: "Reason", render: (b) => b.reason },
      { label: "Requested by", render: (b) => b.requested_by },
      { label: "Status", render: (b) => pill(b.status) },
      { label: "Decided by", render: (b) => b.approved_by ?? "" },
      { label: "", render: (b) => b.status !== "pending" ? "" : h("div", { class: "row" },
        h("button", {
          class: "danger",
          disabled: b.requested_by === state.admin,
          title: b.requested_by === state.admin ? "Another admin must approve your request" : "Ban this account",
          onclick: () => { if (window.confirm(`Ban ${b.handle}? Their unclaimed rewards are forfeited.`)) act("Approve ban", () => api("POST", `/v1/admin/bans/${b.id}/approve`, {})); },
        }, "Approve"),
        h("button", { class: "secondary", onclick: () => act("Reject ban", () => api("POST", `/v1/admin/bans/${b.id}/reject`, {})) },
          b.requested_by === state.admin ? "Withdraw" : "Reject")) },
    ], bans, "No ban requests with this status."));
}

async function viewAppeals() {
  const { appeals } = await api("GET", "/v1/admin/appeals");
  return h("section", { class: "card" },
    h("h2", {}, "Open appeals"),
    h("p", { class: "muted" }, "Upholding clears the account's open holds. It does not lift a ban."),
    table([
      { label: "Sent", render: (a) => when(a.created_at) },
      { label: "Account", render: (a) => userLink(a.user_id, a.handle) },
      { label: "Message", render: (a) => h("pre", {}, a.message) },
      { label: "Response", render: (a) => {
        const box = h("textarea", { "aria-label": "Response to the user", maxlength: "2000" });
        const decide = (decision) => {
          const response = box.value.trim();
          if (response.length < 5) return setStatus("Write a response of at least 5 characters.", "error");
          act(`Appeal ${decision}`, () => api("POST", `/v1/admin/appeals/${a.id}/resolve`, { decision, response }));
        };
        return h("div", {}, box, h("div", { class: "row" },
          h("button", { onclick: () => decide("upheld") }, "Uphold"),
          h("button", { class: "secondary", onclick: () => decide("denied") }, "Deny")));
      } },
    ], appeals, "No open appeals."));
}

async function viewSettlements() {
  const { settlements } = await api("GET", "/v1/admin/settlements");
  return h("section", { class: "card" },
    h("h2", {}, "Daily settlements"),
    table([
      { label: "Day", render: (s) => s.day, num: true },
      { label: "Status", render: (s) => pill(s.status) },
      { label: "Total entitled (LONG)", render: (s) => units(s.total_entitled), num: true },
      { label: "Root", render: (s) => mono(short(s.root), s.root) },
      { label: "Data hash", render: (s) => mono(short(s.data_hash), s.data_hash) },
      { label: "Transaction", render: (s) => mono(short(s.tx_hash), s.tx_hash) },
      { label: "Alerts", render: (s) => {
        const alerts = s.stats?.alerts ?? [];
        return alerts.length ? h("pre", { class: "mono" }, alerts.join("\n")) : h("span", { class: "muted" }, "none");
      } },
      { label: "Stats", render: (s) => {
        const { alerts: _alerts, ...rest } = s.stats ?? {};
        return h("details", {}, h("summary", {}, "show"), h("pre", { class: "mono" }, JSON.stringify(rest, null, 1)));
      } },
    ], settlements, "No settlements yet."));
}

async function paymentConfig() {
  if (!state.payCfg) state.payCfg = await api("GET", "/v1/admin/payments/config");
  return state.payCfg;
}
const tokenOf = (cfg, address) => (cfg.tokens ?? []).find((t) => t.address.toLowerCase() === String(address ?? "").toLowerCase());
const money = (cfg, amount, token) => {
  const t = tokenOf(cfg, token);
  return t ? `${units(amount, t.decimals)} ${t.symbol}` : `${amount} (token ${short(token)})`;
};

function orderForm(cfg) {
  const f = {
    customer: h("input", { name: "customer", required: "required", maxlength: "200" }),
    product: h("select", { name: "product" }, cfg.products.map((p) => h("option", { value: p }, p))),
    token: h("select", { name: "token" }, cfg.tokens.map((t) => h("option", { value: t.symbol }, t.symbol))),
    amount: h("input", { name: "amount", inputmode: "decimal", placeholder: "1500.00", required: "required" }),
    days: h("input", { name: "days", type: "number", min: "1", max: "30", value: "7" }),
    description: h("textarea", { name: "description", maxlength: "2000", required: "required" }),
  };
  const result = h("div", {});
  const form = h("form", {
    class: "form",
    onsubmit: (e) => {
      e.preventDefault();
      act("Create order", async () => {
        const o = await api("POST", "/v1/admin/orders", {
          customer: f.customer.value, product: f.product.value, description: f.description.value,
          token: f.token.value, amount: f.amount.value.trim(), expiresInDays: Number(f.days.value),
        });
        state.lastOrder = o;
      });
    },
  },
  h("label", {}, "Customer", f.customer), h("label", {}, "Product", f.product), h("label", {}, "Token", f.token),
  h("label", {}, "Amount", f.amount), h("label", {}, "Expires in (days)", f.days),
  h("label", { class: "wide" }, "Description (shown to the payer)", f.description),
  h("div", {}, h("button", { type: "submit" }, "Create order")));
  if (state.lastOrder) {
    const o = state.lastOrder;
    const t = cfg.tokens.find((x) => x.symbol === o.token);
    result.append(h("div", { class: "card" },
      h("strong", {}, "New order. Send the payer this order ID and status link:"),
      h("pre", { class: "mono" }, `${o.orderId}\n${location.origin}/v1/orders/${o.orderId}\nAmount: ${t ? units(o.amount, t.decimals) : o.amount} ${o.token}, expires ${when(o.expiresAt)} UTC`),
      h("details", {}, h("summary", {}, "Payment call"), h("pre", { class: "mono" }, JSON.stringify(o.pay, null, 1)))));
  }
  return h("div", {}, form, result);
}

async function viewOrders() {
  const cfg = await paymentConfig();
  if (!cfg.enabled) return h("section", { class: "card" }, h("h2", {}, "Orders"), h("p", { class: "empty" }, "Payments are not configured on this server."));
  const status = filter("orders", "review");
  const { orders } = await api("GET", `/v1/admin/orders?status=${encodeURIComponent(status)}`);
  const resolve = (o, action) => {
    const note = ask(action === "accept" ? "Why accept this payment?" : "Refund note:", { min: 5 });
    if (!note) return;
    const body = { action, note };
    if (action === "refunded") {
      const tx = ask("Refund transaction hash (sent by the treasury multisig):", { pattern: TX, hint: "That is not a transaction hash." });
      if (!tx) return;
      body.refundTx = tx;
    }
    act(action === "accept" ? "Accept order" : "Record refund", () => api("POST", `/v1/admin/orders/${o.id}/resolve`, body));
  };
  return h("div", {},
    h("section", { class: "card" }, h("h2", {}, "New order"),
      h("p", { class: "muted" }, `Paid on chain ${cfg.chainId} through ${cfg.router}; funds go to the treasury ${cfg.treasury}. No product may change mining rewards.`),
      orderForm(cfg)),
    h("section", { class: "card" },
      h("div", { class: "row" }, h("h2", {}, "Orders"), select("status", ["review", "open", "paid", "refunded", "cancelled"], status, setFilter("orders"))),
      table([
        { label: "Created", render: (o) => when(o.created_at) },
        { label: "Customer", render: (o) => o.customer },
        { label: "Product", render: (o) => o.product },
        { label: "Price", render: (o) => money(cfg, o.amount, o.token), num: true },
        { label: "Status", render: (o) => [pill(o.status), o.review_reason ? [" ", pill(o.review_reason)] : null] },
        { label: "Paid", render: (o) => o.tx_hash ? [money(cfg, o.paid_amount, o.paid_token), " ", explorerTx(o.paid_chain_id ?? cfg.chainId, o.tx_hash)] : "" },
        { label: "Order ID", render: (o) => mono(short(o.order_id), o.order_id) },
        { label: "Expires", render: (o) => when(o.expires_at) },
        { label: "", render: (o) => h("div", { class: "row" },
          o.status === "open" ? h("button", { class: "secondary", onclick: () => { if (window.confirm("Cancel this order?")) act("Cancel order", () => api("POST", `/v1/admin/orders/${o.id}/cancel`, {})); } }, "Cancel") : null,
          o.status === "review" && o.review_reason !== "wrong_treasury" && o.product !== "mining_boost" ? h("button", { onclick: () => resolve(o, "accept") }, "Accept") : null,
          o.status === "review" || o.status === "paid" ? h("button", { class: "secondary", onclick: () => resolve(o, "refunded") }, "Record refund") : null) },
      ], orders, "No orders with this status.")));
}

async function viewPayments() {
  const cfg = await paymentConfig();
  if (!cfg.enabled) return h("section", { class: "card" }, h("h2", {}, "Payments"), h("p", { class: "empty" }, "Payments are not configured on this server."));
  const outcome = filter("payments", "all");
  const q = outcome === "all" ? "" : `?outcome=${encodeURIComponent(outcome)}`;
  const { payments } = await api("GET", `/v1/admin/payments${q}`);
  return h("section", { class: "card" },
    h("div", { class: "row" }, h("h2", {}, "Payments seen on chain"),
      select("outcome", ["all", "activated", "underpaid", "wrong_token", "late", "unknown_order", "not_open", "wrong_treasury"], outcome, setFilter("payments"))),
    table([
      { label: "Block time", render: (p) => when(p.block_time) },
      { label: "Outcome", render: (p) => pill(p.outcome) },
      { label: "Amount", render: (p) => money(cfg, p.amount, p.token), num: true },
      { label: "Payer", render: (p) => mono(short(p.payer), p.payer) },
      { label: "Chain", render: (p) => String(p.chain_id) === String(cfg.chainId) ? "BSC" : "LONGYU" },
      { label: "Transaction", render: (p) => explorerTx(p.chain_id, p.tx_hash) },
      { label: "Order ID", render: (p) => mono(short(p.order_id), p.order_id) },
      { label: "Refund", render: (p) => p.refund_tx ? [explorerTx(p.chain_id, p.refund_tx), ` by ${p.refunded_by}`]
        : (p.outcome === "unknown_order" || p.outcome === "not_open") ? h("button", { class: "secondary", onclick: () => {
          const tx = ask("Refund transaction hash (sent by the treasury multisig):", { pattern: TX, hint: "That is not a transaction hash." });
          if (tx) act("Record refund", () => api("POST", `/v1/admin/payments/${p.id}/refunded`, { refundTx: tx }));
        } }, "Record refund") : "" },
    ], payments, "No payments with this outcome."));
}

async function viewUser() {
  const { user: u, flags, appeals, walletChanges } = await api("GET", `/v1/admin/users/${encodeURIComponent(state.userId)}`);
  const field = (label, value) => h("div", {}, h("div", { class: "muted" }, label), h("div", {}, value));
  return h("div", {},
    h("section", { class: "card" },
      h("div", { class: "row" }, h("h2", {}, u.handle), u.banned ? pill("banned") : null,
        h("button", { class: "secondary", onclick: () => { state.tab = "flags"; render(); } }, "Back"),
        u.banned ? null : h("button", { class: "danger", onclick: () => requestBan(u.id, u.handle) }, "Request ban")),
      h("div", { class: "form" },
        field("Account ID", mono(u.id)), field("Tier", `T${u.tier}`), field("Country", u.country ?? "unknown"),
        field("Joined", when(u.created_at)), field("Mining days", u.mining_days), field("Last mined day", u.last_mined_day ?? "never"),
        field("Devices", u.devices), field("Wallet", mono(u.wallet ?? "none")))),
    h("section", { class: "card" }, h("h2", {}, "Flags"), table([
      { label: "Raised", render: (f) => when(f.created_at) }, { label: "Rule", render: (f) => f.kind },
      { label: "Severity", render: (f) => pill(f.severity) }, { label: "Status", render: (f) => pill(f.status) },
      { label: "Detail", render: (f) => h("pre", { class: "mono" }, JSON.stringify(f.detail ?? {})) },
    ], flags, "No flags.")),
    h("section", { class: "card" }, h("h2", {}, "Wallet changes"), table([
      { label: "When", render: (w) => when(w.created_at) }, { label: "From", render: (w) => mono(w.from_address) },
      { label: "To", render: (w) => mono(w.to_address) }, { label: "From day", render: (w) => w.effective_day, num: true },
    ], walletChanges, "No wallet changes.")),
    h("section", { class: "card" }, h("h2", {}, "Appeals"), table([
      { label: "Sent", render: (a) => when(a.created_at) }, { label: "Message", render: (a) => h("pre", {}, a.message) },
      { label: "Status", render: (a) => pill(a.status) }, { label: "Response", render: (a) => a.response ?? "" },
    ], appeals, "No appeals.")));
}

// -------------------------------------------------------------------- nodes

const count = (v) => (Number.isFinite(Number(v)) ? Number(v).toLocaleString("en-US") : "–");
/** Account ids pasted one per line (or separated by commas or spaces), each once. */
const idsFrom = (text) => [...new Set(String(text ?? "").split(/[\s,]+/).map((s) => s.trim()).filter(Boolean))];

/** A list of who gets a free Node and who gets 30% off one, made here or by the admins' own tooling; a second admin approves it. */
function allocationForm() {
  const free = h("textarea", { name: "free", "aria-label": "Account ids for a free Node, one per line", spellcheck: "false" });
  const discount = h("textarea", { name: "discount", "aria-label": "Account ids for 30% off one Node, one per line", spellcheck: "false" });
  return h("details", {}, h("summary", {}, "Paste a new list"),
    h("form", {
      class: "form",
      onsubmit: (e) => {
        e.preventDefault();
        const body = { free: idsFrom(free.value), discount: idsFrom(discount.value) };
        if (!body.free.length && !body.discount.length) return setStatus("Paste at least one account id.", "error");
        if (window.confirm(`Make a list of ${count(body.free.length)} free Nodes and ${count(body.discount.length)} discounts? A different admin must approve it.`)) {
          act("Make allocation list", () => api("POST", "/v1/admin/nodes/allocations", body));
        }
      },
    },
    h("label", {}, "Free Node (account ids, one per line)", free),
    h("label", {}, "30% off one Node (account ids, one per line)", discount),
    h("div", {}, h("button", { type: "submit" }, "Make the list"))));
}

async function viewNodes() {
  let overview;
  try {
    overview = await api("GET", "/v1/admin/nodes");
  } catch (e) {
    if (e instanceof ApiError && e.message.startsWith("nodes_off")) return h("section", { class: "card" }, h("h2", {}, "Nodes"), h("p", { class: "empty" }, "LONGYU Nodes are switched off on this server (NODES_ENABLED)."));
    throw e;
  }
  const figure = (label, value) => h("div", {}, h("div", { class: "muted" }, label), h("strong", { class: "num" }, value));
  const lists = overview.allocations ?? [];
  return h("div", {},
    h("section", { class: "card" },
      h("h2", {}, "Nodes"),
      h("div", { class: "figures" },
        figure("Nodes made", count(overview.licences)),
        figure("Free Nodes claimed", `${count(overview.free?.claimed)} of ${count(overview.free?.cap)}`),
        figure("Servers running Nodes", count(overview.nodes?.active)),
        figure("Servers waiting for approval", count(overview.nodes?.pending)),
        figure("Servers online now", count(overview.nodes?.online)))),
    h("section", { class: "card" },
      h("h2", {}, "Allocation lists"),
      h("p", { class: "muted" }, "A list takes effect once a second admin approves it. Until then nobody is offered anything from it."),
      table([
        { label: "Made", render: (a) => when(a.createdAt) },
        { label: "Status", render: (a) => (a.status === "approved" ? "Approved" : "Waiting for a second admin") },
        { label: "Free", render: (a) => count(a.free), num: true },
        { label: "30% off", render: (a) => count(a.discount), num: true },
        { label: "Made by", render: (a) => a.requestedBy ?? "" },
        { label: "Approved by", render: (a) => a.approvedBy ?? "" },
        { label: "", render: (a) => a.status !== "pending" ? "" : h("button", {
          disabled: a.requestedBy === state.admin,
          title: a.requestedBy === state.admin ? "Another admin must approve your list" : "Approve this list",
          onclick: () => { if (window.confirm(`Approve this list? ${count(a.free)} accounts are offered a free Node and ${count(a.discount)} get 30% off one Node.`)) act("Approve allocation list", () => api("POST", `/v1/admin/nodes/allocations/${encodeURIComponent(a.id)}/approve`, {})); },
        }, "Approve") },
      ], lists, "No allocation lists yet."),
      allocationForm()));
}

// ------------------------------------------------------------------ monitor

const GROUPS = ["Chain", "Bridge", "Governance", "Mining", "Services", "Users"];
const LABEL = { critical: "Critical", warn: "Warning", ok: "OK" };
const ORDER = { critical: 0, warn: 1, ok: 2 };

async function readHealth() {
  const res = await fetch("/v1/admin/health", { headers: authHeaders(), credentials: "same-origin", cache: "no-store" });
  if (res.status === 401) {
    signOut("Your session ended. Please sign in again.");
    throw new ApiError("unauthorized");
  }
  return res.json(); // 503 still carries the report
}

async function viewHealth() {
  const health = state.health ?? (await readHealth());
  state.health = health;
  const checks = [...(health.checks ?? [])];
  const bad = checks.filter((c) => c.status !== "ok");
  const head = h("div", { class: "row" },
    h("h2", {}, "Monitor"),
    h("span", { class: `level ${health.status}` }, bad.length ? `${bad.filter((c) => c.status === "critical").length} critical, ${bad.filter((c) => c.status === "warn").length} warnings` : "Everything is OK"),
    h("span", { class: "muted" }, `checked ${when(health.checkedAt)} UTC, every 30 seconds`),
    h("button", { class: "secondary", onclick: async () => { state.health = await readHealth(); render(); } }, "Check now"),
    "Notification" in window && Notification.permission !== "granted"
      ? h("button", { class: "secondary", onclick: async () => { await Notification.requestPermission(); render(); } }, "Allow desktop alerts")
      : null);
  const drift = checks.find((c) => c.name === "contract settings" && c.status === "critical");
  const accept = drift
    ? h("div", { class: "card alert critical" },
      h("strong", {}, "A contract setting changed."),
      h("p", {}, "If you or the other founders did not make this change, treat it as an attack: pause the bridge with the Safe and contact the team. If it was planned, accept it so the monitor watches the new values."),
      h("button", { class: "danger", onclick: () => { if (window.confirm("Accept the current contract settings as the new baseline?")) act("Accept contract settings", () => api("POST", "/v1/admin/monitor/accept", {})); } }, "It was us: accept"))
    : null;
  const groups = GROUPS.map((g) => {
    const rows = checks.filter((c) => (c.group ?? "Services") === g).sort((a, b) => ORDER[a.status] - ORDER[b.status]);
    if (!rows.length) return null;
    return h("section", { class: "card" },
      h("h3", {}, g),
      table([
        { label: "Check", render: (c) => c.name },
        { label: "Status", render: (c) => h("span", { class: `level ${c.status}` }, LABEL[c.status] ?? c.status) },
        { label: "Detail", render: (c) => c.detail },
      ], rows));
  });
  return h("div", {}, h("section", { class: "card" }, head), accept, groups);
}

// ------------------------------------------------------------------- alerts

const alerts = { seen: "", silenced: "", timer: null, audio: null };

function beep() {
  try {
    alerts.audio ??= new AudioContext();
    const ctx = alerts.audio;
    for (const [at, freq] of [[0, 880], [0.25, 660], [0.5, 880]]) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, ctx.currentTime + at);
      gain.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + at + 0.22);
      osc.connect(gain).connect(ctx.destination);
      osc.start(ctx.currentTime + at);
      osc.stop(ctx.currentTime + at + 0.24);
    }
  } catch {
    // No sound available.
  }
}

function showAlerts(health) {
  const bad = (health.checks ?? []).filter((c) => c.status !== "ok").sort((a, b) => ORDER[a.status] - ORDER[b.status]);
  const key = bad.map((c) => `${c.group}/${c.name}:${c.status}`).join("|");
  const box = $("alert");
  const critical = bad.filter((c) => c.status === "critical");
  document.title = bad.length ? `(${bad.length}) LONGYU Admin` : "LONGYU Admin";
  if (!bad.length) {
    box.hidden = true;
    alerts.seen = "";
    return;
  }
  box.hidden = false;
  box.className = `alert-bar ${critical.length ? "critical" : "warn"}`;
  box.replaceChildren(
    h("strong", {}, critical.length ? `${critical.length} critical issue${critical.length > 1 ? "s" : ""}` : `${bad.length} warning${bad.length > 1 ? "s" : ""}`),
    h("ul", {}, bad.slice(0, 6).map((c) => h("li", {}, `${LABEL[c.status]} · ${c.group ?? ""} · ${c.name}: ${c.detail}`))),
    h("div", { class: "row" },
      h("button", { class: "secondary", onclick: () => { state.tab = "health"; render(); } }, "Open the monitor"),
      alerts.silenced === key ? h("span", { class: "muted" }, "Sound off until something changes") :
        h("button", { class: "secondary", onclick: () => { alerts.silenced = key; showAlerts(health); } }, "Silence")));
  // Something new: sound and a desktop notification, once per change.
  if (key !== alerts.seen) {
    const fresh = alerts.seen === "" || bad.some((c) => !alerts.seen.includes(`${c.group}/${c.name}:${c.status}`));
    alerts.seen = key;
    if (fresh && alerts.silenced !== key) {
      if (critical.length) beep();
      if ("Notification" in window && Notification.permission === "granted") {
        const first = bad[0];
        new Notification(critical.length ? "LONGYU: critical issue" : "LONGYU: warning", { body: `${first.name}: ${first.detail}`.slice(0, 180), tag: "longyu-monitor" });
      }
    }
  }
}

async function poll() {
  if (!state.token) return;
  try {
    state.health = await readHealth();
    showAlerts(state.health);
    if (state.tab === "health") render();
  } catch (e) {
    if (!(e instanceof ApiError)) {
      $("alert").hidden = false;
      $("alert").className = "alert-bar critical";
      $("alert").replaceChildren(h("strong", {}, "The monitor cannot be reached."), h("p", {}, "The API may be down. Check it now."));
      beep();
    }
  }
}

function startPolling() {
  clearInterval(alerts.timer);
  alerts.timer = setInterval(poll, 30_000);
  poll();
}

// ------------------------------------------------------------------- access

async function viewAccess() {
  const { logins, sessions } = await api("GET", "/v1/admin/access");
  return h("div", {},
    h("section", { class: "card" },
      h("div", { class: "row" }, h("h2", {}, "Signed-in sessions"),
        h("button", { class: "danger", onclick: () => { if (window.confirm("Sign out every admin session, this one too?")) act("Sign out everywhere", async () => { await api("POST", "/v1/admin/sessions/revoke", {}); signOut("Every session was signed out."); }); } }, "Sign out everywhere")),
      h("p", { class: "muted" }, "A session lasts a few hours. Sign out everywhere if a key or a phone may be lost."),
      table([
        { label: "Admin", render: (s) => `${s.admin}${s.current ? " (this tab)" : ""}` },
        { label: "From", render: (s) => mono(s.ip) },
        { label: "Signed in", render: (s) => when(s.created_at) },
        { label: "Ends", render: (s) => when(s.expires_at) },
      ], sessions, "No session.")),
    h("section", { class: "card" },
      h("h2", {}, "Sign-in attempts"),
      table([
        { label: "When", render: (l) => when(l.at) },
        { label: "Admin", render: (l) => l.admin ?? "unknown key" },
        { label: "From", render: (l) => mono(l.ip) },
        { label: "Result", render: (l) => h("span", { class: `level ${l.ok ? "ok" : "critical"}` }, l.ok ? "Signed in" : `Refused (${l.reason})`) },
      ], logins, "No attempts yet.")));
}

const VIEWS = { health: viewHealth, access: viewAccess, flags: viewFlags, bans: viewBans, appeals: viewAppeals, settlements: viewSettlements, orders: viewOrders, payments: viewPayments, nodes: viewNodes, user: viewUser };

// ------------------------------------------------------------- app shell

function signOut(message) {
  // The session is ended on the server too, when there is one.
  if (state.token) fetch("/v1/admin/logout", { method: "POST", headers: authHeaders(), credentials: "same-origin" }).catch(() => undefined);
  state.token = "";
  state.admin = "";
  state.payCfg = null;
  state.health = null;
  clearInterval(alerts.timer);
  $("alert").hidden = true;
  document.title = "LONGYU Admin";
  try {
    sessionStorage.removeItem(SESSION_STORE);
  } catch {
    // ignore
  }
  renderLogin(message);
}

function renderLogin(message) {
  $("who").textContent = "";
  $("signout").hidden = true;
  setStatus(message ?? "", message ? "error" : "");
  const key = h("input", { type: "password", autocomplete: "off", "aria-label": "Admin key", placeholder: "Admin key" });
  const code = h("input", { type: "text", inputmode: "numeric", autocomplete: "one-time-code", maxlength: "6", pattern: "[0-9]{6}", "aria-label": "Code from the authenticator app", placeholder: "6-digit code" });
  $("app").replaceChildren(h("section", { class: "card login" },
    h("h2", {}, "Sign in"),
    h("p", { class: "muted" }, "Your admin key and the 6-digit code from your authenticator app. The session lasts a few hours and ends when this tab closes."),
    h("form", { class: "login-form", onsubmit: async (e) => {
      e.preventDefault();
      setStatus("Signing in…");
      try {
        const res = await fetch("/v1/admin/login", { method: "POST", headers: { "content-type": "application/json" }, credentials: "same-origin", cache: "no-store", body: JSON.stringify({ key: key.value.trim(), code: code.value.trim() }) });
        const json = await res.json().catch(() => ({}));
        key.value = "";
        code.value = "";
        if (!res.ok) return setStatus(res.status === 429 ? "Too many attempts. Wait 15 minutes, then try again." : "Sign-in refused: check the key and the code.", "error");
        state.token = json.token;
        await signIn();
      } catch (err) {
        if (!(err instanceof ApiError && err.message === "unauthorized")) setStatus("Sign-in failed: " + err.message, "error");
      }
    } }, key, code, h("button", { type: "submit" }, "Sign in"))));
  key.focus();
}

async function signIn() {
  const { admin } = await api("GET", "/v1/admin/me");
  state.admin = admin;
  try {
    sessionStorage.setItem(SESSION_STORE, state.token);
  } catch {
    // ignore
  }
  $("who").textContent = "signed in as " + admin;
  $("signout").hidden = false;
  setStatus("");
  await render();
  startPolling();
}

async function render() {
  const nav = h("nav", { class: "tabs" }, TABS.map(([id, label]) =>
    h("button", { type: "button", "aria-current": state.tab === id ? "page" : null, onclick: () => { state.tab = id; render(); } }, label)));
  const body = h("div", {}, h("p", { class: "muted" }, "Loading…"));
  $("app").replaceChildren(nav, body);
  try {
    body.replaceChildren(await VIEWS[state.tab]());
  } catch (e) {
    if (e instanceof ApiError && e.message === "unauthorized") return;
    body.replaceChildren(h("p", { class: "status error show" }, `Could not load: ${e.message}`));
  }
}

$("signout").addEventListener("click", () => signOut());
if (state.token) signIn().catch(() => signOut("Please sign in again."));
else renderLogin();
