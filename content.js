(() => {
  if (window.__crsRevenueUzsToUsdLoaded) return;
  window.__crsRevenueUzsToUsdLoaded = true;

  const REVENUE_CELL_SELECTOR = 'td[aria-describedby="financialSummaryRevenueTypeWise_revenue"]';
  const TOTAL_ROW_LABELS = ["total", "итого", "jami"]; // exact row-label match only
  const BADGE_CLASS = "uzs-usd-badge";
  const PROCESSED_ATTR = "data-uzs-usd-src";
  const STYLE_ID = "uzs-usd-badge-style";
  const SETTINGS_KEY = "avtraRbdSettings";

  let currentRate = null;
  let scanTimer = null;
  let moduleEnabled = true;
  let domObserver = null;
  let scanIntervalId = null;
  let rateIntervalId = null;

  function isContextValid() {
    try {
      return !!(typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id);
    } catch (_e) {
      return false;
    }
  }

  function teardownOnInvalidContext() {
    clearTimeout(scanTimer);
    if (scanIntervalId) clearInterval(scanIntervalId);
    if (rateIntervalId) clearInterval(rateIntervalId);
    if (domObserver) domObserver.disconnect();
    scanIntervalId = null;
    rateIntervalId = null;
    domObserver = null;
  }

  function requestRate() {
    if (!isContextValid()) {
      teardownOnInvalidContext();
      return;
    }
    try {
      chrome.runtime.sendMessage({ type: "GET_USD_RATE" }, (response) => {
        if (!isContextValid() || chrome.runtime.lastError) return;
        if (response && response.ok && response.rateInfo) {
          currentRate = response.rateInfo;
          scan();
        }
      });
    } catch (_e) {
      teardownOnInvalidContext();
    }
  }

  function loadEnabledFlag() {
    if (!isContextValid()) {
      teardownOnInvalidContext();
      return;
    }
    try {
      chrome.storage.local.get(SETTINGS_KEY, (stored) => {
        if (!isContextValid() || chrome.runtime.lastError) return;
        const cfg = stored && stored[SETTINGS_KEY];
        moduleEnabled = !cfg || cfg.enableRevenueUsd !== false;
        if (!moduleEnabled) {
          clearBadges();
        } else {
          scan();
        }
      });
    } catch (_e) {
      teardownOnInvalidContext();
    }
  }

  function clearBadges() {
    document.querySelectorAll(`.${BADGE_CLASS}`).forEach((el) => el.remove());
    document.querySelectorAll(`[${PROCESSED_ATTR}]`).forEach((cell) => cell.removeAttribute(PROCESSED_ATTR));
  }

  function parseAmount(raw) {
    if (!raw) return null;
    const cleaned = String(raw).replace(/[^\d.-]/g, "");
    if (!cleaned) return null;
    const value = parseFloat(cleaned);
    return isFinite(value) ? value : null;
  }

  // Seats cells look like "152/0" (booked/capacity) - we only want the first number.
  function parseSeatsCount(raw) {
    if (!raw) return null;
    const firstPart = String(raw).split("/")[0];
    const value = parseAmount(firstPart);
    return value !== null && value > 0 ? value : null;
  }

  // Finds the Seats cell in the same row as the given revenue cell, by
  // deriving its aria-describedby from the revenue cell's own id suffix
  // (e.g. "..._revenue" -> "..._seats"), so it stays scoped to that one row.
  function findSeatsCell(revenueCell) {
    const describedBy = revenueCell.getAttribute("aria-describedby");
    if (!describedBy || !describedBy.endsWith("_revenue")) return null;
    const seatsDescribedBy = describedBy.replace(/_revenue$/, "_seats");
    const row = revenueCell.closest("tr");
    if (!row) return null;
    return row.querySelector(`td[aria-describedby="${seatsDescribedBy}"]`);
  }

  // Only the row whose first cell's label is exactly "Total" (etc.) qualifies.
  // aria-describedby alone is shared by every row in the Revenue column, so
  // this extra check is what keeps every other row untouched.
  function isTotalRow(cell) {
    const row = cell.closest("tr");
    if (!row) return false;
    const labelCell = row.querySelector("td");
    if (!labelCell) return false;
    const label = labelCell.textContent.trim().toLowerCase();
    return TOTAL_ROW_LABELS.includes(label);
  }

  // Whole-dollar figure, decimal part dropped (not rounded) per spec.
  function formatWholeUsd(value) {
    return Math.floor(value).toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
  }

  function applyBadge(cell, rawValue) {
    if (!currentRate || !moduleEnabled) return;
    const amount = parseAmount(rawValue);
    if (amount === null) return;

    const seatsCell = findSeatsCell(cell);
    const seatsRaw = seatsCell ? (seatsCell.getAttribute("title") || seatsCell.textContent).trim() : "";
    const seatsCount = parseSeatsCount(seatsRaw);

    const marker = `${rawValue}|${currentRate.rate}|${seatsRaw}`;
    if (cell.getAttribute(PROCESSED_ATTR) === marker) return; // already up to date

    const usd = amount / currentRate.rate;
    let text = ` (≈ ${formatWholeUsd(usd)})`;
    if (seatsCount) {
      const perSeat = Math.floor(usd / seatsCount);
      text += ` / (≈ ${perSeat.toLocaleString("en-US")})`;
    }

    let badge = cell.querySelector(`.${BADGE_CLASS}`);
    if (!badge) {
      badge = document.createElement("span");
      badge.className = BADGE_CLASS;
      cell.appendChild(badge);
    }
    badge.textContent = text;
    badge.title = `1 USD = ${currentRate.rate.toLocaleString("en-US")} UZS (CBU, ${currentRate.date})`;
    cell.setAttribute(PROCESSED_ATTR, marker);
  }

  function scan() {
    if (!isContextValid()) {
      teardownOnInvalidContext();
      return;
    }
    if (!moduleEnabled) return;
    const cells = document.querySelectorAll(REVENUE_CELL_SELECTOR);
    cells.forEach((cell) => {
      if (!isTotalRow(cell)) return;
      const raw = cell.getAttribute("title") || (cell.firstChild && cell.firstChild.textContent) || cell.textContent;
      applyBadge(cell, raw.trim());
    });
  }

  function scheduleScan(mutations) {
    if (!isContextValid()) {
      teardownOnInvalidContext();
      return;
    }
    if (!moduleEnabled) return;
    if (Array.isArray(mutations)) {
      const hasExternalMutation = mutations.some((m) => {
        const target = m.target && m.target.nodeType === 1 ? m.target : m.target && m.target.parentElement;
        return !target || !target.closest(`.${BADGE_CLASS}`);
      });
      if (!hasExternalMutation) return;
    }
    clearTimeout(scanTimer);
    scanTimer = setTimeout(scan, 250);
  }

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `.${BADGE_CLASS}{color:#2e7d32;font-weight:600;}`;
    (document.head || document.documentElement).appendChild(style);
  }

  function init() {
    if (!isContextValid()) return;
    injectStyle();
    loadEnabledFlag();
    requestRate();
    scan();

    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (!isContextValid() || area !== "local") return;
        if (changes.usdRateCache && changes.usdRateCache.newValue) {
          currentRate = changes.usdRateCache.newValue;
          scan();
        }
        if (changes[SETTINGS_KEY]) {
          const nextCfg = changes[SETTINGS_KEY].newValue;
          const nextEnabled = !nextCfg || nextCfg.enableRevenueUsd !== false;
          if (nextEnabled !== moduleEnabled) {
            moduleEnabled = nextEnabled;
            if (!moduleEnabled) clearBadges();
            else scan();
          }
        }
      });
    } catch (_e) {
      teardownOnInvalidContext();
      return;
    }

    if (document.body) {
      domObserver = new MutationObserver(scheduleScan);
      domObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
    }

    scanIntervalId = setInterval(scan, 5000);
    rateIntervalId = setInterval(requestRate, 5 * 60 * 1000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
