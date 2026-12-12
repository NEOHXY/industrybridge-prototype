// IndustryBridge poster backgrounds drawn in code (#16, plan 8.7.4). No dependencies.
// Each style is a seeded SVG built from the brief's palette, so it always matches the poster's colours,
// never carries stray text, costs no image quota, and redraws the same from the same seed.
//
//   import { background, BACKGROUNDS } from "./poster/backgrounds.js";
//   const url = background("aurora", ["#0B132B", "#F4A261", "#2A9D8F"], 7);   // data: URL for CSS / <img>

export const BACKGROUNDS = {
  aurora: "Aurora glow",
  bauhaus: "Bauhaus shapes",
  contour: "Contour lines",
  isometric: "Isometric blocks",
  halftone: "Halftone dots",
  songket: "Songket weave",
  waves: "Layered waves",
};
/** The style that suits each template best (the art director may pick another). */
export const TEMPLATE_BG = { swiss: "bauhaus", editorial: "aurora", riso: "halftone", block: "isometric", songket: "songket" };

// ---------- helpers ----------
const rng = (seed) => { let a = seed >>> 0 || 1; return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };
const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const mix = (a, b, t) => "#" + hexRgb(a).map((v, i) => Math.round(v + (hexRgb(b)[i] - v) * t).toString(16).padStart(2, "0")).join("");
const lum = (h) => { const [r, g, b] = hexRgb(h).map((v) => v / 255); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const sat = (h) => { const [r, g, b] = hexRgb(h); const mx = Math.max(r, g, b), mn = Math.min(r, g, b); return mx ? (mx - mn) / mx : 0; };
const valid = (h) => /^#[0-9a-f]{6}$/i.test(h ?? "");
const f1 = (n) => +n.toFixed(1);

/** dark base, light base and 2-3 vivid colours from any palette. */
function tones(palette) {
  const p = (palette ?? []).filter(valid);
  while (p.length < 3) p.push(["#14213D", "#F4A261", "#2A9D8F"][p.length]);
  const byLum = [...p].sort((a, b) => lum(a) - lum(b));
  const dark = lum(byLum[0]) > 0.18 ? mix(byLum[0], "#000000", 0.7) : mix(byLum[0], "#000000", 0.25);
  const light = mix(byLum.at(-1), "#FFFFFF", 0.85);
  const vivid = [...p].sort((a, b) => sat(b) - sat(a));
  return { dark, light, vivid, a: vivid[0], b: vivid[1] ?? vivid[0], c: vivid[2] ?? mix(vivid[0], "#FFFFFF", 0.4) };
}

const GRAIN = `<filter id="g"><feTurbulence type="fractalNoise" baseFrequency=".85" numOctaves="2" stitchTiles="stitch"/><feColorMatrix values="0 0 0 0 .5  0 0 0 0 .5  0 0 0 0 .5  0 0 0 .55 0"/></filter>`;
const grain = (o = 0.18) => `<rect width="1000" height="1000" filter="url(#g)" opacity="${o}" style="mix-blend-mode:overlay"/>`;
const svg = (defs, body) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" preserveAspectRatio="xMidYMid slice"><defs>${GRAIN}${defs}</defs>${body}</svg>`;

// ---------- styles ----------
const STYLES = {
  aurora(t, r) {
    // deep base, big soft colour fields, a fine dot grid and grain
    const spots = [[220, 200], [780, 260], [330, 620], [760, 720]].sort(() => r() - 0.5);   // one per quarter, shuffled
    const blobs = [t.a, t.b, t.c, t.a].map((c, i) => {
      const x = spots[i][0] + (r() - 0.5) * 160, y = spots[i][1] + (r() - 0.5) * 160, rx = 230 + r() * 150, ry = 170 + r() * 130;
      return `<ellipse cx="${f1(x)}" cy="${f1(y)}" rx="${f1(rx)}" ry="${f1(ry)}" fill="${i === 3 ? mix(c, "#FFFFFF", 0.35) : c}" transform="rotate(${f1(r() * 180)} ${f1(x)} ${f1(y)})"/>`;
    }).join("");
    const dots = `<pattern id="d" width="28" height="28" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1.4" fill="#fff" opacity=".22"/></pattern>`;
    return svg(`<filter id="b" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="70"/></filter>${dots}
      <linearGradient id="v" x1="0" y1="0" x2="0" y2="1"><stop offset=".55" stop-color="${t.dark}" stop-opacity="0"/><stop offset="1" stop-color="${t.dark}" stop-opacity=".75"/></linearGradient>`,
      `<rect width="1000" height="1000" fill="${mix(t.dark, t.b, 0.15)}"/><g filter="url(#b)">${blobs}</g><rect width="1000" height="1000" fill="url(#d)"/>` +
      `<rect width="1000" height="1000" fill="url(#v)"/>${grain(0.22)}`);
  },

  bauhaus(t, r) {
    // a 5x5 grid of tiles, each a classic shape in the palette
    const cols = [t.a, t.b, t.c, t.dark, t.light];
    const pick = () => cols[Math.floor(r() * cols.length)];
    const n = 5, s = 200;
    let out = "";
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      const x = i * s, y = j * s, bg = pick(); let fg = pick(); if (fg === bg) fg = bg === t.light ? t.dark : t.light;
      out += `<rect x="${x}" y="${y}" width="${s}" height="${s}" fill="${bg}"/>`;
      const k = Math.floor(r() * 6), rot = Math.floor(r() * 4) * 90, cx = x + s / 2, cy = y + s / 2;
      const g = (inner) => `<g transform="rotate(${rot} ${cx} ${cy})">${inner}</g>`;
      if (k === 0) out += `<circle cx="${cx}" cy="${cy}" r="${s * 0.42}" fill="${fg}"/>`;
      else if (k === 1) out += g(`<path d="M${x} ${y + s}A${s} ${s} 0 0 1 ${x + s} ${y}L${x + s} ${y + s}Z" fill="${fg}"/>`);
      else if (k === 2) out += g(`<path d="M${x} ${y + s}A${s / 2} ${s / 2} 0 0 1 ${x + s} ${y + s}Z" fill="${fg}"/>`);
      else if (k === 3) out += g(`<path d="M${x} ${y}L${x + s} ${y + s}L${x} ${y + s}Z" fill="${fg}"/>`);
      else if (k === 4) out += g([0, 1, 2, 3].map((q) => `<rect x="${x}" y="${y + q * s / 4}" width="${s}" height="${s / 8}" fill="${fg}"/>`).join(""));
      else out += `<circle cx="${cx}" cy="${cy}" r="${s * 0.42}" fill="none" stroke="${fg}" stroke-width="${s * 0.14}"/>`;
    }
    return svg("", out + grain(0.16));
  },

  contour(t, r) {
    // topographic rings around 3 peaks, thin lines on a deep base
    const peaks = [0, 1, 2].map(() => [150 + r() * 700, 150 + r() * 700, 0.6 + r() * 0.8]);
    let out = `<rect width="1000" height="1000" fill="${mix(t.dark, t.b, 0.12)}"/>`;
    for (const [px, py, k] of peaks) {
      const ph = [r() * 6, r() * 6, r() * 6];
      for (let ring = 1; ring <= 16; ring++) {
        const R = ring * 34 * k; const pts = [];
        for (let a = 0; a <= 64; a++) {
          const th = (a / 64) * Math.PI * 2;
          const w = 1 + 0.12 * Math.sin(3 * th + ph[0]) + 0.08 * Math.sin(5 * th + ph[1] + ring * 0.2) + 0.05 * Math.sin(7 * th + ph[2]);
          pts.push(`${f1(px + Math.cos(th) * R * w)},${f1(py + Math.sin(th) * R * w)}`);
        }
        const c = ring % 4 === 0 ? t.a : mix(t.b, "#FFFFFF", 0.25);
        out += `<polygon points="${pts.join(" ")}" fill="none" stroke="${c}" stroke-width="${ring % 4 === 0 ? 3.4 : 1.8}" opacity="${f1(1 - ring * 0.03)}"/>`;
      }
    }
    return svg("", out + grain(0.14));
  },

  isometric(t, r) {
    // a field of isometric cubes, three shaded faces, some lifted in the accent colour
    const s = 70, h = s * Math.sin(Math.PI / 3);
    const face = (c) => [mix(c, "#FFFFFF", 0.18), c, mix(c, "#000000", 0.35)];
    let out = `<rect width="1000" height="1000" fill="${t.dark}"/>`;
    for (let row = -1; row < 1000 / (s * 0.75) + 2; row++) for (let col = -1; col < 1000 / (h * 2) + 2; col++) {
      if (r() < 0.38) continue;
      const x = col * h * 2 + (row % 2 ? h : 0), y = row * s * 0.75;
      const lift = r() < 0.22;
      const [top, left, right] = face(lift ? (r() < 0.5 ? t.a : t.b) : mix(mix(t.dark, t.b, 0.35), t.light, 0.08 + r() * 0.14));
      const dy = lift ? -s * 0.5 : 0;
      const P = (pts) => pts.map(([a, b]) => `${f1(a)},${f1(b + dy)}`).join(" ");
      out += `<polygon points="${P([[x, y], [x + h, y + s / 2], [x, y + s], [x - h, y + s / 2]])}" fill="${top}"/>` +
        `<polygon points="${P([[x - h, y + s / 2], [x, y + s], [x, y + s * 2], [x - h, y + s * 1.5]])}" fill="${left}"/>` +
        `<polygon points="${P([[x + h, y + s / 2], [x, y + s], [x, y + s * 2], [x + h, y + s * 1.5]])}" fill="${right}"/>`;
    }
    return svg("", out + grain(0.12));
  },

  halftone(t, r) {
    // two offset halftone screens fading across the frame, like a riso print
    const cx = 200 + r() * 600, cy = 200 + r() * 600;
    let out = `<rect width="1000" height="1000" fill="${mix(t.light, "#F3EBDD", 0.6)}"/>`;
    for (const [col, off, ang] of [[t.a, 0, 0], [t.b, 9, 1]]) {
      const step = 24; let dots = "";
      for (let y = -step; y < 1000 + step; y += step) for (let x = -step; x < 1000 + step; x += step) {
        const xx = x + (ang ? (y / step % 2) * step / 2 : 0) + off, yy = y + off;
        const d = Math.hypot(xx - (ang ? 1000 - cx : cx), yy - (ang ? 1000 - cy : cy)) / 900;
        const rad = Math.max(0, 11 * (1 - d) + (r() - 0.5));
        if (rad > 0.8) dots += `<circle cx="${f1(xx)}" cy="${f1(yy)}" r="${f1(rad)}"/>`;
      }
      out += `<g fill="${col}" style="mix-blend-mode:multiply" opacity=".9">${dots}</g>`;
    }
    return svg("", out + grain(0.25));
  },

  songket(t, r) {
    // woven diamond lattice with small flower motifs in gold on a deep ground
    const gold = "#D4A537", s = 100;
    const motif = `<g fill="none" stroke="${gold}" stroke-width="3"><path d="M50 0L100 50L50 100L0 50Z"/><path d="M50 22L78 50L50 78L22 50Z" stroke-width="2" opacity=".8"/></g>` +
      `<g fill="${gold}"><circle cx="50" cy="50" r="6"/>${[0, 90, 180, 270].map((a) => `<ellipse cx="50" cy="36" rx="4" ry="9" transform="rotate(${a} 50 50)"/>`).join("")}</g>` +
      `<g fill="${t.a}"><circle cx="0" cy="0" r="5"/><circle cx="100" cy="0" r="5"/><circle cx="0" cy="100" r="5"/><circle cx="100" cy="100" r="5"/></g>`;
    const ground = mix(t.dark, t.a, 0.3 + r() * 0.1);
    return svg(`<pattern id="m" width="${s}" height="${s}" patternUnits="userSpaceOnUse">${motif}</pattern>
      <radialGradient id="v" cx=".5" cy=".45" r=".75"><stop offset=".45" stop-color="${t.dark}" stop-opacity="0"/><stop offset="1" stop-color="${t.dark}" stop-opacity=".6"/></radialGradient>`,
      `<rect width="1000" height="1000" fill="${ground}"/><rect width="1000" height="1000" fill="url(#m)"/>` +
      `<rect width="1000" height="1000" fill="url(#v)"/>${grain(0.2)}`);
  },

  waves(t, r) {
    // stacked flowing bands, light to dark, like a sunset over the Straits
    const cols = [t.light, t.c, t.b, t.a, mix(t.a, t.dark, 0.5), t.dark];
    let out = `<rect width="1000" height="1000" fill="${cols[0]}"/>`;
    cols.slice(1).forEach((c, i) => {
      const base = 260 + i * 140, amp = 40 + r() * 50, ph = r() * 6, fr = 1.2 + r() * 1.2;
      let d = `M0 1000L0 ${f1(base)}`;
      for (let x = 0; x <= 1000; x += 25) d += `L${x} ${f1(base + Math.sin(x / 1000 * Math.PI * 2 * fr + ph) * amp)}`;
      out += `<path d="${d}L1000 1000Z" fill="${c}"/>`;
    });
    return svg("", out + grain(0.18));
  },
};

/** SVG markup for one background. */
export function backgroundSvg(style, palette, seed = 1) {
  return (STYLES[style] ?? STYLES.aurora)(tones(palette), rng(seed));
}
/** data: URL, ready for CSS background-image or <img src>. */
export function background(style, palette, seed = 1) {
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(backgroundSvg(style, palette, seed));
}
