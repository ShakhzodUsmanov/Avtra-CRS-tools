(() => {
  if (window.__avtraRbdPricesLoaded) return;
  window.__avtraRbdPricesLoaded = true;

  const BRIDGE_NS = "AVTRA_CRS_RBD_BRIDGE_V1";
  const LS_FALLBACK_KEY = "avtra_rbd_settings_v1";
  const GRID_ID = "tblrbdAllocations";
  const GBOX_ID = "gbox_tblrbdAllocations";
  const GVIEW_ID = "gview_tblrbdAllocations";

  // Save native network primitives BEFORE any patching
  const origFetch = typeof window.fetch === "function" ? window.fetch.bind(window) : null;
  const origXhrOpen = XMLHttpRequest.prototype.open;
  const origXhrSend = XMLHttpRequest.prototype.send;

  const DEFAULT_SETTINGS = {
    enableRevenueUsd: true,
    enableRbdWidget: true,
    owrtFilter: "OW", // "OW" | "RT" | "BOTH"
    brandFilter: "ALL", // "ALL" | "base" | "optimal" | "comfort" | "other"
    excludeRestricted: true,
    onlyValidDates: true,
    showUzs: false,
    fullscreenMode: true,
    dockCollapsed: false,
    matrixOpen: false,
    onlyOpenInMatrix: false,
    defaultTaxes: { ow: 0, rt: 0 },
    routeTaxes: {},
  };

  const state = {
    settings: loadLocalFallbackSettings(),
    cbuRate: null, // { rate, date, fetchedAt }
    flightId: null,
    airlineId: null,
    latestRequestedFlightId: null,
    lastAllocUrl: null,
    allocation: null, // getInvAllocationData result
    dataSource: "none",
    faresBySeg: null, // faredetail result
    fetchedTaxesBySeg: {},
    selectedSegment: "",
    matrixSearch: "",
    matrixSort: { col: "minActive", dir: "asc" },
    detectedCol: "tblrbdAllocations_rbd",
    detectedColReason: "not-scanned",
    loadingFares: false,
    lastFareError: null,
    bridgeReady: false,
    recentRequests: [],
    jqHookAttached: false,
  };

  const fareCache = new Map(); // flightId -> { ts, result }
  const inFlightFareRequests = new Map(); // flightId -> Promise
  const pendingBridgeReqs = new Map();
  let bridgeReqSeq = 0;

  let renderTimer = null;
  let layoutRaf = 0;
  let domInitialized = false;
  let resizeObserver = null;

  const ui = {
    dock: null,
    miniBtn: null,
    tooltip: null,
    flightBadge: null,
    minOpenPill: null,
    segSelect: null,
    owrtBtns: [],
    brandSelect: null,
    taxOwInput: null,
    taxRtInput: null,
    taxRouteLabel: null,
    chkNoAgent: null,
    chkValidDates: null,
    chkShowUzs: null,
    chkFullscreen: null,
    btnRefresh: null,
    btnCopyTsv: null,
    btnToggleMatrix: null,
    btnCollapseDock: null,
    matrixPanel: null,
    matrixSearchInput: null,
    chkMatrixOnlyOpen: null,
    matrixMeta: null,
    matrixHeadRow: null,
    matrixBody: null,
  };

  /* ========================================================================
   * 1. EARLY NETWORK INTERCEPTION (XHR + fetch + jQuery + Payload Sniffing)
   * ======================================================================== */

  function pushRecentRequest(via, method, url, kind, status, params) {
    state.recentRequests.push({
      ts: new Date().toLocaleTimeString(),
      via,
      method: method || "POST",
      url: String(url || "").slice(0, 140),
      kind: kind || "-",
      status: status || 0,
      flightID: params && params.flightID ? String(params.flightID) : null,
    });
    if (state.recentRequests.length > 20) {
      state.recentRequests.shift();
    }
  }

  function extractParamsFromUrlAndBody(urlStr, body) {
    const params = {};
    const absorbSearchParams = (sp) => {
      sp.forEach((v, k) => {
        params[k] = v;
      });
    };

    if (urlStr) {
      try {
        const u = new URL(urlStr, window.location.href);
        absorbSearchParams(u.searchParams);
      } catch (_e) {
        // ignore
      }
    }

    if (typeof body === "string" && body.length > 0) {
      const trimmed = body.trim();
      if (trimmed.startsWith("{")) {
        try {
          const obj = JSON.parse(trimmed);
          if (obj && typeof obj === "object") {
            Object.keys(obj).forEach((k) => {
              if (obj[k] != null && typeof obj[k] !== "object") params[k] = String(obj[k]);
            });
          }
        } catch (_e) {
          // ignore
        }
      } else {
        try {
          absorbSearchParams(new URLSearchParams(body));
        } catch (_e) {
          // ignore
        }
      }
    } else if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
      absorbSearchParams(body);
    } else if (typeof FormData !== "undefined" && body instanceof FormData) {
      body.forEach((v, k) => {
        if (typeof v === "string") params[k] = v;
      });
    }
    return params;
  }

  // Matches both relative ("invAlloc/getInvAllocationData") and absolute ("/admin/invAlloc/...") URLs
  function classifyEndpoint(urlStr) {
    if (!urlStr) return null;
    const clean = String(urlStr).split(/[?#;]/)[0];
    if (/(?:^|\/)getInvAllocationData\/?$/i.test(clean)) return "ALLOC";
    if (/(?:^|\/)faredetail\/?$/i.test(clean)) return "FARES";
    return null;
  }

  // Inspects JSON payload shape so even differently named refresh/save endpoints are captured
  function inspectAndIngestPayload(json, urlStr, reqParams, sourceTag) {
    if (!json || typeof json !== "object") return false;
    const res = json.result && typeof json.result === "object" ? json.result : json;

    if (res && res.invFltSegCabinClasses && (res.flightID || (reqParams && reqParams.flightID))) {
      if (urlStr && /getInvAllocationData/i.test(urlStr)) {
        state.lastAllocUrl = urlStr;
      }
      handleAllocationPayload({ success: true, result: res }, reqParams, sourceTag);
      return true;
    }

    if (res && typeof res === "object" && !Array.isArray(res)) {
      const keys = Object.keys(res);
      if (keys.length > 0 && res[keys[0]] && Array.isArray(res[keys[0]].rbdFares)) {
        handleFareDetailPayload({ success: true, result: res }, reqParams);
        return true;
      }
    }
    return false;
  }

  function handleInterceptedRequestStart(kind, urlStr, params) {
    if (kind === "ALLOC") {
      state.lastAllocUrl = urlStr;
      if (params && params.flightID) {
        state.latestRequestedFlightId = String(params.flightID);
      }
    } else if (kind === "FARES" && params && params.flightID) {
      const fid = String(params.flightID);
      if (!inFlightFareRequests.has(fid)) {
        const marker = new Promise((resolve) => setTimeout(resolve, 5000));
        inFlightFareRequests.set(fid, marker);
        setTimeout(() => {
          if (inFlightFareRequests.get(fid) === marker) {
            inFlightFareRequests.delete(fid);
          }
        }, 5000);
      }
    }
  }

  function handleAllocationPayload(json, reqParams, sourceTag) {
    if (!json || !json.result) return;
    const res = json.result;
    const fid = String(res.flightID || (reqParams && reqParams.flightID) || "");
    if (!fid) return;

    if (
      sourceTag !== "memory" &&
      state.latestRequestedFlightId &&
      fid !== state.latestRequestedFlightId
    ) {
      return;
    }

    const flightChanged = state.flightId !== fid;
    state.flightId = fid;
    state.airlineId = String(res.flightOwnedBy || state.airlineId || "26");
    state.allocation = res;
    state.dataSource = sourceTag || "network";
    state.lastFareError = null;

    const segMap =
      res.invFltSegCabinClasses && typeof res.invFltSegCabinClasses === "object"
        ? res.invFltSegCabinClasses
        : {};
    const segKeys = Object.keys(segMap);
    const defaultRoute = res.origin && res.destination ? `${res.origin}-${res.destination}` : "";

    if (!state.selectedSegment || (segKeys.length > 0 && !segMap[state.selectedSegment])) {
      state.selectedSegment = segMap[defaultRoute] ? defaultRoute : segKeys[0] || defaultRoute;
    }

    if (flightChanged) {
      const cached = fareCache.get(fid);
      if (cached && Date.now() - cached.ts < 120000) {
        state.faresBySeg = cached.result;
      } else {
        state.faresBySeg = null;
      }
    }

    scheduleRender(25);

    setTimeout(() => {
      if (state.flightId !== fid) return;
      if (!state.faresBySeg && !inFlightFareRequests.has(fid)) {
        fetchFareDetailFallback(fid, state.airlineId, false);
      }
    }, 180);

    triggerTaxesAdapter(res, state.selectedSegment);
  }

  function handleFareDetailPayload(json, reqParams) {
    const reqFid = reqParams && reqParams.flightID ? String(reqParams.flightID) : state.flightId;
    if (reqFid) {
      inFlightFareRequests.delete(reqFid);
    }
    if (!json || !json.result || typeof json.result !== "object") return;

    if (reqFid) {
      if (fareCache.size > 20) {
        const oldestKey = fareCache.keys().next().value;
        fareCache.delete(oldestKey);
      }
      fareCache.set(reqFid, { ts: Date.now(), result: json.result });
    }

    if (!reqFid || !state.flightId || reqFid === state.flightId) {
      state.faresBySeg = json.result;
      state.loadingFares = false;
      state.lastFareError = null;
      scheduleRender(15);
    }
  }

  function buildFareDetailUrl() {
    if (state.lastAllocUrl) {
      try {
        const u = new URL(state.lastAllocUrl, window.location.href);
        u.pathname = u.pathname.replace(/getInvAllocationData\/?$/i, "faredetail");
        u.search = "";
        return u.href;
      } catch (_e) {
        // fallback below
      }
    }
    // Resolve relative to current module directory (e.g. /admin/inventory -> /admin/invAlloc/faredetail)
    try {
      return new URL("invAlloc/faredetail", window.location.href).href;
    } catch (_e) {
      return new URL("/admin/invAlloc/faredetail", window.location.origin).href;
    }
  }

  function fetchFareDetailFallback(flightId, airlineId, force) {
    if (!origFetch || !flightId) return Promise.resolve(null);
    const fid = String(flightId);
    if (!force && inFlightFareRequests.has(fid)) {
      return inFlightFareRequests.get(fid);
    }

    const url = buildFareDetailUrl();
    const bodyParams = new URLSearchParams();
    bodyParams.set("flightID", fid);
    bodyParams.set("airlineID", String(airlineId || "26"));

    state.loadingFares = true;
    scheduleRender(15);

    const reqPromise = origFetch(url, {
      method: "POST",
      headers: {
        accept: "application/json, text/javascript, */*; q=0.01",
        "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
        "x-requested-with": "XMLHttpRequest",
      },
      credentials: "include",
      body: bodyParams.toString(),
    })
      .then((res) => {
        pushRecentRequest("auto-fetch", "POST", url, "FARES", res.status, { flightID: fid });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .then((json) => {
        handleFareDetailPayload(json, { flightID: fid, airlineID: airlineId || "26" });
        return json;
      })
      .catch((err) => {
        if (state.flightId === fid) {
          state.loadingFares = false;
          state.lastFareError = err && err.message ? err.message : "Ошибка загрузки тарифов";
          scheduleRender(20);
        }
        return null;
      })
      .finally(() => {
        if (inFlightFareRequests.get(fid) === reqPromise) {
          inFlightFareRequests.delete(fid);
        }
      });

    inFlightFareRequests.set(fid, reqPromise);
    return reqPromise;
  }

  /**
   * Clean stub adapter for real tax calculation if an internal endpoint is wired later.
   */
  async function fetchTaxesIfAvailable(_context) {
    return null;
  }

  async function triggerTaxesAdapter(alloc, segmentCode) {
    if (!alloc || !segmentCode) return;
    try {
      const [origin, destination] = String(segmentCode).split("-");
      const res = await fetchTaxesIfAvailable({
        flightID: alloc.flightID,
        airlineID: alloc.flightOwnedBy,
        segmentCode,
        origin: origin || alloc.origin,
        destination: destination || alloc.destination,
      });
      if (res && (isFinite(res.ow) || isFinite(res.rt))) {
        state.fetchedTaxesBySeg[segmentCode] = {
          ow: Number(res.ow) || 0,
          rt: Number(res.rt) || 0,
        };
        scheduleRender(20);
      }
    } catch (_e) {
      // keep manual per-route taxes
    }
  }

  // Patch XMLHttpRequest
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__avtraMethod = method;
    this.__avtraReqUrl = typeof url === "string" ? url : url ? String(url) : "";
    this.__avtraReqKind = classifyEndpoint(this.__avtraReqUrl);
    return origXhrOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function (body) {
    const urlStr = this.__avtraReqUrl || "";
    const kind = this.__avtraReqKind;
    const params = extractParamsFromUrlAndBody(urlStr, body);
    if (kind) {
      handleInterceptedRequestStart(kind, urlStr, params);
    }

    this.addEventListener("load", function () {
      try {
        pushRecentRequest("xhr", this.__avtraMethod, urlStr, kind, this.status, params);
        if (this.status < 200 || this.status >= 300) return;

        if (this.responseType === "json" && this.response) {
          inspectAndIngestPayload(this.response, urlStr, params, "xhr");
          return;
        }
        if (!this.responseType || this.responseType === "text") {
          const txt = this.responseText;
          if (!txt) return;
          if (
            kind ||
            txt.includes("invFltSegCabinClasses") ||
            txt.includes("rbdFares")
          ) {
            const json = JSON.parse(txt);
            inspectAndIngestPayload(json, urlStr, params, "xhr");
          }
        }
      } catch (_err) {
        // never interfere with host XHR
      }
    });

    return origXhrSend.call(this, body);
  };

  // Patch window.fetch
  if (origFetch) {
    window.fetch = function (...args) {
      let urlStr = "";
      let method = "GET";
      let body = null;
      try {
        const input = args[0];
        const init = args[1];
        urlStr = typeof input === "string" ? input : input && input.url ? input.url : "";
        method = (init && init.method) || (input && input.method) || "GET";
        body = init && init.body !== undefined ? init.body : null;
      } catch (_e) {
        // ignore
      }
      const kind = classifyEndpoint(urlStr);
      const params = extractParamsFromUrlAndBody(urlStr, body);
      if (kind) handleInterceptedRequestStart(kind, urlStr, params);

      const p = origFetch(...args);
      p.then((res) => {
        if (!res) return;
        pushRecentRequest("fetch", method, urlStr, kind, res.status, params);
        if (!res.ok) return;
        const ct = (res.headers && res.headers.get("content-type")) || "";
        if (kind || ct.includes("json")) {
          res
            .clone()
            .text()
            .then((txt) => {
              if (
                kind ||
                txt.includes("invFltSegCabinClasses") ||
                txt.includes("rbdFares")
              ) {
                inspectAndIngestPayload(JSON.parse(txt), urlStr, params, "fetch");
              }
            })
            .catch(() => {});
        }
      }).catch(() => {});
      return p;
    };
  }

  // Additional safety net: jQuery global ajaxComplete hook + memory/jqGrid recovery
  function attachJqueryAndMemoryHooks() {
    const jq = window.jQuery || window.$;
    if (!state.jqHookAttached && typeof jq === "function" && jq(document).ajaxComplete) {
      state.jqHookAttached = true;
      jq(document).ajaxComplete((_event, xhr, settings) => {
        try {
          if (!xhr || xhr.status < 200 || xhr.status >= 300) return;
          const urlStr = (settings && settings.url) || "";
          const params = extractParamsFromUrlAndBody(urlStr, settings && settings.data);
          const txt = xhr.responseText;
          if (
            txt &&
            (classifyEndpoint(urlStr) ||
              txt.includes("invFltSegCabinClasses") ||
              txt.includes("rbdFares"))
          ) {
            inspectAndIngestPayload(JSON.parse(txt), urlStr, params, "jquery-ajax");
          }
        } catch (_e) {
          // ignore
        }
      });
    }
  }

  function tryRecoverStateFromPage() {
    attachJqueryAndMemoryHooks();
    if (state.allocation && state.flightId) return;

    // 1. Shallow scan of window & AVILEAGUE objects for cached allocation DTO
    const roots = [window];
    if (window.AVILEAGUE && typeof window.AVILEAGUE === "object") {
      roots.push(window.AVILEAGUE);
    }

    const visited = new Set();
    function scanObj(obj, depth) {
      if (!obj || typeof obj !== "object" || visited.has(obj) || depth > 2) return null;
      if (obj instanceof Node || obj === window.document) return null;
      visited.add(obj);

      if (obj.flightID && obj.invFltSegCabinClasses && typeof obj.invFltSegCabinClasses === "object") {
        return obj;
      }

      let keys;
      try {
        keys = Object.keys(obj);
      } catch (_e) {
        return null;
      }
      for (let i = 0; i < Math.min(keys.length, 250); i++) {
        const k = keys[i];
        if (k === "parent" || k === "top" || k === "frames" || k === "self" || k === "window" || k.startsWith("__avtra")) {
          continue;
        }
        try {
          const val = obj[k];
          if (val && typeof val === "object" && !(val instanceof Node) && val !== window) {
            if (val.flightID && val.invFltSegCabinClasses) return val;
            if (depth < 2 && !Array.isArray(val)) {
              const nested = scanObj(val, depth + 1);
              if (nested) return nested;
            }
          }
        } catch (_e) {
          // skip cross-origin or getter error
        }
      }
      return null;
    }

    for (const r of roots) {
      const found = scanObj(r, 0);
      if (found) {
        handleAllocationPayload({ success: true, result: found }, { flightID: found.flightID }, "memory");
        return;
      }
    }

    // 2. Try discovering flightID / airlineID from hidden inputs, jqGrid data, or onclick handlers
    if (!state.flightId) {
      const fidInput = document.querySelector(
        'input#flightID, input[name="flightID"], input#hdnFlightId, input#flightId, [data-flight-id]'
      );
      if (fidInput) {
        const val = fidInput.getAttribute("data-flight-id") || fidInput.value;
        if (val && /^\d+$/.test(val.trim())) {
          state.flightId = val.trim();
        }
      }

      const aidInput = document.querySelector(
        'input#airlineID, input[name="airlineID"], input#flightOwnedBy, [data-airline-id]'
      );
      if (aidInput) {
        const val = aidInput.getAttribute("data-airline-id") || aidInput.value;
        if (val && /^\d+$/.test(val.trim())) {
          state.airlineId = val.trim();
        }
      }

      // Check jqGrid internal data params if jQuery is present
      const jq = window.jQuery || window.$;
      if (!state.flightId && typeof jq === "function" && jq.fn && jq.fn.jqGrid) {
        document.querySelectorAll("table.ui-jqgrid-btable").forEach((tbl) => {
          if (state.flightId) return;
          try {
            const pData = jq(tbl).jqGrid("getGridParam", "data");
            const postData = jq(tbl).jqGrid("getGridParam", "postData");
            if (postData && postData.flightID && /^\d+$/.test(String(postData.flightID))) {
              state.flightId = String(postData.flightID);
            }
            if (Array.isArray(pData) && pData.length > 0 && pData[0].flightID) {
              state.flightId = String(pData[0].flightID);
            }
          } catch (_e) {
            // ignore
          }
        });
      }

      if (state.flightId && !state.faresBySeg && !inFlightFareRequests.has(state.flightId)) {
        fetchFareDetailFallback(state.flightId, state.airlineId || "26", false);
      }
    }
  }

  /* ========================================================================
   * 2. ISOLATED-WORLD BRIDGE (chrome.storage.local + CBU USD RATE)
   * ======================================================================== */

  function loadLocalFallbackSettings() {
    try {
      const raw = window.localStorage.getItem(LS_FALLBACK_KEY);
      if (!raw) {
        return {
          ...DEFAULT_SETTINGS,
          defaultTaxes: { ...DEFAULT_SETTINGS.defaultTaxes },
          routeTaxes: {},
        };
      }
      return mergeSettings(DEFAULT_SETTINGS, JSON.parse(raw));
    } catch (_e) {
      return {
        ...DEFAULT_SETTINGS,
        defaultTaxes: { ...DEFAULT_SETTINGS.defaultTaxes },
        routeTaxes: {},
      };
    }
  }

  function saveLocalFallbackSettings(cfg) {
    try {
      window.localStorage.setItem(LS_FALLBACK_KEY, JSON.stringify(cfg));
    } catch (_e) {
      // ignore
    }
  }

  function mergeSettings(base, incoming) {
    if (!incoming || typeof incoming !== "object") return { ...base };
    return {
      ...base,
      ...incoming,
      defaultTaxes: {
        ow: Number(incoming.defaultTaxes && incoming.defaultTaxes.ow) || 0,
        rt: Number(incoming.defaultTaxes && incoming.defaultTaxes.rt) || 0,
      },
      routeTaxes:
        incoming.routeTaxes && typeof incoming.routeTaxes === "object"
          ? { ...incoming.routeTaxes }
          : {},
    };
  }

  function sendBridgeRequest(action, payload, timeoutMs = 1200) {
    return new Promise((resolve) => {
      const reqId = `req_${++bridgeReqSeq}_${Date.now()}`;
      const timer = setTimeout(() => {
        pendingBridgeReqs.delete(reqId);
        resolve(null);
      }, timeoutMs);

      pendingBridgeReqs.set(reqId, (resp) => {
        clearTimeout(timer);
        resolve(resp);
      });

      window.postMessage(
        {
          __avtraNs: BRIDGE_NS,
          dir: "MAIN_TO_ISO",
          reqId,
          action,
          payload,
        },
        window.location.origin
      );
    });
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.__avtraNs !== BRIDGE_NS || msg.dir !== "ISO_TO_MAIN") return;

    state.bridgeReady = true;
    if (msg.reqId && pendingBridgeReqs.has(msg.reqId)) {
      const cb = pendingBridgeReqs.get(msg.reqId);
      pendingBridgeReqs.delete(msg.reqId);
      cb(msg);
      return;
    }

    if (msg.action === "STORAGE_CHANGED" && msg.data) {
      if (msg.data.settings) {
        state.settings = mergeSettings(DEFAULT_SETTINGS, msg.data.settings);
        saveLocalFallbackSettings(state.settings);
      }
      if (msg.data.rateInfo !== undefined) {
        state.cbuRate = msg.data.rateInfo;
      }
      syncRootClasses();
      syncControlsFromSettings();
      scheduleRender(20);
    }
  });

  async function initBridgeState() {
    const resp = await sendBridgeRequest("LOAD_STATE", null, 1500);
    if (resp && resp.ok && resp.data) {
      if (resp.data.settings) {
        state.settings = mergeSettings(DEFAULT_SETTINGS, resp.data.settings);
        saveLocalFallbackSettings(state.settings);
      } else {
        sendBridgeRequest("PATCH_SETTINGS", { fields: state.settings });
      }
      if (resp.data.rateInfo) {
        state.cbuRate = resp.data.rateInfo;
      }
      syncRootClasses();
      syncControlsFromSettings();
      scheduleRender(20);
    }
  }

  function persistSettingsPatch(patch) {
    saveLocalFallbackSettings(state.settings);
    sendBridgeRequest("PATCH_SETTINGS", patch);
  }

  /* ========================================================================
   * 3. FARE CLASSIFICATION, DOM FALLBACK READER & AGGREGATION
   * ======================================================================== */

  function classifyBrand(fare) {
    const fc = String((fare && fare.fareClass) || "").trim();
    if (!fc) return "other";
    if (/^(inad|cara)/i.test(fc)) return "other";
    if (/comfort$/i.test(fc) || (fc.length >= 3 && /[a-z0-9]co$/i.test(fc))) return "comfort";
    if (/optimal$/i.test(fc) || (fc.length >= 3 && /[a-z0-9]op$/i.test(fc))) return "optimal";
    if (
      /base$/i.test(fc) ||
      /^pk\d+$/i.test(fc) ||
      /^(?:pk|pr)\d+b$/i.test(fc) ||
      /^[a-z]{1,2}\d*b$/i.test(fc)
    ) {
      return "base";
    }
    return "other";
  }

  function parseAvtraDate(raw) {
    if (!raw || typeof raw !== "string") return null;
    const s = raw.trim();
    if (!s) return null;

    let m = /^(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(s);
    if (m) {
      const d = new Date(
        Number(m[3]),
        Number(m[2]) - 1,
        Number(m[1]),
        Number(m[4] || 0),
        Number(m[5] || 0),
        Number(m[6] || 0)
      );
      return isNaN(d.getTime()) ? null : d;
    }

    m = /^(\d{4})-(\d{2})-(\d{2})(?:[\sT]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(s);
    if (m) {
      const d = new Date(
        Number(m[1]),
        Number(m[2]) - 1,
        Number(m[3]),
        Number(m[4] || 0),
        Number(m[5] || 0),
        Number(m[6] || 0)
      );
      return isNaN(d.getTime()) ? null : d;
    }

    const fallback = new Date(s);
    return isNaN(fallback.getTime()) ? null : fallback;
  }

  function formatAvtraDuration(raw) {
    if (!raw || typeof raw !== "string") return "";
    const parts = raw.trim().split(":");
    if (parts.length !== 5) return raw.trim();
    const units = ["г", "мес", "д", "ч", "м"];
    const out = [];
    for (let i = 0; i < 5; i++) {
      const val = parts[i].trim();
      if (val && val !== "0") out.push(`${val}${units[i]}`);
    }
    return out.join(" ") || "";
  }

  // Maps header labels ("CC", "BC", "BKD", "AU", "OPN", "Status", "CNT") to aria-describedby IDs
  function getGridColumnMap() {
    const map = {};
    const list = [];
    const gview = document.getElementById(GVIEW_ID);
    if (!gview) return { map, list };

    gview.querySelectorAll('.ui-jqgrid-htable th[id^="tblrbdAllocations_"]').forEach((th) => {
      const hidden = window.getComputedStyle(th).display === "none";
      const label = (th.textContent || "").replace(/\s+/g, " ").trim();
      const key = label.toUpperCase();
      list.push({ id: th.id, label, hidden });
      if (!hidden && key) {
        map[key] = th.id;
      }
    });
    return { map, list };
  }

  // Reads flight info from visible page header/upper grid if allocation XHR wasn't captured yet
  function scrapeHeaderMetaFromDom() {
    const meta = {
      flightDesignator: "",
      routeKey: "",
      depDateStr: "",
      dtdText: "",
      booked: 0,
      capacity: 0,
    };

    // Upper Segment View grid has segmentCode like "CEK-TAS", CAP, BKD
    document.querySelectorAll("table.ui-jqgrid-btable").forEach((tbl) => {
      if (tbl.id === GRID_ID || meta.routeKey) return;
      const cells = Array.from(tbl.querySelectorAll("tr.jqgrow td"));
      for (const td of cells) {
        const txt = (td.textContent || "").trim();
        if (/^[A-Z]{3}-[A-Z]{3}$/.test(txt)) {
          meta.routeKey = txt;
          const row = td.closest("tr");
          const gview = tbl.closest(".ui-jqgrid-view");
          if (row && gview) {
            gview.querySelectorAll(".ui-jqgrid-htable th").forEach((th) => {
              const lbl = (th.textContent || "").trim().toUpperCase();
              const cell = row.cells[th.cellIndex];
              if (!cell) return;
              const num = parseInt((cell.textContent || "").trim(), 10);
              if (lbl === "CAP" && isFinite(num)) meta.capacity = num;
              if (lbl === "BKD" && isFinite(num)) meta.booked = num;
            });
          }
          break;
        }
      }
    });

    // Scan top header text for Dep:DD/MM/YYYY HH:mm, Days To Departure:N, and flight number
    const bodyText = (document.body && document.body.innerText) || "";
    const depM = /Dep\s*:\s*(\d{2}\/\d{2}\/\d{4}\s+\d{2}:\d{2})/i.exec(bodyText);
    if (depM) meta.depDateStr = depM[1];
    const dtdM = /Days\s+To\s+Departure\s*:\s*(-?\d+)/i.exec(bodyText);
    if (dtdM) meta.dtdText = `DTD ${dtdM[1]}д`;
    const fltM = /\b([A-Z0-9]{2}\d{2,4})\b/.exec(bodyText.slice(0, 600));
    if (fltM) meta.flightDesignator = fltM[1];

    return meta;
  }

  function getActiveRouteKey(domMeta) {
    if (state.selectedSegment) return state.selectedSegment.toUpperCase();
    if (state.allocation && state.allocation.origin && state.allocation.destination) {
      return `${state.allocation.origin}-${state.allocation.destination}`.toUpperCase();
    }
    if (domMeta && domMeta.routeKey) return domMeta.routeKey.toUpperCase();
    return "";
  }

  function getTaxesForRoute(routeKey) {
    const key = String(routeKey || "").toUpperCase();
    if (key && state.fetchedTaxesBySeg[key]) {
      return { ...state.fetchedTaxesBySeg[key], source: "api" };
    }
    const map = state.settings.routeTaxes || {};
    if (key && map[key]) {
      return {
        ow: Number(map[key].ow) || 0,
        rt: Number(map[key].rt) || 0,
        source: "route",
      };
    }
    const def = state.settings.defaultTaxes || { ow: 0, rt: 0 };
    return {
      ow: Number(def.ow) || 0,
      rt: Number(def.rt) || 0,
      source: "default",
    };
  }

  function isFareDateValid(fare, nowDate, depDate) {
    const sStart = parseAvtraDate(fare.salesStartDateStr);
    const sEnd = parseAvtraDate(fare.salesEndDateStr);
    if (sStart && nowDate < sStart) return false;
    if (sEnd && nowDate > sEnd) return false;

    if (depDate) {
      const tStart = parseAvtraDate(fare.travelStartDateStr);
      const tEnd = parseAvtraDate(fare.travelEndDateStr);
      if (tStart && depDate < tStart) return false;
      if (tEnd && depDate > tEnd) return false;
    }
    return true;
  }

  function isFareRestricted(fare) {
    const amt = parseFloat(fare.amount);
    if (!isFinite(amt) || amt <= 0) return true;
    if (fare.agentPermitted === "Y" || fare.stationPermitted === "Y") return true;
    return false;
  }

  function formatMoney(amount, currencyCode) {
    if (!isFinite(amount)) return "—";
    const cur = (currencyCode || "USD").toUpperCase();
    const isWhole = Math.abs(amount - Math.round(amount)) < 0.005;
    const numStr = amount.toLocaleString("en-US", {
      minimumFractionDigits: isWhole ? 0 : 2,
      maximumFractionDigits: isWhole ? 0 : 2,
    });
    if (cur === "USD") return `$${numStr}`;
    return `${numStr} ${cur}`;
  }

  function convertToUzs(amount, currencyCode) {
    const cur = (currencyCode || "USD").toUpperCase();
    if (cur === "UZS") return Math.round(amount);
    if (cur === "USD" && state.cbuRate && state.cbuRate.rate > 0) {
      return Math.round(amount * state.cbuRate.rate);
    }
    return null;
  }

  function formatUzs(uzsVal, compact = false) {
    if (uzsVal === null || !isFinite(uzsVal)) return "";
    if (compact) {
      if (uzsVal >= 1000000) return `${(uzsVal / 1000000).toFixed(2)}M сум`;
      if (uzsVal >= 1000) return `${Math.round(uzsVal / 1000).toLocaleString("en-US")}k сум`;
    }
    return `${uzsVal.toLocaleString("en-US")} UZS`;
  }

  function emptyBuckets() {
    return {
      ow_base: null,
      ow_optimal: null,
      ow_comfort: null,
      ow_other: null,
      rt_base: null,
      rt_optimal: null,
      rt_comfort: null,
      rt_other: null,
    };
  }

  function buildSegmentModel(table) {
    const domMeta = scrapeHeaderMetaFromDom();
    const routeKey = getActiveRouteKey(domMeta);
    if (!state.selectedSegment && routeKey) {
      state.selectedSegment = routeKey;
    }

    const taxes = getTaxesForRoute(routeKey);
    const now = new Date();
    const depDateStr = state.allocation ? state.allocation.depDateStr : domMeta.depDateStr;
    const depDate = parseAvtraDate(depDateStr);

    const rbdMap = new Map();
    const segCabins =
      state.allocation &&
      state.allocation.invFltSegCabinClasses &&
      state.allocation.invFltSegCabinClasses[state.selectedSegment]
        ? state.allocation.invFltSegCabinClasses[state.selectedSegment]
        : [];

    let totalBooked = 0;
    let totalCapacity = 0;

    segCabins.forEach((cabin) => {
      totalBooked += Number(cabin.bookedCount) || 0;
      totalCapacity += Number(cabin.capacity) || 0;
      const updates = Array.isArray(cabin.invFltSegCCRBDUpdates) ? cabin.invFltSegCCRBDUpdates : [];
      updates.forEach((u) => {
        const code = String(u.rbd || "").trim();
        if (!code) return;
        const existing = rbdMap.get(code);
        if (existing && existing.allotmentType === "FREE_SALE" && u.allotmentType !== "FREE_SALE") {
          return;
        }
        const isOpen =
          u.availabilityStatus === "LA" && !u.manuallyClosed && Number(u.limitSaleOpen) > 0;
        rbdMap.set(code, {
          rbd: code,
          inInventory: true,
          cabin: cabin.cabinClassCode || "",
          rank: Number(u.rbdRank) || 9999,
          availabilityStatus: u.availabilityStatus || "",
          manuallyClosed: !!u.manuallyClosed,
          isOpen,
          au: Number(u.limitSaleValue) || 0,
          opn: Number(u.limitSaleOpen) || 0,
          bkd: Number(u.bookedCount) || 0,
          allotmentType: u.allotmentType || "",
          allFares: [],
          validFares: [],
          buckets: emptyBuckets(),
          minActiveFare: null,
        });
      });
    });

    if (totalCapacity === 0 && domMeta.capacity > 0) {
      totalCapacity = domMeta.capacity;
      totalBooked = domMeta.booked;
    }

    // Sync/populate from live #tblrbdAllocations DOM rows (covers both live edits and pre-XHR view)
    if (table) {
      const { map: colMap } = getGridColumnMap();
      const rbdColId = colMap.BC || colMap.RBD || "tblrbdAllocations_rbd";
      const ccColId = colMap.CC || "";
      const bkdColId = colMap.BKD || "";
      const auColId = colMap.AU || "";
      const opnColId = colMap.OPN || "";
      const stColId = colMap.STATUS || "";

      const readCellVal = (row, colId) => {
        if (!colId) return null;
        const td = row.querySelector(`td[aria-describedby="${CSS.escape(colId)}"]`);
        if (!td) return null;
        const inp = td.querySelector("input[type='text'], input[type='number']");
        if (inp) return inp.value.trim();
        const sel = td.querySelector("select");
        if (sel) {
          const opt = sel.options[sel.selectedIndex];
          return (opt ? opt.text || opt.value : sel.value || "").trim();
        }
        return (td.textContent || "").trim();
      };

      let domOrder = 1;
      table.querySelectorAll("tr.jqgrow").forEach((row) => {
        const code = readCellVal(row, rbdColId);
        if (!code) return;
        const bkdVal = parseInt(readCellVal(row, bkdColId), 10);
        const auVal = parseInt(readCellVal(row, auColId), 10);
        const opnVal = parseInt(readCellVal(row, opnColId), 10);
        const stRaw = (readCellVal(row, stColId) || "").toUpperCase();
        const ccRaw = readCellVal(row, ccColId) || "Y";

        const domStatusOpen = stRaw ? /^(OPN|OPEN|LA)$/i.test(stRaw) : true;
        const existing = rbdMap.get(code);

        if (existing) {
          // Overlay live UI edits if user modified AU / Status in table
          if (isFinite(auVal)) existing.au = auVal;
          if (isFinite(opnVal)) existing.opn = opnVal;
          if (isFinite(bkdVal)) existing.bkd = bkdVal;
          if (stRaw) {
            existing.isOpen = domStatusOpen && existing.opn > 0;
            existing.availabilityStatus = domStatusOpen ? "LA" : "LC";
          }
        } else {
          const safeOpn = isFinite(opnVal) ? opnVal : 0;
          rbdMap.set(code, {
            rbd: code,
            inInventory: true,
            cabin: ccRaw,
            rank: domOrder++,
            availabilityStatus: domStatusOpen ? "LA" : "LC",
            manuallyClosed: !domStatusOpen,
            isOpen: domStatusOpen && safeOpn > 0,
            au: isFinite(auVal) ? auVal : 0,
            opn: safeOpn,
            bkd: isFinite(bkdVal) ? bkdVal : 0,
            allotmentType: "FREE_SALE",
            allFares: [],
            validFares: [],
            buckets: emptyBuckets(),
            minActiveFare: null,
          });
        }
      });
    }

    // Attach fares from faredetail
    let rawFaresList = [];
    if (state.faresBySeg && typeof state.faresBySeg === "object") {
      const segEntry =
        state.faresBySeg[routeKey] ||
        state.faresBySeg[state.selectedSegment] ||
        state.faresBySeg[Object.keys(state.faresBySeg)[0]];
      if (segEntry && Array.isArray(segEntry.rbdFares)) {
        rawFaresList = segEntry.rbdFares;
      }
    }

    rawFaresList.forEach((f) => {
      const code = String(f.rbdCode || "").trim();
      if (!code) return;
      if (!rbdMap.has(code)) {
        rbdMap.set(code, {
          rbd: code,
          inInventory: false,
          cabin: "—",
          rank: 99999,
          availabilityStatus: "NA",
          manuallyClosed: false,
          isOpen: false,
          au: null,
          opn: null,
          bkd: null,
          allotmentType: "",
          allFares: [],
          validFares: [],
          buckets: emptyBuckets(),
          minActiveFare: null,
        });
      }

      const entry = rbdMap.get(code);
      const isRt = /^return$/i.test(String(f.owrt || "").trim());
      const trip = isRt ? "rt" : "ow";
      const brand = classifyBrand(f);
      const baseAmount = parseFloat(f.amount);
      const safeBase = isFinite(baseAmount) ? baseAmount : 0;
      const taxApplied = isRt ? taxes.rt : taxes.ow;
      const totalAmount = safeBase + taxApplied;
      const dateOk = isFareDateValid(f, now, depDate);
      const restricted = isFareRestricted(f);

      const passFilters =
        (!state.settings.onlyValidDates || dateOk) &&
        (!state.settings.excludeRestricted || !restricted);

      const enriched = {
        raw: f,
        trip,
        owrtLabel: isRt ? "RT" : "OW",
        brand,
        fareClass: String(f.fareClass || ""),
        currencyCode: String(f.currencyCode || "USD").toUpperCase(),
        baseAmount: safeBase,
        taxAmount: taxApplied,
        totalAmount,
        uzsTotal: convertToUzs(totalAmount, f.currencyCode),
        apFormatted: formatAvtraDuration(f.advancePurchase),
        minStayFormatted: formatAvtraDuration(f.minStay),
        maxStayFormatted: formatAvtraDuration(f.maxStay),
        ruleId: f.fareRuleID || "",
        channels: f.frSalesChannels || "",
        agentPermitted: f.agentPermitted,
        agentIDs: f.agentIDs,
        dateOk,
        restricted,
        passFilters,
      };

      entry.allFares.push(enriched);
      if (!passFilters) return;

      entry.validFares.push(enriched);
      const bucketKey = `${trip}_${brand}`;
      if (!entry.buckets[bucketKey] || enriched.totalAmount < entry.buckets[bucketKey].totalAmount) {
        entry.buckets[bucketKey] = enriched;
      }
    });

    const { owrtFilter, brandFilter } = state.settings;
    let cheapestOpenRbd = null;
    let cheapestOpenAmount = Infinity;

    rbdMap.forEach((entry) => {
      const matching = entry.validFares.filter((ef) => {
        if (owrtFilter === "OW" && ef.trip !== "ow") return false;
        if (owrtFilter === "RT" && ef.trip !== "rt") return false;
        if (brandFilter !== "ALL" && ef.brand !== brandFilter) return false;
        return true;
      });

      matching.sort((a, b) => a.totalAmount - b.totalAmount);
      entry.minActiveFare = matching[0] || null;

      if (entry.inInventory && entry.isOpen && entry.minActiveFare) {
        if (
          entry.minActiveFare.totalAmount < cheapestOpenAmount ||
          (entry.minActiveFare.totalAmount === cheapestOpenAmount &&
            cheapestOpenRbd &&
            entry.rank < cheapestOpenRbd.rank)
        ) {
          cheapestOpenAmount = entry.minActiveFare.totalAmount;
          cheapestOpenRbd = entry;
        }
      }
    });

    return {
      routeKey,
      domMeta,
      taxes,
      depDate,
      depDateStr,
      totalBooked,
      totalCapacity,
      rawFaresCount: rawFaresList.length,
      rbdMap,
      cheapestOpenRbd,
    };
  }

  function formatInlineCellBadge(entry) {
    if (!entry || !entry.minActiveFare) return "";
    const { owrtFilter, brandFilter, showUzs } = state.settings;
    const b = entry.buckets;

    let text = "";
    if (owrtFilter === "BOTH") {
      const owCandidates = [b.ow_base, b.ow_optimal, b.ow_comfort, b.ow_other].filter(
        (f) => f && (brandFilter === "ALL" || f.brand === brandFilter)
      );
      const rtCandidates = [b.rt_base, b.rt_optimal, b.rt_comfort, b.rt_other].filter(
        (f) => f && (brandFilter === "ALL" || f.brand === brandFilter)
      );
      owCandidates.sort((x, y) => x.totalAmount - y.totalAmount);
      rtCandidates.sort((x, y) => x.totalAmount - y.totalAmount);
      const parts = [];
      if (owCandidates[0]) {
        parts.push(`OW ${formatMoney(owCandidates[0].totalAmount, owCandidates[0].currencyCode)}`);
      }
      if (rtCandidates[0]) {
        parts.push(`RT ${formatMoney(rtCandidates[0].totalAmount, rtCandidates[0].currencyCode)}`);
      }
      text = parts.join(" / ");
    } else if (brandFilter === "ALL") {
      const prefix = owrtFilter === "RT" ? "rt" : "ow";
      const fBase = b[`${prefix}_base`];
      const fOpt = b[`${prefix}_optimal`];
      const fCom = b[`${prefix}_comfort`];
      const fOth = b[`${prefix}_other`];

      const branded = [];
      if (fBase) branded.push(`B:${formatMoney(fBase.totalAmount, fBase.currencyCode)}`);
      if (fOpt) branded.push(`O:${formatMoney(fOpt.totalAmount, fOpt.currencyCode)}`);
      if (fCom) branded.push(`C:${formatMoney(fCom.totalAmount, fCom.currencyCode)}`);
      if (branded.length === 0 && fOth) {
        branded.push(formatMoney(fOth.totalAmount, fOth.currencyCode));
      } else if (branded.length === 1) {
        const single = fBase || fOpt || fCom;
        branded[0] = formatMoney(single.totalAmount, single.currencyCode);
      }
      text = branded.join(" ");
    } else {
      const mf = entry.minActiveFare;
      text = formatMoney(mf.totalAmount, mf.currencyCode);
    }

    if (showUzs && text && entry.minActiveFare && entry.minActiveFare.uzsTotal !== null) {
      const uzsCompact = formatUzs(entry.minActiveFare.uzsTotal, true);
      if (uzsCompact) text += ` · ${uzsCompact}`;
    }
    return text;
  }

  /* ========================================================================
   * 4. JQGRID COLUMN DETECTION & NON-DESTRUCTIVE INLINE RENDERING
   * ======================================================================== */

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function detectPriceTargetColumn(table) {
    const rows = Array.from(table.querySelectorAll("tr.jqgrow")).slice(0, 8);
    if (rows.length === 0) {
      return { col: "tblrbdAllocations_rbd", pos: "after", reason: "no-jqgrow-rows" };
    }

    // Priority 1: Explicit "CNT" or "$" or "Fare" column header in #gview_tblrbdAllocations
    const { map: colMap } = getGridColumnMap();
    if (colMap.CNT) {
      return { col: colMap.CNT, pos: "before", reason: "header-CNT" };
    }
    if (colMap.$ || colMap.FARE || colMap.FARES) {
      const id = colMap.$ || colMap.FARE || colMap.FARES;
      return { col: id, pos: "before", reason: "header-FARE" };
    }

    // Priority 2: Cell containing "$" or fare/dollar icon
    for (const row of rows) {
      const cells = row.querySelectorAll('td[aria-describedby^="tblrbdAllocations_"]');
      for (const td of cells) {
        const desc = td.getAttribute("aria-describedby");
        if (!desc || desc === "tblrbdAllocations_rbd") continue;
        if (window.getComputedStyle(td).display === "none") continue;
        if (td.querySelector("input, select, textarea")) continue;

        const txt = (td.textContent || "").trim();
        if (txt === "$") {
          return { col: desc, pos: "before", reason: "cell-text-dollar" };
        }
        const iconEl = td.querySelector("a, span, button, i, img, div");
        if (iconEl) {
          const blob = [
            iconEl.className || "",
            iconEl.id || "",
            iconEl.getAttribute("title") || "",
            iconEl.getAttribute("onclick") || "",
            iconEl.getAttribute("src") || "",
            (iconEl.textContent || "").trim(),
          ].join(" ");
          if (/(?:^|\s)\$$|\b(fare|faredetail|fare_detail|dollar|cnt)\b/i.test(blob)) {
            return { col: desc, pos: "before", reason: "cell-icon-match" };
          }
        }
      }
    }

    // Priority 3: Fallback to BC / RBD cell itself
    const rbdId = colMap.BC || colMap.RBD || "tblrbdAllocations_rbd";
    return { col: rbdId, pos: "after", reason: "fallback-rbd-cell" };
  }

  function adjustTargetColumnWidth(table, colId, desiredMinPx) {
    const gview = document.getElementById(GVIEW_ID);
    if (!gview || !table) return;
    const htable = gview.querySelector(".ui-jqgrid-htable");
    const th = document.getElementById(colId);
    const firstRow = table.querySelector("tr.jqgfirstrow");
    if (!htable || !th || !firstRow) return;

    restoreAdjustedColumnWidths(table);
    if (!desiredMinPx || desiredMinPx <= 0) return;

    const colIdx = th.cellIndex;
    const firstTd = firstRow.cells[colIdx];
    if (!firstTd) return;

    const thW = parseFloat(th.style.width);
    const tdW = parseFloat(firstTd.style.width);
    if (!isFinite(thW) || !isFinite(tdW) || thW >= desiredMinPx) return;

    const delta = Math.round(desiredMinPx - thW);
    th.setAttribute("data-avtra-orig-w", th.style.width);
    firstTd.setAttribute("data-avtra-orig-w", firstTd.style.width);
    th.style.width = `${desiredMinPx}px`;
    firstTd.style.width = `${desiredMinPx}px`;

    const htableW = parseFloat(htable.style.width);
    const btableW = parseFloat(table.style.width);
    if (isFinite(htableW) && htable.style.width.endsWith("px")) {
      htable.setAttribute("data-avtra-orig-w", htable.style.width);
      htable.style.width = `${Math.round(htableW + delta)}px`;
    }
    if (isFinite(btableW) && table.style.width.endsWith("px")) {
      table.setAttribute("data-avtra-orig-w", table.style.width);
      table.style.width = `${Math.round(btableW + delta)}px`;
    }
  }

  function restoreAdjustedColumnWidths(table) {
    const gview = document.getElementById(GVIEW_ID);
    const scope = gview || table;
    if (!scope) return;
    scope.querySelectorAll("[data-avtra-orig-w]").forEach((el) => {
      el.style.width = el.getAttribute("data-avtra-orig-w");
      el.removeAttribute("data-avtra-orig-w");
    });
  }

  function clearInlineGridPrices(table) {
    if (!table) return;
    table.querySelectorAll("td[data-avtra-price], td[data-avtra-rbd]").forEach((td) => {
      td.removeAttribute("data-avtra-price");
      td.removeAttribute("data-avtra-pos");
      td.removeAttribute("data-avtra-rbd");
      td.removeAttribute("data-avtra-cheapest");
      td.removeAttribute("data-avtra-closed");
    });
    restoreAdjustedColumnWidths(table);
  }

  function renderInlineGridPrices(table, model) {
    if (!table || !state.settings.enableRbdWidget) {
      clearInlineGridPrices(table);
      return;
    }

    const detected = detectPriceTargetColumn(table);
    state.detectedCol = detected.col;
    state.detectedColReason = detected.reason;

    const { map: colMap } = getGridColumnMap();
    const rbdColId = colMap.BC || colMap.RBD || "tblrbdAllocations_rbd";
    const rows = table.querySelectorAll("tr.jqgrow");
    let maxBadgeLen = 0;

    rows.forEach((row) => {
      row.querySelectorAll("td[data-avtra-price]").forEach((oldTd) => {
        if (oldTd.getAttribute("aria-describedby") !== detected.col) {
          oldTd.removeAttribute("data-avtra-price");
          oldTd.removeAttribute("data-avtra-pos");
          oldTd.removeAttribute("data-avtra-rbd");
          oldTd.removeAttribute("data-avtra-cheapest");
          oldTd.removeAttribute("data-avtra-closed");
        }
      });

      const rbdCell = row.querySelector(`td[aria-describedby="${CSS.escape(rbdColId)}"]`);
      if (!rbdCell) return;
      const rbdCode = (rbdCell.getAttribute("title") || rbdCell.textContent || "").trim();
      if (!rbdCode) return;

      const targetTd =
        row.querySelector(`td[aria-describedby="${CSS.escape(detected.col)}"]`) || rbdCell;
      const entry = model.rbdMap.get(rbdCode);
      const badgeText = formatInlineCellBadge(entry);

      if (badgeText.length > maxBadgeLen) maxBadgeLen = badgeText.length;

      if (targetTd.getAttribute("data-avtra-price") !== badgeText) {
        targetTd.setAttribute("data-avtra-price", badgeText);
      }
      targetTd.setAttribute("data-avtra-pos", targetTd === rbdCell ? "after" : detected.pos);
      targetTd.setAttribute("data-avtra-rbd", rbdCode);
      rbdCell.setAttribute("data-avtra-rbd", rbdCode);

      const isCheapest =
        model.cheapestOpenRbd && model.cheapestOpenRbd.rbd === rbdCode ? "1" : "0";
      if (isCheapest === "1") targetTd.setAttribute("data-avtra-cheapest", "1");
      else targetTd.removeAttribute("data-avtra-cheapest");

      const isClosed = entry && !entry.isOpen ? "1" : "0";
      if (isClosed === "1") targetTd.setAttribute("data-avtra-closed", "1");
      else targetTd.removeAttribute("data-avtra-closed");
    });

    if (maxBadgeLen > 0) {
      const desiredWidth = Math.min(320, Math.max(110, 48 + Math.ceil(maxBadgeLen * 6.8) + 20));
      adjustTargetColumnWidth(table, detected.col, desiredWidth);
    } else {
      restoreAdjustedColumnWidths(table);
    }
  }

  /* ========================================================================
   * 5. ADAPTIVE TABLE HEIGHT (ResizeObserver + window.resize + self-check)
   * ======================================================================== */

  function findActionButtonsMetrics(gbox) {
    if (!gbox) return { barHeight: 54, lowestBtn: null, fixedTop: null };
    const btns = Array.from(
      document.querySelectorAll("button, input[type='button'], a.action")
    ).filter((b) => {
      if (b.closest(".ui-dialog, .modal, #avtra-rbd-dock, #avtra-rbd-mini-btn")) return false;
      if (!isElementVisible(b)) return false;
      const label = (b.textContent || b.value || "").replace(/\s+/g, " ").trim().toLowerCase();
      return (
        label === "save" ||
        label === "edit" ||
        label === "reset" ||
        label === "back" ||
        label === "show history" ||
        label === "nesting"
      );
    });

    if (btns.length === 0) {
      return { barHeight: 52, lowestBtn: null, fixedTop: null };
    }

    let maxBottom = 0;
    let lowestBtn = btns[0];
    let maxBtnH = 34;
    let fixedTop = null;

    btns.forEach((b) => {
      const r = b.getBoundingClientRect();
      if (r.bottom > maxBottom) {
        maxBottom = r.bottom;
        lowestBtn = b;
      }
      if (r.height > maxBtnH && r.height < 80) maxBtnH = r.height;

      let anc = b;
      while (anc && anc !== document.body) {
        const pos = window.getComputedStyle(anc).position;
        if (pos === "fixed") {
          const ar = anc.getBoundingClientRect();
          if (fixedTop === null || ar.top < fixedTop) fixedTop = ar.top;
          break;
        }
        anc = anc.parentElement;
      }
    });

    return {
      barHeight: maxBtnH + 22,
      lowestBtn,
      fixedTop,
    };
  }

  function getEffectiveViewportHeight() {
    let vh = window.innerHeight || document.documentElement.clientHeight || 800;
    try {
      if (window.frameElement && window.parent && window.parent !== window) {
        const fr = window.frameElement.getBoundingClientRect();
        const parentVisible = window.parent.innerHeight - Math.max(0, fr.top) - 26;
        if (parentVisible > 350) {
          vh = Math.min(vh, parentVisible);
        }
      }
    } catch (_e) {
      // ignore if cross-origin
    }
    return vh;
  }

  function restoreOriginalGridHeights() {
    document.querySelectorAll(".avtra-upper-bdiv-compact").forEach((el) => {
      el.classList.remove("avtra-upper-bdiv-compact");
    });
    document.querySelectorAll("[data-avtra-orig-h]").forEach((el) => {
      const orig = el.getAttribute("data-avtra-orig-h");
      if (orig) el.style.height = orig;
      else el.style.removeProperty("height");
      el.style.removeProperty("max-height");
      el.removeAttribute("data-avtra-orig-h");
    });
  }

  function recalcAdaptiveLayout() {
    cancelAnimationFrame(layoutRaf);
    layoutRaf = requestAnimationFrame(() => {
      const table = document.getElementById(GRID_ID);
      const gview = document.getElementById(GVIEW_ID);
      const gbox = document.getElementById(GBOX_ID);
      const rbdBdiv = gview ? gview.querySelector(".ui-jqgrid-bdiv") : null;

      const active =
        state.settings.enableRbdWidget &&
        state.settings.fullscreenMode &&
        table &&
        rbdBdiv &&
        isElementVisible(gbox);

      if (!active) {
        restoreOriginalGridHeights();
        return;
      }

      const gboxRect = gbox.getBoundingClientRect();

      // 1. Compact upper small jqGrid tables (Segment View / Leg View)
      document.querySelectorAll(".ui-jqgrid-bdiv").forEach((bdiv) => {
        if (bdiv === rbdBdiv) return;
        if (bdiv.closest(".ui-dialog, .modal")) return;
        if (!isElementVisible(bdiv)) return;
        const r = bdiv.getBoundingClientRect();
        if (r.top < gboxRect.top) {
          if (!bdiv.hasAttribute("data-avtra-orig-h")) {
            bdiv.setAttribute("data-avtra-orig-h", bdiv.style.height || "");
          }
          bdiv.classList.add("avtra-upper-bdiv-compact");
        }
      });

      // 2. Relax constraining fixed heights on immediate grid/tab wrappers
      let anc = gbox.parentElement;
      for (let depth = 0; depth < 4 && anc && anc !== document.body; depth++) {
        const cs = window.getComputedStyle(anc);
        if (anc.style.height && anc.style.height.endsWith("px")) {
          if (!anc.hasAttribute("data-avtra-orig-h")) {
            anc.setAttribute("data-avtra-orig-h", anc.style.height);
          }
          anc.style.setProperty("height", "auto", "important");
        }
        if (cs.maxHeight && cs.maxHeight.endsWith("px") && parseFloat(cs.maxHeight) < 600) {
          if (!anc.hasAttribute("data-avtra-orig-h")) {
            anc.setAttribute("data-avtra-orig-h", anc.style.height || "");
          }
          anc.style.setProperty("max-height", "none", "important");
        }
        anc = anc.parentElement;
      }

      // 3. Calculate target height from actual component heights (ignoring empty white gaps)
      if (!rbdBdiv.hasAttribute("data-avtra-orig-h")) {
        rbdBdiv.setAttribute("data-avtra-orig-h", rbdBdiv.style.height || "");
      }

      const viewportH = getEffectiveViewportHeight();
      const bdivTop = rbdBdiv.getBoundingClientRect().top;
      const dockH =
        ui.dock && !ui.dock.hidden ? ui.dock.getBoundingClientRect().height + 14 : 8;
      const btnMetrics = findActionButtonsMetrics(gbox);

      const bottomCeiling =
        btnMetrics.fixedTop !== null
          ? Math.min(viewportH, btnMetrics.fixedTop - 6)
          : viewportH - btnMetrics.barHeight;

      const minGridH = state.settings.matrixOpen && !state.settings.dockCollapsed ? 165 : 220;
      let targetH = Math.max(minGridH, Math.floor(bottomCeiling - bdivTop - dockH - 8));
      const currentH = rbdBdiv.getBoundingClientRect().height;

      if (Math.abs(currentH - targetH) > 2) {
        rbdBdiv.style.setProperty("height", `${targetH}px`, "important");
        rbdBdiv.style.setProperty("max-height", "none", "important");

        // Post-layout calibration: if native bottom buttons got pushed past viewport bottom, trim exact overflow
        if (btnMetrics.lowestBtn) {
          const afterBtnBottom = btnMetrics.lowestBtn.getBoundingClientRect().bottom;
          const overflow = Math.ceil(afterBtnBottom - (viewportH - 8));
          if (overflow > 2 && targetH - overflow >= minGridH) {
            targetH -= overflow;
            rbdBdiv.style.setProperty("height", `${targetH}px`, "important");
          }
        }
      }
    });
  }

  /* ========================================================================
   * 6. CUSTOM DOCK PANEL, RBD PRICE MATRIX, TSV COPY & HOVER TOOLTIP
   * ======================================================================== */

  function escapeHtml(val) {
    return String(val == null ? "" : val)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function syncRootClasses() {
    const root = document.documentElement;
    root.classList.toggle("avtra-rbd-enabled", !!state.settings.enableRbdWidget);
    root.classList.toggle(
      "avtra-rbd-fullscreen",
      !!(state.settings.enableRbdWidget && state.settings.fullscreenMode)
    );
  }

  function computeDaysToDeparture(depDate, fallbackText) {
    if (!depDate) return fallbackText || "";
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const depStart = new Date(
      depDate.getFullYear(),
      depDate.getMonth(),
      depDate.getDate()
    ).getTime();
    const diffDays = Math.round((depStart - todayStart) / 86400000);
    if (diffDays < 0) return `DTD ${diffDays}д`;
    if (diffDays === 0) return "Сегодня (0д)";
    return `DTD ${diffDays}д`;
  }

  function ensureUiMounted() {
    if (!ui.dock) buildDockDom();

    if (!ui.miniBtn) {
      const btn = document.createElement("button");
      btn.id = "avtra-rbd-mini-btn";
      btn.type = "button";
      btn.hidden = true;
      btn.title = "Развернуть панель цен RBD";
      btn.addEventListener("click", () => {
        state.settings.dockCollapsed = false;
        persistSettingsPatch({ fields: { dockCollapsed: false } });
        scheduleRender(10);
      });
      document.body.appendChild(btn);
      ui.miniBtn = btn;
    }

    if (!ui.tooltip) {
      const tip = document.createElement("div");
      tip.id = "avtra-rbd-tooltip";
      tip.hidden = true;
      document.body.appendChild(tip);
      ui.tooltip = tip;
    }

    // Mount directly after #gbox_tblrbdAllocations so it always spans 100% of grid width
    const gbox = document.getElementById(GBOX_ID);
    if (gbox && gbox.nextElementSibling !== ui.dock) {
      gbox.insertAdjacentElement("afterend", ui.dock);
    }
  }

  function buildDockDom() {
    const dock = document.createElement("section");
    dock.id = "avtra-rbd-dock";
    dock.hidden = true;

    dock.innerHTML = `
      <div class="avtra-dock-bar">
        <div class="avtra-flight-badge" data-role="flight-badge">Рейс —</div>
        <div class="avtra-status-pill is-muted" data-role="min-open-pill">Загрузка…</div>

        <select class="avtra-ctrl-select" data-role="seg-select" title="Сегмент маршрута" hidden></select>

        <div class="avtra-seg-group" role="group" aria-label="Тип перелёта">
          <button type="button" class="avtra-seg-btn" data-owrt="OW">One Way</button>
          <button type="button" class="avtra-seg-btn" data-owrt="RT">Return</button>
          <button type="button" class="avtra-seg-btn" data-owrt="BOTH">OW + RT</button>
        </div>

        <select class="avtra-ctrl-select" data-role="brand-select" title="Фильтр тарифного бренда">
          <option value="ALL">Все (B/O/C)</option>
          <option value="base">Base</option>
          <option value="optimal">Optimal</option>
          <option value="comfort">Comfort</option>
          <option value="other">Прочие</option>
        </select>

        <div class="avtra-tax-group" data-role="tax-box" title="Таксы и сборы для текущего маршрута (сохраняются автоматически)">
          <span data-role="tax-route-lbl">+$ Таксы</span>
          <span>OW</span>
          <input type="number" class="avtra-tax-input" data-role="tax-ow" min="0" step="0.5" value="0">
          <span>RT</span>
          <input type="number" class="avtra-tax-input" data-role="tax-rt" min="0" step="0.5" value="0">
        </div>

        <label class="avtra-chk" title="Скрывать агентские (agentPermitted=Y) и нулевые (0$) тарифы">
          <input type="checkbox" data-role="chk-no-agent">
          <span>Без агент./0$</span>
        </label>
        <label class="avtra-chk" title="Фильтровать по датам продажи (salesStart/End) и вылета (travelStart/End)">
          <input type="checkbox" data-role="chk-valid-dates">
          <span>Только актуальные</span>
        </label>
        <label class="avtra-chk" title="Показывать эквивалент в UZS по официальному курсу ЦБУ">
          <input type="checkbox" data-role="chk-show-uzs">
          <span>Показывать UZS</span>
        </label>
        <label class="avtra-chk" title="Ужать верхние таблицы и растянуть #tblrbdAllocations до нижних кнопок">
          <input type="checkbox" data-role="chk-fullscreen">
          <span>На весь экран</span>
        </label>

        <div class="avtra-dock-actions">
          <button type="button" class="avtra-btn" data-role="btn-refresh" title="Перезапросить /faredetail и курс ЦБУ">Обновить цены</button>
          <button type="button" class="avtra-btn" data-role="btn-copy-tsv" title="Скопировать таблицу цен в формате TSV для вставки в Excel">Копировать TSV</button>
          <button type="button" class="avtra-btn avtra-btn-primary" data-role="btn-matrix">Матрица цен ▾</button>
          <button type="button" class="avtra-btn avtra-btn-icon" data-role="btn-collapse" title="Свернуть панель в мини-кнопку">—</button>
        </div>
      </div>

      <div class="avtra-matrix-panel" data-role="matrix-panel" hidden>
        <div class="avtra-matrix-toolbar">
          <div class="avtra-matrix-toolbar-left">
            <input type="text" class="avtra-search-input" data-role="matrix-search" placeholder="Поиск RBD (напр. V, PR, PK)...">
            <label class="avtra-chk">
              <input type="checkbox" data-role="chk-matrix-open">
              <span>Только открытые (OPN)</span>
            </label>
          </div>
          <div class="avtra-matrix-meta" data-role="matrix-meta"></div>
        </div>
        <div class="avtra-matrix-scroll">
          <table class="avtra-matrix-table">
            <thead>
              <tr data-role="matrix-head-row"></tr>
            </thead>
            <tbody data-role="matrix-body"></tbody>
          </table>
        </div>
      </div>
    `;

    ui.dock = dock;
    ui.flightBadge = dock.querySelector('[data-role="flight-badge"]');
    ui.minOpenPill = dock.querySelector('[data-role="min-open-pill"]');
    ui.segSelect = dock.querySelector('[data-role="seg-select"]');
    ui.owrtBtns = Array.from(dock.querySelectorAll("[data-owrt]"));
    ui.brandSelect = dock.querySelector('[data-role="brand-select"]');
    ui.taxOwInput = dock.querySelector('[data-role="tax-ow"]');
    ui.taxRtInput = dock.querySelector('[data-role="tax-rt"]');
    ui.taxRouteLabel = dock.querySelector('[data-role="tax-route-lbl"]');
    ui.chkNoAgent = dock.querySelector('[data-role="chk-no-agent"]');
    ui.chkValidDates = dock.querySelector('[data-role="chk-valid-dates"]');
    ui.chkShowUzs = dock.querySelector('[data-role="chk-show-uzs"]');
    ui.chkFullscreen = dock.querySelector('[data-role="chk-fullscreen"]');
    ui.btnRefresh = dock.querySelector('[data-role="btn-refresh"]');
    ui.btnCopyTsv = dock.querySelector('[data-role="btn-copy-tsv"]');
    ui.btnToggleMatrix = dock.querySelector('[data-role="btn-matrix"]');
    ui.btnCollapseDock = dock.querySelector('[data-role="btn-collapse"]');
    ui.matrixPanel = dock.querySelector('[data-role="matrix-panel"]');
    ui.matrixSearchInput = dock.querySelector('[data-role="matrix-search"]');
    ui.chkMatrixOnlyOpen = dock.querySelector('[data-role="chk-matrix-open"]');
    ui.matrixMeta = dock.querySelector('[data-role="matrix-meta"]');
    ui.matrixHeadRow = dock.querySelector('[data-role="matrix-head-row"]');
    ui.matrixBody = dock.querySelector('[data-role="matrix-body"]');

    bindDockEvents();
    syncControlsFromSettings();
  }

  function syncControlsFromSettings() {
    if (!ui.dock) return;
    const cfg = state.settings;
    ui.owrtBtns.forEach((btn) => {
      btn.classList.toggle("is-active", btn.getAttribute("data-owrt") === cfg.owrtFilter);
    });
    ui.brandSelect.value = cfg.brandFilter;
    ui.chkNoAgent.checked = !!cfg.excludeRestricted;
    ui.chkValidDates.checked = !!cfg.onlyValidDates;
    ui.chkShowUzs.checked = !!cfg.showUzs;
    ui.chkFullscreen.checked = !!cfg.fullscreenMode;
    ui.chkMatrixOnlyOpen.checked = !!cfg.onlyOpenInMatrix;
    ui.matrixPanel.hidden = !cfg.matrixOpen;
    ui.btnToggleMatrix.textContent = cfg.matrixOpen ? "Матрица цен ▴" : "Матрица цен ▾";

    const routeKey = getActiveRouteKey(state.lastModel && state.lastModel.domMeta);
    const taxes = getTaxesForRoute(routeKey);
    if (document.activeElement !== ui.taxOwInput) ui.taxOwInput.value = taxes.ow;
    if (document.activeElement !== ui.taxRtInput) ui.taxRtInput.value = taxes.rt;
    ui.taxRouteLabel.textContent = routeKey ? `+$ Таксы (${routeKey})` : "+$ Таксы";
  }

  function bindDockEvents() {
    ui.owrtBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        const val = btn.getAttribute("data-owrt");
        state.settings.owrtFilter = val;
        persistSettingsPatch({ fields: { owrtFilter: val } });
        syncControlsFromSettings();
        scheduleRender(10);
      });
    });

    ui.brandSelect.addEventListener("change", () => {
      state.settings.brandFilter = ui.brandSelect.value;
      persistSettingsPatch({ fields: { brandFilter: ui.brandSelect.value } });
      scheduleRender(10);
    });

    ui.segSelect.addEventListener("change", () => {
      state.selectedSegment = ui.segSelect.value;
      syncControlsFromSettings();
      triggerTaxesAdapter(state.allocation, state.selectedSegment);
      scheduleRender(10);
    });

    const onTaxInput = () => {
      const routeKey =
        getActiveRouteKey(state.lastModel && state.lastModel.domMeta) || "DEFAULT";
      const ow = Math.max(0, parseFloat(ui.taxOwInput.value) || 0);
      const rt = Math.max(0, parseFloat(ui.taxRtInput.value) || 0);
      if (routeKey === "DEFAULT") {
        state.settings.defaultTaxes = { ow, rt };
        persistSettingsPatch({ defaultTaxes: { ow, rt } });
      } else {
        state.settings.routeTaxes = {
          ...(state.settings.routeTaxes || {}),
          [routeKey]: { ow, rt },
        };
        persistSettingsPatch({ routeTax: { route: routeKey, ow, rt } });
      }
      scheduleRender(25);
    };

    ui.taxOwInput.addEventListener("input", onTaxInput);
    ui.taxRtInput.addEventListener("input", onTaxInput);

    ui.chkNoAgent.addEventListener("change", () => {
      state.settings.excludeRestricted = ui.chkNoAgent.checked;
      persistSettingsPatch({ fields: { excludeRestricted: ui.chkNoAgent.checked } });
      scheduleRender(10);
    });

    ui.chkValidDates.addEventListener("change", () => {
      state.settings.onlyValidDates = ui.chkValidDates.checked;
      persistSettingsPatch({ fields: { onlyValidDates: ui.chkValidDates.checked } });
      scheduleRender(10);
    });

    ui.chkShowUzs.addEventListener("change", async () => {
      state.settings.showUzs = ui.chkShowUzs.checked;
      persistSettingsPatch({ fields: { showUzs: ui.chkShowUzs.checked } });
      if (ui.chkShowUzs.checked && !state.cbuRate) {
        const resp = await sendBridgeRequest("GET_USD_RATE", null, 2000);
        if (resp && resp.ok && resp.data && resp.data.rateInfo) {
          state.cbuRate = resp.data.rateInfo;
        }
      }
      scheduleRender(10);
    });

    ui.chkFullscreen.addEventListener("change", () => {
      state.settings.fullscreenMode = ui.chkFullscreen.checked;
      syncRootClasses();
      persistSettingsPatch({ fields: { fullscreenMode: ui.chkFullscreen.checked } });
      recalcAdaptiveLayout();
    });

    ui.btnRefresh.addEventListener("click", async () => {
      sendBridgeRequest("GET_USD_RATE", null, 2000).then((resp) => {
        if (resp && resp.ok && resp.data && resp.data.rateInfo) {
          state.cbuRate = resp.data.rateInfo;
          scheduleRender(10);
        }
      });

      tryRecoverStateFromPage();
      if (state.flightId) {
        await fetchFareDetailFallback(state.flightId, state.airlineId || "26", true);
      } else {
        // Trigger Avtra's own top-right flight refresh button if flight was opened before extension reload
        const nativeRefreshBtn = document.querySelector(
          "#btnRefresh, .refresh-btn, button[title*='Refresh' i], a[title*='Refresh' i]"
        );
        if (nativeRefreshBtn && isElementVisible(nativeRefreshBtn)) {
          nativeRefreshBtn.click();
        }
      }
    });

    ui.btnCopyTsv.addEventListener("click", () => {
      copyMatrixAsTsv();
    });

    ui.btnToggleMatrix.addEventListener("click", () => {
      state.settings.matrixOpen = !state.settings.matrixOpen;
      persistSettingsPatch({ fields: { matrixOpen: state.settings.matrixOpen } });
      syncControlsFromSettings();
      scheduleRender(10);
    });

    ui.btnCollapseDock.addEventListener("click", () => {
      state.settings.dockCollapsed = true;
      persistSettingsPatch({ fields: { dockCollapsed: true } });
      scheduleRender(10);
    });

    ui.matrixSearchInput.addEventListener("input", () => {
      state.matrixSearch = ui.matrixSearchInput.value.trim().toUpperCase();
      scheduleRender(15);
    });

    ui.chkMatrixOnlyOpen.addEventListener("change", () => {
      state.settings.onlyOpenInMatrix = ui.chkMatrixOnlyOpen.checked;
      persistSettingsPatch({ fields: { onlyOpenInMatrix: ui.chkMatrixOnlyOpen.checked } });
      scheduleRender(10);
    });
  }

  const MATRIX_COLUMNS = [
    { key: "rbd", label: "RBD" },
    { key: "rank", label: "Rank" },
    { key: "status", label: "Статус" },
    { key: "counts", label: "AU / OPN / BKD" },
    { key: "ow_base", label: "OW Base" },
    { key: "ow_optimal", label: "OW Optimal" },
    { key: "ow_comfort", label: "OW Comfort" },
    { key: "rt_base", label: "RT Base" },
    { key: "rt_optimal", label: "RT Optimal" },
    { key: "rt_comfort", label: "RT Comfort" },
    { key: "other", label: "Прочие" },
    { key: "apRule", label: "AP / Rule" },
  ];

  function getOtherFare(entry) {
    const ow = entry.buckets.ow_other;
    const rt = entry.buckets.rt_other;
    if (ow && rt) return ow.totalAmount <= rt.totalAmount ? ow : rt;
    return ow || rt || null;
  }

  function getSortValue(entry, colKey) {
    switch (colKey) {
      case "rbd":
        return entry.rbd;
      case "rank":
        return entry.rank;
      case "status":
        return entry.inInventory ? (entry.isOpen ? 0 : 1) : 2;
      case "counts":
        return entry.opn == null ? -1 : entry.opn;
      case "ow_base":
      case "ow_optimal":
      case "ow_comfort":
      case "rt_base":
      case "rt_optimal":
      case "rt_comfort":
        return entry.buckets[colKey] ? entry.buckets[colKey].totalAmount : Infinity;
      case "other": {
        const oth = getOtherFare(entry);
        return oth ? oth.totalAmount : Infinity;
      }
      case "apRule": {
        const ref = entry.minActiveFare || entry.validFares[0];
        return ref ? String(ref.ruleId || "") : "zzzz";
      }
      case "minActive":
      default:
        return entry.minActiveFare ? entry.minActiveFare.totalAmount : Infinity;
    }
  }

  function getSortedMatrixEntries(model) {
    let list = Array.from(model.rbdMap.values());
    if (state.matrixSearch) {
      list = list.filter((e) => e.rbd.toUpperCase().includes(state.matrixSearch));
    }
    if (state.settings.onlyOpenInMatrix) {
      list = list.filter((e) => e.inInventory && e.isOpen);
    }

    const { col, dir } = state.matrixSort;
    const mult = dir === "desc" ? -1 : 1;

    list.sort((a, b) => {
      if (col === "minActive" && a.inInventory !== b.inInventory) {
        return a.inInventory ? -1 : 1;
      }
      const va = getSortValue(a, col);
      const vb = getSortValue(b, col);
      if (typeof va === "string" && typeof vb === "string") {
        const cmp = va.localeCompare(vb);
        if (cmp !== 0) return cmp * mult;
      } else if (va !== vb) {
        if (va === Infinity) return 1;
        if (vb === Infinity) return -1;
        return (va < vb ? -1 : 1) * mult;
      }
      return a.rank - b.rank;
    });

    return list;
  }

  function renderPriceCellHtml(fareObj, showUzs) {
    if (!fareObj) return '<span class="avtra-cell-empty">—</span>';
    let html = escapeHtml(formatMoney(fareObj.totalAmount, fareObj.currencyCode));
    if (showUzs && fareObj.uzsTotal !== null) {
      html += `<span class="avtra-uzs-sub">${escapeHtml(formatUzs(fareObj.uzsTotal, false))}</span>`;
    }
    return html;
  }

  function renderDockAndMatrix(table, model) {
    if (!ui.dock) return;
    const gridVisible = !!(table && isElementVisible(document.getElementById(GBOX_ID)));

    if (!state.settings.enableRbdWidget || !gridVisible) {
      ui.dock.hidden = true;
      if (ui.miniBtn) ui.miniBtn.hidden = true;
      hideTooltip();
      return;
    }

    const alloc = state.allocation;
    const fltNo = (alloc && alloc.flightDesignator) || model.domMeta.flightDesignator || "";
    const depStr = model.depDateStr || "";
    const lfPct =
      model.totalCapacity > 0
        ? ((model.totalBooked / model.totalCapacity) * 100).toFixed(1)
        : "0.0";
    const dtd = computeDaysToDeparture(model.depDate, model.domMeta.dtdText);

    const flightParts = [];
    if (fltNo) flightParts.push(fltNo);
    if (model.routeKey) flightParts.push(model.routeKey);
    if (depStr) flightParts.push(depStr);
    if (model.totalCapacity > 0) {
      flightParts.push(`LF ${lfPct}% (${model.totalBooked}/${model.totalCapacity})`);
    }
    const flightLabel =
      flightParts.length > 0 ? flightParts.join(" · ") : "Ожидание данных рейса…";

    if (state.settings.dockCollapsed) {
      ui.dock.hidden = true;
      ui.miniBtn.hidden = false;
      const minText =
        model.cheapestOpenRbd && model.cheapestOpenRbd.minActiveFare
          ? ` · мин. ${model.cheapestOpenRbd.rbd} ${formatMoney(
              model.cheapestOpenRbd.minActiveFare.totalAmount,
              model.cheapestOpenRbd.minActiveFare.currencyCode
            )}`
          : "";
      ui.miniBtn.textContent = `RBD Цены: ${fltNo || model.routeKey}${minText} ▴`;
      return;
    }

    ui.miniBtn.hidden = true;
    ui.dock.hidden = false;

    ui.flightBadge.innerHTML = `${escapeHtml(flightLabel)}${
      dtd ? ` <span class="avtra-flight-dtd">${escapeHtml(dtd)}</span>` : ""
    }`;

    if (state.loadingFares && !state.faresBySeg) {
      ui.minOpenPill.className = "avtra-status-pill is-muted";
      ui.minOpenPill.textContent = "Загрузка тарифов…";
    } else if (state.lastFareError && !state.faresBySeg) {
      ui.minOpenPill.className = "avtra-status-pill is-muted";
      ui.minOpenPill.textContent = `Тарифы: ${state.lastFareError}`;
    } else if (model.cheapestOpenRbd && model.cheapestOpenRbd.minActiveFare) {
      const mf = model.cheapestOpenRbd.minActiveFare;
      let label = `Мин. OPN: ${model.cheapestOpenRbd.rbd} — ${formatMoney(
        mf.totalAmount,
        mf.currencyCode
      )}`;
      if (state.settings.showUzs && mf.uzsTotal !== null) {
        label += ` (${formatUzs(mf.uzsTotal, true)})`;
      }
      ui.minOpenPill.className = "avtra-status-pill";
      ui.minOpenPill.textContent = label;
    } else if (!state.flightId) {
      ui.minOpenPill.className = "avtra-status-pill is-muted";
      ui.minOpenPill.textContent = "Нажмите ↻ у рейса или кликните $";
    } else {
      ui.minOpenPill.className = "avtra-status-pill is-muted";
      ui.minOpenPill.textContent =
        model.rawFaresCount > 0 ? "Нет открытых RBD по фильтру" : "Тарифы не найдены";
    }

    const segKeys =
      alloc && alloc.invFltSegCabinClasses ? Object.keys(alloc.invFltSegCabinClasses) : [];
    if (segKeys.length > 1) {
      ui.segSelect.hidden = false;
      const curOpts = Array.from(ui.segSelect.options)
        .map((o) => o.value)
        .join(",");
      if (curOpts !== segKeys.join(",")) {
        ui.segSelect.innerHTML = segKeys
          .map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`)
          .join("");
      }
      ui.segSelect.value = state.selectedSegment;
    } else {
      ui.segSelect.hidden = true;
    }

    syncControlsFromSettings();

    if (!state.settings.matrixOpen) return;

    ui.matrixHeadRow.innerHTML = MATRIX_COLUMNS.map((c) => {
      const isSorted = state.matrixSort.col === c.key;
      const arrow = isSorted ? (state.matrixSort.dir === "asc" ? " ▲" : " ▼") : "";
      return `<th data-sort-col="${escapeHtml(c.key)}" title="Сортировать по ${escapeHtml(
        c.label
      )}">${escapeHtml(c.label + arrow)}</th>`;
    }).join("");

    ui.matrixHeadRow.querySelectorAll("th[data-sort-col]").forEach((th) => {
      th.addEventListener("click", () => {
        const clicked = th.getAttribute("data-sort-col");
        if (state.matrixSort.col === clicked) {
          if (state.matrixSort.dir === "asc") {
            state.matrixSort.dir = "desc";
          } else {
            state.matrixSort = { col: "minActive", dir: "asc" };
          }
        } else {
          state.matrixSort = { col: clicked, dir: "asc" };
        }
        scheduleRender(10);
      });
    });

    const entries = getSortedMatrixEntries(model);
    const rateNote =
      state.cbuRate && state.cbuRate.rate
        ? ` · ЦБУ: 1$ = ${state.cbuRate.rate.toLocaleString("en-US")} UZS (${state.cbuRate.date})`
        : "";
    ui.matrixMeta.textContent = `Классов: ${entries.length} · Тарифов: ${model.rawFaresCount} · Таксы ${
      model.routeKey || "по умолч."
    }: OW +$${model.taxes.ow} / RT +$${model.taxes.rt}${rateNote}`;

    const showUzs = !!state.settings.showUzs;
    ui.matrixBody.innerHTML = entries
      .map((entry) => {
        const isCheapest =
          model.cheapestOpenRbd && model.cheapestOpenRbd.rbd === entry.rbd;
        const rowCls = [
          isCheapest ? "is-cheapest-open" : "",
          !entry.isOpen ? "is-closed" : "",
        ]
          .filter(Boolean)
          .join(" ");

        let statusHtml = "";
        if (!entry.inInventory) {
          statusHtml =
            '<span class="avtra-st-badge avtra-st-na" title="Тариф есть на маршруте, но RBD отсутствует в компоновке рейса">N/A</span>';
        } else if (entry.isOpen) {
          statusHtml = '<span class="avtra-st-badge avtra-st-open">OPN</span>';
        } else {
          const reason = entry.manuallyClosed
            ? "CLS*"
            : entry.availabilityStatus === "LC"
              ? "CLS"
              : "OPN 0";
          statusHtml = `<span class="avtra-st-badge avtra-st-closed">${escapeHtml(reason)}</span>`;
        }

        const countsText = entry.inInventory
          ? `${entry.au} / ${entry.opn} / ${entry.bkd}`
          : "—";
        const othFare = getOtherFare(entry);
        const refFare = entry.minActiveFare || entry.validFares[0];
        const apRuleText = refFare
          ? [refFare.apFormatted || "—", refFare.ruleId ? `#${refFare.ruleId}` : ""]
              .filter(Boolean)
              .join(" · ")
          : "—";

        return `
          <tr class="${rowCls}" data-avtra-rbd="${escapeHtml(entry.rbd)}">
            <td class="col-center">
              <span class="avtra-rbd-code">${escapeHtml(entry.rbd)}</span>${
                isCheapest ? '<span class="avtra-min-tag">MIN</span>' : ""
              }
            </td>
            <td>${entry.inInventory ? escapeHtml(entry.rank) : "—"}</td>
            <td class="col-center">${statusHtml}</td>
            <td class="col-center">${escapeHtml(countsText)}</td>
            <td>${renderPriceCellHtml(entry.buckets.ow_base, showUzs)}</td>
            <td>${renderPriceCellHtml(entry.buckets.ow_optimal, showUzs)}</td>
            <td>${renderPriceCellHtml(entry.buckets.ow_comfort, showUzs)}</td>
            <td>${renderPriceCellHtml(entry.buckets.rt_base, showUzs)}</td>
            <td>${renderPriceCellHtml(entry.buckets.rt_optimal, showUzs)}</td>
            <td>${renderPriceCellHtml(entry.buckets.rt_comfort, showUzs)}</td>
            <td>${renderPriceCellHtml(othFare, showUzs)}</td>
            <td class="col-center">${escapeHtml(apRuleText)}</td>
          </tr>
        `;
      })
      .join("");
  }

  function buildTooltipHtml(rbdCode) {
    const model = state.lastModel;
    if (!model) return "";
    const entry = model.rbdMap.get(rbdCode);
    if (!entry) return "";

    const invInfo = entry.inInventory
      ? `Rank ${entry.rank} · ${entry.isOpen ? "OPEN" : "CLOSED"} · AU ${entry.au} / OPN ${entry.opn} / BKD ${entry.bkd}`
      : "Нет в кабине текущего ВС";

    if (entry.allFares.length === 0) {
      return `
        <div class="avtra-tip-hdr">
          <span>RBD ${escapeHtml(entry.rbd)}</span>
          <span class="avtra-tip-sub">${escapeHtml(invInfo)}</span>
        </div>
        <div class="avtra-tip-note">${
          state.faresBySeg
            ? `Для RBD ${escapeHtml(entry.rbd)} тарифы в /faredetail отсутствуют.`
            : "Тарифы ещё не загружены (откройте рейс заново или кликните по значку $ / ↻)."
        }</div>
      `;
    }

    const sorted = [...entry.allFares].sort((a, b) => {
      if (a.trip !== b.trip) return a.trip === "ow" ? -1 : 1;
      return a.totalAmount - b.totalAmount;
    });

    const rowsHtml = sorted
      .map((f) => {
        const uzsPart = f.uzsTotal !== null ? ` (${formatUzs(f.uzsTotal, true)})` : "";
        const stay = [f.minStayFormatted, f.maxStayFormatted].filter(Boolean).join("/") || "—";
        const agentInfo =
          f.agentPermitted === "Y" ? `Да${f.agentIDs ? ` [${f.agentIDs}]` : ""}` : "—";
        return `
          <tr class="${f.passFilters ? "" : "is-filtered"}">
            <td>${escapeHtml(f.owrtLabel)}</td>
            <td><strong>${escapeHtml(f.fareClass)}</strong></td>
            <td>${escapeHtml(
              `${formatMoney(f.baseAmount, f.currencyCode)} + ${formatMoney(
                f.taxAmount,
                f.currencyCode
              )} = ${formatMoney(f.totalAmount, f.currencyCode)}${uzsPart}`
            )}</td>
            <td>${escapeHtml(f.apFormatted || "—")}</td>
            <td>${escapeHtml(stay)}</td>
            <td>#${escapeHtml(f.ruleId)}</td>
            <td>${escapeHtml(agentInfo)}</td>
            <td>${escapeHtml(f.channels || "—")}</td>
          </tr>
        `;
      })
      .join("");

    return `
      <div class="avtra-tip-hdr">
        <span>RBD ${escapeHtml(entry.rbd)} — Все тарифы (${entry.allFares.length})</span>
        <span class="avtra-tip-sub">${escapeHtml(invInfo)}</span>
      </div>
      <table class="avtra-tip-table">
        <thead>
          <tr>
            <th>Тип</th>
            <th>FareClass</th>
            <th>База + Таксы = Итог</th>
            <th>AP</th>
            <th>Stay</th>
            <th>Rule</th>
            <th>Агент</th>
            <th>Каналы</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
      <div class="avtra-tip-note">Маршрут ${escapeHtml(model.routeKey)} · Таксы OW +$${
        model.taxes.ow
      } / RT +$${model.taxes.rt}${
        state.cbuRate ? ` · Курс ЦБУ: ${state.cbuRate.rate.toLocaleString("en-US")} UZS` : ""
      }</div>
    `;
  }

  function positionTooltip(clientX, clientY) {
    if (!ui.tooltip || ui.tooltip.hidden) return;
    const pad = 14;
    const rect = ui.tooltip.getBoundingClientRect();
    let left = clientX + pad;
    let top = clientY + pad;
    if (left + rect.width > window.innerWidth - 8) {
      left = Math.max(8, clientX - rect.width - pad);
    }
    if (top + rect.height > window.innerHeight - 8) {
      top = Math.max(8, clientY - rect.height - pad);
    }
    ui.tooltip.style.left = `${left}px`;
    ui.tooltip.style.top = `${top}px`;
  }

  function hideTooltip() {
    if (ui.tooltip) ui.tooltip.hidden = true;
  }

  function copyMatrixAsTsv() {
    const model = state.lastModel;
    if (!model) return;
    const entries = getSortedMatrixEntries(model);
    const fmtNum = (f) => (f ? f.totalAmount : "");

    const headers = [
      "Flight",
      "Segment",
      "DepDate",
      "RBD",
      "Rank",
      "Status",
      "AU",
      "OPN",
      "BKD",
      "OW_Base_USD",
      "OW_Optimal_USD",
      "OW_Comfort_USD",
      "RT_Base_USD",
      "RT_Optimal_USD",
      "RT_Comfort_USD",
      "Other_USD",
      "Tax_OW_USD",
      "Tax_RT_USD",
    ];
    if (state.settings.showUzs) headers.push("Min_Active_UZS");

    const lines = [headers.join("\t")];
    const flt =
      (state.allocation && state.allocation.flightDesignator) ||
      model.domMeta.flightDesignator ||
      "";
    const dep = model.depDateStr || "";

    entries.forEach((e) => {
      const status = !e.inInventory ? "NA" : e.isOpen ? "OPN" : "CLS";
      const oth = getOtherFare(e);
      const cols = [
        flt,
        model.routeKey,
        dep,
        e.rbd,
        e.inInventory ? e.rank : "",
        status,
        e.inInventory ? e.au : "",
        e.inInventory ? e.opn : "",
        e.inInventory ? e.bkd : "",
        fmtNum(e.buckets.ow_base),
        fmtNum(e.buckets.ow_optimal),
        fmtNum(e.buckets.ow_comfort),
        fmtNum(e.buckets.rt_base),
        fmtNum(e.buckets.rt_optimal),
        fmtNum(e.buckets.rt_comfort),
        fmtNum(oth),
        model.taxes.ow,
        model.taxes.rt,
      ];
      if (state.settings.showUzs) {
        cols.push(
          e.minActiveFare && e.minActiveFare.uzsTotal !== null ? e.minActiveFare.uzsTotal : ""
        );
      }
      lines.push(cols.join("\t"));
    });

    const tsv = lines.join("\n");
    const flashBtn = (label) => {
      if (!ui.btnCopyTsv) return;
      const prev = ui.btnCopyTsv.textContent;
      ui.btnCopyTsv.textContent = label;
      setTimeout(() => {
        if (ui.btnCopyTsv) ui.btnCopyTsv.textContent = prev;
      }, 1500);
    };

    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(tsv).then(
        () => flashBtn("Скопировано ✓"),
        () => fallbackCopyText(tsv, flashBtn)
      );
    } else {
      fallbackCopyText(tsv, flashBtn);
    }
  }

  function fallbackCopyText(text, cb) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
      cb("Скопировано ✓");
    } catch (_e) {
      cb("Ошибка копирования");
    }
    ta.remove();
  }

  /* ========================================================================
   * 7. RENDER LOOP, OBSERVERS & DIAGNOSTICS
   * ======================================================================== */

  function renderAll() {
    if (!document.body) return;
    syncRootClasses();

    const table = document.getElementById(GRID_ID);
    if (!table) {
      if (ui.dock) ui.dock.hidden = true;
      if (ui.miniBtn) ui.miniBtn.hidden = true;
      hideTooltip();
      return;
    }

    tryRecoverStateFromPage();
    ensureUiMounted();

    const model = buildSegmentModel(table);
    state.lastModel = model;

    renderInlineGridPrices(table, model);
    renderDockAndMatrix(table, model);
    recalcAdaptiveLayout();
  }

  function scheduleRender(delayMs = 80) {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(renderAll, delayMs);
  }

  function isOwnElement(node) {
    if (!node) return false;
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el) return false;
    return !!el.closest("#avtra-rbd-dock, #avtra-rbd-mini-btn, #avtra-rbd-tooltip");
  }

  function initDom() {
    if (domInitialized || !document.body) return;
    domInitialized = true;

    syncRootClasses();
    attachJqueryAndMemoryHooks();
    initBridgeState();

    const mo = new MutationObserver((mutations) => {
      let relevant = false;
      for (let i = 0; i < mutations.length; i++) {
        if (isOwnElement(mutations[i].target)) continue;
        relevant = true;
        break;
      }
      if (relevant) scheduleRender(110);
    });
    mo.observe(document.body, { childList: true, subtree: true });

    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => {
        recalcAdaptiveLayout();
      });
      resizeObserver.observe(document.documentElement);
    }
    window.addEventListener("resize", recalcAdaptiveLayout, { passive: true });

    // Live reactivity when user edits AU or toggles Status dropdown inside #tblrbdAllocations
    document.addEventListener(
      "change",
      (e) => {
        const t = e.target && e.target.nodeType === 1 ? e.target : null;
        if (t && !isOwnElement(t) && t.closest(`#${GRID_ID}`)) {
          scheduleRender(25);
        }
      },
      true
    );

    document.addEventListener(
      "click",
      (e) => {
        const t = e.target && e.target.nodeType === 1 ? e.target : null;
        if (!t || isOwnElement(t)) return;
        if (t.closest(".ui-tabs-nav, .nav-tabs, li[role='tab'], .action, .ui-jqgrid-htable th")) {
          scheduleRender(60);
          setTimeout(recalcAdaptiveLayout, 220);
        }
      },
      true
    );

    document.addEventListener("mouseover", (e) => {
      if (!state.settings.enableRbdWidget || !ui.tooltip) return;
      const t = e.target && e.target.nodeType === 1 ? e.target : null;
      if (!t) return;
      const carrier = t.closest(
        "#tblrbdAllocations td[data-avtra-rbd], #avtra-rbd-dock tbody tr[data-avtra-rbd]"
      );
      if (!carrier) {
        hideTooltip();
        return;
      }
      const rbd = carrier.getAttribute("data-avtra-rbd");
      if (!rbd) {
        hideTooltip();
        return;
      }
      const html = buildTooltipHtml(rbd);
      if (!html) {
        hideTooltip();
        return;
      }
      ui.tooltip.innerHTML = html;
      ui.tooltip.hidden = false;
      positionTooltip(e.clientX, e.clientY);
    });

    document.addEventListener(
      "mousemove",
      (e) => {
        if (ui.tooltip && !ui.tooltip.hidden) {
          positionTooltip(e.clientX, e.clientY);
        }
      },
      { passive: true }
    );

    document.addEventListener("scroll", hideTooltip, { capture: true, passive: true });

    scheduleRender(50);
  }

  // Diagnostic API in console: window.__avtraRbdDebug
  window.__avtraRbdDebug = {
    get status() {
      const table = document.getElementById(GRID_ID);
      const gbox = document.getElementById(GBOX_ID);
      const gview = document.getElementById(GVIEW_ID);
      const bdiv = gview ? gview.querySelector(".ui-jqgrid-bdiv") : null;
      const model = state.lastModel;
      return {
        href: window.location.href,
        loaded: true,
        bridgeReady: state.bridgeReady,
        widgetEnabled: !!state.settings.enableRbdWidget,
        fullscreenMode: !!state.settings.fullscreenMode,
        gridFound: !!table,
        gridVisible: !!(gbox && isElementVisible(gbox)),
        bdivHeightPx: bdiv ? Math.round(bdiv.getBoundingClientRect().height) : null,
        detectedPriceColumn: state.detectedCol,
        detectedPriceColumnReason: state.detectedColReason,
        gridColumns: getGridColumnMap().list,
        dataSource: state.dataSource,
        flightID: state.flightId,
        airlineID: state.airlineId,
        flightDesignator:
          (state.allocation && state.allocation.flightDesignator) ||
          (model && model.domMeta && model.domMeta.flightDesignator) ||
          null,
        selectedSegment: state.selectedSegment,
        inventoryRbdCount: model
          ? Array.from(model.rbdMap.values()).filter((x) => x.inInventory).length
          : 0,
        totalFaresLoaded: model ? model.rawFaresCount : 0,
        cheapestOpenRbd:
          model && model.cheapestOpenRbd && model.cheapestOpenRbd.minActiveFare
            ? {
                rbd: model.cheapestOpenRbd.rbd,
                total: model.cheapestOpenRbd.minActiveFare.totalAmount,
                currency: model.cheapestOpenRbd.minActiveFare.currencyCode,
              }
            : null,
        activeRouteTaxes: model ? model.taxes : null,
        cbuRate: state.cbuRate,
        lastFareError: state.lastFareError,
        recentRequests: state.recentRequests,
      };
    },
    print() {
      const s = this.status;
      console.table({
        href: s.href,
        bridgeReady: s.bridgeReady,
        widgetEnabled: s.widgetEnabled,
        gridVisible: s.gridVisible,
        bdivHeightPx: s.bdivHeightPx,
        detectedPriceColumn: `${s.detectedPriceColumn} (${s.detectedPriceColumnReason})`,
        dataSource: s.dataSource,
        flightID: s.flightID,
        flightDesignator: s.flightDesignator,
        selectedSegment: s.selectedSegment,
        inventoryRbdCount: s.inventoryRbdCount,
        totalFaresLoaded: s.totalFaresLoaded,
        cbuRate: s.cbuRate ? `${s.cbuRate.rate} (${s.cbuRate.date})` : "null",
        recentReqsCount: s.recentRequests.length,
      });
      if (s.recentRequests.length > 0) {
        console.table(s.recentRequests);
      }
      return s;
    },
    refreshFares() {
      tryRecoverStateFromPage();
      return fetchFareDetailFallback(state.flightId, state.airlineId || "26", true);
    },
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initDom);
  } else {
    initDom();
  }
})();
