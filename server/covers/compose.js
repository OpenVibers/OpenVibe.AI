'use strict';
/**
 * The cover kit's drawing (12-11; the owner: "use as many screenshots as we can … combined AI analysis of all of them
 * plus the blog text to determine, create, and generate the cover in a more artistic and consistent way across our
 * posts … a multipurpose modular reusable system … SDK and API enabled for all users").
 *
 * One house look, so covers made at different times still read as a set:
 *   - the art: an image model's picture when one is switched on, else OpenVibe's drawn background (two glows of the
 *     brief's colours over a deep base, and one motif that fits the subject), deterministic per seed;
 *   - the hero screenshot, cropped to what matters, large, rounded, with a soft shadow;
 *   - up to two supporting screenshots as tilted cards beside it (below it on a tall cover).
 *
 *   contactSheet(buffers)                     → JPEG, every screenshot numbered, for the brief's one look
 *   drawnArt({ width, height, palette, motif, seed }) → SVG text
 *   compose({ width, height, art, hero, supports, focus }) → WebP
 */
const sharp = require('sharp');

const HOUSE = Object.freeze(['#2dd4bf', '#8b5cf6', '#0b1020']);   // teal, violet, the deep base
const MOTIFS = Object.freeze(['nodes', 'waves', 'grid', 'orbit', 'bars', 'spark']);
const SIZES = Object.freeze({ '1600x900': [1600, 900], '1200x630': [1200, 630], '1080x1080': [1080, 1080], '1080x1350': [1080, 1350] });
const HEX = /^#[0-9a-f]{6}$/i;

/** A small deterministic random source (xorshift over an FNV hash of the seed). */
function rng(seed) {
    let h = 2166136261 >>> 0;
    for (const c of String(seed || 'cover')) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; }
    if (!h) h = 1;
    return () => { h ^= h << 13; h >>>= 0; h ^= h >> 17; h ^= h << 5; h >>>= 0; return h / 4294967296; };
}

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const hexOf = (c) => `#${c.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;
const mix = (a, b, t) => { const x = rgb(a); const y = rgb(b); return hexOf(x.map((v, i) => v + (y[i] - v) * t)); };
const luminance = (hex) => { const [r, g, b] = rgb(hex).map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };

/** Two accents and a base, from what was given; the base is always deep so screenshots stand out. */
function paletteOf(p) {
    const out = (Array.isArray(p) ? p : []).map((c) => String(c).trim()).filter((c) => HEX.test(c)).slice(0, 3).map((c) => c.toLowerCase());
    while (out.length < 3) out.push(HOUSE[out.length]);
    if (luminance(out[2]) > 0.05) out[2] = mix(out[2], '#05070d', 0.85);
    return out;
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const f1 = (n) => Math.round(n * 10) / 10;

function motifLayer(motif, { width: W, height: H, a, b, r }) {
    const out = [];
    if (motif === 'waves') {
        for (let i = 0; i < 7; i++) {
            const y0 = H * (0.25 + i * 0.09); const amp = H * (0.03 + r() * 0.06); const len = W / (1.2 + r() * 1.6); const ph = r() * W;
            let d = `M0 ${f1(y0)}`;
            for (let x = 0; x <= W; x += 20) d += ` L${x} ${f1(y0 + Math.sin((x + ph) / len * Math.PI * 2) * amp)}`;
            out.push(`<path d="${d}" fill="none" stroke="${i % 2 ? b : a}" stroke-width="${f1(1.5 + r() * 2)}" stroke-opacity="${f1(0.16 + r() * 0.2)}"/>`);
        }
    } else if (motif === 'grid') {
        const vx = W * 0.5; const vy = H * 0.32;
        for (let i = 0; i <= 14; i++) { const t = (i / 14) ** 1.8; const y = vy + (H - vy) * t; out.push(`<line x1="0" y1="${f1(y)}" x2="${W}" y2="${f1(y)}" stroke="${a}" stroke-opacity="${f1(0.08 + t * 0.18)}"/>`); }
        for (let i = -12; i <= 12; i++) out.push(`<line x1="${f1(vx)}" y1="${f1(vy)}" x2="${f1(vx + i * W * 0.12)}" y2="${H}" stroke="${b}" stroke-opacity="0.16"/>`);
    } else if (motif === 'orbit') {
        const cx = W * 0.72; const cy = H * 0.48;
        for (let i = 1; i <= 6; i++) {
            const rx = W * 0.07 * i; const ry = rx * 0.42;
            out.push(`<ellipse cx="${f1(cx)}" cy="${f1(cy)}" rx="${f1(rx)}" ry="${f1(ry)}" fill="none" stroke="${i % 2 ? a : b}" stroke-opacity="${f1(0.12 + 0.03 * (6 - i))}" stroke-width="1.5"/>`);
            const t = r() * Math.PI * 2;
            out.push(`<circle cx="${f1(cx + Math.cos(t) * rx)}" cy="${f1(cy + Math.sin(t) * ry)}" r="${f1(3 + r() * 5)}" fill="${i % 2 ? b : a}" fill-opacity="0.75"/>`);
        }
    } else if (motif === 'bars') {
        const n = 34; const w = W / n;
        for (let i = 0; i < n; i++) {
            const h = H * (0.12 + r() ** 1.6 * 0.55);
            out.push(`<rect x="${f1(i * w + w * 0.18)}" y="${f1(H - h)}" width="${f1(w * 0.64)}" height="${f1(h)}" rx="${f1(w * 0.2)}" fill="${i % 3 ? a : b}" fill-opacity="${f1(0.1 + r() * 0.14)}"/>`);
        }
    } else if (motif === 'spark') {
        const cx = W * 0.78; const cy = H * 0.3;
        for (let i = 0; i < 28; i++) {
            const t = (i / 28) * Math.PI * 2 + r() * 0.1; const len = W * (0.18 + r() * 0.5);
            out.push(`<line x1="${f1(cx)}" y1="${f1(cy)}" x2="${f1(cx + Math.cos(t) * len)}" y2="${f1(cy + Math.sin(t) * len)}" stroke="${i % 2 ? a : b}" stroke-opacity="${f1(0.06 + r() * 0.14)}" stroke-width="${f1(1 + r() * 2)}"/>`);
        }
        for (let i = 0; i < 40; i++) out.push(`<circle cx="${f1(r() * W)}" cy="${f1(r() * H)}" r="${f1(0.8 + r() * 2.2)}" fill="#ffffff" fill-opacity="${f1(0.15 + r() * 0.5)}"/>`);
    } else {
        // nodes: a small network, near points joined
        const pts = Array.from({ length: 30 }, () => [r() * W, r() * H]);
        const near = W * 0.2;
        for (let i = 0; i < pts.length; i++) {
            for (let j = i + 1; j < pts.length; j++) {
                const d = Math.hypot(pts[i][0] - pts[j][0], pts[i][1] - pts[j][1]);
                if (d < near) out.push(`<line x1="${f1(pts[i][0])}" y1="${f1(pts[i][1])}" x2="${f1(pts[j][0])}" y2="${f1(pts[j][1])}" stroke="${a}" stroke-opacity="${f1(0.28 * (1 - d / near))}" stroke-width="1.4"/>`);
            }
        }
        for (const [x, y] of pts) out.push(`<circle cx="${f1(x)}" cy="${f1(y)}" r="${f1(2 + r() * 4)}" fill="${r() > 0.5 ? a : b}" fill-opacity="0.7"/>`);
    }
    return out.join('');
}

/** OpenVibe's drawn background: the base, two glows, one motif. */
function drawnArt({ width, height, palette, motif = 'nodes', seed = 'cover' }) {
    const [a, b, base] = paletteOf(palette);
    const r = rng(seed);
    const gx = f1(0.12 + r() * 0.2); const gy = f1(0.15 + r() * 0.25);
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`
        + '<defs>'
        + `<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${mix(base, '#000000', 0.35)}"/><stop offset="1" stop-color="${base}"/></linearGradient>`
        + `<radialGradient id="g1" cx="${gx}" cy="${gy}" r="0.75"><stop offset="0" stop-color="${a}" stop-opacity="0.55"/><stop offset="1" stop-color="${a}" stop-opacity="0"/></radialGradient>`
        + `<radialGradient id="g2" cx="${f1(1 - gx)}" cy="${f1(1 - gy * 0.6)}" r="0.7"><stop offset="0" stop-color="${b}" stop-opacity="0.5"/><stop offset="1" stop-color="${b}" stop-opacity="0"/></radialGradient>`
        + '</defs>'
        + `<rect width="${width}" height="${height}" fill="url(#bg)"/><rect width="${width}" height="${height}" fill="url(#g1)"/><rect width="${width}" height="${height}" fill="url(#g2)"/>`
        + motifLayer(MOTIFS.includes(motif) ? motif : 'nodes', { width, height, a, b, r })
        + '</svg>';
}

/** Every screenshot on one sheet, numbered from 1 in its top-left corner, for the brief. */
async function contactSheet(buffers, { tile = 560 } = {}) {
    const n = buffers.length;
    const cols = n <= 1 ? 1 : n <= 4 ? 2 : 3;
    const rows = Math.ceil(n / cols);
    const th = Math.round(tile * 0.62);
    const gap = 12;
    const W = cols * tile + (cols + 1) * gap; const H = rows * th + (rows + 1) * gap;
    const layers = [];
    for (let i = 0; i < n; i++) {
        const left = gap + (i % cols) * (tile + gap); const top = gap + Math.floor(i / cols) * (th + gap);
        const img = await sharp(buffers[i], { failOn: 'none' }).rotate().resize(tile, th, { fit: 'contain', background: '#1b2130' }).png().toBuffer();
        layers.push({ input: img, left, top });
        const label = `<svg xmlns="http://www.w3.org/2000/svg" width="56" height="56"><circle cx="28" cy="28" r="24" fill="#ffd400" stroke="#000" stroke-width="3"/><text x="28" y="38" font-family="DejaVu Sans, Arial, sans-serif" font-size="28" font-weight="700" text-anchor="middle" fill="#000">${i + 1}</text></svg>`;
        layers.push({ input: Buffer.from(label), left: left + 6, top: top + 6 });
    }
    return await sharp({ create: { width: W, height: H, channels: 3, background: '#0d1018' } }).composite(layers).jpeg({ quality: 80 }).toBuffer();
}

/** A screenshot as a card: rounded corners, a hairline edge, and its shadow, on a transparent canvas. */
async function card(buffer, w, h, { radius = 18, tilt = 0, shadow = 0.5 } = {}) {
    const pad = Math.round(Math.max(w, h) * 0.08);
    const img = await sharp(buffer, { failOn: 'none' }).resize(w, h, { fit: 'cover', position: 'top' }).png().toBuffer();
    const mask = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" rx="${radius}" fill="#fff"/></svg>`);
    const edge = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect x="1" y="1" width="${w - 2}" height="${h - 2}" rx="${radius}" fill="none" stroke="#ffffff" stroke-opacity="0.22" stroke-width="2"/></svg>`);
    const rounded = await sharp(img).composite([{ input: mask, blend: 'dest-in' }, { input: edge }]).png().toBuffer();
    const sh = await sharp({ create: { width: w + pad * 2, height: h + pad * 2, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
        .composite([{ input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w + pad * 2}" height="${h + pad * 2}"><rect x="${pad}" y="${pad + Math.round(pad * 0.22)}" width="${w}" height="${h}" rx="${radius}" fill="#000" fill-opacity="${shadow * 0.8}"/></svg>`) }])
        .blur(Math.max(1, pad * 0.45)).png().toBuffer();
    let out = await sharp(sh).composite([{ input: rounded, left: pad, top: pad }]).png().toBuffer();
    if (tilt) out = await sharp(out).rotate(tilt, { background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
    const meta = await sharp(out).metadata();
    return { input: out, width: meta.width, height: meta.height, pad };
}

/** The part of the hero worth showing (fractions of its width and height). */
async function cropTo(buffer, focus) {
    if (!focus) return buffer;
    const meta = await sharp(buffer, { failOn: 'none' }).metadata();
    const W = meta.width || 0; const H = meta.height || 0;
    if (!W || !H) return buffer;
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Number.isFinite(Number(v)) ? Number(v) : lo));
    const w = clamp(focus.w, 0.4, 1); const h = clamp(focus.h, 0.4, 1);
    const x = clamp(focus.x, 0, 1 - w); const y = clamp(focus.y, 0, 1 - h);
    const box = { left: Math.round(x * W), top: Math.round(y * H), width: Math.max(1, Math.round(w * W)), height: Math.max(1, Math.round(h * H)) };
    box.width = Math.min(box.width, W - box.left); box.height = Math.min(box.height, H - box.top);
    return await sharp(buffer, { failOn: 'none' }).extract(box).toBuffer();
}

/** The cover: the art, then the hero, then the supporting cards, as WebP. */
async function compose({ width: W, height: H, art, hero, supports = [], focus = null }) {
    const bg = await sharp(Buffer.isBuffer(art) ? art : Buffer.from(String(art)), { failOn: 'none' }).resize(W, H, { fit: 'cover' }).png().toBuffer();
    const vignette = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><defs><radialGradient id="v" cx="0.5" cy="0.5" r="0.75"><stop offset="0.55" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity="0.45"/></radialGradient></defs><rect width="${W}" height="${H}" fill="url(#v)"/></svg>`);
    const layers = [{ input: vignette, left: 0, top: 0 }];
    if (hero) {
        const heroBuf = await cropTo(hero, focus);
        const hm = await sharp(heroBuf, { failOn: 'none' }).metadata();
        const ratio = Math.max(0.4, Math.min(2.4, (hm.width || 16) / (hm.height || 9)));
        const wide = W >= H;
        const side = supports.length > 0;
        let hw = Math.round(W * (wide ? (side ? 0.6 : 0.74) : 0.84));
        let hh = Math.round(hw / ratio);
        const maxH = Math.round(H * (wide ? 0.74 : (side ? 0.5 : 0.62)));
        if (hh > maxH) { hh = maxH; hw = Math.round(hh * ratio); }
        const hc = await card(heroBuf, hw, hh, { radius: Math.round(Math.min(hw, hh) * 0.035) + 8, shadow: 0.55 });
        const heroLeft = wide ? (side ? Math.round(W * 0.06) : Math.round((W - hw) / 2)) : Math.round((W - hw) / 2);
        const heroTop = wide ? Math.round((H - hh) / 2) : Math.round(H * (side ? 0.08 : 0.19));
        const cards = [];
        const n = Math.min(2, supports.length);
        for (let i = 0; i < n; i++) {
            const sm = await sharp(supports[i], { failOn: 'none' }).metadata();
            const sr = Math.max(0.5, Math.min(2.2, (sm.width || 16) / (sm.height || 9)));
            let sw = Math.round(W * (wide ? 0.31 : 0.4)); let shh = Math.round(sw / sr);
            const smax = Math.round(H * (wide ? 0.4 : 0.3));
            if (shh > smax) { shh = smax; sw = Math.round(shh * sr); }
            const tilt = (i % 2 ? 1 : -1) * 4;
            const c = await card(supports[i], sw, shh, { radius: 14, tilt, shadow: 0.5 });
            const left = wide ? Math.round(W * 0.62) - (i ? Math.round(W * 0.02) : 0) : Math.round(W * (i ? 0.52 : 0.06));
            const top = wide ? Math.round(H * (n === 1 ? 0.3 : (i ? 0.48 : 0.1))) : Math.round(H * 0.6);
            cards.push({ input: c.input, left: left - c.pad, top: top - c.pad });
        }
        // Supporting cards sit behind the hero's edge on a wide cover, in front of the art.
        layers.push(...cards);
        layers.push({ input: hc.input, left: heroLeft - hc.pad, top: heroTop - hc.pad });
    }
    // sharp refuses an overlay that runs off the canvas: clip every layer to it.
    const fitted = [];
    for (const l of layers) fitted.push(await fit(l, W, H));
    return await sharp(bg).composite(fitted.filter(Boolean)).webp({ quality: 86 }).toBuffer();
}

async function fit(layer, W, H) {
    if (!Buffer.isBuffer(layer.input)) return layer;
    const m = await sharp(layer.input).metadata();
    const left = layer.left || 0; const top = layer.top || 0;
    const x0 = Math.max(0, -left); const y0 = Math.max(0, -top);
    const w = Math.min(m.width - x0, W - Math.max(0, left)); const h = Math.min(m.height - y0, H - Math.max(0, top));
    if (w <= 0 || h <= 0) return null;
    if (x0 === 0 && y0 === 0 && w === m.width && h === m.height) return { ...layer, left: Math.max(0, left), top: Math.max(0, top) };
    const cut = await sharp(layer.input).extract({ left: x0, top: y0, width: w, height: h }).png().toBuffer();
    return { input: cut, left: Math.max(0, left), top: Math.max(0, top) };
}

module.exports = { HOUSE, MOTIFS, SIZES, paletteOf, drawnArt, contactSheet, compose, rng, esc };
