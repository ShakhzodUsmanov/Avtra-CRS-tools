(() => {
  const SETTINGS_KEY = "avtraRbdSettings";
  const RATE_KEY = "usdRateCache";

  const elRateValue = document.getElementById("rateValue");
  const elRateMeta = document.getElementById("rateMeta");
  const btnRefreshRate = document.getElementById("btnRefreshRate");
  const chkRevenueUsd = document.getElementById("chkRevenueUsd");
  const chkInvLayout = document.getElementById("chkInvLayout");
  const profileBtns = Array.from(document.querySelectorAll("[data-profile]"));
  const chkSearchRevenue = document.getElementById("chkSearchRevenue");
  const chkRbdPrices = document.getElementById("chkRbdPrices");
  const chkSalesGraph = document.getElementById("chkSalesGraph");
  const chkInvFinancial = document.getElementById("chkInvFinancial");
  const inpDefOw = document.getElementById("inpDefOw");
  const inpDefRt = document.getElementById("inpDefRt");
  const btnSaveDefaults = document.getElementById("btnSaveDefaults");
  const btnClearRoutes = document.getElementById("btnClearRoutes");
  const elRoutesList = document.getElementById("routesList");
  const elToast = document.getElementById("statusToast");

  let toastTimer = null;

  function showToast(text) {
    elToast.textContent = text;
    elToast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      elToast.hidden = true;
    }, 1800);
  }

  function renderRate(rateInfo) {
    if (!rateInfo || !rateInfo.rate) {
      elRateValue.textContent = "No data";
      elRateMeta.textContent = "Check access to cbu.uz";
      return;
    }
    elRateValue.textContent = `${Number(rateInfo.rate).toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })} UZS`;
    elRateMeta.textContent = `CBU as of ${rateInfo.date || "—"}`;
  }

  function renderRoutes(routeTaxes) {
    elRoutesList.textContent = "";
    const entries =
      routeTaxes && typeof routeTaxes === "object"
        ? Object.entries(routeTaxes).sort(([a], [b]) => a.localeCompare(b))
        : [];

    btnClearRoutes.disabled = entries.length === 0;
    if (entries.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-note";
      empty.textContent = "No saved routes yet";
      elRoutesList.appendChild(empty);
      return;
    }

    entries.forEach(([route, vals]) => {
      const row = document.createElement("div");
      row.className = "route-item";

      const code = document.createElement("span");
      code.className = "route-code";
      code.textContent = route;

      const taxes = document.createElement("span");
      taxes.className = "route-vals";
      const ow = Number(vals && vals.ow) || 0;
      const rt = Number(vals && vals.rt) || 0;
      taxes.textContent = `OW +$${ow} · RT +$${rt}`;

      const del = document.createElement("button");
      del.className = "route-del";
      del.type = "button";
      del.title = `Remove taxes for ${route}`;
      del.textContent = "×";
      del.addEventListener("click", () => removeRoute(route));

      row.append(code, taxes, del);
      elRoutesList.appendChild(row);
    });
  }

  async function getSettings() {
    const stored = await chrome.storage.local.get(SETTINGS_KEY);
    return stored && stored[SETTINGS_KEY] && typeof stored[SETTINGS_KEY] === "object"
      ? stored[SETTINGS_KEY]
      : {};
  }

  async function updateSettings(mutator) {
    const current = await getSettings();
    const next = mutator({ ...current });
    await chrome.storage.local.set({ [SETTINGS_KEY]: next });
    return next;
  }

  async function removeRoute(route) {
    const next = await updateSettings((cfg) => {
      const map =
        cfg.routeTaxes && typeof cfg.routeTaxes === "object" ? { ...cfg.routeTaxes } : {};
      delete map[route];
      cfg.routeTaxes = map;
      return cfg;
    });
    renderRoutes(next.routeTaxes);
    showToast(`Route ${route} reset`);
  }

  function resolveLayoutEnabled(cfg) {
    if (typeof cfg.enableInventoryLayout === "boolean") return cfg.enableInventoryLayout;
    if (typeof cfg.fullscreenMode === "boolean") return cfg.fullscreenMode;
    return true;
  }

  function resolveRbdPricesEnabled(cfg) {
    if (typeof cfg.enableRbdPrices === "boolean") return cfg.enableRbdPrices;
    if (typeof cfg.enableRbdWidget === "boolean") return cfg.enableRbdWidget;
    return true;
  }

  function renderProfile(profile) {
    const val = profile === "pc" || profile === "laptop" ? profile : "auto";
    profileBtns.forEach((btn) => {
      btn.classList.toggle("is-active", btn.getAttribute("data-profile") === val);
    });
  }

  async function init() {
    const stored = await chrome.storage.local.get([SETTINGS_KEY, RATE_KEY]);
    const cfg = stored[SETTINGS_KEY] || {};
    renderRate(stored[RATE_KEY] || null);

    chkRevenueUsd.checked = cfg.enableRevenueUsd !== false;
    chkInvLayout.checked = resolveLayoutEnabled(cfg);
    renderProfile(cfg.layoutProfile || "auto");
    chkSearchRevenue.checked = cfg.enableSearchRevenue !== false;
    chkRbdPrices.checked = resolveRbdPricesEnabled(cfg);
    chkSalesGraph.checked = cfg.enableSalesGraph !== false;
    chkInvFinancial.checked = cfg.enableInvFinancial !== false;

    inpDefOw.value = Number(cfg.defaultTaxes && cfg.defaultTaxes.ow) || 0;
    inpDefRt.value = Number(cfg.defaultTaxes && cfg.defaultTaxes.rt) || 0;
    renderRoutes(cfg.routeTaxes);

    chrome.runtime.sendMessage({ type: "GET_USD_RATE" }, (resp) => {
      if (!chrome.runtime.lastError && resp && resp.ok) {
        renderRate(resp.rateInfo);
      }
    });
  }

  chkRevenueUsd.addEventListener("change", async () => {
    await updateSettings((cfg) => {
      cfg.enableRevenueUsd = chkRevenueUsd.checked;
      return cfg;
    });
    showToast("UZS → USD module updated");
  });

  chkInvLayout.addEventListener("change", async () => {
    await updateSettings((cfg) => {
      cfg.enableInventoryLayout = chkInvLayout.checked;
      cfg.fullscreenMode = chkInvLayout.checked;
      return cfg;
    });
    showToast("Adaptive height updated");
  });

  profileBtns.forEach((btn) => {
    btn.addEventListener("click", async () => {
      const profile = btn.getAttribute("data-profile") || "auto";
      renderProfile(profile);
      await updateSettings((cfg) => {
        cfg.layoutProfile = profile;
        return cfg;
      });
      const label =
        profile === "pc" ? 'PC 27"' : profile === "laptop" ? 'Laptop 15.6"' : "Auto";
      showToast(`Screen profile: ${label}`);
    });
  });

  chkSearchRevenue.addEventListener("change", async () => {
    await updateSettings((cfg) => {
      cfg.enableSearchRevenue = chkSearchRevenue.checked;
      return cfg;
    });
    showToast("Revenue ($) column updated");
  });

  chkRbdPrices.addEventListener("change", async () => {
    await updateSettings((cfg) => {
      cfg.enableRbdPrices = chkRbdPrices.checked;
      cfg.enableRbdWidget = chkRbdPrices.checked;
      return cfg;
    });
    showToast("RBD Prices module updated");
  });

  chkSalesGraph.addEventListener("change", async () => {
    await updateSettings((cfg) => {
      cfg.enableSalesGraph = chkSalesGraph.checked;
      return cfg;
    });
    showToast("Sales Graph updated");
  });

  chkInvFinancial.addEventListener("change", async () => {
    await updateSettings((cfg) => {
      cfg.enableInvFinancial = chkInvFinancial.checked;
      return cfg;
    });
    showToast("Financial card updated");
  });

  btnSaveDefaults.addEventListener("click", async () => {
    const ow = Math.max(0, parseFloat(inpDefOw.value) || 0);
    const rt = Math.max(0, parseFloat(inpDefRt.value) || 0);
    inpDefOw.value = ow;
    inpDefRt.value = rt;
    await updateSettings((cfg) => {
      cfg.defaultTaxes = { ow, rt };
      return cfg;
    });
    showToast("Default taxes saved");
  });

  btnClearRoutes.addEventListener("click", async () => {
    const next = await updateSettings((cfg) => {
      cfg.routeTaxes = {};
      return cfg;
    });
    renderRoutes(next.routeTaxes);
    showToast("All route taxes cleared");
  });

  btnRefreshRate.addEventListener("click", () => {
    btnRefreshRate.disabled = true;
    elRateMeta.textContent = "Refreshing…";
    chrome.runtime.sendMessage({ type: "REFRESH_USD_RATE" }, (resp) => {
      btnRefreshRate.disabled = false;
      if (!chrome.runtime.lastError && resp && resp.ok) {
        renderRate(resp.rateInfo);
        showToast(resp.refreshed ? "CBU rate updated" : "Showing cached rate");
      } else {
        elRateMeta.textContent = "Failed to fetch CBU rate";
      }
    });
  });

  init();
})();
