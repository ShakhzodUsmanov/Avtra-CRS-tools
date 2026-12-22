(() => {
  if (window.__avtraInventoryBridgeLoaded) return;
  window.__avtraInventoryBridgeLoaded = true;

  const BRIDGE_NS = "AVTRA_CRS_RBD_BRIDGE_V1";
  const SETTINGS_KEY = "avtraRbdSettings";
  const RATE_CACHE_KEY = "usdRateCache";

  function isContextValid() {
    try {
      return !!(typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id);
    } catch (_e) {
      return false;
    }
  }

  function postToMain(payload) {
    window.postMessage(
      {
        __avtraNs: BRIDGE_NS,
        dir: "ISO_TO_MAIN",
        ...payload,
      },
      window.location.origin
    );
  }

  function fetchUsdRateFromBg() {
    return new Promise((resolve) => {
      if (!isContextValid()) {
        resolve(null);
        return;
      }
      try {
        chrome.runtime.sendMessage({ type: "GET_USD_RATE" }, (resp) => {
          if (!isContextValid() || chrome.runtime.lastError || !resp || !resp.ok) {
            resolve(null);
            return;
          }
          resolve(resp.rateInfo || null);
        });
      } catch (_err) {
        resolve(null);
      }
    });
  }

  async function readFullState(forceBgRate) {
    if (!isContextValid()) return { settings: null, rateInfo: null };
    const stored = await chrome.storage.local.get([SETTINGS_KEY, RATE_CACHE_KEY]);
    let rateInfo = stored[RATE_CACHE_KEY] || null;
    if (forceBgRate || !rateInfo) {
      const fresh = await fetchUsdRateFromBg();
      if (fresh) rateInfo = fresh;
    } else {
      fetchUsdRateFromBg();
    }
    return {
      settings: stored[SETTINGS_KEY] || null,
      rateInfo,
    };
  }

  async function applySettingsPatch(patchPayload) {
    if (!isContextValid()) return {};
    const stored = await chrome.storage.local.get(SETTINGS_KEY);
    const current =
      stored && stored[SETTINGS_KEY] && typeof stored[SETTINGS_KEY] === "object"
        ? stored[SETTINGS_KEY]
        : {};
    const next = { ...current };

    if (patchPayload && patchPayload.fields && typeof patchPayload.fields === "object") {
      Object.assign(next, patchPayload.fields);
    }

    if (patchPayload && patchPayload.defaultTaxes && typeof patchPayload.defaultTaxes === "object") {
      next.defaultTaxes = {
        ow: Number(patchPayload.defaultTaxes.ow) || 0,
        rt: Number(patchPayload.defaultTaxes.rt) || 0,
      };
    }

    if (patchPayload && patchPayload.routeTax && patchPayload.routeTax.route) {
      const route = String(patchPayload.routeTax.route).toUpperCase().trim();
      const routeTaxes =
        next.routeTaxes && typeof next.routeTaxes === "object" ? { ...next.routeTaxes } : {};
      if (patchPayload.routeTax.remove) {
        delete routeTaxes[route];
      } else {
        routeTaxes[route] = {
          ow: Number(patchPayload.routeTax.ow) || 0,
          rt: Number(patchPayload.routeTax.rt) || 0,
        };
      }
      next.routeTaxes = routeTaxes;
    }

    await chrome.storage.local.set({ [SETTINGS_KEY]: next });
    return next;
  }

  window.addEventListener("message", async (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.__avtraNs !== BRIDGE_NS || msg.dir !== "MAIN_TO_ISO") return;
    if (!isContextValid()) return;

    const reqId = msg.reqId || null;
    try {
      if (msg.action === "LOAD_STATE") {
        const state = await readFullState(false);
        postToMain({ reqId, action: "LOAD_STATE_RES", ok: true, data: state });
      } else if (msg.action === "PATCH_SETTINGS") {
        const saved = await applySettingsPatch(msg.payload || {});
        postToMain({ reqId, action: "PATCH_SETTINGS_RES", ok: true, data: { settings: saved } });
      } else if (msg.action === "GET_USD_RATE") {
        const rateInfo = await fetchUsdRateFromBg();
        postToMain({ reqId, action: "GET_USD_RATE_RES", ok: true, data: { rateInfo } });
      }
    } catch (err) {
      if (!isContextValid()) return;
      postToMain({
        reqId,
        action: "ERROR",
        ok: false,
        error: err && err.message ? err.message : "Bridge error",
      });
    }
  });

  if (isContextValid()) {
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (!isContextValid() || area !== "local") return;
        const update = {};
        let hasRelevant = false;
        if (changes[SETTINGS_KEY]) {
          update.settings = changes[SETTINGS_KEY].newValue || {};
          hasRelevant = true;
        }
        if (changes[RATE_CACHE_KEY]) {
          update.rateInfo = changes[RATE_CACHE_KEY].newValue || null;
          hasRelevant = true;
        }
        if (hasRelevant) {
          postToMain({ action: "STORAGE_CHANGED", ok: true, data: update });
        }
      });
    } catch (_e) {
      // ignore invalidated context
    }
  }
})();
