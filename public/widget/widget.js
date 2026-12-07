(function () {
  if (window.__smsunmuktWidgetMounted) return;
  window.__smsunmuktWidgetMounted = true;

  var scriptEl =
    document.currentScript ||
    document.querySelector('script[data-widget-key]');
  if (!scriptEl) return;

  var PUBLIC_KEY = scriptEl.getAttribute("data-widget-key");
  var API_BASE =
    scriptEl.getAttribute("data-api-base") ||
    (scriptEl.src ? scriptEl.src.replace(/\/widget\.js.*$/, "/api/v1") : "");
  if (!PUBLIC_KEY || !API_BASE) return;

  var STORAGE_KEY = "smsunmukt_wgt_" + PUBLIC_KEY;

  function loadStoredTokens() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (_) {
      return {};
    }
  }

  function saveStoredTokens(data) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch (_) {}
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatTime(iso) {
    if (!iso) return "";
    try {
      var d = new Date(iso);
      return d.toLocaleTimeString("en-IN", {
        timeZone: "Asia/Kolkata",
        hour: "2-digit",
        minute: "2-digit",
        hour12: true,
      });
    } catch (_) {
      return "";
    }
  }

  var state = {
    open: false,
    bootstrapped: false,
    config: null,
    availability: { isOnline: true, reason: "open" },
    visitor: { identified: false },
    messages: [],
    unreadCount: 0,
    sending: false,
    error: "",
    eventSource: null,
    tokens: loadStoredTokens(),
  };

  var hostEl = document.createElement("div");
  hostEl.id = "smsunmukt-widget-root";
  document.body.appendChild(hostEl);
  var shadow = hostEl.attachShadow({ mode: "open" });

  function apiFetch(path, opts) {
    var headers = Object.assign(
      { "Content-Type": "application/json" },
      (opts && opts.headers) || {},
    );
    if (state.tokens.sessionToken) {
      headers["x-widget-session"] = state.tokens.sessionToken;
    }
    return fetch(API_BASE + "/public/widgets/" + PUBLIC_KEY + path, Object.assign({}, opts, { headers: headers }))
      .then(function (r) {
        return r.json().then(function (json) {
          if (!r.ok || !json.success) {
            throw new Error(json.error || json.message || "Request failed");
          }
          return json.data;
        });
      });
  }

  function connectEvents() {
    if (!state.tokens.sessionToken || typeof EventSource === "undefined") return;
    if (state.eventSource) {
      state.eventSource.close();
    }
    var url =
      API_BASE +
      "/public/widgets/" +
      PUBLIC_KEY +
      "/events?sessionToken=" +
      encodeURIComponent(state.tokens.sessionToken);
    var es = new EventSource(url);
    es.addEventListener("message", function (e) {
      try {
        var msg = JSON.parse(e.data);
        var exists = state.messages.some(function (m) {
          return m.timestamp === msg.timestamp && m.content === msg.content && m.sender === msg.sender;
        });
        if (!exists) {
          state.messages.push(msg);
          if (!state.open && msg.sender === "agent") {
            state.unreadCount += 1;
          }
          render();
          scrollToBottom();
        }
      } catch (_) {}
    });
    es.onerror = function () {
      es.close();
      setTimeout(connectEvents, 5000);
    };
    state.eventSource = es;
  }

  function scrollToBottom() {
    setTimeout(function () {
      var el = shadow.getElementById("sw-messages");
      if (el) el.scrollTop = el.scrollHeight;
    }, 50);
  }

  function isPageAllowed(cfg) {
    var path = window.location.pathname;
    var exc = (cfg.behavior && cfg.behavior.excludePages) || [];
    for (var i = 0; i < exc.length; i++) {
      if (exc[i] && path.indexOf(exc[i]) !== -1) return false;
    }
    var inc = (cfg.behavior && cfg.behavior.includePages) || [];
    if (inc.length > 0) {
      var matched = false;
      for (var j = 0; j < inc.length; j++) {
        if (inc[j] && path.indexOf(inc[j]) !== -1) matched = true;
      }
      if (!matched) return false;
    }
    if (cfg.behavior && cfg.behavior.showOnMobile === false && window.innerWidth < 768) {
      return false;
    }
    return true;
  }

  function render() {
    if (!state.config || !isPageAllowed(state.config)) {
      shadow.innerHTML = "";
      return;
    }

    var cfg = state.config;
    var app = cfg.appearance;
    var gen = cfg.general;
    var isLeft = app.launcherPosition === "bottom-left";
    var sizePx = app.launcherSize === "lg" ? 60 : app.launcherSize === "sm" ? 46 : 54;
    var showPreChat = cfg.preChat.enabled && !state.visitor.identified;

    var css =
      ":host { all: initial; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; }" +
      ".sw-container { position: fixed; bottom: " + app.edgeOffsetY + "px; " + (isLeft ? "left" : "right") + ": " + app.edgeOffsetX + "px; z-index: 2147483000; }" +
      ".sw-launcher { width: " + sizePx + "px; height: " + sizePx + "px; border-radius: 9999px; border: none; cursor: pointer; background: " + app.launcherBgColor + "; color: #fff; box-shadow: 0 8px 24px rgba(15,23,42,0.22); display: flex; align-items: center; justify-content: center; position: relative; transition: transform 0.15s ease; }" +
      ".sw-launcher:hover { transform: scale(1.05); }" +
      ".sw-badge { position: absolute; top: -4px; right: -4px; min-width: 18px; height: 18px; border-radius: 9999px; background: #ef4444; color: #fff; font-size: 11px; font-weight: 700; display: flex; align-items: center; justify-content: center; padding: 0 5px; }" +
      ".sw-window { width: min(" + app.desktopWidth + "px, calc(100vw - 24px)); height: min(" + app.desktopHeight + "px, calc(100vh - 96px)); background: #ffffff; border-radius: " + app.borderRadius + "px; box-shadow: 0 20px 50px rgba(15,23,42,0.22); border: 1px solid #e2e8f0; display: flex; flex-direction: column; overflow: hidden; margin-bottom: 12px; }" +
      ".sw-header { background: " + app.headerBgColor + "; color: #ffffff; padding: 14px 16px; display: flex; align-items: center; justify-content: space-between; gap: 10px; }" +
      ".sw-title { font-size: 15px; font-weight: 700; margin: 0; line-height: 1.25; }" +
      ".sw-sub { font-size: 11px; opacity: 0.85; margin-top: 2px; display: flex; align-items: center; gap: 6px; }" +
      ".sw-dot { width: 8px; height: 8px; border-radius: 9999px; display: inline-block; background: " + (state.availability.isOnline ? "#22c55e" : "#f59e0b") + "; }" +
      ".sw-close { background: rgba(255,255,255,0.14); border: none; color: #fff; width: 28px; height: 28px; border-radius: 8px; cursor: pointer; font-size: 16px; }" +
      ".sw-body { flex: 1; min-height: 0; overflow-y: auto; padding: 14px; background: #f8fafc; display: flex; flex-direction: column; gap: 10px; }" +
      ".sw-welcome { background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 12px; font-size: 13px; color: #1e293b; }" +
      ".sw-offline { background: #fffbeb; border: 1px solid #fde68a; border-radius: 10px; padding: 10px 12px; font-size: 12px; color: #92400e; }" +
      ".sw-form { background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 14px; display: flex; flex-direction: column; gap: 10px; }" +
      ".sw-label { font-size: 11px; font-weight: 600; color: #475569; margin-bottom: 3px; display: block; }" +
      ".sw-input { width: 100%; box-sizing: border-box; height: 34px; border-radius: 8px; border: 1px solid #cbd5e1; padding: 0 10px; font-size: 12px; color: #0f172a; }" +
      ".sw-btn { height: 36px; border-radius: 8px; border: none; background: " + app.primaryColor + "; color: #fff; font-size: 12px; font-weight: 600; cursor: pointer; }" +
      ".sw-msg-row { display: flex; flex-direction: column; max-width: 82%; }" +
      ".sw-msg-row.customer { align-self: flex-end; align-items: flex-end; }" +
      ".sw-msg-row.agent { align-self: flex-start; align-items: flex-start; }" +
      ".sw-bubble { padding: 9px 12px; border-radius: 14px; font-size: 13px; line-height: 1.4; word-break: break-word; }" +
      ".sw-msg-row.customer .sw-bubble { background: " + app.visitorBubbleColor + "; color: #fff; border-bottom-right-radius: 4px; }" +
      ".sw-msg-row.agent .sw-bubble { background: " + app.agentBubbleColor + "; color: " + app.textColor + "; border: 1px solid #e2e8f0; border-bottom-left-radius: 4px; }" +
      ".sw-time { font-size: 10px; color: #94a3b8; margin-top: 3px; }" +
      ".sw-footer { border-top: 1px solid #e2e8f0; background: #fff; padding: 10px 12px; display: flex; gap: 8px; align-items: center; }" +
      ".sw-composer { flex: 1; height: 36px; border-radius: 8px; border: 1px solid #cbd5e1; padding: 0 10px; font-size: 13px; outline: none; }" +
      ".sw-send { height: 36px; padding: 0 14px; border-radius: 8px; border: none; background: " + app.primaryColor + "; color: #fff; font-size: 12px; font-weight: 600; cursor: pointer; }" +
      ".sw-powered { text-align: center; font-size: 10px; color: #94a3b8; padding: 4px 8px 6px; background: #fff; }";

    var windowHtml = "";
    if (state.open) {
      var bodyHtml = '<div class="sw-welcome">' + escapeHtml(gen.welcomeMessage) + "</div>";
      if (!state.availability.isOnline) {
        bodyHtml += '<div class="sw-offline">' + escapeHtml(cfg.offline.message) + "</div>";
      }
      if (state.error) {
        bodyHtml += '<div class="sw-offline" style="background:#fef2f2;border-color:#fecaca;color:#991b1b;">' + escapeHtml(state.error) + "</div>";
      }

      if (showPreChat) {
        bodyHtml += '<form id="sw-prechat" class="sw-form">';
        if (cfg.preChat.nameMode !== "hidden") {
          bodyHtml += '<div><label class="sw-label">Name' + (cfg.preChat.nameMode === "required" ? " *" : "") + '</label><input class="sw-input" name="name" ' + (cfg.preChat.nameMode === "required" ? "required" : "") + ' placeholder="Your name" /></div>';
        }
        if (cfg.preChat.emailMode !== "hidden") {
          bodyHtml += '<div><label class="sw-label">Email' + (cfg.preChat.emailMode === "required" ? " *" : "") + '</label><input class="sw-input" type="email" name="email" ' + (cfg.preChat.emailMode === "required" ? "required" : "") + ' placeholder="you@example.com" /></div>';
        }
        if (cfg.preChat.phoneMode !== "hidden") {
          bodyHtml += '<div><label class="sw-label">Phone' + (cfg.preChat.phoneMode === "required" ? " *" : "") + '</label><input class="sw-input" name="phone" ' + (cfg.preChat.phoneMode === "required" ? "required" : "") + ' placeholder="+91 98..." /></div>';
        }
        bodyHtml += '<button type="submit" class="sw-btn">Start Conversation</button></form>';
      } else {
        for (var i = 0; i < state.messages.length; i++) {
          var m = state.messages[i];
          var cls = m.sender === "customer" ? "customer" : "agent";
          bodyHtml +=
            '<div class="sw-msg-row ' + cls + '">' +
            '<div class="sw-bubble">' + escapeHtml(m.content) + "</div>" +
            '<div class="sw-time">' + escapeHtml(formatTime(m.timestamp)) + "</div>" +
            "</div>";
        }
      }

      var footerHtml = showPreChat
        ? ""
        : '<form id="sw-send-form" class="sw-footer"><input id="sw-input" class="sw-composer" placeholder="Write a message..." autocomplete="off" /><button type="submit" class="sw-send">Send</button></form>';

      var poweredHtml = app.showPoweredBy
        ? '<div class="sw-powered">' + escapeHtml(app.poweredByText || "Powered by Smsunmukt") + "</div>"
        : "";

      windowHtml =
        '<div class="sw-window">' +
        '<div class="sw-header">' +
        '<div><div class="sw-title">' + escapeHtml(gen.visitorTitle) + '</div>' +
        '<div class="sw-sub">' + (cfg.behavior.showOnlineIndicator ? '<span class="sw-dot"></span>' : "") + '<span>' + escapeHtml(state.availability.isOnline ? (gen.subtitle || "Online") : "Offline") + "</span></div></div>" +
        '<button id="sw-close-btn" class="sw-close" aria-label="Close chat">×</button>' +
        "</div>" +
        '<div id="sw-messages" class="sw-body">' + bodyHtml + "</div>" +
        footerHtml +
        poweredHtml +
        "</div>";
    }

    var badgeHtml =
      !state.open && app.showUnreadBadge && state.unreadCount > 0
        ? '<span class="sw-badge">' + state.unreadCount + "</span>"
        : "";

    shadow.innerHTML =
      "<style>" + css + "</style>" +
      '<div class="sw-container">' +
      windowHtml +
      '<button id="sw-launcher-btn" class="sw-launcher" aria-label="Open chat">' +
      '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path></svg>' +
      badgeHtml +
      "</button></div>";

    var launcherBtn = shadow.getElementById("sw-launcher-btn");
    if (launcherBtn) {
      launcherBtn.onclick = function () {
        state.open = !state.open;
        if (state.open) state.unreadCount = 0;
        render();
        if (state.open) scrollToBottom();
      };
    }

    var closeBtn = shadow.getElementById("sw-close-btn");
    if (closeBtn) {
      closeBtn.onclick = function () {
        state.open = false;
        render();
      };
    }

    var prechatForm = shadow.getElementById("sw-prechat");
    if (prechatForm) {
      prechatForm.onsubmit = function (ev) {
        ev.preventDefault();
        state.error = "";
        var fd = new FormData(prechatForm);
        apiFetch("/visitors", {
          method: "POST",
          body: JSON.stringify({
            name: fd.get("name") || "",
            email: fd.get("email") || "",
            phone: fd.get("phone") || "",
            pageUrl: window.location.href,
            referrerUrl: document.referrer || "",
          }),
        })
          .then(function (visitor) {
            state.visitor = visitor;
            render();
          })
          .catch(function (err) {
            state.error = err.message;
            render();
          });
      };
    }

    var sendForm = shadow.getElementById("sw-send-form");
    if (sendForm) {
      sendForm.onsubmit = function (ev) {
        ev.preventDefault();
        var inputEl = shadow.getElementById("sw-input");
        var text = inputEl && inputEl.value ? inputEl.value.trim() : "";
        if (!text || state.sending) return;
        state.sending = true;
        state.error = "";
        var clientMsgId = "c_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7);
        apiFetch("/messages", {
          method: "POST",
          body: JSON.stringify({
            content: text,
            clientMessageId: clientMsgId,
            pageUrl: window.location.href,
            referrerUrl: document.referrer || "",
          }),
        })
          .then(function (res) {
            state.sending = false;
            var exists = state.messages.some(function (m) {
              return m.timestamp === res.message.timestamp && m.content === res.message.content;
            });
            if (!exists) state.messages.push(res.message);
            render();
            scrollToBottom();
          })
          .catch(function (err) {
            state.sending = false;
            state.error = err.message;
            render();
          });
      };
    }
  }

  apiFetch("/bootstrap", {
    method: "POST",
    body: JSON.stringify({
      visitorToken: state.tokens.visitorToken,
      sessionToken: state.tokens.sessionToken,
      pageUrl: window.location.href,
      referrerUrl: document.referrer || "",
    }),
  })
    .then(function (data) {
      state.bootstrapped = true;
      state.config = data.config;
      state.availability = data.availability;
      state.visitor = data.visitor;
      state.tokens = {
        visitorToken: data.visitorToken,
        sessionToken: data.sessionToken,
      };
      saveStoredTokens(state.tokens);
      connectEvents();
      return apiFetch("/messages", { method: "GET" }).then(function (hist) {
        state.messages = (hist && hist.messages) || [];
        render();
        if (state.config.behavior && state.config.behavior.autoOpen) {
          var delay = (state.config.behavior.autoOpenDelaySeconds || 0) * 1000;
          setTimeout(function () {
            state.open = true;
            render();
            scrollToBottom();
          }, delay);
        }
      });
    })
    .catch(function () {});

  window.addEventListener("popstate", render);
})();
