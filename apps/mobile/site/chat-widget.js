// LONGYU Node Support chat widget — a floating bubble that opens an AI chat panel.
// Injected by the mine site's server.mjs; calls the API's /v1/node-chat streaming endpoint.
(function () {
  "use strict";
  var API = document.currentScript && document.currentScript.dataset.api;
  if (!API) return;
  if (window.location.pathname !== "/node") return;

  var Z = 2147483640;
  var BRAND = "#3b82f6";
  var BRAND_DARK = "#2563eb";
  var msgs = [];
  var open = false;
  var busy = false;

  // --- styles ---
  var style = document.createElement("style");
  style.textContent = [
    "#lyu-chat-fab{position:fixed;bottom:24px;right:24px;width:56px;height:56px;border-radius:50%;background:" + BRAND + ";color:#fff;border:none;cursor:pointer;box-shadow:0 4px 12px rgba(0,0,0,.25);display:flex;align-items:center;justify-content:center;z-index:" + Z + ";transition:transform .15s,background .15s}",
    "#lyu-chat-fab:hover{background:" + BRAND_DARK + ";transform:scale(1.08)}",
    "#lyu-chat-fab svg{width:28px;height:28px;fill:currentColor}",
    "#lyu-chat-panel{position:fixed;bottom:92px;right:24px;width:380px;max-width:calc(100vw - 32px);height:520px;max-height:calc(100vh - 120px);background:#fff;border-radius:16px;box-shadow:0 8px 32px rgba(0,0,0,.18);display:none;flex-direction:column;overflow:hidden;z-index:" + Z + ";font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif}",
    "#lyu-chat-panel.open{display:flex}",
    "#lyu-chat-head{padding:16px 20px;background:" + BRAND + ";color:#fff;font-size:15px;font-weight:600;display:flex;align-items:center;gap:10px;flex-shrink:0}",
    "#lyu-chat-head svg{width:20px;height:20px;fill:currentColor;flex-shrink:0}",
    "#lyu-chat-close{background:none;border:none;color:#fff;cursor:pointer;margin-left:auto;padding:4px;line-height:1;font-size:20px;opacity:.8}",
    "#lyu-chat-close:hover{opacity:1}",
    "#lyu-chat-body{flex:1;overflow-y:auto;padding:16px;display:flex;flex-direction:column;gap:12px;background:#f8fafc}",
    ".lyu-msg{max-width:85%;padding:10px 14px;border-radius:12px;font-size:14px;line-height:1.5;word-break:break-word;white-space:pre-wrap}",
    ".lyu-msg a{color:" + BRAND + ";text-decoration:underline}",
    ".lyu-msg code{background:rgba(0,0,0,.06);padding:1px 5px;border-radius:4px;font-size:13px;font-family:'SF Mono',Menlo,monospace}",
    ".lyu-msg pre{background:rgba(0,0,0,.06);padding:10px 12px;border-radius:8px;overflow-x:auto;margin:6px 0;font-size:13px;font-family:'SF Mono',Menlo,monospace;white-space:pre-wrap}",
    ".lyu-msg pre code{background:none;padding:0}",
    ".lyu-user{align-self:flex-end;background:" + BRAND + ";color:#fff;border-bottom-right-radius:4px}",
    ".lyu-ai{align-self:flex-start;background:#fff;color:#1e293b;border:1px solid #e2e8f0;border-bottom-left-radius:4px}",
    ".lyu-typing{align-self:flex-start;background:#fff;color:#94a3b8;border:1px solid #e2e8f0;border-radius:12px;border-bottom-left-radius:4px;padding:10px 14px;font-size:14px}",
    "#lyu-chat-input-wrap{display:flex;padding:12px 16px;gap:8px;background:#fff;border-top:1px solid #e2e8f0;flex-shrink:0}",
    "#lyu-chat-input{flex:1;border:1px solid #e2e8f0;border-radius:10px;padding:10px 14px;font-size:14px;outline:none;resize:none;font-family:inherit;line-height:1.4;min-height:20px;max-height:100px}",
    "#lyu-chat-input:focus{border-color:" + BRAND + "}",
    "#lyu-chat-send{background:" + BRAND + ";color:#fff;border:none;border-radius:10px;padding:0 16px;cursor:pointer;font-size:14px;font-weight:600;flex-shrink:0;transition:background .15s}",
    "#lyu-chat-send:hover{background:" + BRAND_DARK + "}",
    "#lyu-chat-send:disabled{opacity:.5;cursor:default}",
    "#lyu-chat-welcome{text-align:center;color:#64748b;font-size:13px;padding:20px 10px;line-height:1.6}",
    "#lyu-chat-welcome strong{color:#1e293b;font-size:15px;display:block;margin-bottom:6px}",
    "@media(max-width:480px){#lyu-chat-panel{bottom:0;right:0;width:100vw;height:100vh;max-height:100vh;border-radius:0}#lyu-chat-fab{bottom:16px;right:16px}}"
  ].join("\n");
  document.head.appendChild(style);

  // --- floating button ---
  var fab = document.createElement("button");
  fab.id = "lyu-chat-fab";
  fab.setAttribute("aria-label", "Node Support");
  fab.innerHTML = '<svg viewBox="0 0 24 24"><path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm0 14H5.17L4 17.17V4h16v12z"/><path d="M7 9h2v2H7zm4 0h2v2h-2zm4 0h2v2h-2z"/></svg>';
  document.body.appendChild(fab);

  // --- panel ---
  var panel = document.createElement("div");
  panel.id = "lyu-chat-panel";
  panel.innerHTML = [
    '<div id="lyu-chat-head">',
    '<svg viewBox="0 0 24 24"><path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2z"/></svg>',
    'Node Support',
    '<button id="lyu-chat-close">&times;</button>',
    '</div>',
    '<div id="lyu-chat-body">',
    '<div id="lyu-chat-welcome"><strong>LONGYU Node Support</strong>Ask anything about setting up, running or troubleshooting your LONGYU Node.</div>',
    '</div>',
    '<div id="lyu-chat-input-wrap">',
    '<textarea id="lyu-chat-input" placeholder="Ask about Nodes..." rows="1"></textarea>',
    '<button id="lyu-chat-send">Send</button>',
    '</div>'
  ].join("");
  document.body.appendChild(panel);

  var body = document.getElementById("lyu-chat-body");
  var input = document.getElementById("lyu-chat-input");
  var sendBtn = document.getElementById("lyu-chat-send");

  fab.onclick = function () {
    open = !open;
    panel.classList.toggle("open", open);
    if (open) input.focus();
  };

  document.getElementById("lyu-chat-close").onclick = function () {
    open = false;
    panel.classList.remove("open");
  };

  // auto-resize textarea
  input.addEventListener("input", function () {
    this.style.height = "auto";
    this.style.height = Math.min(this.scrollHeight, 100) + "px";
  });

  input.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
  });

  sendBtn.onclick = send;

  function addMsg(role, text) {
    var welcome = document.getElementById("lyu-chat-welcome");
    if (welcome) welcome.remove();
    var el = document.createElement("div");
    el.className = "lyu-msg " + (role === "user" ? "lyu-user" : "lyu-ai");
    el.innerHTML = renderMd(text);
    body.appendChild(el);
    body.scrollTop = body.scrollHeight;
    return el;
  }

  function renderMd(text) {
    return text
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/```([\s\S]*?)```/g, function (_, c) { return "<pre><code>" + c.trim() + "</code></pre>"; })
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\n/g, "<br>");
  }

  function send() {
    if (busy) return;
    var text = input.value.trim();
    if (!text) return;
    input.value = "";
    input.style.height = "auto";
    msgs.push({ role: "user", content: text });
    addMsg("user", text);
    busy = true;
    sendBtn.disabled = true;

    var typing = document.createElement("div");
    typing.className = "lyu-typing";
    typing.textContent = "Thinking…";
    body.appendChild(typing);
    body.scrollTop = body.scrollHeight;

    var aiText = "";
    var aiEl = null;

    fetch(API + "/v1/node-chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: msgs.slice(-20) })
    }).then(function (res) {
      if (!res.ok || !res.body) throw new Error("not ok");
      var reader = res.body.getReader();
      var dec = new TextDecoder();
      var buf = "";

      function read() {
        return reader.read().then(function (r) {
          if (r.done) return finish();
          buf += dec.decode(r.value, { stream: true });
          var lines = buf.split("\n");
          buf = lines.pop() || "";
          for (var i = 0; i < lines.length; i++) {
            var line = lines[i];
            if (line.indexOf("data: ") !== 0) continue;
            var data = line.slice(6);
            if (data === "[DONE]") return finish();
            try {
              var evt = JSON.parse(data);
              if (evt.text) {
                if (!aiEl) {
                  typing.remove();
                  aiEl = addMsg("assistant", "");
                  aiText = "";
                }
                aiText += evt.text;
                aiEl.innerHTML = renderMd(aiText);
                body.scrollTop = body.scrollHeight;
              }
              if (evt.error) {
                typing.remove();
                addMsg("assistant", "Sorry, I’m not available right now. Please try again in a moment.");
                return finish();
              }
            } catch (e) { /* skip */ }
          }
          return read();
        });
      }

      return read();
    }).catch(function () {
      typing.remove();
      addMsg("assistant", "Sorry, I couldn’t connect. Please check your internet and try again.");
      finish();
    });

    function finish() {
      if (typing.parentNode) typing.remove();
      if (aiText) msgs.push({ role: "assistant", content: aiText });
      busy = false;
      sendBtn.disabled = false;
    }
  }
})();
