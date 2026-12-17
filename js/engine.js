// Clearcoat render engine — document model, paint compositing, spec map generation.

import { parseRegionMap } from './regions.js';

export const SIZE = 2048;

// iRacing PBR spec map convention (per official template PSDs):
// R = metallic, G = roughness, B = clearcoat strength.
// `tex` materials bake a procedural per-pixel micro-texture into the spec
// channels instead of flat values. `ghost` layers are skipped in the paint
// map entirely — the design exists only in reflections.
// Per iRacing's docs the blue (clearcoat) channel controls coat shine. Use white unless
// deliberately reduced. Every material is a *starting recipe* — per-layer
// matParams (met/rough/clear + texture knobs) override these defaults.
export const MATERIALS = {
  gloss:    { label: 'Gloss',    met: 0,   rough: 40,  clear: 255 },
  matte:    { label: 'Matte',    met: 0,   rough: 230, clear: 60  },
  // light-trap black: max roughness + zero clearcoat kills specular and
  // reflections entirely; applying it also forces the paint to #000000
  vanta:    { label: 'Vanta',    met: 0,   rough: 255, clear: 0   },
  satin:    { label: 'Satin',    met: 0,   rough: 120, clear: 150 },
  metallic: { label: 'Metallic', met: 180, rough: 70,  clear: 255 },
  chrome:   { label: 'Chrome',   met: 255, rough: 10,  clear: 255 },
  candy:    { label: 'Candy',    met: 220, rough: 25,  clear: 255 },
  pearl:    { label: 'Pearl',    met: 190, rough: 60,  clear: 255 },
  // pearl over existing artwork without muting it — values validated in-sim
  glaze:    { label: 'Glaze',    met: 75,  rough: 55,  clear: 255 },
  // emissive-look paint: iRacing has no emissive channel, so neon = zero-metal
  // hot gloss (keeps color pure and bright) + a self-colored halo baked into
  // the PAINT map automatically (bloom = halo radius, tunable per layer)
  neon:     { label: 'Neon',     met: 0,   rough: 15,  clear: 255, bloom: 26 },
  flake:    { label: 'Flake',    tex: 'flake',   met: 160, rough: 45,  clear: 255, density: 18, contrast: 100 },
  glitter:  { label: 'Glitter',  tex: 'glitter', met: 170, rough: 60,  clear: 255, density: 30, scale: 4, contrast: 100 },
  brushed:  { label: 'Brushed',  tex: 'brushed', met: 205, rough: 110, clear: 130, scale: 2,  contrast: 100 },
  carbon:   { label: 'Carbon',   tex: 'carbon',  met: 40,  rough: 85,  clear: 210, scale: 16, contrast: 100 },
  ghost:    { label: 'Ghost',    met: 255, rough: 10, clear: 255, ghost: true },
};

// Optional spec-only variations. Keep existing Pearl documents and tint intact.
export const PEARL_PRESETS = {
  classic: defaultParams('pearl'),
  deep: {met: 165, rough: 34, clear: 174},
  soft: {met: 92, rough: 48, clear: 145}
};

// fresh copy of a material's editable parameters
export function defaultParams(key) {
  const m = MATERIALS[key] || MATERIALS.gloss;
  const p = { met: m.met, rough: m.rough, clear: m.clear };
  if (m.density !== undefined) p.density = m.density;
  if (m.scale !== undefined) p.scale = m.scale;
  if (m.contrast !== undefined) p.contrast = m.contrast;
  if (m.bloom !== undefined) p.bloom = m.bloom;
  return p;
}

export function resolveParams(materialKey, matParams) {
  return { ...defaultParams(materialKey), ...(matParams || {}) };
}

// ---------- luminance-driven spec (weathering) ----------
// Per-pixel finish derived from the layer's PAINT luminance, so a weathering
// pattern (verdigris, rust, salt patina) bakes rough oxide where it's dark
// and the layer's own material where bright metal shows through. amt 0-100
// blends from flat material (0) to the full oxide swing (100); invert makes
// the BRIGHT end weather instead.
const LUM_OXIDE = { met: 0, rough: 235, clear: 30 };
export function lumSpecChannels(lum, p, invert, amt) {
  const w = (invert ? lum : 1 - lum) * (amt / 100);
  return {
    met: Math.round(p.met + (LUM_OXIDE.met - p.met) * w),
    rough: Math.round(p.rough + (LUM_OXIDE.rough - p.rough) * w),
    clear: Math.round(p.clear + (LUM_OXIDE.clear - p.clear) * w),
  };
}

// ---------- procedural spec micro-textures ----------

function mulberry32(seed) {
  return function () {
    seed |= 0; seed = seed + 0x6D2B79F5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

const clamp255 = (v) => Math.max(0, Math.min(255, v));
const texCache = new Map();

export function specTexture(key, p) {
  const cacheKey = `${key}|${p.met}|${p.rough}|${p.clear}|${p.scale || 0}|${p.density || 0}|${p.contrast || 0}`;
  if (texCache.has(cacheKey)) return texCache.get(cacheKey);
  if (texCache.size > 8) texCache.clear(); // slider scrubbing — keep memory flat

  const c = document.createElement('canvas');
  c.width = c.height = SIZE;
  const ctx = c.getContext('2d');
  const id = ctx.createImageData(SIZE, SIZE);
  const d = id.data;
  const rand = mulberry32(0xC0FFEE); // seeded — identical output every export
  const k = (p.contrast ?? 100) / 100;

  if (key === 'flake') {
    // sparkle speckle: random pixels spike metallic and drop roughness
    const density = Math.max(0.01, (p.density ?? 18) / 100);
    const thr = 1 - density;
    for (let i = 0; i < d.length; i += 4) {
      const f = rand();
      const s = (f > thr ? (f - thr) / density : 0) * k;
      d[i]     = clamp255(p.met + (255 - p.met) * s);
      d[i + 1] = clamp255(p.rough * (1 - 0.85 * s));
      d[i + 2] = p.clear;
      d[i + 3] = 255;
    }
  } else if (key === 'glitter') {
    // coarse sparkle: multi-pixel chips (flake's loud cousin). Each chip
    // spikes metallic and carries its OWN roughness, so different chips
    // catch the light at different angles — the tumbling-glitter look.
    ctx.fillStyle = `rgb(${p.met},${p.rough},${p.clear})`;
    ctx.fillRect(0, 0, SIZE, SIZE);
    const size = Math.max(2, Math.round(p.scale ?? 4));
    const density = Math.max(1, Math.min(80, p.density ?? 30));
    const count = Math.round((SIZE * SIZE * (density / 100)) / (size * size));
    for (let i = 0; i < count; i++) {
      const x = Math.floor(rand() * SIZE);
      const y = Math.floor(rand() * SIZE);
      const flash = rand() * k;                       // how hard this chip flashes
      const met = clamp255(p.met + (255 - p.met) * (0.4 + 0.6 * flash));
      const rough = clamp255(p.rough * (1 - 0.9 * flash) + rand() * 30);
      const s = Math.max(1, Math.round(size * (0.7 + rand() * 0.6)));
      ctx.fillStyle = `rgb(${met},${rough},${p.clear})`;
      ctx.fillRect(x, y, s, s);
    }
    texCache.set(cacheKey, c);
    return c; // drawn with fillRect — skip the ImageData path below
  } else if (key === 'brushed') {
    // grain bands of `scale` px plus per-pixel jitter in the roughness channel
    const band = Math.max(1, Math.round(p.scale ?? 2));
    let row = 0;
    for (let y = 0; y < SIZE; y++) {
      if (y % band === 0) row = (rand() - 0.5) * 140 * k;
      for (let x = 0; x < SIZE; x++) {
        const i = (y * SIZE + x) * 4;
        d[i]     = p.met;
        d[i + 1] = clamp255(p.rough + row + (rand() - 0.5) * 40 * k);
        d[i + 2] = p.clear;
        d[i + 3] = 255;
      }
    }
  } else if (key === 'carbon') {
    // 2x2 twill: alternating cells with opposing roughness gradients
    const cell = Math.max(2, Math.round(p.scale ?? 16));
    for (let y = 0; y < SIZE; y++) {
      for (let x = 0; x < SIZE; x++) {
        const i = (y * SIZE + x) * 4;
        const weave = ((Math.floor(x / cell) + Math.floor(y / cell)) % 2) === 0;
        const fx = (x % cell) / cell;
        const swing = weave ? (-35 + fx * 70) : (35 - fx * 70);
        d[i]     = p.met;
        d[i + 1] = clamp255(p.rough + swing * k);
        d[i + 2] = p.clear;
        d[i + 3] = 255;
      }
    }
  }
  ctx.putImageData(id, 0, 0);
  texCache.set(cacheKey, c);
  return c;
}

let nextId = 1;
export function newId() { return 'L' + (nextId++) + '-' + Date.now().toString(36); }

export function createDoc() {
  return {
    name: 'untitled livery',
    target: 'car',       // what this project paints: 'car' | 'helmet' | 'suit'
    customNumber: false, // iRacing Custom Number paints export car_num_<id>.tga
    baseColor: '#1a6cff',
    baseMaterial: 'gloss',
    baseMatParams: null,
    layers: [],          // bottom → top; image layers only
    groups: [],          // flat layer groups: { id, name, collapsed }; members carry layer.groupId
    template: null,      // { img, src } — viewport reference only
    templateOpacity: 0.75,
    templateColor: '#ffffff',   // recolor linework for contrast; 'original' = multiply as-is
    templateBold: true,         // thicken 1px linework
    customFonts: [],            // { name, data (base64) } — uploaded fonts travel with the project
    regionMap: null,            // parsed clearcoat-regions/1 map (see regions.js)
    drivers: [],                // driver variants { id, name, number, custid, enabled } (see variants.js)
    paintMask: null,            // greyscale canvas from the template's Mask layer: paintable = white (zones.js)
    showUnpaintable: false,     // tint unpaintable template area red in the viewport
    patternCar: null,           // car slug whose pattern catalogue (IndexedDB, patterns.js) this doc draws on
  };
}

// the paint mask travels as a PNG dataURL (greyscale, compresses to a few
// KB). The canvas never changes after it's made, so the encode is memoized
// on it — serializeDoc runs on every autosave and history snapshot.
export function paintMaskToDataURL(mask) {
  if (typeof mask === 'string') return mask;
  if (mask._dataURL) return mask._dataURL;
  try { mask._dataURL = mask.toDataURL('image/png'); } catch { return null; }
  return mask._dataURL;
}

// ...and comes back as a canvas so getImageData stays cheap at any size
export async function paintMaskFromDataURL(src) {
  const img = await loadImage(src);
  const c = document.createElement('canvas');
  c.width = img.width; c.height = img.height;
  c.getContext('2d').drawImage(img, 0, 0);
  return c;
}

export function createImageLayer(img, src, name) {
  // start centered, scaled to fit within half the sheet
  const fit = Math.min(1, (SIZE / 2) / Math.max(img.width, img.height));
  return {
    id: newId(),
    type: 'image',
    name: name || 'image',
    visible: true,
    opacity: 1,
    material: 'gloss',
    fx: null,          // optional layer effects (stroke/shadow/glow)
    img, src,
    x: SIZE / 2,
    y: SIZE / 2,
    scale: fit,
    scaleY: null,  // non-uniform Y scale; null = follow scale (uniform)
    rotation: 0,   // degrees
    skewX: 0,      // degrees
    skewY: 0,
    flipH: false,
    flipV: false,
  };
}

// full local→doc transform for an image layer (skew sits between rotation
// and scale so its angles act on the unscaled axes); scaleY = null means
// "follow scale" so old projects and uniform layers behave identically
// corner-pin warp lives in its own module; see warp.js for why affine is not
// enough (parallel sides cannot taper).
import { drawWarped, cornersFromMatrix } from './warp.js';
export { cornersFromMatrix };

export function layerMatrix(l) {
  return new DOMMatrix()
    .translate(l.x, l.y)
    .rotate(l.rotation)
    .skewX(l.skewX || 0)
    .skewY(l.skewY || 0)
    .scale(l.scale * (l.flipH ? -1 : 1), (l.scaleY ?? l.scale) * (l.flipV ? -1 : 1));
}

export const TEXT_FONTS = ['Arial Black', 'Impact', 'Georgia', 'Courier New', 'Verdana', 'Trebuchet MS'];

// curated livery-friendly Google Fonts — loaded on demand (see main.js)
export const GOOGLE_FONTS = [
  'Anton', 'Archivo Black', 'Bebas Neue', 'Black Ops One', 'Bungee', 'Faster One',
  'Monoton', 'Orbitron', 'Oswald', 'Permanent Marker', 'Racing Sans One', 'Russo One',
];

// decode a stored custom font (base64) and register it with the page;
// throws if the data doesn't parse as a font
export async function registerCustomFont(name, base64) {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const face = new FontFace(name, bytes.buffer);
  await face.load();
  document.fonts.add(face);
}

// text layer — rasterized into img/src so the whole image pipeline
// (transform, hit-test, materials, thumbnails) treats it like any image
export function createTextLayer() {
  const layer = {
    id: newId(),
    type: 'text',
    name: 'text',
    visible: true,
    opacity: 1,
    material: 'gloss',
    img: null, src: null,
    text: 'TEXT',
    font: 'Arial Black',
    fontSize: 160,
    textColor: '#ffffff',
    outlineColor: '#000000',
    outlineWidth: 0,
    italic: false,
    letterSpacing: 0,
    curve: 0,          // arc bend in degrees; 0 = straight, + arches up, − arches down
    variable: null,    // driver variable: null | 'number' | 'name' | 'custom:<key>' (see variants.js)
    fx: null,          // optional layer effects (stroke/shadow/glow)
    x: SIZE / 2,
    y: SIZE / 2,
    scale: 1,
    scaleY: null,
    rotation: 0,
    skewX: 0,
    skewY: 0,
    flipH: false,
    flipV: false,
  };
  regenerateText(layer);
  return layer;
}

// re-rasterize after any text property change; the canvas is sized to the
// text so the layer's center (x, y) stays put
export function regenerateText(layer) {
  const lines = String(layer.text ?? '').split('\n');
  const size = Math.max(40, Math.min(400, layer.fontSize || 160));
  const outline = Math.max(0, Math.min(30, layer.outlineWidth || 0));
  const fontStr = `${layer.italic ? 'italic ' : ''}${size}px "${layer.font || 'Arial Black'}"`;
  const spacing = `${Math.max(0, Math.min(40, layer.letterSpacing || 0))}px`;
  const lineH = size * 1.2;
  const curve = Math.max(-180, Math.min(180, Number(layer.curve) || 0));
  const margin = Math.ceil(outline) + Math.ceil(size * 0.15); // outline + italic overhang
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d');
  if (!curve) {
    // straight text — original rendering path
    ctx.font = fontStr;
    if ('letterSpacing' in ctx) ctx.letterSpacing = spacing;
    const maxW = Math.max(1, ...lines.map(t => ctx.measureText(t).width));
    c.width = Math.ceil(maxW) + margin * 2;
    c.height = Math.ceil(lineH * lines.length) + margin * 2;
    // resizing reset the context — set everything again
    ctx.font = fontStr;
    if ('letterSpacing' in ctx) ctx.letterSpacing = spacing;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.fillStyle = layer.textColor || '#ffffff';
    ctx.strokeStyle = layer.outlineColor || '#000000';
    ctx.lineWidth = outline * 2; // half the stroke falls outside the glyph
    lines.forEach((line, i) => {
      const y = margin + lineH * (i + 0.5);
      if (outline > 0) ctx.strokeText(line, c.width / 2, y);
      ctx.fillText(line, c.width / 2, y);
    });
  } else {
    // curved text — glyphs laid glyph-by-glyph along a circular arc whose
    // total angle is `curve` degrees. Positive arches upward (bends along the
    // top of a circle), negative arches downward. Letter-spacing gaps are
    // inserted manually between glyphs so measurement stays exact.
    const spacingPx = Math.max(0, Math.min(40, layer.letterSpacing || 0));
    const theta = Math.abs(curve) * Math.PI / 180;
    const dir = curve > 0 ? 1 : -1;
    ctx.font = fontStr;
    const lineData = lines.map(text => {
      const chars = Array.from(text);
      const widths = chars.map(ch => ctx.measureText(ch).width);
      const total = widths.reduce((a, b) => a + b, 0) + spacingPx * Math.max(0, chars.length - 1);
      return { chars, widths, total };
    });
    // arc bounding box: chord extent horizontally, sagitta (arc rise) vertically
    let maxW = 1, maxSag = 0;
    for (const ld of lineData) {
      const R = Math.max(ld.total, 1) / theta;
      const half = theta / 2;
      const xExt = (half >= Math.PI / 2 ? R : R * Math.sin(half)) + size;
      const sag = R * (1 - Math.cos(Math.min(half, Math.PI)));
      maxW = Math.max(maxW, xExt * 2);
      maxSag = Math.max(maxSag, sag);
    }
    c.width = Math.ceil(maxW) + margin * 2;
    c.height = Math.ceil(lineH * lines.length + maxSag) + margin * 2;
    // resizing reset the context — set everything again
    ctx.font = fontStr;
    if ('letterSpacing' in ctx) ctx.letterSpacing = '0px'; // gaps applied manually
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.fillStyle = layer.textColor || '#ffffff';
    ctx.strokeStyle = layer.outlineColor || '#000000';
    ctx.lineWidth = outline * 2; // half the stroke falls outside the glyph
    lineData.forEach((ld, i) => {
      if (!ld.chars.length) return;
      const R = Math.max(ld.total, 1) / theta;
      const sag = R * (1 - Math.cos(Math.min(theta / 2, Math.PI)));
      // center each line's arc vertically on its nominal line slot
      const lineY = margin + maxSag / 2 + lineH * (i + 0.5) - dir * sag / 2;
      let s = -ld.total / 2; // arc-length cursor from the line's midpoint
      ld.chars.forEach((ch, j) => {
        const phi = (s + ld.widths[j] / 2) / R; // signed angle from arc midpoint
        ctx.save();
        ctx.translate(c.width / 2 + R * Math.sin(phi), lineY + dir * R * (1 - Math.cos(phi)));
        ctx.rotate(dir * phi);
        if (outline > 0) ctx.strokeText(ch, 0, 0);
        ctx.fillText(ch, 0, 0);
        ctx.restore();
        s += ld.widths[j] + spacingPx;
      });
    });
  }
  layer.img = c;
  layer.src = c.toDataURL('image/png');
  delete layer._albedo; // shader-ball albedo cache is stale now
}

export function createPatternLayer(img, src, name) {
  return {
    id: newId(),
    type: 'pattern',
    name: name || 'pattern',
    visible: true,
    opacity: 1,
    material: 'gloss',
    img, src,
    x: 0,          // tile offset
    y: 0,
    scale: 1,
    rotation: 0,
    flipH: false,
    flipV: false,
    rx: 0, ry: 0, rw: SIZE, rh: SIZE,  // region the tiled fill covers
  };
}

// wand-selection pattern fill: tile `img` across the whole sheet, clipped to
// the alpha of a SIZE×SIZE selection mask, baked into a normal image layer
export function createMaskedPatternLayer(maskCanvas, img, name) {
  const c = document.createElement('canvas');
  c.width = c.height = SIZE;
  const ctx = c.getContext('2d');
  ctx.fillStyle = ctx.createPattern(img, 'repeat');
  ctx.fillRect(0, 0, SIZE, SIZE);
  ctx.globalCompositeOperation = 'destination-in';
  ctx.drawImage(maskCanvas, 0, 0);
  ctx.globalCompositeOperation = 'source-over';
  const layer = createImageLayer(c, c.toDataURL('image/png'), name || 'pattern fill');
  // the canvas is already in doc space — undo createImageLayer's auto-fit
  layer.x = SIZE / 2;
  layer.y = SIZE / 2;
  layer.scale = 1;
  return layer;
}

// solid-color material patch — a resizable shape carrying its own color
// and material, so finishes (pearl, flake…) can be placed without an image
export function createFillLayer(color = '#e8e6e1') {
  return {
    id: newId(),
    type: 'fill',
    name: 'fill',
    visible: true,
    opacity: 1,
    material: 'gloss',
    color,
    shape: 'rect',         // rect | ellipse | triangle | diamond | stripe
    fillType: 'solid',     // solid | linear | radial
    color2: '#101114',     // gradient end color
    colorMid: null,        // optional third gradient stop (hex) — null = two-stop
    midPos: 0.5,           // mid stop position 0–1
    gradAngle: 0,          // linear gradient angle in degrees, 0 = left → right
    x: 0, y: 0, scale: 1, rotation: 0, flipH: false, flipV: false,
    rx: SIZE / 2 - 300, ry: SIZE / 2 - 200, rw: 600, rh: 400,
  };
}

// shape silhouette for a fill layer, built inside an arbitrary rect (the
// layer's region, or a thumbnail box)
const artworkPaths = new WeakMap();
export function fillShapePath(shape, rx, ry, rw, rh, artwork) {
  if (shape === 'artwork' && artwork) {
    const [x,y,w,h] = artwork.box;
    if (!artworkPaths.has(artwork)) artworkPaths.set(artwork, new Path2D(artwork.path));
    const path = new Path2D();
    path.addPath(artworkPaths.get(artwork), new DOMMatrix([rw/w,0,0,rh/h,rx-x*rw/w,ry-y*rh/h]));
    return path;
  }
  const p = new Path2D();
  switch (shape) {
    case 'ellipse':
      p.ellipse(rx + rw / 2, ry + rh / 2, rw / 2, rh / 2, 0, 0, Math.PI * 2);
      break;
    case 'triangle': // isoceles, pointing up
      p.moveTo(rx + rw / 2, ry);
      p.lineTo(rx + rw, ry + rh);
      p.lineTo(rx, ry + rh);
      p.closePath();
      break;
    case 'diamond':
      p.moveTo(rx + rw / 2, ry);
      p.lineTo(rx + rw, ry + rh / 2);
      p.lineTo(rx + rw / 2, ry + rh);
      p.lineTo(rx, ry + rh / 2);
      p.closePath();
      break;
    case 'stripe': { // parallelogram slanted 45°, clamped to stay in the region
      const sh = Math.min(rh, rw);
      p.moveTo(rx + sh, ry);
      p.lineTo(rx + rw, ry);
      p.lineTo(rx + rw - sh, ry + rh);
      p.lineTo(rx, ry + rh);
      p.closePath();
      break;
    }
    default:
      p.rect(rx, ry, rw, rh);
  }
  return p;
}

// solid color or a color → color2 gradient spanning the given rect
export function fillPaintStyle(ctx, layer, rx, ry, rw, rh) {
  const color = layer.color || '#ffffff';
  if ((layer.fillType || 'solid') === 'solid') return color;
  const cx = rx + rw / 2, cy = ry + rh / 2;
  let g;
  if (layer.fillType === 'radial') {
    // region center out to the farthest corner
    g = ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.hypot(rw, rh) / 2);
  } else {
    const a = (layer.gradAngle || 0) * Math.PI / 180;
    const dx = Math.cos(a), dy = Math.sin(a);
    const half = (Math.abs(dx) * rw + Math.abs(dy) * rh) / 2;
    g = ctx.createLinearGradient(cx - dx * half, cy - dy * half, cx + dx * half, cy + dy * half);
  }
  g.addColorStop(0, color);
  if (layer.colorMid) {
    const mid = Math.max(0.02, Math.min(0.98, layer.midPos ?? 0.5));
    g.addColorStop(mid, layer.colorMid);
  }
  g.addColorStop(1, layer.color2 || '#101114');
  return g;
}

// ---------- car pattern layer ----------
// A full-sheet layer drawn from one of the kit's own colour-keyed designs
// (see patterns.js). `img` is the KEYED pattern (red/green/blue slots);
// what gets painted is the recoloured canvas, cached on the layer and
// rebuilt only when the colours change.
import { normalizeColors as normalizePatternColors, recolorPattern, DEFAULT_COLORS as PATTERN_DEFAULT_COLORS } from './patterns.js';

export function createCarPatternLayer(patternId, img, colors, src) {
  return {
    id: newId(),
    type: 'carpattern',
    name: 'car pattern',
    visible: true,
    opacity: 1,
    material: 'gloss',
    fx: null,
    patternId: patternId || null,
    colors: normalizePatternColors(colors),
    img,
    // the keyed pattern travels inside the project JSON so it stays self-contained
    src: src || (img && typeof img.src === 'string' && img.src.startsWith('data:') ? img.src : keyedPatternDataURL(img)),
    x: SIZE / 2, y: SIZE / 2, scale: 1, rotation: 0, flipH: false, flipV: false,
    rx: 0, ry: 0, rw: SIZE, rh: SIZE, // crop window — full sheet by default
    _recolor: null,
  };
}

function keyedPatternDataURL(img) {
  if (!img) return null;
  try {
    const c = document.createElement('canvas');
    c.width = img.naturalWidth || img.width; c.height = img.naturalHeight || img.height;
    c.getContext('2d').drawImage(img, 0, 0);
    return c.toDataURL('image/png');
  } catch { return null; }
}

export function setCarPatternColors(layer, colors) {
  layer.colors = normalizePatternColors(colors); // a fresh array — duplicates never share one
  layer._recolor = null;
  delete layer._albedo;
  return layer.colors;
}

// the recoloured sheet, rebuilt when the colours or the keyed image change
export function carPatternCanvas(layer) {
  const colors = normalizePatternColors(layer.colors);
  const key = colors.join(',');
  const c = layer._recolor;
  if (c && c.key === key && c.img === layer.img) return c.canvas;
  const canvas = recolorPattern(layer.img, colors);
  layer._recolor = { key, img: layer.img, canvas };
  return canvas;
}

export const isRegionLayer = (l) => l.type === 'pattern' || l.type === 'fill' || l.type === 'carpattern';

// Paint blend modes — separable modes only: on a transparent backdrop they
// degrade to plain source-over, so the spec-map silhouette pass (which draws
// each layer onto an empty scratch canvas) is unaffected by a layer's blend.
export const BLEND_MODES = {
  normal: { label: 'Normal', op: 'source-over' },
  multiply: { label: 'Multiply', op: 'multiply' },
  screen: { label: 'Screen', op: 'screen' },
  overlay: { label: 'Overlay', op: 'overlay' },
  'soft-light': { label: 'Soft light', op: 'soft-light' },
};

// ---------- compositing ----------

const paintCanvas = document.createElement('canvas');
paintCanvas.width = paintCanvas.height = SIZE;
const specCanvas = document.createElement('canvas');
specCanvas.width = specCanvas.height = SIZE;
const scratch = document.createElement('canvas');
scratch.width = scratch.height = SIZE;
// dedicated fx scratch canvases — drawLayer is itself called with `scratch`
// as the target (applyTint, renderSpec), so effects need their own buffers
const fxScratch = document.createElement('canvas');
fxScratch.width = fxScratch.height = SIZE;
const fxTint = document.createElement('canvas');
fxTint.width = fxTint.height = SIZE;

// the layer's own pixels, without opacity/blend/effects
function drawLayerContent(ctx, layer) {
  if (layer.type === 'fill') {
    const rx = layer.rx ?? 0, ry = layer.ry ?? 0, rw = layer.rw ?? SIZE, rh = layer.rh ?? SIZE;
    ctx.fillStyle = fillPaintStyle(ctx, layer, rx, ry, rw, rh);
    ctx.fill(fillShapePath(layer.shape, rx, ry, rw, rh, layer.artwork));
  } else if (layer.type === 'carpattern') {
    // the kit's own design, recoloured — full sheet, clipped to the crop window
    ctx.save();
    ctx.beginPath();
    ctx.rect(layer.rx ?? 0, layer.ry ?? 0, layer.rw ?? SIZE, layer.rh ?? SIZE);
    ctx.clip();
    ctx.drawImage(carPatternCanvas(layer), 0, 0, SIZE, SIZE);
    ctx.restore();
  } else if (layer.type === 'pattern') {
    // tiling fill across a region (seamless textures, e.g. SimTex Pro)
    const pat = ctx.createPattern(layer.img, 'repeat');
    pat.setTransform(new DOMMatrix()
      .translate(layer.x, layer.y)
      .rotate(layer.rotation)
      .scale(layer.scale * (layer.flipH ? -1 : 1), layer.scale * (layer.flipV ? -1 : 1)));
    ctx.fillStyle = pat;
    ctx.fillRect(layer.rx ?? 0, layer.ry ?? 0, layer.rw ?? SIZE, layer.rh ?? SIZE);
  } else if (layer.corners && layer.corners.length === 4) {
    // Corner pin: the four points fully describe placement, so the affine
    // matrix is bypassed entirely rather than composed with it.
    ctx.save();
    drawWarped(ctx, layer.img, layer.corners, layer.cornerFit || 'stretch',
               layer.cornerPan || { x: 0, y: 0 }, layer.cornerZoom || 1,
               !!layer.flipH, !!layer.flipV);
    ctx.restore();
  } else {
    ctx.save();
    const m = layerMatrix(layer);
    ctx.transform(m.a, m.b, m.c, m.d, m.e, m.f);
    ctx.drawImage(layer.img, -layer.img.width / 2, -layer.img.height / 2);
    ctx.restore();
  }
}

// ---------- halftone fade ----------
// A layer dissolves into a screen of dots (or bars) along one direction —
// the classic livery "speed fade". Geometry is worked out from the layer's
// doc-space corners projected onto the fade axis, so rotation/skew/corner
// pins all fade along the same world direction the user picked.
//
// Returns the band in axis coordinates: u runs along the fade direction,
// v across it. Solid up to uStart, dots shrinking to nothing at u1.
export function fadeBand(corners, angleDeg, fadePct) {
  const a = (angleDeg * Math.PI) / 180;
  const dx = Math.cos(a), dy = Math.sin(a);
  let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
  for (const c of corners) {
    const u = c.x * dx + c.y * dy;
    const v = -c.x * dy + c.y * dx;
    if (u < u0) u0 = u; if (u > u1) u1 = u;
    if (v < v0) v0 = v; if (v > v1) v1 = v;
  }
  const f = Math.max(0, Math.min(100, fadePct)) / 100;
  const uStart = u1 - (u1 - u0) * f;
  return { u0, u1, v0, v1, uStart, dx, dy };
}

// dot radius (as a fraction of half a cell) at position u inside the band:
// full at uStart so the screen meets the solid region seamlessly, zero at u1.
// sqrt keeps the *area* ramp linear, which is what reads as an even fade.
export function fadeDotFrac(u, band) {
  const span = band.u1 - band.uStart;
  if (span <= 0) return u < band.u1 ? 1 : 0;
  const t = (band.u1 - u) / span;
  return t <= 0 ? 0 : t >= 1 ? 1 : Math.sqrt(t);
}

// ---- seeded randomness for the rip / glitch styles ----
// Both styles are "random" but must render identically on every frame, in
// the paint AND spec passes, and after a reload — so everything derives from
// one integer seed (fx.fadeSeed, else a hash of the layer id).
export const FADE_STYLES = ['dots', 'lines', 'rip', 'scan', 'glitch'];

export function hashSeed(str) { // FNV-1a, 32-bit
  let h = 0x811c9dc5;
  const s = String(str);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

export function fadeSeedOf(layer, fx) {
  return Number.isFinite(fx && fx.fadeSeed) ? (fx.fadeSeed >>> 0) : hashSeed(layer.id || 'layer');
}

// integer lattice hash → [0, 1). (seed, i, k) must be stable, so no PRNG
// state — any point can be evaluated on its own.
function latticeHash(seed, i, k) {
  let h = (seed ^ Math.imul(i | 0, 0x9E3779B1) ^ Math.imul((k | 0) + 1, 0x85EBCA77)) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x2C1B3C6D);
  h = Math.imul(h ^ (h >>> 12), 0x297A2D39);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

// mulberry32 — a tiny seeded PRNG for the sequential plans (shreds, slices)
function seededRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 1-D value noise in [-1, 1]: `octaves` layers of smoothstep-interpolated
// lattice values, each twice the frequency and half the amplitude of the
// last. t is in "coarse wavelengths" — integer t hits a lattice point.
export function ripNoise(seed, t, octaves = 3, persistence = 0.5) {
  let sum = 0, norm = 0, amp = 1, f = 1;
  for (let k = 0; k < octaves; k++) {
    const x = t * f, i = Math.floor(x), fr = x - i;
    // linear interpolation keeps the creases sharp (smoothstep reads as a
    // wobble, not a tear)
    const a = latticeHash(seed, i, k) * 2 - 1;
    const b = latticeHash(seed, i + 1, k) * 2 - 1;
    sum += (a + (b - a) * fr) * amp;
    norm += amp; amp *= persistence; f *= 2;
  }
  return sum / norm;
}

// torn edge: the solid region ends at uStart; past it the paper tears along
// a noise profile that wanders up to RIP_DEPTH of the band length. Returns
// the edge sampled along v: [{ v, u }], every `step` px, covering the band
// (plus padding) — u is always within [uStart, uStart + RIP_DEPTH * L].
// Four octaves: a slow wander (8 cells) down to fibre-scale nicks (1 cell).
export const RIP_DEPTH = 0.7;
export function ripProfile(seed, band, cell) {
  const L = Math.max(0, band.u1 - band.uStart);
  const pad = cell;
  const step = Math.max(1.5, cell / 5);
  const wave = cell * 8; // coarse wavelength along the edge
  const pts = [];
  for (let v = band.v0 - pad; v <= band.v1 + pad + step; v += step) {
    const n = ripNoise(seed, v / wave, 4, 0.55); // [-1, 1]
    pts.push({ v, u: band.uStart + L * RIP_DEPTH * 0.5 * (1 + n) });
  }
  return pts;
}

// detached slivers past the tear — [{ u, v, w, h, rot }], w along u, h along
// v. Each is placed past the local edge, a distance t into the remaining
// gap; density falls off toward u1 (acceptance ∝ (1 - t)²).
export function ripShreds(seed, band, cell) {
  const L = Math.max(0, band.u1 - band.uStart);
  const span = band.v1 - band.v0 + cell * 2;
  if (L <= 0 || span <= 0) return [];
  const rng = seededRng(seed ^ 0x5bd1e995);
  const wave = cell * 8;
  const candidates = Math.min(6000, Math.round((L * span) / (cell * cell) * 0.25));
  const out = [];
  for (let i = 0; i < candidates; i++) {
    const t = rng();                       // distance past the local edge → u1
    const keep = rng();
    const v = band.v0 - cell + rng() * span;
    const w = cell * (0.25 + rng() * 1.3);
    const h = cell * (0.08 + rng() * 0.4);
    const rot = (rng() - 0.5) * 0.9;
    // irregular corners so the slivers read as torn bits, not confetti
    const skew = [rng(), rng(), rng(), rng()].map(x => (x - 0.5) * 0.8);
    if (keep > (1 - t) * (1 - t)) continue;
    const edge = band.uStart + L * RIP_DEPTH * 0.5 * (1 + ripNoise(seed, v / wave, 4, 0.55));
    const u = edge + w * 0.6 + t * Math.max(0, band.u1 - edge - w * 0.6);
    out.push({ u, v, w, h, rot, skew });
  }
  return out;
}

// glitch plan: strips across the fade axis (random heights 0.5–3 cells),
// each cut along u into segments that shift along the fade axis by an offset
// growing toward u1 and drop out with probability rising to 1 at u1.
// Returns [{ v, h, segs: [{ u, w, shift, keep }] }]; strips tile
// [v0 - cell, v1 + cell] with no gaps, segments tile [uStart, u1].
export function glitchSlices(seed, band, cell) {
  const L = Math.max(0, band.u1 - band.uStart);
  const vA = Math.floor(band.v0 - cell), vB = band.v1 + cell;
  const rng = seededRng(seed ^ 0x27d4eb2f);
  const maxShift = Math.max(cell, Math.min(L * 0.35, cell * 8));
  const strips = [];
  if (L <= 0) return strips;
  for (let v = vA; v < vB;) {
    // mostly thin strips with the odd tall one, like dropped scanlines
    // whole-pixel heights/widths/shifts: fractional blits resample into
    // semi-transparent hairlines, which the spec map must not pick up
    const r = rng();
    const h = Math.round(cell * (0.5 + 2.5 * r * r));
    // ~30% of strips stay put so the glitch reads as broken rows, not a smear
    const dir = rng() < 0.3 ? 0 : rng() < 0.5 ? -1 : 1;
    const amt = 0.2 + rng() * 0.8;
    const segs = [];
    for (let u = Math.floor(band.uStart); u < band.u1;) {
      // long runs along the fade axis so the rows read as rows, not tiles
      const w = Math.min(band.u1 - u, Math.round(cell * (6 + rng() * 14)));
      const t = (u + w / 2 - band.uStart) / L;    // 0 at the solid edge → 1 at u1
      const keep = rng() < 1 - t;
      const shift = Math.round(dir * amt * t * maxShift);
      segs.push({ u, w, shift, keep });
      u += w;
    }
    strips.push({ v, h: Math.min(h, vB - v), segs });
    v += h;
  }
  return strips;
}

// paint the fade mask (white where the layer survives) into ctx (doc space)
function paintFadeMask(ctx, layer, fx) {
  const band = fadeBand(layerCorners(layer), fx.fadeAngle || 0, fx.fade);
  const cell = Math.max(4, Math.min(64, fx.fadeCell || 14));
  ctx.save();
  ctx.clearRect(0, 0, SIZE, SIZE);
  // rotate into band space: x → u, y → v
  ctx.setTransform(band.dx, band.dy, -band.dy, band.dx, 0, 0);
  ctx.fillStyle = '#fff';
  const pad = cell; // spill past the bbox so nothing clips at the edges
  ctx.fillRect(band.u0 - pad, band.v0 - pad, band.uStart - band.u0 + pad, band.v1 - band.v0 + pad * 2);
  const path = new Path2D();
  const half = cell / 2;
  const span = band.v1 - band.v0 + pad * 2;
  if (fx.fadeStyle === 'rip') {
    // torn paper: one polygon from the solid edge out along the noise
    // profile, then detached slivers. Hard edges only — no soft alpha — so
    // the spec map tears in exactly the same place.
    const seed = fadeSeedOf(layer, fx);
    const prof = ripProfile(seed, band, cell);
    path.moveTo(band.uStart - 1, prof[0].v);
    for (const p of prof) path.lineTo(p.u, p.v);
    path.lineTo(band.uStart - 1, prof[prof.length - 1].v);
    path.closePath();
    for (const s of ripShreds(seed, band, cell)) {
      const c = Math.cos(s.rot), sn = Math.sin(s.rot);
      const hw = s.w / 2, hh = s.h / 2, k = s.skew;
      // quad in local (a along w, b along h) → rotated into band space
      const corners = [[-hw, -hh * (1 + k[0])], [hw * (1 + k[1]), -hh], [hw, hh * (1 + k[2])], [-hw * (1 + k[3]), hh]];
      corners.forEach(([a, b], i) => {
        const x = s.u + a * c - b * sn, y = s.v + a * sn + b * c;
        if (i === 0) path.moveTo(x, y); else path.lineTo(x, y);
      });
      path.closePath();
    }
  } else if (fx.fadeStyle === 'scan') {
    // scanlines: rows ALONG the fade axis at the cell pitch, each tapering
    // from a full cell (rows touch → flush with the solid region) to nothing
    // at u1. Each row is one tapered polygon sampled every cell along u.
    const L = band.u1 - band.uStart;
    const steps = Math.max(2, Math.ceil(L / Math.max(2, cell / 2)));
    const thick = u => {
      const t = L > 0 ? Math.max(0, Math.min(1, (band.u1 - u) / L)) : 0;
      return t > 0 ? cell * t + 0.6 : 0; // +0.6px: kill hairline seams between touching rows
    };
    for (let v = band.v0 - pad + half; v < band.v1 + pad; v += cell) {
      path.moveTo(band.uStart - 1, v - thick(band.uStart) / 2);
      for (let i = 0; i <= steps; i++) {
        const u = band.uStart + (L * i) / steps;
        path.lineTo(u, v - thick(u) / 2);
      }
      for (let i = steps; i >= 0; i--) {
        const u = band.uStart + (L * i) / steps;
        path.lineTo(u, v + thick(u) / 2);
      }
      path.lineTo(band.uStart - 1, v + thick(band.uStart) / 2);
      path.closePath();
    }
  } else if (fx.fadeStyle === 'lines') {
    // bars across the fade direction, thinning toward the end
    for (let u = band.uStart; u < band.u1 + cell; u += cell) {
      const t = fadeDotFrac(u + half, band);
      if (t <= 0) continue;
      const w = cell * t * t; // linear in coverage
      path.rect(u + half - w / 2, band.v0 - pad, w, band.v1 - band.v0 + pad * 2);
    }
  } else {
    // staggered dot screen — offset every other row so the fade reads
    // as a screen instead of a grid
    let row = 0;
    for (let v = band.v0 - pad; v < band.v1 + pad; v += cell, row++) {
      const off = row % 2 ? half : 0;
      for (let u = band.uStart + off; u < band.u1 + cell; u += cell) {
        const t = fadeDotFrac(u, band);
        if (t <= 0) continue;
        // oversized at the band start so neighbouring dots overlap and the
        // screen meets the solid region with no visible seam; they separate
        // into a true dot screen about a third of the way in
        const r = half * 1.5 * t;
        path.moveTo(u + r, v);
        path.arc(u, v, r, 0, Math.PI * 2);
      }
    }
  }
  ctx.fill(path);
  ctx.restore();
}

// band-space scratch canvases for the glitch pass (sized on demand to the
// band's bbox: A = the layer rotated into band space, B/C = RGB-split work)
const glitchBufs = [0, 1, 2].map(() => document.createElement('canvas'));
function sizeGlitchBufs(w, h, count) {
  for (let i = 0; i < count; i++) {
    const c = glitchBufs[i];
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  }
}

// Glitch is a displacement, not a mask: the band is cut into strips and the
// surviving segments are redrawn shifted along the fade axis. Works on the
// doc-space layer buffer in place. Paint-only extra: an RGB split that draws
// the R and B channels offset in opposite directions (channel isolation via
// multiply-fill + destination-in, recombined additively).
function glitchPass(rctx, layer, fx, forSpec) {
  const band = fadeBand(layerCorners(layer), fx.fadeAngle || 0, fx.fade);
  const cell = Math.max(4, Math.min(64, fx.fadeCell || 14));
  const L = band.u1 - band.uStart;
  if (L <= 0) return;
  const split = forSpec ? 0 : Math.max(0, Math.min(12, fx.glitchSplit ?? 4));
  const pad = cell, margin = 16;
  // band-space buffer covers u ∈ [uStart - margin, u1 + pad], v ∈ [v0 - pad, v1 + pad]
  // whole-pixel origin so strip blits land on the pixel grid (see glitchSlices)
  const bu0 = Math.floor(band.uStart - margin), bv0 = Math.floor(band.v0 - pad);
  const W = Math.min(4096, Math.ceil(band.u1 + pad - bu0));
  const H = Math.min(4096, Math.ceil(band.v1 + pad - bv0));
  sizeGlitchBufs(W, H, split > 0 ? 3 : 1);
  const [bufA, bufB, bufC] = glitchBufs;
  const actx = bufA.getContext('2d');
  actx.save();
  actx.clearRect(0, 0, W, H);
  // doc → band: u = dx·x + dy·y - bu0, v = -dy·x + dx·y - bv0
  actx.setTransform(band.dx, -band.dy, band.dy, band.dx, -bu0, -bv0);
  actx.drawImage(fxScratch, 0, 0);
  actx.restore();
  let src = bufA;
  if (split > 0) {
    const bctx = bufB.getContext('2d'), cctx = bufC.getContext('2d');
    cctx.clearRect(0, 0, W, H);
    cctx.globalCompositeOperation = 'lighter';
    for (const [color, off] of [['#ff0000', split], ['#00ff00', 0], ['#0000ff', -split]]) {
      bctx.globalCompositeOperation = 'source-over';
      bctx.clearRect(0, 0, W, H);
      bctx.drawImage(bufA, off, 0);
      bctx.globalCompositeOperation = 'multiply';
      bctx.fillStyle = color;
      bctx.fillRect(0, 0, W, H);
      bctx.globalCompositeOperation = 'destination-in';
      bctx.drawImage(bufA, off, 0);
      cctx.drawImage(bufB, 0, 0);
    }
    bctx.globalCompositeOperation = 'source-over';
    cctx.globalCompositeOperation = 'source-over';
    src = bufC;
  }
  // redraw the band strip by strip into the doc-space buffer
  rctx.save();
  rctx.setTransform(band.dx, band.dy, -band.dy, band.dx, 0, 0);
  rctx.clearRect(band.uStart, bv0, band.u1 + pad - band.uStart, H);
  for (const strip of glitchSlices(fadeSeedOf(layer, fx), band, cell)) {
    const sy = strip.v - bv0;
    for (const seg of strip.segs) {
      if (!seg.keep) continue;
      rctx.drawImage(src, seg.u - bu0, sy, seg.w, strip.h, seg.u + seg.shift, strip.v, seg.w, strip.h);
    }
  }
  rctx.restore();
}

export function drawLayer(ctx, layer, forSpec = false) {
  // layer effects apply only to raster layers (image/text). Stroke changes
  // the design silhouette so it renders in both paint and spec passes;
  // shadow and glow are paint-only cosmetics.
  const fx = layer.fx;
  const isRaster = layer.img && (layer.type === 'image' || layer.type === 'text');
  const hasImgFx = fx && isRaster;
  const doStroke = hasImgFx && fx.strokeW > 0;
  const doShadow = hasImgFx && !forSpec && fx.shadow > 0;
  const doGlow = hasImgFx && !forSpec && fx.glow > 0;
  // halftone fade changes the silhouette, so it runs in paint AND spec passes
  const doFade = fx && fx.fade > 0 && (isRaster || isRegionLayer(layer));
  // neon halo: from the fx slider, or implied by the Neon material itself
  // (bloom matParam). Paint-only — the sim spec map has no emissive channel.
  const neonAmt = !forSpec && isRaster
    ? Math.max(0, Math.min(60, (fx && fx.neon > 0 ? fx.neon
        : layer.material === 'neon' ? (resolveParams('neon', layer.matParams).bloom ?? 26)
        : 0)))
    : 0;
  ctx.save();
  ctx.globalAlpha = layer.opacity;
  ctx.globalCompositeOperation = (BLEND_MODES[layer.blend] || BLEND_MODES.normal).op;
  if (!doStroke && !doShadow && !doGlow && !neonAmt && !doFade) {
    drawLayerContent(ctx, layer);
    ctx.restore();
    return;
  }
  // render the transformed layer once into a doc-space buffer, then stamp
  // effects (bottom → top: shadow, glow, stroke) beneath the layer itself
  const rctx = fxScratch.getContext('2d');
  rctx.clearRect(0, 0, SIZE, SIZE);
  drawLayerContent(rctx, layer);
  if (doFade && fx.fadeStyle === 'glitch') {
    // glitch displaces the buffer rather than masking it; same seed in the
    // paint and spec passes keeps the two in step
    glitchPass(rctx, layer, fx, forSpec);
  } else if (doFade) {
    // punch the dot screen into the buffer first so every later effect
    // (shadow, glow, outline) follows the dots rather than the full shape
    paintFadeMask(fxTint.getContext('2d'), layer, fx);
    rctx.save();
    rctx.globalCompositeOperation = 'destination-in';
    rctx.drawImage(fxTint, 0, 0);
    rctx.restore();
  }
  if (doShadow) {
    // draw the buffer fully off-canvas and let the shadow land in view
    ctx.save();
    ctx.shadowColor = fx.shadowColor || '#000000';
    ctx.shadowBlur = Math.max(0, Math.min(60, fx.shadow));
    ctx.shadowOffsetX = SIZE + (fx.shadowDX ?? 8);
    ctx.shadowOffsetY = fx.shadowDY ?? 8;
    ctx.drawImage(fxScratch, -SIZE, 0);
    ctx.restore();
  }
  if (doGlow) {
    ctx.save();
    ctx.shadowColor = fx.glowColor || '#ffffff';
    ctx.shadowBlur = Math.max(1, Math.min(60, fx.glow));
    ctx.shadowOffsetX = SIZE; // zero net offset — glow sits behind the layer
    ctx.shadowOffsetY = 0;
    for (let i = 0; i < 3; i++) ctx.drawImage(fxScratch, -SIZE, 0); // stamped for intensity
    ctx.restore();
  }
  if (neonAmt) {
    // tube-light look: wide additive halo in the neon color, then a tight
    // white-hot core. 'lighter' compositing is what sells the emissive read.
    const color = (fx && fx.neonColor) || layer.textColor || layer.color || '#39ff14';
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.shadowColor = color;
    ctx.shadowBlur = neonAmt * 2;
    ctx.shadowOffsetX = SIZE;
    ctx.shadowOffsetY = 0;
    for (let i = 0; i < 4; i++) ctx.drawImage(fxScratch, -SIZE, 0);
    ctx.shadowColor = '#ffffff';
    ctx.shadowBlur = Math.max(1, neonAmt * 0.4);
    for (let i = 0; i < 2; i++) ctx.drawImage(fxScratch, -SIZE, 0);
    ctx.restore();
  }
  if (doStroke) {
    const w = Math.max(0, Math.min(40, fx.strokeW));
    // silhouette tinted with the stroke color (applyTint's source-in trick)
    const tctx = fxTint.getContext('2d');
    tctx.clearRect(0, 0, SIZE, SIZE);
    tctx.save();
    tctx.drawImage(fxScratch, 0, 0);
    tctx.globalCompositeOperation = 'source-in';
    tctx.fillStyle = fx.strokeColor || '#000000';
    tctx.fillRect(0, 0, SIZE, SIZE);
    tctx.restore();
    // stamp around a circle; intermediate radii close gaps on wide strokes
    const radii = w > 12 ? [w, w * 2 / 3, w / 3] : w > 4 ? [w, w / 2] : [w];
    const steps = Math.max(12, Math.ceil(w * 1.5));
    for (const r of radii) {
      for (let k = 0; k < steps; k++) {
        const a = (k / steps) * Math.PI * 2;
        ctx.drawImage(fxTint, Math.cos(a) * r, Math.sin(a) * r);
      }
    }
  }
  ctx.drawImage(fxScratch, 0, 0);
  ctx.restore();
}

export function mixHex(hexA, hexB, t) {
  const a = [1, 3, 5].map(i => parseInt(hexA.slice(i, i + 2), 16));
  const b = [1, 3, 5].map(i => parseInt(hexB.slice(i, i + 2), 16));
  return '#' + a.map((v, i) => Math.round(v + (b[i] - v) * t).toString(16).padStart(2, '0')).join('');
}

// material tint: a color wash over the layer's paint — at high metallic the
// sim colors reflections from the paint underneath, so this is how you shift
// what a pearl/candy/flake finish reads as (e.g. pearl drifting warm/yellow
// under showroom lighting → tint it cool).
function applyTint(ctx, layer) {
  const p = layer.matParams;
  const amt = (p?.tintAmt || 0) / 100;
  if (!amt || !p.tint) return;
  const sctx = scratch.getContext('2d');
  sctx.clearRect(0, 0, SIZE, SIZE);
  drawLayer(sctx, layer, false);
  sctx.save();
  sctx.globalCompositeOperation = 'source-in';
  sctx.fillStyle = p.tint;
  sctx.fillRect(0, 0, SIZE, SIZE);
  sctx.restore();
  ctx.save();
  ctx.globalAlpha = amt;
  ctx.drawImage(scratch, 0, 0);
  ctx.restore();
}

// ghost material and "material only" layers exist solely in the spec map
function inPaintMap(layer) {
  return layer.visible && !(MATERIALS[layer.material] || {}).ghost && !layer.specOnly;
}

function paintBase(ctx, doc) {
  const bp = doc.baseMatParams;
  ctx.fillStyle = (bp?.tintAmt && bp.tint)
    ? mixHex(doc.baseColor, bp.tint, bp.tintAmt / 100)
    : doc.baseColor;
  ctx.fillRect(0, 0, SIZE, SIZE);
}

function paintLayerInto(ctx, layer) {
  drawLayer(ctx, layer, false);
  applyTint(ctx, layer);
}

export function renderPaint(doc) {
  const ctx = paintCanvas.getContext('2d');
  ctx.clearRect(0, 0, SIZE, SIZE);
  paintBase(ctx, doc);
  for (const layer of doc.layers) {
    if (inPaintMap(layer)) paintLayerInto(ctx, layer);
  }
  return paintCanvas;
}

// ---------- drag composite cache ----------
// While layers are being dragged, everything beneath and above them is
// static. buildDragCache pre-renders those two slabs once; renderPaintWithDrag
// then draws slab → moving layers → slab per frame instead of recompositing
// the whole stack. Returns null (caller falls back to renderPaint) when the
// moving layers aren't a contiguous run of the paint-visible stack, or when a
// layer above them uses a blend mode — a blended layer baked against a
// transparent backdrop wouldn't composite the same as against real paint.

const dragBelow = document.createElement('canvas');
dragBelow.width = dragBelow.height = SIZE;
const dragAbove = document.createElement('canvas');
dragAbove.width = dragAbove.height = SIZE;

export function buildDragCache(doc, movingIds) {
  const idxs = [];
  doc.layers.forEach((l, i) => { if (movingIds.has(l.id)) idxs.push(i); });
  if (!idxs.length) return null;
  const lo = idxs[0], hi = idxs[idxs.length - 1];
  for (let i = lo; i <= hi; i++) {
    const l = doc.layers[i];
    if (!movingIds.has(l.id) && inPaintMap(l)) return null; // static layer interleaved
  }
  for (let i = hi + 1; i < doc.layers.length; i++) {
    const l = doc.layers[i];
    if (inPaintMap(l) && l.blend && l.blend !== 'normal') return null;
  }

  const bctx = dragBelow.getContext('2d');
  bctx.clearRect(0, 0, SIZE, SIZE);
  paintBase(bctx, doc);
  for (let i = 0; i < lo; i++) {
    if (inPaintMap(doc.layers[i])) paintLayerInto(bctx, doc.layers[i]);
  }
  const actx = dragAbove.getContext('2d');
  actx.clearRect(0, 0, SIZE, SIZE);
  for (let i = hi + 1; i < doc.layers.length; i++) {
    if (inPaintMap(doc.layers[i])) paintLayerInto(actx, doc.layers[i]);
  }
  return { movingIds };
}

export function renderPaintWithDrag(doc, cache) {
  const ctx = paintCanvas.getContext('2d');
  ctx.clearRect(0, 0, SIZE, SIZE);
  ctx.drawImage(dragBelow, 0, 0);
  for (const layer of doc.layers) {
    if (cache.movingIds.has(layer.id) && inPaintMap(layer)) paintLayerInto(ctx, layer);
  }
  ctx.drawImage(dragAbove, 0, 0);
  return paintCanvas;
}

export function renderSpec(doc) {
  const ctx = specCanvas.getContext('2d');
  const base = MATERIALS[doc.baseMaterial] || MATERIALS.gloss;
  const baseP = resolveParams(doc.baseMaterial, doc.baseMatParams);
  ctx.clearRect(0, 0, SIZE, SIZE);
  if (base.tex) {
    ctx.drawImage(specTexture(base.tex, baseP), 0, 0);
  } else {
    ctx.fillStyle = `rgb(${baseP.met},${baseP.rough},${baseP.clear})`;
    ctx.fillRect(0, 0, SIZE, SIZE);
  }

  const sctx = scratch.getContext('2d');
  for (const layer of doc.layers) {
    if (!layer.visible) continue;
    // paint-only layers tint the color map but never stamp the spec — the
    // finish of whatever sits beneath them survives untouched
    if (layer.paintOnly) continue;
    const mat = MATERIALS[layer.material] || MATERIALS.gloss;
    const p = resolveParams(layer.material, layer.matParams);
    // paint the layer's silhouette, then fill it with the material —
    // flat channel values, or a procedural micro-texture for tex materials
    sctx.clearRect(0, 0, SIZE, SIZE);
    drawLayer(sctx, layer, true); // silhouette pass — stroke fx included, shadow/glow not
    if (layer.lumSpec && layer.lumSpec.amt > 0) {
      // weathered: spec follows the paint's lights and darks — mask from the
      // silhouette pass so shadow/glow fx still never stamp the spec
      const mask = sctx.getImageData(0, 0, SIZE, SIZE).data;
      sctx.clearRect(0, 0, SIZE, SIZE);
      drawLayer(sctx, layer, false);
      applyTint(sctx, layer);
      const img = sctx.getImageData(0, 0, SIZE, SIZE);
      const d = img.data;
      const { amt, invert } = layer.lumSpec;
      for (let i = 0; i < d.length; i += 4) {
        const a = mask[i + 3];
        if (!a) { d[i + 3] = 0; continue; }
        const lum = (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255;
        const c = lumSpecChannels(lum, p, !!invert, amt);
        d[i] = c.met; d[i + 1] = c.rough; d[i + 2] = c.clear; d[i + 3] = a;
      }
      sctx.putImageData(img, 0, 0);
    } else {
      sctx.save();
      sctx.globalCompositeOperation = 'source-in';
      if (mat.tex) {
        sctx.drawImage(specTexture(mat.tex, p), 0, 0);
      } else {
        sctx.fillStyle = `rgb(${p.met},${p.rough},${p.clear})`;
        sctx.fillRect(0, 0, SIZE, SIZE);
      }
      sctx.restore();
    }
    // spec stacking: Replace overwrites, Add brightens channels where layers
    // overlap (compound coats), Multiply darkens
    ctx.save();
    ctx.globalCompositeOperation =
      layer.specBlend === 'add' ? 'lighter' :
      layer.specBlend === 'multiply' ? 'multiply' : 'source-over';
    ctx.drawImage(scratch, 0, 0);
    ctx.restore();
  }
  return specCanvas;
}

// ---------- template overlay ----------

// Converts the template image into a recolored line overlay: "ink" (distance
// from white) becomes alpha, painted in the chosen color, optionally
// thickened. Cached — keyed on the template object's identity (a new load
// always creates a new object) plus the style settings.
let tplCache = { tpl: null, color: null, bold: null, canvas: null };

export function templateOverlay(doc) {
  if (!doc.template) return null;
  if (doc.templateColor === 'original') {
    return { img: doc.template.img, multiply: true };
  }
  if (tplCache.tpl === doc.template && tplCache.color === doc.templateColor
      && tplCache.bold === doc.templateBold) {
    return { img: tplCache.canvas, multiply: false };
  }

  const img = doc.template.img;
  const w = img.width, h = img.height;
  const work = document.createElement('canvas');
  work.width = w; work.height = h;
  const wctx = work.getContext('2d');
  wctx.drawImage(img, 0, 0);
  const data = wctx.getImageData(0, 0, w, h);
  const px = data.data;

  const tint = doc.templateColor;
  const tr = parseInt(tint.slice(1, 3), 16);
  const tg = parseInt(tint.slice(3, 5), 16);
  const tb = parseInt(tint.slice(5, 7), 16);
  for (let i = 0; i < px.length; i += 4) {
    // ink = how far the pixel is from pure white, scaled by its own alpha
    const ink = (255 - Math.min(px[i], px[i + 1], px[i + 2])) * (px[i + 3] / 255);
    px[i] = tr; px[i + 1] = tg; px[i + 2] = tb;
    px[i + 3] = ink;
  }
  wctx.putImageData(data, 0, 0);

  const out = document.createElement('canvas');
  out.width = w; out.height = h;
  const octx = out.getContext('2d');
  const offsets = doc.templateBold
    ? [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1]]
    : [[0, 0]];
  for (const [dx, dy] of offsets) octx.drawImage(work, dx, dy);

  tplCache = { tpl: doc.template, color: doc.templateColor, bold: doc.templateBold, canvas: out };
  return { img: out, multiply: false };
}

// ---------- hit testing ----------

// Downsampled per-layer alpha map for hit testing — cached on the layer and
// invalidated by img reference, so re-rasterized text layers refresh
// automatically. Never serialized (serializeDoc whitelists fields).
const HIT_MAX = 256;

function layerHitData(l) {
  if (l._hit && l._hit.img === l.img) return l._hit;
  try {
    const s = Math.min(1, HIT_MAX / Math.max(l.img.width, l.img.height));
    const w = Math.max(1, Math.round(l.img.width * s));
    const h = Math.max(1, Math.round(l.img.height * s));
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const cctx = c.getContext('2d', { willReadFrequently: true });
    cctx.drawImage(l.img, 0, 0, w, h);
    l._hit = { img: l.img, w, h, data: cctx.getImageData(0, 0, w, h).data };
  } catch {
    l._hit = { img: l.img, w: 0, h: 0, data: null }; // unreadable — treat as opaque
  }
  return l._hit;
}

// true when the layer has visible pixels at (or one sample around) a point in
// layer-local coords — so clicking a PNG's transparent corner falls through
function layerOpaqueAt(l, lx, ly) {
  const hd = layerHitData(l);
  if (!hd.data) return true;
  const px = Math.round((lx + l.img.width / 2) * (hd.w / l.img.width));
  const py = Math.round((ly + l.img.height / 2) * (hd.h / l.img.height));
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const x = px + dx, y = py + dy;
      if (x < 0 || y < 0 || x >= hd.w || y >= hd.h) continue;
      if (hd.data[(y * hd.w + x) * 4 + 3] > 12) return true;
    }
  }
  return false;
}

// all layers under a doc-space point, in selection-priority order: image
// layers top-down first (so region fills never block logo dragging), then
// pattern/fill regions top-down
export function hitTestAll(doc, px, py) {
  const hits = [];
  for (let i = doc.layers.length - 1; i >= 0; i--) {
    const l = doc.layers[i];
    if (!l.visible || l.locked || isRegionLayer(l)) continue;
    const local = toLocal(l, px, py);
    if (Math.abs(local.x) <= l.img.width / 2 && Math.abs(local.y) <= l.img.height / 2
        && layerOpaqueAt(l, local.x, local.y)) {
      hits.push(l);
    }
  }
  for (let i = doc.layers.length - 1; i >= 0; i--) {
    const l = doc.layers[i];
    if (!l.visible || l.locked || !isRegionLayer(l)) continue;
    if (px >= l.rx && px <= l.rx + l.rw && py >= l.ry && py <= l.ry + l.rh) {
      if (l.shape === 'artwork' && !scratch.getContext('2d').isPointInPath(
        fillShapePath(l.shape, l.rx, l.ry, l.rw, l.rh, l.artwork), px, py)) continue;
      hits.push(l);
    }
  }
  return hits;
}

export function hitTest(doc, px, py) {
  return hitTestAll(doc, px, py)[0] || null;
}

export function toLocal(layer, px, py) {
  const pt = layerMatrix(layer).inverse().transformPoint(new DOMPoint(px, py));
  return { x: pt.x, y: pt.y };
}

// corner positions of a layer in doc space (for selection box / handles)
export function layerCorners(layer) {
  if (isRegionLayer(layer)) {
    const { rx = 0, ry = 0, rw = SIZE, rh = SIZE } = layer;
    return [{ x: rx, y: ry }, { x: rx + rw, y: ry }, { x: rx + rw, y: ry + rh }, { x: rx, y: ry + rh }];
  }
  const hw = layer.img.width / 2;
  const hh = layer.img.height / 2;
  const m = layerMatrix(layer);
  return [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([x, y]) => {
    const pt = m.transformPoint(new DOMPoint(x, y));
    return { x: pt.x, y: pt.y };
  });
}

// ---------- (de)serialization ----------

export function serializeDoc(doc) {
  return {
    format: 'clearcoat/1',
    name: doc.name,
    target: doc.target,
    customNumber: !!doc.customNumber,
    baseColor: doc.baseColor,
    baseMaterial: doc.baseMaterial,
    baseMatParams: doc.baseMatParams || null,
    templateOpacity: doc.templateOpacity,
    templateColor: doc.templateColor,
    templateBold: doc.templateBold,
    template: doc.template ? doc.template.src : null,
    customFonts: (doc.customFonts || []).map(f => ({ name: f.name, data: f.data })),
    regionMap: doc.regionMap || null,
    drivers: (doc.drivers || []).map(d => ({
      id: d.id, name: d.name, number: d.number, custid: d.custid, enabled: d.enabled !== false,
    })),
    paintMask: doc.paintMask ? paintMaskToDataURL(doc.paintMask) : null,
    showUnpaintable: !!doc.showUnpaintable,
    patternCar: typeof doc.patternCar === 'string' && doc.patternCar ? doc.patternCar : null,
    groups: (doc.groups || []).map(g => ({ id: g.id, name: g.name, collapsed: !!g.collapsed })),
    layers: doc.layers.map(l => ({
      id: l.id, type: l.type, name: l.name,
      groupId: l.groupId || null,
      visible: l.visible, locked: !!l.locked, opacity: l.opacity, material: l.material,
      blend: l.blend || 'normal',
      matParams: l.matParams || null,
      specBlend: l.specBlend || 'replace',
      specOnly: !!l.specOnly,
      paintOnly: !!l.paintOnly,
      lumSpec: l.lumSpec || null,
      fx: l.fx || null,
      color: l.color,
      artwork: l.artwork, shape: l.shape, fillType: l.fillType, color2: l.color2, gradAngle: l.gradAngle,
      colorMid: l.colorMid ?? null, midPos: l.midPos ?? 0.5,
      src: l.src,
      // car pattern: which kit design + its three slot colours
      patternId: l.type === 'carpattern' ? (l.patternId || null) : undefined,
      colors: l.type === 'carpattern' && Array.isArray(l.colors) ? l.colors.slice(0, 3) : undefined,
      text: l.text, font: l.font, fontSize: l.fontSize,
      textColor: l.textColor, outlineColor: l.outlineColor, outlineWidth: l.outlineWidth,
      italic: l.italic, letterSpacing: l.letterSpacing,
      curve: l.curve || 0,
      variable: l.variable || null,
      x: l.x, y: l.y, scale: l.scale, scaleY: l.scaleY ?? null, rotation: l.rotation,
      skewX: l.skewX || 0, skewY: l.skewY || 0,
      flipH: l.flipH, flipV: l.flipV,
      rx: l.rx, ry: l.ry, rw: l.rw, rh: l.rh,
      // the traced outline, so a lasso layer can be re-shaped after a reload
      lassoPts: Array.isArray(l.lassoPts) ? l.lassoPts.map(q => ({ x: q.x, y: q.y })) : null,
      // corner-pin quad, absolute doc space
      corners: Array.isArray(l.corners) && l.corners.length === 4
        ? l.corners.map(q => ({ x: q.x, y: q.y })) : null,
      cornerFit: l.cornerFit || null,
      cornerPan: l.cornerPan ? { x: l.cornerPan.x, y: l.cornerPan.y } : null,
      cornerZoom: Number.isFinite(l.cornerZoom) ? l.cornerZoom : null,
    })),
  };
}

export function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    // Remote artwork must be fetched with CORS or the paint canvas becomes
    // tainted and every export (getImageData/toBlob) throws. Same-origin,
    // blob: and data: sources are unaffected by the attribute.
    if (/^https?:/i.test(src) && !src.startsWith(location.origin)) {
      img.crossOrigin = 'anonymous';
    }
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not load image'));
    img.src = src;
  });
}

// restore a saved lumSpec block — amt 0 means the feature is off (null)
function normalizeLumSpec(ls) {
  if (!ls || typeof ls !== 'object') return null;
  const amt = Math.max(0, Math.min(100, ls.amt ?? 0));
  return amt > 0 ? { amt, invert: !!ls.invert } : null;
}

// restore a saved fx block, coercing missing sub-fields to the UI defaults
function normalizeFx(fx) {
  if (!fx || typeof fx !== 'object') return null;
  return {
    strokeW: fx.strokeW ?? 0,
    strokeColor: fx.strokeColor || '#000000',
    shadow: fx.shadow ?? 0,
    shadowDX: fx.shadowDX ?? 8,
    shadowDY: fx.shadowDY ?? 8,
    shadowColor: fx.shadowColor || '#000000',
    glow: fx.glow ?? 0,
    glowColor: fx.glowColor || '#ffffff',
    neon: fx.neon ?? 0,
    neonColor: fx.neonColor || '#39ff14',
    fade: fx.fade ?? 0,
    fadeAngle: fx.fadeAngle ?? 0,
    fadeCell: fx.fadeCell ?? 14,
    fadeStyle: FADE_STYLES.includes(fx.fadeStyle) ? fx.fadeStyle : 'dots',
    fadeSeed: Number.isFinite(fx.fadeSeed) ? (fx.fadeSeed >>> 0) : null, // null = derive from layer id
    glitchSplit: Math.max(0, Math.min(12, fx.glitchSplit ?? 4)),
  };
}

export async function deserializeDoc(data) {
  const doc = createDoc();
  doc.name = data.name || doc.name;
  doc.target = ['car', 'helmet', 'suit'].includes(data.target) ? data.target : 'car';
  doc.customNumber = !!data.customNumber;
  doc.baseColor = data.baseColor || doc.baseColor;
  doc.baseMaterial = data.baseMaterial || doc.baseMaterial;
  doc.baseMatParams = data.baseMatParams || null;
  doc.templateOpacity = data.templateOpacity ?? doc.templateOpacity;
  doc.templateColor = data.templateColor || doc.templateColor;
  doc.templateBold = data.templateBold ?? doc.templateBold;
  if (data.template) {
    try {
      doc.template = { img: await loadImage(data.template), src: data.template };
    } catch { /* template image failed — drop it */ }
  }
  if (data.regionMap) {
    try {
      doc.regionMap = parseRegionMap(data.regionMap);
    } catch { /* bad region map — drop it */ }
  }
  // driver variants: tolerate junk rows, keep ids unique
  if (Array.isArray(data.drivers)) {
    const seen = new Set();
    for (const d of data.drivers) {
      if (!d || typeof d !== 'object') continue;
      let id = typeof d.id === 'string' && d.id ? d.id : null;
      if (!id || seen.has(id)) id = 'D' + newId();
      seen.add(id);
      doc.drivers.push({
        id, name: String(d.name ?? ''), number: String(d.number ?? ''),
        custid: String(d.custid ?? '').trim(), enabled: d.enabled !== false,
      });
    }
  }
  if (typeof data.paintMask === 'string' && data.paintMask) {
    try {
      doc.paintMask = await paintMaskFromDataURL(data.paintMask);
    } catch { /* mask image failed — bleed checks just switch off */ }
  }
  doc.showUnpaintable = !!data.showUnpaintable;
  doc.patternCar = typeof data.patternCar === 'string' && data.patternCar ? data.patternCar : null;
  // custom fonts must be live before text layers regenerate below
  doc.fontWarnings = [];
  for (const f of (data.customFonts || [])) {
    if (!f || !f.name || !f.data) continue;
    doc.customFonts.push({ name: f.name, data: f.data }); // keep the data even if it fails — don't lose it on resave
    try {
      await registerCustomFont(f.name, f.data);
    } catch {
      doc.fontWarnings.push(f.name); // bad font — its text falls back to a default face
    }
  }
  for (const l of (data.layers || [])) {
    try {
      if (l.type === 'fill') {
        doc.layers.push({
          ...createFillLayer(l.color || '#e8e6e1'),
          id: l.id || newId(), name: l.name || 'fill',
          visible: l.visible !== false, locked: !!l.locked, opacity: l.opacity ?? 1,
          material: l.material || 'gloss',
          blend: BLEND_MODES[l.blend] ? l.blend : 'normal',
          matParams: l.matParams || null,
          specBlend: l.specBlend || 'replace',
          specOnly: !!l.specOnly,
          paintOnly: !!l.paintOnly,
          lumSpec: normalizeLumSpec(l.lumSpec),
          artwork: typeof l.artwork?.path === 'string' && Array.isArray(l.artwork.box) &&
            l.artwork.box.length === 4 && l.artwork.box.every(Number.isFinite) &&
            l.artwork.box[2] > 0 && l.artwork.box[3] > 0 ? l.artwork : undefined,
          shape: l.shape || 'rect',
          fillType: l.fillType || 'solid',
          color2: l.color2 || '#101114',
          colorMid: l.colorMid || null,
          midPos: l.midPos ?? 0.5,
          gradAngle: l.gradAngle ?? 0,
          rx: l.rx ?? 0, ry: l.ry ?? 0, rw: l.rw ?? SIZE, rh: l.rh ?? SIZE,
        });
        continue;
      }
      if (l.type === 'text') {
        const layer = {
          id: l.id || newId(), type: 'text', name: l.name || 'text',
          visible: l.visible !== false, locked: !!l.locked, opacity: l.opacity ?? 1,
          material: l.material || 'gloss',
          blend: BLEND_MODES[l.blend] ? l.blend : 'normal',
          matParams: l.matParams || null,
          specBlend: l.specBlend || 'replace',
          specOnly: !!l.specOnly,
          paintOnly: !!l.paintOnly,
          lumSpec: normalizeLumSpec(l.lumSpec),
          img: null, src: l.src || null,
          text: l.text ?? 'TEXT', font: l.font || 'Arial Black',
          fontSize: l.fontSize ?? 160,
          textColor: l.textColor || '#ffffff',
          outlineColor: l.outlineColor || '#000000',
          outlineWidth: l.outlineWidth ?? 0,
          italic: !!l.italic, letterSpacing: l.letterSpacing ?? 0,
          curve: l.curve ?? 0,
          variable: typeof l.variable === 'string' && l.variable ? l.variable : null,
          fx: normalizeFx(l.fx),
          x: l.x ?? SIZE / 2, y: l.y ?? SIZE / 2,
          scale: l.scale ?? 1, scaleY: Number.isFinite(l.scaleY) ? l.scaleY : null,
          rotation: l.rotation ?? 0,
          skewX: l.skewX ?? 0, skewY: l.skewY ?? 0,
          flipH: !!l.flipH, flipV: !!l.flipV,
        };
        try {
          regenerateText(layer);
          doc.layers.push(layer);
          continue;
        } catch { /* regeneration failed — fall through to the saved raster */ }
      }
      const img = await loadImage(l.src);
      if (l.type === 'carpattern') {
        doc.layers.push({
          ...createCarPatternLayer(l.patternId, img, l.colors, l.src),
          id: l.id || newId(), name: l.name || 'car pattern',
          visible: l.visible !== false, locked: !!l.locked, opacity: l.opacity ?? 1,
          material: l.material || 'gloss',
          blend: BLEND_MODES[l.blend] ? l.blend : 'normal',
          matParams: l.matParams || null,
          specBlend: l.specBlend || 'replace',
          specOnly: !!l.specOnly,
          paintOnly: !!l.paintOnly,
          lumSpec: normalizeLumSpec(l.lumSpec),
          fx: normalizeFx(l.fx),
          rx: l.rx ?? 0, ry: l.ry ?? 0, rw: l.rw ?? SIZE, rh: l.rh ?? SIZE,
        });
        continue;
      }
      doc.layers.push({
        id: l.id || newId(),
        type: l.type === 'pattern' ? 'pattern' : 'image',
        name: l.name || 'image',
        visible: l.visible !== false, locked: !!l.locked, opacity: l.opacity ?? 1,
        material: l.material || 'gloss',
        blend: BLEND_MODES[l.blend] ? l.blend : 'normal',
        matParams: l.matParams || null,
        specBlend: l.specBlend || 'replace',
        specOnly: !!l.specOnly,
        paintOnly: !!l.paintOnly,
        lumSpec: normalizeLumSpec(l.lumSpec),
        fx: normalizeFx(l.fx),
        img, src: l.src,
        x: l.x ?? SIZE / 2, y: l.y ?? SIZE / 2,
        scale: l.scale ?? 1, scaleY: Number.isFinite(l.scaleY) ? l.scaleY : null,
        rotation: l.rotation ?? 0,
        skewX: l.skewX ?? 0, skewY: l.skewY ?? 0,
        flipH: !!l.flipH, flipV: !!l.flipV,
        rx: l.rx ?? 0, ry: l.ry ?? 0, rw: l.rw ?? SIZE, rh: l.rh ?? SIZE,
        corners: Array.isArray(l.corners) && l.corners.length === 4
          && l.corners.every(q => q && Number.isFinite(q.x) && Number.isFinite(q.y))
          ? l.corners.map(q => ({ x: q.x, y: q.y })) : null,
        cornerFit: l.cornerFit === 'cover' ? 'cover' : 'stretch',
        cornerPan: l.cornerPan && Number.isFinite(l.cornerPan.x) && Number.isFinite(l.cornerPan.y)
          ? { x: l.cornerPan.x, y: l.cornerPan.y } : { x: 0, y: 0 },
        cornerZoom: Number.isFinite(l.cornerZoom) ? l.cornerZoom : 1,
        lassoPts: Array.isArray(l.lassoPts) && l.lassoPts.length >= 3
          ? l.lassoPts.filter(q => q && Number.isFinite(q.x) && Number.isFinite(q.y))
                      .map(q => ({ x: q.x, y: q.y }))
          : null,
      });
    } catch { /* skip broken layer */ }
  }
  // groups are restored after the layers so broken/skipped layers can't leave
  // a group pointing at nothing: re-attach by id, then keep only groups that
  // still have members
  const savedGroupOf = new Map();
  for (const l of (data.layers || [])) {
    if (l && l.id && typeof l.groupId === 'string' && l.groupId) savedGroupOf.set(l.id, l.groupId);
  }
  const declared = new Set();
  const groups = [];
  for (const g of (Array.isArray(data.groups) ? data.groups : [])) {
    if (!g || typeof g.id !== 'string' || !g.id || declared.has(g.id)) continue;
    declared.add(g.id);
    groups.push({ id: g.id, name: typeof g.name === 'string' && g.name ? g.name : 'Group', collapsed: !!g.collapsed });
  }
  const used = new Set();
  for (const l of doc.layers) {
    const gid = savedGroupOf.get(l.id);
    if (gid && declared.has(gid)) { l.groupId = gid; used.add(gid); }
    else l.groupId = null;
  }
  doc.groups = groups.filter(g => used.has(g.id));
  return doc;
}
