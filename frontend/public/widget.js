/**
 * Spirit Monkey Chat Widget — standalone, dependency-free embed script.
 *
 * Usage (on any third-party site):
 *   <script
 *     src="https://your-dashboard-host/widget.js"
 *     data-api-base="https://your-api-host"
 *     data-agent-slug="my-agent-slug"
 *     data-api-key="agapi_xxxxxxxxxxxx"
 *     data-agent-name="Support Bot"
 *     async
 *   ></script>
 *
 * Or point straight at the endpoint instead of base+slug:
 *     data-endpoint="https://your-api-host/api/v1/agent-api/my-agent-slug/chat"
 *
 * Optional (invalid values fall back to safe defaults):
 *   data-brand-color      hex colour, "#rgb" or "#rrggbb" (data-primary-color is the legacy alias)
 *   data-logo-url         https:// image shown in the header
 *   data-welcome-message  plain text, max 300 characters
 *   data-position         "bottom-right" | "bottom-left"
 *   data-launcher-image-url  https:// image (e.g. transparent PNG) shown as-is as the chat
 *                         launcher instead of the round icon; falls back to the icon if it fails to load
 *   data-launcher-width   launcher image width in px, default 130, clamped 80-200 (max 130 on phones)
 *   data-quick-replies    up to 4 suggested first messages shown as buttons under the welcome
 *                         message, separated by "|", e.g. "Pricing|Free trial|Talk to a human"
 *                         (each max 40 characters; clicking one sends it as the visitor's message)
 *
 * "Chat on WhatsApp": when the assistant's owner has a WhatsApp number set (server-side, per
 * assistant), the chat API returns it with each reply and a small button appears that opens
 * wa.me with the visitor's last question pre-filled. Nothing to configure on the page.
 *
 * "Powered by Spirit Monkey": a small link at the bottom of the chat. It cannot be switched off
 * from the page; a Spirit Monkey admin can hide it per assistant (server-side setting).
 *
 * Page API (available once this script has loaded; safe to call any time after that):
 *   window.SpiritMonkeyChat.open()       open the chat panel
 *   window.SpiritMonkeyChat.close()      close it
 *   window.SpiritMonkeyChat.send(text)   open the chat and send `text` as the visitor's message
 *                                        (plain text, max 500 characters). Returns false if the
 *                                        text is empty or a reply is still being awaited.
 * Example:  <button onclick="SpiritMonkeyChat.send('fee kati ho?')">Ask about fees</button>
 *
 * The conversation id is kept in localStorage for 24 hours from when the
 * conversation started, so a page reload continues the same conversation.
 * If storage is blocked the widget still works, just without that memory.
 */
(function () {
  "use strict";

  var currentScript = document.currentScript;
  if (!currentScript) {
    // Fallback for browsers/loaders that don't set currentScript (e.g. async injection
    // after the fact) — grab the last <script src="*widget.js"> on the page.
    var scripts = document.getElementsByTagName("script");
    for (var i = scripts.length - 1; i >= 0; i--) {
      if (/widget\.js(\?|$)/.test(scripts[i].src)) {
        currentScript = scripts[i];
        break;
      }
    }
  }

  var cfg = (currentScript && currentScript.dataset) || {};

  var API_KEY = cfg.apiKey || "";
  var ENDPOINT =
    cfg.endpoint ||
    (cfg.apiBase && cfg.agentSlug
      ? cfg.apiBase.replace(/\/$/, "") + "/api/v1/agent-api/" + cfg.agentSlug + "/chat"
      : "");
  var DEFAULT_COLOR = "#4f46e5";
  var DEFAULT_WELCOME_MESSAGE = "Hi! How can I help you today?";
  var WELCOME_MAX_LENGTH = 300;

  // Only "#rgb" / "#rrggbb" — the value is interpolated into CSS, so nothing else is allowed through.
  function sanitizeColor(value) {
    var v = typeof value === "string" ? value.trim() : "";
    return /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(v) ? v : "";
  }

  function sanitizeHttpsUrl(value) {
    if (typeof value !== "string" || !value.trim()) return "";
    try {
      var url = new URL(value.trim());
      return url.protocol === "https:" ? url.href : "";
    } catch (e) {
      return "";
    }
  }

  // Plain text only (always inserted with textContent). Strips control characters
  // other than newlines and truncates to WELCOME_MAX_LENGTH characters.
  function sanitizeText(value, maxLength) {
    if (typeof value !== "string") return "";
    var v = value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, "").trim();
    if (v.length > maxLength) {
      var cut = maxLength - 1;
      var code = v.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) cut--; // don't split a surrogate pair (emoji)
      v = v.slice(0, cut) + "…";
    }
    return v;
  }

  // Whole pixels ("150" or "150px"), clamped to 80-200; anything else gives the 130px default.
  function parseLauncherWidth(value) {
    var match = typeof value === "string" ? /^\s*(\d+)\s*(?:px)?\s*$/i.exec(value) : null;
    if (!match) return 130;
    return Math.min(200, Math.max(80, parseInt(match[1], 10)));
  }

  var QUICK_REPLY_MAX = 4;
  var QUICK_REPLY_MAX_LENGTH = 40;

  // "Pricing|Free trial" -> ["Pricing", "Free trial"]. Plain text only (rendered with textContent).
  function parseQuickReplies(value) {
    if (typeof value !== "string") return [];
    var out = [];
    var parts = value.split("|");
    for (var i = 0; i < parts.length && out.length < QUICK_REPLY_MAX; i++) {
      var label = sanitizeText(parts[i].replace(/\n/g, " "), QUICK_REPLY_MAX_LENGTH);
      if (label && out.indexOf(label) === -1) out.push(label);
    }
    return out;
  }

  // Digits only, 8-15 of them (international format without "+"), or "" if it isn't a phone number.
  function sanitizeWhatsAppNumber(value) {
    var digits = typeof value === "string" ? value.replace(/[^0-9]/g, "") : "";
    return digits.length >= 8 && digits.length <= 15 ? digits : "";
  }

  var AGENT_NAME = cfg.agentName || "Chat";
  var WELCOME_MESSAGE = sanitizeText(cfg.welcomeMessage, WELCOME_MAX_LENGTH) || DEFAULT_WELCOME_MESSAGE;
  var PRIMARY_COLOR = sanitizeColor(cfg.brandColor) || sanitizeColor(cfg.primaryColor) || DEFAULT_COLOR;
  var LOGO_URL = sanitizeHttpsUrl(cfg.logoUrl);
  var LAUNCHER_IMAGE_URL = sanitizeHttpsUrl(cfg.launcherImageUrl);
  var LAUNCHER_WIDTH = parseLauncherWidth(cfg.launcherWidth);
  var POSITION = cfg.position === "bottom-left" ? "bottom-left" : "bottom-right";
  var QUICK_REPLIES = parseQuickReplies(cfg.quickReplies);
  var REQUEST_TIMEOUT_MS = 60000;
  // Settings the server decides per assistant (branding line, WhatsApp number): .../chat -> .../config
  var CONFIG_ENDPOINT = /\/chat\/?$/.test(ENDPOINT) ? ENDPOINT.replace(/\/chat\/?$/, "/config") : "";
  var CONFIG_TIMEOUT_MS = 8000;
  var PAGE_SEND_MAX_LENGTH = 500;

  var configError = "";
  if (!API_KEY) configError = "Missing data-api-key on the widget script tag.";
  else if (!ENDPOINT) configError = "Missing data-endpoint (or data-api-base + data-agent-slug) on the widget script tag.";
  if (configError) {
    console.error("[spirit-monkey-widget] " + configError);
  }

  var ERROR_MESSAGES = {
    400: "That message couldn't be sent — please rephrase and try again.",
    401: "This chat widget is misconfigured (invalid API key). Please contact the site owner.",
    403: "This chat is currently unavailable.",
    404: "This chat endpoint could not be found. Please contact the site owner.",
    429: "You're sending messages a bit too fast — please wait a moment and try again.",
    504: "The assistant is taking too long to respond. Please try again in a moment.",
  };
  var DEFAULT_ERROR_MESSAGE = "Something went wrong on our end. Please try again in a moment.";
  var NETWORK_ERROR_MESSAGE = "Couldn't reach the chat service. Please check your connection and try again.";
  var TIMEOUT_ERROR_MESSAGE = "That request took too long and was cancelled. Please try again.";
  var CONFIG_ERROR_MESSAGE = "This chat widget isn't configured correctly. Please contact the site owner.";
  var CAP_REACHED_MESSAGE = "Our assistant is unavailable right now, please contact us directly.";
  var CONVERSATION_EXPIRED_MESSAGE = "This conversation has expired. Please send your message again to start a new one.";
  // Matches the server's MAX_USER_MESSAGE_CHARS default; the server's limit is the one enforced.
  var MESSAGE_MAX_LENGTH = 1000;
  var MESSAGE_TOO_LONG_MESSAGE = "Your message is too long. Please keep it under 1,000 characters.";
  var DAILY_LIMIT_MESSAGE = "You've reached today's message limit for this chat. Please contact us directly or try again tomorrow.";

  // Conversation id survives page reloads for 24h from when the conversation started.
  // Every storage access is guarded: localStorage can be missing or throw (private
  // mode, blocked third-party storage, sandboxed iframes) and the widget must still work.
  var CONVERSATION_TTL_MS = 24 * 60 * 60 * 1000;
  var STORAGE_KEY = "spirit-monkey-widget:conversation:" + ENDPOINT;
  // Key used by earlier versions; still read so a conversation in progress survives the update.
  var LEGACY_STORAGE_KEY = "fagoon-widget:conversation:" + ENDPOINT;

  function getStorage() {
    try {
      return window.localStorage || null;
    } catch (e) {
      return null;
    }
  }

  function loadConversationId() {
    try {
      var storage = getStorage();
      if (!storage) return null;
      var saved = JSON.parse(storage.getItem(STORAGE_KEY) || storage.getItem(LEGACY_STORAGE_KEY) || "null");
      if (saved && typeof saved.id === "string" && typeof saved.expiresAt === "number" && saved.expiresAt > Date.now()) {
        return saved.id;
      }
      storage.removeItem(STORAGE_KEY);
      storage.removeItem(LEGACY_STORAGE_KEY);
    } catch (e) {}
    return null;
  }

  function saveConversationId(id) {
    try {
      var storage = getStorage();
      if (storage) storage.setItem(STORAGE_KEY, JSON.stringify({ id: id, expiresAt: Date.now() + CONVERSATION_TTL_MS }));
    } catch (e) {}
  }

  function clearConversationId() {
    conversationId = null;
    try {
      var storage = getStorage();
      if (storage) {
        storage.removeItem(STORAGE_KEY);
        storage.removeItem(LEGACY_STORAGE_KEY);
      }
    } catch (e) {}
  }

  var conversationId = ENDPOINT ? loadConversationId() : null;

  // A random id for this browser, sent with each message. With the IP address it lets the server
  // apply per-visitor spam limits. It identifies nothing about the person.
  var SESSION_STORAGE_KEY = "spirit-monkey-widget:session";
  function newSessionId() {
    try {
      if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID().replace(/-/g, "");
    } catch (e) {}
    return (Date.now().toString(36) + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)).slice(0, 32);
  }
  var visitorSessionId = (function () {
    try {
      var storage = getStorage();
      var saved = storage && storage.getItem(SESSION_STORAGE_KEY);
      if (saved && /^[A-Za-z0-9_-]{8,64}$/.test(saved)) return saved;
      var created = newSessionId();
      if (storage) storage.setItem(SESSION_STORAGE_KEY, created);
      return created;
    } catch (e) {
      return newSessionId();
    }
  })();
  var inFlight = false;

  var host = document.createElement("div");
  host.id = "spirit-monkey-widget-host";
  var shadow = host.attachShadow({ mode: "open" });

  var style = document.createElement("style");
  style.textContent =
    ":host{all:initial}" +
    "*{box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','Nirmala UI','Noto Sans Devanagari',Roboto,Helvetica,Arial,sans-serif}" +
    ".fw-root{position:fixed;" + (POSITION === "bottom-left" ? "left:20px" : "right:20px") + ";bottom:20px;z-index:2147483000}" +
    ".fw-bubble{width:60px;height:60px;border-radius:50%;background:" + PRIMARY_COLOR + ";border:none;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.25);display:flex;align-items:center;justify-content:center;color:#fff;transition:transform .15s ease}" +
    ".fw-bubble:hover{transform:scale(1.06)}" +
    ".fw-bubble svg{width:28px;height:28px}" +
    ".fw-panel{position:absolute;bottom:74px;" + (POSITION === "bottom-left" ? "left:0" : "right:0") + ";width:340px;max-width:calc(100vw - 40px);height:480px;max-height:calc(100vh - 120px);background:#fff;border-radius:14px;box-shadow:0 12px 40px rgba(0,0,0,.2);display:none;flex-direction:column;overflow:hidden}" +
    ".fw-panel.fw-open{display:flex}" +
    ".fw-header{background:" + PRIMARY_COLOR + ";color:#fff;padding:14px 16px;display:flex;align-items:center;justify-content:space-between;flex:0 0 auto}" +
    ".fw-header-brand{display:flex;align-items:center;gap:8px;min-width:0}" +
    ".fw-logo{width:24px;height:24px;border-radius:4px;object-fit:contain;background:#fff;flex:0 0 auto}" +
    ".fw-header-title{font-weight:600;font-size:15px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
    ".fw-close{background:none;border:none;color:#fff;cursor:pointer;font-size:20px;line-height:1;padding:4px;opacity:.9}" +
    ".fw-close:hover{opacity:1}" +
    ".fw-messages-wrap{flex:1 1 auto;min-height:0;position:relative;display:flex;flex-direction:column}" +
    ".fw-messages{flex:1 1 auto;min-height:0;overflow-y:auto;padding:14px;display:flex;flex-direction:column;gap:10px;background:#f7f7f8;overscroll-behavior:contain}" +
    ".fw-scroll-down{position:absolute;left:50%;bottom:10px;transform:translateX(-50%);width:34px;height:34px;border-radius:50%;border:none;" +
    "background:" + PRIMARY_COLOR + ";color:#fff;font-size:18px;line-height:1;cursor:pointer;display:none;align-items:center;justify-content:center;" +
    "box-shadow:0 2px 10px rgba(0,0,0,.25);padding:0;z-index:2}" +
    ".fw-scroll-down.fw-show{display:flex}" +
    ".fw-scroll-down:focus-visible{outline:2px solid #fff;outline-offset:-4px}" +
    ".fw-msg{max-width:80%;padding:9px 12px;border-radius:12px;font-size:13.5px;line-height:1.4;white-space:pre-wrap;word-wrap:break-word}" +
    ".fw-msg-user{align-self:flex-end;background:" + PRIMARY_COLOR + ";color:#fff;border-bottom-right-radius:3px}" +
    ".fw-msg-bot{align-self:flex-start;background:#fff;color:#1f2937;border:1px solid #e5e7eb;border-bottom-left-radius:3px}" +
    ".fw-msg-bot ul,.fw-msg-bot ol{margin:4px 0;padding-left:18px}" +
    ".fw-msg-bot li{margin:2px 0}" +
    ".fw-msg-bot a{color:" + PRIMARY_COLOR + ";text-decoration:underline;word-break:break-word}" +
    ".fw-chips{align-self:flex-start;display:flex;flex-wrap:wrap;gap:6px;max-width:100%}" +
    ".fw-chip{background:#fff;color:" + PRIMARY_COLOR + ";border:1px solid " + PRIMARY_COLOR + ";border-radius:999px;padding:6px 12px;font-size:13px;line-height:1.2;cursor:pointer;transition:background .15s ease,color .15s ease}" +
    ".fw-chip:hover,.fw-chip:focus-visible{background:" + PRIMARY_COLOR + ";color:#fff;outline:none}" +
    ".fw-handoff{flex:0 0 auto;display:none;padding:8px 10px 0 10px;background:#fff;border-top:1px solid #e5e7eb}" +
    ".fw-handoff.fw-show{display:block}" +
    ".fw-handoff.fw-show + .fw-input-row{border-top:none}" +
    ".fw-whatsapp{display:flex;align-items:center;justify-content:center;gap:6px;width:100%;padding:7px 10px;border-radius:10px;background:#e7f8ee;color:#0b6b3a;border:1px solid #bfe8d0;font-size:13px;font-weight:600;text-decoration:none;cursor:pointer}" +
    ".fw-whatsapp:hover,.fw-whatsapp:focus-visible{background:#d5f2e2;outline:none}" +
    ".fw-whatsapp svg{width:15px;height:15px;flex:0 0 auto}" +
    ".fw-powered{flex:0 0 auto;display:none;padding:0 10px 7px 10px;background:#fff;text-align:center;font-size:11px;line-height:1.2;color:#9ca3af}" +
    ".fw-powered.fw-show{display:block}" +
    ".fw-powered a{color:#6b7280;text-decoration:none;font-weight:600}" +
    ".fw-powered a:hover,.fw-powered a:focus-visible{color:#374151;text-decoration:underline;outline:none}" +
    ".fw-input-row.fw-has-powered{padding-bottom:6px}" +
    ".fw-msg-error{align-self:flex-start;background:#fef2f2;color:#b91c1c;border:1px solid #fecaca;border-bottom-left-radius:3px}" +
    ".fw-msg-typing{align-self:flex-start;background:#fff;border:1px solid #e5e7eb;border-bottom-left-radius:3px;padding:11px 14px;display:flex;gap:4px}" +
    ".fw-dot{width:6px;height:6px;border-radius:50%;background:#9ca3af;animation:fw-blink 1.2s infinite ease-in-out}" +
    ".fw-dot:nth-child(2){animation-delay:.2s}.fw-dot:nth-child(3){animation-delay:.4s}" +
    "@keyframes fw-blink{0%,80%,100%{opacity:.3}40%{opacity:1}}" +
    ".fw-input-row{flex:0 0 auto;display:flex;gap:8px;padding:10px;border-top:1px solid #e5e7eb;background:#fff}" +
    ".fw-input{flex:1;resize:none;border:1px solid #d1d5db;border-radius:10px;padding:9px 11px;font-size:13.5px;max-height:80px;outline:none}" +
    ".fw-input:focus{border-color:" + PRIMARY_COLOR + "}" +
    ".fw-send{background:" + PRIMARY_COLOR + ";border:none;color:#fff;border-radius:10px;width:38px;height:38px;flex:0 0 auto;cursor:pointer;display:flex;align-items:center;justify-content:center}" +
    ".fw-send:disabled{opacity:.5;cursor:not-allowed}" +
    ".fw-send svg{width:17px;height:17px}" +
    // Phones: the chat fills the screen (dvh follows the on-screen keyboard), and 16px inputs stop iOS zooming in.
    "@media (max-width:480px){" +
    ".fw-panel.fw-open{position:fixed;top:0;left:0;right:0;bottom:0!important;width:100%;max-width:none;height:100%;height:100dvh;max-height:none!important;border-radius:0;z-index:1}" +
    ".fw-header{padding:16px}" +
    ".fw-close{font-size:26px;padding:4px 8px}" +
    ".fw-msg{max-width:88%;font-size:15px}" +
    ".fw-input{font-size:16px}" +
    ".fw-chip{font-size:14px;padding:8px 14px}" +
    "}" +
    "@media (prefers-reduced-motion:reduce){.fw-dot{animation:none;opacity:.6}.fw-bubble,.fw-chip{transition:none}}" +
    (LAUNCHER_IMAGE_URL
      ? // Image launcher: the client's image as-is — no circle, background or shadow.
        ".fw-bubble.fw-launcher-image{width:var(--fw-launcher-width);height:auto;padding:0;border-radius:0;background:transparent;box-shadow:none;display:block;line-height:0;transition:transform .15s ease}" +
        ".fw-bubble.fw-launcher-image:hover{transform:scale(1.04)}" +
        ".fw-bubble.fw-launcher-image:focus-visible{outline:2px solid " + PRIMARY_COLOR + ";outline-offset:3px}" +
        ".fw-launcher-img{display:block;width:100%;height:auto}" +
        "@media (max-width:480px){.fw-bubble.fw-launcher-image{max-width:130px}}" +
        "@media (prefers-reduced-motion:reduce){.fw-bubble.fw-launcher-image{transition:none}.fw-bubble.fw-launcher-image:hover{transform:none}}"
      : "");
  shadow.appendChild(style);

  var root = document.createElement("div");
  root.className = "fw-root";

  var bubble = document.createElement("button");
  bubble.className = "fw-bubble";
  bubble.setAttribute("aria-label", "Open chat");
  bubble.type = "button";
  var LAUNCHER_ICON_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>';
  bubble.innerHTML = LAUNCHER_ICON_SVG;

  var panel = document.createElement("div");
  panel.className = "fw-panel";

  var header = document.createElement("div");
  header.className = "fw-header";
  var headerTitle = document.createElement("div");
  headerTitle.className = "fw-header-title";
  headerTitle.textContent = AGENT_NAME;
  var headerBrand = document.createElement("div");
  headerBrand.className = "fw-header-brand";
  if (LOGO_URL) {
    var logo = document.createElement("img");
    logo.className = "fw-logo";
    logo.alt = "";
    logo.referrerPolicy = "no-referrer";
    logo.addEventListener("error", function () {
      logo.remove();
    });
    logo.src = LOGO_URL;
    headerBrand.appendChild(logo);
  }
  headerBrand.appendChild(headerTitle);
  var closeBtn = document.createElement("button");
  closeBtn.className = "fw-close";
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", "Close chat");
  closeBtn.textContent = "×";
  header.appendChild(headerBrand);
  header.appendChild(closeBtn);

  var messages = document.createElement("div");
  messages.className = "fw-messages";
  var messagesWrap = document.createElement("div");
  messagesWrap.className = "fw-messages-wrap";
  // "↓": shown only while there is content below the visible part of the conversation.
  var scrollDownBtn = document.createElement("button");
  scrollDownBtn.type = "button";
  scrollDownBtn.className = "fw-scroll-down";
  scrollDownBtn.setAttribute("aria-label", "Scroll to the latest message");
  scrollDownBtn.textContent = "\u2193";
  messagesWrap.appendChild(messages);
  messagesWrap.appendChild(scrollDownBtn);

  var inputRow = document.createElement("div");
  inputRow.className = "fw-input-row";
  var input = document.createElement("textarea");
  input.className = "fw-input";
  input.setAttribute("rows", "1");
  input.setAttribute("placeholder", "Type a message…");
  input.setAttribute("maxlength", String(MESSAGE_MAX_LENGTH));
  var sendBtn = document.createElement("button");
  sendBtn.className = "fw-send";
  sendBtn.type = "button";
  sendBtn.setAttribute("aria-label", "Send message");
  sendBtn.innerHTML =
    '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M2 21l21-9L2 3v7l15 2-15 2z"/></svg>';
  inputRow.appendChild(input);
  inputRow.appendChild(sendBtn);

  // "Chat on WhatsApp" row, hidden until the API says the owner has a WhatsApp number.
  var handoffRow = document.createElement("div");
  handoffRow.className = "fw-handoff";
  var whatsappLink = document.createElement("a");
  whatsappLink.className = "fw-whatsapp";
  whatsappLink.target = "_blank";
  whatsappLink.rel = "noopener noreferrer";
  whatsappLink.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg>';
  var whatsappLabel = document.createElement("span");
  whatsappLabel.textContent = "Chat on WhatsApp";
  whatsappLink.appendChild(whatsappLabel);
  handoffRow.appendChild(whatsappLink);

  panel.appendChild(header);
  panel.appendChild(messagesWrap);
  panel.appendChild(handoffRow);
  panel.appendChild(inputRow);

  // "Powered by Spirit Monkey". Shown unless the server says this assistant hides it; there is
  // deliberately no data attribute for it. The campaign tag tells us which client site sent the visitor.
  var poweredRow = document.createElement("div");
  poweredRow.className = "fw-powered";
  var poweredLink = document.createElement("a");
  poweredLink.target = "_blank";
  poweredLink.rel = "noopener";
  poweredLink.textContent = "Spirit Monkey";
  var clientHost = "";
  try {
    clientHost = String(window.location.hostname || "").toLowerCase().slice(0, 100);
  } catch (e) {}
  poweredLink.href =
    "https://spirit-monkey.com/?utm_source=widget&utm_medium=referral&utm_campaign=" + encodeURIComponent(clientHost || "unknown");
  poweredRow.appendChild(document.createTextNode("Powered by "));
  poweredRow.appendChild(poweredLink);
  panel.appendChild(poweredRow);

  function setBranding(visible) {
    if (visible) {
      poweredRow.classList.add("fw-show");
      inputRow.classList.add("fw-has-powered");
    } else {
      poweredRow.classList.remove("fw-show");
      inputRow.classList.remove("fw-has-powered");
    }
  }

  // Optional image launcher. Stays the same <button> (focus, aria-label, click
  // handling), only its contents and styling change.
  var imageLauncher = false;

  // The panel normally sits 74px up (60px icon + 14px gap). An image launcher is
  // usually taller, so lift the panel above it instead of letting it cover the image.
  function positionPanel() {
    if (imageLauncher) {
      var launcherHeight = bubble.offsetHeight;
      panel.style.bottom = launcherHeight + 14 + "px";
      panel.style.maxHeight = "calc(100vh - " + (launcherHeight + 60) + "px)";
    } else {
      panel.style.bottom = "";
      panel.style.maxHeight = "";
    }
  }

  function useIconLauncher() {
    imageLauncher = false;
    bubble.classList.remove("fw-launcher-image");
    bubble.style.removeProperty("--fw-launcher-width");
    bubble.innerHTML = LAUNCHER_ICON_SVG;
    positionPanel();
  }

  if (LAUNCHER_IMAGE_URL) {
    imageLauncher = true;
    bubble.classList.add("fw-launcher-image");
    bubble.style.setProperty("--fw-launcher-width", LAUNCHER_WIDTH + "px");
    bubble.textContent = "";
    var launcherImg = document.createElement("img");
    launcherImg.className = "fw-launcher-img";
    launcherImg.alt = AGENT_NAME;
    launcherImg.draggable = false;
    launcherImg.referrerPolicy = "no-referrer";
    launcherImg.addEventListener("load", positionPanel);
    launcherImg.addEventListener("error", useIconLauncher);
    launcherImg.src = LAUNCHER_IMAGE_URL;
    bubble.appendChild(launcherImg);
    window.addEventListener("resize", positionPanel);
  }

  root.appendChild(panel);
  root.appendChild(bubble);
  shadow.appendChild(root);

  function escapeHtml(str) {
    return str
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  // Minimal, safe Markdown -> HTML for bot replies. Escapes everything first
  // (so this is never a vector for injected HTML/scripts), then recognizes
  // just what LLM responses commonly use: **bold**, "- "/"* " bullet lists,
  // "1. " numbered lists, and line breaks. Not a full Markdown parser.
  function formatMessage(text) {
    var lines = escapeHtml(String(text).replace(/\u0000/g, "")).split("\n");
    var parts = [];
    var listType = null;
    var listItems = [];

    function flushList() {
      if (listType) {
        parts.push("<" + listType + ">" + listItems.join("") + "</" + listType + ">");
        listType = null;
        listItems = [];
      }
    }

    // Links. The text is already HTML-escaped, and only http(s) URLs become links, so a reply
    // can never produce a javascript: link or break out of the href attribute.
    function anchor(url, label) {
      var href = /^https?:\/\//i.test(url) ? url : "https://" + url;
      return '<a href="' + href + '" target="_blank" rel="noopener noreferrer nofollow">' + label + "</a>";
    }

    function inline(line) {
      var held = [];
      function hold(html) {
        held.push(html);
        return "\u0000" + (held.length - 1) + "\u0000";
      }
      // [label](https://example.com)
      line = line.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, function (m, label, url) {
        return hold(anchor(url, label));
      });
      // Bare https://example.com or www.example.com (trailing punctuation stays outside the link).
      line = line.replace(/\b(?:https?:\/\/|www\.)[^\s<]+/gi, function (url) {
        var tail = "";
        var trimmed = /^(.*?)((?:&quot;|&#39;|&gt;|&lt;|[.,;:!?)\]*])+)$/.exec(url);
        if (trimmed) {
          url = trimmed[1];
          tail = trimmed[2];
        }
        if (!/^(?:https?:\/\/)?[^\s/]+\.[^\s/]{2,}/i.test(url)) return url + tail;
        return hold(anchor(url, url)) + tail;
      });
      line = line.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
      return line.replace(/\u0000(\d+)\u0000/g, function (m, index) {
        return held[+index];
      });
    }

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var bulletMatch = line.match(/^\s*[*-]\s+(.+)/);
      var numberedMatch = line.match(/^\s*\d+\.\s+(.+)/);
      var headingMatch = line.match(/^\s*#{1,6}\s+(.+)/);

      if (bulletMatch) {
        if (listType !== "ul") { flushList(); listType = "ul"; }
        listItems.push("<li>" + inline(bulletMatch[1]) + "</li>");
      } else if (numberedMatch) {
        if (listType !== "ol") { flushList(); listType = "ol"; }
        listItems.push("<li>" + inline(numberedMatch[1]) + "</li>");
      } else if (headingMatch) {
        flushList();
        parts.push("<strong>" + inline(headingMatch[1]) + "</strong>");
      } else {
        flushList();
        parts.push(inline(line));
      }
    }
    flushList();
    return parts.join("<br>");
  }

  // ---- Scrolling
  // The visitor's own messages always scroll to the bottom. A reply (or error) only moves the view
  // if the visitor was at the bottom: then a reply taller than the message area is shown from its
  // first line (8px below the top), and a shorter one scrolls to the bottom. Someone who scrolled
  // up to read older messages is never moved; the "↓" button shows there is more below.
  var NEAR_BOTTOM_PX = 24;
  var ANCHOR_GAP_PX = 8;

  function isNearBottom() {
    return messages.scrollHeight - messages.scrollTop - messages.clientHeight <= NEAR_BOTTOM_PX;
  }

  function updateScrollButton() {
    var below = messages.scrollHeight - messages.scrollTop - messages.clientHeight > 4;
    if (below) scrollDownBtn.classList.add("fw-show");
    else scrollDownBtn.classList.remove("fw-show");
  }

  function scrollToBottom(smooth) {
    var top = messages.scrollHeight;
    var reduceMotion = false;
    try {
      reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch (e) {}
    if (smooth && !reduceMotion && typeof messages.scrollTo === "function") {
      messages.scrollTo({ top: top, behavior: "smooth" });
      // Browsers can pause smooth scrolling (background tabs, throttled frames): finish the job.
      setTimeout(function () {
        if (!isNearBottom()) messages.scrollTop = messages.scrollHeight;
        updateScrollButton();
      }, 700);
    } else {
      messages.scrollTop = top;
    }
    updateScrollButton();
  }

  // Put a reply in view: long ones from their first line, short ones by scrolling to the bottom.
  function showReply(el) {
    var visible = messages.clientHeight - 2 * ANCHOR_GAP_PX;
    if (el.offsetHeight > visible) {
      var offset = el.getBoundingClientRect().top - messages.getBoundingClientRect().top;
      messages.scrollTop = messages.scrollTop + offset - ANCHOR_GAP_PX;
      updateScrollButton();
    } else {
      scrollToBottom(false);
    }
  }

  messages.addEventListener("scroll", updateScrollButton, { passive: true });
  scrollDownBtn.addEventListener("click", function () {
    scrollToBottom(true);
  });

  // plainText forces textContent even for bot-styled messages (used for the
  // site-supplied welcome message, which is never rendered as HTML).
  // wasAtBottom: whether the visitor was at the bottom before this reply (measured by the caller
  // when something else, like the typing indicator, changed the conversation first).
  function addMessage(text, kind, plainText, wasAtBottom) {
    var stick = wasAtBottom === undefined ? isNearBottom() : wasAtBottom;
    var el = document.createElement("div");
    el.className = "fw-msg " + (kind === "user" ? "fw-msg-user" : kind === "error" ? "fw-msg-error" : "fw-msg-bot");
    if (kind === "bot" && !plainText) {
      // Only LLM-generated replies get rendered as (escaped, constrained) HTML.
      el.innerHTML = formatMessage(text);
    } else {
      el.textContent = text; // user input and static error strings stay plain text.
    }
    messages.appendChild(el);
    if (kind === "user") scrollToBottom(false);
    else if (stick) showReply(el);
    else updateScrollButton();
    return el;
  }

  function addTypingIndicator() {
    var el = document.createElement("div");
    el.className = "fw-msg-typing";
    el.setAttribute("role", "status");
    el.setAttribute("aria-label", AGENT_NAME + " is typing");
    el.innerHTML = '<span class="fw-dot"></span><span class="fw-dot"></span><span class="fw-dot"></span>';
    var stick = isNearBottom();
    messages.appendChild(el);
    if (stick) scrollToBottom(false);
    else updateScrollButton();
    return el;
  }

  // Quick-reply buttons under the welcome message; they disappear once the visitor sends anything.
  var chipsEl = null;
  function removeQuickReplies() {
    if (chipsEl) {
      chipsEl.remove();
      chipsEl = null;
    }
  }
  function addQuickReplies() {
    if (!QUICK_REPLIES.length || chipsEl) return;
    chipsEl = document.createElement("div");
    chipsEl.className = "fw-chips";
    QUICK_REPLIES.forEach(function (label) {
      var chip = document.createElement("button");
      chip.type = "button";
      chip.className = "fw-chip";
      chip.textContent = label;
      chip.addEventListener("click", function () {
        sendMessage(label);
      });
      chipsEl.appendChild(chip);
    });
    var stick = isNearBottom();
    messages.appendChild(chipsEl);
    if (stick) scrollToBottom(false);
    else updateScrollButton();
  }

  // WhatsApp handoff: the link carries the visitor's latest question so they don't retype it.
  var lastVisitorMessage = "";
  var WHATSAPP_QUESTION_MAX = 300;
  var knownWhatsApp = ""; // last valid number the server gave us (from the config call or a reply)
  function showWhatsApp(number) {
    var digits = sanitizeWhatsAppNumber(number) || knownWhatsApp;
    if (!digits) {
      handoffRow.classList.remove("fw-show");
      return;
    }
    knownWhatsApp = digits;
    var question = sanitizeText(lastVisitorMessage, WHATSAPP_QUESTION_MAX);
    var text = question
      ? "Hi, I was chatting with " + AGENT_NAME + " on your website. My question: " + question
      : "Hi, I was chatting with " + AGENT_NAME + " on your website and would like to talk to someone.";
    whatsappLink.href = "https://wa.me/" + digits + "?text=" + encodeURIComponent(text);
    var stick = isNearBottom();
    handoffRow.classList.add("fw-show");
    if (stick) scrollToBottom(false);
    else updateScrollButton();
  }

  // Ask the server for this assistant's settings the first time the chat opens. The branding
  // line stays hidden only until the answer arrives (so it never flashes on a site that hides it);
  // if the request fails or times out, the line is shown.
  var configRequested = false;
  function loadServerConfig() {
    if (configRequested) return;
    configRequested = true;
    if (configError || !CONFIG_ENDPOINT || typeof fetch !== "function") {
      setBranding(true);
      return;
    }
    var settled = false;
    var timer = setTimeout(function () {
      if (!settled) {
        settled = true;
        setBranding(true);
      }
    }, CONFIG_TIMEOUT_MS);
    fetch(CONFIG_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": API_KEY },
      body: "{}",
    })
      .then(function (response) {
        if (!response.ok) throw new Error("config " + response.status);
        return response.json();
      })
      .then(function (data) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        setBranding(!(data && data.hide_branding === true));
        if (data && data.whatsapp) showWhatsApp(data.whatsapp);
      })
      .catch(function () {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        setBranding(true);
      });
  }

  function setBusy(busy) {
    inFlight = busy;
    sendBtn.disabled = busy;
    input.disabled = busy;
  }

  // Seconds from a Retry-After header (exposed by the server's CORS headers), or 0.
  function retryAfterSeconds(response) {
    var value = response && response.headers ? response.headers.get("Retry-After") : null;
    var seconds = parseInt(value, 10);
    return seconds > 0 ? seconds : 0;
  }

  function friendlyErrorFor(response, code, serverMessage) {
    if (code === "chat_cap_reached" || response.status === 402) return CAP_REACHED_MESSAGE;
    if (code === "conversation_not_found") return CONVERSATION_EXPIRED_MESSAGE;
    if (code === "message_too_long") return MESSAGE_TOO_LONG_MESSAGE;
    if (response.status === 429) {
      // Every limit (per visitor per minute / per day, per assistant) explains itself in the body.
      if (serverMessage) return serverMessage;
      if (code === "visitor_daily_limit") return DAILY_LIMIT_MESSAGE;
      var msg = ERROR_MESSAGES[429];
      var seconds = retryAfterSeconds(response);
      // A day-long wait reads oddly as seconds; only mention short ones.
      if (seconds && seconds <= 300) msg += " (try again in " + seconds + "s)";
      return msg;
    }
    if (code === "visitor_daily_limit") return DAILY_LIMIT_MESSAGE;
    if (ERROR_MESSAGES[response.status]) return ERROR_MESSAGES[response.status];
    return DEFAULT_ERROR_MESSAGE;
  }

  // The human-readable message of a structured error body {"detail": {"code", "message"}}, or "".
  function serverMessageFrom(detail) {
    var message = detail && typeof detail === "object" ? detail.message : "";
    if (typeof message !== "string") return "";
    message = message.trim();
    return message && message.length <= 500 ? message : "";
  }

  function sendMessage(text) {
    if (inFlight) return;
    if (configError) {
      addMessage(text, "user");
      addMessage(CONFIG_ERROR_MESSAGE, "error");
      return;
    }

    removeQuickReplies();
    lastVisitorMessage = text;
    addMessage(text, "user");
    setBusy(true);
    var typingEl = addTypingIndicator();

    var controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timeoutId = controller
      ? setTimeout(function () {
          controller.abort();
        }, REQUEST_TIMEOUT_MS)
      : null;

    var body = { message: text, session_id: visitorSessionId };
    if (conversationId) body.conversation_id = conversationId;

    fetch(ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": API_KEY,
      },
      body: JSON.stringify(body),
      signal: controller ? controller.signal : undefined,
    })
      .then(function (response) {
        if (timeoutId) clearTimeout(timeoutId);
        if (!response.ok) {
          // Structured errors carry {"detail": {"code": "..."}}; anything else has no code.
          return response
            .json()
            .catch(function () {
              return null;
            })
            .then(function (payload) {
              var detail = payload && payload.detail;
              throw {
                kind: "http",
                response: response,
                code: detail && typeof detail === "object" ? detail.code : null,
                message: serverMessageFrom(detail),
              };
            });
        }
        return response.json().catch(function () {
          throw { kind: "parse" };
        });
      })
      .then(function (data) {
        var stick = isNearBottom();
        typingEl.remove();
        if (data && data.conversation_id && data.conversation_id !== conversationId) {
          conversationId = data.conversation_id;
          saveConversationId(conversationId);
        }
        addMessage((data && data.response) || "", "bot", false, stick);
        showWhatsApp(data && data.handoff && data.handoff.whatsapp);
      })
      .catch(function (err) {
        var stick = isNearBottom();
        typingEl.remove();
        if (err && err.name === "AbortError") {
          addMessage(TIMEOUT_ERROR_MESSAGE, "error", false, stick);
        } else if (err && err.kind === "http") {
          if (err.code === "conversation_not_found") clearConversationId();
          addMessage(friendlyErrorFor(err.response, err.code, err.message), "error", false, stick);
        } else if (err && err.kind === "parse") {
          addMessage(DEFAULT_ERROR_MESSAGE, "error", false, stick);
        } else {
          // fetch() itself rejected: offline, DNS failure, CORS rejection, etc.
          addMessage(NETWORK_ERROR_MESSAGE, "error", false, stick);
        }
      })
      .then(function () {
        setBusy(false);
        input.focus();
      });
  }

  function handleSend() {
    var text = input.value.trim();
    if (!text) return;
    input.value = "";
    input.style.height = "auto";
    sendMessage(text);
  }

  sendBtn.addEventListener("click", handleSend);
  input.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  });
  input.addEventListener("input", function () {
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 80) + "px";
  });

  var opened = false;
  function openPanel() {
    opened = true;
    positionPanel();
    panel.classList.add("fw-open");
    bubble.setAttribute("aria-label", "Close chat");
    loadServerConfig();
    if (!messages.childElementCount) {
      if (configError) addMessage(CONFIG_ERROR_MESSAGE, "error");
      else {
        addMessage(WELCOME_MESSAGE, "bot", true);
        addQuickReplies();
      }
    }
    input.focus();
  }
  function closePanel() {
    opened = false;
    panel.classList.remove("fw-open");
    bubble.setAttribute("aria-label", "Open chat");
  }
  bubble.addEventListener("click", function () {
    if (opened) closePanel();
    else openPanel();
  });
  closeBtn.addEventListener("click", closePanel);

  // Page API (see the header comment). Only these three functions are exposed; text passed to
  // send() is treated exactly like something the visitor typed (plain text, never HTML).
  var pageApi = {
    open: function () {
      if (!opened) openPanel();
    },
    close: function () {
      if (opened) closePanel();
    },
    send: function (text) {
      var clean = sanitizeText(typeof text === "string" ? text : "", PAGE_SEND_MAX_LENGTH);
      if (!clean) return false;
      if (!opened) openPanel();
      if (inFlight) return false;
      sendMessage(clean);
      return true;
    },
  };
  try {
    window.SpiritMonkeyChat = pageApi;
  } catch (e) {}

  function mount() {
    document.body.appendChild(host);
  }
  if (document.body) mount();
  else document.addEventListener("DOMContentLoaded", mount);
})();
