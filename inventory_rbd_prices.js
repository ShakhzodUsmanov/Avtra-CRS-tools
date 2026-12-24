(() => {
  if (window.__avtraRbdPricesLoaded) return;
  window.__avtraRbdPricesLoaded = true;

  const BRIDGE_NS = "AVTRA_CRS_RBD_BRIDGE_V1";
  const LS_FALLBACK_KEY = "avtra_rbd_settings_v1";
  const GRID_ID = "tblrbdAllocations";
  const GBOX_ID = "gbox_tblrbdAllocations";
  const GVIEW_ID = "gview_tblrbdAllocations";

  const LEG_VIEW_GRID_ID = "tblLegAllocations"; // Segment View / Leg View inside Detail View (NOT Search!)
  const SEARCH_REV_COL_WIDTH = 104;
  const SEARCH_FIN_TTL_MS = 300000;
  const MAX_SEARCH_FIN_CONCURRENCY = 3;

  // Save native network primitives BEFORE any patching
  const origFetch = typeof window.fetch === "function" ? window.fetch.bind(window) : null;
  const origXhrOpen = XMLHttpRequest.prototype.open;
  const origXhrSend = XMLHttpRequest.prototype.send;

  const DEFAULT_SETTINGS = {
    // 6 independent top-level module switches
    enableRevenueUsd: true,
    enableInventoryLayout: true,
    layoutProfile: "auto", // "auto" | "pc" | "laptop"
    enableSearchRevenue: true,
    enableRbdPrices: true,
    enableSalesGraph: true,
    enableInvFinancial: true,

    // Legacy aliases kept synced for backwards compatibility
    enableRbdWidget: true,
    fullscreenMode: true,

    // RBD module preferences
    owrtFilter: "OW", // "OW" | "RT" | "BOTH"
    brandFilter: "ALL", // "ALL" | "base" | "optimal" | "comfort" | "other"
    excludeRestricted: true,
    onlyValidDates: true,
    showUzs: false,
    dockCollapsed: false,
    matrixOpen: false,
    onlyOpenInMatrix: false,
    defaultTaxes: { ow: 0, rt: 0 },
    routeTaxes: {},

    // Sales Graph & Financial preferences
    salesGraphCollapsed: false,
    finCardCollapsed: false,
    salesRangeDays: 30, // 14 | 30 | 60 | 90
    salesGroupBy: "cabin", // "cabin" | "channel" | "cumulative"
    salesStatusFilter: "ACTIVE", // "ACTIVE" | "CONFIRMED" | "ALL"
  };

  const SERIES_COLORS = [
    "#2176bd",
    "#e67e22",
    "#27ae60",
    "#8e44ad",
    "#c0392b",
    "#16a085",
  ];

  const CHANNEL_COLORS = {
    WEBSERVICE: "#2176bd",
    MOBILE: "#27ae60",
    WEB: "#e67e22",
    AGENT: "#8e44ad",
    GDS: "#16a085",
  };

  const state = {
    settings: loadLocalFallbackSettings(),
    cbuRate: null,
    flightId: null,
    airlineId: null,
    latestRequestedFlightId: null,
    lastAllocUrl: null,
    allocation: null,
    dataSource: "none",
    faresBySeg: null,
    fetchedTaxesBySeg: {},
    selectedSegment: "",
    matrixSearch: "",
    matrixSort: { col: "minActive", dir: "asc" },
    detectedCol: "tblrbdAllocations_rbd",
    detectedColReason: "not-scanned",
    loadingFares: false,
    lastFareError: null,

    // Sales Graph state (FLABookingSummary/loadGraph)
    salesFlightId: null,
    salesStartStr: "",
    salesEndStr: "",
    salesCustomDatesFlightId: null,
    salesTuples: null,
    loadingSales: false,
    lastSalesError: null,
    lastSalesModel: null,

    // Financial Summary state (FLAFinancialSummary/loadGraph)
    finFlightId: null,
    finRows: null,
    loadingFin: false,
    lastFinError: null,
    lastFinModel: null,

    // Search flights table state (invAlloc/getAllocLegData)
    searchFlightsById: new Map(),
    searchFlightsByKey: new Map(),
    lastSearchExpandedRows: [],
    searchFinErrors: new Map(),

    bridgeReady: false,
    recentRequests: [],
    jqHookAttached: false,
  };

  const fareCache = new Map();
  const inFlightFareRequests = new Map();
  const salesGraphCache = new Map();
  const inFlightSalesRequests = new Map();
  const financialCache = new Map(); // flightId -> { ts, rows }
  const inFlightFinRequests = new Map();
  const searchFinQueue = [];
  const searchFinQueuedSet = new Set();
  let activeSearchFinCount = 0;
  let cbuRateRequested = false;
  const pendingBridgeReqs = new Map();
  let bridgeReqSeq = 0;

  let renderTimer = null;
  let resizeTimer = null;
  let layoutRaf = 0;
  let domInitialized = false;

  const ui = {
    dock: null,
    miniBtn: null,
    analyticsRow: null,
    bottomSpacer: null,
    salesCard: null,
    finCard: null,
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

    // Sales Graph refs
    salesTitle: null,
    salesKpis: null,
    salesGroupSelect: null,
    salesStatusSelect: null,
    salesRangeBtns: [],
    salesFromInput: null,
    salesToInput: null,
    salesRefreshBtn: null,
    salesCollapseBtn: null,
    salesBody: null,
    salesChartWrap: null,
    salesLegend: null,

    // Financial Summary refs
    finTitle: null,
    finRateNote: null,
    finRefreshBtn: null,
    finCollapseBtn: null,
    finBody: null,
  };

  function isLayoutEnabled() {
    return state.settings.enableInventoryLayout !== false;
  }

  function isSearchRevenueEnabled() {
    return state.settings.enableSearchRevenue !== false;
  }

  function isRbdPricesEnabled() {
    return state.settings.enableRbdPrices !== false;
  }

  function isSalesGraphEnabled() {
    return state.settings.enableSalesGraph !== false;
  }

  function isInvFinancialEnabled() {
    return state.settings.enableInvFinancial !== false;
  }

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
    if (state.recentRequests.length > 20) state.recentRequests.shift();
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

  function classifyEndpoint(urlStr) {
    if (!urlStr) return null;
    const clean = String(urlStr).split(/[?#;]/)[0];
    if (/(?:^|\/)getAllocLegData\/?$/i.test(clean)) return "SEARCH_LEGS";
    if (/(?:^|\/)getInvAllocationData\/?$/i.test(clean)) return "ALLOC";
    if (/(?:^|\/)faredetail\/?$/i.test(clean)) return "FARES";
    if (/(?:^|\/)FLABookingSummary\/loadGraph\/?$/i.test(clean)) return "SALES";
    if (/(?:^|\/)FLAFinancialSummary\/loadGraph\/?$/i.test(clean)) return "FIN";
    return null;
  }

  function normalizeSearchKeyPart(str) {
    return String(str || "")
      .replace(/\s+/g, " ")
      .trim()
      .toUpperCase();
  }

  function handleSearchLegsPayload(json) {
    if (!json || !Array.isArray(json.result)) return;
    const expanded = [];
    json.result.forEach((item) => {
      if (!item || !item.flightID) return;
      const fid = String(item.flightID);
      state.searchFlightsById.set(fid, item);

      const desig = normalizeSearchKeyPart(item.flightDesignator);
      const orig = normalizeSearchKeyPart(item.origin);
      const dest = normalizeSearchKeyPart(item.destination);
      const route = orig && dest ? `${orig}-${dest}` : "";
      const depTxt = normalizeSearchKeyPart(item.departureDataTime);

      if (desig && route && depTxt) {
        state.searchFlightsByKey.set(`${desig}|${route}|${depTxt}`, fid);
      }

      const legs = Array.isArray(item.legData) && item.legData.length > 0 ? item.legData : [null];
      legs.forEach((leg) => {
        const legOrig = leg ? normalizeSearchKeyPart(leg.legOrigin) : "";
        if (desig && route && legOrig && depTxt) {
          state.searchFlightsByKey.set(`${desig}|${route}|${legOrig}|${depTxt}`, fid);
        }
        const cabins =
          leg && leg.legCabinData && typeof leg.legCabinData === "object"
            ? Object.keys(leg.legCabinData)
            : ["Y"];
        (cabins.length > 0 ? cabins : ["Y"]).forEach((cc) => {
          expanded.push({
            flightID: fid,
            designator: desig,
            route,
            legOrigin: legOrig,
            cabin: normalizeSearchKeyPart(cc),
          });
        });
      });
    });

    if (state.searchFlightsById.size > 500) {
      const drop = state.searchFlightsById.size - 400;
      const iter = state.searchFlightsById.keys();
      for (let i = 0; i < drop; i++) state.searchFlightsById.delete(iter.next().value);
    }

    state.lastSearchExpandedRows = expanded;
    scheduleRender(25);
  }

  function inspectAndIngestPayload(json, urlStr, reqParams, sourceTag) {
    if (!json || typeof json !== "object") return false;
    const kind = classifyEndpoint(urlStr);

    if (
      (kind === "SEARCH_LEGS" && Array.isArray(json.result)) ||
      (Array.isArray(json.result) &&
        json.result.length > 0 &&
        json.result[0] &&
        json.result[0].flightID &&
        Array.isArray(json.result[0].legData))
    ) {
      handleSearchLegsPayload(json);
      return true;
    }

    if (kind === "SALES" && Array.isArray(json.result)) {
      handleSalesGraphPayload(json, reqParams);
      return true;
    }

    if (kind === "FIN" && Array.isArray(json.result)) {
      handleFinancialPayload(json, reqParams);
      return true;
    }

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
          if (inFlightFareRequests.get(fid) === marker) inFlightFareRequests.delete(fid);
        }, 5000);
      }
    }
  }

  function onFlightIdentified(fid, airlineId, depDateStr) {
    const flightChanged = state.flightId !== fid;
    state.flightId = fid;
    if (airlineId) state.airlineId = String(airlineId);

    if (flightChanged) {
      const cachedFares = fareCache.get(fid);
      state.faresBySeg =
        cachedFares && Date.now() - cachedFares.ts < 120000 ? cachedFares.result : null;

      state.salesCustomDatesFlightId = null;
      applyDefaultSalesDateWindow(depDateStr);
      state.salesTuples = null;
      state.lastSalesError = null;

      const cachedFin = financialCache.get(fid);
      state.finRows =
        cachedFin && Date.now() - cachedFin.ts < 120000 ? cachedFin.rows : null;
      state.finFlightId = cachedFin ? fid : null;
      state.lastFinError = null;
    } else if (!state.salesStartStr || !state.salesEndStr) {
      applyDefaultSalesDateWindow(depDateStr);
    }

    if (isRbdPricesEnabled()) {
      setTimeout(() => {
        if (state.flightId !== fid || !isRbdPricesEnabled()) return;
        if (!state.faresBySeg && !inFlightFareRequests.has(fid)) {
          fetchFareDetailFallback(fid, state.airlineId || "26", false);
        }
      }, 160);
    }

    if (isSalesGraphEnabled()) {
      ensureSalesGraphLoaded(fid, false);
    }

    if (isInvFinancialEnabled()) {
      ensureFinancialLoaded(fid, false);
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

    onFlightIdentified(fid, res.flightOwnedBy || state.airlineId || "26", res.depDateStr);
    scheduleRender(25);
    triggerTaxesAdapter(res, state.selectedSegment);
  }

  function handleFareDetailPayload(json, reqParams) {
    const reqFid = reqParams && reqParams.flightID ? String(reqParams.flightID) : state.flightId;
    if (reqFid) inFlightFareRequests.delete(reqFid);
    if (!json || !json.result || typeof json.result !== "object") return;

    if (reqFid) {
      if (fareCache.size > 20) fareCache.delete(fareCache.keys().next().value);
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
        // fallback
      }
    }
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
          state.lastFareError = err && err.message ? err.message : "Failed to load fares";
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

  /* ========================================================================
   * 1B. SALES GRAPH API (POST /admin/FLABookingSummary/loadGraph)
   * ======================================================================== */

  function formatDdMmYyyy(dateObj) {
    const dd = String(dateObj.getDate()).padStart(2, "0");
    const mm = String(dateObj.getMonth() + 1).padStart(2, "0");
    const yyyy = dateObj.getFullYear();
    return `${dd}/${mm}/${yyyy}`;
  }

  function toIsoInputDate(ddMmYyyy) {
    const d = parseAvtraDate(ddMmYyyy);
    if (!d) return "";
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}`;
  }

  function fromIsoInputDate(isoStr) {
    const d = parseAvtraDate(isoStr);
    return d ? formatDdMmYyyy(d) : "";
  }

  function applyDefaultSalesDateWindow(depDateStr) {
    const now = new Date();
    const todayNoon = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12, 0, 0);
    const depD = parseAvtraDate(depDateStr);
    let endNoon = todayNoon;

    if (depD) {
      const depNoon = new Date(depD.getFullYear(), depD.getMonth(), depD.getDate(), 12, 0, 0);
      if (depNoon.getTime() < todayNoon.getTime()) {
        endNoon = depNoon;
      }
    }

    const rangeDays = Number(state.settings.salesRangeDays) || 30;
    const startNoon = new Date(
      endNoon.getFullYear(),
      endNoon.getMonth(),
      endNoon.getDate() - rangeDays,
      12,
      0,
      0
    );

    state.salesStartStr = formatDdMmYyyy(startNoon);
    state.salesEndStr = formatDdMmYyyy(endNoon);
  }

  function buildSalesGraphUrl() {
    try {
      return new URL("FLABookingSummary/loadGraph", window.location.href).href;
    } catch (_e) {
      return new URL("/admin/FLABookingSummary/loadGraph", window.location.origin).href;
    }
  }

  function handleSalesGraphPayload(json, reqParams) {
    if (!json || !Array.isArray(json.result)) return;
    const fid = String((reqParams && reqParams.flightID) || state.flightId || "");
    const startStr = (reqParams && reqParams.bookingStartDateStr) || state.salesStartStr;
    const endStr = (reqParams && reqParams.bookingEndDateStr) || state.salesEndStr;
    const cacheKey = `${fid}|${startStr}|${endStr}`;

    if (fid && startStr && endStr) {
      if (salesGraphCache.size > 25) {
        salesGraphCache.delete(salesGraphCache.keys().next().value);
      }
      salesGraphCache.set(cacheKey, { ts: Date.now(), tuples: json.result });
    }

    if (
      fid === state.flightId &&
      startStr === state.salesStartStr &&
      endStr === state.salesEndStr
    ) {
      state.salesFlightId = fid;
      state.salesTuples = json.result;
      state.loadingSales = false;
      state.lastSalesError = null;
      scheduleRender(15);
    }
  }

  function ensureSalesGraphLoaded(flightId, force) {
    if (!origFetch || !flightId || !isSalesGraphEnabled()) return Promise.resolve(null);
    const fid = String(flightId);
    if (!state.salesStartStr || !state.salesEndStr) {
      const depStr = state.allocation ? state.allocation.depDateStr : "";
      applyDefaultSalesDateWindow(depStr);
    }

    const startStr = state.salesStartStr;
    const endStr = state.salesEndStr;
    const cacheKey = `${fid}|${startStr}|${endStr}`;

    if (!force) {
      const cached = salesGraphCache.get(cacheKey);
      if (cached && Date.now() - cached.ts < 120000) {
        state.salesFlightId = fid;
        state.salesTuples = cached.tuples;
        state.loadingSales = false;
        state.lastSalesError = null;
        scheduleRender(15);
        return Promise.resolve(cached.tuples);
      }
      if (inFlightSalesRequests.has(cacheKey)) {
        return inFlightSalesRequests.get(cacheKey);
      }
    }

    const url = buildSalesGraphUrl();
    const payload = {
      flightID: Number(fid),
      bookingStartDateStr: startStr,
      bookingEndDateStr: endStr,
    };

    state.loadingSales = true;
    state.lastSalesError = null;
    scheduleRender(15);

    const reqPromise = origFetch(url, {
      method: "POST",
      headers: {
        accept: "application/json, text/javascript, */*; q=0.01",
        "content-type": "application/json",
        "x-requested-with": "XMLHttpRequest",
      },
      credentials: "include",
      body: JSON.stringify(payload),
    })
      .then((res) => {
        pushRecentRequest("auto-fetch", "POST", url, "SALES", res.status, { flightID: fid });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .then((json) => {
        if (!json || json.success === false || !Array.isArray(json.result)) {
          throw new Error((json && json.message) || "Empty loadGraph response");
        }
        handleSalesGraphPayload(json, payload);
        return json.result;
      })
      .catch((err) => {
        if (state.flightId === fid) {
          state.loadingSales = false;
          state.lastSalesError = err && err.message ? err.message : "Failed to load sales graph";
          scheduleRender(20);
        }
        return null;
      })
      .finally(() => {
        if (inFlightSalesRequests.get(cacheKey) === reqPromise) {
          inFlightSalesRequests.delete(cacheKey);
        }
      });

    inFlightSalesRequests.set(cacheKey, reqPromise);
    return reqPromise;
  }

  function buildSalesGraphModel(tuples, startStr, endStr, groupBy, statusFilter) {
    const startD = parseAvtraDate(startStr);
    const endD = parseAvtraDate(endStr);
    if (!startD || !endD) return null;

    const sNoon = new Date(startD.getFullYear(), startD.getMonth(), startD.getDate(), 12, 0, 0);
    const eNoon = new Date(endD.getFullYear(), endD.getMonth(), endD.getDate(), 12, 0, 0);
    if (eNoon.getTime() < sNoon.getTime()) return null;

    const totalDays = Math.min(185, Math.round((eNoon.getTime() - sNoon.getTime()) / 86400000) + 1);
    const days = [];
    const dateKeyToIndex = new Map();

    for (let i = 0; i < totalDays; i++) {
      const d = new Date(sNoon.getFullYear(), sNoon.getMonth(), sNoon.getDate() + i, 12, 0, 0);
      const dd = String(d.getDate()).padStart(2, "0");
      const mm = String(d.getMonth() + 1).padStart(2, "0");
      const fullStr = `${dd}/${mm}/${d.getFullYear()}`;
      dateKeyToIndex.set(fullStr, i);
      days.push({
        index: i,
        date: d,
        shortLabel: `${dd}/${mm}`,
        fullLabel: fullStr,
        total: 0,
        cumulative: 0,
        byCabin: {},
        byChannel: {},
      });
    }

    const seriesKeysSet = new Set();
    const list = Array.isArray(tuples) ? tuples : [];

    list.forEach((row) => {
      if (!Array.isArray(row) || row.length < 6) return;
      const rawDay = row[0];
      const channel = String(row[1] || "OTHER").trim().toUpperCase();
      const cabin = String(row[2] || "Y").trim().toUpperCase();
      const status = String(row[3] || "CONFIRMED").trim().toUpperCase();
      const seats = Number(row[5]) || 0;

      if (statusFilter === "CONFIRMED" && status !== "CONFIRMED") return;
      if (statusFilter === "ACTIVE" && /CANCEL|VOID|REJECT|REL/i.test(status)) return;

      let dayIdx = -1;
      if (typeof rawDay === "number" || /^\d+$/.test(String(rawDay).trim())) {
        dayIdx = Number(rawDay) - 1;
      } else if (typeof rawDay === "string") {
        const parsed = parseAvtraDate(rawDay);
        if (parsed) {
          const key = formatDdMmYyyy(parsed);
          if (dateKeyToIndex.has(key)) dayIdx = dateKeyToIndex.get(key);
        }
      }

      if (dayIdx < 0 || dayIdx >= days.length) return;
      const slot = days[dayIdx];
      slot.total += seats;
      slot.byCabin[cabin] = (slot.byCabin[cabin] || 0) + seats;
      slot.byChannel[channel] = (slot.byChannel[channel] || 0) + seats;

      if (groupBy === "channel") seriesKeysSet.add(channel);
      else seriesKeysSet.add(cabin);
    });

    let running = 0;
    let peakVal = 0;
    let peakDay = null;
    days.forEach((d) => {
      running += d.total;
      d.cumulative = running;
      if (d.total > peakVal) {
        peakVal = d.total;
        peakDay = d;
      }
    });

    let series = [];
    if (groupBy === "cumulative") {
      series = [
        {
          key: "Cumul.",
          color: SERIES_COLORS[0],
          values: days.map((d) => d.cumulative),
        },
      ];
    } else if (groupBy === "channel") {
      const keys = Array.from(seriesKeysSet);
      keys.sort((a, b) => {
        const sumA = days.reduce((acc, d) => acc + (d.byChannel[a] || 0), 0);
        const sumB = days.reduce((acc, d) => acc + (d.byChannel[b] || 0), 0);
        return sumB - sumA;
      });
      series = keys.map((k, idx) => ({
        key: k,
        color: CHANNEL_COLORS[k] || SERIES_COLORS[idx % SERIES_COLORS.length],
        values: days.map((d) => d.byChannel[k] || 0),
      }));
    } else {
      const keys = seriesKeysSet.size > 0 ? Array.from(seriesKeysSet).sort() : ["Y"];
      series = keys.map((k, idx) => ({
        key: k,
        color: SERIES_COLORS[idx % SERIES_COLORS.length],
        values: days.map((d) => d.byCabin[k] || 0),
      }));
    }

    if (series.length === 0) {
      series = [{ key: "Y", color: SERIES_COLORS[0], values: days.map(() => 0) }];
    }

    return {
      days,
      series,
      totalSold: running,
      peakVal,
      peakDay,
      lastDaySold: days.length > 0 ? days[days.length - 1].total : 0,
    };
  }

  /* ========================================================================
   * 1C. FINANCIAL SUMMARY API (POST /admin/FLAFinancialSummary/loadGraph)
   * ======================================================================== */

  function buildFinancialUrl() {
    try {
      return new URL("FLAFinancialSummary/loadGraph", window.location.href).href;
    } catch (_e) {
      return new URL("/admin/FLAFinancialSummary/loadGraph", window.location.origin).href;
    }
  }

  function handleFinancialPayload(json, reqParams) {
    if (!json || !Array.isArray(json.result)) return;
    const fid = String((reqParams && reqParams.flightID) || state.flightId || "");
    if (fid) {
      if (financialCache.size > 250) {
        financialCache.delete(financialCache.keys().next().value);
      }
      financialCache.set(fid, { ts: Date.now(), rows: json.result });
      state.searchFinErrors.delete(fid);
    }

    if (fid && state.flightId && fid === state.flightId) {
      state.finFlightId = fid;
      state.finRows = json.result;
      state.loadingFin = false;
      state.lastFinError = null;
    }
    scheduleRender(20);
  }

  function ensureFinancialLoaded(flightId, force) {
    if (!origFetch || !flightId || !isInvFinancialEnabled()) return Promise.resolve(null);
    const fid = String(flightId);

    if (!state.cbuRate) {
      sendBridgeRequest("GET_USD_RATE", null, 2000).then((resp) => {
        if (resp && resp.ok && resp.data && resp.data.rateInfo) {
          state.cbuRate = resp.data.rateInfo;
          scheduleRender(15);
        }
      });
    }

    if (!force) {
      const cached = financialCache.get(fid);
      if (cached && Date.now() - cached.ts < 120000) {
        state.finFlightId = fid;
        state.finRows = cached.rows;
        state.loadingFin = false;
        state.lastFinError = null;
        scheduleRender(15);
        return Promise.resolve(cached.rows);
      }
      if (inFlightFinRequests.has(fid)) {
        return inFlightFinRequests.get(fid);
      }
    }

    const url = buildFinancialUrl();
    const bodyParams = new URLSearchParams();
    bodyParams.set("flightID", fid);

    state.loadingFin = true;
    state.lastFinError = null;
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
        pushRecentRequest("auto-fetch", "POST", url, "FIN", res.status, { flightID: fid });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .then((json) => {
        if (!json || json.success === false || !Array.isArray(json.result)) {
          throw new Error((json && json.message) || "Empty FLAFinancialSummary response");
        }
        handleFinancialPayload(json, { flightID: fid });
        return json.result;
      })
      .catch((err) => {
        if (state.flightId === fid) {
          state.loadingFin = false;
          state.lastFinError = err && err.message ? err.message : "Failed to load Financial";
          scheduleRender(20);
        }
        return null;
      })
      .finally(() => {
        if (inFlightFinRequests.get(fid) === reqPromise) {
          inFlightFinRequests.delete(fid);
        }
      });

    inFlightFinRequests.set(fid, reqPromise);
    return reqPromise;
  }

  /**
   * Aggregates FLAFinancialSummary/loadGraph records using the exact Math.floor
   * convention as content.js for Total USD and Average Ticket Price.
   */
  function buildFinancialModel(rows, _routeKey, rbdModel, cbuRateObj) {
    // Sum ALL records returned for this flightID (never drop empty/transit/Other segmentCode rows)
    const segMatched = Array.isArray(rows) ? rows : [];

    let totalRev = 0;
    let confirmedRev = 0;
    let timeLimitRev = 0;
    let otherRev = 0;
    let occupiedSeats = 0;
    let infants = 0;
    let currency = "UZS";

    const byChannelMap = new Map();

    segMatched.forEach((r) => {
      if (!r || typeof r !== "object") return;
      if (r.accountCurrencyCode) currency = String(r.accountCurrencyCode).toUpperCase();

      const rev = parseFloat(r.totalRevenue);
      const safeRev = isFinite(rev) ? rev : 0;
      const revType = String(r.revenueType || "").toUpperCase();
      const ch = String(r.salesChannel || "OTHER").toUpperCase();
      const seats = (Number(r.adultCount) || 0) + (Number(r.childCount) || 0);
      const inf = Number(r.infantCount) || 0;

      totalRev += safeRev;

      let isBookedSeatRow = false;
      if (revType === "CONFIRMED" || revType === "TICKETED") {
        confirmedRev += safeRev;
        occupiedSeats += seats;
        infants += inf;
        isBookedSeatRow = true;
      } else if (/TIME|HOLD|LIMIT/i.test(revType)) {
        timeLimitRev += safeRev;
        occupiedSeats += seats;
        infants += inf;
        isBookedSeatRow = true;
      } else {
        // CANCELLED / OPEN_BLOCKS / RELEASED_BLOCKS / OTHER: include any fee revenue, NEVER count as sold pax
        otherRev += safeRev;
      }

      if (!byChannelMap.has(ch)) {
        byChannelMap.set(ch, { channel: ch, rev: 0, seats: 0, infants: 0 });
      }
      const chObj = byChannelMap.get(ch);
      chObj.rev += safeRev;
      if (isBookedSeatRow) {
        chObj.seats += seats;
        chObj.infants += inf;
      }
    });

    const rate = cbuRateObj && cbuRateObj.rate > 0 ? Number(cbuRateObj.rate) : null;
    let usdExact = null;
    if (currency === "USD") {
      usdExact = totalRev;
    } else if (currency === "UZS" && rate) {
      usdExact = totalRev / rate;
    }

    const invBooked = rbdModel && rbdModel.totalBooked > 0 ? rbdModel.totalBooked : 0;
    const invCap = rbdModel && rbdModel.totalCapacity > 0 ? rbdModel.totalCapacity : 0;

    // Match content.js: divide Total revenue by Financial seats count (fallback to Inventory booked)
    const seatsForAvg = occupiedSeats > 0 ? occupiedSeats : invBooked;
    const totalUsdFloor = usdExact !== null ? Math.floor(usdExact) : null;
    const avgUsdFloor =
      usdExact !== null && seatsForAvg > 0 ? Math.floor(usdExact / seatsForAvg) : null;
    const avgRawFloor = seatsForAvg > 0 ? Math.floor(totalRev / seatsForAvg) : null;

    const seatsForLf = invBooked > 0 ? invBooked : occupiedSeats;
    const lfPct = invCap > 0 ? (seatsForLf / invCap) * 100 : null;

    const channels = Array.from(byChannelMap.values())
      .filter((c) => c.rev > 0 || c.seats > 0)
      .sort((a, b) => b.rev - a.rev)
      .map((c, idx) => ({
        ...c,
        sharePct: totalRev > 0 ? (c.rev / totalRev) * 100 : 0,
        usdFloor:
          currency === "USD"
            ? Math.floor(c.rev)
            : currency === "UZS" && rate
              ? Math.floor(c.rev / rate)
              : null,
        color: CHANNEL_COLORS[c.channel] || SERIES_COLORS[idx % SERIES_COLORS.length],
      }));

    return {
      currency,
      rate,
      totalRev,
      confirmedRev,
      timeLimitRev,
      otherRev,
      totalUsdFloor,
      avgUsdFloor,
      avgRawFloor,
      occupiedSeats,
      infants,
      seatsForAvg,
      seatsForLf,
      capacity: invCap,
      lfPct,
      channels,
    };
  }

  /**
   * Clean stub adapter for real tax calculation if an internal endpoint is wired later.
   */
  async function fetchTaxesIfAvailable(_context) {
    return null;
  }

  async function triggerTaxesAdapter(alloc, segmentCode) {
    if (!alloc || !segmentCode || !isRbdPricesEnabled()) return;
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
    if (kind) handleInterceptedRequestStart(kind, urlStr, params);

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
            txt.includes("rbdFares") ||
            txt.includes("legCabinData")
          ) {
            inspectAndIngestPayload(JSON.parse(txt), urlStr, params, "xhr");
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
                txt.includes("rbdFares") ||
                txt.includes("legCabinData")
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
              txt.includes("rbdFares") ||
              txt.includes("legCabinData"))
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
        if (
          k === "parent" ||
          k === "top" ||
          k === "frames" ||
          k === "self" ||
          k === "window" ||
          k.startsWith("__avtra")
        ) {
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
          // skip
        }
      }
      return null;
    }

    for (const r of roots) {
      const found = scanObj(r, 0);
      if (found) {
        handleAllocationPayload(
          { success: true, result: found },
          { flightID: found.flightID },
          "memory"
        );
        return;
      }
    }

    if (!state.flightId) {
      let discoveredFid = null;
      let discoveredAid = null;

      const fidInput = document.querySelector(
        'input#flightID, input[name="flightID"], input#hdnFlightId, input#flightId, [data-flight-id]'
      );
      if (fidInput) {
        const val = fidInput.getAttribute("data-flight-id") || fidInput.value;
        if (val && /^\d+$/.test(val.trim())) discoveredFid = val.trim();
      }

      const aidInput = document.querySelector(
        'input#airlineID, input[name="airlineID"], input#flightOwnedBy, [data-airline-id]'
      );
      if (aidInput) {
        const val = aidInput.getAttribute("data-airline-id") || aidInput.value;
        if (val && /^\d+$/.test(val.trim())) discoveredAid = val.trim();
      }

      const jq = window.jQuery || window.$;
      if (!discoveredFid && typeof jq === "function" && jq.fn && jq.fn.jqGrid) {
        document.querySelectorAll("table.ui-jqgrid-btable").forEach((tbl) => {
          if (discoveredFid) return;
          try {
            const pData = jq(tbl).jqGrid("getGridParam", "data");
            const postData = jq(tbl).jqGrid("getGridParam", "postData");
            if (postData && postData.flightID && /^\d+$/.test(String(postData.flightID))) {
              discoveredFid = String(postData.flightID);
            }
            if (Array.isArray(pData) && pData.length > 0 && pData[0].flightID) {
              discoveredFid = String(pData[0].flightID);
            }
          } catch (_e) {
            // ignore
          }
        });
      }

      if (discoveredFid) {
        const domMeta = scrapeHeaderMetaFromDom();
        onFlightIdentified(discoveredFid, discoveredAid || "26", domMeta.depDateStr);
      }
    }
  }

  /* ========================================================================
   * 2. ISOLATED-WORLD BRIDGE (chrome.storage.local + CBU USD RATE)
   * ======================================================================== */

  function normalizeIncomingSettings(base, incoming) {
    if (!incoming || typeof incoming !== "object") return { ...base };
    const merged = {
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

    if (
      typeof incoming.enableInventoryLayout !== "boolean" &&
      typeof incoming.fullscreenMode === "boolean"
    ) {
      merged.enableInventoryLayout = incoming.fullscreenMode;
    }
    if (
      typeof incoming.enableRbdPrices !== "boolean" &&
      typeof incoming.enableRbdWidget === "boolean"
    ) {
      merged.enableRbdPrices = incoming.enableRbdWidget;
    }
    if (
      incoming.layoutProfile !== "pc" &&
      incoming.layoutProfile !== "laptop" &&
      incoming.layoutProfile !== "auto"
    ) {
      merged.layoutProfile = "auto";
    }
    if (typeof incoming.enableSearchRevenue !== "boolean") {
      merged.enableSearchRevenue = true;
    }
    if (typeof incoming.enableSalesGraph !== "boolean") {
      merged.enableSalesGraph = true;
    }
    if (typeof incoming.enableInvFinancial !== "boolean") {
      merged.enableInvFinancial = true;
    }
    return merged;
  }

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
      return normalizeIncomingSettings(DEFAULT_SETTINGS, JSON.parse(raw));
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

  function onSettingsUpdated() {
    syncRootClasses();
    syncControlsFromSettings();

    if (state.flightId) {
      if (isRbdPricesEnabled() && !state.faresBySeg && !inFlightFareRequests.has(state.flightId)) {
        fetchFareDetailFallback(state.flightId, state.airlineId || "26", false);
      }
      if (isSalesGraphEnabled() && (!state.salesTuples || state.salesFlightId !== state.flightId)) {
        ensureSalesGraphLoaded(state.flightId, false);
      }
      if (isInvFinancialEnabled() && (!state.finRows || state.finFlightId !== state.flightId)) {
        ensureFinancialLoaded(state.flightId, false);
      }
    }
    scheduleRender(15);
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
        state.settings = normalizeIncomingSettings(DEFAULT_SETTINGS, msg.data.settings);
        saveLocalFallbackSettings(state.settings);
      }
      if (msg.data.rateInfo !== undefined) {
        state.cbuRate = msg.data.rateInfo;
      }
      onSettingsUpdated();
    }
  });

  async function initBridgeState() {
    const resp = await sendBridgeRequest("LOAD_STATE", null, 1500);
    if (resp && resp.ok && resp.data) {
      if (resp.data.settings) {
        state.settings = normalizeIncomingSettings(DEFAULT_SETTINGS, resp.data.settings);
        saveLocalFallbackSettings(state.settings);
      } else {
        sendBridgeRequest("PATCH_SETTINGS", { fields: state.settings });
      }
      if (resp.data.rateInfo) {
        state.cbuRate = resp.data.rateInfo;
      }
      onSettingsUpdated();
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
    const units = ["y", "mo", "d", "h", "m"];
    const out = [];
    for (let i = 0; i < 5; i++) {
      const val = parts[i].trim();
      if (val && val !== "0") out.push(`${val}${units[i]}`);
    }
    return out.join(" ") || "";
  }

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
      if (!hidden && key) map[key] = th.id;
    });
    return { map, list };
  }

  function scrapeHeaderMetaFromDom() {
    const meta = {
      flightDesignator: "",
      routeKey: "",
      depDateStr: "",
      dtdText: "",
      booked: 0,
      capacity: 0,
    };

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

    const bodyText = (document.body && document.body.innerText) || "";
    const depM = /Dep\s*:\s*(\d{2}\/\d{2}\/\d{4}\s+\d{2}:\d{2})/i.exec(bodyText);
    if (depM) meta.depDateStr = depM[1];
    const dtdM = /Days\s+To\s+Departure\s*:\s*(-?\d+)/i.exec(bodyText);
    if (dtdM) meta.dtdText = `DTD ${dtdM[1]}d`;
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
      if (uzsVal >= 1000000) return `${(uzsVal / 1000000).toFixed(2)}M UZS`;
      if (uzsVal >= 1000) return `${Math.round(uzsVal / 1000).toLocaleString("en-US")}k UZS`;
    }
    return `${Math.round(uzsVal).toLocaleString("en-US")} UZS`;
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

    if (table && isRbdPricesEnabled()) {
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

    let rawFaresList = [];
    if (isRbdPricesEnabled() && state.faresBySeg && typeof state.faresBySeg === "object") {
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

    const { map: colMap } = getGridColumnMap();
    if (colMap.CNT) {
      return { col: colMap.CNT, pos: "before", reason: "header-CNT" };
    }
    if (colMap.$ || colMap.FARE || colMap.FARES) {
      const id = colMap.$ || colMap.FARE || colMap.FARES;
      return { col: id, pos: "before", reason: "header-FARE" };
    }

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
    if (!table || !isRbdPricesEnabled()) {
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
   * 5. INDEPENDENT ADAPTIVE TABLE HEIGHT & ZERO-OVERLAP BUTTON GUARD
   * ======================================================================== */

  function findActionButtonsMetrics(gbox) {
    if (!gbox) {
      return {
        barHeight: 50,
        maxBtnH: 32,
        lowestBtn: null,
        fixedTop: null,
        hasAbsoluteAnc: false,
        btnContainer: null,
      };
    }
    const labelMatches = (b) => {
      const label = (b.textContent || b.value || "").replace(/\s+/g, " ").trim().toLowerCase();
      return (
        label === "save" ||
        label === "edit" ||
        label === "reset" ||
        label === "back" ||
        label === "show history" ||
        label === "nesting" ||
        label === "ancillary allocation"
      );
    };

    const btns = Array.from(
      document.querySelectorAll("button, input[type='button'], a.action")
    ).filter((b) => {
      if (
        b.closest(
          ".ui-dialog, .modal, #avtra-rbd-dock, #avtra-analytics-row, #avtra-rbd-mini-btn"
        )
      ) {
        return false;
      }
      if (!isElementVisible(b)) return false;
      return labelMatches(b);
    });

    if (btns.length === 0) {
      return {
        barHeight: 50,
        maxBtnH: 32,
        lowestBtn: null,
        fixedTop: null,
        hasAbsoluteAnc: false,
        btnContainer: null,
        commonBtnBar: null,
      };
    }

    // Lowest common ancestor containing all bottom action buttons (but NOT #gbox_tblrbdAllocations)
    let commonBtnBar = null;
    if (btns.length >= 2) {
      let cand = btns[0].parentElement;
      while (cand && cand !== document.body && !cand.contains(gbox)) {
        if (btns.every((b) => cand.contains(b))) {
          commonBtnBar = cand;
          break;
        }
        cand = cand.parentElement;
      }
    }

    let maxBottom = 0;
    let lowestBtn = btns[0];
    let maxBtnH = 32;
    let fixedTop = null;
    let hasAbsoluteAnc = false;
    let btnContainer = null;

    btns.forEach((b) => {
      const r = b.getBoundingClientRect();
      if (r.bottom > maxBottom) {
        maxBottom = r.bottom;
        lowestBtn = b;
      }
      if (r.height > maxBtnH && r.height < 80) maxBtnH = r.height;

      if (!btnContainer) {
        btnContainer = b.closest(".row-fluid.bottom, .bottom, .btn-sec");
      }

      let anc = b;
      while (anc && anc !== document.body && !anc.contains(gbox)) {
        const pos = window.getComputedStyle(anc).position;
        if (pos === "fixed") {
          const ar = anc.getBoundingClientRect();
          if (fixedTop === null || ar.top < fixedTop) {
            fixedTop = ar.top;
            btnContainer = anc;
          }
          break;
        }
        if (pos === "absolute") {
          hasAbsoluteAnc = true;
          btnContainer = anc;
          break;
        }
        anc = anc.parentElement;
      }
    });

    return {
      barHeight: maxBtnH + 18,
      maxBtnH,
      lowestBtn,
      fixedTop,
      hasAbsoluteAnc,
      btnContainer,
      commonBtnBar: commonBtnBar || btnContainer,
    };
  }

  function getLowestInsertedWidgetBottom(gbox) {
    let maxB = gbox ? gbox.getBoundingClientRect().bottom : 0;
    if (ui.dock && !ui.dock.hidden) {
      maxB = Math.max(maxB, ui.dock.getBoundingClientRect().bottom);
    }
    if (ui.analyticsRow && !ui.analyticsRow.hidden) {
      maxB = Math.max(maxB, ui.analyticsRow.getBoundingClientRect().bottom);
    }
    return maxB;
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
      // ignore
    }
    return vh;
  }

  function restoreOriginalGridHeights() {
    document.querySelectorAll(".avtra-upper-bdiv-compact").forEach((el) => {
      el.classList.remove("avtra-upper-bdiv-compact");
    });
    document.querySelectorAll(".avtra-laptop-btnbar").forEach((el) => {
      el.classList.remove("avtra-laptop-btnbar");
    });
    document.querySelectorAll("[data-avtra-orig-h]").forEach((el) => {
      const orig = el.getAttribute("data-avtra-orig-h");
      if (orig) el.style.height = orig;
      else el.style.removeProperty("height");
      el.style.removeProperty("max-height");
      el.removeAttribute("data-avtra-orig-h");
    });
  }

  // Reserves exact vertical space below our cards so absolute/negative-margin buttons never overlap
  function syncBottomSpacer(gbox, btnMetrics, laptopFlowBarActive) {
    if (!ui.bottomSpacer) return;
    const anyWidgetVisible =
      !!(ui.analyticsRow && !ui.analyticsRow.hidden) ||
      !!(ui.dock && !ui.dock.hidden);
    const gridVisible = !!(gbox && isElementVisible(gbox));
    if (!gridVisible || !anyWidgetVisible || laptopFlowBarActive) {
      ui.bottomSpacer.hidden = true;
      return;
    }
    ui.bottomSpacer.hidden = false;
    const spacerPx =
      btnMetrics && (btnMetrics.hasAbsoluteAnc || btnMetrics.fixedTop !== null)
        ? btnMetrics.maxBtnH + 18
        : 18;
    ui.bottomSpacer.style.setProperty("height", `${spacerPx}px`, "important");
  }

  function isPopupOrOverlayNode(node) {
    const el = node && (node.nodeType === 1 ? node : node.parentElement);
    if (!el) return false;
    return !!el.closest(
      ".ui-dialog, .ui-widget-overlay, .modal, .qtip, #ui-datepicker-div, .select2-drop, #loadingWrapper, #multiselectPopupOverlay"
    );
  }

  function isAnyModalOrPopupOpen() {
    const overlays = document.querySelectorAll(
      ".ui-dialog, .modal, #ui-datepicker-div, .select2-drop-active"
    );
    for (let i = 0; i < overlays.length; i++) {
      if (isElementVisible(overlays[i])) return true;
    }
    return false;
  }

  function isCompactLaptopViewport() {
    const profile = state.settings.layoutProfile || "auto";
    if (profile === "laptop") return true;
    if (profile === "pc") return false;
    const vw = window.innerWidth || document.documentElement.clientWidth || 1366;
    const vh = getEffectiveViewportHeight();
    return vw <= 1560 || vh <= 780;
  }

  function isUpperSegmentOrLegGrid(bdiv, gbox) {
    const tbl = bdiv.querySelector("table.ui-jqgrid-btable");
    if (!tbl || tbl.id === GRID_ID) return false;
    const gview = bdiv.closest(".ui-jqgrid-view");
    if (gview) {
      const hdrText = (gview.querySelector(".ui-jqgrid-hdiv")?.textContent || "").toLowerCase();
      if (hdrText.includes("load factor") || hdrText.includes("authorised") || hdrText.includes("blocked/")) {
        return false;
      }
    }
    if (tbl.id === LEG_VIEW_GRID_ID) return true;
    const inTabs = !!bdiv.closest(".ui-tabs, .ui-tabs-panel");
    const rowCount = tbl.querySelectorAll("tr.jqgrow").length;
    return inTabs && rowCount <= 8 && bdiv.getBoundingClientRect().top < gbox.getBoundingClientRect().top;
  }

  function recalcAdaptiveLayout() {
    cancelAnimationFrame(layoutRaf);
    layoutRaf = requestAnimationFrame(() => {
      // Do not touch grid heights while an Avtra modal/dialog/datepicker is open (prevents background twitching)
      if (isAnyModalOrPopupOpen()) return;

      const table = document.getElementById(GRID_ID);
      const gview = document.getElementById(GVIEW_ID);
      const gbox = document.getElementById(GBOX_ID);
      const rbdBdiv = gview ? gview.querySelector(".ui-jqgrid-bdiv") : null;

      // When leaving View back to Search (#gbox_tblrbdAllocations hidden), ALWAYS restore grid heights!
      if (!table || !gbox || !isElementVisible(gbox)) {
        if (ui.bottomSpacer) ui.bottomSpacer.hidden = true;
        restoreOriginalGridHeights();
        return;
      }

      const btnMetrics = findActionButtonsMetrics(gbox);
      const compact = isCompactLaptopViewport();
      const active = isLayoutEnabled() && rbdBdiv;

      // In Laptop 15.6" mode, un-pin bottom action bar into normal flex-wrap flow so buttons NEVER overlap
      const laptopBarTarget = active && compact ? btnMetrics.commonBtnBar : null;
      document.querySelectorAll(".avtra-laptop-btnbar").forEach((el) => {
        if (el !== laptopBarTarget) el.classList.remove("avtra-laptop-btnbar");
      });
      if (laptopBarTarget) {
        laptopBarTarget.classList.add("avtra-laptop-btnbar");
      } else if (btnMetrics.btnContainer) {
        btnMetrics.btnContainer.style.setProperty("clear", "both", "important");
      }

      syncBottomSpacer(gbox, btnMetrics, !!laptopBarTarget);

      if (!active) {
        restoreOriginalGridHeights();
        return;
      }

      // 1. Compact ONLY upper small Segment View / Leg View jqGrid tables inside View
      document.querySelectorAll(".ui-jqgrid-bdiv").forEach((bdiv) => {
        if (bdiv === rbdBdiv) return;
        if (bdiv.closest(".ui-dialog, .modal")) return;
        if (!isElementVisible(bdiv)) return;
        if (isUpperSegmentOrLegGrid(bdiv, gbox)) {
          if (!bdiv.hasAttribute("data-avtra-orig-h")) {
            bdiv.setAttribute("data-avtra-orig-h", bdiv.style.height || "");
          }
          bdiv.classList.add("avtra-upper-bdiv-compact");
        } else if (bdiv.classList.contains("avtra-upper-bdiv-compact")) {
          bdiv.classList.remove("avtra-upper-bdiv-compact");
        }
      });

      // 2. Relax fixed heights on intermediate tab/grid wrappers inside View (stop before outer page root)
      let anc = gbox.parentElement;
      for (let depth = 0; depth < 5 && anc && anc !== document.body; depth++) {
        if (anc.id === "I_invAllocation") break;
        const cs = window.getComputedStyle(anc);
        if (anc.style.height && anc.style.height.endsWith("px")) {
          if (!anc.hasAttribute("data-avtra-orig-h")) {
            anc.setAttribute("data-avtra-orig-h", anc.style.height);
          }
          anc.style.setProperty("height", "auto", "important");
        }
        if (cs.maxHeight && cs.maxHeight.endsWith("px") && parseFloat(cs.maxHeight) < 700) {
          if (!anc.hasAttribute("data-avtra-orig-h")) {
            anc.setAttribute("data-avtra-orig-h", anc.style.height || "");
          }
          anc.style.setProperty("max-height", "none", "important");
        }
        anc = anc.parentElement;
      }

      if (!rbdBdiv.hasAttribute("data-avtra-orig-h")) {
        rbdBdiv.setAttribute("data-avtra-orig-h", rbdBdiv.style.height || "");
      }

      // 3. Top-down idempotent height calculation (independent of rbdBdiv's own height — zero oscillation!)
      const viewportH = getEffectiveViewportHeight();
      const scrollY = window.scrollY || window.pageYOffset || 0;
      const rbdDocTop = rbdBdiv.getBoundingClientRect().top + scrollY;

      let belowWidgetsH = 0;
      if (ui.dock && !ui.dock.hidden) {
        belowWidgetsH += ui.dock.getBoundingClientRect().height + 10;
      }
      if (ui.analyticsRow && !ui.analyticsRow.hidden) {
        belowWidgetsH += ui.analyticsRow.getBoundingClientRect().height + 8;
      }
      const footerReserveH = laptopBarTarget
        ? Math.max(46, laptopBarTarget.getBoundingClientRect().height + 10)
        : btnMetrics.fixedTop !== null
          ? Math.max(46, viewportH - btnMetrics.fixedTop + 12)
          : Math.max(46, btnMetrics.barHeight + 8);

      const hasExpandedSubPanel =
        (isRbdPricesEnabled() && state.settings.matrixOpen && !state.settings.dockCollapsed) ||
        (isSalesGraphEnabled() && !state.settings.salesGraphCollapsed) ||
        (isInvFinancialEnabled() && !state.settings.finCardCollapsed);
      const minGridH = compact
        ? hasExpandedSubPanel
          ? 165
          : 210
        : hasExpandedSubPanel
          ? 180
          : 240;

      const availableH = viewportH - rbdDocTop - belowWidgetsH - footerReserveH - 8;
      const targetH = Math.max(minGridH, Math.floor(availableH));
      const currentH = rbdBdiv.getBoundingClientRect().height;

      // 6px deadzone prevents sub-pixel / scrollbar jitter
      if (Math.abs(targetH - currentH) > 6) {
        rbdBdiv.style.setProperty("height", `${targetH}px`, "important");
        rbdBdiv.style.setProperty("max-height", "none", "important");
      }
    });
  }

  /* ========================================================================
   * 6. CUSTOM DOCK PANEL & 2/3 SALES + 1/3 FINANCIAL ROW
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
    const layoutOn = isLayoutEnabled();
    const laptop = isCompactLaptopViewport();
    root.classList.toggle("avtra-rbd-prices-on", isRbdPricesEnabled());
    root.classList.toggle("avtra-inv-layout-on", layoutOn);
    root.classList.toggle("avtra-mode-laptop", layoutOn && laptop);
    root.classList.toggle("avtra-mode-pc", layoutOn && !laptop);
    root.classList.toggle("avtra-search-rev-on", isSearchRevenueEnabled());
  }

  function ensureTooltipMounted() {
    if (!ui.tooltip && document.body) {
      const tip = document.createElement("div");
      tip.id = "avtra-rbd-tooltip";
      tip.hidden = true;
      document.body.appendChild(tip);
      ui.tooltip = tip;
    }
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
    if (diffDays < 0) return `DTD ${diffDays}d`;
    if (diffDays === 0) return "Today (0d)";
    return `DTD ${diffDays}d`;
  }

  function ensureUiMounted() {
    if (!ui.dock) buildDockDom();
    if (!ui.analyticsRow) buildAnalyticsRowDom();

    if (!ui.miniBtn) {
      const btn = document.createElement("button");
      btn.id = "avtra-rbd-mini-btn";
      btn.type = "button";
      btn.hidden = true;
      btn.title = "Expand RBD Prices bar";
      btn.addEventListener("click", () => {
        state.settings.dockCollapsed = false;
        persistSettingsPatch({ fields: { dockCollapsed: false } });
        scheduleRender(10);
      });
      document.body.appendChild(btn);
      ui.miniBtn = btn;
    }

    ensureTooltipMounted();

    if (!ui.bottomSpacer) {
      const sp = document.createElement("div");
      sp.id = "avtra-bottom-spacer";
      sp.hidden = true;
      ui.bottomSpacer = sp;
    }

    const gbox = document.getElementById(GBOX_ID);
    if (gbox) {
      if (gbox.nextElementSibling !== ui.dock) {
        gbox.insertAdjacentElement("afterend", ui.dock);
      }
      if (ui.dock.nextElementSibling !== ui.analyticsRow) {
        ui.dock.insertAdjacentElement("afterend", ui.analyticsRow);
      }
      if (ui.analyticsRow.nextElementSibling !== ui.bottomSpacer) {
        ui.analyticsRow.insertAdjacentElement("afterend", ui.bottomSpacer);
      }
    }
  }

  function buildDockDom() {
    const dock = document.createElement("section");
    dock.id = "avtra-rbd-dock";
    dock.hidden = true;

    dock.innerHTML = `
      <div class="avtra-dock-bar">
        <div class="avtra-flight-badge" data-role="flight-badge">Flight —</div>
        <div class="avtra-status-pill is-muted" data-role="min-open-pill">Loading…</div>

        <select class="avtra-ctrl-select" data-role="seg-select" title="Flight segment" hidden></select>

        <div class="avtra-seg-group" role="group" aria-label="Trip type">
          <button type="button" class="avtra-seg-btn" data-owrt="OW">One Way</button>
          <button type="button" class="avtra-seg-btn" data-owrt="RT">Return</button>
          <button type="button" class="avtra-seg-btn" data-owrt="BOTH">OW + RT</button>
        </div>

        <select class="avtra-ctrl-select" data-role="brand-select" title="Fare brand filter">
          <option value="ALL">All (B/O/C)</option>
          <option value="base">Base</option>
          <option value="optimal">Optimal</option>
          <option value="comfort">Comfort</option>
          <option value="other">Other</option>
        </select>

        <div class="avtra-tax-group" data-role="tax-box" title="Taxes &amp; surcharges for current route (saved automatically)">
          <span data-role="tax-route-lbl">+$ Taxes</span>
          <span>OW</span>
          <input type="number" class="avtra-tax-input" data-role="tax-ow" min="0" step="0.5" value="0">
          <span>RT</span>
          <input type="number" class="avtra-tax-input" data-role="tax-rt" min="0" step="0.5" value="0">
        </div>

        <label class="avtra-chk" title="Hide agent-only (agentPermitted=Y) and zero ($0) fares">
          <input type="checkbox" data-role="chk-no-agent">
          <span>No agent/0$</span>
        </label>
        <label class="avtra-chk" title="Filter by sales dates (salesStart/End) and travel dates (travelStart/End)">
          <input type="checkbox" data-role="chk-valid-dates">
          <span>Active dates</span>
        </label>
        <label class="avtra-chk" title="Show UZS equivalent using official CBU rate">
          <input type="checkbox" data-role="chk-show-uzs">
          <span>Show UZS</span>
        </label>
        <label class="avtra-chk" title="Adaptive table height mode">
          <input type="checkbox" data-role="chk-fullscreen">
          <span>Full height</span>
        </label>

        <div class="avtra-dock-actions">
          <button type="button" class="avtra-btn" data-role="btn-refresh" title="Reload /faredetail and CBU rate">Refresh Fares</button>
          <button type="button" class="avtra-btn" data-role="btn-copy-tsv" title="Copy fare matrix as TSV for Excel">Copy TSV</button>
          <button type="button" class="avtra-btn avtra-btn-primary" data-role="btn-matrix">Price Matrix ▾</button>
          <button type="button" class="avtra-btn avtra-btn-icon" data-role="btn-collapse" title="Minimize bar to floating pill">—</button>
        </div>
      </div>

      <div class="avtra-matrix-panel" data-role="matrix-panel" hidden>
        <div class="avtra-matrix-toolbar">
          <div class="avtra-matrix-toolbar-left">
            <input type="text" class="avtra-search-input" data-role="matrix-search" placeholder="Search RBD (e.g. V, PR, PK)...">
            <label class="avtra-chk">
              <input type="checkbox" data-role="chk-matrix-open">
              <span>Open only (OPN)</span>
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

  function buildAnalyticsRowDom() {
    const row = document.createElement("div");
    row.id = "avtra-analytics-row";
    row.hidden = true;

    // 2/3 Left: Rate of Seat Sale
    const salesCard = document.createElement("section");
    salesCard.id = "avtra-sales-card";
    salesCard.hidden = true;
    salesCard.innerHTML = `
      <div class="avtra-sales-hdr">
        <span class="avtra-sales-title" data-role="sales-title">Rate of Seat Sale</span>
        <div class="avtra-sales-kpis" data-role="sales-kpis"></div>

        <select class="avtra-ctrl-select" data-role="sales-group" title="Group sales by">
          <option value="cabin">By Cabin</option>
          <option value="channel">By Channel</option>
          <option value="cumulative">Cumulative</option>
        </select>

        <select class="avtra-ctrl-select" data-role="sales-status" title="Booking status filter">
          <option value="ACTIVE">Conf + TL</option>
          <option value="CONFIRMED">Confirmed</option>
          <option value="ALL">All</option>
        </select>

        <div class="avtra-seg-group" role="group" aria-label="Sales date window">
          <button type="button" class="avtra-seg-btn" data-srange="14">14d</button>
          <button type="button" class="avtra-seg-btn" data-srange="30">30d</button>
          <button type="button" class="avtra-seg-btn" data-srange="60">60d</button>
          <button type="button" class="avtra-seg-btn" data-srange="90">90d</button>
        </div>

        <div class="avtra-sales-dates">
          <input type="date" class="avtra-date-input" data-role="sales-from" title="From date">
          <span>–</span>
          <input type="date" class="avtra-date-input" data-role="sales-to" title="To date">
        </div>

        <div class="avtra-dock-actions">
          <button type="button" class="avtra-btn" data-role="sales-refresh" title="Refresh sales graph">↻</button>
          <button type="button" class="avtra-btn" data-role="sales-collapse">▴</button>
        </div>
      </div>

      <div class="avtra-sales-body" data-role="sales-body">
        <div class="avtra-sales-chart-wrap" data-role="sales-chart-wrap"></div>
        <div class="avtra-sales-legend" data-role="sales-legend"></div>
      </div>
    `;

    // 1/3 Right: Financial Summary (Revenue, Avg Ticket, LF%)
    const finCard = document.createElement("section");
    finCard.id = "avtra-fin-card";
    finCard.hidden = true;
    finCard.setAttribute("data-fin-tip-trigger", "1");
    finCard.innerHTML = `
      <div class="avtra-fin-hdr">
        <span class="avtra-fin-title" data-role="fin-title">Financial</span>
        <span class="avtra-fin-rate-note" data-role="fin-rate-note"></span>
        <div class="avtra-dock-actions">
          <button type="button" class="avtra-btn" data-role="fin-refresh" title="Refresh flight financial summary">↻</button>
          <button type="button" class="avtra-btn" data-role="fin-collapse">▴</button>
        </div>
      </div>
      <div class="avtra-fin-body" data-role="fin-body"></div>
    `;

    row.append(salesCard, finCard);
    ui.analyticsRow = row;
    ui.salesCard = salesCard;
    ui.finCard = finCard;

    ui.salesTitle = salesCard.querySelector('[data-role="sales-title"]');
    ui.salesKpis = salesCard.querySelector('[data-role="sales-kpis"]');
    ui.salesGroupSelect = salesCard.querySelector('[data-role="sales-group"]');
    ui.salesStatusSelect = salesCard.querySelector('[data-role="sales-status"]');
    ui.salesRangeBtns = Array.from(salesCard.querySelectorAll("[data-srange]"));
    ui.salesFromInput = salesCard.querySelector('[data-role="sales-from"]');
    ui.salesToInput = salesCard.querySelector('[data-role="sales-to"]');
    ui.salesRefreshBtn = salesCard.querySelector('[data-role="sales-refresh"]');
    ui.salesCollapseBtn = salesCard.querySelector('[data-role="sales-collapse"]');
    ui.salesBody = salesCard.querySelector('[data-role="sales-body"]');
    ui.salesChartWrap = salesCard.querySelector('[data-role="sales-chart-wrap"]');
    ui.salesLegend = salesCard.querySelector('[data-role="sales-legend"]');

    ui.finTitle = finCard.querySelector('[data-role="fin-title"]');
    ui.finRateNote = finCard.querySelector('[data-role="fin-rate-note"]');
    ui.finRefreshBtn = finCard.querySelector('[data-role="fin-refresh"]');
    ui.finCollapseBtn = finCard.querySelector('[data-role="fin-collapse"]');
    ui.finBody = finCard.querySelector('[data-role="fin-body"]');

    bindAnalyticsEvents();
  }

  function bindAnalyticsEvents() {
    ui.salesGroupSelect.addEventListener("change", () => {
      const val = ui.salesGroupSelect.value;
      state.settings.salesGroupBy = val;
      persistSettingsPatch({ fields: { salesGroupBy: val } });
      scheduleRender(10);
    });

    ui.salesStatusSelect.addEventListener("change", () => {
      const val = ui.salesStatusSelect.value;
      state.settings.salesStatusFilter = val;
      persistSettingsPatch({ fields: { salesStatusFilter: val } });
      scheduleRender(10);
    });

    ui.salesRangeBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        const days = Number(btn.getAttribute("data-srange")) || 30;
        state.settings.salesRangeDays = days;
        state.salesCustomDatesFlightId = null;
        persistSettingsPatch({ fields: { salesRangeDays: days } });
        const depStr =
          (state.allocation && state.allocation.depDateStr) ||
          (state.lastModel && state.lastModel.depDateStr) ||
          "";
        applyDefaultSalesDateWindow(depStr);
        if (state.flightId) ensureSalesGraphLoaded(state.flightId, false);
        syncControlsFromSettings();
        scheduleRender(10);
      });
    });

    const onCustomDateChange = () => {
      const fromStr = fromIsoInputDate(ui.salesFromInput.value);
      const toStr = fromIsoInputDate(ui.salesToInput.value);
      if (!fromStr || !toStr) return;
      state.salesStartStr = fromStr;
      state.salesEndStr = toStr;
      state.salesCustomDatesFlightId = state.flightId;
      if (state.flightId) ensureSalesGraphLoaded(state.flightId, false);
      syncControlsFromSettings();
    };

    ui.salesFromInput.addEventListener("change", onCustomDateChange);
    ui.salesToInput.addEventListener("change", onCustomDateChange);

    ui.salesRefreshBtn.addEventListener("click", () => {
      tryRecoverStateFromPage();
      if (state.flightId) ensureSalesGraphLoaded(state.flightId, true);
    });

    ui.salesCollapseBtn.addEventListener("click", () => {
      state.settings.salesGraphCollapsed = !state.settings.salesGraphCollapsed;
      persistSettingsPatch({
        fields: { salesGraphCollapsed: state.settings.salesGraphCollapsed },
      });
      syncControlsFromSettings();
      scheduleRender(10);
    });

    ui.finRefreshBtn.addEventListener("click", () => {
      tryRecoverStateFromPage();
      sendBridgeRequest("GET_USD_RATE", null, 2000).then((resp) => {
        if (resp && resp.ok && resp.data && resp.data.rateInfo) {
          state.cbuRate = resp.data.rateInfo;
          scheduleRender(10);
        }
      });
      if (state.flightId) ensureFinancialLoaded(state.flightId, true);
    });

    ui.finCollapseBtn.addEventListener("click", () => {
      state.settings.finCardCollapsed = !state.settings.finCardCollapsed;
      persistSettingsPatch({
        fields: { finCardCollapsed: state.settings.finCardCollapsed },
      });
      syncControlsFromSettings();
      scheduleRender(10);
    });
  }

  function syncControlsFromSettings() {
    const cfg = state.settings;
    if (ui.dock) {
      ui.owrtBtns.forEach((btn) => {
        btn.classList.toggle("is-active", btn.getAttribute("data-owrt") === cfg.owrtFilter);
      });
      ui.brandSelect.value = cfg.brandFilter;
      ui.chkNoAgent.checked = !!cfg.excludeRestricted;
      ui.chkValidDates.checked = !!cfg.onlyValidDates;
      ui.chkShowUzs.checked = !!cfg.showUzs;
      ui.chkFullscreen.checked = isLayoutEnabled();
      ui.chkMatrixOnlyOpen.checked = !!cfg.onlyOpenInMatrix;
      ui.matrixPanel.hidden = !cfg.matrixOpen;
      ui.btnToggleMatrix.textContent = cfg.matrixOpen ? "Price Matrix ▴" : "Price Matrix ▾";

      const routeKey = getActiveRouteKey(state.lastModel && state.lastModel.domMeta);
      const taxes = getTaxesForRoute(routeKey);
      if (document.activeElement !== ui.taxOwInput) ui.taxOwInput.value = taxes.ow;
      if (document.activeElement !== ui.taxRtInput) ui.taxRtInput.value = taxes.rt;
      ui.taxRouteLabel.textContent = routeKey ? `+$ Taxes (${routeKey})` : "+$ Taxes";
    }

    if (ui.salesCard) {
      ui.salesGroupSelect.value = cfg.salesGroupBy || "cabin";
      ui.salesStatusSelect.value = cfg.salesStatusFilter || "ACTIVE";
      const isCustom =
        state.salesCustomDatesFlightId && state.salesCustomDatesFlightId === state.flightId;
      ui.salesRangeBtns.forEach((btn) => {
        const d = Number(btn.getAttribute("data-srange"));
        btn.classList.toggle("is-active", !isCustom && d === Number(cfg.salesRangeDays || 30));
      });
      if (document.activeElement !== ui.salesFromInput && state.salesStartStr) {
        ui.salesFromInput.value = toIsoInputDate(state.salesStartStr);
      }
      if (document.activeElement !== ui.salesToInput && state.salesEndStr) {
        ui.salesToInput.value = toIsoInputDate(state.salesEndStr);
      }
      const sCollapsed = !!cfg.salesGraphCollapsed;
      ui.salesCard.classList.toggle("is-collapsed", sCollapsed);
      ui.salesBody.hidden = sCollapsed;
      ui.salesCollapseBtn.textContent = sCollapsed ? "▾" : "▴";
    }

    if (ui.finCard) {
      const fCollapsed = !!cfg.finCardCollapsed;
      ui.finCard.classList.toggle("is-collapsed", fCollapsed);
      ui.finBody.hidden = fCollapsed;
      ui.finCollapseBtn.textContent = fCollapsed ? "▾" : "▴";
    }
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
      const enabled = ui.chkFullscreen.checked;
      state.settings.enableInventoryLayout = enabled;
      state.settings.fullscreenMode = enabled;
      syncRootClasses();
      persistSettingsPatch({
        fields: { enableInventoryLayout: enabled, fullscreenMode: enabled },
      });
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
        const nativeRefreshBtn = document.querySelector(
          "#btnRefresh, .refresh-btn, button[title*='Refresh' i], a[title*='Refresh' i]"
        );
        if (nativeRefreshBtn && isElementVisible(nativeRefreshBtn)) {
          nativeRefreshBtn.click();
        }
      }
    });

    ui.btnCopyTsv.addEventListener("click", copyMatrixAsTsv);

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

  /* ========================================================================
   * 6B. RENDERERS FOR 2/3 SALES GRAPH + 1/3 FINANCIAL SUMMARY
   * ======================================================================== */

  function computeNiceStep(maxVal) {
    if (maxVal <= 5) return 1;
    if (maxVal <= 15) return 3;
    if (maxVal <= 30) return 5;
    if (maxVal <= 50) return 5;
    if (maxVal <= 100) return 10;
    if (maxVal <= 200) return 25;
    return Math.ceil(maxVal / 6 / 10) * 10;
  }

  function renderAnalyticsRow(table, rbdModel) {
    if (!ui.analyticsRow) return;
    const gridVisible = !!(table && isElementVisible(document.getElementById(GBOX_ID)));
    const showSales = isSalesGraphEnabled();
    const showFin = isInvFinancialEnabled();

    if (!gridVisible || (!showSales && !showFin)) {
      ui.analyticsRow.hidden = true;
      return;
    }

    ui.analyticsRow.hidden = false;
    syncControlsFromSettings();

    renderSalesGraphCard(showSales, rbdModel);
    renderFinancialCard(showFin, rbdModel);
  }

  function renderSalesGraphCard(showSales, rbdModel) {
    if (!ui.salesCard) return;
    if (!showSales) {
      ui.salesCard.hidden = true;
      return;
    }
    ui.salesCard.hidden = false;

    const alloc = state.allocation;
    const fltNo =
      (alloc && alloc.flightDesignator) ||
      (rbdModel && rbdModel.domMeta.flightDesignator) ||
      "";
    const depShort = ((rbdModel && rbdModel.depDateStr) || "").split(" ")[0].slice(0, 5);
    const titleSuffix = [fltNo, depShort].filter(Boolean).join(" · ");
    ui.salesTitle.textContent = titleSuffix
      ? `Rate of Seat Sale (${titleSuffix})`
      : "Rate of Seat Sale";

    if (!state.flightId) {
      ui.salesKpis.innerHTML = '<span class="avtra-kpi-chip">Click flight ↻</span>';
      if (!state.settings.salesGraphCollapsed) {
        ui.salesChartWrap.innerHTML =
          '<div class="avtra-sales-empty">Waiting for open flight ID…</div>';
        ui.salesLegend.innerHTML = "";
      }
      return;
    }

    if (state.loadingSales && !state.salesTuples) {
      ui.salesKpis.innerHTML = '<span class="avtra-kpi-chip">Loading…</span>';
      if (!state.settings.salesGraphCollapsed) {
        ui.salesChartWrap.innerHTML =
          '<div class="avtra-sales-empty">Loading sales graph…</div>';
        ui.salesLegend.innerHTML = "";
      }
      return;
    }

    if (state.lastSalesError && !state.salesTuples) {
      ui.salesKpis.innerHTML = `<span class="avtra-kpi-chip">Error</span>`;
      if (!state.settings.salesGraphCollapsed) {
        ui.salesChartWrap.innerHTML = `<div class="avtra-sales-empty">${escapeHtml(
          state.lastSalesError
        )}</div>`;
        ui.salesLegend.innerHTML = "";
      }
      return;
    }

    const salesModel = buildSalesGraphModel(
      state.salesTuples || [],
      state.salesStartStr,
      state.salesEndStr,
      state.settings.salesGroupBy || "cabin",
      state.settings.salesStatusFilter || "ACTIVE"
    );
    state.lastSalesModel = salesModel;

    if (!salesModel || salesModel.days.length === 0) {
      ui.salesKpis.innerHTML = "";
      return;
    }

    const peakLabel = salesModel.peakDay
      ? `${salesModel.peakVal} (${salesModel.peakDay.shortLabel})`
      : "0";
    ui.salesKpis.innerHTML = `
      <span class="avtra-kpi-chip">Σ ${salesModel.totalSold}</span>
      <span class="avtra-kpi-chip">Peak ${escapeHtml(peakLabel)}</span>
      <span class="avtra-kpi-chip">Last ${salesModel.lastDaySold}</span>
    `;

    if (state.settings.salesGraphCollapsed) return;

    const measuredW = Math.round(ui.salesChartWrap.getBoundingClientRect().width);
    const wrapW = Math.max(340, measuredW || 720);
    const compactChart = isCompactLaptopViewport();
    const svgH = compactChart ? 104 : 146;
    const padL = 38;
    const padR = 10;
    const padT = 7;
    const padB = compactChart ? 28 : 34;
    const plotW = wrapW - padL - padR;
    const plotH = svgH - padT - padB;

    let maxVal = 0;
    salesModel.series.forEach((s) => {
      s.values.forEach((v) => {
        if (v > maxVal) maxVal = v;
      });
    });
    const step = computeNiceStep(maxVal);
    const yMax = Math.max(step * 2, Math.ceil((maxVal || 5) / step) * step);

    const n = salesModel.days.length;
    const xAt = (i) => (n <= 1 ? padL + plotW / 2 : padL + (i / (n - 1)) * plotW);
    const yAt = (val) => padT + plotH - (val / yMax) * plotH;

    let gridSvg = "";
    for (let yVal = 0; yVal <= yMax; yVal += step) {
      const y = yAt(yVal).toFixed(1);
      gridSvg += `
        <line x1="${padL}" y1="${y}" x2="${padL + plotW}" y2="${y}" stroke="#e2e8f0" stroke-width="1"/>
        <text x="${padL - 5}" y="${Number(y) + 3.5}" text-anchor="end" font-size="9.5" fill="#486581">${yVal}</text>
      `;
    }

    const labelEvery = n > 65 ? 5 : n > 42 ? 3 : n > 24 ? 2 : 1;
    for (let i = 0; i < n; i++) {
      const x = xAt(i).toFixed(1);
      gridSvg += `<line x1="${x}" y1="${padT}" x2="${x}" y2="${padT + plotH}" stroke="#f1f5f9" stroke-width="1"/>`;
      if (i % labelEvery === 0 || i === n - 1) {
        const lbl = escapeHtml(salesModel.days[i].shortLabel);
        const ly = padT + plotH + 12;
        gridSvg += `<text x="${x}" y="${ly}" text-anchor="end" font-size="9" fill="#334e68" transform="rotate(-40 ${x} ${ly})">${lbl}</text>`;
      }
    }

    gridSvg += `<text x="10" y="${padT + plotH / 2}" text-anchor="middle" font-size="9.5" fill="#486581" transform="rotate(-90 10 ${
      padT + plotH / 2
    })">Sale</text>`;

    let linesSvg = "";
    let dotsSvg = "";
    salesModel.series.forEach((s) => {
      const pts = s.values.map((v, i) => `${xAt(i).toFixed(1)},${yAt(v).toFixed(1)}`).join(" ");
      linesSvg += `<polyline fill="none" stroke="${s.color}" stroke-width="2" points="${pts}"/>`;
      s.values.forEach((v, i) => {
        if (n > 45 && v === 0 && i > 0 && i < n - 1) return;
        dotsSvg += `<circle cx="${xAt(i).toFixed(1)}" cy="${yAt(v).toFixed(
          1
        )}" r="3" fill="#ffffff" stroke="${s.color}" stroke-width="1.8"/>`;
      });
    });

    const colW = n <= 1 ? plotW : plotW / (n - 1);
    let hitSvg = "";
    for (let i = 0; i < n; i++) {
      const cx = xAt(i);
      const hx = Math.max(padL, cx - colW / 2);
      const hw = Math.min(padL + plotW - hx, colW);
      hitSvg += `<rect x="${hx.toFixed(1)}" y="${padT}" width="${Math.max(
        4,
        hw
      ).toFixed(1)}" height="${plotH}" fill="transparent" data-sales-day-idx="${i}" style="cursor:crosshair"/>`;
    }

    ui.salesChartWrap.innerHTML = `
      <svg class="avtra-sales-svg" viewBox="0 0 ${wrapW} ${svgH}">
        ${gridSvg}
        <rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="none" stroke="#cbd5e1" stroke-width="1"/>
        ${linesSvg}
        ${dotsSvg}
        ${hitSvg}
      </svg>
    `;

    ui.salesLegend.innerHTML = salesModel.series
      .map((s) => {
        const sum =
          state.settings.salesGroupBy === "cumulative"
            ? salesModel.totalSold
            : s.values.reduce((a, b) => a + b, 0);
        return `
          <div class="avtra-legend-item">
            <span class="avtra-legend-swatch" style="background:${s.color}"></span>
            <span><strong>${escapeHtml(s.key)}</strong> (${sum})</span>
          </div>
        `;
      })
      .join("");
  }

  function renderFinancialCard(showFin, rbdModel) {
    if (!ui.finCard) return;
    if (!showFin) {
      ui.finCard.hidden = true;
      return;
    }
    ui.finCard.hidden = false;

    const route = (rbdModel && rbdModel.routeKey) || "";
    ui.finTitle.textContent = route ? `Financial (${route})` : "Financial";
    ui.finRateNote.textContent =
      state.cbuRate && state.cbuRate.rate
        ? `CBU: ${Math.round(state.cbuRate.rate).toLocaleString("en-US")}`
        : "";

    if (!state.flightId) {
      if (!state.settings.finCardCollapsed) {
        ui.finBody.innerHTML = '<div class="avtra-sales-empty">Click flight ↻…</div>';
      }
      return;
    }

    if (state.loadingFin && !state.finRows) {
      if (!state.settings.finCardCollapsed) {
        ui.finBody.innerHTML = '<div class="avtra-sales-empty">Loading Financial…</div>';
      }
      return;
    }

    if (state.lastFinError && !state.finRows) {
      if (!state.settings.finCardCollapsed) {
        ui.finBody.innerHTML = `<div class="avtra-sales-empty">${escapeHtml(
          state.lastFinError
        )}</div>`;
      }
      return;
    }

    const fin = buildFinancialModel(
      state.finRows || [],
      route,
      rbdModel,
      state.cbuRate
    );
    state.lastFinModel = fin;

    if (state.settings.finCardCollapsed) {
      const quickUsd =
        fin.totalUsdFloor !== null ? `≈ $${fin.totalUsdFloor.toLocaleString("en-US")}` : "";
      const quickLf = fin.lfPct !== null ? ` · LF ${fin.lfPct.toFixed(1)}%` : "";
      const quickAvg =
        fin.avgUsdFloor !== null ? ` · Avg ≈ $${fin.avgUsdFloor.toLocaleString("en-US")}` : "";
      ui.finRateNote.textContent = `${quickUsd}${quickAvg}${quickLf}`;
      return;
    }

    const revMain =
      fin.totalUsdFloor !== null
        ? `≈ $${fin.totalUsdFloor.toLocaleString("en-US")}`
        : `${Math.round(fin.totalRev).toLocaleString("en-US")} ${fin.currency}`;
    const revSub =
      fin.currency === "UZS"
        ? `${Math.round(fin.totalRev).toLocaleString("en-US")} UZS`
        : fin.rate
          ? `CBU Rate ${fin.rate.toLocaleString("en-US")}`
          : "";

    const avgMain =
      fin.avgUsdFloor !== null
        ? `≈ $${fin.avgUsdFloor.toLocaleString("en-US")}`
        : fin.avgRawFloor !== null
          ? `${fin.avgRawFloor.toLocaleString("en-US")} ${fin.currency}`
          : "—";
    const infNote = fin.infants > 0 ? ` (+${fin.infants} inf)` : "";
    const avgSub =
      fin.seatsForAvg > 0
        ? `${fin.seatsForAvg} pax${infNote}${
            fin.currency === "UZS" && fin.avgRawFloor
              ? ` · ${(fin.avgRawFloor / 1000000).toFixed(2)}M`
              : ""
          }`
        : "No sold seats";

    const lfVal = fin.lfPct !== null ? Math.min(100, Math.max(0, fin.lfPct)) : 0;
    const lfTier = lfVal >= 68 ? "high" : lfVal >= 40 ? "med" : "low";
    const lfText = fin.lfPct !== null ? `${fin.lfPct.toFixed(1)}%` : "—";
    const lfSeatsText =
      fin.capacity > 0 ? `${fin.seatsForLf}/${fin.capacity}` : `${fin.seatsForLf} seats`;
    const freeSeats =
      fin.capacity > 0 ? Math.max(0, fin.capacity - fin.seatsForLf) : null;

    const mixSegmentsHtml = fin.channels
      .map(
        (c) =>
          `<div class="avtra-mix-seg" style="width:${Math.max(
            2,
            c.sharePct
          ).toFixed(1)}%;background:${c.color}"></div>`
      )
      .join("");

    const mixLabelsHtml = fin.channels
      .slice(0, 4)
      .map(
        (c) => `
          <span class="avtra-mix-ch-item">
            <span class="avtra-legend-swatch" style="background:${c.color}"></span>
            <span>${escapeHtml(c.channel)} ${Math.round(c.sharePct)}%</span>
          </span>
        `
      )
      .join("");

    const otherUsd =
      fin.otherRev > 0 && fin.rate && fin.currency === "UZS"
        ? `Fees: ≈$${Math.floor(fin.otherRev / fin.rate).toLocaleString("en-US")}`
        : "";

    ui.finBody.innerHTML = `
      <div class="avtra-fin-grid">
        <div class="avtra-fin-tile is-revenue">
          <div class="avtra-fin-lbl">Revenue (Total)</div>
          <div class="avtra-fin-main">${escapeHtml(revMain)}</div>
          <div class="avtra-fin-sub">${escapeHtml(revSub)}</div>
        </div>

        <div class="avtra-fin-tile">
          <div class="avtra-fin-lbl">Avg Ticket</div>
          <div class="avtra-fin-main">${escapeHtml(avgMain)}</div>
          <div class="avtra-fin-sub">${escapeHtml(avgSub)}</div>
        </div>

        <div class="avtra-fin-tile">
          <div class="avtra-fin-lbl">Load Factor</div>
          <div class="avtra-lf-row">
            <div class="avtra-fin-main avtra-lf-text-${lfTier}">${escapeHtml(lfText)}</div>
            <div class="avtra-lf-seats">${escapeHtml(lfSeatsText)}</div>
          </div>
          <div class="avtra-lf-track">
            <div class="avtra-lf-fill avtra-lf-${lfTier}" style="width:${lfVal.toFixed(1)}%"></div>
          </div>
          <div class="avtra-fin-sub">${
            freeSeats !== null ? `Open: ${freeSeats} seats` : ""
          }</div>
        </div>
      </div>

      <div class="avtra-fin-mix">
        <div class="avtra-mix-bar">${mixSegmentsHtml}</div>
        <div class="avtra-mix-meta">
          <div class="avtra-mix-channels">${mixLabelsHtml || "No channel data"}</div>
          ${otherUsd ? `<span>${escapeHtml(otherUsd)}</span>` : ""}
        </div>
      </div>
    `;
  }

  function buildSalesDayTooltipHtml(dayIdx) {
    const sm = state.lastSalesModel;
    if (!sm || !sm.days[dayIdx]) return "";
    const slot = sm.days[dayIdx];

    const chEntries = Object.entries(slot.byChannel).sort((a, b) => b[1] - a[1]);
    const chRows =
      chEntries.length > 0
        ? chEntries
            .map(
              ([ch, cnt]) =>
                `<tr><td>${escapeHtml(ch)}</td><td style="text-align:right"><strong>${cnt}</strong></td></tr>`
            )
            .join("")
        : '<tr><td colspan="2">No sales on this day</td></tr>';

    return `
      <div class="avtra-tip-hdr">
        <span>Booking Date: ${escapeHtml(slot.fullLabel)}</span>
        <span class="avtra-tip-sub">Daily: ${slot.total} · Cumul.: ${slot.cumulative}</span>
      </div>
      <table class="avtra-tip-table">
        <thead>
          <tr><th>Channel</th><th style="text-align:right">Seats</th></tr>
        </thead>
        <tbody>${chRows}</tbody>
      </table>
    `;
  }

  function buildFinancialTooltipHtml(finModel, customTitle) {
    const fin = finModel || state.lastFinModel;
    if (!fin || fin.totalRev <= 0) return "";
    const titleLabel = customTitle || "Financial Summary — By Channel & Type";

    const fmtUsd = (rawRev) => {
      if (fin.currency === "USD") return `$${Math.floor(rawRev).toLocaleString("en-US")}`;
      if (fin.currency === "UZS" && fin.rate) {
        return `≈ $${Math.floor(rawRev / fin.rate).toLocaleString("en-US")}`;
      }
      return "—";
    };

    const chRows = fin.channels
      .map((c) => {
        const avgCh =
          c.seats > 0 && c.usdFloor !== null
            ? `≈ $${Math.floor(c.usdFloor / c.seats).toLocaleString("en-US")}`
            : "—";
        return `
          <tr>
            <td><strong>${escapeHtml(c.channel)}</strong></td>
            <td style="text-align:right">${c.seats}${c.infants ? ` (+${c.infants} inf)` : ""}</td>
            <td style="text-align:right">${Math.round(c.rev).toLocaleString("en-US")} ${escapeHtml(fin.currency)}</td>
            <td style="text-align:right">${escapeHtml(fmtUsd(c.rev))}</td>
            <td style="text-align:right">${escapeHtml(avgCh)}</td>
            <td style="text-align:right">${c.sharePct.toFixed(1)}%</td>
          </tr>
        `;
      })
      .join("");

    return `
      <div class="avtra-tip-hdr">
        <span>${escapeHtml(titleLabel)}</span>
        <span class="avtra-tip-sub">Total: ${escapeHtml(fmtUsd(fin.totalRev))} (${Math.round(
          fin.totalRev
        ).toLocaleString("en-US")} ${escapeHtml(fin.currency)})</span>
      </div>
      <table class="avtra-tip-table">
        <thead>
          <tr>
            <th>Channel</th>
            <th style="text-align:right">Seats</th>
            <th style="text-align:right">Revenue</th>
            <th style="text-align:right">USD</th>
            <th style="text-align:right">Avg/pax</th>
            <th style="text-align:right">Share</th>
          </tr>
        </thead>
        <tbody>${chRows}</tbody>
      </table>
      <div class="avtra-tip-note">
        Ticketed: ${escapeHtml(fmtUsd(fin.confirmedRev))} · Time Limit: ${escapeHtml(
          fmtUsd(fin.timeLimitRev)
        )} · Other/Fees: ${escapeHtml(fmtUsd(fin.otherRev))}${
          state.cbuRate
            ? ` · CBU: 1$ = ${state.cbuRate.rate.toLocaleString("en-US")} UZS (${state.cbuRate.date})`
            : ""
        }
      </div>
    `;
  }

  /* ========================================================================
   * 6C. RBD DOCK & MATRIX RENDERER
   * ======================================================================== */

  const MATRIX_COLUMNS = [
    { key: "rbd", label: "RBD" },
    { key: "rank", label: "Rank" },
    { key: "status", label: "Status" },
    { key: "counts", label: "AU / OPN / BKD" },
    { key: "ow_base", label: "OW Base" },
    { key: "ow_optimal", label: "OW Optimal" },
    { key: "ow_comfort", label: "OW Comfort" },
    { key: "rt_base", label: "RT Base" },
    { key: "rt_optimal", label: "RT Optimal" },
    { key: "rt_comfort", label: "RT Comfort" },
    { key: "other", label: "Other" },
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

    if (!isRbdPricesEnabled() || !gridVisible) {
      ui.dock.hidden = true;
      if (ui.miniBtn) ui.miniBtn.hidden = true;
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
      flightParts.length > 0 ? flightParts.join(" · ") : "Waiting for flight data…";

    if (state.settings.dockCollapsed) {
      ui.dock.hidden = true;
      ui.miniBtn.hidden = false;
      const minText =
        model.cheapestOpenRbd && model.cheapestOpenRbd.minActiveFare
          ? ` · min ${model.cheapestOpenRbd.rbd} ${formatMoney(
              model.cheapestOpenRbd.minActiveFare.totalAmount,
              model.cheapestOpenRbd.minActiveFare.currencyCode
            )}`
          : "";
      ui.miniBtn.textContent = `RBD Prices: ${fltNo || model.routeKey}${minText} ▴`;
      return;
    }

    ui.miniBtn.hidden = true;
    ui.dock.hidden = false;

    ui.flightBadge.innerHTML = `${escapeHtml(flightLabel)}${
      dtd ? ` <span class="avtra-flight-dtd">${escapeHtml(dtd)}</span>` : ""
    }`;

    if (state.loadingFares && !state.faresBySeg) {
      ui.minOpenPill.className = "avtra-status-pill is-muted";
      ui.minOpenPill.textContent = "Loading fares…";
    } else if (state.lastFareError && !state.faresBySeg) {
      ui.minOpenPill.className = "avtra-status-pill is-muted";
      ui.minOpenPill.textContent = `Fares: ${state.lastFareError}`;
    } else if (model.cheapestOpenRbd && model.cheapestOpenRbd.minActiveFare) {
      const mf = model.cheapestOpenRbd.minActiveFare;
      let label = `Min OPN: ${model.cheapestOpenRbd.rbd} — ${formatMoney(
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
      ui.minOpenPill.textContent = "Click flight ↻ or $ icon";
    } else {
      ui.minOpenPill.className = "avtra-status-pill is-muted";
      ui.minOpenPill.textContent =
        model.rawFaresCount > 0 ? "No open RBDs match filter" : "No fares found";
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
      return `<th data-sort-col="${escapeHtml(c.key)}" title="Sort by ${escapeHtml(
        c.label
      )}">${escapeHtml(c.label + arrow)}</th>`;
    }).join("");

    ui.matrixHeadRow.querySelectorAll("th[data-sort-col]").forEach((th) => {
      th.addEventListener("click", () => {
        const clicked = th.getAttribute("data-sort-col");
        if (state.matrixSort.col === clicked) {
          if (state.matrixSort.dir === "asc") state.matrixSort.dir = "desc";
          else state.matrixSort = { col: "minActive", dir: "asc" };
        } else {
          state.matrixSort = { col: clicked, dir: "asc" };
        }
        scheduleRender(10);
      });
    });

    const entries = getSortedMatrixEntries(model);
    const rateNote =
      state.cbuRate && state.cbuRate.rate
        ? ` · CBU: 1$ = ${state.cbuRate.rate.toLocaleString("en-US")} UZS (${state.cbuRate.date})`
        : "";
    ui.matrixMeta.textContent = `Classes: ${entries.length} · Fares: ${model.rawFaresCount} · Taxes ${
      model.routeKey || "default"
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
            '<span class="avtra-st-badge avtra-st-na" title="Fare exists on route, but RBD is not configured on this aircraft">N/A</span>';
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

  function buildRbdTooltipHtml(rbdCode) {
    const model = state.lastModel;
    if (!model) return "";
    const entry = model.rbdMap.get(rbdCode);
    if (!entry) return "";

    const invInfo = entry.inInventory
      ? `Rank ${entry.rank} · ${entry.isOpen ? "OPEN" : "CLOSED"} · AU ${entry.au} / OPN ${entry.opn} / BKD ${entry.bkd}`
      : "Not configured in aircraft cabin";

    if (entry.allFares.length === 0) {
      return `
        <div class="avtra-tip-hdr">
          <span>RBD ${escapeHtml(entry.rbd)}</span>
          <span class="avtra-tip-sub">${escapeHtml(invInfo)}</span>
        </div>
        <div class="avtra-tip-note">${
          state.faresBySeg
            ? `No fares found for RBD ${escapeHtml(entry.rbd)} in /faredetail.`
            : "Fares not loaded yet (re-open flight or click $ / ↻)."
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
          f.agentPermitted === "Y" ? `Yes${f.agentIDs ? ` [${f.agentIDs}]` : ""}` : "—";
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
        <span>RBD ${escapeHtml(entry.rbd)} — All Fares (${entry.allFares.length})</span>
        <span class="avtra-tip-sub">${escapeHtml(invInfo)}</span>
      </div>
      <table class="avtra-tip-table">
        <thead>
          <tr>
            <th>Type</th>
            <th>FareClass</th>
            <th>Base + Taxes = Total</th>
            <th>AP</th>
            <th>Stay</th>
            <th>Rule</th>
            <th>Agent</th>
            <th>Channels</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
      <div class="avtra-tip-note">Route ${escapeHtml(model.routeKey)} · Taxes OW +$${
        model.taxes.ow
      } / RT +$${model.taxes.rt}${
        state.cbuRate ? ` · CBU Rate: ${state.cbuRate.rate.toLocaleString("en-US")} UZS` : ""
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
        () => flashBtn("Copied ✓"),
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
      cb("Copied ✓");
    } catch (_e) {
      cb("Copy failed");
    }
    ta.remove();
  }

  /* ========================================================================
   * 6D. INVENTORY SEARCH FLIGHTS TABLE — REVENUE ($) COLUMN
   * ======================================================================== */

  function ensureCbuRateLoaded() {
    if (state.cbuRate || cbuRateRequested) return;
    cbuRateRequested = true;
    sendBridgeRequest("GET_USD_RATE", null, 2500).then((resp) => {
      cbuRateRequested = false;
      if (resp && resp.ok && resp.data && resp.data.rateInfo) {
        state.cbuRate = resp.data.rateInfo;
        scheduleRender(20);
      }
    });
  }

  function isExcludedFromSearchTable(el) {
    if (!el) return true;
    if (el.id === GRID_ID || el.id === LEG_VIEW_GRID_ID) return true;
    return !!el.closest(
      `#${GBOX_ID}, #gbox_tblLegAllocations, #gview_tblLegAllocations, #IAL_DivLegAllocations, #IAL_DivCabinRBDAllocations, #IAL_DivCabinRBDNestingGrid, #IAL_DivHistory, .ui-dialog, .modal, #avtra-rbd-dock, #avtra-analytics-row`
    );
  }

  function isSearchHeaderRow(tr) {
    if (!tr) return false;
    const txt = (tr.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
    return (
      txt.includes("load factor") &&
      (txt.includes("authorised") || txt.includes("cabin class") || txt.includes("pfs status"))
    );
  }

  function findSearchFlightsGrid() {
    // Never match anything while inside View (#gbox_tblrbdAllocations visible)
    const detailGbox = document.getElementById(GBOX_ID);
    if (detailGbox && isElementVisible(detailGbox)) {
      return null;
    }

    const tables = document.querySelectorAll("table");
    for (let i = 0; i < tables.length; i++) {
      const t = tables[i];
      if (isExcludedFromSearchTable(t) || !isElementVisible(t)) continue;

      // Check header rows in this table (either thead tr or top tr with th)
      const candidateHdrRows = t.tHead
        ? Array.from(t.tHead.rows)
        : t.rows && t.rows.length > 0
          ? [t.rows[0]]
          : [];
      const labelRow = candidateHdrRows.find(isSearchHeaderRow);
      if (!labelRow) continue;

      // Case A: Single HTML <table> containing both header and flight rows
      const ownBodyRows = Array.from(t.querySelectorAll("tbody tr")).filter(
        (tr) =>
          tr !== labelRow &&
          !tr.classList.contains("jqgfirstrow") &&
          tr.querySelectorAll("td").length >= 4
      );
      if (ownBodyRows.length > 0) {
        return {
          htable: t,
          btable: t,
          labelRow,
          headerRows: candidateHdrRows,
          dataRows: ownBodyRows,
          isSplitGrid: false,
        };
      }

      // Case B: Split header/body table (jqGrid / DataTables / Kendo)
      const wrapper =
        t.closest(".ui-jqgrid-view, .dataTables_wrapper, .k-grid") ||
        (t.parentElement && t.parentElement.parentElement);
      if (wrapper) {
        const innerTables = wrapper.querySelectorAll("table");
        for (let j = 0; j < innerTables.length; j++) {
          const bt = innerTables[j];
          if (bt === t || isExcludedFromSearchTable(bt)) continue;
          const bodyRows = Array.from(bt.querySelectorAll("tbody tr")).filter(
            (tr) =>
              !tr.classList.contains("jqgfirstrow") && tr.querySelectorAll("td").length >= 4
          );
          if (bodyRows.length > 0) {
            return {
              htable: t,
              btable: bt,
              labelRow,
              headerRows: candidateHdrRows,
              dataRows: bodyRows,
              isSplitGrid: true,
            };
          }
        }
      }
    }

    return null;
  }

  function parseFlightCellMeta(tr) {
    const cells = tr.cells;
    let blob = "";
    for (let i = 0; i < Math.min(cells.length, 4); i++) {
      const td = cells[i];
      if (td.classList.contains("avtra-search-rev-td")) continue;
      if (window.getComputedStyle(td).display === "none") continue;
      const txt = (td.textContent || "").trim();
      if (txt.includes("/")) {
        blob = txt;
        break;
      }
    }
    if (!blob && cells.length > 0) blob = (cells[0].textContent || "").trim();
    const norm = blob.replace(/\s+/g, " ").trim();

    const fltMatch = /([A-Z0-9]{2,8})\s*\/\s*([A-Z]{3})\s*-\s*([A-Z]{3})/i.exec(norm);
    const depMatch = /([A-Za-z]{3},\s*\d{1,2}\s+[A-Za-z]{3}\s+\d{1,2}:\d{2})/.exec(norm);

    return {
      sig: `${tr.id || ""}|${norm.slice(0, 80)}`,
      designator: fltMatch ? fltMatch[1].toUpperCase() : "",
      route: fltMatch ? `${fltMatch[2].toUpperCase()}-${fltMatch[3].toUpperCase()}` : "",
      depText: depMatch ? normalizeSearchKeyPart(depMatch[1]) : "",
    };
  }

  function resolveSearchRowFlightId(table, tr, rowIdx) {
    const meta = parseFlightCellMeta(tr);
    const cachedFid = tr.getAttribute("data-avtra-search-fid");
    const cachedSig = tr.getAttribute("data-avtra-row-sig");
    if (cachedFid && cachedSig === meta.sig) {
      return { fid: cachedFid, meta };
    }

    let fid = "";

    // 1. Explicit DOM data attributes or hidden jqGrid flightID cell
    const attrCarrier = tr.hasAttribute("data-flightid") || tr.hasAttribute("data-flight-id")
      ? tr
      : tr.querySelector("[data-flightid], [data-flight-id], [flightid]");
    if (attrCarrier) {
      const v =
        attrCarrier.getAttribute("data-flightid") ||
        attrCarrier.getAttribute("data-flight-id") ||
        attrCarrier.getAttribute("flightid") ||
        "";
      if (/^\d+$/.test(v.trim())) fid = v.trim();
    }

    if (!fid) {
      const idCells = tr.querySelectorAll(
        'td[aria-describedby$="_flightID"], td[aria-describedby$="_flightId"], td[aria-describedby$="_fltId"]'
      );
      for (let i = 0; i < idCells.length; i++) {
        const v = (idCells[i].textContent || "").trim();
        if (/^\d+$/.test(v)) {
          fid = v;
          break;
        }
      }
    }

    if (!fid) {
      const clickEl = tr.querySelector("a, [onclick]");
      if (clickEl) {
        const raw = `${clickEl.getAttribute("onclick") || ""} ${clickEl.getAttribute("href") || ""}`;
        const m = /(?:flightID|flightId|\()\s*['"=:\s]*(\d{4,})/i.exec(raw);
        if (m) fid = m[1];
        else if (clickEl.id && /^\d{4,}$/.test(clickEl.id.trim())) {
          fid = clickEl.id.trim();
        }
      }
    }

    // 2. jQuery / jqGrid rowData in MAIN world
    if (!fid) {
      const jq = window.jQuery || window.$;
      if (typeof jq === "function") {
        try {
          if (tr.id && jq.fn && jq.fn.jqGrid) {
            const rd = jq(table).jqGrid("getRowData", tr.id);
            const cand = rd && (rd.flightID || rd.flightId || rd.fltID);
            if (cand && /^\d+$/.test(String(cand).trim())) {
              fid = String(cand).trim();
            }
          }
          if (!fid) {
            const d = jq(tr).data();
            const cand = d && (d.flightID || d.flightId);
            if (cand && /^\d+$/.test(String(cand).trim())) fid = String(cand).trim();
          }
        } catch (_e) {
          // ignore
        }
      }
    }

    // 3. Row id itself if known flightID or >= 4-digit ID (excludes 1..20 row indices)
    if (!fid && tr.id) {
      const cleanId = tr.id.trim();
      if (
        /^\d+$/.test(cleanId) &&
        (state.searchFlightsById.has(cleanId) || cleanId.length >= 4)
      ) {
        fid = cleanId;
      }
    }

    // 4. Exact match from intercepted getAllocLegData payload
    if (!fid && meta.designator && meta.route && meta.depText) {
      const key = `${meta.designator}|${meta.route}|${meta.depText}`;
      if (state.searchFlightsByKey.has(key)) {
        fid = state.searchFlightsByKey.get(key);
      }
    }

    // 5. Ordered fallback against latest expanded getAllocLegData rows
    if (!fid && rowIdx < state.lastSearchExpandedRows.length) {
      const slot = state.lastSearchExpandedRows[rowIdx];
      if (slot && (!meta.designator || slot.designator === meta.designator)) {
        fid = slot.flightID;
      }
    }

    if (fid) {
      tr.setAttribute("data-avtra-search-fid", fid);
      tr.setAttribute("data-avtra-row-sig", meta.sig);
      if (meta.route) tr.setAttribute("data-avtra-search-route", meta.route);
      if (meta.designator) tr.setAttribute("data-avtra-search-flt", meta.designator);
    }

    return { fid, meta };
  }

  function pumpSearchFinQueue() {
    if (!origFetch || !isSearchRevenueEnabled()) return;
    while (activeSearchFinCount < MAX_SEARCH_FIN_CONCURRENCY && searchFinQueue.length > 0) {
      const item = searchFinQueue.shift();
      if (!item) break;
      const { fid, force } = item;
      searchFinQueuedSet.delete(fid);

      if (!force) {
        const cached = financialCache.get(fid);
        if (cached && Date.now() - cached.ts < SEARCH_FIN_TTL_MS) continue;
        if (inFlightFinRequests.has(fid)) continue;
      }

      activeSearchFinCount++;
      const url = buildFinancialUrl();
      const bodyParams = new URLSearchParams();
      bodyParams.set("flightID", fid);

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
          pushRecentRequest("search-rev", "POST", url, "FIN", res.status, { flightID: fid });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.json();
        })
        .then((json) => {
          if (!json || json.success === false || !Array.isArray(json.result)) {
            throw new Error((json && json.message) || "Invalid response");
          }
          handleFinancialPayload(json, { flightID: fid });
          return json.result;
        })
        .catch((err) => {
          state.searchFinErrors.set(fid, (err && err.message) || "Error");
          scheduleRender(30);
          return null;
        })
        .finally(() => {
          if (inFlightFinRequests.get(fid) === reqPromise) {
            inFlightFinRequests.delete(fid);
          }
          activeSearchFinCount = Math.max(0, activeSearchFinCount - 1);
          pumpSearchFinQueue();
        });

      inFlightFinRequests.set(fid, reqPromise);
    }
  }

  function enqueueSearchRevenueFetch(fid, force) {
    if (!fid) return;
    ensureCbuRateLoaded();
    if (force) {
      state.searchFinErrors.delete(fid);
      financialCache.delete(fid);
    } else {
      const cached = financialCache.get(fid);
      if (cached && Date.now() - cached.ts < SEARCH_FIN_TTL_MS) return;
      if (state.searchFinErrors.has(fid)) return;
      if (inFlightFinRequests.has(fid) || searchFinQueuedSet.has(fid)) return;
    }
    searchFinQueuedSet.add(fid);
    searchFinQueue.push({ fid, force: !!force });
    pumpSearchFinQueue();
  }

  function removeSearchRevenueColumn(scopeEl) {
    const scope = scopeEl || document;
    scope
      .querySelectorAll(".avtra-search-rev-th, .avtra-search-rev-firsttd, .avtra-search-rev-td")
      .forEach((el) => el.remove());
    scope.querySelectorAll("[data-avtra-orig-sw]").forEach((el) => {
      const orig = el.getAttribute("data-avtra-orig-sw");
      if (orig) el.style.width = orig;
      else el.style.removeProperty("width");
      el.removeAttribute("data-avtra-orig-sw");
      el.removeAttribute("data-avtra-orig-px");
    });
    scope.querySelectorAll("[data-avtra-search-rev], [data-avtra-search-rev-split]").forEach((el) => {
      el.removeAttribute("data-avtra-search-rev");
      el.removeAttribute("data-avtra-search-rev-split");
    });
  }

  // Fits all native columns + Revenue ($) strictly inside 100% width so no horizontal scroll hides Revenue ($)
  function fitSearchTableWidths(htable, btable, labelRow, revTh, isSplitGrid) {
    const nativeThs = Array.from(labelRow.children).filter(
      (el) => el.tagName === "TH" && !el.classList.contains("avtra-search-rev-th")
    );
    if (nativeThs.length === 0) return;

    // Capture original native widths once before scaling
    let totalNativePx = 0;
    nativeThs.forEach((th) => {
      if (!th.hasAttribute("data-avtra-orig-px")) {
        th.setAttribute("data-avtra-orig-sw", th.style.width || "");
        const measured = Math.max(36, Math.round(th.getBoundingClientRect().width) || 90);
        th.setAttribute("data-avtra-orig-px", String(measured));
      }
      totalNativePx += Number(th.getAttribute("data-avtra-orig-px")) || 90;
    });

    if (totalNativePx <= 0) return;

    // Reserve ~6.5% (capped 94-112px equivalent on standard screens) for Revenue ($)
    const parentW =
      (btable.parentElement && btable.parentElement.clientWidth) || window.innerWidth || 1366;
    const revPct = Math.min(9.5, Math.max(5.8, (104 / Math.max(800, parentW)) * 100));
    const nativeBudgetPct = 100 - revPct;

    const firstRow = isSplitGrid ? btable.querySelector("tbody tr.jqgfirstrow") : null;
    const colEls = Array.from(htable.querySelectorAll("colgroup col"));

    nativeThs.forEach((th, idx) => {
      const origPx = Number(th.getAttribute("data-avtra-orig-px")) || 90;
      const pctStr = `${((origPx / totalNativePx) * nativeBudgetPct).toFixed(3)}%`;
      th.style.width = pctStr;
      if (firstRow && firstRow.cells[idx]) {
        const ftd = firstRow.cells[idx];
        if (!ftd.hasAttribute("data-avtra-orig-sw")) {
          ftd.setAttribute("data-avtra-orig-sw", ftd.style.width || "");
        }
        ftd.style.width = pctStr;
      }
      if (colEls[idx]) {
        if (!colEls[idx].hasAttribute("data-avtra-orig-sw")) {
          colEls[idx].setAttribute("data-avtra-orig-sw", colEls[idx].style.width || "");
        }
        colEls[idx].style.width = pctStr;
      }
    });

    const revPctStr = `${revPct.toFixed(3)}%`;
    if (revTh) revTh.style.width = revPctStr;
    if (firstRow) {
      const revFirstTd = firstRow.querySelector("td.avtra-search-rev-firsttd");
      if (revFirstTd) revFirstTd.style.width = revPctStr;
    }

    // Remove any fixed pixel width on table elements so CSS width: 100% takes full effect
    [htable, btable].forEach((tbl) => {
      if (!tbl.hasAttribute("data-avtra-orig-sw")) {
        tbl.setAttribute("data-avtra-orig-sw", tbl.style.width || "");
      }
      tbl.setAttribute("data-avtra-search-rev", "1");
    });
  }

  function formatSearchRevenueCellHtml(fid, routeKey) {
    if (!fid) {
      return '<span class="avtra-srev-loading" title="Waiting for flight ID">—</span>';
    }
    const cached = financialCache.get(fid);
    if (cached && Array.isArray(cached.rows)) {
      const fin = buildFinancialModel(cached.rows, routeKey, null, state.cbuRate);
      if (fin.totalUsdFloor !== null) {
        if (fin.totalUsdFloor <= 0) {
          return '<span class="avtra-srev-zero">$0</span>';
        }
        const usdStr = `$${fin.totalUsdFloor.toLocaleString("en-US")}`;
        let subStr = "";
        if (fin.seatsForAvg > 0 && fin.avgUsdFloor !== null) {
          subStr = `${fin.seatsForAvg} pax · ~$${fin.avgUsdFloor.toLocaleString("en-US")}`;
        } else if (fin.otherRev > 0) {
          subStr = "fees/other";
        }
        return `<div class="avtra-srev-wrap"><span class="avtra-srev-pill">≈ ${escapeHtml(
          usdStr
        )}</span>${subStr ? `<span class="avtra-srev-sub">${escapeHtml(subStr)}</span>` : ""}</div>`;
      }
      if (fin.totalRev > 0) {
        const mUzs = `${(fin.totalRev / 1e6).toFixed(1)}M UZS`;
        return `<div class="avtra-srev-wrap"><span class="avtra-srev-pill">${escapeHtml(
          mUzs
        )}</span></div>`;
      }
      return '<span class="avtra-srev-zero">$0</span>';
    }

    if (state.searchFinErrors.has(fid)) {
      return '<span class="avtra-srev-err" title="Click to retry">↻ retry</span>';
    }
    return '<span class="avtra-srev-loading">···</span>';
  }

  function renderSearchRevenueColumn() {
    // Always ensure View's Segment/Leg table (#tblLegAllocations) NEVER has Search Revenue cells
    const legViewBox =
      document.getElementById("IAL_DivLegAllocations") ||
      document.getElementById("gview_tblLegAllocations");
    if (legViewBox && legViewBox.querySelector(".avtra-search-rev-th, .avtra-search-rev-td")) {
      removeSearchRevenueColumn(legViewBox);
    }

    if (!isSearchRevenueEnabled()) {
      removeSearchRevenueColumn(document);
      return;
    }

    const found = findSearchFlightsGrid();
    if (!found) return;

    const { htable, btable, labelRow, headerRows, dataRows, isSplitGrid } = found;
    if (dataRows.length === 0) return;

    ensureTooltipMounted();
    ensureCbuRateLoaded();

    // 1. Header <th> right after Load Factor
    let mainRevTh = null;
    headerRows.forEach((tr) => {
      let th = tr.querySelector("th.avtra-search-rev-th");
      if (!th) {
        th = document.createElement("th");
        th.setAttribute("role", "columnheader");
        const refTh = tr.querySelector("th:last-of-type");
        const baseCls = refTh ? refTh.className.replace(/\bavtra-\S+/g, "").trim() : "";
        th.className = `${baseCls} avtra-search-rev-th`.trim();
        if (tr === labelRow) {
          th.id = `${btable.id || "searchFlights"}_avtraRevenue`;
          th.title = "Flight revenue in USD at CBU rate (click cell to refresh)";
          th.innerHTML = isSplitGrid
            ? '<div class="ui-jqgrid-sortable">Revenue ($)</div>'
            : "Revenue ($)";
        }
        tr.appendChild(th);
      }
      if (tr === labelRow) mainRevTh = th;
    });

    // 2. Hidden jqGrid column-width sizing cell in tr.jqgfirstrow (if split jqGrid)
    if (isSplitGrid) {
      const firstRow = btable.querySelector("tbody tr.jqgfirstrow");
      if (firstRow) {
        let firstTd = firstRow.querySelector("td.avtra-search-rev-firsttd");
        if (!firstTd) {
          firstTd = document.createElement("td");
          firstTd.setAttribute("role", "gridcell");
          firstTd.className = "avtra-search-rev-firsttd";
          firstTd.style.height = "0px";
          firstRow.appendChild(firstTd);
        }
      }
    }

    // Fit all columns (native + Revenue) cleanly inside 100% viewport width without horizontal scrollbar
    fitSearchTableWidths(htable, btable, labelRow, mainRevTh, isSplitGrid);

    // 3. Data cells for each flight row (matching Load Factor rowspan for multi-cabin flights like C+Y)
    const colDesc = `${btable.id || "searchFlights"}_avtraRevenue`;
    let skipRowspan = 0;
    let logicalFlightIdx = 0;

    dataRows.forEach((tr) => {
      if (skipRowspan > 0) {
        const extraTd = tr.querySelector("td.avtra-search-rev-td");
        if (extraTd) extraTd.remove();
        skipRowspan--;
        return;
      }

      const nativeTds = Array.from(tr.cells).filter(
        (c) => !c.classList.contains("avtra-search-rev-td")
      );
      const lastNativeTd = nativeTds[nativeTds.length - 1];
      const span = Math.max(1, Number(lastNativeTd && lastNativeTd.rowSpan) || 1);
      if (span > 1) skipRowspan = span - 1;

      const { fid, meta } = resolveSearchRowFlightId(btable, tr, logicalFlightIdx);
      logicalFlightIdx += span;

      let td = tr.querySelector("td.avtra-search-rev-td");
      if (!td) {
        td = document.createElement("td");
        td.setAttribute("role", "gridcell");
        td.setAttribute("aria-describedby", colDesc);
        td.className = "avtra-search-rev-td";
        td.addEventListener("click", (ev) => {
          ev.stopPropagation();
          ev.preventDefault();
          const rowFid = td.getAttribute("data-avtra-fid");
          if (rowFid) {
            enqueueSearchRevenueFetch(rowFid, true);
            scheduleRender(20);
          }
        });
        td.addEventListener("dblclick", (ev) => {
          ev.stopPropagation();
        });
        tr.appendChild(td);
      } else if (tr.lastElementChild !== td) {
        tr.appendChild(td);
      }

      if (td.rowSpan !== span) {
        td.rowSpan = span;
      }

      if (fid) {
        td.setAttribute("data-avtra-fid", fid);
        if (meta.route) td.setAttribute("data-avtra-route", meta.route);
        if (meta.designator) td.setAttribute("data-avtra-flt", meta.designator);
        enqueueSearchRevenueFetch(fid, false);
      } else {
        td.removeAttribute("data-avtra-fid");
      }

      const nextHtml = formatSearchRevenueCellHtml(fid, meta.route);
      if (td.getAttribute("data-avtra-rendered") !== nextHtml) {
        td.innerHTML = nextHtml;
        td.setAttribute("data-avtra-rendered", nextHtml);
      }
    });
  }

  /* ========================================================================
   * 7. RENDER LOOP, OBSERVERS & DIAGNOSTICS
   * ======================================================================== */

  let lastGridVisible = false;

  function renderAll() {
    if (!document.body) return;
    syncRootClasses();
    renderSearchRevenueColumn();

    const table = document.getElementById(GRID_ID);
    const gbox = document.getElementById(GBOX_ID);
    lastGridVisible = !!(table && gbox && isElementVisible(gbox));

    if (!table) {
      if (ui.dock) ui.dock.hidden = true;
      if (ui.analyticsRow) ui.analyticsRow.hidden = true;
      if (ui.bottomSpacer) ui.bottomSpacer.hidden = true;
      if (ui.miniBtn) ui.miniBtn.hidden = true;
      hideTooltip();
      restoreOriginalGridHeights();
      return;
    }

    tryRecoverStateFromPage();
    ensureUiMounted();

    const model = buildSegmentModel(table);
    state.lastModel = model;

    renderInlineGridPrices(table, model);
    renderDockAndMatrix(table, model);
    renderAnalyticsRow(table, model);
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
    return !!el.closest(
      "#avtra-rbd-dock, #avtra-analytics-row, #avtra-bottom-spacer, #avtra-rbd-mini-btn, #avtra-rbd-tooltip, .avtra-search-rev-th, .avtra-search-rev-td, .avtra-search-rev-firsttd"
    );
  }

  function isAllOwnNodes(nodeList) {
    for (let i = 0; i < nodeList.length; i++) {
      if (!isOwnElement(nodeList[i])) return false;
    }
    return true;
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
        const m = mutations[i];
        if (isOwnElement(m.target) || isPopupOrOverlayNode(m.target)) continue;
        if (m.type === "childList") {
          const totalDelta = m.addedNodes.length + m.removedNodes.length;
          if (totalDelta > 0) {
            let allIgnored = true;
            for (let j = 0; j < m.addedNodes.length; j++) {
              if (!isOwnElement(m.addedNodes[j]) && !isPopupOrOverlayNode(m.addedNodes[j])) {
                allIgnored = false;
                break;
              }
            }
            if (allIgnored) {
              for (let j = 0; j < m.removedNodes.length; j++) {
                if (!isOwnElement(m.removedNodes[j]) && !isPopupOrOverlayNode(m.removedNodes[j])) {
                  allIgnored = false;
                  break;
                }
              }
            }
            if (allIgnored) continue;
          }
          relevant = true;
          break;
        }
        if (m.type === "attributes") {
          // Detect show/hide transitions ONLY on View/Search containers (e.g. clicking Back or Search breadcrumb)
          const gbox = document.getElementById(GBOX_ID);
          const nowVisible = !!(gbox && isElementVisible(gbox));
          if (nowVisible !== lastGridVisible) {
            lastGridVisible = nowVisible;
            relevant = true;
            break;
          }
        }
      }
      if (relevant) scheduleRender(90);
    });
    mo.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["style", "class"],
    });

    // Window resize only (no ResizeObserver on documentElement — eliminates scrollbar/height oscillation!)
    window.addEventListener(
      "resize",
      () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
          syncRootClasses();
          recalcAdaptiveLayout();
          if (isSalesGraphEnabled() && !state.settings.salesGraphCollapsed) {
            scheduleRender(80);
          }
        }, 80);
      },
      { passive: true }
    );

    document.addEventListener(
      "change",
      (e) => {
        const t = e.target && e.target.nodeType === 1 ? e.target : null;
        if (t && !isOwnElement(t) && !isPopupOrOverlayNode(t) && t.closest(`#${GRID_ID}`)) {
          scheduleRender(25);
        }
      },
      true
    );

    document.addEventListener(
      "click",
      (e) => {
        const t = e.target && e.target.nodeType === 1 ? e.target : null;
        if (!t || isOwnElement(t) || isPopupOrOverlayNode(t)) return;
        // Only trigger layout recalc on actual tab/view navigation (NOT on $ popup, Edit, or row clicks!)
        const isTabSwitch = !!t.closest(".ui-tabs-nav, .nav-tabs, li[role='tab']");
        const btnOrLink = t.closest("a, button, .action");
        const txt = btnOrLink ? (btnOrLink.textContent || "").trim().toLowerCase() : "";
        const isViewNav = txt === "back" || txt === "search" || txt === "inventory allocation";
        if (isTabSwitch || isViewNav) {
          scheduleRender(60);
          setTimeout(recalcAdaptiveLayout, 220);
        }
      },
      true
    );

    document.addEventListener("mouseover", (e) => {
      if (!ui.tooltip) return;
      const t = e.target && e.target.nodeType === 1 ? e.target : null;
      if (!t) return;

      // 1. Hover on Sales Graph day column
      if (isSalesGraphEnabled()) {
        const dayHit = t.closest("[data-sales-day-idx]");
        if (dayHit) {
          const idx = Number(dayHit.getAttribute("data-sales-day-idx"));
          const html = buildSalesDayTooltipHtml(idx);
          if (html) {
            ui.tooltip.innerHTML = html;
            ui.tooltip.hidden = false;
            positionTooltip(e.clientX, e.clientY);
            return;
          }
        }
      }

      // 2. Hover on Financial Card body
      if (isInvFinancialEnabled() && !t.closest("button")) {
        const finHit = t.closest("#avtra-fin-card .avtra-fin-body");
        if (finHit) {
          const html = buildFinancialTooltipHtml();
          if (html) {
            ui.tooltip.innerHTML = html;
            ui.tooltip.hidden = false;
            positionTooltip(e.clientX, e.clientY);
            return;
          }
        }
      }

      // 2B. Hover on Search flights Revenue ($) cell
      if (isSearchRevenueEnabled()) {
        const searchRevCell = t.closest("td.avtra-search-rev-td[data-avtra-fid]");
        if (searchRevCell) {
          const rowFid = searchRevCell.getAttribute("data-avtra-fid");
          const rowRoute = searchRevCell.getAttribute("data-avtra-route") || "";
          const rowFlt = searchRevCell.getAttribute("data-avtra-flt") || "";
          const cached = rowFid ? financialCache.get(rowFid) : null;
          if (cached && Array.isArray(cached.rows)) {
            const finModel = buildFinancialModel(cached.rows, rowRoute, null, state.cbuRate);
            const title = [rowFlt, rowRoute].filter(Boolean).join(" · ") || `Flight #${rowFid}`;
            const html = buildFinancialTooltipHtml(finModel, `${title} — Financial Summary`);
            if (html) {
              ui.tooltip.innerHTML = html;
              ui.tooltip.hidden = false;
              positionTooltip(e.clientX, e.clientY);
              return;
            }
          }
        }
      }

      // 3. Hover on RBD price cell or Matrix row
      if (isRbdPricesEnabled()) {
        const carrier = t.closest(
          "#tblrbdAllocations td[data-avtra-rbd], #avtra-rbd-dock tbody tr[data-avtra-rbd]"
        );
        if (carrier) {
          const rbd = carrier.getAttribute("data-avtra-rbd");
          const html = rbd ? buildRbdTooltipHtml(rbd) : "";
          if (html) {
            ui.tooltip.innerHTML = html;
            ui.tooltip.hidden = false;
            positionTooltip(e.clientX, e.clientY);
            return;
          }
        }
      }

      hideTooltip();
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
        modules: {
          enableInventoryLayout: isLayoutEnabled(),
          enableSearchRevenue: isSearchRevenueEnabled(),
          enableRbdPrices: isRbdPricesEnabled(),
          enableSalesGraph: isSalesGraphEnabled(),
          enableInvFinancial: isInvFinancialEnabled(),
        },
        searchFlightsTracked: state.searchFlightsById.size,
        financialCachedFlights: financialCache.size,
        gridFound: !!table,
        gridVisible: !!(gbox && isElementVisible(gbox)),
        bdivHeightPx: bdiv ? Math.round(bdiv.getBoundingClientRect().height) : null,
        detectedPriceColumn: state.detectedCol,
        detectedPriceColumnReason: state.detectedColReason,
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
        salesGraphSoldTotal: state.lastSalesModel ? state.lastSalesModel.totalSold : 0,
        financialUsdTotal: state.lastFinModel ? state.lastFinModel.totalUsdFloor : null,
        financialAvgTicketUsd: state.lastFinModel ? state.lastFinModel.avgUsdFloor : null,
        cbuRate: state.cbuRate,
        lastFareError: state.lastFareError,
        lastSalesError: state.lastSalesError,
        lastFinError: state.lastFinError,
        recentRequests: state.recentRequests,
      };
    },
    print() {
      const s = this.status;
      console.table({
        href: s.href,
        bridgeReady: s.bridgeReady,
        layoutModule: s.modules.enableInventoryLayout,
        layoutProfile: state.settings.layoutProfile || "auto",
        activeScreenMode: isCompactLaptopViewport() ? "laptop" : "pc",
        searchRevenueModule: s.modules.enableSearchRevenue,
        rbdPricesModule: s.modules.enableRbdPrices,
        salesGraphModule: s.modules.enableSalesGraph,
        financialModule: s.modules.enableInvFinancial,
        searchFlightsTracked: s.searchFlightsTracked,
        financialCachedFlights: s.financialCachedFlights,
        bdivHeightPx: s.bdivHeightPx,
        flightID: s.flightID,
        flightDesignator: s.flightDesignator,
        totalFaresLoaded: s.totalFaresLoaded,
        salesGraphSold: s.salesGraphSoldTotal,
        financialUsd: s.financialUsdTotal,
        avgTicketUsd: s.financialAvgTicketUsd,
        cbuRate: s.cbuRate ? `${s.cbuRate.rate} (${s.cbuRate.date})` : "null",
      });
      if (s.recentRequests.length > 0) console.table(s.recentRequests);
      return s;
    },
    refreshFares() {
      tryRecoverStateFromPage();
      return fetchFareDetailFallback(state.flightId, state.airlineId || "26", true);
    },
    refreshSales() {
      tryRecoverStateFromPage();
      return ensureSalesGraphLoaded(state.flightId, true);
    },
    refreshFinancial() {
      tryRecoverStateFromPage();
      return ensureFinancialLoaded(state.flightId, true);
    },
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initDom);
  } else {
    initDom();
  }
})();
