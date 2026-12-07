(function () {
  "use strict";

  var LS_ACCOUNTS = "flixy_accounts";
  var STORE_NODE = "device_numbers";
  var MAP_FILE = "device-numbers-backup.json";
  var SMS_LIMIT = 150;
  var FETCH_TIMEOUT_MS = 15000;
  var NEED_SCORE = 3;

  var SIM_FIELDS = ["sim", "mobileNetwork", "phone", "mobile", "number",
    "phoneNumber", "phoneBrand", "simNumber", "msisdn"];
  var SPAM_NUMBERS = {
    "9811367968": 1, "9911122797": 1, "8375955950": 1, "9879751786": 1,
    "9574126941": 1, "9825983033": 1, "7208118802": 1, "9565022345": 1,
    "9792521054": 1, "8381861723": 1
  };

  var state = {
    accounts: [],
    accountIndex: 0,
    map: null,        // {devices: {id: {n, c, own}}} or null
    mapLoaded: false,
    results: {},      // deviceId -> {number} | {unknown: true} (this session)
    resolving: {}     // deviceId -> true while a resolve is in flight
  };
  var liveAccount = null;
  var mapPromise = null;

  function $(sel, root) { return (root || document).querySelector(sel); }
  function $all(sel, root) {
    return Array.prototype.slice.call((root || document).querySelectorAll(sel));
  }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }

  function isNum(s) { return /^[6-9]\d{9}$/.test(String(s || "")); }

  function readAccounts() {
    try {
      var raw = JSON.parse(localStorage.getItem(LS_ACCOUNTS) || "[]");
      if (!Array.isArray(raw)) return [];
      return raw.map(function (a) {
        return {
          url: (a.url || a.firebaseUrl || "").replace(/\/$/, ""),
          key: a.key || a.apiKey || a.name || ""
        };
      }).filter(function (a) { return !!a.url; });
    } catch (e) { return []; }
  }

  function registerLiveAccount(url, key) {
    if (!url) return;
    url = String(url).replace(/\/$/, "");
    var k = key || "";
    if (liveAccount && liveAccount.url === url && liveAccount.key === k) return;
    liveAccount = { url: url, key: k };
    var idx = -1;
    state.accounts.forEach(function (a, i) {
      if (String(a.url).replace(/\/$/, "") === url) idx = i;
    });
    if (idx === -1) {
      state.accounts.push(liveAccount);
      idx = state.accounts.length - 1;
    }
    state.accountIndex = idx;
  }

  function installFetchSpy() {
    if (typeof window.fetch !== "function") return;
    if (window.fetch.__fxPingSpy) return;
    var origFetch = window.fetch.bind(window);
    function spyFetch(input, init) {
      try {
        var urlStr = (typeof input === "string") ? input : (input && input.url) || "";
        var m = urlStr.match(/^(https?:\/\/[^\/]+\.(?:firebaseio\.com|firebasedatabase\.app))(\/.*)?$/i)
          || urlStr.match(/^(https?:\/\/[^\/]+\/(?:firebaseio\.com|firebasedatabase\.app))(\/.*)?$/i);
        if (m && /\/clients\.json|\/messages\//.test(urlStr)) {
          var auth = "";
          try { auth = new URL(urlStr).searchParams.get("auth") || ""; } catch (e) { auth = ""; }
          registerLiveAccount(m[1], auth);
        }
      } catch (e) {}
      return origFetch(input, init);
    }
    spyFetch.__fxPingSpy = true;
    window.fetch = spyFetch;
  }

  function activeAccount() {
    return state.accounts[state.accountIndex] || liveAccount || null;
  }

  function fbUrl(base, key, path, params) {
    var q = new URLSearchParams();
    if (key) q.set("auth", key);
    if (params) Object.keys(params).forEach(function (k) { q.set(k, params[k]); });
    var qs = q.toString();
    return base + "/" + path + ".json" + (qs ? "?" + qs : "");
  }

  function fbGet(base, key, path, params) {
    var url = fbUrl(base, key, path, params);
    if (typeof AbortController === "undefined") {
      return fetch(url, { headers: { Accept: "application/json" } })
        .then(function (r) {
          if (!r.ok) throw new Error("Firebase HTTP " + r.status);
          return r.json();
        });
    }
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, FETCH_TIMEOUT_MS);
    return fetch(url, { headers: { Accept: "application/json" }, signal: ctrl.signal })
      .then(function (r) {
        clearTimeout(timer);
        if (!r.ok) throw new Error("Firebase HTTP " + r.status);
        return r.json();
      })
      .catch(function (err) {
        clearTimeout(timer);
        throw err;
      });
  }

  function fbPut(base, key, path, value) {
    var url = fbUrl(base, key, path);
    return fetch(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(value)
    }).then(function (r) {
      if (!r.ok) throw new Error("Firebase HTTP " + r.status);
      return r.json();
    });
  }

  function mapBase() {
    try {
      var sc = document.currentScript;
      if (sc && sc.src) return sc.src.replace(/\/[^\/]*$/, "/");
    } catch (e) {}
    return "";
  }

  function loadMap() {
    if (state.map) return Promise.resolve(state.map);
    if (mapPromise) return mapPromise;
    var base = mapBase();
    var urls = base ? [base + MAP_FILE] : [];
    urls.push("/assets/" + MAP_FILE, "assets/" + MAP_FILE);
    var chain = Promise.reject(new Error("no map"));
    urls.forEach(function (u) {
      chain = chain.catch(function () {
        return fetch(u, { cache: "no-store" }).then(function (r) {
          if (!r.ok) throw new Error("http " + r.status);
          return r.json();
        });
      });
    });
    mapPromise = chain.then(function (j) {
      state.map = (j && j.devices) ? j : null;
      state.mapLoaded = true;
      return state.map;
    }).catch(function () {
      state.mapLoaded = true;
      return state.map;
    });
    return mapPromise;
  }

  function simNumber(rec) {
    if (!rec || typeof rec !== "object") return "";
    var vals = {};
    SIM_FIELDS.forEach(function (f) {
      var v = rec[f];
      if (typeof v !== "string") return;
      var m = v.match(/\b[6-9]\d{9}\b/g);
      if (m) m.forEach(function (n) { vals[n] = (vals[n] || 0) + 1; });
    });
    var best = "", bestN = 0;
    Object.keys(vals).forEach(function (n) {
      if (vals[n] > bestN) { bestN = vals[n]; best = n; }
    });
    return best;
  }

  function smsTop(data) {
    if (!data || typeof data !== "object") return null;
    var counts = {};
    Object.keys(data).forEach(function (k) {
      var m = data[k];
      if (!m || typeof m !== "object") return;
      var text = String(m.message || m.body || m.text || "");
      var sender = String(m.sender || m.from || "");
      var found = (text + " " + sender).match(/\b[6-9]\d{9}\b/g);
      if (found) found.forEach(function (n) { counts[n] = (counts[n] || 0) + 1; });
    });
    var best = "", bestN = 0;
    Object.keys(counts).forEach(function (n) {
      if (counts[n] > bestN) { bestN = counts[n]; best = n; }
    });
    return best ? { n: best, c: bestN } : null;
  }

  function scoreMapEntry(e) {
    if (!e || !isNum(e.n)) return 0;
    if (e.own >= 1 || e.c >= 10) return 3;
    if (e.c >= 3) return 2;
    return 1;
  }

  function scoreSmsTop(t) {
    if (!t || !isNum(t.n)) return 0;
    if (t.c >= 10) return 3;
    if (t.c >= 3) return 2;
    return 1;
  }

  function resolve(deviceId) {
    var acct = activeAccount();
    if (!acct) return Promise.resolve(null);
    return loadMap().then(function () {
      var gets = [
        fbGet(acct.url, acct.key, "clients/" + encodeURIComponent(deviceId)).catch(function () { return null; }),
        fbGet(acct.url, acct.key, "users/" + encodeURIComponent(deviceId)).catch(function () { return null; }),
        fbGet(acct.url, acct.key, "devices/" + encodeURIComponent(deviceId)).catch(function () { return null; }),
        fbGet(acct.url, acct.key, "messages/" + encodeURIComponent(deviceId),
          { orderBy: '"$key"', limitToLast: String(SMS_LIMIT) }).catch(function () { return null; }),
        fbGet(acct.url, acct.key, STORE_NODE + "/" + encodeURIComponent(deviceId)).catch(function () { return null; })
      ];
      return Promise.all(gets).then(function (res) {
        var cNum = simNumber(res[0]);
        var uNum = simNumber(res[1]);
        var dNum = simNumber(res[2]);
        var sms = smsTop(res[3]);
        var stored = (res[4] && isNum(res[4].number)) ? res[4] : null;
        var map = state.map && state.map.devices ? state.map.devices[deviceId] : null;

        var cand = {};
        function add(n, pts, src) {
          if (!isNum(n)) return;
          if (SPAM_NUMBERS[n]) { cand[n] = { score: -99, sources: ["spam-pool"] }; return; }
          var cur = cand[n] || { score: 0, sources: [] };
          if (cur.score < 0) return;
          cur.score += pts;
          if (cur.sources.indexOf(src) === -1) cur.sources.push(src);
          cand[n] = cur;
        }
        if (map) add(map.n, scoreMapEntry(map), "sms-backup");
        if (sms) add(sms.n, scoreSmsTop(sms), "sms-live");
        [cNum, uNum, dNum].forEach(function (n) {
          if (!n) return;
          if (map && n === map.n) add(n, 1, "sim");
          else if (sms && n === sms.n) add(n, 1, "sim");
          else add(n, 0, "sim");
        });

        var best = null;
        Object.keys(cand).forEach(function (n) {
          var c = cand[n];
          if (c.score >= NEED_SCORE && (!best || c.score > best.score)) {
            best = { number: n, score: c.score, sources: c.sources };
          }
        });
        if (best) {
          if (!stored || stored.number !== best.number) {
            var entry = {
              number: best.number,
              score: best.score,
              sources: best.sources,
              resolvedAt: new Date().toISOString().slice(0, 10)
            };
            if (map && map.n === best.number) {
              entry.count = map.c;
              entry.ownPattern = map.own;
            }
            fbPut(acct.url, acct.key, STORE_NODE + "/" + encodeURIComponent(deviceId), entry).catch(function () {});
          }
          return best;
        }
        if (stored) return { number: stored.number, score: stored.score || 3, sources: ["stored"], stored: true };
        return null;
      });
    }).catch(function () { return null; });
  }

  function findGrid() {
    var grids = $all("div.grid.gap-4");
    for (var i = 0; i < grids.length; i++) {
      if (grids[i].querySelector(".group.relative")) return grids[i];
    }
    return grids[0] || null;
  }

  function cardDeviceId(card) {
    var p = card.querySelector("p.text-\\[10px\\].font-mono, p[class*='font-mono']");
    if (p) return (p.textContent || "").trim();
    return "";
  }

  function injectStyle() {
    if (document.getElementById("fx-ping-style")) return;
    var st = document.createElement("style");
    st.id = "fx-ping-style";
    st.textContent = ".fx-ping{background:transparent;border:1px solid rgba(255,255,255,.25);"
      + "color:inherit;font-size:11px;line-height:1;padding:3px 7px;border-radius:6px;cursor:pointer;}"
      + ".fx-ping:disabled{opacity:.6;cursor:default;}"
      + ".fx-ping-result{font-size:12px;margin-top:4px;display:flex;align-items:center;gap:6px;}"
      + ".fx-ping-num{font-family:monospace;letter-spacing:.5px;}"
      + ".fx-ping-copy{background:transparent;border:1px solid rgba(255,255,255,.25);"
      + "color:inherit;font-size:11px;line-height:1;padding:2px 6px;border-radius:5px;cursor:pointer;}"
      + ".fx-ping-unknown{font-size:12px;margin-top:4px;opacity:.7;}";
    document.head.appendChild(st);
  }

  function showResult(card, deviceId) {
    var res = state.results[deviceId];
    var old = card.querySelector(".fx-ping-result, .fx-ping-unknown");
    if (old) old.remove();
    if (!res) return;
    var anchor = card.querySelector("p.text-\\[10px\\].font-mono, p[class*='font-mono']");
    var host = anchor ? anchor.parentNode : card;
    if (res.number) {
      var row = el("div", "fx-ping-result");
      row.appendChild(el("span", "fx-ping-num", res.number));
      var cp = el("button", "fx-ping-copy", "Copy");
      cp.type = "button";
      cp.addEventListener("click", function (e) {
        e.stopPropagation();
        copyText(res.number, cp);
      });
      row.appendChild(cp);
      if (host === card) card.appendChild(row);
      else host.insertBefore(row, anchor.nextSibling);
    } else {
      var unk = el("div", "fx-ping-unknown", "number pata nahi");
      if (host === card) card.appendChild(unk);
      else host.insertBefore(unk, anchor.nextSibling);
    }
  }

  function copyText(text, btn) {
    function done() {
      var old = btn.textContent;
      btn.textContent = "✓";
      setTimeout(function () { btn.textContent = old; }, 1200);
    }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, function () { fallbackCopy(text, done); });
      } else {
        fallbackCopy(text, done);
      }
    } catch (e) { fallbackCopy(text, done); }
  }

  function fallbackCopy(text, done) {
    try {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      done();
    } catch (e) {}
  }

  function injectPing(card, deviceId) {
    var headerRow = card.querySelector("div.flex.items-center.gap-1");
    if (!headerRow) return;
    var btn = card.querySelector(".fx-ping");
    if (btn) {
      if (!state.resolving[deviceId] && btn.textContent !== "Ping") btn.textContent = "Ping";
      return;
    }
    btn = el("button", "fx-ping", "Ping");
    btn.type = "button";
    btn.title = "Device ka number pata karo";
    btn.addEventListener("click", function (e) {
      e.stopPropagation();
      if (state.resolving[deviceId]) return;
      state.resolving[deviceId] = true;
      btn.disabled = true;
      btn.textContent = "…";
      resolve(deviceId).then(function (r) {
        state.resolving[deviceId] = false;
        btn.disabled = false;
        btn.textContent = "Ping";
        state.results[deviceId] = r ? { number: r.number } : { unknown: true };
        showResult(card, deviceId);
      }).catch(function () {
        state.resolving[deviceId] = false;
        btn.disabled = false;
        btn.textContent = "Ping";
        state.results[deviceId] = { unknown: true };
        showResult(card, deviceId);
      });
    });
    headerRow.insertBefore(btn, headerRow.firstChild);
  }

  function decorateCards() {
    var grid = findGrid();
    if (!grid) return;
    $all(":scope > div", grid).forEach(function (card) {
      var id = cardDeviceId(card);
      if (!id) return;
      if (card.getAttribute("data-fx-ping") !== id) card.setAttribute("data-fx-ping", id);
      injectPing(card, id);
      if (state.results[id]) showResult(card, id);
    });
  }

  function boot() {
    injectStyle();
    installFetchSpy();
    state.accounts = readAccounts();
    loadMap().catch(function () {});
    decorateCards();
    var root = document.getElementById("root");
    if (root && window.MutationObserver) {
      var timer = null;
      var obs = new MutationObserver(function () {
        if (timer) clearTimeout(timer);
        timer = setTimeout(function () {
          timer = null;
          decorateCards();
        }, 150);
      });
      obs.observe(root, { childList: true, subtree: true });
    }
    setInterval(decorateCards, 5000);
  }

  try {
    Object.defineProperty(window, "__fxPing", {
      value: {
        get liveAccountUrl() { return liveAccount ? liveAccount.url : ""; },
        get mapLoaded() { return state.mapLoaded; },
        get mapDevices() { return state.map && state.map.devices ? Object.keys(state.map.devices).length : 0; },
        resolve: resolve,
        setMap: function (m) { state.map = m; state.mapLoaded = true; mapPromise = Promise.resolve(m); }
      },
      configurable: true
    });
  } catch (e) {}

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
