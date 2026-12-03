// LONGYU Scan: small enhancements. Builds DOM with textContent only; never inserts HTML strings.
(() => {
  "use strict";

  // "/" focuses the search box.
  document.addEventListener("keydown", (e) => {
    const t = e.target;
    if (e.key === "/" && !(t instanceof HTMLInputElement) && !(t instanceof HTMLTextAreaElement)) {
      const input = document.querySelector(".search input");
      if (input) {
        e.preventDefault();
        input.focus();
      }
    }
  });

  // Copy buttons.
  document.addEventListener("click", async (e) => {
    const b = e.target instanceof Element ? e.target.closest("button.copy") : null;
    if (!b) return;
    // A button inside a summary copies; it does not open or close what the summary heads.
    if (b.closest("summary")) e.preventDefault();
    // data-copy-from names the element whose text is copied (a source file, an ABI).
    const from = b.getAttribute("data-copy-from");
    const source = from ? document.getElementById(from) : null;
    try {
      await navigator.clipboard.writeText(source ? source.textContent || "" : b.getAttribute("data-copy") || "");
      b.classList.add("done");
      setTimeout(() => b.classList.remove("done"), 1200);
    } catch {
      /* clipboard unavailable */
    }
  });

  // The menu closes on a tap outside it and on Escape.
  const menu = document.querySelector("details.menu");
  if (menu) {
    document.addEventListener("click", (e) => {
      if (menu.open && e.target instanceof Node && !menu.contains(e.target)) menu.open = false;
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") menu.open = false;
    });
  }

  // Adds this chain to the visitor's wallet.
  const add = document.getElementById("add-network");
  if (add) {
    const label = add.textContent;
    const say = (text) => {
      add.textContent = text;
      setTimeout(() => (add.textContent = label), 2500);
    };
    add.addEventListener("click", async () => {
      const wallet = window.ethereum;
      if (!wallet || typeof wallet.request !== "function") return say("No wallet in this browser");
      const symbol = add.getAttribute("data-symbol") || "";
      try {
        await wallet.request({
          method: "wallet_addEthereumChain",
          params: [{
            chainId: `0x${Number(add.getAttribute("data-chain-id")).toString(16)}`,
            chainName: add.getAttribute("data-chain-name") || "",
            nativeCurrency: { name: symbol, symbol, decimals: 18 },
            rpcUrls: [add.getAttribute("data-rpc") || ""],
            blockExplorerUrls: [location.origin],
          }],
        });
        say("Added");
      } catch {
        say("Not added");
      }
    });
  }

  // On a narrow screen the row of tabs scrolls sideways: start it where the open tab is.
  // The row is laid out again when the web font arrives, so it is placed once more then.
  const tab = document.querySelector(".tabs a.on");
  if (tab) {
    const place = () => {
      tab.parentElement.scrollLeft = tab.offsetLeft - tab.parentElement.offsetLeft - 16;
    };
    place();
    if (document.fonts) document.fonts.ready.then(place);
  }

  // The verification form: single-file settings show for a single file, and a file can be read into the source box.
  const form = document.getElementById("verify-form");
  if (form) {
    const format = document.getElementById("verify-format");
    const single = document.getElementById("verify-single");
    const source = document.getElementById("verify-source");
    const pick = document.getElementById("verify-file");
    const input = document.getElementById("verify-file-input");
    const note = document.getElementById("verify-note");
    const show = () => (single.hidden = format.value !== "solidity-single-file");
    format.addEventListener("change", show);
    show();
    pick.hidden = false;
    pick.addEventListener("click", () => input.click());
    input.addEventListener("change", async () => {
      const file = input.files && input.files[0];
      input.value = "";
      if (!file) return;
      if (file.size > Number(form.getAttribute("data-file-bytes"))) {
        note.textContent = "That file is too large";
        return;
      }
      try {
        source.value = await file.text();
        if (/.json$/i.test(file.name)) format.value = "solidity-standard-json-input";
        else if (/.sol$/i.test(file.name)) format.value = "solidity-single-file";
        show();
        note.textContent = file.name;
      } catch {
        note.textContent = "That file could not be read";
      }
    });
  }

  // Relative times stay current.
  const ago = (ts) => {
    const s = Math.max(0, Math.floor(Date.now() / 1000 - ts));
    if (s < 60) return `${s} s ago`;
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
    return `${Math.floor(s / 86400)} d ago`;
  };
  const tick = () => document.querySelectorAll("time[data-ts]").forEach((el) => (el.textContent = ago(Number(el.getAttribute("data-ts")))));
  setInterval(tick, 5000);

  // Home page: new blocks and transactions appear without a reload.
  const blocks = document.getElementById("feed-blocks");
  const txs = document.getElementById("feed-txs");
  const height = document.getElementById("stat-height");
  if (!blocks || !txs) return;
  const rows = Math.max(blocks.children.length, txs.children.length, 1);
  const hex = /^0x[0-9a-f]+$/;
  let labels = {};
  try {
    labels = JSON.parse(txs.getAttribute("data-labels") || "{}");
  } catch {
    /* no names */
  }
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const link = (href, text, cls) => {
    const a = el("a", cls, text);
    a.href = href;
    return a;
  };
  const short = (h, a, b) => (h.length > a + b + 2 ? `${h.slice(0, a)}…${h.slice(-b)}` : h);
  const time = (ts) => {
    const t = el("time", "", ago(ts));
    t.setAttribute("data-ts", String(ts));
    return t;
  };
  const units = (wei) => {
    const v = BigInt(wei);
    const whole = v / 10n ** 18n;
    const frac = (v % 10n ** 18n).toString().padStart(18, "0").slice(0, 6).replace(/0+$/, "");
    return `${whole.toLocaleString("en-US")}${frac ? `.${frac}` : ""}`;
  };
  // Written as the server writes it: two decimals, cut and not rounded.
  const percent = (part, whole) => {
    if (whole === 0n) return "0%";
    const s = ((part * 10000n) / whole).toString().padStart(3, "0");
    return `${s.slice(0, -2)}.${s.slice(-2)}%`;
  };
  const party = (word, address) => {
    const line = el("span");
    line.append(el("span", "muted", word), " ");
    if (typeof address === "string" && hex.test(address)) {
      const a = link(`/address/${address}`, typeof labels[address] === "string" ? labels[address] : short(address, 8, 6), "mono addr");
      a.title = address;
      line.append(a);
    } else line.append(el("span", "muted", "–"));
    return line;
  };
  const symbol = document.body.getAttribute("data-native") || "";
  let last = "";
  const refresh = async () => {
    try {
      const r = await fetch("/api/v1/home", { headers: { accept: "application/json" } });
      if (!r.ok) return;
      const d = await r.json();
      const top = d.blocks[0]?.hash || "";
      if (top === last) return;
      last = top;
      blocks.replaceChildren(...d.blocks.slice(0, rows).map((b) => {
        const li = el("li");
        const id = el("span", "id");
        id.append(link(`/block/${Number(b.number)}`, Number(b.number).toLocaleString("en-US")), time(Number(b.timestamp)));
        const side = el("span", "side");
        side.append(el("span", "", `${Number(b.tx_count).toLocaleString("en-US")} ${Number(b.tx_count) === 1 ? "txn" : "txns"}`), el("span", "muted", `Gas used ${percent(BigInt(b.gas_used), BigInt(b.gas_limit))}`));
        li.append(el("span", "tile bk"), id, side);
        return li;
      }));
      txs.replaceChildren(...d.txs.filter((t) => hex.test(t.hash)).slice(0, rows).map((t) => {
        const li = el("li");
        const id = el("span", "id");
        const a = link(`/tx/${t.hash}`, short(t.hash, 8, 6), "mono");
        a.title = t.hash;
        id.append(a, time(Number(t.timestamp)));
        const who = el("span", "who");
        who.append(party("From", t.from_address), party(t.contract_address ? "New" : "To", t.contract_address || t.to_address));
        li.append(el("span", "tile tx"), id, who, el("span", "amt num", `${units(t.value)} ${symbol}`));
        return li;
      }));
      if (height && d.blocks[0]) height.textContent = Number(d.blocks[0].number).toLocaleString("en-US");
    } catch {
      /* offline: try again on the next tick */
    }
  };
  setInterval(refresh, 4000);
})();

// The gas tracker reads its prices again every 15 seconds and counts down to the next read (same
// formatting as the server: format.ts formatGasPrice and pages.ts feeBnb).
(() => {
  const live = document.getElementById("gas-live");
  if (!live || typeof BigInt !== "function") return;
  const every = Number(live.getAttribute("data-every")) || 15;
  const group = (s) => s.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const units = (v, decimals, maxFraction) => {
    const base = 10n ** BigInt(decimals);
    const frac = (v % base).toString().padStart(decimals, "0").slice(0, maxFraction).replace(/0+$/, "");
    const whole = v / base;
    if (!frac && whole === 0n && v !== 0n) return `<0.${"0".repeat(Math.max(0, maxFraction - 1))}1`;
    return `${group(whole.toString())}${frac ? `.${frac}` : ""}`;
  };
  const gasPrice = (v) => (v >= 1000000000n ? `${units(v, 9, 2)} gwei` : v >= 100000n ? `${units(v, 9, 4)} gwei` : `${group(v.toString())} wei`);
  const fee = (v) => (v <= 0n ? "0" : units(v, 18, Math.min(18, Math.max(2, 18 - v.toString().length + 3))));
  const put = (key, text) => {
    const el = document.querySelector(`[data-gas="${key}"]`);
    if (el && el.textContent !== text) el.textContent = text;
  };
  let left = every;
  const read = async () => {
    try {
      const r = await fetch("/api/v1/gastracker", { cache: "no-store" });
      if (!r.ok) return;
      const g = await r.json();
      (g.tiers || []).forEach((t, i) => {
        put(`price-${i}`, gasPrice(BigInt(t.gasPrice)));
        put(`fee-${i}`, fee(BigInt(t.transferFee)));
      });
      if (g.block) {
        put("block", group(String(g.block)));
        const a = document.querySelector('[data-gas="block"]');
        if (a) a.setAttribute("href", `/block/${g.block}`);
      }
    } catch {
      /* the next read tries again */
    }
  };
  setInterval(() => {
    if (document.hidden) return;
    left -= 1;
    if (left <= 0) {
      left = every;
      read();
    }
    put("next", String(left));
  }, 1000);
})();
