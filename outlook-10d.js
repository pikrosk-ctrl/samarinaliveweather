(function () {
  const LAT = 40.104763;
  const LON = 21.022723;
  const ELEV = 1403;
  const CACHE_KEY = "samarina_outlook_10d_v4";
  const CACHE_TTL_MS = 30 * 60 * 1000;

  let outlookChart = null;

  function quantile(sorted, q) {
    if (!sorted.length) return null;
    const pos = (sorted.length - 1) * q;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    if (lo === hi) return sorted[lo];
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  }

  function confidenceFromSpread(spreadDeg) {
    if (spreadDeg == null || isNaN(spreadDeg)) return { label: "Άγνωστη", cls: "conf-low" };
    if (spreadDeg <= 3.5) return { label: "Υψηλή εμπιστοσύνη", cls: "conf-high" };
    if (spreadDeg <= 6.5) return { label: "Μέτρια εμπιστοσύνη", cls: "conf-med" };
    return { label: "Χαμηλή εμπιστοσύνη", cls: "conf-low" };
  }

  function formatGreekDate(isoDate) {
    const [y, m, d] = isoDate.split("-").map(Number);
    const dt = new Date(y, m - 1, d);
    const days = ["Κυρ", "Δευ", "Τρί", "Τετ", "Πέμ", "Παρ", "Σάβ"];
    return {
      dayName: days[dt.getDay()],
      shortDate: `${String(d).padStart(2, "0")}/${String(m).padStart(2, "0")}`
    };
  }

  async function fetchEnsemble10d() {
    try {
      const cachedRaw = localStorage.getItem(CACHE_KEY);
      if (cachedRaw) {
        const cached = JSON.parse(cachedRaw);
        if (Date.now() - cached.ts < CACHE_TTL_MS && Array.isArray(cached.days) && cached.days.length) {
          return { days: cached.days, fromCache: true };
        }
      }
    } catch (_) {}

    const params = new URLSearchParams({
      latitude: LAT,
      longitude: LON,
      elevation: ELEV,
      models: "ecmwf_ifs025_ensemble,icon_seamless_eps",
      hourly: "temperature_2m,precipitation,snowfall",
      timezone: "Europe/Athens",
      forecast_days: "11"
    });

    const url = `https://ensemble-api.open-meteo.com/v1/ensemble?${params.toString()}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Ensemble API HTTP ${res.status}`);
    const data = await res.json();
    const h = data?.hourly;
    if (!h || !Array.isArray(h.time)) throw new Error("Λείπουν ωριαία μέλη ensemble");

    const tempKeys = Object.keys(h).filter(k => k.startsWith("temperature_2m_member"));
    const precipKeys = Object.keys(h).filter(k => k.startsWith("precipitation_member"));
    const snowKeys = Object.keys(h).filter(k => k.startsWith("snowfall_member"));

    const byDay = {};
    for (let i = 0; i < h.time.length; i++) {
      const isoDay = h.time[i].slice(0, 10);
      if (!byDay[isoDay]) {
        byDay[isoDay] = {
          hourlySpreads: [],
          temps: [],
          memberPrecipMap: {},
          memberSnowMap: {}
        };
      }

      const tVals = tempKeys.map(k => h[k]?.[i]).filter(v => typeof v === "number" && !isNaN(v));
      if (tVals.length) {
        const sortedT = [...tVals].sort((a, b) => a - b);
        const hP10 = quantile(sortedT, 0.10);
        const hP90 = quantile(sortedT, 0.90);
        if (hP10 != null && hP90 != null) {
          byDay[isoDay].hourlySpreads.push(hP90 - hP10);
        }
        byDay[isoDay].temps.push(...tVals);
      }

      for (const pk of precipKeys) {
        const pv = h[pk]?.[i];
        if (typeof pv === "number" && !isNaN(pv)) {
          byDay[isoDay].memberPrecipMap[pk] = (byDay[isoDay].memberPrecipMap[pk] || 0) + pv;
        }
      }

      if (snowKeys.length) {
        for (const sk of snowKeys) {
          const sv = h[sk]?.[i];
          if (typeof sv === "number" && !isNaN(sv)) {
            byDay[isoDay].memberSnowMap[sk] = (byDay[isoDay].memberSnowMap[sk] || 0) + sv;
          }
        }
      } else {
        // Εκτίμηση χιονιού ανά μέλος από θερμοκρασία & υετό αν το model δεν επιστρέφει snowfall_member
        for (let mIdx = 0; mIdx < precipKeys.length; mIdx++) {
          const pk = precipKeys[mIdx];
          const tk = tempKeys[mIdx];
          const pv = h[pk]?.[i];
          const tv = tk ? h[tk]?.[i] : null;
          if (typeof pv === "number" && !isNaN(pv) && pv > 0 && typeof tv === "number" && tv <= 1.2) {
            const ratio = tv <= -2.5 ? 1.35 : (tv <= 0 ? 1.1 : 0.75);
            byDay[isoDay].memberSnowMap[pk] = (byDay[isoDay].memberSnowMap[pk] || 0) + pv * ratio;
          }
        }
      }
    }

    const days = Object.keys(byDay).sort().slice(0, 10).map(isoDay => {
      const bucket = byDay[isoDay];
      const tempsSorted = [...bucket.temps].sort((a, b) => a - b);
      const p10 = quantile(tempsSorted, 0.10);
      const p50 = quantile(tempsSorted, 0.50);
      const p90 = quantile(tempsSorted, 0.90);

      const spread = bucket.hourlySpreads.length
        ? Number((bucket.hourlySpreads.reduce((a, b) => a + b, 0) / bucket.hourlySpreads.length).toFixed(1))
        : ((p10 != null && p90 != null) ? Number((p90 - p10).toFixed(1)) : null);

      const pSorted = Object.values(bucket.memberPrecipMap).sort((a, b) => a - b);
      const precipP50 = pSorted.length ? Number(quantile(pSorted, 0.50).toFixed(1)) : 0;
      const precipP90 = pSorted.length ? Number(quantile(pSorted, 0.90).toFixed(1)) : 0;
      const wetShare = pSorted.length
        ? Math.round((pSorted.filter(v => v >= 1.0).length / pSorted.length) * 100)
        : 0;

      const sSorted = Object.values(bucket.memberSnowMap).sort((a, b) => a - b);
      const snowP50 = sSorted.length ? Number(quantile(sSorted, 0.50).toFixed(1)) : 0;
      const snowP90 = sSorted.length ? Number(quantile(sSorted, 0.90).toFixed(1)) : 0;
      const snowShare = sSorted.length
        ? Math.round((sSorted.filter(v => v >= 0.5).length / sSorted.length) * 100)
        : 0;

      const isWetSnow = (p50 != null && p50 > -0.5 && p50 <= 1.8 && (snowP90 >= 0.5 || wetShare >= 25));

      return {
        isoDay,
        ...formatGreekDate(isoDay),
        p10: p10 != null ? Number(p10.toFixed(1)) : null,
        p50: p50 != null ? Number(p50.toFixed(1)) : null,
        p90: p90 != null ? Number(p90.toFixed(1)) : null,
        spread,
        precipP50,
        precipP90,
        wetShare,
        snowP50,
        snowP90,
        snowShare,
        isWetSnow,
        membersCount: tempKeys.length
      };
    });

    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({ ts: Date.now(), days }));
    } catch (_) {}

    return { days, fromCache: false };
  }

  function renderOutlook(days, fromCache) {
    const grid = document.getElementById("outlook10dGrid");
    const brief = document.getElementById("outlookBrief");
    const badge = document.getElementById("outlookStatusBadge");
    if (!grid || !days.length) return;

    if (badge) {
      badge.innerText = `${days.length} ημέρες • ${days[0].membersCount || "ENS"} μέλη${fromCache ? " (cache)" : ""}`;
    }

    if (brief) {
      const first = days[0];
      const last = days[days.length - 1];
      const minP10 = Math.min(...days.map(d => d.p10 ?? 99));
      const maxP90 = Math.max(...days.map(d => d.p90 ?? -99));
      const snowDays = days.filter(d => d.snowP90 >= 1.0 || d.snowShare >= 25).length;
      const avgSpread = Number((days.reduce((a, b) => a + (b.spread || 0), 0) / days.length).toFixed(1));
      const conf = confidenceFromSpread(avgSpread);
      brief.innerHTML =
        `📊 <b>Σύνοψη 10ημέρου (${first.shortDate}–${last.shortDate}):</b> Εύρος θερμοκρασίας P10–P90 από <b>${minP10.toFixed(1)}°C</b> έως <b>${maxP90.toFixed(1)}°C</b> • ` +
        `Ημέρες με σήμα χιονιού: <b>${snowDays}/${days.length}</b> • <b>${conf.label}</b> (μέσο spread ${avgSpread}°C).`;
    }

    grid.innerHTML = days.map(d => {
      const conf = confidenceFromSpread(d.spread);
      const hasSnowSignal = (d.snowP90 >= 0.5 || d.snowShare >= 20);
      const snowTag = d.isWetSnow ? " (υγρό/χιονόνερο)" : "";
      return `
        <div class="o-card ${hasSnowSignal ? "o-snow" : ""}">
          <div class="o-head">
            <span>${d.dayName}</span>
            <span class="o-date">${d.shortDate}</span>
          </div>
          <div class="o-temp-row">
            <span class="o-temps">🌡️ ${d.p50 != null ? d.p50.toFixed(1) + "°C" : "--"}</span>
            <span class="o-spread">(${d.p10 != null && d.p90 != null ? `${d.p10.toFixed(1)}° / ${d.p90.toFixed(1)}°` : "--"})</span>
          </div>
          <div class="o-metrics">
            <div>🌧️ Υετός: <b>${d.precipP50}–${d.precipP90} mm</b> (${d.wetShare}%)</div>
            <div>❄️ Χιόνι: <b>${d.snowP50}–${d.snowP90} cm</b> (${d.snowShare}%)${snowTag}</div>
          </div>
          <span class="conf-badge ${conf.cls}">${conf.label}</span>
        </div>
      `;
    }).join("");

    if (typeof window.updateAllScrollButtons === "function") {
      requestAnimationFrame(window.updateAllScrollButtons);
    }

    const canvas = document.getElementById("outlook10dChart");
    if (!canvas || typeof Chart === "undefined") return;
    if (outlookChart) outlookChart.destroy();

    outlookChart = new Chart(canvas.getContext("2d"), {
      type: "line",
      data: {
        labels: days.map(d => `${d.dayName} ${d.shortDate}`),
        datasets: [
          {
            label: "Θερμ. P90 (°C)",
            data: days.map(d => d.p90),
            yAxisID: "y",
            borderColor: "rgba(148,163,184,0.7)",
            borderDash: [4, 4],
            pointRadius: 2,
            fill: "+1",
            backgroundColor: "rgba(56,189,248,0.16)",
            order: 3
          },
          {
            label: "Θερμ. P10 (°C)",
            data: days.map(d => d.p10),
            yAxisID: "y",
            borderColor: "rgba(148,163,184,0.7)",
            borderDash: [4, 4],
            pointRadius: 2,
            fill: false,
            order: 4
          },
          {
            label: "Διάμεσος Θερμ. P50 (°C)",
            data: days.map(d => d.p50),
            yAxisID: "y",
            borderColor: "#38bdf8",
            borderWidth: 2.5,
            tension: 0.3,
            pointRadius: 3.5,
            fill: false,
            order: 1
          },
          {
            type: "bar",
            label: "Υετός P50 (mm)",
            data: days.map(d => d.precipP50),
            yAxisID: "yPrecip",
            backgroundColor: "rgba(56, 189, 248, 0.32)",
            borderColor: "#38bdf8",
            borderWidth: 1,
            borderRadius: 3,
            order: 5
          },
          {
            type: "bar",
            label: "Χιόνι P50 (cm)",
            data: days.map(d => d.snowP50),
            yAxisID: "yPrecip",
            backgroundColor: "rgba(224, 242, 254, 0.65)",
            borderColor: "#e0f2fe",
            borderWidth: 1,
            borderRadius: 3,
            order: 2
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: { legend: { labels: { color: "#cbd5e1", font: { size: 11 } } } },
        scales: {
          x: { ticks: { color: "#94a3b8" }, grid: { color: "rgba(51,65,85,0.3)" } },
          y: {
            type: "linear",
            position: "left",
            ticks: { color: "#94a3b8", callback: v => v + "°C" },
            grid: { color: "rgba(51,65,85,0.3)" }
          },
          yPrecip: {
            type: "linear",
            position: "right",
            beginAtZero: true,
            ticks: { color: "#7dd3fc", callback: v => v + " mm/cm" },
            grid: { drawOnChartArea: false }
          }
        }
      }
    });
  }

  async function refreshOutlook10d(force = false) {
    const badge = document.getElementById("outlookStatusBadge");
    if (badge) badge.innerText = "Ενημέρωση ensemble...";
    if (force) {
      try { localStorage.removeItem(CACHE_KEY); } catch (_) {}
    }
    try {
      const { days, fromCache } = await fetchEnsemble10d();
      renderOutlook(days, fromCache);
    } catch (err) {
      if (badge) badge.innerText = "Σφάλμα ensemble";
      const brief = document.getElementById("outlookBrief");
      if (brief) brief.innerHTML = `⚠️ Δεν κατέστη δυνατή η φόρτωση των μελών ensemble (${err.message}).`;
    }
  }

  window.refreshOutlook10d = () => refreshOutlook10d(true);

  function startAutoRefreshOutlook() {
    refreshOutlook10d(false);
    setInterval(() => refreshOutlook10d(false), CACHE_TTL_MS);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) {
        try {
          const cachedRaw = localStorage.getItem(CACHE_KEY);
          if (!cachedRaw) return refreshOutlook10d(false);
          const cached = JSON.parse(cachedRaw);
          if (!cached || Date.now() - cached.ts >= CACHE_TTL_MS) {
            refreshOutlook10d(false);
          }
        } catch (_) {}
      }
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", startAutoRefreshOutlook);
  } else {
    startAutoRefreshOutlook();
  }
})();
