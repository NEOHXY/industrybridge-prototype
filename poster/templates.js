// IndustryBridge poster templates (#16, plan 8.7.4). No dependencies; works in any modern browser.
// The AI draws only a text-free background; every word here is real HTML text set by a template,
// so it is always spelt right, stays editable, and the facts come straight from the database.
//
//   import { renderPoster, POSTER_FONTS_URL, TEMPLATES, FORMATS } from "./poster/templates.js";
//   el.innerHTML = renderPoster(data, { template: "editorial", format: "square" });
//
// data = { headline, tagline, kicker, image, palette: ["#hex", ...], icons: ["rocket", ...],
//          facts: { dates, register_by, prize, format, host, sponsors, link } }   (any fact may be missing)
//   drawn: true when the image is a code background (poster/backgrounds.js): kept in full colour

export const TEMPLATES = {
  swiss: "Swiss grid",
  editorial: "Editorial",
  riso: "Risograph",
  block: "Bold block",
  songket: "Songket modern",
};
export const FORMATS = { square: [1080, 1080], story: [1080, 1920], a4: [2480, 3508] };
export const POSTER_FONTS_URL = "https://fonts.googleapis.com/css2?family=Archivo+Black&family=Bebas+Neue&family=DM+Serif+Display:ital@0;1&family=Inter:wght@400;500;600;700;800&family=JetBrains+Mono:wght@500&family=Playfair+Display:wght@700;900&display=swap";

// ---------- colour helpers ----------
const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const lum = (h) => {
  const c = hexRgb(h).map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
export const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const sat = (h) => { const [r, g, b] = hexRgb(h); const mx = Math.max(r, g, b), mn = Math.min(r, g, b); return mx ? (mx - mn) / mx : 0; };
const mix = (a, b, t) => "#" + hexRgb(a).map((v, i) => Math.round(v + (hexRgb(b)[i] - v) * t).toString(16).padStart(2, "0")).join("");
const valid = (h) => /^#[0-9a-f]{6}$/i.test(h ?? "");

/** dark / accent / light roles from the brief palette, fixed so text always reads (WCAG 4.5:1). */
export function roles(palette = []) {
  const p = palette.filter(valid);
  while (p.length < 3) p.push(["#14213D", "#F4A261", "#F4F1EA"][p.length]);
  const byLum = [...p].sort((a, b) => lum(a) - lum(b));
  let dark = byLum[0], light = byLum[byLum.length - 1];
  if (lum(dark) > 0.06) dark = mix(dark, "#000000", 0.55);          // deep enough for white text
  if (lum(light) < 0.75) light = mix(light, "#FFFFFF", 0.82);       // pale enough for dark text
  const accent = [...p].sort((a, b) => sat(b) - sat(a))[0];
  const onAccent = contrast("#FFFFFF", accent) >= contrast("#111111", accent) ? "#FFFFFF" : "#111111";
  // accent used as text on dark / light backgrounds only where it reads; else fall back
  const accentOnDark = contrast(accent, dark) >= 4.5 ? accent : mix(accent, "#FFFFFF", 0.45);
  const accentOnLight = contrast(accent, light) >= 4.5 ? accent : mix(accent, "#000000", 0.45);
  return { dark, light, accent, onAccent, accentOnDark, accentOnLight };
}

// ---------- text helpers ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
/** Headline size in container-width units, so long titles shrink instead of overflowing. */
function fit(text, maxCq, minCq, charsAtMax) {
  const words = String(text).split(/\s+/);
  const longest = Math.max(...words.map((w) => w.length), 1);
  const byWord = (maxCq * charsAtMax) / Math.max(longest, charsAtMax);         // longest word fits one line
  const byTotal = maxCq * Math.sqrt(charsAtMax * 2.2 / Math.max(String(text).length, charsAtMax * 2.2));
  return Math.max(minCq, Math.min(maxCq, byWord, byTotal)).toFixed(2);
}
const short = (link) => String(link ?? "").replace(/^https?:\/\//, "");
const dateParts = (f) => [f.dates, f.register_by].filter(Boolean);
const prizeBig = (prize) => { const m = /^(RM\s?[\d,]+)(.*)$/.exec(prize ?? ""); return m ? { big: m[1], small: m[2].trim() } : null; };

const ICON_PATHS = {   // a few Lucide-style strokes (ISC licence shapes, simplified)
  rocket: "M5 15c-1.5 1.3-2 5-2 5s3.7-.5 5-2c.7-.8.7-2.1-.1-2.9a2.1 2.1 0 0 0-2.9-.1zM12 15l-3-3a22 22 0 0 1 2-4A12.9 12.9 0 0 1 22 2c0 2.7-.8 7.5-6 11a22 22 0 0 1-4 2zM9 12H4s.6-3 2-4c1.6-1.1 5 0 5 0M12 15v5s3-.6 4-2c1.1-1.6 0-5 0-5",
  lightbulb: "M15 14c.2-1 .7-1.7 1.5-2.5A5 5 0 0 0 18 8 6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5M9 18h6M10 22h4",
  code: "M16 18l6-6-6-6M8 6l-6 6 6 6",
  cpu: "M4 4h16v16H4zM9 9h6v6H9zM15 2v2M15 20v2M2 15h2M2 9h2M20 15h2M20 9h2M9 2v2M9 20v2",
  globe: "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zM2 12h20M12 2a15 15 0 0 1 0 20M12 2a15 15 0 0 0 0 20",
  users: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8",
  trophy: "M6 9H4.5a2.5 2.5 0 0 1 0-5H6M18 9h1.5a2.5 2.5 0 0 0 0-5H18M4 22h16M10 14.7V17c0 .6-.5 1-1 1.2C7.8 18.8 7 20.2 7 22M14 14.7V17c0 .6.5 1 1 1.2 1.2.6 2 2 2 3.8M18 2H6v7a6 6 0 0 0 12 0z",
  calendar: "M3 4h18v18H3zM16 2v4M8 2v4M3 10h18",
  "map-pin": "M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 0 1 16 0zM12 7a3 3 0 1 0 0 6 3 3 0 0 0 0-6z",
  leaf: "M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.5 19 2c1 2 2 4.2 2 8 0 5.5-4.8 10-10 10zM2 21c0-3 1.9-5.4 5.1-6",
  "heart-pulse": "M19 14c1.5-1.5 3-3.2 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.8 0-3 .5-4.5 2-1.5-1.5-2.7-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4 3 5.5l7 7zM3.2 12h5.3l1-2 3 4 1-2h7.3",
  "graduation-cap": "M22 10L12 5 2 10l10 5 10-5zM6 12v5c3 3 9 3 12 0v-5",
  factory: "M2 20V8l6 4V8l6 4V4h8v16zM17 16h1M12 16h1M7 16h1",
  wrench: "M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.8-3.8a6 6 0 0 1-7.9 7.9l-6.9 6.9a2.1 2.1 0 0 1-3-3l6.9-6.9a6 6 0 0 1 7.9-7.9z",
  sparkles: "M12 3l1.9 5.8L20 10l-6.1 1.2L12 17l-1.9-5.8L4 10l6.1-1.2zM5 3v4M3 5h4M19 17v4M17 19h4",
  brain: "M12 5a3 3 0 1 0-6 .1 4 4 0 0 0-2.5 5.8A4 4 0 0 0 6 18a4 4 0 0 0 6 1.5zM12 5a3 3 0 1 1 6 .1 4 4 0 0 1 2.5 5.8A4 4 0 0 1 18 18a4 4 0 0 1-6 1.5zM12 5v14",
  camera: "M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3zM12 10a3 3 0 1 0 0 6 3 3 0 0 0 0-6z",
  music: "M9 18V5l12-2v13M6 15a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM18 13a3 3 0 1 0 0 6 3 3 0 0 0 0-6z",
  ship: "M2 21c.6.5 1.2 1 2.5 1 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1s1.2 1 2.5 1c2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1M19.4 18.5L22 12H2l2.6 6.5M12 12V2M12 2l7 7H5z",
  landmark: "M3 22h18M6 18v-7M10 18v-7M14 18v-7M18 18v-7M12 2l8 5H4z",
};
const icon = (name, color) => ICON_PATHS[name]
  ? `<svg class="ibp-ico" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${ICON_PATHS[name]}"/></svg>` : "";

// ---------- shared CSS ----------
export const POSTER_CSS = `
.ibp{position:relative;overflow:hidden;container-type:size;font-family:Inter,system-ui,sans-serif;-webkit-font-smoothing:antialiased;box-sizing:border-box}
.ibp *{box-sizing:border-box;margin:0}
.ibp-img{background-size:cover;background-position:center}
.ibp-ico{width:100%;height:100%;display:block}
.ibp-mono{font-family:"JetBrains Mono",ui-monospace,monospace;letter-spacing:.02em}
.ibp-caps{text-transform:uppercase;letter-spacing:.14em;font-weight:700}
.ibp-grain::after{content:"";position:absolute;inset:0;pointer-events:none;opacity:.22;mix-blend-mode:multiply;
  background-image:url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='200' height='200'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='.9' numOctaves='2' stitchTiles='stitch'/><feColorMatrix values='0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 .9 0'/></filter><rect width='200' height='200' filter='url(%23n)'/></svg>")}
`;

// ---------- templates ----------
function swiss(d, r, tall) {
  const f = d.facts ?? {}; const pz = prizeBig(f.prize);
  const imgH = tall ? 46 : 46;
  return `<div class="ibp ibp-swiss" style="background:${r.light};color:#111">
  <div class="ibp-img" style="position:absolute;left:0;top:0;width:100%;height:${imgH}cqh;background-image:url('${esc(d.image)}')"></div>
  <div style="position:absolute;left:0;top:${imgH}cqh;width:100%;height:1.4cqw;background:${r.accent}"></div>
  <div style="position:absolute;left:6cqw;top:5cqw;padding:1.2cqw 2cqw;background:${r.light}" class="ibp-caps ibp-mono"><span style="font-size:2.1cqw;color:#111">${esc(d.kicker ?? "Hackathon")}</span></div>
  <div style="position:absolute;left:6cqw;right:6cqw;top:calc(${imgH}cqh + 5cqw);bottom:6cqw;display:flex;flex-direction:column;gap:${tall ? 3.2 : 2.2}cqw">
    <h1 style="font:800 ${fit(d.headline, tall ? 13 : 9.6, 5, 9)}cqw/0.92 Inter,sans-serif;letter-spacing:-.045em;color:#111">${esc(d.headline)}</h1>
    ${d.tagline ? `<p style="font:500 ${tall ? 3.6 : 2.8}cqw/1.3 Inter,sans-serif;color:#333;max-width:80cqw">${esc(d.tagline)}</p>` : ""}
    <div style="margin-top:auto;display:grid;grid-template-columns:1fr ${pz ? "auto" : ""};gap:4cqw;align-items:end;border-top:.35cqw solid #111;padding-top:2.4cqw">
      <div style="display:flex;flex-direction:column;gap:1cqw;font:600 ${tall ? 3 : 2.3}cqw/1.3 Inter,sans-serif">
        ${dateParts(f).map((x) => `<span>${esc(x)}</span>`).join("")}
        ${[f.format, f.host].filter(Boolean).length ? `<span style="font-weight:500;color:#444">${esc([f.format, f.host].filter(Boolean).join(" · "))}</span>` : ""}
      </div>
      ${pz ? `<div style="text-align:right"><div style="font:800 ${tall ? 9 : 6.6}cqw/1 Inter,sans-serif;letter-spacing:-.04em;color:${r.accentOnLight}">${esc(pz.big)}</div><div class="ibp-caps" style="font-size:${tall ? 2.2 : 1.7}cqw;color:#333">${esc(pz.small || "prize")}</div></div>` : ""}
    </div>
    <div style="display:flex;justify-content:space-between;gap:3cqw;font-size:${tall ? 2.3 : 1.75}cqw;color:#333" class="ibp-mono"><span>${esc(f.sponsors ?? "")}</span><span>${esc(short(f.link))}</span></div>
  </div>
</div>`;
}

function editorial(d, r, tall) {
  const f = d.facts ?? {};
  return `<div class="ibp ibp-editorial" style="background:${r.dark};color:#fff">
  <div class="ibp-img" style="position:absolute;inset:0;background-image:url('${esc(d.image)}')"></div>
  <div style="position:absolute;inset:0;background:linear-gradient(180deg,rgba(0,0,0,.35) 0%,rgba(0,0,0,0) 22%,rgba(0,0,0,0) 38%,${r.dark}E6 66%,${r.dark} 100%)"></div>
  <div style="position:absolute;left:7cqw;right:7cqw;top:6cqw;display:flex;justify-content:space-between;align-items:center" class="ibp-caps">
    <span style="font-size:2cqw;color:#fff">${esc(d.kicker ?? "Hackathon")}</span><span style="font-size:2cqw;color:#fff">${esc(f.format ?? "")}</span></div>
  <div style="position:absolute;left:7cqw;right:7cqw;bottom:7cqw;display:flex;flex-direction:column;gap:${tall ? 3.4 : 2.2}cqw">
    <div style="width:12cqw;height:.5cqw;background:${r.accentOnDark}"></div>
    <h1 style="font:400 ${fit(d.headline, tall ? 14 : 10.5, 5.5, 8)}cqw/0.98 'DM Serif Display',Georgia,serif;letter-spacing:-.01em;color:#fff">${esc(d.headline)}</h1>
    ${d.tagline ? `<p style="font:italic 400 ${tall ? 4 : 3}cqw/1.3 'DM Serif Display',Georgia,serif;color:#fff;opacity:.92">${esc(d.tagline)}</p>` : ""}
    <div style="border-top:.2cqw solid rgba(255,255,255,.55);padding-top:2.2cqw;display:grid;grid-template-columns:1fr 1fr;gap:1.4cqw 4cqw;font:500 ${tall ? 2.9 : 2.15}cqw/1.35 Inter,sans-serif">
      ${[f.dates, f.register_by, f.prize, f.host].filter(Boolean).map((x, i) => `<span style="color:${x === f.prize ? r.accentOnDark : "#fff"};font-weight:${x === f.prize ? 700 : 500}">${esc(x)}</span>`).join("")}
    </div>
    <div style="display:flex;justify-content:space-between;gap:3cqw;font-size:${tall ? 2.2 : 1.7}cqw;color:#fff;opacity:.85" class="ibp-mono"><span>${esc(f.sponsors ?? "")}</span><span>${esc(short(f.link))}</span></div>
  </div>
</div>`;
}

function riso(d, r, tall) {
  const f = d.facts ?? {}; const pz = prizeBig(f.prize);
  const paper = mix(r.light, "#F3EBDD", 0.6);
  const ink = r.dark, ink2 = r.accent;
  const size = fit(d.headline.toUpperCase(), tall ? 15 : 11.5, 6, 7);
  return `<div class="ibp ibp-riso ibp-grain" style="background:${paper};color:${ink}">
  <div style="position:absolute;right:${tall ? 8 : 6}cqw;top:${tall ? 8 : 6}cqw;width:${tall ? 84 : 46}cqw;height:${tall ? 84 : 46}cqw;border-radius:50%;overflow:hidden;background:${ink2}">
    <div class="ibp-img" style="position:absolute;inset:0;background-image:url('${esc(d.image)}');${d.drawn ? "" : "filter:grayscale(1) contrast(1.25);mix-blend-mode:multiply"}"></div>
  </div>
  <div style="position:absolute;left:6cqw;top:${tall ? 8 : 6}cqw" class="ibp-caps ibp-mono"><span style="font-size:2.2cqw;color:${ink}">${esc(d.kicker ?? "Hackathon")}</span></div>
  <div style="position:absolute;left:6cqw;right:6cqw;bottom:6cqw;display:flex;flex-direction:column;gap:${tall ? 3 : 2}cqw">
    <h1 style="position:relative;font:400 ${size}cqw/0.9 'Archivo Black',Inter,sans-serif;text-transform:uppercase;letter-spacing:-.02em;color:${ink};text-shadow:.7cqw .6cqw 0 ${ink2}">${esc(d.headline)}</h1>
    ${d.tagline ? `<p style="font:600 ${tall ? 3.6 : 2.7}cqw/1.3 Inter,sans-serif;color:${ink};max-width:${tall ? 88 : 60}cqw">${esc(d.tagline)}</p>` : ""}
    <div style="display:flex;flex-wrap:wrap;gap:1.4cqw 1.4cqw;font:700 ${tall ? 2.9 : 2.1}cqw/1 Inter,sans-serif">
      ${[...dateParts(f), f.format].filter(Boolean).map((x) => `<span style="border:.35cqw solid ${ink};border-radius:99cqw;padding:1.1cqw 2.2cqw;color:${ink}">${esc(x)}</span>`).join("")}
      ${pz ? `<span style="background:${ink};color:${paper};border-radius:99cqw;padding:1.45cqw 2.6cqw">${esc(f.prize)}</span>` : ""}
    </div>
    <div style="display:flex;justify-content:space-between;gap:3cqw;font-size:${tall ? 2.2 : 1.7}cqw;color:${ink}" class="ibp-mono"><span>${esc([f.host, f.sponsors].filter(Boolean).join(" · "))}</span><span>${esc(short(f.link))}</span></div>
  </div>
</div>`;
}

function block(d, r, tall, ratio = 1) {
  const f = d.facts ?? {}; const pz = prizeBig(f.prize);
  const ih = ratio < 1.6 ? 44 : 52;   // A4 is shorter than a story: less image, same text
  const clip = tall ? "polygon(0 0,100% 0,100% 100%,0 82%)" : "polygon(28% 0,100% 0,100% 100%,0 100%)";
  return `<div class="ibp ibp-block" style="background:${r.dark};color:#fff">
  <div class="ibp-img" style="position:absolute;${tall ? "left:0;top:0;width:100%;height:${ih}cqh" : "right:0;top:0;width:58cqw;height:100%"};background-image:url('${esc(d.image)}');clip-path:${clip}"></div>
  <div style="position:absolute;${tall ? "left:0;top:0;width:100%;height:${ih}cqh" : "right:0;top:0;width:58cqw;height:100%"};background:${r.accent};mix-blend-mode:multiply;opacity:.25;clip-path:${clip}"></div>
  ${pz ? `<div style="position:absolute;${tall ? "right:7cqw;top:calc(${ih}cqh - 16cqw)" : "right:6cqw;bottom:6cqw"};width:${tall ? 30 : 22}cqw;height:${tall ? 30 : 22}cqw;border-radius:50%;background:${r.accent};color:${r.onAccent};display:flex;flex-direction:column;align-items:center;justify-content:center;transform:rotate(-10deg);text-align:center">
    <div style="font:400 ${tall ? 7.5 : 5.4}cqw/1 'Bebas Neue',sans-serif">${esc(pz.big)}</div><div class="ibp-caps" style="font-size:${tall ? 2.1 : 1.5}cqw">${esc(pz.small || "prize")}</div></div>` : ""}
  <div style="position:absolute;left:6cqw;${tall ? "right:6cqw;top:${ih + 4}cqh;bottom:6cqw" : "width:46cqw;top:6cqw;bottom:6cqw"};display:flex;flex-direction:column;gap:${tall ? 3 : 2.2}cqw">
    <span class="ibp-caps" style="font-size:${tall ? 2.6 : 2}cqw;color:${r.accentOnDark}">${esc(d.kicker ?? "Hackathon")}</span>
    <h1 style="font:400 ${fit(d.headline.toUpperCase(), tall ? 19 : 12.5, 7, 7)}cqw/0.86 'Bebas Neue',Impact,sans-serif;letter-spacing:.005em;color:#fff;text-transform:uppercase">${esc(d.headline)}</h1>
    ${d.tagline ? `<p style="font:500 ${tall ? 3.5 : 2.4}cqw/1.35 Inter,sans-serif;color:#fff;opacity:.9">${esc(d.tagline)}</p>` : ""}
    <div style="margin-top:auto;display:flex;flex-direction:column;gap:1.2cqw;font:600 ${tall ? 3 : 2.1}cqw/1.3 Inter,sans-serif">
      ${[...dateParts(f), f.format, f.host].filter(Boolean).map((x) => `<span style="color:#fff">${esc(x)}</span>`).join("")}
      ${(d.icons ?? []).length ? `<div style="display:flex;gap:2cqw;margin-top:1cqw">${d.icons.map((i) => `<span style="width:${tall ? 6 : 4.4}cqw;height:${tall ? 6 : 4.4}cqw">${icon(i, r.accentOnDark)}</span>`).join("")}</div>` : ""}
      <span class="ibp-mono" style="font-size:${tall ? 2.2 : 1.6}cqw;color:#fff;opacity:.8;margin-top:1cqw">${esc([f.sponsors, short(f.link)].filter(Boolean).join("  ·  "))}</span>
    </div>
  </div>
</div>`;
}

function songket(d, r, tall) {
  const f = d.facts ?? {};
  const gold = contrast(r.accent, r.dark) >= 3 ? r.accent : "#D4A537";
  const pattern = `repeating-conic-gradient(from 45deg, ${gold} 0 25%, transparent 0 50%) 0 0/3.2cqw 3.2cqw`;
  const archW = tall ? 70 : 46, archH = tall ? 46 : 44;
  return `<div class="ibp ibp-songket" style="background:${r.dark};color:#fff">
  <div style="position:absolute;inset:0;border:2.6cqw solid transparent;background:${pattern} border-box;-webkit-mask:linear-gradient(#000 0 0) padding-box exclude,linear-gradient(#000 0 0);mask:linear-gradient(#000 0 0) padding-box exclude,linear-gradient(#000 0 0);opacity:.9"></div>
  <div style="position:absolute;inset:4.4cqw;border:.3cqw solid ${gold}"></div>
  <div style="position:absolute;left:50%;top:${tall ? 9 : 8}cqw;transform:translateX(-50%);width:${archW}cqw;height:${archH}cqh;border-radius:${archW / 2}cqw ${archW / 2}cqw 1cqw 1cqw;overflow:hidden;border:.5cqw solid ${gold}">
    <div class="ibp-img" style="position:absolute;inset:0;background-image:url('${esc(d.image)}')"></div></div>
  <div style="position:absolute;left:9cqw;right:9cqw;top:calc(${(tall ? 9 : 8)}cqw + ${archH}cqh + ${tall ? 4 : 2.6}cqw);bottom:8cqw;display:flex;flex-direction:column;align-items:center;text-align:center;gap:${tall ? 2.6 : 1.5}cqw">
    <span class="ibp-caps" style="font-size:${tall ? 2.5 : 1.8}cqw;color:${gold}">${esc(d.kicker ?? "Hackathon")}</span>
    <h1 style="font:900 ${fit(d.headline, tall ? 11.5 : 7.4, 4.6, 9)}cqw/1 'Playfair Display',Georgia,serif;color:#fff">${esc(d.headline)}</h1>
    ${d.tagline ? `<p style="font:italic 400 ${tall ? 3.4 : 2.3}cqw/1.3 'DM Serif Display',Georgia,serif;color:#fff;opacity:.9">${esc(d.tagline)}</p>` : ""}
    <div style="margin-top:auto;display:flex;flex-wrap:wrap;justify-content:center;gap:.8cqw 3cqw;font:600 ${tall ? 2.9 : 1.95}cqw/1.3 Inter,sans-serif">
      ${[...dateParts(f), f.prize, f.format].filter(Boolean).map((x) => `<span style="color:${x === f.prize ? gold : "#fff"}">${esc(x)}</span>`).join(`<span style="color:${gold}">◆</span>`)}
    </div>
    <span class="ibp-mono" style="font-size:${tall ? 2.1 : 1.5}cqw;color:#fff;opacity:.85">${esc([f.host, f.sponsors, short(f.link)].filter(Boolean).join("  ·  "))}</span>
  </div>
</div>`;
}

const RENDER = { swiss, editorial, riso, block, songket };

/** HTML for one poster. The outer element is sized by the caller (any size; everything scales with it). */
export function renderPoster(data, { template = "editorial", format = "square" } = {}) {
  const [w, h] = FORMATS[format] ?? FORMATS.square;
  const r = roles(data.palette);
  const body = (RENDER[template] ?? editorial)({ ...data, headline: String(data.headline ?? "") }, r, h / w > 1.3, h / w);
  return body.replace(/^<div class="ibp ([^"]*)" style="/, `<div data-format="${format}" data-template="${template}" class="ibp $1" style="width:100%;aspect-ratio:${w}/${h};`);
}

/** Browser QA before export: every text box inside the frame and not clipped. Returns problems (empty = ok). */
export function checkPoster(el) {
  const frame = el.getBoundingClientRect(); const out = [];
  for (const t of el.querySelectorAll("h1,p,span,div")) {
    if (!t.childNodes.length || ![...t.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
    const b = t.getBoundingClientRect();
    if (b.left < frame.left - 1 || b.top < frame.top - 1 || b.right > frame.right + 1 || b.bottom > frame.bottom + 1) out.push(`outside frame: ${t.textContent.trim().slice(0, 40)}`);
    if (t.scrollWidth > t.clientWidth + 2 && getComputedStyle(t).overflow !== "visible") out.push(`clipped: ${t.textContent.trim().slice(0, 40)}`);
  }
  return out;
}
