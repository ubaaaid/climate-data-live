/* ════════════════════════════════════════════════════════════════════════
   AETHER — Climate Data Analysis & Monitoring Dashboard (full-stack, 1 file)

   One file = the whole application:
     • Express HTTP server + REST API
     • Persistent SQLite database (built-in node:sqlite), seeded on first run,
       with a graceful in-memory fallback on older Node versions
     • Server-side analysis: linear-regression warming rates, decade averages,
       CO₂–temperature correlation, station status + threshold alerting
     • A self-contained "earth-observatory" frontend (HTML + Chart.js),
       signature warming-stripes hero, served at /

   RUN:
     npm install            (only dependency is express)
     npm start              → http://localhost:3000

   (Node 22+ recommended for built-in SQLite persistence. On older Node the
    app still runs fully via an in-memory store; data resets on restart.)

   DATA NOTE: the climate series here is *synthetic but physically shaped* —
   an accelerating warming curve (~-0.3°C in 1880 to ~+1.25°C today), a
   Keeling-style CO₂ rise (~290→421 ppm), and Arctic-amplified station
   anomalies. It is for demonstrating the dashboard, not a scientific source.
   Swap the seed functions for NASA GISTEMP / NOAA GML feeds to go live.
   ════════════════════════════════════════════════════════════════════════ */

const express = require("express");
const path = require("path");

const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, "aether.db");
const YEAR0 = 1880, YEARN = 2024;

/* ───────────────────────── COLOR SCALE (shared idea) ───────────────────────── */
// ColorBrewer RdBu, reversed so blue = cold, red = hot. The whole app speaks this.
const RAMP = ["#053061","#2166AC","#4393C3","#92C5DE","#D1E5F0","#F7F7F7","#FDDBC7","#F4A582","#D6604D","#B2182B","#67001F"];
function lerpHex(a, b, t) {
  const ah = parseInt(a.slice(1), 16), bh = parseInt(b.slice(1), 16);
  const ar = ah >> 16, ag = (ah >> 8) & 255, ab = ah & 255;
  const br = bh >> 16, bg = (bh >> 8) & 255, bb = bh & 255;
  const r = Math.round(ar + (br - ar) * t), g = Math.round(ag + (bg - ag) * t), bl = Math.round(ab + (bb - ab) * t);
  return "#" + ((1 << 24) + (r << 16) + (g << 8) + bl).toString(16).slice(1);
}
function rampColor(t) {
  t = Math.max(0, Math.min(1, t));
  const x = t * (RAMP.length - 1), i = Math.floor(x), f = x - i;
  return i >= RAMP.length - 1 ? RAMP[RAMP.length - 1] : lerpHex(RAMP[i], RAMP[i + 1], f);
}
const anomalyColor = (v, min, max) => rampColor((v - min) / (max - min));
const STRIPE_MIN = -0.5, STRIPE_MAX = 1.4;   // global annual domain
const STATION_MIN = -0.5, STATION_MAX = 3.2; // station anomalies (Arctic-amplified)

/* ───────────────────────── SEED DATA ───────────────────────── */
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function annualSeries() {
  const rnd = mulberry32(18800101);
  const gauss = () => (rnd() + rnd() + rnd() + rnd() - 2) / 1.5;
  const rows = [];
  const span = YEARN - YEAR0;
  for (let y = YEAR0; y <= YEARN; y++) {
    const f = (y - YEAR0) / span;
    // accelerating anomaly: -0.3 → +1.25, plus multidecadal wiggle + interannual noise
    const anomaly = -0.3 + 1.55 * Math.pow(f, 2.15)
      + 0.09 * Math.sin((y - YEAR0) / 11 * Math.PI) + gauss() * 0.07;
    // Keeling-style CO₂: 290 → 421 accelerating
    const co2 = 290 + 131 * Math.pow(f, 1.9) + gauss() * 0.4;
    rows.push({ year: y, anomaly: +anomaly.toFixed(3), co2: +co2.toFixed(1) });
  }
  return rows;
}

const STATION_DEFS = [
  ["Mauna Loa", "North America", 19.54, -155.58, 3397],
  ["Utqiaġvik (Barrow)", "Arctic", 71.32, -156.61, 11],
  ["Alert", "Arctic", 82.50, -62.34, 210],
  ["Ny-Ålesund", "Arctic", 78.92, 11.93, 8],
  ["Summit Camp", "Arctic", 72.58, -38.46, 3216],
  ["Tiksi", "Arctic", 71.59, 128.92, 19],
  ["Pallas", "Arctic", 67.97, 24.12, 565],
  ["Jungfraujoch", "Europe", 46.55, 7.99, 3580],
  ["Mace Head", "Europe", 53.33, -9.90, 5],
  ["Izaña", "Europe", 28.31, -16.50, 2373],
  ["Lampedusa", "Europe", 35.52, 12.63, 45],
  ["Beijing", "Asia", 39.90, 116.40, 49],
  ["Bukit Kototabang", "Asia", -0.20, 100.32, 864],
  ["Minamitorishima", "Asia", 24.29, 153.98, 7],
  ["Cape Point", "Africa", -34.35, 18.49, 230],
  ["Mount Kenya", "Africa", -0.06, 37.30, 3678],
  ["Assekrem", "Africa", 23.27, 5.63, 2710],
  ["São Paulo", "South America", -23.55, -46.63, 760],
  ["Ushuaia", "South America", -54.85, -68.31, 18],
  ["Cape Grim", "Oceania", -40.68, 144.69, 94],
  ["Cape Ferguson", "Oceania", -19.28, 147.06, 2],
  ["South Pole", "Antarctic", -89.98, -24.80, 2810],
  ["Ascension Island", "Marine", -7.97, -14.40, 85],
  ["Amsterdam Island", "Marine", -37.80, 77.55, 55],
];

function buildStations(latestAnomaly) {
  const rnd = mulberry32(424242);
  const gauss = () => (rnd() + rnd() + rnd() + rnd() - 2) / 1.5;
  return STATION_DEFS.map((d, i) => {
    const [name, region, lat, lon, elev] = d;
    // Arctic amplification: high northern latitudes warm fastest; Antarctic slower; oceans buffered
    let amp = 1.0 + Math.max(0, Math.abs(lat) - 30) / 60 * (lat > 0 ? 1.55 : 0.45);
    if (region === "Marine" || region === "Oceania") amp *= 0.82;
    const current = Math.max(-0.4, Math.min(3.2, latestAnomaly * amp + gauss() * 0.14));
    const co2 = +(latestAnomaly > 0 ? 419 + gauss() * 1.6 + (elev > 2000 ? -0.6 : 0.4) : 419).toFixed(1);
    const decadeRate = +(0.18 * amp + gauss() * 0.03).toFixed(3); // °C / decade
    // 60-month anomaly series trending up to `current`, seasonal + noise
    const months = 60, series = [];
    for (let m = 0; m < months; m++) {
      const ago = months - 1 - m;
      const trend = current - (decadeRate / 120) * ago;
      const season = 0.12 * amp * Math.sin((m / 12) * 2 * Math.PI);
      series.push(+(trend + season + gauss() * 0.16).toFixed(2));
    }
    const status = current >= 2.0 ? "alert" : current >= 1.2 ? "elevated" : "normal";
    return {
      id: i + 1, name, region, lat, lon, elev,
      anomaly: +current.toFixed(2), co2, decadeRate, status,
      series: JSON.stringify(series),
    };
  });
}

/* ───────────────────────── DATA LAYER (SQLite or memory) ───────────────────────── */
function makeStore() {
  const annual = annualSeries();
  const latest = annual[annual.length - 1].anomaly;
  const stations = buildStations(latest);
  try {
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(DB_FILE);
    db.exec(`CREATE TABLE IF NOT EXISTS annual(year INTEGER PRIMARY KEY, anomaly REAL, co2 REAL);
             CREATE TABLE IF NOT EXISTS stations(id INTEGER PRIMARY KEY, name TEXT, region TEXT,
               lat REAL, lon REAL, elev INTEGER, anomaly REAL, co2 REAL, decadeRate REAL,
               status TEXT, series TEXT);`);
    if (db.prepare("SELECT COUNT(*) c FROM annual").get().c === 0) {
      const ia = db.prepare("INSERT INTO annual VALUES(@year,@anomaly,@co2)");
      for (const r of annual) ia.run(r);
      const is = db.prepare(`INSERT INTO stations VALUES(@id,@name,@region,@lat,@lon,@elev,@anomaly,@co2,@decadeRate,@status,@series)`);
      for (const s of stations) is.run(s);
      console.log("• Seeded " + annual.length + " annual records + " + stations.length + " stations into SQLite");
    }
    return {
      backend: "sqlite",
      annual: () => db.prepare("SELECT * FROM annual ORDER BY year").all(),
      stations: () => db.prepare("SELECT * FROM stations").all().map((s) => ({ ...s, series: JSON.parse(s.series) })),
      station: (id) => { const s = db.prepare("SELECT * FROM stations WHERE id=?").get(id); return s ? { ...s, series: JSON.parse(s.series) } : undefined; },
    };
  } catch (e) {
    console.log("• node:sqlite unavailable (" + e.code + ") — in-memory store; data won't persist.");
    const st = stations.map((s) => ({ ...s, series: JSON.parse(s.series) }));
    return {
      backend: "memory",
      annual: () => annual.map((r) => ({ ...r })),
      stations: () => st.map((s) => ({ ...s, series: [...s.series] })),
      station: (id) => { const s = st.find((x) => x.id === Number(id)); return s ? { ...s, series: [...s.series] } : undefined; },
    };
  }
}

/* ───────────────────────── ANALYSIS (server-side) ───────────────────────── */
function linreg(pts) { // pts: [{x,y}] → slope, intercept, r2
  const n = pts.length;
  let sx = 0, sy = 0, sxy = 0, sxx = 0, syy = 0;
  for (const p of pts) { sx += p.x; sy += p.y; sxy += p.x * p.y; sxx += p.x * p.x; syy += p.y * p.y; }
  const slope = (n * sxy - sx * sy) / (n * sxx - sx * sx);
  const intercept = (sy - slope * sx) / n;
  const r = (n * sxy - sx * sy) / Math.sqrt((n * sxx - sx * sx) * (n * syy - sy * sy));
  return { slope, intercept, r2: r * r };
}
function pearson(xs, ys) {
  const n = xs.length, mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i++) { const a = xs[i] - mx, b = ys[i] - my; num += a * b; dx += a * a; dy += b * b; }
  return num / Math.sqrt(dx * dy);
}

function indicators(annual) {
  const last = annual[annual.length - 1], prev = annual[annual.length - 2];
  const yrsSince93 = YEARN - 1993;
  return {
    year: last.year,
    temp: { value: last.anomaly, delta: +(last.anomaly - prev.anomaly).toFixed(2), unit: "°C", color: anomalyColor(last.anomaly, STRIPE_MIN, STRIPE_MAX) },
    co2: { value: last.co2, delta: +(last.co2 - prev.co2).toFixed(1), unit: "ppm" },
    seaLevel: { value: +(yrsSince93 * 3.4).toFixed(0), delta: 3.4, unit: "mm", note: "since 1993 · +3.4 mm/yr" },
    seaIce: { value: 4.3, delta: -12.6, unit: "M km²", note: "Sept minimum · −12.6%/decade" },
  };
}

function trends(annual) {
  const pts = annual.map((r) => ({ x: r.year, y: r.anomaly }));
  const full = linreg(pts);
  const recent = linreg(pts.slice(-30));
  const decades = [];
  for (let d = 1880; d <= 2020; d += 10) {
    const grp = annual.filter((r) => r.year >= d && r.year < d + 10);
    if (grp.length) decades.push({ decade: d + "s", avg: +(grp.reduce((a, r) => a + r.anomaly, 0) / grp.length).toFixed(2) });
  }
  const r = pearson(annual.map((a) => a.co2), annual.map((a) => a.anomaly));
  const totalWarming = +(annual[annual.length - 1].anomaly - annual[0].anomaly).toFixed(2);
  return {
    fullRate: +(full.slope * 10).toFixed(3),     // °C / decade
    recentRate: +(recent.slope * 10).toFixed(3),
    r2: +full.r2.toFixed(3),
    correlation: +r.toFixed(3),
    totalWarming,
    regression: { slope: full.slope, intercept: full.intercept },
    decades,
    scatter: annual.map((a) => ({ x: a.co2, y: a.anomaly })),
  };
}

function alerts(stations, annual) {
  const out = [];
  const last = annual[annual.length - 1];
  if (last.co2 > 420)
    out.push({ kind: "Atmospheric CO₂", scope: "Global", severity: "critical",
      metric: last.co2 + " ppm", message: "CO₂ above the 420 ppm threshold — highest in the instrumental record.",
      action: "Sustain global monitoring cadence; flag for emissions reporting." });
  if (last.anomaly >= 1.2)
    out.push({ kind: "Global temperature", scope: "Global", severity: "warning",
      metric: "+" + last.anomaly.toFixed(2) + " °C", message: "Annual anomaly has crossed +1.2 °C above the 1951–1980 baseline.",
      action: "Cross-check against satellite reanalysis; brief stakeholders." });
  for (const s of stations) {
    if (s.status === "alert")
      out.push({ kind: "Station anomaly", scope: s.name + " · " + s.region, severity: "critical", stationId: s.id,
        metric: "+" + s.anomaly.toFixed(2) + " °C", message: "Surface anomaly in alert range (≥ 2.0 °C). Likely Arctic-amplified warming.",
        action: "Verify sensor calibration; increase sampling frequency." });
    else if (s.status === "elevated")
      out.push({ kind: "Station anomaly", scope: s.name + " · " + s.region, severity: "warning", stationId: s.id,
        metric: "+" + s.anomaly.toFixed(2) + " °C", message: "Anomaly elevated (1.2–2.0 °C). Trending above regional baseline.",
        action: "Continue monitoring; review 12-month trend." });
    if (s.decadeRate >= 0.30)
      out.push({ kind: "Rapid warming", scope: s.name + " · " + s.region, severity: "watch", stationId: s.id,
        metric: "+" + s.decadeRate.toFixed(2) + " °C/decade", message: "Warming rate exceeds 0.30 °C/decade — among the fastest in the network.",
        action: "Investigate local drivers (ice-albedo, land use)." });
  }
  const order = { critical: 0, warning: 1, watch: 2 };
  return out.sort((a, b) => order[a.severity] - order[b.severity]);
}

/* ───────────────────────── SERVER ───────────────────────── */
const store = makeStore();
const app = express();
app.use(express.json());

const REGIONS = [...new Set(STATION_DEFS.map((d) => d[1]))].sort();
const scopedStations = (req) => {
  const r = req.query.region;
  const all = store.stations();
  return !r || r === "All regions" ? all : all.filter((s) => s.region === r);
};

app.get("/api/health", (_q, res) => res.json({ ok: true, backend: store.backend }));
app.get("/api/meta", (_q, res) => res.json({ regions: REGIONS, stations: store.stations().length, from: YEAR0, to: YEARN, backend: store.backend }));
app.get("/api/indicators", (_q, res) => res.json(indicators(store.annual())));
app.get("/api/series/annual", (_q, res) => res.json(store.annual()));
app.get("/api/series/stripes", (_q, res) =>
  res.json(store.annual().map((r) => ({ year: r.year, anomaly: r.anomaly, color: anomalyColor(r.anomaly, STRIPE_MIN, STRIPE_MAX) }))));
app.get("/api/analysis/trends", (_q, res) => res.json(trends(store.annual())));
app.get("/api/alerts", (req, res) => res.json(alerts(scopedStations(req), store.annual())));

app.get("/api/stations", (req, res) => {
  const q = (req.query.q || "").toString().toLowerCase();
  const sort = req.query.sort || "anomaly", dir = req.query.dir === "asc" ? 1 : -1;
  let rows = scopedStations(req)
    .filter((s) => s.name.toLowerCase().includes(q) || s.region.toLowerCase().includes(q))
    .map((s) => ({ ...s, color: anomalyColor(s.anomaly, STATION_MIN, STATION_MAX),
      recent: s.series.slice(-36).map((v) => anomalyColor(v, STATION_MIN, STATION_MAX)) }));
  rows.sort((a, b) => {
    const av = a[sort], bv = b[sort];
    return typeof av === "string" ? av.localeCompare(bv) * dir : (av - bv) * dir;
  });
  res.json(rows);
});

app.get("/api/stations/:id", (req, res) => {
  const s = store.station(req.params.id);
  if (!s) return res.status(404).json({ error: "Station not found" });
  const stats = {
    min: Math.min(...s.series), max: Math.max(...s.series),
    color: anomalyColor(s.anomaly, STATION_MIN, STATION_MAX),
    stripes: s.series.map((v) => anomalyColor(v, STATION_MIN, STATION_MAX)),
  };
  res.json({ ...s, stats });
});

app.get("/", (_q, res) => res.type("html").send(PAGE));

if (require.main === module) {
  app.listen(PORT, () => {
    console.log("\n  AETHER — Climate Data Analysis & Monitoring");
    console.log("  Data layer : " + store.backend);
    console.log("  Running at : http://localhost:" + PORT + "\n");
  });
}
module.exports = { app, store, indicators, trends, alerts, annualSeries, anomalyColor };

/* ───────────────────────── FRONTEND (served at /) ─────────────────────────
   Vanilla JS + Chart.js. No build step. Client script avoids backtick
   template literals so it can live safely inside this server file.
   ──────────────────────────────────────────────────────────────────────── */
const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Aether · Climate Monitoring</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@500;600;700&family=Inter:wght@400;500;600;700&family=IBM+Plex+Mono:wght@500;600&display=swap" rel="stylesheet">
<script src="https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.min.js"></script>
<style>
  :root{
    --bg:#0C111E; --bg2:#0F1626; --panel:#141D30; --panel2:#1A2438; --line:#27324A;
    --text:#E9EEF8; --soft:#8C97B2; --faint:#5A647E;
    --accent:#56C6E0; --accentSoft:#13313C;
    --cold:#2166AC; --hot:#B2182B; --warn:#D6604D; --watch:#E0A33D; --good:#4FB286;
    --mono:'IBM Plex Mono',monospace; --disp:'Space Grotesk',sans-serif;
  }
  *{box-sizing:border-box}
  body{margin:0;font-family:'Inter',system-ui,sans-serif;background:var(--bg);color:var(--text);-webkit-font-smoothing:antialiased}
  ::selection{background:rgba(86,198,224,.28)}
  body::before{content:"";position:fixed;inset:0;pointer-events:none;z-index:0;
    background:radial-gradient(900px 500px at 78% -8%, rgba(178,24,43,.10), transparent 60%),
               radial-gradient(800px 500px at 8% 4%, rgba(33,102,172,.12), transparent 60%);}

  header.top{display:flex;justify-content:space-between;align-items:center;gap:16px;padding:16px 26px;
    background:rgba(12,17,30,.86);backdrop-filter:blur(8px);border-bottom:1px solid var(--line);
    position:sticky;top:0;z-index:30;flex-wrap:wrap}
  .brand{display:flex;align-items:center;gap:13px}
  .logo{width:40px;height:40px;border-radius:11px;display:grid;place-items:center;font-size:20px;
    background:linear-gradient(135deg,var(--cold),var(--hot));box-shadow:0 4px 18px rgba(178,24,43,.3)}
  .title{font-family:var(--disp);font-weight:700;font-size:21px;letter-spacing:-.01em}
  .sub{font-size:12px;color:var(--soft);margin-top:1px}
  .top select{font-family:inherit;font-size:13px;font-weight:600;color:var(--text);background:var(--panel);
    border:1px solid var(--line);border-radius:10px;padding:9px 13px;cursor:pointer;outline:none}
  .top select:focus-visible{border-color:var(--accent);box-shadow:0 0 0 3px rgba(86,198,224,.2)}
  .live{display:inline-flex;align-items:center;gap:7px;font-size:11.5px;color:var(--soft);font-family:var(--mono);margin-right:4px}
  .dotlive{width:7px;height:7px;border-radius:99px;background:var(--good);box-shadow:0 0 0 0 rgba(79,178,134,.6);animation:pulse 2.4s infinite}
  @keyframes pulse{0%{box-shadow:0 0 0 0 rgba(79,178,134,.5)}70%{box-shadow:0 0 0 7px rgba(79,178,134,0)}100%{box-shadow:0 0 0 0 rgba(79,178,134,0)}}

  nav.tabs{display:flex;gap:4px;padding:9px 22px 0;background:rgba(12,17,30,.86);border-bottom:1px solid var(--line);
    position:sticky;top:73px;z-index:29;overflow-x:auto;backdrop-filter:blur(8px)}
  .tab{display:inline-flex;align-items:center;gap:7px;font-family:inherit;font-size:13.5px;font-weight:600;
    color:var(--soft);background:none;border:none;cursor:pointer;padding:11px 15px 13px;border-bottom:2.5px solid transparent;white-space:nowrap}
  .tab:hover{color:var(--text)}
  .tab.on{color:var(--accent);border-bottom-color:var(--accent)}
  .tab .cnt{background:var(--hot);color:#fff;font-size:11px;font-weight:700;border-radius:99px;padding:1px 7px}

  main{max-width:1120px;margin:0 auto;padding:24px 22px 64px;position:relative;z-index:1}
  .stack{display:flex;flex-direction:column;gap:18px;animation:fade .35s ease}
  .grid2{display:grid;grid-template-columns:1fr 1fr;gap:18px}
  @keyframes fade{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}

  .panel{background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:18px 20px 14px}
  .panelHead{display:flex;justify-content:space-between;align-items:baseline;gap:12px;margin-bottom:14px;flex-wrap:wrap}
  .panelHead h3{font-family:var(--disp);font-weight:600;font-size:16px;margin:0}
  .panelHead span{font-size:12px;color:var(--soft)}
  .chartWrap{position:relative;height:240px}
  .chartWrap.tall{height:300px}

  /* hero warming stripes */
  .hero{background:var(--panel);border:1px solid var(--line);border-radius:18px;padding:20px 22px 18px;overflow:hidden}
  .heroTop{display:flex;justify-content:space-between;align-items:flex-end;gap:16px;flex-wrap:wrap;margin-bottom:14px}
  .heroTitle{font-family:var(--disp);font-weight:700;font-size:23px;letter-spacing:-.01em}
  .heroCap{font-size:12.5px;color:var(--soft);margin-top:3px;max-width:560px;line-height:1.5}
  .heroNow{text-align:right}
  .heroNow .v{font-family:var(--disp);font-weight:700;font-size:30px}
  .heroNow .l{font-size:11px;color:var(--soft);letter-spacing:.05em;text-transform:uppercase}
  .stripes{display:flex;height:120px;border-radius:8px;overflow:hidden;gap:0}
  .stripes .s{flex:1 1 0;transition:transform .12s}
  .stripes .s:hover{transform:scaleY(1.06)}
  .stripeAxis{display:flex;justify-content:space-between;font-family:var(--mono);font-size:11px;color:var(--faint);margin-top:7px}

  .kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:14px}
  .kpi{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:15px 16px}
  .kpi .l{font-size:11.5px;color:var(--soft);letter-spacing:.04em;text-transform:uppercase}
  .kpi .v{font-family:var(--disp);font-weight:700;font-size:26px;margin-top:6px;font-variant-numeric:tabular-nums}
  .kpi .v small{font-size:13px;color:var(--soft);font-weight:500;font-family:'Inter'}
  .kpi .d{font-size:12px;margin-top:4px;font-family:var(--mono)}
  .kpi .note{font-size:11px;color:var(--faint);margin-top:3px}

  /* stations */
  .toolbar{display:flex;gap:12px;flex-wrap:wrap;align-items:center}
  .search{display:flex;align-items:center;gap:10px;background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:10px 14px;flex:1;min-width:200px}
  .search input{flex:1;border:none;outline:none;font-family:inherit;font-size:14px;color:var(--text);background:none}
  .search input::placeholder{color:var(--faint)}
  .sortsel{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:10px 13px;color:var(--text);font-family:inherit;font-size:13px;font-weight:600;cursor:pointer}
  .stationGrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:14px}
  .stCard{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:15px 16px;cursor:pointer;
    display:flex;flex-direction:column;gap:11px;transition:transform .14s,border-color .14s}
  .stCard:hover{transform:translateY(-2px);border-color:var(--accent)}
  .stTop{display:flex;justify-content:space-between;align-items:flex-start;gap:10px}
  .stName{font-weight:700;font-size:14.5px;line-height:1.25}
  .stRegion{font-size:11.5px;color:var(--soft);margin-top:2px}
  .stVal{font-family:var(--disp);font-weight:700;font-size:22px;font-variant-numeric:tabular-nums;white-space:nowrap}
  .ministripe{display:flex;height:26px;border-radius:5px;overflow:hidden}
  .ministripe i{flex:1}
  .stFoot{display:flex;justify-content:space-between;align-items:center;font-size:11.5px;color:var(--soft);font-family:var(--mono)}
  .badge{display:inline-flex;align-items:center;gap:6px;font-size:11px;font-weight:700;padding:3px 9px;border-radius:999px;letter-spacing:.02em}
  .badge .d{width:6px;height:6px;border-radius:99px}

  .lead{font-size:14px;line-height:1.6;color:var(--soft);margin:0;max-width:780px}

  /* alerts */
  .alHead{display:flex;justify-content:space-between;align-items:flex-end;gap:16px;flex-wrap:wrap}
  .h2{font-family:var(--disp);font-weight:700;font-size:23px;margin:3px 0 0}
  .alList{display:flex;flex-direction:column;gap:11px}
  .alCard{background:var(--panel);border:1px solid var(--line);border-left-width:4px;border-radius:12px;padding:14px 16px;display:flex;gap:14px;align-items:flex-start;cursor:default}
  .alCard.click{cursor:pointer}.alCard.click:hover{border-color:var(--accent)}
  .alIcon{font-size:18px;margin-top:1px}
  .alBody{flex:1;min-width:0}
  .alKind{font-weight:700;font-size:14px}
  .alScope{font-size:12px;color:var(--soft);font-family:var(--mono);margin-top:1px}
  .alMsg{font-size:13px;color:var(--text);margin-top:7px;line-height:1.5}
  .alAction{font-size:12px;color:var(--soft);margin-top:6px;display:flex;gap:6px;align-items:flex-start}
  .alMetric{font-family:var(--disp);font-weight:700;font-size:18px;white-space:nowrap}
  .clear{display:flex;align-items:center;gap:14px;background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:22px 24px;font-size:14px;line-height:1.5}

  /* drawer */
  .drawerBg{position:fixed;inset:0;background:rgba(6,9,17,.6);z-index:50;display:flex;justify-content:flex-end;animation:fade .2s}
  .drawer{width:min(460px,100%);height:100%;background:var(--bg2);overflow-y:auto;padding:24px 22px 40px;position:relative;
    box-shadow:-12px 0 44px rgba(0,0,0,.5);border-left:1px solid var(--line);animation:slide .28s cubic-bezier(.16,1,.3,1)}
  @keyframes slide{from{transform:translateX(40px);opacity:.5}to{transform:none;opacity:1}}
  .x{position:absolute;top:16px;right:16px;width:34px;height:34px;border-radius:9px;border:1px solid var(--line);
    background:var(--panel);color:var(--text);cursor:pointer;display:grid;place-items:center;font-size:16px}
  .dHead{margin:2px 0 18px;padding-right:42px}
  .dName{font-family:var(--disp);font-weight:700;font-size:21px}
  .dMeta{font-size:12.5px;color:var(--soft);font-family:var(--mono);margin-top:3px}
  .dStats{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-bottom:16px}
  .mini{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:12px;text-align:center}
  .miniVal{font-family:var(--disp);font-size:20px;font-weight:700;font-variant-numeric:tabular-nums}
  .miniLbl{font-size:11px;color:var(--soft);margin-top:2px}
  .dSec{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:15px 16px;margin-bottom:13px}
  .dSec h4{font-size:11.5px;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:var(--soft);margin:0 0 11px}
  .facts{display:grid;grid-template-columns:1fr 1fr;gap:11px}
  .fact .l{font-size:11px;color:var(--soft)}
  .fact .v{font-size:13.5px;font-weight:600;font-family:var(--mono)}
  .dwChart{position:relative;height:170px}

  .loading{padding:64px;text-align:center;color:var(--soft);font-family:var(--mono)}
  @media (max-width:820px){.kpis{grid-template-columns:1fr 1fr}}
  @media (max-width:760px){.grid2{grid-template-columns:1fr}main{padding:18px 14px 50px}header.top{padding:13px 16px}nav.tabs{top:69px;padding-left:12px;padding-right:12px}.heroTitle{font-size:20px}}
  @media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
</style>
</head>
<body>
<header class="top">
  <div class="brand">
    <div class="logo">&#127757;</div>
    <div><div class="title">Aether</div><div class="sub">Climate Data Analysis &amp; Monitoring</div></div>
  </div>
  <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
    <span class="live"><span class="dotlive"></span>MONITORING</span>
    <select id="regionFilter" aria-label="Filter stations by region"><option>All regions</option></select>
  </div>
</header>

<nav class="tabs" id="tabs"></nav>
<main id="view"><div class="loading">Acquiring climate record&hellip;</div></main>
<div id="drawer"></div>

<script>
var STATE={tab:"overview",region:"All regions",q:"",sort:"anomaly",dir:"desc"};
var CHARTS=[];
var RAMP=["#053061","#2166AC","#4393C3","#92C5DE","#D1E5F0","#F7F7F7","#FDDBC7","#F4A582","#D6604D","#B2182B","#67001F"];
var COL={text:"#E9EEF8",soft:"#8C97B2",line:"#27324A",faint:"#5A647E",accent:"#56C6E0",cold:"#2166AC",hot:"#B2182B"};
var SEV={critical:{c:"#B2182B",s:"#2A1014",lbl:"Critical",icon:"&#128308;"},warning:{c:"#D6604D",s:"#2A150F",lbl:"Warning",icon:"&#128992;"},watch:{c:"#E0A33D",s:"#2A2110",lbl:"Watch",icon:"&#128993;"}};
var STAT={alert:{c:"#B2182B",s:"#2A1014",lbl:"Alert"},elevated:{c:"#D6604D",s:"#2A150F",lbl:"Elevated"},normal:{c:"#4FB286",s:"#10241C",lbl:"Normal"}};

function api(p){return fetch("/api"+p).then(function(r){return r.json();});}
function destroyCharts(){CHARTS.forEach(function(c){try{c.destroy();}catch(e){}});CHARTS=[];}
function lerpHex(a,b,t){var ah=parseInt(a.slice(1),16),bh=parseInt(b.slice(1),16);var ar=ah>>16,ag=(ah>>8)&255,ab=ah&255,br=bh>>16,bg=(bh>>8)&255,bb=bh&255;var r=Math.round(ar+(br-ar)*t),g=Math.round(ag+(bg-ag)*t),bl=Math.round(ab+(bb-ab)*t);return"#"+((1<<24)+(r<<16)+(g<<8)+bl).toString(16).slice(1);}
function rampColor(t){t=Math.max(0,Math.min(1,t));var x=t*(RAMP.length-1),i=Math.floor(x),f=x-i;return i>=RAMP.length-1?RAMP[RAMP.length-1]:lerpHex(RAMP[i],RAMP[i+1],f);}

Chart.defaults.font.family="'Inter',sans-serif";
Chart.defaults.color=COL.soft;
Chart.defaults.plugins.legend.display=false;
Chart.defaults.maintainAspectRatio=false;
var grid={grid:{color:COL.line,drawTicks:false},border:{display:false},ticks:{font:{size:11}}};
var zeroLine={id:"zeroLine",afterDraw:function(c){if(!c.options._zero)return;var y=c.scales.y;if(!y)return;var yp=y.getPixelForValue(0),ctx=c.ctx;ctx.save();ctx.strokeStyle=COL.faint;ctx.setLineDash([3,3]);ctx.lineWidth=1;ctx.beginPath();ctx.moveTo(c.chartArea.left,yp);ctx.lineTo(c.chartArea.right,yp);ctx.stroke();ctx.restore();}};
Chart.register(zeroLine);
function tip(suffix,pre){return{backgroundColor:"#0A0E18",borderColor:COL.line,borderWidth:1,padding:10,cornerRadius:8,displayColors:false,titleColor:COL.text,bodyColor:COL.text,callbacks:{label:function(c){return(pre||"")+(c.parsed.y!==undefined?c.parsed.y:c.parsed.x)+(suffix||"");}}};}

var TABDEFS=[{id:"overview",label:"Overview",icon:"&#9728;"},{id:"stations",label:"Stations",icon:"&#128225;"},{id:"analysis",label:"Analysis",icon:"&#128200;"},{id:"alerts",label:"Alerts",icon:"&#128680;"}];
function renderTabs(alertCount){var nav=document.getElementById("tabs");nav.innerHTML="";TABDEFS.forEach(function(t){var b=document.createElement("button");b.className="tab"+(STATE.tab===t.id?" on":"");b.innerHTML=t.icon+" "+t.label+(t.id==="alerts"&&alertCount?" <span class='cnt'>"+alertCount+"</span>":"");b.onclick=function(){STATE.tab=t.id;route();};nav.appendChild(b);});}

function route(){destroyCharts();var v=document.getElementById("view");v.innerHTML="<div class='loading'>Loading&hellip;</div>";if(STATE.tab==="overview")return overview(v);if(STATE.tab==="stations")return stations(v);if(STATE.tab==="analysis")return analysis(v);if(STATE.tab==="alerts")return alertsView(v);}

/* ===== OVERVIEW ===== */
function overview(v){
  Promise.all([api("/indicators"),api("/series/stripes"),api("/series/annual"),api("/alerts")]).then(function(r){
    var ind=r[0],stripes=r[1],annual=r[2],al=r[3];
    renderTabs(al.length);
    var stripeHtml=stripes.map(function(s){return "<div class='s' style='background:"+s.color+"' title='"+s.year+":  "+(s.anomaly>=0?"+":"")+s.anomaly+" °C'></div>";}).join("");
    v.innerHTML="<div class='stack'>"+
      "<section class='hero'>"+
        "<div class='heroTop'><div>"+
          "<div class='heroTitle'>A century of warming</div>"+
          "<div class='heroCap'>Each stripe is one year, "+annual[0].year+"&ndash;"+annual[annual.length-1].year+", colored by global temperature anomaly versus the 1951&ndash;1980 baseline. Blue is cooler, red is warmer.</div>"+
        "</div><div class='heroNow'><div class='v' style='color:"+ind.temp.color+"'>"+(ind.temp.value>=0?"+":"")+ind.temp.value+"°C</div><div class='l'>"+ind.year+" anomaly</div></div></div>"+
        "<div class='stripes'>"+stripeHtml+"</div>"+
        "<div class='stripeAxis'><span>"+annual[0].year+"</span><span>1920</span><span>1960</span><span>2000</span><span>"+annual[annual.length-1].year+"</span></div>"+
      "</section>"+
      "<div class='kpis'>"+
        kpi("Global temp anomaly",(ind.temp.value>=0?"+":"")+ind.temp.value,"°C",delta(ind.temp.delta,"°C",true),"")+
        kpi("Atmospheric CO₂",ind.co2.value,"ppm",delta(ind.co2.delta,"ppm",true),"")+
        kpi("Sea level rise",ind.seaLevel.value,"mm",null,ind.seaLevel.note)+
        kpi("Arctic sea ice",ind.seaIce.value,"M km²",null,ind.seaIce.note)+
      "</div>"+
      panel("CO₂ &amp; temperature, "+annual[0].year+"&ndash;"+annual[annual.length-1].year,"The two curves rise together — the core fingerprint of human-driven warming","<div class='chartWrap tall'><canvas id='cDual'></canvas></div>")+
    "</div>";
    CHARTS.push(new Chart(document.getElementById("cDual"),{
      data:{labels:annual.map(function(a){return a.year;}),datasets:[
        {type:"line",label:"Temp anomaly",yAxisID:"y",data:annual.map(function(a){return a.anomaly;}),borderColor:COL.hot,backgroundColor:"rgba(178,24,43,.12)",borderWidth:2,fill:true,tension:.25,pointRadius:0},
        {type:"line",label:"CO₂",yAxisID:"y1",data:annual.map(function(a){return a.co2;}),borderColor:COL.cold,borderWidth:2,fill:false,tension:.25,pointRadius:0}
      ]},
      options:{_zero:true,interaction:{mode:"index",intersect:false},
        scales:{x:Object.assign({},grid,{ticks:{maxTicksLimit:8,font:{size:11}}}),
          y:Object.assign({position:"left",title:{display:true,text:"°C anomaly",color:COL.hot}},grid),
          y1:Object.assign({position:"right",title:{display:true,text:"CO₂ ppm",color:COL.cold},grid:{drawOnChartArea:false}},grid)},
        plugins:{legend:{display:true,labels:{color:COL.soft,usePointStyle:true,boxWidth:8}},
          tooltip:{backgroundColor:"#0A0E18",borderColor:COL.line,borderWidth:1,padding:10,cornerRadius:8}}}
    }));
  });
}

/* ===== STATIONS ===== */
function stations(v){
  var qs="/stations?region="+encodeURIComponent(STATE.region)+"&q="+encodeURIComponent(STATE.q)+"&sort="+STATE.sort+"&dir="+STATE.dir;
  Promise.all([api(qs),api("/alerts")]).then(function(r){
    var rows=r[0];renderTabs(r[1].length);
    var cards=rows.map(function(s){
      var st=STAT[s.status];
      var strip=s.recent.map(function(c){return "<i style='background:"+c+"'></i>";}).join("");
      return "<div class='stCard' data-id='"+s.id+"'>"+
        "<div class='stTop'><div><div class='stName'>"+s.name+"</div><div class='stRegion'>"+s.region+"</div></div>"+
        "<div class='stVal' style='color:"+s.color+"'>"+(s.anomaly>=0?"+":"")+s.anomaly+"°</div></div>"+
        "<div class='ministripe'>"+strip+"</div>"+
        "<div class='stFoot'>"+badge(st.lbl,st.c,st.s,true)+"<span>"+s.co2+" ppm</span></div>"+
      "</div>";
    }).join("");
    if(!rows.length)cards="<div class='clear'>No stations match this view.</div>";
    v.innerHTML="<div class='stack'>"+
      "<div class='toolbar'>"+
        "<div class='search'>&#128269;<input id='q' placeholder='Search station or region…' value=\""+STATE.q+"\"></div>"+
        "<select class='sortsel' id='sortsel'>"+
          opt("anomaly:desc","Hottest first")+opt("anomaly:asc","Coolest first")+
          opt("decadeRate:desc","Fastest warming")+opt("name:asc","Name A–Z")+
        "</select>"+
      "</div>"+
      "<div class='stationGrid'>"+cards+"</div>"+
    "</div>";
    var q=document.getElementById("q");
    q.oninput=function(){STATE.q=q.value;var p=q.value.length;stations(v);setTimeout(function(){var n=document.getElementById("q");if(n){n.focus();n.setSelectionRange(p,p);}},0);};
    var ss=document.getElementById("sortsel");ss.value=STATE.sort+":"+STATE.dir;
    ss.onchange=function(){var parts=ss.value.split(":");STATE.sort=parts[0];STATE.dir=parts[1];stations(v);};
    Array.prototype.forEach.call(v.querySelectorAll(".stCard"),function(c){c.onclick=function(){openDrawer(c.getAttribute("data-id"));};});
  });
}
function opt(val,label){return "<option value='"+val+"'"+(STATE.sort+":"+STATE.dir===val?" selected":"")+">"+label+"</option>";}

/* ===== ANALYSIS ===== */
function analysis(v){
  Promise.all([api("/analysis/trends"),api("/series/annual"),api("/alerts")]).then(function(r){
    var t=r[0],annual=r[1];renderTabs(r[2].length);
    v.innerHTML="<div class='stack'>"+
      "<p class='lead'>Quantifying the record. Warming rates come from ordinary least-squares regression on the annual anomaly series; the correlation measures how tightly CO₂ and temperature move together.</p>"+
      "<div class='kpis'>"+
        kpi("Warming rate · full record","+"+t.fullRate,"°C/decade",null,annual[0].year+"–"+annual[annual.length-1].year)+
        kpi("Warming rate · last 30 yrs","+"+t.recentRate,"°C/decade",accel(t.recentRate,t.fullRate),"acceleration vs full record")+
        kpi("CO₂ ↔ temp correlation",t.correlation,"r",null,"Pearson · R² of trend = "+t.r2)+
        kpi("Total warming since "+annual[0].year,"+"+t.totalWarming,"°C",null,"observed anomaly change")+
      "</div>"+
      "<div class='grid2'>"+
        panel("Temperature anomaly + linear trend","Annual values with the fitted warming line","<div class='chartWrap'><canvas id='cReg'></canvas></div>")+
        panel("Decade averages","Mean anomaly per decade, on the warming scale","<div class='chartWrap'><canvas id='cDec'></canvas></div>")+
      "</div>"+
      panel("CO₂ vs. temperature anomaly","Each point is one year — correlation r = "+t.correlation,"<div class='chartWrap tall'><canvas id='cScat'></canvas></div>")+
    "</div>";
    var trendData=annual.map(function(a){return t.regression.slope*a.year+t.regression.intercept;});
    CHARTS.push(new Chart(document.getElementById("cReg"),{
      data:{labels:annual.map(function(a){return a.year;}),datasets:[
        {type:"line",data:annual.map(function(a){return a.anomaly;}),borderColor:"rgba(140,151,178,.5)",borderWidth:1.5,pointRadius:0,tension:.2,fill:false},
        {type:"line",data:trendData,borderColor:COL.hot,borderWidth:2.5,pointRadius:0,borderDash:[5,4]}
      ]},
      options:{_zero:true,scales:{x:Object.assign({},grid,{ticks:{maxTicksLimit:7,font:{size:11}}}),y:Object.assign({title:{display:true,text:"°C"}},grid)},plugins:{tooltip:tip(" °C")}}
    }));
    CHARTS.push(new Chart(document.getElementById("cDec"),{
      type:"bar",
      data:{labels:t.decades.map(function(d){return d.decade;}),datasets:[{data:t.decades.map(function(d){return d.avg;}),backgroundColor:t.decades.map(function(d){return rampColor((d.avg-(-0.5))/(1.4-(-0.5)));}),borderRadius:4,maxBarSize:30}]},
      options:{_zero:true,scales:{x:Object.assign({},grid,{ticks:{font:{size:10},maxRotation:45,minRotation:45}}),y:Object.assign({title:{display:true,text:"°C"}},grid)},plugins:{tooltip:tip(" °C")}}
    }));
    CHARTS.push(new Chart(document.getElementById("cScat"),{
      type:"scatter",
      data:{datasets:[{data:t.scatter,pointBackgroundColor:t.scatter.map(function(p){return rampColor((p.y-(-0.5))/(1.4-(-0.5)));}),pointRadius:4,pointHoverRadius:6}]},
      options:{scales:{x:Object.assign({title:{display:true,text:"CO₂ (ppm)"}},grid),y:Object.assign({title:{display:true,text:"Temp anomaly (°C)"}},grid)},
        plugins:{tooltip:{backgroundColor:"#0A0E18",borderColor:COL.line,borderWidth:1,padding:10,cornerRadius:8,displayColors:false,callbacks:{label:function(c){return c.parsed.x+" ppm · "+(c.parsed.y>=0?"+":"")+c.parsed.y+" °C";}}}}}
    }));
  });
}

/* ===== ALERTS ===== */
function alertsView(v){
  api("/alerts").then(function(list){
    renderTabs(list.length);
    var head="<div class='alHead'><div><div style='font-size:11px;font-weight:700;letter-spacing:.09em;text-transform:uppercase;color:var(--soft)'>Active monitoring alerts</div>"+
      "<h2 class='h2'>"+list.length+" condition"+(list.length===1?"":"s")+" flagged</h2></div>"+
      "<div style='display:flex;gap:8px'>"+badge("Critical",SEV.critical.c,SEV.critical.s,true)+badge("Warning",SEV.warning.c,SEV.warning.s,true)+badge("Watch",SEV.watch.c,SEV.watch.s,true)+"</div></div>"+
      "<p class='lead'>Conditions are evaluated server-side against fixed thresholds: station anomalies (≥1.2 °C elevated, ≥2.0 °C alert), warming rate (≥0.30 °C/decade), and global CO₂ / temperature milestones.</p>";
    if(!list.length){v.innerHTML="<div class='stack'>"+head+"<div class='clear'>&#9989; <div><b>All clear in this view.</b><br><span style='color:var(--soft)'>No stations or indicators are breaching thresholds.</span></div></div></div>";return;}
    var cards=list.map(function(a){
      var s=SEV[a.severity];var click=a.stationId?" click":"";
      return "<div class='alCard"+click+"' "+(a.stationId?"data-id='"+a.stationId+"'":"")+" style='border-left-color:"+s.c+"'>"+
        "<div class='alIcon'>"+s.icon+"</div>"+
        "<div class='alBody'><div class='alKind'>"+a.kind+"</div><div class='alScope'>"+a.scope+"</div>"+
          "<div class='alMsg'>"+a.message+"</div>"+
          "<div class='alAction'>&#129520; <span>"+a.action+"</span></div></div>"+
        "<div style='text-align:right'>"+badge(s.lbl,s.c,s.s,false)+"<div class='alMetric' style='color:"+s.c+";margin-top:8px'>"+a.metric+"</div></div>"+
      "</div>";
    }).join("");
    v.innerHTML="<div class='stack'>"+head+"<div class='alList'>"+cards+"</div></div>";
    Array.prototype.forEach.call(v.querySelectorAll(".alCard.click"),function(c){c.onclick=function(){openDrawer(c.getAttribute("data-id"));};});
  });
}

/* ===== DRAWER ===== */
function openDrawer(id){
  api("/stations/"+id).then(function(s){
    var st=STAT[s.status];
    var months=s.series.length;
    var labels=s.series.map(function(_,i){var d=new Date();d.setMonth(d.getMonth()-(months-1-i));return (d.getMonth()+1)+"/"+String(d.getFullYear()).slice(2);});
    var stripeHtml=s.stats.stripes.map(function(c){return "<i style='background:"+c+";flex:1'></i>";}).join("");
    var html="<div class='drawerBg' id='dbg'><aside class='drawer' role='dialog'>"+
      "<button class='x' id='dx'>&times;</button>"+
      "<div class='dHead'><div class='dName'>"+s.name+"</div><div class='dMeta'>"+s.region+" &middot; "+fmtCoord(s.lat,s.lon)+" &middot; "+s.elev+" m</div></div>"+
      "<div class='dStats'>"+
        "<div class='mini'><div class='miniVal' style='color:"+s.stats.color+"'>"+(s.anomaly>=0?"+":"")+s.anomaly+"°</div><div class='miniLbl'>Anomaly</div></div>"+
        "<div class='mini'><div class='miniVal' style='color:"+COL.cold+"'>"+s.co2+"</div><div class='miniLbl'>CO₂ ppm</div></div>"+
        "<div class='mini'><div class='miniVal' style='color:"+st.c+"'>+"+s.decadeRate.toFixed(2)+"</div><div class='miniLbl'>°C/decade</div></div>"+
      "</div>"+
      "<div style='margin-bottom:13px'>"+badge(st.lbl+" status",st.c,st.s,true)+"</div>"+
      "<div class='dSec'><h4>60-month anomaly trace</h4><div class='dwChart'><canvas id='dwLine'></canvas></div></div>"+
      "<div class='dSec'><h4>Warming stripes · station</h4><div style='display:flex;height:40px;border-radius:6px;overflow:hidden'>"+stripeHtml+"</div></div>"+
      "<div class='dSec'><h4>Station detail</h4><div class='facts'>"+
        fact("Latitude",s.lat.toFixed(2)+"°")+fact("Longitude",s.lon.toFixed(2)+"°")+
        fact("Elevation",s.elev+" m")+fact("Region",s.region)+
        fact("Range (5 yr)",s.stats.min.toFixed(2)+"° → "+s.stats.max.toFixed(2)+"°")+fact("Series",months+" months")+
      "</div></div>"+
    "</aside></div>";
    var d=document.getElementById("drawer");d.innerHTML=html;
    document.getElementById("dx").onclick=closeDrawer;
    document.getElementById("dbg").onclick=function(e){if(e.target.id==="dbg")closeDrawer();};
    new Chart(document.getElementById("dwLine"),{
      type:"line",
      data:{labels:labels,datasets:[{data:s.series,borderColor:s.stats.color,backgroundColor:"rgba(214,96,77,.10)",borderWidth:2,fill:true,tension:.25,pointRadius:0}]},
      options:{_zero:true,scales:{x:Object.assign({},grid,{ticks:{maxTicksLimit:6,font:{size:10}}}),y:Object.assign({title:{display:true,text:"°C"}},grid)},plugins:{tooltip:tip(" °C")}}
    });
  });
}
function closeDrawer(){document.getElementById("drawer").innerHTML="";}

/* ===== helpers ===== */
function kpi(label,val,unit,deltaHtml,note){
  return "<div class='kpi'><div class='l'>"+label+"</div>"+
    "<div class='v'>"+val+" <small>"+unit+"</small></div>"+
    (deltaHtml?"<div class='d'>"+deltaHtml+"</div>":"")+
    (note?"<div class='note'>"+note+"</div>":"")+"</div>";
}
function delta(val,unit,warmBad){
  var up=val>=0;var color=up?(warmBad?"var(--hot)":"var(--good)"):(warmBad?"var(--good)":"var(--hot)");
  return "<span style='color:"+color+"'>"+(up?"&#9650; +":"&#9660; ")+val+" "+unit+" vs prev yr</span>";
}
function accel(recent,full){var x=(recent/full);return "<span style='color:var(--hot)'>&#9650; "+x.toFixed(1)+"× the full-record rate</span>";}
function badge(text,color,soft,dot){return "<span class='badge' style='color:"+color+";background:"+soft+"'>"+(dot?"<span class='d' style='background:"+color+"'></span>":"")+text+"</span>";}
function fact(l,v){return "<div class='fact'><div class='l'>"+l+"</div><div class='v'>"+v+"</div></div>";}
function fmtCoord(lat,lon){return Math.abs(lat).toFixed(1)+"°"+(lat>=0?"N":"S")+" "+Math.abs(lon).toFixed(1)+"°"+(lon>=0?"E":"W");}

/* ===== boot ===== */
api("/meta").then(function(m){
  var sel=document.getElementById("regionFilter");
  m.regions.forEach(function(r){var o=document.createElement("option");o.textContent=r;sel.appendChild(o);});
  sel.onchange=function(){STATE.region=sel.value;route();};
  route();
});
</script>
</body>
</html>`;
