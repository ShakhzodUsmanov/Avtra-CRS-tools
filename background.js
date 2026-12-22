const CBU_URL = "https://cbu.uz/en/arkhiv-kursov-valyut/json/USD/";
const CACHE_KEY = "usdRateCache";
const REFRESH_MINUTES = 60;
const ALARM_NAME = "refresh-usd-rate";

async function fetchRateFromCbu() {
  const res = await fetch(CBU_URL, { cache: "no-store" });
  if (!res.ok) throw new Error(`CBU request failed: ${res.status}`);
  const data = await res.json();
  const entry = Array.isArray(data) ? data[0] : data;
  if (!entry) throw new Error("Empty CBU response");

  const nominal = parseFloat(entry.Nominal || "1");
  const rate = parseFloat(entry.Rate);
  if (!isFinite(rate) || rate <= 0 || !isFinite(nominal) || nominal <= 0) {
    throw new Error("Invalid rate in CBU response");
  }

  return {
    rate: rate / nominal, // UZS per 1 USD
    date: entry.Date,
    fetchedAt: Date.now(),
  };
}

async function getCachedRate() {
  const stored = await chrome.storage.local.get(CACHE_KEY);
  return stored[CACHE_KEY] || null;
}

async function refreshRate() {
  try {
    const rateInfo = await fetchRateFromCbu();
    await chrome.storage.local.set({ [CACHE_KEY]: rateInfo });
    return rateInfo;
  } catch (err) {
    console.warn("[CRS Revenue UZS->USD] Failed to refresh CBU rate:", err);
    return null;
  }
}

async function getRate() {
  const cached = await getCachedRate();
  const isStale = !cached || Date.now() - cached.fetchedAt > REFRESH_MINUTES * 60 * 1000;
  if (isStale) {
    const fresh = await refreshRate();
    if (fresh) return fresh;
  }
  return cached;
}

async function ensureAlarm() {
  const existing = await chrome.alarms.get(ALARM_NAME);
  if (!existing) {
    chrome.alarms.create(ALARM_NAME, { periodInMinutes: REFRESH_MINUTES });
  }
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: REFRESH_MINUTES });
  refreshRate();
});

chrome.runtime.onStartup.addListener(() => {
  ensureAlarm();
  refreshRate();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) refreshRate();
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message && message.type === "GET_USD_RATE") {
    getRate().then((rateInfo) => sendResponse({ ok: !!rateInfo, rateInfo }));
    return true; // keep the message channel open for the async response
  }
  if (message && message.type === "REFRESH_USD_RATE") {
    refreshRate().then(async (fresh) => {
      const rateInfo = fresh || (await getCachedRate());
      sendResponse({ ok: !!rateInfo, rateInfo, refreshed: !!fresh });
    });
    return true;
  }
  return false;
});
