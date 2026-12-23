(() => {
  const SETTINGS_KEY = "avtraRbdSettings";
  const RATE_KEY = "usdRateCache";

  const elRateValue = document.getElementById("rateValue");
  const elRateMeta = document.getElementById("rateMeta");
  const btnRefreshRate = document.getElementById("btnRefreshRate");
  const chkRevenueUsd = document.getElementById("chkRevenueUsd");
  const chkInvLayout = document.getElementById("chkInvLayout");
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
      elRateValue.textContent = "Нет данных";
      elRateMeta.textContent = "Проверьте доступ к cbu.uz";
      return;
    }
    elRateValue.textContent = `${Number(rateInfo.rate).toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })} UZS`;
    elRateMeta.textContent = `ЦБУ на ${rateInfo.date || "—"}`;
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
      empty.textContent = "Пока нет сохранённых маршрутов";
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
      del.title = `Удалить таксы для ${route}`;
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
    showToast(`Маршрут ${route} сброшен`);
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

  async function init() {
    const stored = await chrome.storage.local.get([SETTINGS_KEY, RATE_KEY]);
    const cfg = stored[SETTINGS_KEY] || {};
    renderRate(stored[RATE_KEY] || null);

    chkRevenueUsd.checked = cfg.enableRevenueUsd !== false;
    chkInvLayout.checked = resolveLayoutEnabled(cfg);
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
    showToast("Модуль UZS → USD обновлён");
  });

  chkInvLayout.addEventListener("change", async () => {
    await updateSettings((cfg) => {
      cfg.enableInventoryLayout = chkInvLayout.checked;
      cfg.fullscreenMode = chkInvLayout.checked;
      return cfg;
    });
    showToast("Адаптивная высота обновлена");
  });

  chkSearchRevenue.addEventListener("change", async () => {
    await updateSettings((cfg) => {
      cfg.enableSearchRevenue = chkSearchRevenue.checked;
      return cfg;
    });
    showToast("Колонка Revenue ($) обновлена");
  });

  chkRbdPrices.addEventListener("change", async () => {
    await updateSettings((cfg) => {
      cfg.enableRbdPrices = chkRbdPrices.checked;
      cfg.enableRbdWidget = chkRbdPrices.checked;
      return cfg;
    });
    showToast("Модуль цен RBD обновлён");
  });

  chkSalesGraph.addEventListener("change", async () => {
    await updateSettings((cfg) => {
      cfg.enableSalesGraph = chkSalesGraph.checked;
      return cfg;
    });
    showToast("График продаж обновлён");
  });

  chkInvFinancial.addEventListener("change", async () => {
    await updateSettings((cfg) => {
      cfg.enableInvFinancial = chkInvFinancial.checked;
      return cfg;
    });
    showToast("Блок Financial обновлён");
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
    showToast("Таксы по умолчанию сохранены");
  });

  btnClearRoutes.addEventListener("click", async () => {
    const next = await updateSettings((cfg) => {
      cfg.routeTaxes = {};
      return cfg;
    });
    renderRoutes(next.routeTaxes);
    showToast("Все маршрутные таксы сброшены");
  });

  btnRefreshRate.addEventListener("click", () => {
    btnRefreshRate.disabled = true;
    elRateMeta.textContent = "Обновление…";
    chrome.runtime.sendMessage({ type: "REFRESH_USD_RATE" }, (resp) => {
      btnRefreshRate.disabled = false;
      if (!chrome.runtime.lastError && resp && resp.ok) {
        renderRate(resp.rateInfo);
        showToast(resp.refreshed ? "Курс ЦБУ обновлён" : "Показан кэшированный курс");
      } else {
        elRateMeta.textContent = "Ошибка запроса к ЦБУ";
      }
    });
  });

  init();
})();
