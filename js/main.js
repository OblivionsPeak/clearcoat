import {
  SIZE, MATERIALS, PEARL_PRESETS, BLEND_MODES, createDoc, createImageLayer, createPatternLayer, createFillLayer,
  createMaskedPatternLayer,
  createTextLayer, regenerateText, fillShapePath, fillPaintStyle,
  GOOGLE_FONTS, registerCustomFont,
  renderPaint, renderSpec, hitTest, hitTestAll, layerCorners, isRegionLayer,
  buildDragCache, renderPaintWithDrag,
  serializeDoc, deserializeDoc, loadImage, cornersFromMatrix, layerMatrix,
  templateOverlay, defaultParams, resolveParams, mixHex, drawLayer,
  createCarPatternLayer, setCarPatternColors, carPatternCanvas, // car patterns
} from './engine.js';
// car patterns (see the "car patterns" block) — the kit's own colour-keyed designs
import { buildCatalog, saveCatalog, loadCatalog, getPattern, patternRank, recolorPattern,
         patternImage, DEFAULT_COLORS as PATTERN_DEFAULTS, PATTERN_STYLES } from './patterns.js';
import { detectPalette, splitByPalette } from './separate.js';
import { canvasToTGA, tgaToCanvas } from './tga.js';
import { psdToTemplate } from './psd.js';
import { renderBall, layerAlbedo } from './shaderball.js';
import { lightSweepSupported, lightSweepFrame } from './lightsweep.js';
import { showroomSupported, playShowroom } from './showroom.js';
import { studioSupported, openStudio, closeStudio, studioCanvas, studioSetShape, studioSetEnv } from './studio.js';
import * as persist from './persist.js';
import { LIBRARY, libraryItemToLayerSource } from './library.js';
import { TEXTURES, TEX_CATS, texThumb, texFull } from './textures.js';
import { wandSelect } from './wand.js';
import { lassoMask, lassoBounds, CLOSE_RADIUS } from './lasso.js';
import { parseRegionMap, createRegionMap, regionAt, regionById, mirrorPoint, mirrorLayerPlacement, uniqueRegionId, mirrorKindOf, mirrorPointKind } from './regions.js';
import { zonesToRegions, inferDecalPairs, applyOrientation, fitToZone, nearestRegion, offPaintFraction } from './zones.js';
import { initAdvisor } from './advisor.js';
// driver variants + sponsor row (see the "driver variants / sponsor row" block near the end)
import { applyVariant, newDriver, exportableDrivers, validCustidStr, hasVariables } from './variants.js';
import { measureOptical, layoutRow, cornersRect } from './layout.js';
// BRIEF: brief → livery generator (see the "Brief → livery" block at the end)
import * as briefLib from './brief.js';
// /BRIEF

// ---------- state ----------

let doc = createDoc();
let selectedId = null;        // primary selection: layer id, 'base', or null
const selectedIds = new Set(); // multi-select (layer ids only, never 'base')
let specView = false;
let shineView = false;
let shineStart = 0;
let dirty = true;             // composite needs re-render
// bleed check state (see "template zones: fit, hints, bleed" below)
const BLEED_WARN = 0.2;       // flag a layer when >20% of it lands off-paint
const BLEED_RES = 512;        // quarter-res sampling keeps the check cheap
let bleedTimer = null;
let bleedMask = { mask: null, img: null }; // paint mask downsampled to BLEED_RES
let bleedScratch = null;
let studioView = false;       // Studio 3D panel open
let studioDirty = true;       // studio textures need re-render + re-upload
let autosaveTimer = null;
let currentProjectId = null;  // browser project autosave writes through to (null = unsaved scratch)

const view = { x: 0, y: 0, zoom: 0.3 };   // doc → screen: screen = (doc + offset) * zoom

const $ = (id) => document.getElementById(id);
const viewport = $('viewport');
const vctx = viewport.getContext('2d');

// ---------- status bar ----------

let statusTimer = null;
function status(msg, cls = '') {
  const el = $('status-msg');
  el.textContent = msg;
  el.className = cls;
  clearTimeout(statusTimer);
  if (cls) statusTimer = setTimeout(() => { el.className = ''; el.textContent = 'Ready.'; }, 4000);
}

// ---------- coordinate transforms ----------

function screenToDoc(sx, sy) {
  return { x: sx / view.zoom - view.x, y: sy / view.zoom - view.y };
}
function docToScreen(dx, dy) {
  return { x: (dx + view.x) * view.zoom, y: (dy + view.y) * view.zoom };
}

function syncZoomReadout() {
  $('zoom-readout').textContent = Math.round(view.zoom * 100) + '%';
}

function fitView() {
  const w = viewport.clientWidth, h = viewport.clientHeight;
  view.zoom = Math.min(w / SIZE, h / SIZE) * 0.92;
  view.x = (w / view.zoom - SIZE) / 2;
  view.y = (h / view.zoom - SIZE) / 2;
  syncZoomReadout();
  requestRender();
}

function setZoom(z, cx, cy) {
  // keep doc point under (cx, cy) fixed
  const before = screenToDoc(cx, cy);
  view.zoom = Math.max(0.05, Math.min(8, z));
  const after = screenToDoc(cx, cy);
  view.x += after.x - before.x;
  view.y += after.y - before.y;
  syncZoomReadout();
  requestRender();
}

// ---------- viewport rendering ----------

let renderQueued = false;
function requestRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; draw(); });
}

function markDirty() {
  dirty = true;
  studioDirty = true; // studio picks fresh maps up on its next frame
  skipNextCapture = false; // a real edit followed an undo/redo — capture it
  requestRender();
  scheduleAutosave();
  scheduleBleedCheck();
}

// ---------- undo / redo ----------
// Snapshot-based: the autosave debounce also captures history, so one undo
// step ≈ one settled action (a slider drag, a move, a delete).

const undoStack = [];
const redoStack = [];
let suppressHistory = false;
// set right after an undo/redo restore: the next settled capture would only
// re-record the restored state (text layers re-rasterize, so the string may
// differ and would wrongly clear the redo stack). Any real edit clears it.
let skipNextCapture = false;

// Layer srcs, the template image, and custom font data are large base64
// strings — duplicating them into all 40 snapshot strings costs real memory.
// History snapshots store a short intern ref instead; the actual strings live
// once in a side table. Project export and autosave still serialize the full
// data — only history is interned.
const SRC_REF = '@cc-history-src:';
const internedSrcs = new Map();   // ref → src
const internedRefs = new Map();   // src → ref (dedupe)
let internSeq = 0;

function internString(s) {
  let ref = internedRefs.get(s);
  if (!ref) {
    ref = SRC_REF + (++internSeq);
    internedRefs.set(s, ref);
    internedSrcs.set(ref, s);
  }
  return ref;
}

// swap big strings for intern refs — serializeDoc returns fresh objects,
// so mutating them never touches the live doc
function internSnapshot(data) {
  for (const l of data.layers) {
    if (typeof l.src === 'string' && l.src) l.src = internString(l.src);
  }
  if (typeof data.template === 'string' && data.template) {
    data.template = internString(data.template);
  }
  for (const f of (data.customFonts || [])) {
    if (typeof f.data === 'string' && f.data) f.data = internString(f.data);
  }
  return data;
}

// swap intern refs back to real strings before deserializeDoc sees them
function resolveSnapshot(data) {
  const resolve = (s) =>
    (typeof s === 'string' && s.startsWith(SRC_REF)) ? (internedSrcs.get(s) ?? null) : s;
  for (const l of data.layers) l.src = resolve(l.src);
  data.template = resolve(data.template);
  for (const f of (data.customFonts || [])) f.data = resolve(f.data);
  return data;
}

// drop interned srcs no longer referenced by any remaining snapshot;
// the trailing quote keeps ":1" from matching ":10" etc.
function pruneInternedSrcs() {
  for (const [ref, src] of internedSrcs) {
    const needle = ref + '"';
    if (undoStack.some(s => s.includes(needle))) continue;
    if (redoStack.some(s => s.includes(needle))) continue;
    internedSrcs.delete(ref);
    internedRefs.delete(src);
  }
}

// data: an already-serialized doc (it gets interned/mutated — don't reuse it)
function captureHistory(data) {
  if (suppressHistory) return;
  if (skipNextCapture) { skipNextCapture = false; return; }
  const snap = JSON.stringify(internSnapshot(data || serializeDoc(doc)));
  if (undoStack[undoStack.length - 1] === snap) return;
  undoStack.push(snap);
  const evicted = undoStack.length > 40;
  if (evicted) undoStack.shift();
  const cleared = redoStack.length > 0;
  redoStack.length = 0;
  if (evicted || cleared) pruneInternedSrcs();
  updateUndoButtons();
}

// opening a project starts its own timeline — empty stacks let the prune
// sweep every interned src, so the tables fully clear
function resetHistory() {
  undoStack.length = 0;
  redoStack.length = 0;
  pruneInternedSrcs();
  updateUndoButtons();
}

function updateUndoButtons() {
  $('btn-undo').disabled = undoStack.length < 2;
  $('btn-redo').disabled = redoStack.length === 0;
}

async function applyHistory(snap) {
  suppressHistory = true;
  try {
    doc = await deserializeDoc(resolveSnapshot(JSON.parse(snap)));
    selectedId = null;
    selectedIds.clear();
    syncDocUI();
    markDirty();
  } finally {
    suppressHistory = false;
    // the autosave this restore scheduled must not re-capture the restored
    // state; markDirty from a real edit lifts this immediately
    skipNextCapture = true;
  }
  updateUndoButtons();
}

function undo() {
  if (undoStack.length < 2) return;
  redoStack.push(undoStack.pop());
  applyHistory(undoStack[undoStack.length - 1]);
}

function redo() {
  if (!redoStack.length) return;
  const snap = redoStack.pop();
  undoStack.push(snap);
  applyHistory(snap);
}

$('btn-undo').addEventListener('click', undo);
$('btn-redo').addEventListener('click', redo);

function selectedLayer() {
  return doc.layers.find(l => l.id === selectedId) || null;
}

const HANDLE_PX = 8;

// Composite cache: renderPaint/renderSpec draw into shared singleton canvases
// in engine.js, so "cache" just means skipping the call — valid while the doc
// is clean (`dirty` false) and the view mode matches the last render. Shine
// view is animated and never caches here.
let compositeCache = null;     // canvas from the last paint/spec render
let compositeCacheMode = null; // 'paint' | 'spec'

function draw() {
  const w = viewport.clientWidth, h = viewport.clientHeight;
  if (viewport.width !== w * devicePixelRatio || viewport.height !== h * devicePixelRatio) {
    viewport.width = w * devicePixelRatio;
    viewport.height = h * devicePixelRatio;
  }
  vctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
  vctx.clearRect(0, 0, w, h);

  let composite;
  // driver variants: while previewing a driver, the composite comes from a
  // variant copy of the doc — the live doc, selection and undo are untouched
  const rdoc = previewRenderDoc();
  if (shineView) {
    const frame = lightSweepFrame(
      renderPaint(rdoc), renderSpec(rdoc),
      (performance.now() - shineStart) / 1000, dirty,
    );
    composite = frame || renderPaint(rdoc); // WebGL unavailable → plain paint
    compositeCache = null; // shine touched both singletons — re-render next time
  } else if (drag && dragPaintCache && !specView) {
    // live layer drag: static slabs pre-rendered, only moving layers redraw
    composite = renderPaintWithDrag(doc, dragPaintCache);
    compositeCache = null;
  } else {
    const mode = specView ? 'spec' : 'paint';
    if (dirty || !compositeCache || compositeCacheMode !== mode) {
      compositeCache = specView ? renderSpec(rdoc) : renderPaint(rdoc);
      compositeCacheMode = mode;
    }
    composite = compositeCache;
  }
  dirty = false;

  vctx.save();
  vctx.scale(view.zoom, view.zoom);
  vctx.translate(view.x, view.y);

  // sheet shadow + paint
  vctx.save();
  vctx.shadowColor = 'rgba(0,0,0,.6)';
  vctx.shadowBlur = 40 / view.zoom;
  vctx.fillStyle = '#000';
  vctx.fillRect(0, 0, SIZE, SIZE);
  vctx.restore();
  vctx.imageSmoothingQuality = 'high';
  vctx.drawImage(composite, 0, 0);

  // template overlay — recolored linework, or multiply for 'original'
  if (doc.template && !specView && doc.templateOpacity > 0) {
    const ov = templateOverlay(doc);
    vctx.save();
    vctx.globalAlpha = doc.templateOpacity;
    if (ov.multiply) vctx.globalCompositeOperation = 'multiply';
    vctx.drawImage(ov.img, 0, 0, SIZE, SIZE);
    vctx.restore();
  }
  // unpaintable template area (the kit's Mask layer) — red tint at 25%
  if (doc.template && doc.paintMask && doc.showUnpaintable && !specView) {
    const tint = unpaintableTint(doc.paintMask);
    if (tint) vctx.drawImage(tint, 0, 0, SIZE, SIZE);
  }
  vctx.restore();

  // region map overlay — screen space, forced on while annotating
  if ((regionsView || annotateMode) && doc.regionMap) drawRegionOverlay();

  // annotate / marquee drag — live rectangle preview
  if (drag && (drag.mode === 'annotate' || drag.mode === 'marquee')) {
    const a = docToScreen(drag.startP.x, drag.startP.y);
    const b = docToScreen(drag.curP.x, drag.curP.y);
    vctx.save();
    vctx.strokeStyle = drag.mode === 'annotate' ? '#ff4d00' : '#2dd6c1';
    vctx.lineWidth = 1.5;
    vctx.setLineDash([4, 4]);
    vctx.strokeRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
    vctx.restore();
  }

  // lasso — live outline plus point handles, screen space
  if (lassoMode && lassoPts.length) {
    vctx.save();
    const pts = lassoPts.map(q => docToScreen(q.x, q.y));
    vctx.beginPath();
    vctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) vctx.lineTo(pts[i].x, pts[i].y);
    if (lassoCursor) vctx.lineTo(lassoCursor.x, lassoCursor.y);
    // Dark under-stroke first so the outline stays visible over any artwork.
    vctx.strokeStyle = 'rgba(0,0,0,.55)'; vctx.lineWidth = 3; vctx.stroke();
    vctx.strokeStyle = '#2dd6c1'; vctx.lineWidth = 1.5;
    vctx.setLineDash([5, 4]); vctx.stroke(); vctx.setLineDash([]);
    pts.forEach((q, i) => {
      vctx.beginPath();
      vctx.arc(q.x, q.y, i === 0 ? 5 : 3, 0, Math.PI * 2);
      vctx.fillStyle = i === 0 ? '#ff4d00' : '#2dd6c1';
      vctx.fill();
      vctx.strokeStyle = 'rgba(0,0,0,.6)'; vctx.lineWidth = 1; vctx.stroke();
    });
    vctx.restore();
  }

  // snap guides — full-viewport lines where the dragged layer locked on
  if (drag && (drag.snapLineX != null || drag.snapLineY != null)) {
    vctx.save();
    vctx.strokeStyle = 'rgba(45, 214, 193, .8)';
    vctx.lineWidth = 1;
    vctx.setLineDash([6, 4]);
    if (drag.snapLineX != null) {
      const x = docToScreen(drag.snapLineX, 0).x;
      vctx.beginPath(); vctx.moveTo(x, 0); vctx.lineTo(x, h); vctx.stroke();
    }
    if (drag.snapLineY != null) {
      const y = docToScreen(0, drag.snapLineY).y;
      vctx.beginPath(); vctx.moveTo(0, y); vctx.lineTo(w, y); vctx.stroke();
    }
    vctx.restore();
  }

  // secondary selections: outline only, no handles
  for (const l of selectedLayers()) {
    if (l.id === selectedId || !l.visible) continue;
    const corners = layerCorners(l).map(p => docToScreen(p.x, p.y));
    vctx.save();
    vctx.strokeStyle = 'rgba(255, 77, 0, .45)';
    vctx.lineWidth = 1.5;
    vctx.setLineDash([4, 4]);
    vctx.beginPath();
    corners.forEach((p, i) => i ? vctx.lineTo(p.x, p.y) : vctx.moveTo(p.x, p.y));
    vctx.closePath();
    vctx.stroke();
    vctx.restore();
  }

  // group selection: bbox with its own scale/rotate handles
  const gb = groupBBox();
  if (gb) {
    const a = docToScreen(gb.x1, gb.y1);
    const b = docToScreen(gb.x2, gb.y2);
    vctx.save();
    vctx.strokeStyle = '#2dd6c1';
    vctx.lineWidth = 1.5;
    vctx.setLineDash([8, 5]);
    vctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
    vctx.setLineDash([]);
    vctx.fillStyle = '#2dd6c1';
    for (const [hx, hy] of [[a.x, a.y], [b.x, a.y], [b.x, b.y], [a.x, b.y]]) {
      vctx.fillRect(hx - HANDLE_PX / 2, hy - HANDLE_PX / 2, HANDLE_PX, HANDLE_PX);
    }
    // rotate handle above the top edge center
    vctx.beginPath();
    vctx.arc((a.x + b.x) / 2, a.y - 26, HANDLE_PX / 2 + 1, 0, Math.PI * 2);
    vctx.fill();
    vctx.restore();
  }

  // selection box + handles (screen space for crisp lines)
  const sel = selectedLayer();
  // A pinned layer draws its own quad and four round handles instead of the
  // usual axis-aligned box, mid-edge stretchers and rotate knob - none of
  // which mean anything once the corners are free.
  if (sel && sel.visible && sel.corners && sel.corners.length === 4) {
    const q = sel.corners.map(p => docToScreen(p.x, p.y));
    vctx.save();
    vctx.beginPath();
    q.forEach((p, i) => i ? vctx.lineTo(p.x, p.y) : vctx.moveTo(p.x, p.y));
    vctx.closePath();
    vctx.strokeStyle = 'rgba(0,0,0,.5)'; vctx.lineWidth = 3; vctx.stroke();
    vctx.strokeStyle = sel.locked ? '#5d636e' : '#2dd6c1';
    vctx.lineWidth = 1.5; vctx.setLineDash([6, 4]); vctx.stroke(); vctx.setLineDash([]);
    if (!sel.locked) {
      q.forEach((p) => {
        vctx.beginPath();
        vctx.arc(p.x, p.y, HANDLE_PX / 2 + 1, 0, Math.PI * 2);
        vctx.fillStyle = '#2dd6c1'; vctx.fill();
        vctx.strokeStyle = 'rgba(0,0,0,.65)'; vctx.lineWidth = 1; vctx.stroke();
      });
    }
    vctx.restore();
  } else if (sel && sel.visible) {
    const corners = layerCorners(sel).map(p => docToScreen(p.x, p.y));
    vctx.save();
    vctx.strokeStyle = sel.locked ? '#5d636e' : '#ff4d00';
    vctx.lineWidth = 1.5;
    vctx.setLineDash([6, 4]);
    vctx.beginPath();
    corners.forEach((p, i) => i ? vctx.lineTo(p.x, p.y) : vctx.moveTo(p.x, p.y));
    vctx.closePath();
    vctx.stroke();
    vctx.setLineDash([]);

    // scale handles at corners (resize the region for pattern layers);
    // locked layers show the outline only
    if (!sel.locked) {
      vctx.fillStyle = '#ff4d00';
      for (const p of corners) {
        vctx.fillRect(p.x - HANDLE_PX / 2, p.y - HANDLE_PX / 2, HANDLE_PX, HANDLE_PX);
      }
      // mid-edge stretch handles (image/text only): scale one axis
      if (!isRegionLayer(sel)) {
        const s = HANDLE_PX - 3;
        for (let i = 0; i < 4; i++) {
          const a = corners[i], b = corners[(i + 1) % 4];
          const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
          vctx.fillRect(mx - s / 2, my - s / 2, s, s);
        }
      }
    }

    // rotate handle — image layers only (regions stay axis-aligned)
    if (!sel.locked && !isRegionLayer(sel)) {
      const rot = rotateHandlePos(sel);
      vctx.beginPath();
      vctx.arc(rot.x, rot.y, HANDLE_PX / 2 + 1, 0, Math.PI * 2);
      vctx.fillStyle = '#2dd6c1';
      vctx.fill();
    }
    vctx.restore();
  }
}

function rotateHandlePos(layer) {
  const corners = layerCorners(layer).map(p => docToScreen(p.x, p.y));
  const midTop = { x: (corners[0].x + corners[1].x) / 2, y: (corners[0].y + corners[1].y) / 2 };
  const center = docToScreen(layer.x, layer.y);
  const dx = midTop.x - center.x, dy = midTop.y - center.y;
  const len = Math.hypot(dx, dy) || 1;
  return { x: midTop.x + dx / len * 26, y: midTop.y + dy / len * 26 };
}

// ---------- region map overlay ----------

let regionsView = false;
let annotateMode = false;

function drawRegionOverlay() {
  vctx.save();
  vctx.lineWidth = 1;
  vctx.font = '11px "IBM Plex Mono", monospace';
  for (const r of doc.regionMap.regions) {
    const a = docToScreen(r.x, r.y);
    const b = docToScreen(r.x + r.w, r.y + r.h);
    // template zones (sponsor / number blocks) read dashed + orange so they
    // don't blend in with hand-drawn panels
    const zone = !!r.kind;
    const col = zone ? '255, 77, 0' : '45, 214, 193';
    vctx.fillStyle = `rgba(${col}, .07)`;
    vctx.fillRect(a.x, a.y, b.x - a.x, b.y - a.y);
    vctx.strokeStyle = `rgba(${col}, .75)`;
    vctx.setLineDash(zone ? [5, 3] : []);
    vctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
    vctx.setLineDash([]);
    const label = (zone ? `${r.kind} · ` : '') + r.name + (r.mirror ? ' ⇄' : '') + (r.rot ? ` ↻${r.rot}°` : '');
    vctx.fillStyle = 'rgba(13, 14, 17, .75)'; // backing so labels read over any paint
    vctx.fillRect(a.x, a.y, vctx.measureText(label).width + 8, 17);
    vctx.fillStyle = zone ? '#ff8a50' : '#2dd6c1';
    vctx.fillText(label, a.x + 4, a.y + 12);
  }
  vctx.restore();
}

// red tint over the mask's unpaintable pixels — cached per mask canvas
let unpaintCache = { mask: null, canvas: null };
function unpaintableTint(mask) {
  if (unpaintCache.mask === mask) return unpaintCache.canvas;
  let canvas = null;
  try {
    const w = mask.width, h = mask.height;
    canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    const src = mask.getContext('2d').getImageData(0, 0, w, h).data;
    const img = ctx.createImageData(w, h);
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      if (src[i] < 128) { d[i] = 255; d[i + 1] = 40; d[i + 2] = 40; d[i + 3] = 64; }
    }
    ctx.putImageData(img, 0, 0);
  } catch { canvas = null; }
  unpaintCache = { mask, canvas };
  return canvas;
}

// ---------- pointer interaction ----------

let drag = null; // { mode: 'move'|'scale'|'rotate'|'pan'|'marquee'|..., ... }
let dragPaintCache = null; // engine drag-slab cache while a layer drag is live

// pre-render the static slabs around the layers about to move (paint view
// only — spec/shine re-render fully anyway); null means "not applicable"
function startLayerDrag(ids) {
  dragPaintCache = (!specView && !shineView) ? buildDragCache(doc, ids) : null;
}

// ---------- snapping ----------
// While moving, layer centers (and region edges) snap to the sheet edges +
// center, to region-map lines, and to other layers' bounding-box edges and
// centers. Hold Alt to move freely.

function snapCandidates(excludeIds) {
  const xs = new Set([0, SIZE / 2, SIZE]);
  const ys = new Set([0, SIZE / 2, SIZE]);
  if (doc.regionMap) {
    for (const r of doc.regionMap.regions) {
      xs.add(r.x); xs.add(r.x + r.w / 2); xs.add(r.x + r.w);
      ys.add(r.y); ys.add(r.y + r.h / 2); ys.add(r.y + r.h);
    }
  }
  for (const l of doc.layers) {
    if (!l.visible || (excludeIds && excludeIds.has(l.id))) continue;
    const cs = layerCorners(l);
    const x1 = Math.min(...cs.map(c => c.x)), x2 = Math.max(...cs.map(c => c.x));
    const y1 = Math.min(...cs.map(c => c.y)), y2 = Math.max(...cs.map(c => c.y));
    xs.add(Math.round(x1)); xs.add(Math.round((x1 + x2) / 2)); xs.add(Math.round(x2));
    ys.add(Math.round(y1)); ys.add(Math.round((y1 + y2) / 2)); ys.add(Math.round(y2));
  }
  return { xs: [...xs], ys: [...ys] };
}

// ---------- group transforms (multi-select) ----------

// doc-space bounding box over all selected, visible layers
function groupBBox() {
  const layers = selectedLayers().filter(l => l.visible);
  if (layers.length < 2) return null;
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const l of layers) {
    for (const c of layerCorners(l)) {
      x1 = Math.min(x1, c.x); y1 = Math.min(y1, c.y);
      x2 = Math.max(x2, c.x); y2 = Math.max(y2, c.y);
    }
  }
  return { x1, y1, x2, y2, cx: (x1 + x2) / 2, cy: (y1 + y2) / 2 };
}

function groupTransformStarts() {
  return selectedLayers().filter(l => !l.locked).map(l => ({
    layer: l, x: l.x, y: l.y, scale: l.scale, scaleY: l.scaleY ?? null,
    rotation: l.rotation || 0,
    rx: l.rx, ry: l.ry, rw: l.rw, rh: l.rh,
  }));
}

// best candidate line within tol for any of the feature offsets (e.g. a
// region's left edge / center / right edge); returns { v, line } or null
function snapEdge(v, spans, cands, tol) {
  let best = null, bd = tol;
  for (const off of spans) {
    for (const c of cands) {
      const d = Math.abs(v + off - c);
      if (d < bd) { bd = d; best = { v: c - off, line: c }; }
    }
  }
  return best;
}

function pointInQuad(p, q) {
  let inside = false;
  for (let i = 0, j = 3; i < 4; j = i++) {
    const a = q[i], b = q[j];
    if ((a.y > p.y) !== (b.y > p.y) &&
        p.x < (b.x - a.x) * (p.y - a.y) / ((b.y - a.y) || 1e-9) + a.x) inside = !inside;
  }
  return inside;
}

function handleAt(sx, sy) {
  // group handles take priority while a multi-selection is active
  const gb = groupBBox();
  if (gb) {
    const a = docToScreen(gb.x1, gb.y1);
    const b = docToScreen(gb.x2, gb.y2);
    const rot = { x: (a.x + b.x) / 2, y: a.y - 26 };
    if (Math.hypot(sx - rot.x, sy - rot.y) <= HANDLE_PX) return { type: 'group-rotate' };
    const corners = [[a.x, a.y], [b.x, a.y], [b.x, b.y], [a.x, b.y]];
    for (let i = 0; i < 4; i++) {
      if (Math.abs(sx - corners[i][0]) <= HANDLE_PX && Math.abs(sy - corners[i][1]) <= HANDLE_PX) {
        return { type: 'group-scale' };
      }
    }
  }
  const sel = selectedLayer();
  if (!sel || !sel.visible || sel.locked) return null;
  // A pinned layer is driven entirely by its four corners, so those handles
  // replace the usual scale/rotate ones rather than competing with them.
  if (sel.corners && sel.corners.length === 4) {
    for (let i = 0; i < 4; i++) {
      const q = docToScreen(sel.corners[i].x, sel.corners[i].y);
      if (Math.hypot(sx - q.x, sy - q.y) <= HANDLE_PX + 2) return { type: 'corner', index: i };
    }
    return null;
  }
  if (!isRegionLayer(sel)) {
    const rot = rotateHandlePos(sel);
    if (Math.hypot(sx - rot.x, sy - rot.y) <= HANDLE_PX) return { type: 'rotate' };
  }
  const corners = layerCorners(sel).map(p => docToScreen(p.x, p.y));
  for (let i = 0; i < 4; i++) {
    if (Math.abs(sx - corners[i].x) <= HANDLE_PX && Math.abs(sy - corners[i].y) <= HANDLE_PX) {
      return { type: isRegionLayer(sel) ? 'region' : 'scale', corner: i };
    }
  }
  // mid-edge stretch handles (image/text only): 0 top, 1 right, 2 bottom, 3 left
  if (!isRegionLayer(sel)) {
    for (let i = 0; i < 4; i++) {
      const a = corners[i], b = corners[(i + 1) % 4];
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      if (Math.abs(sx - mx) <= HANDLE_PX && Math.abs(sy - my) <= HANDLE_PX) {
        return { type: 'stretch', edge: i };
      }
    }
  }
  return null;
}

// ---------- magic wand ----------

let wandMode = false;

function setWandMode(on) {
  wandMode = on;
  if (on && annotateMode) setAnnotateMode(false); // the two modes never coexist
  $('btn-wand').classList.toggle('active', on);
  $('wand-tol-row').hidden = !on;
  viewport.classList.toggle('wand', on || annotateMode);
  if (on) status('Wand: click a color region — Shift+click selects that color everywhere. Esc to exit.');
}
$('btn-wand').addEventListener('click', () => setWandMode(!wandMode));

// ---------- polygon lasso ----------

let lassoMode = false;
let lassoPts = [];
let lassoCursor = null;   // screen-space, for the rubber-band segment
let lassoDragIdx = null;  // index of the handle being dragged
let lassoEditingId = null; // layer being re-shaped, rather than a new one

// Screen-space radius within which a click grabs an existing handle instead of
// adding another point. Without this the points were write-only: every click
// appended, so a misplaced one could only be undone, never moved.
const LASSO_GRAB = 9;

function lassoHandleAt(sx, sy) {
  for (let i = lassoPts.length - 1; i >= 0; i--) {
    const q = docToScreen(lassoPts[i].x, lassoPts[i].y);
    if (Math.hypot(q.x - sx, q.y - sy) <= LASSO_GRAB) return i;
  }
  return null;
}

// Re-open a finished lasso layer for adjustment.
function lassoEditLayer(layer) {
  if (!layer || !layer.lassoPts || layer.lassoPts.length < 3) return;
  setLassoMode(true);
  lassoPts = layer.lassoPts.map(q => ({ x: q.x, y: q.y }));
  lassoEditingId = layer.id;
  status('Editing the shape — drag handles, click to add, Backspace removes the last. Enter re-applies.');
  draw();
}

function setLassoMode(on) {
  lassoMode = on;
  if (on) { if (wandMode) setWandMode(false); if (annotateMode) setAnnotateMode(false); }
  lassoPts = [];
  lassoDragIdx = null;
  lassoEditingId = null;
  $('btn-lasso').classList.toggle('active', on);
  const row = $('lasso-row'); if (row) row.hidden = !on;
  viewport.classList.toggle('wand', on || wandMode || annotateMode);
  if (on) status('Lasso: click points around the area. Click the first point (or press Enter) to close, Backspace undoes a point, Esc cancels.');
  draw();
}
$('btn-lasso').addEventListener('click', () => setLassoMode(!lassoMode));
$('btn-lasso-tex').addEventListener('click', () => $('file-wand-pattern').click());
$('ins-edit-shape').addEventListener('click', () => lassoEditLayer(selectedLayer()));

$('ins-corner-zoom').addEventListener('input', (e) => {
  const l = selectedLayer();
  if (!l) return;
  l.cornerZoom = parseFloat(e.target.value);
  $('ins-corner-zoom-val').textContent = l.cornerZoom.toFixed(1) + 'x';
  markDirty();
  requestRender();
});

$('ins-corner-reset').addEventListener('click', () => {
  const l = selectedLayer();
  if (!l) return;
  l.cornerPan = { x: 0, y: 0 };
  l.cornerZoom = 1;
  syncInspector();
  markDirty();
  requestRender();
  status('Artwork re-centred.');
});

$('ins-corner-fit').addEventListener('change', (e) => {
  const l = selectedLayer();
  if (!l) return;
  l.cornerFit = e.target.value === 'stretch' ? 'stretch' : 'cover';
  markDirty();
  requestRender();
});

// Flatten a pattern/fill layer into a plain image so it can be warped. A
// tiling fill covers a rectangle and has no single quad to map, so the current
// appearance is baked once and the result pinned.
async function bakeRegionLayer(l) {
  const c = document.createElement('canvas');
  c.width = c.height = SIZE;
  const ctx = c.getContext('2d');
  // Draw it flat: this layer's own opacity and blend get re-applied when the
  // baked layer is composited, so baking them in would double them up.
  const flat = { ...l, opacity: 1, blend: 'normal' };
  drawLayer(ctx, flat);
  const src = c.toDataURL('image/png');
  const img = await loadImage(src);
  l.type = 'image';
  l.img = img;
  l.src = src;
  l.x = SIZE / 2; l.y = SIZE / 2; l.scale = 1; l.scaleY = null;
  l.rotation = 0; l.skewX = 0; l.skewY = 0;
  return l;
}

$('ins-corner-pin').addEventListener('change', async (e) => {
  const l = selectedLayer();
  if (!l) return;
  if (e.target.checked) {
    const wasRegion = isRegionLayer(l);
    const rx = l.rx ?? 0, ry = l.ry ?? 0, rw = l.rw ?? SIZE, rh = l.rh ?? SIZE;
    if (wasRegion) await bakeRegionLayer(l);
    if (!l.img) { e.target.checked = false; return; }
    // Seed the quad where the artwork already sits, so ticking it on changes
    // nothing until a corner is actually dragged.
    l.corners = wasRegion
      ? [{ x: rx, y: ry }, { x: rx + rw, y: ry },
         { x: rx + rw, y: ry + rh }, { x: rx, y: ry + rh }]
      : cornersFromMatrix(layerMatrix(l), l.img.width, l.img.height);
    // Fit is the sensible default: stretching a square image into a narrow
    // wedge is what produced unreadable smearing in the first place.
    l.cornerFit = l.cornerFit || 'cover';
    status(wasRegion
      ? 'Corner pin on — the tiling fill was flattened so it can be warped. Drag the four corners.'
      : 'Corner pin on — drag the four corners. Untick to go back to normal transform.');
  } else if (l.corners) {
    // Unpinning used to drop straight back to whatever x/y/scale the layer had
    // before, which for a flattened pattern was centred at full size - so the
    // artwork leapt back to a square in the middle of the sheet. Carry the
    // quad's position and size across so it stays put, just un-warped.
    const q = l.corners;
    const len = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
    const w = (len(q[0], q[1]) + len(q[3], q[2])) / 2;
    const h = (len(q[0], q[3]) + len(q[1], q[2])) / 2;
    l.x = (q[0].x + q[1].x + q[2].x + q[3].x) / 4;
    l.y = (q[0].y + q[1].y + q[2].y + q[3].y) / 4;
    if (l.img && l.img.width && l.img.height) {
      l.scale = w / l.img.width;
      l.scaleY = h / l.img.height;
    }
    // Keep the top edge's angle so an un-warped copy does not spring level.
    l.rotation = Math.atan2(q[1].y - q[0].y, q[1].x - q[0].x) * 180 / Math.PI;
    l.corners = null;
    status('Corner pin off — kept in place as a plain rectangle.');
  } else {
    l.corners = null;
    status('Corner pin off.');
  }
  markDirty();
  requestRender();
  syncInspector();
  draw();
});

function lassoAddPoint(p) {
  // Clicking back on the first handle closes the loop.
  if (lassoPts.length >= 3) {
    const a = docToScreen(lassoPts[0].x, lassoPts[0].y);
    const b = docToScreen(p.x, p.y);
    if (Math.hypot(a.x - b.x, a.y - b.y) <= CLOSE_RADIUS) { lassoClose(); return; }
  }
  lassoPts.push({ x: p.x, y: p.y });
  status(`Lasso: ${lassoPts.length} point${lassoPts.length === 1 ? '' : 's'} — close the loop when the shape is right.`);
  draw();
}

async function lassoClose() {
  if (lassoPts.length < 3) { status('Need at least three points.', 'err'); return; }
  const pts = lassoPts.slice();
  const feather = parseFloat(($('lasso-feather') || {}).value || '1.2');
  const result = lassoMask(pts, feather);
  if (!result) { status('That loop encloses nothing.', 'err'); return; }
  lassoPts = [];

  try {
    const pct = (result.count / (SIZE * SIZE) * 100).toFixed(1);
    const editing = lassoEditingId
      ? doc.layers.find(l => l.id === lassoEditingId)
      : null;

    // Same two outcomes as the wand: clip an armed texture, or make a
    // material-only mask to give a finish to what is already there.
    let layer;
    if (wandPatternImg) {
      const maskImg = await loadImage(result.src);
      const mask = document.createElement('canvas');
      mask.width = mask.height = SIZE;
      mask.getContext('2d').drawImage(maskImg, 0, 0);
      layer = createMaskedPatternLayer(mask, wandPatternImg, 'lasso fill');
    } else {
      const img = await loadImage(result.src);
      layer = createImageLayer(img, result.src, 'lasso area');
      layer.x = SIZE / 2; layer.y = SIZE / 2; layer.scale = 1;
      layer.specOnly = true;
    }
    // The outline is kept on the layer so the shape stays adjustable. Without
    // it the points vanish on close and a near-miss can only be redrawn.
    layer.lassoPts = pts.map(q => ({ x: q.x, y: q.y }));

    if (editing) {
      // Re-bake in place: keep id, name, opacity, material and stacking so an
      // adjustment does not read as a brand new layer.
      editing.img = layer.img;
      editing.src = layer.src;
      editing.lassoPts = layer.lassoPts;
      selectLayer(editing.id);
      markDirty();
      status(`Shape updated (${pct}% of sheet).`, 'ok');
    } else {
      doc.layers.push(layer);
      selectLayer(layer.id);
      markDirty();
      status(wandPatternImg
        ? `Filled the traced area (${pct}% of sheet) with the armed texture. Select it and press Edit shape to adjust.`
        : `Traced area selected (${pct}% of sheet) — arm a texture or pick a finish.`, 'ok');
    }
  } catch (err) {
    status('Could not build that selection.', 'err');
  }
  setLassoMode(false);
}
$('wand-tol').addEventListener('input', () => {
  $('wand-tol-val').textContent = $('wand-tol').value;
});
$('wand-recolor').addEventListener('change', () => {
  $('wand-recolor-color').hidden = !$('wand-recolor').checked;
  if ($('wand-recolor').checked) $('wand-pattern').checked = false; // one action at a time
});

// wand "Pattern" fill — pick a tiling texture once, then every wand click
// fills its selection with that texture instead of making a material layer
let wandPatternImg = null;
$('wand-pattern').addEventListener('change', () => {
  if ($('wand-pattern').checked) {
    $('wand-recolor').checked = false;
    $('wand-recolor-color').hidden = true;
    $('file-wand-pattern').click();
  } else {
    wandPatternImg = null;
  }
});
$('file-wand-pattern').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) { $('wand-pattern').checked = false; return; }
  try {
    wandPatternImg = await loadImage(await fileToDataURL(file));
    const nm = $('lasso-tex-name');
    if (nm) { nm.textContent = file.name.replace(/\.[^.]+$/, '').slice(0, 18); nm.style.opacity = '1'; }
    status(lassoMode
      ? 'Texture armed — close a loop to fill it.'
      : 'Pattern armed — wand clicks now fill their selection with the texture.', 'ok');
  } catch {
    $('wand-pattern').checked = false;
    status('Could not load that image.', 'err');
  }
});

function wandClick(p, global) {
  const tol = parseInt($('wand-tol').value, 10);
  status('Selecting…');
  // give the status a frame to paint before the pixel crunch
  requestAnimationFrame(async () => {
    const result = wandSelect(renderPaint(doc), p.x, p.y, tol, global,
      $('wand-tight').checked ? 2 : 0);
    if (!result) { status('Nothing selected — try a higher tolerance.', 'err'); return; }
    try {
      const recolor = $('wand-recolor').checked;
      // pattern fill: clip the armed texture to the selection mask
      if ($('wand-pattern').checked && wandPatternImg && !recolor) {
        const maskImg = await loadImage(result.src);
        const mask = document.createElement('canvas');
        mask.width = mask.height = SIZE;
        mask.getContext('2d').drawImage(maskImg, 0, 0);
        const layer = createMaskedPatternLayer(mask, wandPatternImg, 'pattern ' + result.color);
        doc.layers.push(layer);
        selectLayer(layer.id);
        markDirty();
        const pctP = (result.count / (SIZE * SIZE) * 100).toFixed(1);
        status(`Filled ${result.color} (${pctP}% of sheet) with the armed texture.`, 'ok');
        return;
      }
      const img = await loadImage(result.src);
      const layer = createImageLayer(img, result.src,
        (recolor ? 'recolor ' : global ? 'color ' : 'region ') + result.color);
      layer.x = SIZE / 2; layer.y = SIZE / 2; layer.scale = 1;
      if (recolor) {
        // the mask is white — a 100% tint wash repaints it the chosen color
        layer.matParams = {
          ...defaultParams(layer.material),
          tint: $('wand-recolor-color').value,
          tintAmt: 100,
        };
      } else {
        layer.specOnly = true; // finish-only by design — pick a material next
      }
      doc.layers.push(layer);
      selectLayer(layer.id);
      markDirty();
      const pct = (result.count / (SIZE * SIZE) * 100).toFixed(1);
      status(recolor
        ? `Recolored ${result.color} → ${$('wand-recolor-color').value} (${pct}% of sheet) — adjust via the layer's Tint.`
        : `Selected ${result.color} (${pct}% of sheet) as a material-only layer — pick a finish.`, 'ok');
    } catch (err) {
      status('Selection failed: ' + err.message, 'err');
    }
  });
}

// ---------- color separation ----------
// Split the selected image/pattern layer into one layer per dominant color.
// Each split layer keeps its original pixels (AA and shading survive), so
// recoloring is the existing Tint wash and materials apply per color.
$('ins-split-colors').addEventListener('click', () => {
  const sel = selectedLayer();
  if (!sel || (sel.type !== 'image' && sel.type !== 'pattern')) return;
  status('Detecting colors…');
  requestAnimationFrame(() => {
    try {
      const flat = document.createElement('canvas');
      flat.width = flat.height = SIZE;
      const fctx = flat.getContext('2d');
      drawLayer(fctx, sel, false); // doc-space raster, fx and transform included
      const img = fctx.getImageData(0, 0, SIZE, SIZE);
      const palette = detectPalette(img.data);
      if (palette.length < 2) {
        status('Only one dominant color found — nothing to split.', 'err');
        return;
      }
      const parts = splitByPalette(img.data, palette);
      const at = doc.layers.indexOf(sel);
      const added = [];
      for (const part of parts) { // largest coverage first → bottom of the stack
        const c = document.createElement('canvas');
        c.width = c.height = SIZE;
        c.getContext('2d').putImageData(new ImageData(part.data, SIZE, SIZE), 0, 0);
        const pct = (part.count / (SIZE * SIZE) * 100).toFixed(1);
        const layer = createImageLayer(c, c.toDataURL('image/png'), `${part.color} (${pct}%)`);
        layer.x = SIZE / 2; layer.y = SIZE / 2; layer.scale = 1;
        layer.material = sel.material;
        added.push(layer);
      }
      sel.visible = false; // keep the original underneath as a safety net
      doc.layers.splice(at + 1, 0, ...added);
      selectLayer(added[added.length - 1].id);
      rebuildLayerList();
      markDirty();
      status(`Split into ${added.length} color layers — original hidden beneath. Recolor via Tint, or give each its own material.`, 'ok');
    } catch (err) {
      status('Split failed: ' + err.message, 'err');
    }
  });
});

viewport.addEventListener('pointerdown', (e) => {
  viewport.setPointerCapture(e.pointerId);
  const sx = e.offsetX, sy = e.offsetY;

  if (annotateMode && e.button === 0 && !spaceHeld) {
    const p = screenToDoc(sx, sy);
    drag = { mode: 'annotate', startP: p, curP: p };
    return;
  }

  // Dragging inside a pinned layer slides the artwork within its shape, which
  // is the only way to choose WHICH part of the source ends up on the panel.
  {
    const selP = selectedLayer();
    if (selP && selP.corners && selP.corners.length === 4 && !selP.locked
        && e.button === 0 && !spaceHeld && !handleAt(sx, sy)
        && pointInQuad(screenToDoc(sx, sy), selP.corners)) {
      // Drag moves the shape, like every other layer. Alt slides the artwork
      // inside it instead - making pan the default stole the move gesture and
      // left a pinned layer with no way to reposition it at all.
      drag = {
        mode: (e.altKey || e.metaKey) ? 'corner-pan' : 'corner-move',
        layer: selP,
        startX: sx, startY: sy,
        startCorners: selP.corners.map(q => ({ x: q.x, y: q.y })),
        startPan: { ...(selP.cornerPan || { x: 0, y: 0 }) },
      };
      startLayerDrag(new Set([selP.id]));
      return;
    }
  }

  if (lassoMode && e.button === 0 && !spaceHeld) {
    const grabbed = lassoHandleAt(sx, sy);
    if (grabbed !== null && !(grabbed === 0 && lassoPts.length >= 3)) {
      // Handle 0 doubles as the close target once a loop is possible, so it is
      // only grabbable while the shape is still too small to close.
      lassoDragIdx = grabbed;
      viewport.setPointerCapture(e.pointerId);
      return;
    }
    const p = screenToDoc(sx, sy);
    if (p.x >= 0 && p.x < SIZE && p.y >= 0 && p.y < SIZE) lassoAddPoint(p);
    return;
  }

  if (wandMode && e.button === 0 && !spaceHeld) {
    const p = screenToDoc(sx, sy);
    if (p.x >= 0 && p.x < SIZE && p.y >= 0 && p.y < SIZE) wandClick(p, e.shiftKey);
    return;
  }

  if (e.button === 1 || e.button === 2 || spaceHeld) {
    drag = { mode: 'pan', startX: sx, startY: sy, vx: view.x, vy: view.y };
    viewport.classList.add('panning');
    return;
  }
  if (e.button !== 0) return;

  const handle = handleAt(sx, sy);
  const sel = selectedLayer();
  if (handle && (handle.type === 'group-scale' || handle.type === 'group-rotate')) {
    const p = screenToDoc(sx, sy);
    const gb = groupBBox();
    const starts = groupTransformStarts();
    if (gb && starts.length) {
      drag = handle.type === 'group-scale'
        ? { mode: 'group-scale', cx: gb.cx, cy: gb.cy, starts, startDist: Math.hypot(p.x - gb.cx, p.y - gb.cy) }
        : { mode: 'group-rotate', cx: gb.cx, cy: gb.cy, starts, startAngle: Math.atan2(p.y - gb.cy, p.x - gb.cx) * 180 / Math.PI };
      startLayerDrag(new Set(starts.map(s => s.layer.id)));
    }
    return;
  }
  if (handle && sel) {
    const p = screenToDoc(sx, sy);
    if (handle.type === 'corner') {
      drag = { mode: 'corner', layer: sel, index: handle.index };
      startLayerDrag(new Set([sel.id]));
    } else if (handle.type === 'rotate') {
      drag = {
        mode: 'rotate', layer: sel,
        startAngle: Math.atan2(p.y - sel.y, p.x - sel.x) * 180 / Math.PI - sel.rotation,
      };
    } else if (handle.type === 'region') {
      // corners resize the coverage region; Ctrl+corner on a pattern zooms
      // the texture itself around the region center instead
      if ((e.ctrlKey || e.metaKey) && sel.type === 'pattern') {
        const cx = sel.rx + sel.rw / 2, cy = sel.ry + sel.rh / 2;
        drag = {
          mode: 'pattern-zoom', layer: sel, cx, cy,
          startDist: Math.hypot(p.x - cx, p.y - cy),
          startScale: sel.scale, startX: sel.x, startY: sel.y,
        };
      } else {
        // anchor = the corner opposite the grabbed one
        const corners = layerCorners(sel);
        const anchor = corners[(handle.corner + 2) % 4];
        drag = { mode: 'region', layer: sel, anchor };
      }
    } else if (handle.type === 'stretch') {
      // one-axis stretch: work in the layer's unscaled local space so
      // rotation/skew don't bend the axis being dragged
      const m0 = new DOMMatrix()
        .translate(sel.x, sel.y)
        .rotate(sel.rotation || 0)
        .skewX(sel.skewX || 0)
        .skewY(sel.skewY || 0);
      drag = { mode: 'stretch', layer: sel, edge: handle.edge, inv: m0.inverse() };
    } else {
      drag = {
        mode: 'scale', layer: sel,
        startDist: Math.hypot(p.x - sel.x, p.y - sel.y),
        startScale: sel.scale,
        startScaleY: sel.scaleY ?? null,
      };
    }
    startLayerDrag(new Set([sel.id]));
    return;
  }

  const p = screenToDoc(sx, sy);
  const hits = hitTestAll(doc, p.x, p.y);
  let hit = hits[0] || null;

  // Shift+click toggles a layer in/out of the selection; Shift+drag on empty
  // sheet rubber-bands a multi-selection
  if (e.shiftKey) {
    if (hit) toggleSelect(hit.id);
    else drag = { mode: 'marquee', startP: p, curP: p };
    return;
  }

  // clicking again on an already-selected spot cycles down the stack
  if (hits.length > 1) {
    const idx = hits.findIndex(l => l.id === selectedId);
    if (idx !== -1) hit = hits[(idx + 1) % hits.length];
  }
  if (hit) {
    // dragging within a multi-selection moves the whole selection
    if (selectedIds.has(hit.id) && selectedIds.size > 1) {
      beginMoveMulti(p);
      return;
    }
    selectLayer(hit.id);
    // selectLayer widened to a group — drag them as one
    if (selectedIds.size > 1) { beginMoveMulti(p); return; }
    drag = isRegionLayer(hit)
      ? { mode: 'move-region', layer: hit, offX: p.x - hit.rx, offY: p.y - hit.ry, snaps: snapCandidates(new Set([hit.id])) }
      : { mode: 'move', layer: hit, offX: p.x - hit.x, offY: p.y - hit.y, snaps: snapCandidates(new Set([hit.id])) };
    startLayerDrag(new Set([hit.id]));
  } else {
    selectLayer(null);
    drag = { mode: 'pan', startX: sx, startY: sy, vx: view.x, vy: view.y };
    viewport.classList.add('panning');
  }
});

viewport.addEventListener('pointermove', (e) => {
  const sx = e.offsetX, sy = e.offsetY;
  const p = screenToDoc(sx, sy);
  const region = doc.regionMap ? regionAt(doc.regionMap, p.x, p.y) : null;
  $('status-pos').textContent = `${Math.round(p.x)}, ${Math.round(p.y)}` + (region ? ` — ${region.name}` : '');

  if (lassoMode && lassoDragIdx !== null) {
    lassoPts[lassoDragIdx] = { x: p.x, y: p.y };
    draw();
    return;
  }

  if (lassoMode && lassoPts.length) {
    lassoCursor = { x: sx, y: sy };
    viewport.classList.toggle('over-layer', lassoHandleAt(sx, sy) !== null);
    draw();
    return;
  }

  if (!drag) {
    viewport.classList.toggle('over-layer', !!handleAt(sx, sy) || !!hitTest(doc, p.x, p.y));
    return;
  }

  switch (drag.mode) {
    case 'annotate':
    case 'marquee':
      drag.curP = p;
      requestRender();
      break;
    case 'pan':
      view.x = drag.vx + (sx - drag.startX) / view.zoom;
      view.y = drag.vy + (sy - drag.startY) / view.zoom;
      requestRender();
      break;
    case 'move': {
      let nx = Math.round(p.x - drag.offX);
      let ny = Math.round(p.y - drag.offY);
      drag.snapLineX = drag.snapLineY = null;
      if (!e.altKey && drag.snaps) {
        const tol = 8 / view.zoom; // ~8 screen px
        const sX = snapEdge(nx, [0], drag.snaps.xs, tol);
        const sY = snapEdge(ny, [0], drag.snaps.ys, tol);
        if (sX) { nx = Math.round(sX.v); drag.snapLineX = sX.line; }
        if (sY) { ny = Math.round(sY.v); drag.snapLineY = sY.line; }
      }
      drag.layer.x = nx;
      drag.layer.y = ny;
      syncInspector();
      markDirty();
      hintZoneRot(drag.layer, drag);
      break;
    }
    case 'move-multi': {
      const dx = Math.round(p.x - drag.startP.x);
      const dy = Math.round(p.y - drag.startP.y);
      for (const s of drag.starts) {
        if (isRegionLayer(s.layer)) {
          s.layer.rx = s.rx + dx; s.layer.ry = s.ry + dy;
          s.layer.x = s.x + dx; s.layer.y = s.y + dy;
        } else {
          s.layer.x = s.x + dx; s.layer.y = s.y + dy;
        }
      }
      syncInspector();
      markDirty();
      break;
    }
    case 'move-region': {
      const l = drag.layer;
      let nx = Math.round(p.x - drag.offX);
      let ny = Math.round(p.y - drag.offY);
      drag.snapLineX = drag.snapLineY = null;
      if (!e.altKey && drag.snaps) {
        const tol = 8 / view.zoom;
        // region rects snap by left edge, center, or right edge
        const sX = snapEdge(nx, [0, l.rw / 2, l.rw], drag.snaps.xs, tol);
        const sY = snapEdge(ny, [0, l.rh / 2, l.rh], drag.snaps.ys, tol);
        if (sX) { nx = Math.round(sX.v); drag.snapLineX = sX.line; }
        if (sY) { ny = Math.round(sY.v); drag.snapLineY = sY.line; }
      }
      l.x += nx - l.rx; l.y += ny - l.ry; // texture rides along with its region
      l.rx = nx; l.ry = ny;
      markDirty();
      break;
    }
    case 'region': {
      const l = drag.layer;
      const a = drag.anchor;
      l.rx = Math.round(Math.min(a.x, p.x));
      l.ry = Math.round(Math.min(a.y, p.y));
      l.rw = Math.max(32, Math.round(Math.abs(p.x - a.x)));
      l.rh = Math.max(32, Math.round(Math.abs(p.y - a.y)));
      markDirty();
      break;
    }
    case 'corner-move': {
      const d0 = screenToDoc(drag.startX, drag.startY);
      const dx = p.x - d0.x, dy = p.y - d0.y;
      drag.layer.corners = drag.startCorners.map(q => ({ x: q.x + dx, y: q.y + dy }));
      markDirty();
      break;
    }
    case 'corner-pan': {
      const l = drag.layer;
      const q = l.corners;
      // Convert the screen drag into a fraction of the quad's own span, so the
      // artwork tracks the cursor at roughly 1:1 whatever the zoom level.
      const len = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
      const spanX = (len(q[0], q[1]) + len(q[3], q[2])) / 2 || 1;
      const spanY = (len(q[0], q[3]) + len(q[1], q[2])) / 2 || 1;
      const d0 = screenToDoc(drag.startX, drag.startY);
      l.cornerPan = {
        x: Math.max(-1, Math.min(1, drag.startPan.x - (p.x - d0.x) / spanX * 2)),
        y: Math.max(-1, Math.min(1, drag.startPan.y - (p.y - d0.y) / spanY * 2)),
      };
      markDirty();
      break;
    }
    case 'corner': {
      // Shift keeps the drag on one axis, which is how you square off an edge.
      let nx = p.x, ny = p.y;
      if (e && e.shiftKey) {
        const o = drag.layer.corners[drag.index];
        if (Math.abs(p.x - o.x) > Math.abs(p.y - o.y)) ny = o.y; else nx = o.x;
      }
      drag.layer.corners[drag.index] = { x: nx, y: ny };
      markDirty();
      break;
    }
    case 'scale': {
      const dist = Math.hypot(p.x - drag.layer.x, p.y - drag.layer.y);
      if (drag.startDist > 1) {
        const f = dist / drag.startDist;
        drag.layer.scale = Math.max(0.01, drag.startScale * f);
        // stretched layers keep their aspect through a uniform corner drag
        if (drag.startScaleY != null) drag.layer.scaleY = Math.max(0.01, drag.startScaleY * f);
        syncInspector();
        markDirty();
      }
      break;
    }
    case 'stretch': {
      const l = drag.layer;
      const lp = drag.inv.transformPoint(new DOMPoint(p.x, p.y));
      if (drag.edge === 1 || drag.edge === 3) {        // right/left: X axis
        if (l.scaleY == null) l.scaleY = l.scale;      // unlink so Y holds still
        l.scale = Math.max(0.01, Math.abs(lp.x) / (l.img.width / 2));
      } else {                                          // top/bottom: Y axis
        l.scaleY = Math.max(0.01, Math.abs(lp.y) / (l.img.height / 2));
      }
      syncInspector();
      markDirty();
      break;
    }
    case 'pattern-zoom': {
      const dist = Math.hypot(p.x - drag.cx, p.y - drag.cy);
      if (drag.startDist < 1) break;
      const f = Math.max(0.05, dist / drag.startDist);
      const l = drag.layer;
      l.scale = Math.max(0.01, drag.startScale * f);
      // keep the zoom visually centered: the tile origin orbits the region center
      l.x = Math.round(drag.cx + (drag.startX - drag.cx) * f);
      l.y = Math.round(drag.cy + (drag.startY - drag.cy) * f);
      syncInspector();
      markDirty();
      break;
    }
    case 'rotate': {
      let ang = Math.atan2(p.y - drag.layer.y, p.x - drag.layer.x) * 180 / Math.PI - drag.startAngle;
      if (e.shiftKey) ang = Math.round(ang / 15) * 15;
      drag.layer.rotation = Math.round(ang * 10) / 10;
      syncInspector();
      markDirty();
      break;
    }
    case 'group-scale': {
      const dist = Math.hypot(p.x - drag.cx, p.y - drag.cy);
      if (drag.startDist < 1) break;
      const f = Math.max(0.02, dist / drag.startDist);
      for (const s of drag.starts) {
        const l = s.layer;
        if (isRegionLayer(l)) {
          l.rw = Math.max(32, Math.round(s.rw * f));
          l.rh = Math.max(32, Math.round(s.rh * f));
          l.rx = Math.round(drag.cx + (s.rx + s.rw / 2 - drag.cx) * f - l.rw / 2);
          l.ry = Math.round(drag.cy + (s.ry + s.rh / 2 - drag.cy) * f - l.rh / 2);
          if (l.type === 'pattern') l.scale = Math.max(0.01, s.scale * f); // tiles ride along
        } else {
          l.scale = Math.max(0.01, s.scale * f);
          if (s.scaleY != null) l.scaleY = Math.max(0.01, s.scaleY * f);
          l.x = Math.round(drag.cx + (s.x - drag.cx) * f);
          l.y = Math.round(drag.cy + (s.y - drag.cy) * f);
        }
      }
      syncInspector();
      markDirty();
      break;
    }
    case 'group-rotate': {
      let delta = Math.atan2(p.y - drag.cy, p.x - drag.cx) * 180 / Math.PI - drag.startAngle;
      if (e.shiftKey) delta = Math.round(delta / 15) * 15;
      const rad = delta * Math.PI / 180;
      const cos = Math.cos(rad), sin = Math.sin(rad);
      const spin = (x, y) => ({
        x: drag.cx + (x - drag.cx) * cos - (y - drag.cy) * sin,
        y: drag.cy + (x - drag.cx) * sin + (y - drag.cy) * cos,
      });
      for (const s of drag.starts) {
        const l = s.layer;
        if (isRegionLayer(l)) {
          // regions stay axis-aligned: orbit the rect center only
          const c = spin(s.rx + s.rw / 2, s.ry + s.rh / 2);
          const nrx = Math.round(c.x - s.rw / 2), nry = Math.round(c.y - s.rh / 2);
          l.x = s.x + (nrx - s.rx); l.y = s.y + (nry - s.ry); // tile offset rides along
          l.rx = nrx; l.ry = nry;
        } else {
          const c = spin(s.x, s.y);
          l.x = Math.round(c.x); l.y = Math.round(c.y);
          l.rotation = Math.round((s.rotation + delta) * 10) / 10;
        }
      }
      syncInspector();
      markDirty();
      break;
    }
  }
});

window.addEventListener('pointerup', () => {
  if (lassoDragIdx !== null) { lassoDragIdx = null; draw(); }
  if (drag && drag.mode === 'annotate') finishAnnotate(drag);
  if (drag && drag.mode === 'marquee') finishMarquee(drag);
  drag = null;
  if (dragPaintCache) {
    // slabs are stale the moment the drag ends — force one clean full render
    dragPaintCache = null;
    compositeCache = null;
    requestRender();
  }
  viewport.classList.remove('panning');
});

// select every unlocked visible layer whose bounds intersect the marquee rect
function finishMarquee(d) {
  const x1 = Math.min(d.startP.x, d.curP.x), y1 = Math.min(d.startP.y, d.curP.y);
  const x2 = Math.max(d.startP.x, d.curP.x), y2 = Math.max(d.startP.y, d.curP.y);
  if (x2 - x1 < 3 && y2 - y1 < 3) { requestRender(); return; } // stray shift-click
  const picked = doc.layers.filter(l => {
    if (!l.visible || l.locked) return false;
    const cs = layerCorners(l);
    const bx1 = Math.min(...cs.map(c => c.x)), bx2 = Math.max(...cs.map(c => c.x));
    const by1 = Math.min(...cs.map(c => c.y)), by2 = Math.max(...cs.map(c => c.y));
    return bx1 < x2 && bx2 > x1 && by1 < y2 && by2 > y1;
  });
  selectedIds.clear();
  // touching one member of a group pulls in the rest, even outside the rect
  for (const id of expandGroups(picked.map(l => l.id))) selectedIds.add(id);
  selectedId = picked.length ? picked[picked.length - 1].id : null;
  rebuildLayerList();
  syncInspector();
  requestRender();
  const n = selectedIds.size;
  if (n) status(`${n} layer${n === 1 ? '' : 's'} selected.`);
}

viewport.addEventListener('wheel', (e) => {
  e.preventDefault();
  const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
  setZoom(view.zoom * factor, e.offsetX, e.offsetY);
}, { passive: false });

viewport.addEventListener('contextmenu', (e) => e.preventDefault());

let spaceHeld = false;

// ---------- ask dialog (prompt() replacement) ----------
// Small in-app form: askDialog({ title, fields, okLabel }) resolves with
// { key: value } or null on cancel. fields: { key, label, value?,
// placeholder?, type?: 'select', options?: [{ value, label }] }.

const askModal = $('ask-modal');
let askResolve = null;

function closeAsk(result) {
  askModal.hidden = true;
  const r = askResolve;
  askResolve = null;
  if (r) r(result);
}

function askDialog({ title, fields, okLabel = 'OK' }) {
  return new Promise((resolve) => {
    if (askResolve) closeAsk(null); // a second dialog cancels the first
    askResolve = resolve;
    $('ask-title').textContent = title;
    $('ask-ok').textContent = okLabel;
    const wrap = $('ask-fields');
    wrap.innerHTML = '';
    for (const f of fields) {
      const row = document.createElement('label');
      row.className = 'ask-row';
      const span = document.createElement('span');
      span.textContent = f.label;
      row.appendChild(span);
      let input;
      if (f.type === 'select') {
        input = document.createElement('select');
        input.className = 'tune-select';
        for (const o of f.options || []) {
          const opt = document.createElement('option');
          opt.value = o.value;
          opt.textContent = o.label;
          input.appendChild(opt);
        }
        if (f.value != null) input.value = f.value;
      } else {
        input = document.createElement('input');
        input.type = 'text';
        input.className = 'ins-name';
        input.spellcheck = false;
        if (f.value != null) input.value = f.value;
        if (f.placeholder) input.placeholder = f.placeholder;
      }
      input.dataset.key = f.key;
      row.appendChild(input);
      wrap.appendChild(row);
    }
    askModal.hidden = false;
    const first = wrap.querySelector('input, select');
    if (first) { first.focus(); if (first.select) first.select(); }
  });
}

function askSubmit() {
  const out = {};
  for (const el of $('ask-fields').querySelectorAll('[data-key]')) out[el.dataset.key] = el.value;
  closeAsk(out);
}

$('ask-ok').addEventListener('click', askSubmit);
$('ask-cancel').addEventListener('click', () => closeAsk(null));
askModal.addEventListener('click', (e) => { if (e.target === askModal) closeAsk(null); });
askModal.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.tagName !== 'SELECT') { e.preventDefault(); askSubmit(); }
  if (e.key === 'Escape') { e.stopPropagation(); closeAsk(null); }
});

// ---------- drag & drop images ----------

const wrap = $('viewport-wrap');
let dragDepth = 0;
wrap.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; $('drop-cue').hidden = false; });
wrap.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('drop-cue').hidden = true; } });
wrap.addEventListener('dragover', (e) => e.preventDefault());
wrap.addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('drop-cue').hidden = true;
  for (const file of e.dataTransfer.files) {
    // BRIEF: a dropped .brief.json opens the candidates panel
    if (/\.brief\.json$/i.test(file.name)) { await openBriefFile(file); continue; }
    // /BRIEF
    if (file.type.startsWith('image/')) await addImageLayerFromFile(file);
  }
});

// ---------- layers ----------

async function fileToDataURL(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

async function addImageLayerFromFile(file, asPattern = false) {
  try {
    const src = await fileToDataURL(file);
    const img = await loadImage(src);
    const name = file.name.replace(/\.[^.]+$/, '');
    const layer = asPattern ? createPatternLayer(img, src, name) : createImageLayer(img, src, name);
    doc.layers.push(layer);
    selectLayer(layer.id);
    rebuildLayerList();
    markDirty();
    status(asPattern ? `Added tiling pattern "${layer.name}"` : `Added layer "${layer.name}"`, 'ok');
    if (!asPattern) hintZoneRot(layer, null);
  } catch {
    status('Could not load that image.', 'err');
  }
}

let patternHintShown = false;

function selectLayer(id) {
  selectedId = id;
  selectedIds.clear();
  // selecting one member of a group selects the whole group
  if (id && id !== 'base') for (const x of expandGroups([id])) selectedIds.add(x);
  rebuildLayerList();
  syncInspector();
  requestRender();
  // patterns confuse first-timers: corners crop coverage, they don't scale
  if (!patternHintShown) {
    const sel = selectedLayer();
    if (sel && sel.type === 'pattern') {
      patternHintShown = true;
      status('Pattern layer: corner handles resize the COVERAGE region (what area it tiles). To resize the texture itself, Ctrl+drag a corner or use the Scale field.');
    }
  }
}

// Ctrl+click in the layer list adds/removes from the selection
function toggleSelect(id) {
  const kin = expandGroups([id]); // a grouped layer toggles with its siblings
  if (selectedIds.has(id)) {
    for (const x of kin) selectedIds.delete(x);
    if (!selectedIds.has(selectedId)) selectedId = [...selectedIds].pop() || null;
  } else {
    for (const x of kin) selectedIds.add(x);
    selectedId = id;
  }
  rebuildLayerList();
  syncInspector();
  requestRender();
}

function selectedLayers() {
  return doc.layers.filter(l => selectedIds.has(l.id));
}

// start dragging every unlocked layer in the current selection as one rigid body
function beginMoveMulti(p) {
  const starts = selectedLayers().filter(l => !l.locked).map(l => ({
    layer: l, x: l.x, y: l.y, rx: l.rx, ry: l.ry,
  }));
  drag = { mode: 'move-multi', startP: p, starts };
  startLayerDrag(new Set(starts.map(s => s.layer.id)));
}

// ---------- layer groups ----------
// Flat (non-nested) groups. `doc.groups` holds { id, name, collapsed } and each
// member layer carries `groupId`. Grouping is purely a *selection* feature —
// the renderer never sees a group — so clicking one member selects them all and
// every existing multi-select path (drag, group bbox handles, arrow-key nudge,
// duplicate, mirror, reorder) moves the whole group with no extra work.

function groupById(id) {
  return (doc.groups || []).find(g => g.id === id) || null;
}

function groupMembers(id) {
  return doc.layers.filter(l => l.groupId === id);
}

// drop groups that lost all their members and groupIds pointing at nothing —
// call after anything that deletes or ungroups layers
function pruneGroups() {
  if (!doc.groups) doc.groups = [];
  const declared = new Set(doc.groups.map(g => g.id));
  for (const l of doc.layers) if (l.groupId && !declared.has(l.groupId)) l.groupId = null;
  const used = new Set(doc.layers.map(l => l.groupId).filter(Boolean));
  doc.groups = doc.groups.filter(g => used.has(g.id));
}

// widen a set of layer ids to include every sibling of any group it touches
function expandGroups(ids) {
  const out = new Set(ids);
  const hit = new Set();
  for (const l of doc.layers) if (out.has(l.id) && l.groupId) hit.add(l.groupId);
  if (hit.size) for (const l of doc.layers) if (l.groupId && hit.has(l.groupId)) out.add(l.id);
  return out;
}

// the run of layers that reorders as one unit: a group's members, or just the layer
function layerBlock(layer) {
  return layer.groupId ? groupMembers(layer.groupId) : [layer];
}

function groupSelected() {
  const targets = selectedLayers();
  if (targets.length < 2) {
    status('Select two or more layers first — Ctrl+click rows in the layer list, or Shift+drag on the sheet.', 'warn');
    return;
  }
  if (!doc.groups) doc.groups = [];
  const id = 'G' + Math.random().toString(36).slice(2);
  doc.groups.push({ id, name: `Group ${doc.groups.length + 1}`, collapsed: false });
  for (const l of targets) l.groupId = id;
  // pull the members together at the topmost one's slot: a group scattered
  // through the stack can't be drawn as one block in the list, and reordering
  // it would drag unrelated layers along
  const ids = new Set(targets.map(l => l.id));
  const topAt = doc.layers.reduce((acc, l, i) => (ids.has(l.id) ? i : acc), -1);
  const rest = doc.layers.filter(l => !ids.has(l.id));
  const insertAt = doc.layers.slice(0, topAt + 1).filter(l => !ids.has(l.id)).length;
  doc.layers = [...rest.slice(0, insertAt), ...targets, ...rest.slice(insertAt)];
  pruneGroups();
  rebuildLayerList();
  syncInspector();
  markDirty();
  status(`Grouped ${targets.length} layers — click any one to move them all together.`, 'ok');
}

function ungroupSelected() {
  const gids = new Set(selectedLayers().map(l => l.groupId).filter(Boolean));
  if (!gids.size) { status('Nothing in the selection is grouped.', 'warn'); return; }
  for (const l of doc.layers) if (l.groupId && gids.has(l.groupId)) l.groupId = null;
  pruneGroups();
  rebuildLayerList();
  syncInspector();
  markDirty();
  status(gids.size > 1 ? `${gids.size} groups dissolved.` : 'Group dissolved — layers kept.', 'ok');
}

// one collapsible header row standing above its group's member rows
function groupHeaderRow(g) {
  const members = groupMembers(g.id);
  const li = document.createElement('li');
  const allSelected = members.length > 0 && members.every(l => selectedIds.has(l.id));
  li.className = 'layer-group' + (allSelected ? ' selected' : '');

  const caret = document.createElement('button');
  caret.className = 'vis caret';
  caret.textContent = g.collapsed ? '▸' : '▾';
  caret.title = g.collapsed ? 'Expand group' : 'Collapse group';
  caret.addEventListener('click', (e) => {
    e.stopPropagation();
    g.collapsed = !g.collapsed;
    rebuildLayerList();
    scheduleAutosave();
  });

  const name = document.createElement('span');
  name.className = 'lname gname';
  name.textContent = g.name;
  name.title = 'Double-click to rename the group';
  name.addEventListener('dblclick', async (e) => {
    e.stopPropagation();
    const ans = await askDialog({
      title: 'Rename group',
      fields: [{ key: 'name', label: 'Group name', value: g.name }],
      okLabel: 'Rename',
    });
    if (!ans || !ans.name.trim()) return;
    g.name = ans.name.trim();
    rebuildLayerList();
    scheduleAutosave();
  });

  const count = document.createElement('span');
  count.className = 'lmat';
  count.textContent = `${members.length} layer${members.length === 1 ? '' : 's'}`;

  // one visibility/lock toggle for the whole group
  const anyHidden = members.some(l => !l.visible);
  const vis = document.createElement('button');
  vis.className = 'vis';
  vis.textContent = anyHidden ? '–' : '👁';
  vis.title = anyHidden ? 'Show every layer in the group' : 'Hide every layer in the group';
  vis.addEventListener('click', (e) => {
    e.stopPropagation();
    for (const l of members) l.visible = anyHidden;
    rebuildLayerList();
    markDirty();
  });

  const anyUnlocked = members.some(l => !l.locked);
  const lock = document.createElement('button');
  lock.className = 'vis' + (anyUnlocked ? '' : ' locked');
  lock.textContent = anyUnlocked ? '🔓' : '🔒';
  lock.title = anyUnlocked ? 'Lock every layer in the group' : 'Unlock every layer in the group';
  lock.addEventListener('click', (e) => {
    e.stopPropagation();
    for (const l of members) l.locked = anyUnlocked;
    rebuildLayerList();
    requestRender();
    scheduleAutosave();
  });

  const ungroup = document.createElement('button');
  ungroup.className = 'vis';
  ungroup.textContent = '⊟';
  ungroup.title = 'Ungroup (Ctrl+Shift+G) — keeps the layers, drops the grouping';
  ungroup.addEventListener('click', (e) => {
    e.stopPropagation();
    for (const l of members) l.groupId = null;
    pruneGroups();
    rebuildLayerList();
    syncInspector();
    markDirty();
    status(`Group "${g.name}" dissolved — layers kept.`, 'ok');
  });

  li.append(caret, name, count, lock, vis, ungroup);
  // clicking the header selects the whole group, ready to drag as one
  li.addEventListener('click', () => {
    if (!members.length) return;
    selectLayer(members[members.length - 1].id);
  });
  return li;
}

function rebuildLayerList() {
  const list = $('layer-list');
  list.innerHTML = '';
  if (doc.layers.length === 0) {
    const li = document.createElement('li');
    li.className = 'layer-list-empty';
    li.textContent = 'No layers yet — add an image or drop one on the canvas.';
    list.appendChild(li);
  }
  // top layer first in the panel
  let openGroup = null; // groupId whose header was last emitted
  [...doc.layers].reverse().forEach((layer) => {
    const gid = layer.groupId || null;
    if (gid !== openGroup) {
      openGroup = gid;
      if (gid) {
        const g = groupById(gid);
        if (g) list.appendChild(groupHeaderRow(g));
      }
    }
    const owner = gid ? groupById(gid) : null;
    if (owner && owner.collapsed) return; // members hidden under the header

    const li = document.createElement('li');
    li.className = 'layer-item'
      + (gid ? ' in-group' : '')
      + (layer.id === selectedId || selectedIds.has(layer.id) ? ' selected' : '')
      + (layer.visible ? '' : ' hidden-layer');
    li.setAttribute('role', 'option');

    let thumb;
    if (layer.type === 'fill') {
      // tiny canvas so the thumb shows the actual shape + gradient
      thumb = document.createElement('canvas');
      thumb.className = 'thumb';
      thumb.width = thumb.height = 30;
      const tctx = thumb.getContext('2d');
      tctx.fillStyle = fillPaintStyle(tctx, layer, 2, 2, 26, 26);
      tctx.fill(fillShapePath(layer.shape, 2, 2, 26, 26, layer.artwork));
    } else if (layer.type === 'carpattern') {
      // recoloured, not the red/green/blue keyed source
      thumb = document.createElement('canvas');
      thumb.className = 'thumb';
      thumb.width = thumb.height = 30;
      try { thumb.getContext('2d').drawImage(carPatternCanvas(layer), 0, 0, 30, 30); } catch { /* keyed img not ready */ }
    } else {
      thumb = document.createElement('img');
      thumb.className = 'thumb';
      thumb.src = layer.src;
      thumb.alt = '';
    }

    const name = document.createElement('span');
    name.className = 'lname';
    name.textContent = layer.name;

    const mat = document.createElement('span');
    mat.className = 'lmat';
    mat.textContent = layer.material;

    const dup = document.createElement('button');
    dup.className = 'vis';
    dup.title = 'Duplicate layer (Ctrl+D)';
    dup.textContent = '⧉';
    dup.addEventListener('click', (e) => {
      e.stopPropagation();
      duplicateLayer(layer);
    });

    const del = document.createElement('button');
    del.className = 'vis';
    del.title = 'Delete layer (or select it and press Delete)';
    del.textContent = '🗑';
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      doc.layers = doc.layers.filter(x => x !== layer);
      selectedIds.delete(layer.id);
      if (selectedId === layer.id) selectedId = [...selectedIds].pop() || null;
      pruneGroups();
      rebuildLayerList();
      syncInspector();
      markDirty();
      status(`Layer "${layer.name}" deleted — Ctrl+Z brings it back.`);
    });

    const lock = document.createElement('button');
    lock.className = 'vis' + (layer.locked ? ' locked' : '');
    lock.title = layer.locked ? 'Unlock layer (canvas clicks pass through it)' : 'Lock layer — clicks on the canvas pass through to layers beneath';
    lock.textContent = layer.locked ? '🔒' : '🔓';
    lock.addEventListener('click', (e) => {
      e.stopPropagation();
      layer.locked = !layer.locked;
      rebuildLayerList();
      requestRender();
      scheduleAutosave();
    });

    const vis = document.createElement('button');
    vis.className = 'vis';
    vis.title = layer.visible ? 'Hide layer' : 'Show layer';
    vis.textContent = layer.visible ? '👁' : '–';
    vis.addEventListener('click', (e) => {
      e.stopPropagation();
      layer.visible = !layer.visible;
      rebuildLayerList();
      markDirty();
    });

    const order = document.createElement('span');
    order.className = 'order-btns';
    const up = document.createElement('button');
    up.textContent = '▲'; up.title = 'Bring forward — Shift-click: to front (or drag the row, or Ctrl+↑)';
    up.addEventListener('click', (e) => { e.stopPropagation(); e.shiftKey ? moveLayerToEnd(layer, true) : moveLayer(layer, +1); });
    const down = document.createElement('button');
    down.textContent = '▼'; down.title = 'Send backward — Shift-click: to back (or drag the row, or Ctrl+↓)';
    down.addEventListener('click', (e) => { e.stopPropagation(); e.shiftKey ? moveLayerToEnd(layer, false) : moveLayer(layer, -1); });
    order.append(up, down);

    const caption = document.createElement('span');
    caption.className = 'layer-caption';
    caption.title = layer.name;
    caption.append(name, mat);
    li.append(thumb, caption);
    // bleed check: most of this layer lands on unpaintable template area
    const bleed = layerBleed(layer);
    if (bleed !== null && bleed > BLEED_WARN) {
      const warn = document.createElement('span');
      warn.className = 'lbleed';
      warn.textContent = '⚠';
      warn.title = `${Math.round(bleed * 100)}% of this layer lands on unpaintable template area`;
      li.append(warn);
    }
    li.append(dup, lock, vis, del, order);
    li.addEventListener('click', (e) => {
      if (e.ctrlKey || e.metaKey) toggleSelect(layer.id);
      else selectLayer(layer.id);
    });

    // drag a row to reorder
    li.draggable = true;
    li.addEventListener('dragstart', (e) => {
      dragLayerId = layer.id;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', layer.id); // Firefox needs data set
      li.classList.add('dragging');
    });
    li.addEventListener('dragend', () => {
      dragLayerId = null;
      clearDropCues();
      li.classList.remove('dragging');
    });
    li.addEventListener('dragover', (e) => {
      if (!dragLayerId || dragLayerId === layer.id) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      clearDropCues();
      const above = e.offsetY < li.offsetHeight / 2;
      li.classList.add(above ? 'drop-above' : 'drop-below');
    });
    li.addEventListener('drop', (e) => {
      if (!dragLayerId || dragLayerId === layer.id) return;
      e.preventDefault();
      const above = e.offsetY < li.offsetHeight / 2;
      dropLayerOn(dragLayerId, layer.id, above);
    });
    list.appendChild(li);
  });

  $('basecoat-row').classList.toggle('selected', selectedId === 'base');
  $('basecoat-material-chip').textContent = doc.baseMaterial;
}

function moveLayer(layer, dir) {
  const block = layerBlock(layer);
  if (block.length > 1) {
    // step the whole group over the first outsider on that side
    const inBlock = new Set(block.map(l => l.id));
    const rest = doc.layers.filter(l => !inBlock.has(l.id));
    const at = doc.layers.slice(0, doc.layers.indexOf(block[0])).filter(l => !inBlock.has(l.id)).length;
    const to = at + dir;
    if (to < 0 || to > rest.length) return;
    doc.layers = [...rest.slice(0, to), ...block, ...rest.slice(to)];
  } else {
    const i = doc.layers.indexOf(layer);
    const j = i + dir;
    if (j < 0 || j >= doc.layers.length) return;
    [doc.layers[i], doc.layers[j]] = [doc.layers[j], doc.layers[i]];
  }
  rebuildLayerList();
  markDirty();
}

function moveLayerToEnd(layer, toFront) {
  const block = layerBlock(layer);
  const inBlock = new Set(block.map(l => l.id));
  if (!doc.layers.some(l => inBlock.has(l.id))) return;
  const rest = doc.layers.filter(l => !inBlock.has(l.id));
  doc.layers = toFront ? [...rest, ...block] : [...block, ...rest];
  rebuildLayerList();
  markDirty();
  const what = block.length > 1 ? `Group "${groupById(layer.groupId)?.name || 'group'}"` : `"${layer.name}"`;
  status(`${what} moved to ${toFront ? 'front' : 'back'}.`);
}

// Move every selected, unlocked layer one step; iteration order keeps the
// selection's relative order intact (top-first when raising, bottom-first when lowering)
function moveSelected(dir) {
  const sel = doc.layers.filter(l => selectedIds.has(l.id) && !l.locked);
  if (!sel.length) return;
  const ordered = dir > 0 ? [...sel].reverse() : sel;
  for (const layer of ordered) {
    const i = doc.layers.indexOf(layer);
    const j = i + dir;
    if (j < 0 || j >= doc.layers.length) return; // selection hit the edge
    if (selectedIds.has(doc.layers[j].id)) continue; // don't swap within the selection
    [doc.layers[i], doc.layers[j]] = [doc.layers[j], doc.layers[i]];
  }
  rebuildLayerList();
  markDirty();
}

// ---------- layer-list drag reordering ----------
let dragLayerId = null;

function clearDropCues() {
  for (const el of $('layer-list').querySelectorAll('.drop-above, .drop-below'))
    el.classList.remove('drop-above', 'drop-below');
}

function dropLayerOn(dragId, targetId, above) {
  const dragged = doc.layers.find(l => l.id === dragId);
  const target = doc.layers.find(l => l.id === targetId);
  if (!dragged || !target || dragged === target) return;
  // a grouped row carries its whole group; dropping inside your own group is a no-op
  const block = layerBlock(dragged);
  const inBlock = new Set(block.map(l => l.id));
  if (inBlock.has(target.id)) return;
  // work in panel order (top layer first), then map back
  const disp = [...doc.layers].reverse().filter(l => !inBlock.has(l.id));
  let idx = disp.indexOf(target);
  // dropping a non-member onto a row *inside* a group would split that group in
  // two; snap to the nearer edge of it so the members stay one contiguous run
  if (target.groupId && target.groupId !== dragged.groupId) {
    const span = disp.filter(l => l.groupId === target.groupId);
    const first = disp.indexOf(span[0]);
    const last = disp.indexOf(span[span.length - 1]);
    idx = (idx - first) <= (last - idx) ? first : last;
    above = (idx === first);
  }
  if (!above) idx += 1;
  disp.splice(idx, 0, ...[...block].reverse());
  doc.layers = disp.reverse();
  rebuildLayerList();
  markDirty();
  const what = block.length > 1 ? `Group "${groupById(dragged.groupId)?.name || 'group'}"` : `"${dragged.name}"`;
  status(`${what} moved ${above ? 'above' : 'below'} "${target.name}".`);
}

function deleteSelected() {
  const targets = selectedLayers();
  if (!targets.length) return;
  doc.layers = doc.layers.filter(l => !selectedIds.has(l.id));
  pruneGroups();
  selectLayer(null);
  markDirty();
  status(targets.length > 1 ? `${targets.length} layers deleted.` : 'Layer deleted.');
}

function duplicateLayer(layer) {
  const copy = {
    ...layer,
    id: 'L' + Math.random().toString(36).slice(2),
    name: layer.name + ' copy',
    locked: false, // a fresh copy is for editing
    groupId: null, // a lone copy stands apart; duplicateSelected re-groups whole groups
    matParams: layer.matParams ? { ...layer.matParams } : null,
    lumSpec: layer.lumSpec ? { ...layer.lumSpec } : null,
    // Deep-clone anything array-shaped. A spread copies these by reference, so
    // the copy and the original would share one outline and dragging a handle
    // on either would move both.
    corners: Array.isArray(layer.corners) ? layer.corners.map(q => ({ x: q.x, y: q.y })) : null,
    lassoPts: Array.isArray(layer.lassoPts) ? layer.lassoPts.map(q => ({ x: q.x, y: q.y })) : null,
    cornerPan: layer.cornerPan ? { ...layer.cornerPan } : null,
    fx: layer.fx ? { ...layer.fx } : null,
  };
  // A pinned layer is positioned entirely by its corners, so nudging x/y would
  // land the copy exactly on top of the original and look like nothing happened.
  if (copy.corners) {
    copy.corners = copy.corners.map(q => ({ x: q.x + 40, y: q.y + 40 }));
    if (Array.isArray(copy.lassoPts)) copy.lassoPts = copy.lassoPts.map(q => ({ x: q.x + 40, y: q.y + 40 }));
  } else if (isRegionLayer(layer)) { copy.rx = layer.rx + 40; copy.ry = layer.ry + 40; }
  else { copy.x = layer.x + 40; copy.y = layer.y + 40; }
  doc.layers.push(copy);
  selectLayer(copy.id);
  markDirty();
}

function duplicateSelected() {
  const targets = selectedLayers();
  if (!targets.length) return;
  if (targets.length === 1) { duplicateLayer(targets[0]); return; }
  // duplicate the whole selection and select the copies
  const remap = new Map(); // original groupId → the copies' fresh group
  const copies = targets.map(l => {
    duplicateLayer(l);
    const copy = doc.layers[doc.layers.length - 1];
    // duplicating a whole group yields a group, not loose layers
    if (l.groupId) {
      if (!remap.has(l.groupId)) {
        const src = groupById(l.groupId);
        const gid = 'G' + Math.random().toString(36).slice(2);
        (doc.groups || (doc.groups = [])).push({ id: gid, name: `${src ? src.name : 'Group'} copy`, collapsed: false });
        remap.set(l.groupId, gid);
      }
      copy.groupId = remap.get(l.groupId);
    }
    return copy.id;
  });
  pruneGroups();
  selectedIds.clear();
  copies.forEach(id => selectedIds.add(id));
  selectedId = copies[copies.length - 1];
  rebuildLayerList();
  syncInspector();
  markDirty();
}

// ---------- inspector ----------

function syncInspector() {
  const sel = selectedLayer();
  const isBase = selectedId === 'base';
  $('inspector-empty').hidden = !!sel || isBase;
  $('inspector-layer').hidden = !sel;
  $('inspector-basecoat').hidden = !isBase;
  $('inspector-material').hidden = !sel && !isBase;

  if (sel) {
    if (document.activeElement !== $('ins-name')) $('ins-name').value = sel.name;
    $('ins-opacity').value = Math.round(sel.opacity * 100);
    $('ins-opacity-val').textContent = Math.round(sel.opacity * 100) + '%';
    $('ins-spec-only').checked = !!sel.specOnly;
    $('ins-lasso-row').hidden = !(sel.lassoPts && sel.lassoPts.length >= 3);
    // pattern and fill layers qualify too - they get baked to an image on the
    // way in, because a tiling fill has no single quad to warp.
    const warpable = !!sel.img || isRegionLayer(sel);
    $('ins-corner-row').hidden = !warpable;
    const pinned = !!(sel.corners && sel.corners.length === 4);
    $('ins-corner-pin').checked = pinned;
    $('ins-corner-fit-row').hidden = !pinned;
    $('ins-corner-fit').value = sel.cornerFit === 'stretch' ? 'stretch' : 'cover';
    // Zoom and panning only mean anything when the source is being cropped.
    const cropping = pinned && (sel.cornerFit || 'cover') === 'cover';
    $('ins-corner-zoom-row').hidden = !cropping;
    const z = Number.isFinite(sel.cornerZoom) ? sel.cornerZoom : 1;
    if (document.activeElement !== $('ins-corner-zoom')) $('ins-corner-zoom').value = z;
    $('ins-corner-zoom-val').textContent = z.toFixed(1) + 'x';
    $('ins-paint-only').checked = !!sel.paintOnly;
    $('ins-blend').value = BLEND_MODES[sel.blend] ? sel.blend : 'normal';
    // fill layers: color/shape/gradient pickers instead of image transforms
    $('ins-fill-row').hidden = sel.type !== 'fill';
    $('ins-fill-shape-row').hidden = sel.type !== 'fill';
    $('ins-fill-type-row').hidden = sel.type !== 'fill';
    document.querySelector('.xform-grid').hidden = sel.type === 'fill' || sel.type === 'carpattern';
    $('ins-flip-h').hidden = $('ins-flip-v').hidden = (sel.type === 'fill' || sel.type === 'carpattern') && !sel.corners;
    syncCarPatternInspector(sel); // car patterns
    if (sel.type === 'fill') {
      const ft = sel.fillType || 'solid';
      $('ins-fill-color').value = sel.color;
      $('ins-fill-color2').hidden = ft === 'solid';
      $('ins-fill-color2').value = sel.color2 || '#101114';
      $('artwork-shape').hidden = !sel.artwork;
      $('ins-fill-shape').value = sel.shape || 'rect';
      $('ins-fill-type').value = ft;
      $('ins-fill-angle').hidden = ft !== 'linear';
      if (document.activeElement !== $('ins-fill-angle')) $('ins-fill-angle').value = sel.gradAngle ?? 0;
      // three-stop gradient controls
      $('ins-fill-mid-row').hidden = ft === 'solid';
      $('ins-fill-mid').checked = !!sel.colorMid;
      $('ins-fill-colormid').hidden = !sel.colorMid;
      $('ins-fill-midpos').hidden = !sel.colorMid;
      if (sel.colorMid) {
        $('ins-fill-colormid').value = sel.colorMid;
        $('ins-fill-midpos').value = Math.round((sel.midPos ?? 0.5) * 100);
      }
    } else {
      $('ins-fill-mid-row').hidden = true;
    }
    $('ins-text-section').hidden = sel.type !== 'text';
    if (sel.type === 'text') {
      if (document.activeElement !== $('ins-text')) $('ins-text').value = sel.text;
      $('ins-text-font').value = sel.font;
      if (document.activeElement !== $('ins-text-size')) $('ins-text-size').value = sel.fontSize;
      if (document.activeElement !== $('ins-text-spacing')) $('ins-text-spacing').value = sel.letterSpacing;
      if (document.activeElement !== $('ins-text-outline-w')) $('ins-text-outline-w').value = sel.outlineWidth;
      $('ins-text-color').value = sel.textColor;
      $('ins-text-outline-color').value = sel.outlineColor;
      $('ins-text-italic').checked = sel.italic;
      $('ins-text-curve').value = sel.curve || 0;
      $('ins-text-curve-val').textContent = (sel.curve || 0) + '°';
      $('ins-text-variable').value = sel.variable || ''; // driver variants
    }
    // effects: raster layers only (image + text)
    $('ins-split-row').hidden = sel.type !== 'image' && sel.type !== 'pattern';
    const hasFxUI = sel.type === 'image' || sel.type === 'text';
    $('ins-fx-section').hidden = !hasFxUI;
    // halftone fade works on anything drawable — stripes (fill) and textures
    // (pattern) are its headline use, not just logos
    const hasFadeUI = hasFxUI || isRegionLayer(sel);
    $('ins-fade-section').hidden = !hasFadeUI;
    if (hasFadeUI) {
      const fx = sel.fx || {};
      $('ins-fade-amt').value = fx.fade || 0;
      $('ins-fade-amt-val').textContent = (fx.fade || 0) + '%';
      $('ins-fade-angle').value = fx.fadeAngle || 0;
      $('ins-fade-angle-val').textContent = (fx.fadeAngle || 0) + '°';
      // light up the cardinal button that matches the current angle (if any)
      for (const b of document.querySelectorAll('.fade-dir-btn')) {
        b.classList.toggle('active', parseInt(b.dataset.angle, 10) === ((fx.fadeAngle || 0) % 360));
      }
      $('ins-fade-cell').value = fx.fadeCell ?? 14;
      const style = ['dots', 'lines', 'rip', 'scan', 'glitch'].includes(fx.fadeStyle) ? fx.fadeStyle : 'dots';
      $('ins-fade-style').value = style;
      // seeded styles get the dice; glitch alone gets the RGB split
      $('ins-fade-reseed').hidden = style !== 'rip' && style !== 'glitch';
      $('ins-fade-split-row').hidden = style !== 'glitch';
      $('ins-fade-split').value = fx.glitchSplit ?? 4;
      $('ins-fade-split-val').textContent = (fx.glitchSplit ?? 4) + 'px';
    }
    if (hasFxUI) {
      const fx = sel.fx || {};
      $('ins-fx-stroke').value = fx.strokeW || 0;
      $('ins-fx-stroke-color').value = fx.strokeColor || '#000000';
      $('ins-fx-shadow').value = fx.shadow || 0;
      $('ins-fx-shadow-color').value = fx.shadowColor || '#000000';
      $('ins-fx-shadow-off').hidden = !(fx.shadow > 0);
      if (document.activeElement !== $('ins-fx-sdx')) $('ins-fx-sdx').value = fx.shadowDX ?? 8;
      if (document.activeElement !== $('ins-fx-sdy')) $('ins-fx-sdy').value = fx.shadowDY ?? 8;
      $('ins-fx-glow').value = fx.glow || 0;
      $('ins-fx-glow-color').value = fx.glowColor || '#ffffff';
      $('ins-fx-neon').value = fx.neon || 0;
      $('ins-fx-neon-color').value = fx.neonColor
        || sel.textColor || sel.color || '#39ff14';
    }
    for (const [id, prop] of [['ins-x', 'x'], ['ins-y', 'y'], ['ins-scale', 'scale'], ['ins-scy', 'scaleY'], ['ins-rot', 'rotation'], ['ins-skx', 'skewX'], ['ins-sky', 'skewY']]) {
      const el = $(id);
      if (document.activeElement !== el) {
        el.value = prop === 'scale' ? sel[prop].toFixed(3)
          : prop === 'scaleY' ? (sel.scaleY ?? sel.scale).toFixed(3)
          : Math.round((sel[prop] || 0) * 10) / 10;
      }
    }
    // skew/stretch only make sense for image-like layers (patterns/fills are regions)
    $('ins-skx-wrap').hidden = $('ins-sky-wrap').hidden = $('ins-scy-wrap').hidden =
      sel.type !== 'image' && sel.type !== 'text';
    // stays clickable without a region map: a dead greyed-out button reads as
    // "broken", whereas clicking now says exactly what's missing
    const mirrorBtn = $('ins-mirror');
    mirrorBtn.disabled = false;
    mirrorBtn.classList.toggle('needs-setup', !doc.regionMap);
    mirrorBtn.title = doc.regionMap
      ? 'Mirror Clone (Ctrl+Shift+D) — copy every selected layer onto its partner panel, mirrored. Each layer\'s center must sit inside a mirrored region.'
      : 'Mirror Clone needs a region map — load one from the Template panel, or draw your own with Annotate.';
    $('ins-group').disabled = selectedIds.size < 2;
    $('ins-ungroup').disabled = !selectedLayers().some(l => l.groupId);
    syncRowButton(); // sponsor row
    const fitBtn = $('ins-fit-zone');
    fitBtn.classList.toggle('needs-setup', !doc.regionMap);
    fitBtn.hidden = !!(sel.corners && sel.corners.length === 4); // a pinned quad has no single frame to fit
    // bleed check note
    const bleed = layerBleed(sel);
    const bleedEl = $('ins-bleed');
    bleedEl.hidden = !(bleed !== null && bleed > BLEED_WARN);
    if (!bleedEl.hidden) bleedEl.textContent = `⚠ ${Math.round(bleed * 100)}% of this layer lands on unpaintable template area — it won't show on the car.`;
  }
  if (isBase) syncBaseColorFields();
  syncMaterialGrid();
}

// ---------- template zones: fit, hints, bleed ----------

// scale the selected layer to sit inside the region under its centre (or the
// nearest one), centred with an 8% margin, turned the way the zone reads
function fitSelectedToZone() {
  const sel = selectedLayer();
  if (!sel) { status('Select a layer first, then Fit to zone drops it into the nearest region.', 'warn'); return; }
  if (!doc.regionMap || !doc.regionMap.regions.length) {
    status('Fit to zone needs a region map — load your car\'s template PSD (it brings the sponsor and number zones) or draw regions with Annotate.', 'err');
    return;
  }
  if (sel.locked) { status(`"${sel.name}" is locked.`, 'warn'); return; }
  if (sel.corners && sel.corners.length === 4) { status('Corner-pinned layers keep their own quad — unpin first to fit a zone.', 'warn'); return; }
  const cx = isRegionLayer(sel) ? sel.rx + sel.rw / 2 : sel.x;
  const cy = isRegionLayer(sel) ? sel.ry + sel.rh / 2 : sel.y;
  const r = nearestRegion(doc.regionMap, cx, cy);
  if (!r) return;
  if (isRegionLayer(sel)) {
    // fills/patterns are axis-aligned rectangles: inset the region
    const mx = Math.round(r.w * 0.08), my = Math.round(r.h * 0.08);
    sel.rx = r.x + mx; sel.ry = r.y + my;
    sel.rw = Math.max(1, r.w - 2 * mx); sel.rh = Math.max(1, r.h - 2 * my);
  } else {
    const f = fitToZone(sel.img.width, sel.img.height, r);
    sel.x = f.x; sel.y = f.y;
    sel.scale = f.scale; sel.scaleY = null;
    sel.rotation = f.rotation; sel.skewX = 0; sel.skewY = 0;
  }
  syncInspector();
  markDirty();
  status(`"${sel.name}" fitted to ${r.name}` + (r.rot ? ` — turned ${r.rot}° the way that panel reads.` : '.'), 'ok');
}
$('ins-fit-zone').addEventListener('click', fitSelectedToZone);

// moving/dropping a layer into a zone that reads rotated: say so once per
// zone entered, never rotate behind the user's back
function hintZoneRot(layer, d) {
  if (!doc.regionMap || isRegionLayer(layer)) return;
  const r = regionAt(doc.regionMap, layer.x, layer.y);
  const id = r ? r.id : null;
  if (d) { if (d.hintRegion === id) return; d.hintRegion = id; }
  if (!r || !r.rot) return;
  status(`Zone reads rotated ${r.rot}° — Fit to zone applies it.`);
}

// Bleed check. Each visible layer is rendered alone at quarter resolution
// and compared against the paint mask; results cache on the layer under a
// transform signature and refresh on a debounce after edits settle.
function bleedSignature(l) {
  return [l.img && l.img.src ? l.img.src.length : 0, l.x, l.y, l.scale, l.scaleY, l.rotation, l.skewX, l.skewY,
    l.flipH, l.flipV, l.rx, l.ry, l.rw, l.rh, l.opacity, l.visible,
    l.corners ? l.corners.map(q => `${q.x},${q.y}`).join(';') : '',
    l.lassoPts ? l.lassoPts.length : 0, l.fx ? JSON.stringify(l.fx) : ''].join('|');
}

// cached fraction (null = unknown / not applicable)
function layerBleed(l) {
  if (!doc.paintMask || !l || !l.visible) return null;
  return l._bleed && l._bleed.sig === bleedSignature(l) && l._bleed.mask === doc.paintMask ? l._bleed.frac : null;
}

function bleedMaskImage() {
  if (bleedMask.mask === doc.paintMask) return bleedMask.img;
  let img = null;
  try {
    const c = document.createElement('canvas');
    c.width = c.height = BLEED_RES;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(doc.paintMask, 0, 0, BLEED_RES, BLEED_RES);
    img = ctx.getImageData(0, 0, BLEED_RES, BLEED_RES);
  } catch { img = null; }
  bleedMask = { mask: doc.paintMask, img };
  return img;
}

function runBleedCheck() {
  bleedTimer = null;
  if (!doc.paintMask) return;
  const maskImg = bleedMaskImage();
  if (!maskImg) return;
  if (!bleedScratch) {
    bleedScratch = document.createElement('canvas');
    bleedScratch.width = bleedScratch.height = BLEED_RES;
  }
  const ctx = bleedScratch.getContext('2d', { willReadFrequently: true });
  let changed = false;
  for (const l of doc.layers) {
    if (!l.visible) continue;
    const sig = bleedSignature(l);
    if (l._bleed && l._bleed.sig === sig && l._bleed.mask === doc.paintMask) continue;
    let frac = null;
    try {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, BLEED_RES, BLEED_RES);
      ctx.scale(BLEED_RES / SIZE, BLEED_RES / SIZE);
      drawLayer(ctx, { ...l, opacity: 1 });
      frac = offPaintFraction(ctx.getImageData(0, 0, BLEED_RES, BLEED_RES), maskImg);
    } catch { frac = null; }
    const was = l._bleed ? l._bleed.frac : null;
    l._bleed = { sig, mask: doc.paintMask, frac };
    if ((was !== null && was > BLEED_WARN) !== (frac !== null && frac > BLEED_WARN)) changed = true;
    else if (frac !== null && frac > BLEED_WARN && Math.round(frac * 100) !== Math.round((was || 0) * 100)) changed = true;
  }
  if (changed) { rebuildLayerList(); syncInspector(); }
}

function scheduleBleedCheck() {
  if (!doc.paintMask) return;
  clearTimeout(bleedTimer);
  bleedTimer = setTimeout(runBleedCheck, 350);
}

// keep swatch, hex field, and RGB fields in agreement (skip whichever the
// user is currently typing in)
function syncBaseColorFields() {
  const hex = doc.baseColor;
  $('ins-base-color').value = hex;
  $('basecoat-color').value = hex;
  if (document.activeElement !== $('ins-base-hex')) {
    $('ins-base-hex').value = hex.toUpperCase();
    $('ins-base-hex').classList.remove('invalid');
  }
  const rgb = [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
  ['ins-base-r', 'ins-base-g', 'ins-base-b'].forEach((id, i) => {
    if (document.activeElement !== $(id)) $(id).value = rgb[i];
  });
}

function setBaseColor(hex) {
  doc.baseColor = hex.toLowerCase();
  syncBaseColorFields();
  syncMaterialGrid();
  markDirty();
}

// the layer or base coat whose material is being edited
function matTarget() {
  if (selectedId === 'base') {
    return {
      get material() { return doc.baseMaterial; },
      set material(v) { doc.baseMaterial = v; },
      get matParams() { return doc.baseMatParams; },
      set matParams(v) { doc.baseMatParams = v; },
    };
  }
  return selectedLayer();
}

function syncMaterialGrid() {
  const target = matTarget();
  const current = target?.material;
  // shade every ball with the color the material would actually be applied to
  const albedo = selectedId === 'base' ? doc.baseColor : layerAlbedo(selectedLayer(), doc.baseColor);
  const activeParams = target ? resolveParams(current, target.matParams) : null;
  // the active ball previews the tint wash on its albedo, like the paint will
  const activeAlbedo = (activeParams?.tintAmt && activeParams.tint)
    ? mixHex(albedo, activeParams.tint, activeParams.tintAmt / 100)
    : albedo;
  document.querySelectorAll('.material-swatch').forEach(btn => {
    const isActive = btn.dataset.material === current;
    btn.classList.toggle('active', isActive);
    renderBall(btn.querySelector('.ball'), btn.dataset.material, isActive ? activeAlbedo : albedo, isActive ? activeParams : null);
  });
  syncMaterialTune();
}

const TUNE_KEYS = ['met', 'rough', 'clear', 'density', 'scale', 'contrast', 'bloom'];

function syncMaterialTune() {
  const target = matTarget();
  if (!target) return;
  const p = resolveParams(target.material, target.matParams);
  $('pearl-controls').hidden = target.material !== 'pearl';
  if (target.material === 'pearl') {
    for (const btn of document.querySelectorAll('[data-pearl]')) {
      const preset = PEARL_PRESETS[btn.dataset.pearl];
      btn.setAttribute('aria-pressed',String(Object.keys(preset).every(k=>p[k]===preset[k])));
    }
    $('pearl-hint').textContent = target.paintOnly ? 'Turn off Paint only to export this finish.' :
      'White haze? Try Deep for stronger color or Soft for detailed art. Compare in the iRacing showroom.';
  }
  for (const key of TUNE_KEYS) {
    const row = $(`tune-${key}`).closest('.slider-row');
    const applies = p[key] !== undefined;
    row.hidden = !applies;
    if (!applies) continue;
    if (document.activeElement !== $(`tune-${key}-n`)) $(`tune-${key}-n`).value = p[key];
    $(`tune-${key}`).value = p[key];
  }
  $('tune-tint').value = p.tint || '#ffffff';
  $('tune-tintamt').value = p.tintAmt || 0;
  if (document.activeElement !== $('tune-tintamt-n')) $('tune-tintamt-n').value = p.tintAmt || 0;
  // stacking applies to layers only — the base coat has nothing beneath it
  $('tune-stack-row').hidden = selectedId === 'base';
  const sel = selectedLayer();
  if (sel) $('tune-stack').value = sel.specBlend || 'replace';
  // weathering reads the layer's paint — a flat base coat has no lights/darks
  $('tune-lum-row').hidden = selectedId === 'base';
  if (sel) {
    const amt = sel.lumSpec?.amt || 0;
    $('tune-lumamt').value = amt;
    if (document.activeElement !== $('tune-lumamt-n')) $('tune-lumamt-n').value = amt;
    $('tune-luminv').classList.toggle('active', !!sel.lumSpec?.invert);
  }
}

function setLumSpec(raw) {
  const sel = selectedLayer();
  if (!sel) return;
  const v = parseInt(raw, 10);
  if (!Number.isFinite(v)) return;
  const amt = Math.max(0, Math.min(100, v));
  sel.lumSpec = amt > 0 ? { amt, invert: !!sel.lumSpec?.invert } : null;
  markDirty();
}

function setTuneParam(key, raw, min, max) {
  const target = matTarget();
  if (!target) return;
  const v = parseInt(raw, 10);
  if (!Number.isFinite(v)) return;
  const p = resolveParams(target.material, target.matParams);
  p[key] = Math.max(min, Math.min(max, v));
  target.matParams = p;
  syncMaterialGrid();
  markDirty();
}

for (const key of TUNE_KEYS) {
  const range = $(`tune-${key}`);
  const num = $(`tune-${key}-n`);
  const min = parseInt(range.min, 10), max = parseInt(range.max, 10);
  range.addEventListener('input', () => setTuneParam(key, range.value, min, max));
  num.addEventListener('input', () => setTuneParam(key, num.value, min, max));
  num.addEventListener('blur', () => syncMaterialTune());
}

$('tune-tint').addEventListener('input', () => {
  const target = matTarget();
  if (!target) return;
  const p = resolveParams(target.material, target.matParams);
  p.tint = $('tune-tint').value;
  if (!p.tintAmt) { p.tintAmt = 35; } // picking a color implies wanting some of it
  target.matParams = p;
  syncMaterialGrid();
  markDirty();
});
$('tune-tintamt').addEventListener('input', () => setTuneParam('tintAmt', $('tune-tintamt').value, 0, 100));
$('tune-tintamt-n').addEventListener('input', () => setTuneParam('tintAmt', $('tune-tintamt-n').value, 0, 100));
$('tune-tintamt-n').addEventListener('blur', () => syncMaterialTune());

$('tune-lumamt').addEventListener('input', () => setLumSpec($('tune-lumamt').value));
$('tune-lumamt-n').addEventListener('input', () => setLumSpec($('tune-lumamt-n').value));
$('tune-lumamt-n').addEventListener('blur', () => syncMaterialTune());
$('tune-luminv').addEventListener('click', () => {
  const sel = selectedLayer();
  if (!sel || !sel.lumSpec) return; // invert is meaningless until Weather > 0
  sel.lumSpec = { ...sel.lumSpec, invert: !sel.lumSpec.invert };
  syncMaterialTune();
  markDirty();
});

$('tune-stack').addEventListener('change', () => {
  const sel = selectedLayer();
  if (!sel) return;
  sel.specBlend = $('tune-stack').value;
  markDirty();
});

$('tune-reset').addEventListener('click', () => {
  const target = matTarget();
  if (!target) return;
  target.matParams = null;
  const sel = selectedLayer();
  if (sel) { sel.specBlend = 'replace'; sel.lumSpec = null; }
  syncMaterialGrid();
  markDirty();
});

for (const btn of document.querySelectorAll('[data-pearl]')) {
  btn.onclick=()=>{
    const target=matTarget();
    if(target?.material!=='pearl')return;
    captureHistory();
    target.matParams={...target.matParams,...PEARL_PRESETS[btn.dataset.pearl]};
    syncMaterialGrid();
    markDirty();
    captureHistory();
  };
}

function buildMaterialGrid() {
  const grid = $('material-grid');
  for (const [key, mat] of Object.entries(MATERIALS)) {
    const btn = document.createElement('button');
    btn.className = 'material-swatch';
    btn.dataset.material = key;
    btn.innerHTML = `<canvas class="ball"></canvas><span class="mlabel">${mat.label}</span>`;
    btn.addEventListener('click', () => {
      const target = matTarget();
      if (!target) return;
      target.material = key;
      target.matParams = null; // switching material starts from its preset
      if (key === 'vanta') {
        // Vanta only reads as a void over pure black paint — any albedo
        // above #000 still catches diffuse light in the sim
        if (selectedId === 'base') {
          doc.baseColor = '#000000';
          $('basecoat-color').value = '#000000';
        } else {
          const sel = selectedLayer();
          if (sel && typeof sel.color === 'string') {
            sel.color = '#000000';
            if (sel.type === 'text') regenerateText(sel);
          }
        }
        syncInspector();
        status('Vanta applied — paint forced to black. Deepest black the sim can render.', 'ok');
      }
      rebuildLayerList();
      syncMaterialGrid();
      markDirty();
    });
    grid.appendChild(btn);
  }
}

// inspector inputs
$('ins-name').addEventListener('input', () => {
  const sel = selectedLayer(); if (!sel) return;
  sel.name = $('ins-name').value;
  rebuildLayerList();
  scheduleAutosave();
});
$('ins-opacity').addEventListener('input', () => {
  const sel = selectedLayer(); if (!sel) return;
  sel.opacity = $('ins-opacity').value / 100;
  $('ins-opacity-val').textContent = $('ins-opacity').value + '%';
  markDirty();
});
for (const [id, prop] of [['ins-x', 'x'], ['ins-y', 'y'], ['ins-scale', 'scale'], ['ins-scy', 'scaleY'], ['ins-rot', 'rotation'], ['ins-skx', 'skewX'], ['ins-sky', 'skewY']]) {
  $(id).addEventListener('input', () => {
    const sel = selectedLayer(); if (!sel) return;
    const v = parseFloat($(id).value);
    if (!Number.isFinite(v)) return;
    if (prop === 'scale') sel[prop] = Math.max(0.01, v);
    else if (prop === 'scaleY') {
      sel.scaleY = Math.max(0.01, v);
      // typing the X value back in relinks the axes (uniform again)
      if (Math.abs(sel.scaleY - sel.scale) < 0.0005) sel.scaleY = null;
    }
    else if (prop === 'skewX' || prop === 'skewY') sel[prop] = Math.max(-80, Math.min(80, v));
    else sel[prop] = v;
    markDirty();
  });
}
$('ins-spec-only').addEventListener('change', () => {
  const sel = selectedLayer(); if (!sel) return;
  sel.specOnly = $('ins-spec-only').checked;
  if (sel.specOnly && sel.paintOnly) { sel.paintOnly = false; $('ins-paint-only').checked = false; }
  markDirty();
});
$('ins-paint-only').addEventListener('change', () => {
  const sel = selectedLayer(); if (!sel) return;
  sel.paintOnly = $('ins-paint-only').checked;
  // the two flags are opposites — both at once would delete the layer
  if (sel.paintOnly && sel.specOnly) { sel.specOnly = false; $('ins-spec-only').checked = false; }
  markDirty();
  if (sel.paintOnly) status('Paint only — this layer now colors the livery without touching the finish beneath it.', 'ok');
});
$('ins-blend').addEventListener('change', () => {
  const sel = selectedLayer(); if (!sel) return;
  sel.blend = $('ins-blend').value;
  markDirty();
});
$('ins-flip-h').addEventListener('click', () => { const s = selectedLayer(); if (s) { s.flipH = !s.flipH; markDirty(); requestRender(); } });
$('ins-flip-v').addEventListener('click', () => { const s = selectedLayer(); if (s) { s.flipV = !s.flipV; markDirty(); requestRender(); } });

// build the mirrored twin of one layer — { copy, dst } on success, { error } if
// the layer doesn't sit in a region that has a mirror partner
function mirrorLayerCopy(sel) {
  if (!doc.regionMap) return { error: 'No region map loaded.' };
  const cx = isRegionLayer(sel) ? sel.rx + sel.rw / 2 : sel.x;
  const cy = isRegionLayer(sel) ? sel.ry + sel.rh / 2 : sel.y;
  const src = regionAt(doc.regionMap, cx, cy);
  if (!src) return { error: `"${sel.name}" is not inside a mapped region.` };
  if (!src.mirror) return { error: `"${src.name}" has no mirror partner in the map.` };
  const dst = regionById(doc.regionMap, src.mirror);
  if (!dst) return { error: `Mirror partner "${src.mirror}" is missing from the map.` };
  // how the partner panel relates: a left/right or top/bottom reflection
  // (flip / flipV), the same panel turned 180° (rot180), or a plain copy
  const kind = mirrorKindOf(src);
  const reflect = kind === 'flip' || kind === 'flipV';
  const copy = {
    ...sel,
    id: 'L' + Math.random().toString(36).slice(2),
    name: sel.name + ' (mirrored)',
    locked: false,
    groupId: null, // mirrorSelected re-groups whole groups onto a fresh group
    matParams: sel.matParams ? { ...sel.matParams } : null,
    lumSpec: sel.lumSpec ? { ...sel.lumSpec } : null,
    // deep-clone, or the mirror and its source share one outline
    corners: Array.isArray(sel.corners) ? sel.corners.map(q => ({ x: q.x, y: q.y })) : null,
    lassoPts: Array.isArray(sel.lassoPts) ? sel.lassoPts.map(q => ({ x: q.x, y: q.y })) : null,
    cornerPan: sel.cornerPan ? { ...sel.cornerPan } : null,
    fx: sel.fx ? { ...sel.fx } : null,
    flipH: kind === 'flip' ? !sel.flipH : !!sel.flipH,
    flipV: kind === 'flipV' ? !sel.flipV : !!sel.flipV,
    // a true mirror image reflects the whole transform, not just the raster;
    // a 180° twin just turns it
    rotation: reflect ? -(sel.rotation || 0) : kind === 'rot180' ? ((sel.rotation || 0) + 180) % 360 : (sel.rotation || 0),
    skewX: reflect ? -(sel.skewX || 0) : (sel.skewX || 0),
    skewY: reflect ? -(sel.skewY || 0) : (sel.skewY || 0),
  };
  if (copy.corners) {
    // A pinned layer lives entirely in its corners, so map those. Re-ordering
    // afterwards keeps TL/TR/BR/BL meaningful (and the winding consistent),
    // or the mirrored quad comes out inside-out.
    const m = copy.corners.map(q => {
      const r = mirrorPointKind(src, dst, q.x, q.y, kind);
      return { x: r.x, y: r.y };
    });
    copy.corners = kind === 'flip' ? [m[1], m[0], m[3], m[2]]
      : kind === 'flipV' ? [m[3], m[2], m[1], m[0]]
      : kind === 'rot180' ? [m[2], m[3], m[0], m[1]]
      : m;
    if (Array.isArray(copy.lassoPts)) {
      copy.lassoPts = copy.lassoPts.map(q => {
        const r = mirrorPointKind(src, dst, q.x, q.y, kind);
        return { x: r.x, y: r.y };
      });
    }
  } else if (isRegionLayer(sel)) {
    // mirror both corners of the region rect, then normalize
    const p1 = mirrorPointKind(src, dst, sel.rx, sel.ry, kind);
    const p2 = mirrorPointKind(src, dst, sel.rx + sel.rw, sel.ry + sel.rh, kind);
    copy.rx = Math.round(Math.min(p1.x, p2.x));
    copy.ry = Math.round(Math.min(p1.y, p2.y));
    copy.rw = Math.max(1, Math.round(Math.abs(p2.x - p1.x)));
    copy.rh = Math.max(1, Math.round(Math.abs(p2.y - p1.y)));
  } else {
    const placed = mirrorLayerPlacement(doc.regionMap, sel);
    copy.x = placed.x;
    copy.y = placed.y;
  }
  return { copy, dst };
}

// mirror-clone every selected layer onto its region's partner panel, then
// select the new copies so they can be nudged/styled as a group
function mirrorSelected() {
  const targets = selectedLayers();
  // these two used to return silently, which read as "the button is broken"
  if (!targets.length) {
    status('Select a layer first, then Mirror Clone drops a flipped copy on the partner panel.', 'warn');
    return;
  }
  if (!doc.regionMap) {
    status('Mirror Clone needs a region map — it has to know which panel mirrors which. Template panel → "Community Library", or switch on Annotate and drag rectangles over the panels yourself.', 'err');
    return;
  }
  const made = [];
  const skipped = [];
  const remap = new Map(); // original groupId → the mirrored copies' group
  let lastName = '', lastDst = null;
  for (const l of targets) {
    const res = mirrorLayerCopy(l);
    if (res.error) { skipped.push(res.error); continue; }
    // mirroring a group yields a group, so the copy moves as one unit too
    if (l.groupId) {
      if (!remap.has(l.groupId)) {
        const src = groupById(l.groupId);
        const gid = 'G' + Math.random().toString(36).slice(2);
        (doc.groups || (doc.groups = [])).push({ id: gid, name: `${src ? src.name : 'Group'} (mirrored)`, collapsed: false });
        remap.set(l.groupId, gid);
      }
      res.copy.groupId = remap.get(l.groupId);
    }
    doc.layers.push(res.copy);
    made.push(res.copy.id);
    lastName = l.name;
    lastDst = res.dst;
  }
  pruneGroups();
  if (!made.length) { status(skipped[0] || 'Nothing to mirror.', 'err'); return; }
  selectedIds.clear();
  made.forEach(id => selectedIds.add(id));
  selectedId = made[made.length - 1];
  rebuildLayerList();
  syncInspector();
  markDirty();
  const what = made.length > 1
    ? `${made.length} layers mirrored`
    : `Mirrored "${lastName}" onto ${lastDst.name}`;
  status(skipped.length ? `${what} — ${skipped.length} skipped: ${skipped[0]}` : `${what}.`,
    skipped.length ? 'warn' : 'ok');
}

$('ins-mirror').addEventListener('click', mirrorSelected);
$('ins-group').addEventListener('click', groupSelected);
$('ins-ungroup').addEventListener('click', ungroupSelected);
$('ins-delete').addEventListener('click', deleteSelected);
$('ins-duplicate').addEventListener('click', duplicateSelected);

$('ins-base-color').addEventListener('input', () => setBaseColor($('ins-base-color').value));

$('ins-base-hex').addEventListener('input', () => {
  const raw = $('ins-base-hex').value.trim().replace(/^#?/, '#');
  const valid = /^#[0-9a-fA-F]{6}$/.test(raw);
  $('ins-base-hex').classList.toggle('invalid', !valid);
  if (valid) setBaseColor(raw);
});
$('ins-base-hex').addEventListener('blur', () => syncBaseColorFields());
$('ins-base-hex').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('ins-base-hex').blur();
});

for (const [id, idx] of [['ins-base-r', 0], ['ins-base-g', 1], ['ins-base-b', 2]]) {
  $(id).addEventListener('input', () => {
    const v = parseInt($(id).value, 10);
    if (!Number.isFinite(v)) return;
    const c = Math.max(0, Math.min(255, v));
    const rgb = [
      parseInt(doc.baseColor.slice(1, 3), 16),
      parseInt(doc.baseColor.slice(3, 5), 16),
      parseInt(doc.baseColor.slice(5, 7), 16),
    ];
    rgb[idx] = c;
    setBaseColor('#' + rgb.map(n => n.toString(16).padStart(2, '0')).join(''));
  });
  $(id).addEventListener('blur', () => syncBaseColorFields());
}

// base coat row
$('basecoat-row').addEventListener('click', () => selectLayer('base'));
$('basecoat-color').addEventListener('click', (e) => e.stopPropagation());
$('basecoat-color').addEventListener('input', () => setBaseColor($('basecoat-color').value));

// ---------- template ----------

$('btn-load-template').addEventListener('click', () => $('file-template').click());
$('file-template').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    let src;
    let intel = null;
    if (/\.psd$/i.test(file.name)) {
      status('Reading PSD — extracting wireframe…');
      const res = await psdToTemplate(await file.arrayBuffer());
      src = res.src;
      intel = res;
      status(res.usedWireframe
        ? 'Wireframe extracted from PSD.'
        : 'PSD loaded (no wireframe layers found — using flattened composite).', 'ok');
    } else {
      src = await fileToDataURL(file);
      status('Template loaded — shown as a multiply overlay.', 'ok');
    }
    doc.template = { img: await loadImage(src), src };
    $('btn-clear-template').hidden = false;
    $('template-opacity-row').hidden = false;
    $('template-style-row').hidden = false;
    syncTemplateStyle();
    if (intel) applyTemplateIntel(intel, file.name.replace(/\.[^.]+$/, ''));
    $('template-unpaintable-row').hidden = !doc.paintMask;
    markDirty();
    // car patterns — after the zones status so "+ Car pattern is ready" is what the user sees
    if (intel) await applyCarPatterns(intel.patterns, file.name.replace(/\.[^.]+$/, ''), !!(intel.zones && intel.zones.length));
  } catch (err) {
    status('Could not load template: ' + (err.message || 'unknown error'), 'err');
  }
});
$('btn-clear-template').addEventListener('click', () => {
  doc.template = null;
  doc.paintMask = null; // the mask belongs to the template
  $('btn-clear-template').hidden = true;
  $('template-opacity-row').hidden = true;
  $('template-style-row').hidden = true;
  $('template-unpaintable-row').hidden = true;
  rebuildLayerList(); // bleed badges go with it
  syncInspector();
  markDirty();
});
$('template-unpaintable').addEventListener('change', () => {
  doc.showUnpaintable = $('template-unpaintable').checked;
  scheduleAutosave();
  requestRender();
});

// What the kit knows, applied to the doc: sponsor/number zones become
// regions (twins paired, orientation inferred from the stock decals), the
// Mask layer becomes the paint mask behind the bleed check.
function applyTemplateIntel({ zones, paintMask, decals }, carName) {
  doc.paintMask = paintMask || null;
  bleedMask = { mask: null, img: null };
  for (const l of doc.layers) l._bleed = null;
  if (!zones || !zones.length) {
    if (doc.paintMask) status('Template loaded with its paint mask — the layer list flags artwork that lands off-paint.', 'ok');
    return;
  }
  if (!doc.regionMap) doc.regionMap = createRegionMap(carName || 'template car');
  // a reload replaces the previous template zones; hand-drawn regions stay
  const kept = doc.regionMap.regions.filter(r => !r.kind);
  for (const r of kept) {
    if (r.mirror && !kept.some(o => o.id === r.mirror)) { delete r.mirror; delete r.mirrorKind; }
  }
  // a map that was nothing but the previous kit's zones takes the new kit's name
  if (!kept.length && carName) doc.regionMap.car = carName;
  doc.regionMap.regions = kept;
  const { regions, axis } = zonesToRegions(zones, doc.regionMap);
  let oriented = 0;
  if (decals) {
    try {
      const img = decals.getContext('2d').getImageData(0, 0, decals.width, decals.height);
      oriented = applyOrientation(regions, inferDecalPairs(img, { axis }), axis);
    } catch { /* orientation stays at the geometric default */ }
  }
  doc.regionMap.regions.push(...regions);
  const nS = regions.filter(r => r.kind === 'sponsor').length, nN = regions.filter(r => r.kind === 'number').length;
  const pairs = regions.filter(r => r.mirror).length / 2;
  syncRegionUI();
  if (!regionsView) setRegionsView(true);
  status(`Template zones mapped: ${nS} sponsor, ${nN} number (${pairs} twin pairs${oriented ? `, ${oriented} oriented from the kit's decals` : ''}). Drop a logo near one and press Fit to zone.`, 'ok');
}

function syncTemplateStyle() {
  document.querySelectorAll('.tpl-color').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tcolor === doc.templateColor);
  });
  $('template-bold').checked = doc.templateBold;
}
document.querySelectorAll('.tpl-color').forEach(btn => {
  btn.addEventListener('click', () => {
    doc.templateColor = btn.dataset.tcolor;
    syncTemplateStyle();
    markDirty();
  });
});
$('template-bold').addEventListener('change', () => {
  doc.templateBold = $('template-bold').checked;
  markDirty();
});
$('template-opacity').addEventListener('input', () => {
  doc.templateOpacity = $('template-opacity').value / 100;
  $('template-opacity-val').textContent = $('template-opacity').value + '%';
  markDirty();
});

// ---------- region map ----------

function syncRegionUI() {
  const map = doc.regionMap;
  $('btn-clear-regions').hidden = !map;
  $('region-map-info').hidden = !map;
  if (map) {
    $('region-map-name').textContent = `${map.car} — ${map.regions.length} region${map.regions.length === 1 ? '' : 's'}`;
  }
  $('btn-regions-view').disabled = !map;
  if (!map && regionsView) setRegionsView(false);
  syncRegionEditRow();
  syncInspector(); // Mirror button availability
}

// per-region override: how a region reads (rot) and whether its twin is a
// mirror image or a 180° turn — the PSD inference only sets defaults
function syncRegionEditRow() {
  const map = doc.regionMap;
  const row = $('region-edit-row');
  row.hidden = !map || !map.regions.length;
  if (row.hidden) return;
  const pick = $('region-pick');
  const prev = pick.value;
  pick.innerHTML = '';
  for (const r of map.regions) {
    const o = document.createElement('option');
    o.value = r.id;
    o.textContent = r.name + (r.mirror ? ' ⇄' : '');
    pick.appendChild(o);
  }
  if (map.regions.some(r => r.id === prev)) pick.value = prev;
  const r = regionById(map, pick.value);
  $('region-rot').value = String(r && r.rot ? r.rot : 0);
  $('region-mirrored-wrap').hidden = !(r && r.mirror);
  $('region-mirrored').checked = !!(r && r.mirror && mirrorKindOf(r) !== 'rot180');
}
$('region-pick').addEventListener('change', syncRegionEditRow);
$('region-rot').addEventListener('change', () => {
  const r = doc.regionMap && regionById(doc.regionMap, $('region-pick').value);
  if (!r) return;
  const rot = parseInt($('region-rot').value, 10) || 0;
  if (rot) r.rot = rot; else delete r.rot;
  scheduleAutosave();
  requestRender();
  status(`${r.name} now reads ${rot ? `rotated ${rot}°` : 'upright'} — Fit to zone applies it.`, 'ok');
});
$('region-mirrored').addEventListener('change', () => {
  const map = doc.regionMap;
  const r = map && regionById(map, $('region-pick').value);
  const m = r && r.mirror ? regionById(map, r.mirror) : null;
  if (!r || !m) return;
  let kind;
  if ($('region-mirrored').checked) {
    // a reflection: top/bottom when the twins share a column, else left/right
    kind = Math.abs(r.x - m.x) <= 6 && Math.abs(r.w - m.w) <= 6 ? 'flipV' : 'flip';
  } else {
    kind = 'rot180';
  }
  r.mirrorKind = m.mirrorKind = kind;
  scheduleAutosave();
  requestRender();
  status(kind === 'rot180'
    ? `${r.name} ⇄ ${m.name}: twins turned 180° — Mirror Clone rotates the copy.`
    : `${r.name} ⇄ ${m.name}: mirror-image twins — Mirror Clone flips the copy.`, 'ok');
});

// shared by the file loader and the Community Library — validates,
// applies to the doc, and syncs everything that watches the region map
function applyRegionMap(data) {
  doc.regionMap = parseRegionMap(data);
  syncRegionUI();
  scheduleAutosave();
  requestRender();
  return doc.regionMap;
}

$('btn-load-regions').addEventListener('click', () => $('file-regions').click());
$('file-regions').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const map = applyRegionMap(JSON.parse(await file.text()));
    status(`Region map loaded: ${map.car} (${map.regions.length} regions) — hover the sheet for panel names.`, 'ok');
  } catch (err) {
    status('Could not load region map: ' + (err.message || 'invalid JSON'), 'err');
  }
});

import {wireCommunity} from './community.js';

wireCommunity($,{
  download:downloadBlob,
  open({kind,car,data},library){
    if(doc.target!=='car'){
      $('cm-status').textContent='Switch the paint target to Car before using this entry.';
      return;
    }
    if(kind==='recipe'){
      if(!matchesArt(doc.layers,sections) || doc.layers.some(l=>l.visible && l.name==='Seam repair · P217')){
        $('cm-status').textContent='Open a P217 Illustrated project with all four original pairs and hide any previous repair. You can still download this recipe.';
        return;
      }
      library.close();
      openRepair(data);
    } else if(kind==='calibration'){
      library.close();
      openCalibration(data);
    } else {
      if(doc.regionMap && !confirm('Replace the current panel map with '+car+'? Undo restores your map.'))return;
      captureHistory();
      applyRegionMap(data);
      setRegionsView(true);
      captureHistory();
      library.close();
      status('Loaded '+car+' panel map.','ok');
    }
  }
});

$('btn-clear-regions').addEventListener('click', () => {
  doc.regionMap = null;
  syncRegionUI();
  scheduleAutosave();
  requestRender();
  status('Region map removed.');
});

$('btn-export-regions').addEventListener('click', () => {
  if (!doc.regionMap) return;
  const blob = new Blob([JSON.stringify(doc.regionMap, null, 2)], { type: 'application/json' });
  const name = doc.regionMap.car.trim().replace(/[^\w\- ]+/g, '').replace(/\s+/g, '-').toLowerCase() || 'car';
  downloadBlob(blob, name + '.regions.json');
  status('Region map exported.', 'ok');
});

function setRegionsView(on) {
  regionsView = on;
  $('btn-regions-view').classList.toggle('active', on);
  requestRender();
}
$('btn-regions-view').addEventListener('click', () => setRegionsView(!regionsView));

function setAnnotateMode(on) {
  annotateMode = on;
  if (on && wandMode) setWandMode(false); // the two modes never coexist
  $('btn-annotate').classList.toggle('active', on);
  viewport.classList.toggle('wand', on || wandMode);
  if (on) {
    setRegionsView(true);
    status('Annotate: drag a rectangle over a panel, then name it. Esc to exit.');
  } else {
    if (!doc.regionMap && regionsView) setRegionsView(false); // nothing to overlay
    requestRender();
  }
}
$('btn-annotate').addEventListener('click', () => setAnnotateMode(!annotateMode));

// drag released in annotate mode → one small form (name + mirror partner,
// plus car name for a brand-new map) and the region joins the doc's map
async function finishAnnotate(d) {
  const cl = (v) => Math.max(0, Math.min(SIZE, v));
  const x1 = cl(Math.min(d.startP.x, d.curP.x)), y1 = cl(Math.min(d.startP.y, d.curP.y));
  const x2 = cl(Math.max(d.startP.x, d.curP.x)), y2 = cl(Math.max(d.startP.y, d.curP.y));
  const w = Math.round(x2 - x1), h = Math.round(y2 - y1);
  if (w < 24 || h < 24) { requestRender(); status('Region too small — drag a rectangle at least 24px on each side.', 'err'); return; }
  const fields = [];
  if (!doc.regionMap) {
    fields.push({ key: 'car', label: 'Car name', placeholder: 'e.g. Mazda MX-5 Cup' });
  }
  fields.push({ key: 'name', label: 'Region name', placeholder: 'e.g. Hood, Left Door' });
  fields.push({
    key: 'mirror', label: 'Mirrors', type: 'select',
    options: [
      { value: '', label: '(no mirror partner)' },
      ...(doc.regionMap ? doc.regionMap.regions.map(r => ({ value: r.id, label: r.name })) : []),
    ],
  });
  const ans = await askDialog({ title: 'New region', fields, okLabel: 'Add region' });
  if (!ans || !ans.name || !ans.name.trim()) { requestRender(); return; }
  if (!doc.regionMap) {
    if (!ans.car || !ans.car.trim()) { requestRender(); status('A car name is needed to start a region map.', 'err'); return; }
    doc.regionMap = createRegionMap(ans.car.trim());
  }
  const map = doc.regionMap;
  const region = { id: uniqueRegionId(ans.name.trim(), map), name: ans.name.trim(), x: Math.round(x1), y: Math.round(y1), w, h };
  let mirrorNote = '';
  if (ans.mirror) {
    const other = regionById(map, ans.mirror);
    if (other) { region.mirror = other.id; other.mirror = region.id; mirrorNote = ` ⇄ ${other.id}`; }
  }
  map.regions.push(region);
  syncRegionUI();
  scheduleAutosave();
  requestRender();
  status(`Region "${region.name}" added as ${region.id}${mirrorNote}.`, 'ok');
}

// ---------- add image ----------

$('btn-add-image').addEventListener('click', () => $('file-image').click());
$('file-image').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) await addImageLayerFromFile(file);
});
$('btn-add-fill').addEventListener('click', () => {
  const layer = createFillLayer();
  doc.layers.push(layer);
  selectLayer(layer.id);
  markDirty();
  status('Fill added — drag its corners to size it, then pick a material.', 'ok');
});

$('ins-fill-color').addEventListener('input', () => {
  const sel = selectedLayer();
  if (!sel || sel.type !== 'fill') return;
  sel.color = $('ins-fill-color').value;
  rebuildLayerList();
  syncMaterialGrid(); // shader balls re-shade with the new albedo
  markDirty();
});

$('ins-fill-color2').addEventListener('input', () => {
  const sel = selectedLayer();
  if (!sel || sel.type !== 'fill') return;
  sel.color2 = $('ins-fill-color2').value;
  rebuildLayerList();
  markDirty();
});

$('ins-fill-shape').addEventListener('change', () => {
  const sel = selectedLayer();
  if (!sel || sel.type !== 'fill') return;
  sel.shape = $('ins-fill-shape').value;
  rebuildLayerList();
  markDirty();
});

$('ins-fill-type').addEventListener('change', () => {
  const sel = selectedLayer();
  if (!sel || sel.type !== 'fill') return;
  sel.fillType = $('ins-fill-type').value;
  syncInspector(); // show/hide color2 + angle for the new type
  rebuildLayerList();
  markDirty();
});

$('ins-fill-angle').addEventListener('input', () => {
  const sel = selectedLayer();
  if (!sel || sel.type !== 'fill') return;
  const v = parseInt($('ins-fill-angle').value, 10);
  if (!Number.isFinite(v)) return;
  sel.gradAngle = Math.max(0, Math.min(360, v));
  rebuildLayerList();
  markDirty();
});
$('ins-fill-angle').addEventListener('blur', () => syncInspector());

// three-stop gradient controls
$('ins-fill-mid').addEventListener('change', () => {
  const sel = selectedLayer();
  if (!sel || sel.type !== 'fill') return;
  sel.colorMid = $('ins-fill-mid').checked ? $('ins-fill-colormid').value : null;
  if (sel.midPos == null) sel.midPos = 0.5;
  syncInspector();
  rebuildLayerList();
  markDirty();
});
$('ins-fill-colormid').addEventListener('input', () => {
  const sel = selectedLayer();
  if (!sel || sel.type !== 'fill' || !sel.colorMid) return;
  sel.colorMid = $('ins-fill-colormid').value;
  rebuildLayerList();
  markDirty();
});
$('ins-fill-midpos').addEventListener('input', () => {
  const sel = selectedLayer();
  if (!sel || sel.type !== 'fill' || !sel.colorMid) return;
  sel.midPos = parseInt($('ins-fill-midpos').value, 10) / 100;
  rebuildLayerList();
  markDirty();
});

// ---------- layer effects ----------

// merge a patch into the layer's fx (creating it with defaults on first use);
// an all-zero fx collapses back to null so untouched layers stay lean
function setFx(patch) {
  const sel = selectedLayer();
  if (!sel || !['image', 'text', 'fill', 'pattern'].includes(sel.type)) return;
  sel.fx = {
    strokeW: 0, strokeColor: '#000000',
    shadow: 0, shadowDX: 8, shadowDY: 8, shadowColor: '#000000',
    glow: 0, glowColor: '#ffffff',
    neon: 0, neonColor: '#39ff14',
    fade: 0, fadeAngle: 0, fadeCell: 14, fadeStyle: 'dots', fadeSeed: null, glitchSplit: 4,
    ...(sel.fx || {}), ...patch,
  };
  if (!sel.fx.strokeW && !sel.fx.shadow && !sel.fx.glow && !sel.fx.neon && !sel.fx.fade) sel.fx = null;
  syncInspector();
  markDirty();
}
$('ins-fx-stroke').addEventListener('input', () => setFx({ strokeW: parseInt($('ins-fx-stroke').value, 10) || 0 }));
$('ins-fx-stroke-color').addEventListener('input', () => setFx({ strokeColor: $('ins-fx-stroke-color').value }));
$('ins-fx-shadow').addEventListener('input', () => setFx({ shadow: parseInt($('ins-fx-shadow').value, 10) || 0 }));
$('ins-fx-shadow-color').addEventListener('input', () => setFx({ shadowColor: $('ins-fx-shadow-color').value }));
$('ins-fx-glow').addEventListener('input', () => setFx({ glow: parseInt($('ins-fx-glow').value, 10) || 0 }));
$('ins-fx-glow-color').addEventListener('input', () => setFx({ glowColor: $('ins-fx-glow-color').value }));
$('ins-fx-neon').addEventListener('input', () => setFx({ neon: parseInt($('ins-fx-neon').value, 10) || 0 }));
$('ins-fx-neon-color').addEventListener('input', () => setFx({ neonColor: $('ins-fx-neon-color').value }));
$('ins-fade-amt').addEventListener('input', () => setFx({ fade: parseInt($('ins-fade-amt').value, 10) || 0 }));
$('ins-fade-angle').addEventListener('input', () => setFx({ fadeAngle: parseInt($('ins-fade-angle').value, 10) || 0 }));
// one-click direction: templates lay cars out nose-left or nose-right, so the
// side the dots run toward is the first thing to get right
for (const b of document.querySelectorAll('.fade-dir-btn')) {
  b.addEventListener('click', () => setFx({ fadeAngle: parseInt(b.dataset.angle, 10) || 0 }));
}
$('ins-fade-flip').addEventListener('click', () => {
  const sel = selectedLayer(); if (!sel) return;
  setFx({ fadeAngle: (((sel.fx?.fadeAngle || 0) + 180) % 360) });
});
$('ins-fade-cell').addEventListener('input', () => setFx({ fadeCell: parseInt($('ins-fade-cell').value, 10) || 14 }));
$('ins-fade-style').addEventListener('change', () => setFx({ fadeStyle: $('ins-fade-style').value }));
// rip / glitch are seeded: the dice rolls a fresh pattern, saved with the project
$('ins-fade-reseed').addEventListener('click', () => setFx({ fadeSeed: Math.floor(Math.random() * 0x7fffffff) }));
$('ins-fade-split').addEventListener('input', () => setFx({ glitchSplit: parseInt($('ins-fade-split').value, 10) || 0 }));
for (const [id, key] of [['ins-fx-sdx', 'shadowDX'], ['ins-fx-sdy', 'shadowDY']]) {
  $(id).addEventListener('input', () => {
    const v = parseInt($(id).value, 10);
    if (Number.isFinite(v)) setFx({ [key]: Math.max(-60, Math.min(60, v)) });
  });
}

$('btn-add-text').addEventListener('click', () => {
  const layer = createTextLayer();
  doc.layers.push(layer);
  selectLayer(layer.id);
  markDirty();
  status('Text added — edit it in the inspector.', 'ok');
});

function setTextProp(prop, value) {
  const sel = selectedLayer();
  if (!sel || sel.type !== 'text') return;
  sel[prop] = value;
  regenerateText(sel);
  rebuildLayerList();
  syncMaterialGrid(); // shader balls re-shade with the new raster
  markDirty();
}

// ---------- fonts ----------

// Google fonts load on demand — one stylesheet injection per family, cached
const googleFontLoads = new Map();
function loadGoogleFont(family) {
  if (googleFontLoads.has(family)) return googleFontLoads.get(family);
  const p = (async () => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = 'https://fonts.googleapis.com/css2?family=' + family.replace(/ /g, '+') + '&display=swap';
    await new Promise((resolve, reject) => {
      link.onload = resolve;
      link.onerror = () => reject(new Error('stylesheet unreachable'));
      document.head.appendChild(link);
    });
    await document.fonts.load(`160px "${family}"`);
    if (!document.fonts.check(`160px "${family}"`)) throw new Error('font not available');
  })();
  googleFontLoads.set(family, p);
  p.catch(() => googleFontLoads.delete(family)); // failed (offline?) — allow a later retry
  return p;
}

// re-rasterize every text layer using a family once it becomes available
function regenerateFontUsers(family) {
  let touched = false;
  for (const l of doc.layers) {
    if (l.type === 'text' && l.font === family) { regenerateText(l); touched = true; }
  }
  if (touched) { rebuildLayerList(); syncMaterialGrid(); markDirty(); }
}

function requestGoogleFont(family) {
  loadGoogleFont(family)
    .then(() => regenerateFontUsers(family))
    .catch(() => status(`Couldn't load Google font "${family}" — using a fallback face.`, 'err'));
}

// non-blocking: kick off loads for any Google fonts the doc's text layers use
function ensureDocFonts() {
  const families = new Set(doc.layers.filter(l => l.type === 'text').map(l => l.font));
  for (const family of families) {
    if (GOOGLE_FONTS.includes(family)) requestGoogleFont(family);
  }
}

// the Custom optgroup mirrors doc.customFonts; System/Google options are static
function rebuildFontSelect() {
  const group = $('font-group-custom');
  group.innerHTML = '';
  for (const f of (doc.customFonts || [])) {
    const opt = document.createElement('option');
    opt.textContent = f.name;
    group.appendChild(opt);
  }
  const sel = selectedLayer();
  if (sel && sel.type === 'text') $('ins-text-font').value = sel.font;
}

function bufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

$('btn-upload-font').addEventListener('click', () => $('file-font').click());
$('file-font').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  if (file.size > 4 * 1024 * 1024) { status('Font file too large — 4 MB max.', 'err'); return; }
  const name = file.name.replace(/\.[^.]+$/, '').replace(/[^\w \-]+/g, ' ').trim() || 'custom font';
  try {
    const data = bufferToBase64(await file.arrayBuffer());
    await registerCustomFont(name, data);
    doc.customFonts = (doc.customFonts || []).filter(f => f.name !== name); // re-upload replaces
    doc.customFonts.push({ name, data });
    rebuildFontSelect();
    const sel = selectedLayer();
    if (sel && sel.type === 'text') setTextProp('font', name);
    else scheduleAutosave();
    status(`Font "${name}" added — saved with the project.`, 'ok');
  } catch {
    status('That file is not a usable font.', 'err');
  }
});

$('ins-text').addEventListener('input', () => setTextProp('text', $('ins-text').value));
$('ins-text-font').addEventListener('change', () => {
  const family = $('ins-text-font').value;
  setTextProp('font', family);
  if (GOOGLE_FONTS.includes(family)) requestGoogleFont(family);
});
$('ins-text-color').addEventListener('input', () => setTextProp('textColor', $('ins-text-color').value));
$('ins-text-outline-color').addEventListener('input', () => setTextProp('outlineColor', $('ins-text-outline-color').value));
$('ins-text-italic').addEventListener('change', () => setTextProp('italic', $('ins-text-italic').checked));
$('ins-text-curve').addEventListener('input', () => {
  const v = parseInt($('ins-text-curve').value, 10) || 0;
  $('ins-text-curve-val').textContent = v + '°';
  setTextProp('curve', Math.max(-180, Math.min(180, v)));
});
for (const [id, prop, min, max] of [
  ['ins-text-size', 'fontSize', 40, 400],
  ['ins-text-outline-w', 'outlineWidth', 0, 30],
  ['ins-text-spacing', 'letterSpacing', 0, 40],
]) {
  $(id).addEventListener('input', () => {
    const v = parseInt($(id).value, 10);
    if (!Number.isFinite(v)) return;
    setTextProp(prop, Math.max(min, Math.min(max, v)));
  });
  $(id).addEventListener('blur', () => syncInspector());
}

// ---------- graphics library ----------

const libraryModal = $('library-modal');

function buildLibraryGrid() {
  const grid = $('library-grid');
  for (const item of LIBRARY) {
    const btn = document.createElement('button');
    btn.className = 'library-item';
    btn.title = `Insert "${item.name}" as an image layer`;
    btn.innerHTML = item.svg + `<span class="library-name">${item.name}</span>`;
    btn.addEventListener('click', () => addLibraryItem(item));
    grid.appendChild(btn);
  }
}

function openLibrary() {
  if (!$('library-grid').childElementCount) buildLibraryGrid();
  libraryModal.hidden = false;
}

function closeLibrary() {
  libraryModal.hidden = true;
}

async function addLibraryItem(item) {
  closeLibrary();
  try {
    const src = await libraryItemToLayerSource(item);
    const img = await loadImage(src);
    const layer = createImageLayer(img, src, item.name);
    doc.layers.push(layer);
    selectLayer(layer.id);
    markDirty();
    status(`Added "${item.name}" — recolor it with the material Tint.`, 'ok');
  } catch {
    status('Could not add that graphic.', 'err');
  }
}

$('btn-add-library').addEventListener('click', openLibrary);
$('library-close').addEventListener('click', closeLibrary);
libraryModal.addEventListener('click', (e) => {
  if (e.target === libraryModal) closeLibrary(); // backdrop click
});

$('btn-add-pattern').addEventListener('click', () => $('file-pattern').click());
$('file-pattern').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) await addImageLayerFromFile(file, true);
});

// ---------- built-in texture library ----------

const textureModal = $('texture-modal');

function buildTextureGrid() {
  const grid = $('texture-grid');
  for (const cat of TEX_CATS) {
    const items = TEXTURES.filter((t) => t.cat === cat);
    if (!items.length) continue;
    const head = document.createElement('div');
    head.className = 'tex-cat';
    head.textContent = cat;
    grid.appendChild(head);
    for (const t of items) {
      const btn = document.createElement('button');
      btn.className = 'library-item texture-item';
      btn.title = `Insert "${t.name}" as a tiling pattern layer`;
      btn.innerHTML = `<img src="${texThumb(t)}" alt="${t.name}" loading="lazy">` +
        `<span class="library-name">${t.name}</span>`;
      btn.addEventListener('click', () => addTextureItem(t));
      grid.appendChild(btn);
    }
  }
}

function openTextures() {
  if (!$('texture-grid').childElementCount) buildTextureGrid();
  textureModal.hidden = false;
}
function closeTextures() { textureModal.hidden = true; }

async function addTextureItem(t) {
  closeTextures();
  try {
    const src = texFull(t);
    const img = await loadImage(src);
    const layer = createPatternLayer(img, src, t.name);
    doc.layers.push(layer);
    selectLayer(layer.id);
    markDirty();
    status(`Added tiling texture "${t.name}" — resize the coverage region with the corner handles.`, 'ok');
  } catch {
    status('Could not load that texture.', 'err');
  }
}

$('btn-add-texture').addEventListener('click', openTextures);
$('texture-close').addEventListener('click', closeTextures);
textureModal.addEventListener('click', (e) => {
  if (e.target === textureModal) closeTextures();
});

// ---------- car patterns ----------
// Every official template PSD hides a "Car Patterns" group: iRacing's own
// designs for that exact car, colour-keyed red/green/blue = slot 1/2/3. On
// PSD load they become a catalogue in IndexedDB under the car slug (blobs,
// not data URLs); the project only remembers `doc.patternCar`. The picker
// recolours thumbnails live and inserts a `carpattern` layer at the bottom
// of the stack — a panel-correct base livery with zero tracing.

const carPatternModal = $('carpattern-modal');
let cpCache = { slug: null, catalog: null };   // last catalogue fetched from IndexedDB
let cpTarget = null;                             // layer being re-patterned via "Change pattern…", else null
let cpStyle = 'all';
let cpRecolorQueued = false;

async function applyCarPatterns(entries, carName, hadZones) {
  if (!entries || !entries.length) {
    doc.patternCar = null;
    cpCache = { slug: null, catalog: null };
    syncCarPatternButton();
    return;
  }
  try {
    const catalog = buildCatalog(carName || 'template car', entries);
    await saveCatalog(catalog);
    doc.patternCar = catalog.slug;
    cpCache = { slug: catalog.slug, catalog };
    syncCarPatternButton();
    scheduleAutosave();
    status(`Car patterns: ${catalog.patterns.length} found — + Car pattern is ready.`
      + (hadZones ? ' Sponsor/number zones mapped too (Template panel).' : ''), 'ok');
  } catch (err) {
    status('Car patterns found but could not be stored: ' + (err.message || 'storage error'), 'err');
  }
}

function syncCarPatternButton() {
  const btn = $('btn-add-carpattern');
  if (!btn) return;
  btn.disabled = !doc.patternCar;
  btn.title = doc.patternCar
    ? 'Insert one of the kit\'s own designs for this car, recoloured with three colours of your choice — a panel-correct base livery'
    : 'Load your car\'s template PSD first (Template panel) — its hidden Car Patterns group becomes a picker of ready-made, panel-correct base designs';
}

async function getCarPatternCatalog() {
  if (!doc.patternCar) return null;
  if (cpCache.slug === doc.patternCar && cpCache.catalog) return cpCache.catalog;
  const catalog = await loadCatalog(doc.patternCar).catch(() => null);
  cpCache = { slug: doc.patternCar, catalog };
  return catalog;
}

const cpInputs = () => [$('cp-c1'), $('cp-c2'), $('cp-c3')];
const cpColors = () => cpInputs().map(i => i.value);

async function openCarPatternPicker(target = null) {
  if (!doc.patternCar) {
    status('Car patterns need the car\'s template PSD — load it from the Template panel and the kit\'s own designs appear here.', 'warn');
    return;
  }
  const catalog = await getCarPatternCatalog();
  if (!catalog || !catalog.patterns.length) {
    status(`No pattern catalogue stored for "${doc.patternCar}" in this browser — load the car's template PSD again to rebuild it.`, 'err');
    return;
  }
  cpTarget = target;
  const seed = target ? target.colors : (cpCache.lastColors || PATTERN_DEFAULTS);
  cpInputs().forEach((inp, i) => { inp.value = seed[i]; });
  $('cp-car').textContent = `${catalog.car} · ${catalog.patterns.length} designs`;
  $('cp-hint-change').hidden = !target;
  buildCarPatternChips();
  await buildCarPatternGrid(catalog);
  carPatternModal.hidden = false;
}
function closeCarPatternPicker() { carPatternModal.hidden = true; cpTarget = null; }

function buildCarPatternChips() {
  const row = $('cp-chips');
  row.innerHTML = '';
  for (const st of ['all', ...PATTERN_STYLES]) {
    const b = document.createElement('button');
    b.className = 'sm-btn cp-chip' + (st === cpStyle ? ' active' : '');
    b.textContent = st === 'all' ? 'All' : st[0].toUpperCase() + st.slice(1);
    b.addEventListener('click', async () => {
      cpStyle = st;
      buildCarPatternChips();
      await buildCarPatternGrid(await getCarPatternCatalog());
    });
    row.appendChild(b);
  }
}

// a style keeps the designs that fit it (rank ≥ 0.55, never fewer than 6), best first
function filterCarPatterns(catalog, style) {
  const all = catalog.patterns;
  if (style === 'all') return all.slice();
  const ranked = all.map(p => ({ p, r: patternRank(p.stats, style) })).sort((a, b) => b.r - a.r);
  const keep = ranked.filter(x => x.r >= 0.55);
  return (keep.length >= 6 ? keep : ranked.slice(0, Math.min(6, ranked.length))).map(x => x.p);
}

function cpThumbImage(entry) {
  if (entry._thumbImg) return Promise.resolve(entry._thumbImg);
  return loadImage(entry.thumb).then(img => (entry._thumbImg = img));
}

async function buildCarPatternGrid(catalog) {
  const grid = $('carpattern-grid');
  grid.innerHTML = '';
  if (!catalog) return;
  const colors = cpColors();
  for (const entry of filterCarPatterns(catalog, cpStyle)) {
    const btn = document.createElement('button');
    btn.className = 'library-item cp-item';
    btn.title = `Insert "${entry.name}"` + (entry.stats ? ` — ${Math.round(entry.stats.coverage * 100)}% of the car patterned` : '');
    const c = document.createElement('canvas');
    c.width = c.height = 1;
    c.dataset.pid = entry.id;
    const label = document.createElement('span');
    label.className = 'library-name';
    label.textContent = 'pattern ' + String(entry.index).padStart(2, '0');
    btn.append(c, label);
    btn.addEventListener('click', () => insertCarPattern(entry));
    grid.appendChild(btn);
    cpThumbImage(entry).then(img => recolorPattern(img, colors, c)).catch(() => {});
  }
}

// colour inputs recolour every visible thumbnail live (one pass per frame)
function recolorCarPatternGrid() {
  if (cpRecolorQueued) return;
  cpRecolorQueued = true;
  requestAnimationFrame(async () => {
    cpRecolorQueued = false;
    const catalog = cpCache.catalog;
    if (!catalog) return;
    const colors = cpColors();
    cpCache.lastColors = colors;
    for (const c of $('carpattern-grid').querySelectorAll('canvas')) {
      const entry = getPattern(catalog, c.dataset.pid);
      if (!entry) continue;
      try { recolorPattern(await cpThumbImage(entry), colors, c); } catch { /* thumb missing */ }
    }
  });
}

async function insertCarPattern(entry) {
  const colors = cpColors();
  cpCache.lastColors = colors;
  const target = cpTarget;
  closeCarPatternPicker();
  try {
    const img = await patternImage(entry); // keyed full-size sheet, data-URL backed
    if (target && doc.layers.includes(target)) {
      target.img = img;
      target.src = img.src;
      target.patternId = entry.id;
      target._recolor = null;
      delete target._hit;
      setCarPatternColors(target, colors);
      if (/^car pattern( \d+)?$/.test(target.name)) target.name = 'car pattern ' + String(entry.index).padStart(2, '0');
      rebuildLayerList();
      syncInspector();
      markDirty();
      status(`Pattern swapped to ${entry.name}.`, 'ok');
      return;
    }
    const layer = createCarPatternLayer(entry.id, img, colors, img.src);
    layer.name = 'car pattern ' + String(entry.index).padStart(2, '0');
    doc.layers.unshift(layer); // bottom of the stack — just above the base coat
    selectLayer(layer.id);
    markDirty();
    status(`Car pattern ${String(entry.index).padStart(2, '0')} added at the bottom of the stack — change its three colours in the inspector.`, 'ok');
  } catch (err) {
    status('Could not load that pattern: ' + (err.message || 'decode error'), 'err');
  }
}

// inspector: three slot colours, swaps, rotate, change pattern
const cpInsInputs = () => [$('ins-cp-c1'), $('ins-cp-c2'), $('ins-cp-c3')];
function syncCarPatternInspector(sel) {
  const on = !!sel && sel.type === 'carpattern';
  $('ins-carpattern-section').hidden = !on;
  if (!on) return;
  cpInsInputs().forEach((inp, i) => { inp.value = sel.colors[i]; });
}
function setSelectedPatternColors(colors) {
  const sel = selectedLayer();
  if (!sel || sel.type !== 'carpattern') return;
  setCarPatternColors(sel, colors);
  syncCarPatternInspector(sel);
  rebuildLayerList();
  syncMaterialGrid(); // shader balls re-shade with the new base colour
  markDirty();
}
cpInsInputs().forEach(inp => inp.addEventListener('input', () => setSelectedPatternColors(cpInsInputs().map(i => i.value))));
$('ins-cp-swap12').addEventListener('click', () => {
  const sel = selectedLayer(); if (!sel || sel.type !== 'carpattern') return;
  const [a, b, c] = sel.colors; setSelectedPatternColors([b, a, c]);
});
$('ins-cp-swap23').addEventListener('click', () => {
  const sel = selectedLayer(); if (!sel || sel.type !== 'carpattern') return;
  const [a, b, c] = sel.colors; setSelectedPatternColors([a, c, b]);
});
$('ins-cp-rotate').addEventListener('click', () => {
  const sel = selectedLayer(); if (!sel || sel.type !== 'carpattern') return;
  const [a, b, c] = sel.colors; setSelectedPatternColors([c, a, b]);
});
$('ins-cp-change').addEventListener('click', () => {
  const sel = selectedLayer();
  if (sel && sel.type === 'carpattern') openCarPatternPicker(sel);
});

$('btn-add-carpattern').addEventListener('click', () => openCarPatternPicker(null));
$('carpattern-close').addEventListener('click', closeCarPatternPicker);
carPatternModal.addEventListener('click', (e) => { if (e.target === carPatternModal) closeCarPatternPicker(); });
cpInputs().forEach(inp => inp.addEventListener('input', recolorCarPatternGrid));
syncCarPatternButton();
// ---------- /car patterns ----------

// ---------- SimTex Pro bridge ----------
// "+ SimTex" opens SimTex Pro in bridge mode; its "Send to Clearcoat" button
// posts { type: 'simtex-texture', name, dataUrl } back to this window. Only
// messages from the popup we opened are accepted.

const SIMTEX_URL = 'https://oblivionspeak.github.io/simtex-pro/?bridge=clearcoat';
let simtexWin = null;

$('btn-add-simtex').addEventListener('click', () => {
  simtexWin = window.open(SIMTEX_URL, 'simtex-bridge');
  if (!simtexWin) { status('Popup blocked — allow popups for Clearcoat to use the SimTex bridge.', 'err'); return; }
  status('SimTex Pro opened — design a texture, then hit "Send to Clearcoat".');
});

window.addEventListener('message', async (e) => {
  const d = e.data;
  if (!d || d.type !== 'simtex-texture' || typeof d.dataUrl !== 'string') return;
  if (!simtexWin || e.source !== simtexWin) return;      // not our popup
  if (!d.dataUrl.startsWith('data:image/')) return;
  try {
    const img = await loadImage(d.dataUrl);
    const layer = createPatternLayer(img, d.dataUrl, String(d.name || 'SimTex texture').slice(0, 80));
    doc.layers.push(layer);
    selectLayer(layer.id);
    markDirty();
    status(`SimTex texture "${layer.name}" added as a tiling pattern — drag its corners to place it.`, 'ok');
  } catch {
    status('Could not load the texture SimTex sent over.', 'err');
  }
});

// ---------- HUD ----------

$('btn-help').addEventListener('click', () => { $('help-modal').hidden = false; });
$('help-close').addEventListener('click', () => { $('help-modal').hidden = true; });
$('help-modal').addEventListener('click', (e) => { if (e.target === $('help-modal')) $('help-modal').hidden = true; });
window.addEventListener('keydown', (e) => {
  if ($('community').open || $('seam').open || $('ad-dialog').open || $('cal').open) return;
  if (e.key === 'F1') { e.preventDefault(); $('help-modal').hidden = !$('help-modal').hidden; }
});

$('btn-fit').addEventListener('click', fitView);
$('btn-zoom-in').addEventListener('click', () => setZoom(view.zoom * 1.25, viewport.clientWidth / 2, viewport.clientHeight / 2));
$('btn-zoom-out').addEventListener('click', () => setZoom(view.zoom / 1.25, viewport.clientWidth / 2, viewport.clientHeight / 2));
$('btn-spec-view').addEventListener('click', () => {
  specView = !specView;
  if (specView && shineView) setShineView(false);
  $('btn-spec-view').classList.toggle('active', specView);
  $('spec-legend').hidden = !specView;
  requestRender();
});

function setShineView(on) {
  shineView = on;
  $('btn-shine-view').classList.toggle('active', on);
  if (on) {
    shineStart = performance.now();
    if (specView) {
      specView = false;
      $('btn-spec-view').classList.remove('active');
      $('spec-legend').hidden = true;
    }
    markDirty(); // force a texture re-upload for the first frame
    (function shineLoop() {
      if (!shineView) return;
      requestRender();
      requestAnimationFrame(shineLoop);
    })();
  } else {
    requestRender();
  }
}
$('btn-shine-view').addEventListener('click', () => setShineView(!shineView));

// ---------- studio (3D material proofing) ----------
// Docked panel, not a modal — editing stays live while the studio watches.
// Maps are re-rendered only when studioDirty (set in markDirty) so the rAF
// loop doesn't recomposite 2048² canvases every frame.

function setStudioView(on) {
  if (on && !studioSupported()) return;
  if (on) {
    const holder = $('studio-canvas-wrap');
    if (!holder.childElementCount) {
      const canvas = studioCanvas();
      if (!canvas) { status('Studio could not start — WebGL failed.', 'err'); return; }
      holder.appendChild(canvas);
    }
    studioDirty = true; // first frame always gets fresh maps
    const ok = openStudio(() => {
      if (!studioDirty) return { changed: false };
      studioDirty = false;
      return { paint: renderPaint(doc), spec: renderSpec(doc), changed: true };
    });
    if (!ok) { status('Studio could not start — WebGL failed.', 'err'); return; }
  } else {
    closeStudio();
  }
  studioView = on;
  $('btn-studio-view').classList.toggle('active', on);
  $('studio-panel').hidden = !on;
}
$('btn-studio-view').addEventListener('click', () => setStudioView(!studioView));
$('studio-close').addEventListener('click', () => setStudioView(false));

document.querySelectorAll('#studio-panel [data-shape]').forEach(btn => {
  btn.addEventListener('click', () => {
    studioSetShape(btn.dataset.shape);
    document.querySelectorAll('#studio-panel [data-shape]')
      .forEach(b => b.classList.toggle('active', b === btn));
  });
});
document.querySelectorAll('#studio-panel [data-env]').forEach(btn => {
  btn.addEventListener('click', () => {
    studioSetEnv(btn.dataset.env);
    document.querySelectorAll('#studio-panel [data-env]')
      .forEach(b => b.classList.toggle('active', b === btn));
  });
});

// ---------- project save / open / new ----------

$('project-name').addEventListener('input', () => {
  doc.name = $('project-name').value;
  scheduleAutosave();
});

function downloadBlob(blob, filename) {
  // anchor must be in the document for the synthetic click to count in every
  // Chromium build — a detached <a> is ignored by some download managers
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 5000);
}

// Every export reads pixels back off a canvas. If ANY imported image came from
// another origin without CORS headers the canvas is tainted, and both
// getImageData and toBlob throw SecurityError — which used to surface as
// "the button does nothing". Probe once, up front, with a readable message.
function assertExportable(canvas) {
  try {
    canvas.getContext('2d').getImageData(0, 0, 1, 1);
  } catch {
    throw new Error(
      'An imported image is blocking export (cross-origin canvas). Re-import that ' +
      'artwork as a file from your computer instead of by URL, then export again.'
    );
  }
}

function canvasBlob(canvas, type = 'image/png') {
  return new Promise((resolve, reject) => {
    assertExportable(canvas);
    canvas.toBlob((blob) => {
      // toBlob hands back null instead of throwing when encoding fails
      blob ? resolve(blob) : reject(new Error('The browser could not encode the image.'));
    }, type);
  });
}

function safeName() {
  return (doc.name || 'livery').trim().replace(/[^\w\- ]+/g, '').replace(/\s+/g, '-').toLowerCase() || 'livery';
}

$('btn-save').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(serializeDoc(doc))], { type: 'application/json' });
  downloadBlob(blob, safeName() + '.clearcoat.json');
  status('Project saved.', 'ok');
});

$('btn-open').addEventListener('click', () => $('file-project').click());
$('file-project').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    doc = await deserializeDoc(data);
    setCurrentProject(null); // an imported file must not write through to a browser project
    afterDocLoad();
    status(`Opened "${doc.name}".`, 'ok');
  } catch {
    status('That file is not a valid Clearcoat project.', 'err');
  }
});

$('btn-new').addEventListener('click', () => {
  if (doc.layers.length && !confirm('Start a new livery? Unsaved changes are kept only in autosave.')) return;
  doc = createDoc();
  setCurrentProject(null);
  afterDocLoad();
  status('New project.');
});

function afterDocLoad() {
  selectedId = null;
  selectedIds.clear();
  syncDocUI();
  fitView();
  markDirty();
  captureHistory();
}

// UI sync shared by project load and history restore (no view reset)
function syncDocUI() {
  $('project-name').value = doc.name;
  syncPaintTarget();
  $('btn-clear-template').hidden = !doc.template;
  $('template-opacity-row').hidden = !doc.template;
  $('template-style-row').hidden = !doc.template;
  $('template-opacity').value = Math.round(doc.templateOpacity * 100);
  $('template-opacity-val').textContent = Math.round(doc.templateOpacity * 100) + '%';
  syncTemplateStyle();
  $('template-unpaintable-row').hidden = !(doc.template && doc.paintMask);
  $('template-unpaintable').checked = !!doc.showUnpaintable;
  $('basecoat-color').value = doc.baseColor;
  rebuildFontSelect();
  ensureDocFonts();
  if (doc.fontWarnings?.length) {
    const failed = doc.fontWarnings.join(', ');
    // deferred so it lands after the caller's own "Opened…" status
    setTimeout(() => status(`Custom font failed to load: ${failed} — using a fallback face.`, 'err'), 0);
  }
  rebuildLayerList();
  syncInspector();
  syncRegionUI();
  syncDriversUI(); // driver variants
  syncCarPatternButton(); // car patterns
}

// ---------- projects (browser library) ----------
// Named projects live in IndexedDB next to the autosave. The autosave key is
// still written on every save (crash recovery is unchanged); when a project
// is open, the same serialized doc also writes through to its project record.

const projectsModal = $('projects-modal');

function setCurrentProject(id, name) {
  currentProjectId = id;
  $('current-project-label').textContent = id ? name : 'unsaved';
  persist.saveSetting('currentProject', id).catch(() => {});
}

// 128px JPEG of the current paint for the project browser — built at most
// once per settled autosave, never on input events
function projectThumb() {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(renderPaint(doc), 0, 0, 128, 128);
  return c.toDataURL('image/jpeg', 0.6);
}

function relTime(ts) {
  const m = Math.round((Date.now() - ts) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return m + ' min ago';
  const h = Math.round(m / 60);
  if (h < 24) return h + ' h ago';
  const d = Math.round(h / 24);
  return d === 1 ? 'yesterday' : d + ' days ago';
}

async function refreshProjectList() {
  const list = $('project-list');
  const projects = (await persist.listProjects().catch(() => []))
    .slice().sort((a, b) => b.updatedAt - a.updatedAt);
  list.innerHTML = '';
  if (!projects.length) {
    const li = document.createElement('li');
    li.className = 'project-list-empty';
    li.textContent = 'No projects yet — "Save as project" keeps the current livery in this browser.';
    list.appendChild(li);
    return;
  }
  for (const p of projects) {
    const li = document.createElement('li');
    li.className = 'project-item' + (p.id === currentProjectId ? ' current' : '');

    const thumb = document.createElement('img');
    thumb.className = 'project-thumb';
    thumb.alt = '';
    if (p.thumb) thumb.src = p.thumb;

    const info = document.createElement('div');
    info.className = 'project-info';
    const pname = document.createElement('span');
    pname.className = 'pname';
    pname.textContent = p.name;
    const ptime = document.createElement('span');
    ptime.className = 'ptime';
    ptime.textContent = relTime(p.updatedAt) + (p.id === currentProjectId ? ' · open' : '');
    info.append(pname, ptime);

    const open = document.createElement('button');
    open.className = 'sm-btn';
    open.textContent = 'Open';
    open.addEventListener('click', () => openProject(p));

    const ren = document.createElement('button');
    ren.className = 'sm-btn';
    ren.textContent = 'Rename';
    ren.addEventListener('click', async () => {
      const ans = await askDialog({
        title: 'Rename project',
        fields: [{ key: 'name', label: 'Project name', value: p.name }],
        okLabel: 'Rename',
      });
      const name = ans?.name;
      if (!name || !name.trim()) return;
      await persist.renameProject(p.id, name.trim()).catch(() => {});
      if (p.id === currentProjectId) {
        doc.name = name.trim();
        $('project-name').value = doc.name;
        setCurrentProject(p.id, doc.name);
        scheduleAutosave();
      }
      refreshProjectList();
    });

    const del = document.createElement('button');
    del.className = 'sm-btn danger';
    del.textContent = 'Delete';
    del.addEventListener('click', async () => {
      if (!confirm(`Delete project "${p.name}"? This cannot be undone.`)) return;
      await persist.deleteProject(p.id).catch(() => {});
      // the doc stays in the editor — it just stops writing through
      if (p.id === currentProjectId) setCurrentProject(null);
      refreshProjectList();
      status(`Deleted project "${p.name}".`);
    });

    li.append(thumb, info, open, ren, del);
    list.appendChild(li);
  }
}

async function openProject(p) {
  if (!currentProjectId && doc.layers.length
      && !confirm('Open this project? Your current unsaved livery is kept only in autosave, which now follows the opened project.')) return;
  flushAutosave(); // last settled edits of the outgoing doc land in its own project
  try {
    let data = await persist.loadProject(p.id);
    if (typeof data === 'string') { try { data = JSON.parse(data); } catch { data = null; } }
    if (!data) {
      status('Project data is missing — removing it from the list.', 'err');
      await persist.deleteProject(p.id).catch(() => {});
      refreshProjectList();
      return;
    }
    doc = await deserializeDoc(data);
    setCurrentProject(p.id, p.name);
    resetHistory();
    afterDocLoad(); // syncDocUI + markDirty + baseline history snapshot
    closeProjects();
    status(`Opened "${p.name}".`, 'ok');
  } catch {
    status('Could not open that project.', 'err');
  }
}

function openProjects() { projectsModal.hidden = false; refreshProjectList(); }
function closeProjects() { projectsModal.hidden = true; }

$('btn-projects').addEventListener('click', openProjects);
$('projects-close').addEventListener('click', closeProjects);
projectsModal.addEventListener('click', (e) => {
  if (e.target === projectsModal) closeProjects(); // backdrop click
});

$('btn-save-as-project').addEventListener('click', async () => {
  const ans = await askDialog({
    title: 'Save as project',
    fields: [{ key: 'name', label: 'Project name', value: doc.name || 'untitled livery' }],
    okLabel: 'Save',
  });
  const name = ans?.name;
  if (!name || !name.trim()) return;
  doc.name = name.trim();
  $('project-name').value = doc.name;
  const id = Date.now().toString(36);
  try {
    await persist.saveProject(id, { name: doc.name, thumb: projectThumb() }, JSON.stringify(serializeDoc(doc)));
    setCurrentProject(id, doc.name);
    refreshProjectList();
    status(`Saved as project "${doc.name}" — it autosaves while open.`, 'ok');
  } catch (err) {
    status('Could not save project: ' + (err.message || 'storage error'), 'err');
  }
});

$('btn-new-project').addEventListener('click', () => {
  closeProjects();
  $('btn-new').click(); // shared new-doc flow (confirm + setCurrentProject(null))
});

// ---------- autosave ----------

// last write, so unchanged docs skip the IndexedDB roundtrip entirely
let lastSaved = { json: null, project: undefined };

async function runAutosave() {
  autosaveTimer = null;
  // serialize once: the JSON string is what gets persisted (loadAutosave /
  // loadProject parse it back); the object is handed to captureHistory,
  // which interns/mutates it — so stringify BEFORE capturing
  const data = serializeDoc(doc);
  const json = JSON.stringify(data);
  captureHistory(data);
  // snapshot the project binding synchronously — flushAutosave can run
  // right before a project switch swaps it out from under the awaits
  const projectId = currentProjectId;
  if (json === lastSaved.json && projectId === lastSaved.project) return;
  const meta = projectId ? { name: doc.name, thumb: projectThumb() } : null;
  try {
    await persist.saveAutosave(json);
    if (projectId) {
      await persist.saveProject(projectId, meta, json);
      // topbar rename lands in the index on save — keep the label current
      if (projectId === currentProjectId) $('current-project-label').textContent = meta.name;
    }
    lastSaved = { json, project: projectId };
    $('status-autosave').textContent = 'autosaved ' + new Date().toLocaleTimeString();
  } catch { /* quota or private mode — non-fatal */ }
}

function scheduleAutosave() {
  liveSyncTick();
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(runAutosave, 1200);
}

// the tab can vanish mid-debounce — flush the pending save before it does
// (fire-and-forget; IndexedDB writes usually complete from these handlers)
function flushAutosave() {
  if (!autosaveTimer) return;
  clearTimeout(autosaveTimer);
  runAutosave();
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushAutosave();
});
window.addEventListener('pagehide', flushAutosave);

// ---------- exports ----------

// The paint file wants an unmistakable name: car_<custid>.png sorts next to
// car_<custid>.tga in Downloads and never gets confused with a _spec file.
function paintExportName(ext) {
  const custid = $('custid').value.trim();
  if (doc.target === 'car' && /^\d+$/.test(custid)) {
    return `car_${doc.customNumber ? 'num_' : ''}${custid}.${ext}`;
  }
  return `${safeName()}.${ext}`;
}

// The spec map keeps iRacing's exact filename — the sim only reads
// car_spec_<custid>.tga — so the safeguard is in the messaging, not the name.
function specExportName() {
  const custid = $('custid').value.trim();
  return /^\d+$/.test(custid) ? `car_spec_${custid}.tga` : `${safeName()}_spec.tga`;
}

$('btn-export-png').addEventListener('click', async () => {
  // helmets ship at 1024 — the PNG matches what the TGA would be
  try {
    const blob = await canvasBlob(exportPaintCanvas(renderPaint(doc)));
    const name = paintExportName('png');
    downloadBlob(blob, name);
    status(`${name} saved to your Downloads folder — this is the PAINT file.`, 'ok');
  } catch (err) {
    status('PNG export failed: ' + err.message, 'err');
  }
});

// Make Trading Paints serve the Clearcoat design: download the PNG TP wants
// (plus the sim-generated spec .mip when it exists — TP can't create MIPs,
// only the sim can) and open the upload page.
$('btn-send-tp').addEventListener('click', async () => {
  // Open the TP tab FIRST, synchronously. Every await below spends the click's
  // transient activation, and Chromium (Edge and Chrome alike) silently
  // swallows a window.open that happens after it — which read as "the button
  // does nothing".
  const tpTab = window.open('https://www.tradingpaints.com/upload', '_blank', 'noopener');
  const popupBlocked = !tpTab;

  // The paint has to leave first and land under an obvious name. Uploading the
  // purple car_spec_*.tga into TP's paint slot is THE classic mistake — it is
  // material data (R=metallic, G=roughness, B=clearcoat), not artwork.
  let paintName;
  try {
    const blob = await canvasBlob(exportPaintCanvas(renderPaint(doc)));
    paintName = paintExportName('png');
    downloadBlob(blob, paintName);
  } catch (err) {
    status('Send to TP failed — the paint could not be exported: ' + err.message, 'err');
    return;
  }

  // then the spec MIP, if the folder is linked and the sim has made one
  let gotMip = false, staleMip = false;
  try {
    const custid = $('custid').value.trim();
    if (/^\d+$/.test(custid)) {
      const handle = await effectivePaintsDir();
      if (handle) {
        // the MIP is only as fresh as the last showroom visit — compare it
        // to the spec TGA it was generated from
        const specTga = await persist.readFileFromFolder(handle, `car_spec_${custid}.tga`);
        const mips = (await persist.listFolder(handle))
          .filter(n => /^car_spec_.*\.mip$/i.test(n) && n.includes(custid));
        for (const n of mips) {
          const f = await persist.readFileFromFolder(handle, n);
          if (f) {
            downloadBlob(f, n);
            gotMip = true;
            if (specTga && f.lastModified < specTga.lastModified) staleMip = true;
          }
        }
      }
    }
  } catch { /* no folder / no MIP yet — the paint alone still uploads */ }

  // a second automatic download trips Chromium's multiple-downloads block,
  // which only shows as a small icon in the address bar — say so out loud
  const blockNote = popupBlocked
    ? ' ⚠ Your browser blocked the Trading Paints tab (and possibly the downloads) — allow pop-ups and automatic downloads for this site via the icon in the address bar, then check Downloads.'
    : gotMip
      ? ' If only one file reached Downloads, allow "automatic downloads" via the address-bar icon and click Send to TP again.'
      : '';

  if (staleMip) {
    status(`⚠ The spec MIP is OLDER than your latest spec map — it predates your current finishes. Open the sim showroom once (it regenerates the .mip), then Send to TP again. Uploading this one bakes in your OLD materials.${blockNote}`, 'err');
  } else {
    status(gotMip
      ? `Downloads: ${paintName} = the PAINT (upload this one). car_spec_*.mip = the SPEC MAP slot only — never the paint; the spec file looks purple because it stores material values, not colour. Custom spec maps need Trading Paints Pro.${blockNote}`
      : `${paintName} saved to Downloads — upload THIS as the paint (not any car_spec file; those are purple material data). For a spec map: Save to iRacing, open the showroom once, then Get MIPs.${blockNote}`, 'ok');
  }
});

$('btn-export-tga').addEventListener('click', () => {
  // if a paints folder is linked, remind that the direct path exists
  const tip = !$('btn-save-iracing').disabled
    ? ' Tip: "Save to iRacing" writes them straight into your linked paints folder instead.'
    : '';
  try {
    const paintCanvas = exportPaintCanvas(renderPaint(doc));
    assertExportable(paintCanvas);
    const paintName = paintExportName('tga');
    downloadBlob(canvasToTGA(paintCanvas), paintName);
    if (doc.target === 'car') {
      const spec = renderSpec(doc);
      assertExportable(spec);
      downloadBlob(canvasToTGA(spec, { alpha: true }), specExportName());
      status(`${paintName} is the PAINT. The _spec file is material data (it looks purple) — it belongs in a spec-map slot, never the paint slot.${tip}`, 'ok');
    } else {
      status(`${doc.target === 'helmet' ? 'Helmet' : 'Suit'} paint TGA saved to your Downloads folder.${tip}`, 'ok');
    }
  } catch (err) {
    status('TGA export failed: ' + err.message, 'err');
  }
});

// ---------- File System Access: save into iRacing ----------
// The user can link either a single car folder (paints/<car>) or the paints
// root — when the linked folder contains subdirectories, a car dropdown
// appears and all reads/writes go into the chosen subfolder.

async function effectivePaintsDir({ requestIfNeeded = false } = {}) {
  const root = await persist.getPaintsFolder({ requestIfNeeded }).catch(() => null);
  if (!root) return null;
  const car = await persist.loadSetting('paintsCar').catch(() => null);
  if (!car) return root;
  try {
    return await root.getDirectoryHandle(car);
  } catch {
    return root; // subfolder deleted or permission pending — fall back to root
  }
}

async function refreshFsStatus() {
  if (!persist.fsSupported()) {
    $('status-fs').textContent = 'live save needs Chrome/Edge';
    const why = 'This browser does not expose the File System Access API. Use Chrome or Edge; in Brave enable it via brave://flags ("File System Access API"). Firefox/Safari cannot link folders — use Export TGA instead.';
    $('btn-link-folder').disabled = true;
    $('btn-link-folder').title = why;
    $('btn-save-iracing').disabled = true;
    $('btn-save-iracing').title = why;
    $('paints-car').hidden = true;
    return;
  }
  const root = await persist.getPaintsFolder().catch(() => null);
  const carSel = $('paints-car');
  if (root) {
    const subdirs = await persist.listSubdirs(root);
    const savedCar = await persist.loadSetting('paintsCar').catch(() => null);
    carSel.hidden = !subdirs.length; // a car folder linked directly has none
    if (subdirs.length) {
      carSel.innerHTML = '';
      const optRoot = document.createElement('option');
      optRoot.value = '';
      optRoot.textContent = '(' + root.name + ')';
      carSel.appendChild(optRoot);
      for (const name of subdirs.filter(n => n !== 'clearcoat-backup')) {
        const o = document.createElement('option');
        o.value = name;
        o.textContent = name;
        carSel.appendChild(o);
      }
      carSel.value = (savedCar && subdirs.includes(savedCar)) ? savedCar : '';
    }
    const car = (!carSel.hidden && carSel.value) ? carSel.value : null;
    $('status-fs').textContent = '📁 ' + root.name + (car ? ' / ' + car : '');
    $('btn-save-iracing').disabled = false;
    $('btn-get-mips').disabled = false;
    const eff = await effectivePaintsDir();
    if (eff) refreshRestoreButton(eff, $('custid').value.trim()).catch(() => {});
  } else {
    $('status-fs').textContent = 'no folder linked';
    $('btn-save-iracing').disabled = true;
    $('btn-get-mips').disabled = true;
    $('btn-restore-original').hidden = true;
    carSel.hidden = true;
  }
}

$('btn-link-folder').addEventListener('click', async () => {
  try {
    const handle = await persist.pickPaintsFolder();
    await persist.saveSetting('paintsCar', null).catch(() => {}); // new root — no car chosen yet
    status(`Linked folder "${handle.name}". Save to iRacing is live.`, 'ok');
  } catch { /* user cancelled */ }
  refreshFsStatus();
});

$('paints-car').addEventListener('change', async () => {
  const car = $('paints-car').value || null;
  await persist.saveSetting('paintsCar', car).catch(() => {});
  await refreshFsStatus();
  status(car ? `Saving into ${car}/.` : 'Saving into the linked folder itself.');
});

// [paintName, specName] for the active target. Custom Number paints use the
// car_num_ prefix; helmets and suits have no spec map (specName = null).
function paintFilenames(custid) {
  if (doc.target === 'helmet') return [`helmet_${custid}.tga`, null];
  if (doc.target === 'suit') return [`suit_${custid}.tga`, null];
  return [`car_${doc.customNumber ? 'num_' : ''}${custid}.tga`, `car_spec_${custid}.tga`];
}

// iRacing helmets are 1024×1024 — downscale the 2048 sheet for that target;
// car and suit ship at full size.
function exportPaintCanvas(canvas) {
  if (doc.target !== 'helmet') return canvas;
  const c = document.createElement('canvas');
  c.width = c.height = 1024;
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, 0, 0, 1024, 1024);
  return c;
}

function validCustid() {
  const custid = $('custid').value.trim();
  if (!/^\d+$/.test(custid)) {
    status('Enter your numeric iRacing customer ID first.', 'err');
    $('custid').focus();
    return null;
  }
  persist.saveSetting('custid', custid).catch(() => {});
  return custid;
}

// Snapshot whatever is currently in the folder (e.g. your Trading Paints
// livery) into clearcoat-backup/ — but only if no snapshot exists yet, so
// repeated Clearcoat saves never overwrite the true original.
async function backupOriginals(handle, custid) {
  let backed = false;
  for (const name of paintFilenames(custid)) {
    if (!name) continue; // no spec map for this target
    const existing = await persist.readFileFromFolder(handle, name);
    if (!existing) continue;
    const bdir = await persist.getBackupDir(handle, true);
    if (!bdir) return false;
    if (await persist.readFileFromFolder(bdir, name)) continue; // original already kept
    await persist.writeFileToFolder(bdir, name, existing);
    backed = true;
  }
  return backed;
}

async function refreshRestoreButton(handle, custid) {
  let hasBackup = false;
  if (handle && custid) {
    const bdir = await persist.getBackupDir(handle, false);
    if (bdir) {
      for (const name of paintFilenames(custid)) {
        if (name && await persist.readFileFromFolder(bdir, name)) { hasBackup = true; break; }
      }
    }
  }
  $('btn-restore-original').hidden = !hasBackup;
}

async function saveToiRacing({ quiet = false } = {}) {
  const custid = quiet ? $('custid').value.trim() : validCustid();
  if (!custid || !/^\d+$/.test(custid)) return false;
  try {
    const handle = await effectivePaintsDir({ requestIfNeeded: !quiet });
    if (!handle) {
      if (!quiet) { status('Folder permission lost — click Link Folder again.', 'err'); refreshFsStatus(); }
      return false;
    }
    const backed = await backupOriginals(handle, custid);
    const [paintName, specName] = paintFilenames(custid);
    const paint = exportPaintCanvas(renderPaint(doc));
    assertExportable(paint); // clear message instead of a raw SecurityError
    await persist.writeFileToFolder(handle, paintName, canvasToTGA(paint));
    if (specName) {
      const spec = renderSpec(doc);
      assertExportable(spec);
      await persist.writeFileToFolder(handle, specName, canvasToTGA(spec, { alpha: true }));
    }
    await recordGuardBaseline(handle, custid);
    if (quiet) {
      $('status-fs').textContent = '📁 live · ' + new Date().toLocaleTimeString();
    } else {
      const btn = $('btn-save-iracing');
      btn.classList.remove('flash'); void btn.offsetWidth; btn.classList.add('flash');
      status(backed
        ? `Saved ${paintName} — your previous paint is kept in clearcoat-backup/. Use Restore to swap back.`
        : `Saved ${paintName}${specName ? ' + spec' : ''} — check the showroom.`, 'ok');
      refreshRestoreButton(handle, custid);
    }
    return true;
  } catch (err) {
    if (!quiet) status('Write failed: ' + err.message, 'err');
    return false;
  }
}

$('btn-save-iracing').addEventListener('click', () => saveToiRacing());

// ---------- live sync ----------
// While enabled, settled edits stream straight into the iRacing folder —
// keep the sim showroom open on a second monitor and it *is* the preview.

let liveSyncTimer = null;
let liveSyncBusy = false;
let liveSyncWarned = false; // surface a quiet-save failure once, not per tick

function liveSyncTick() {
  if (!$('live-sync').checked) return;
  clearTimeout(liveSyncTimer);
  liveSyncTimer = setTimeout(async () => {
    if (liveSyncBusy) { liveSyncTick(); return; }
    liveSyncBusy = true;
    try {
      const ok = await saveToiRacing({ quiet: true });
      if (!ok && !liveSyncWarned) {
        liveSyncWarned = true;
        $('status-fs').textContent = 'live sync paused';
        status('Live Sync paused — folder permission needed. Click Save to iRacing once to re-grant.', 'err');
      } else if (ok) {
        liveSyncWarned = false;
      }
    } finally { liveSyncBusy = false; }
  }, 2500);
}

$('live-sync').addEventListener('change', () => {
  persist.saveSetting('liveSync', $('live-sync').checked).catch(() => {});
  if ($('live-sync').checked) {
    status('Live sync ON — edits stream to the iRacing folder; keep the showroom open.', 'ok');
    liveSyncTick();
  } else {
    clearTimeout(liveSyncTimer);
    status('Live sync off.');
  }
});

// ---------- TP Guard ----------
// The Trading Paints desktop app re-downloads the user's active TP livery
// into the paints folder, silently clobbering whatever Clearcoat just saved
// — so the sim keeps loading the TP paint. While TP Guard is on, Clearcoat
// remembers the exact file stats of everything it wrote and polls the
// folder; the moment those files change under it, it writes the design
// straight back. Arms after the first Save to iRacing (or Live Sync write).

const TP_GUARD_MS = 3000;
let tpGuardInterval = null;
let tpGuardExpected = {}; // filename → { size, lastModified } of Clearcoat's own write
let tpGuardHits = 0;
let tpGuardBusy = false;

async function recordGuardBaseline(handle, custid) {
  for (const name of paintFilenames(custid)) {
    if (!name) continue;
    const f = await persist.readFileFromFolder(handle, name);
    if (f) tpGuardExpected[name] = { size: f.size, lastModified: f.lastModified };
  }
}

async function tpGuardTick() {
  if (!$('tp-guard').checked || tpGuardBusy || liveSyncBusy) return;
  const custid = $('custid').value.trim();
  if (!/^\d+$/.test(custid)) return;
  tpGuardBusy = true;
  try {
    const handle = await effectivePaintsDir(); // never prompts from a timer
    if (!handle) return;
    let clobbered = null;
    for (const name of paintFilenames(custid)) {
      if (!name) continue;
      const exp = tpGuardExpected[name];
      if (!exp) continue; // guard arms per file once Clearcoat has written it
      const f = await persist.readFileFromFolder(handle, name);
      if (!f || f.size !== exp.size || f.lastModified !== exp.lastModified) { clobbered = name; break; }
    }
    if (clobbered) {
      const ok = await saveToiRacing({ quiet: true }); // rewrite + refresh baseline
      if (ok) {
        tpGuardHits++;
        $('status-fs').textContent = `📁 guarded · put back ${tpGuardHits}×`;
        status(`Trading Paints overwrote ${clobbered} — Clearcoat put your design back (${tpGuardHits}×). "Send to TP" uploads it to Trading Paints for a permanent fix.`, 'ok');
      }
    }
  } catch { /* transient read hiccup — next tick retries */ }
  finally { tpGuardBusy = false; }
}

function setTpGuard(on) {
  clearInterval(tpGuardInterval);
  tpGuardInterval = null;
  if (on) tpGuardInterval = setInterval(tpGuardTick, TP_GUARD_MS);
}

$('tp-guard').addEventListener('change', () => {
  const on = $('tp-guard').checked;
  persist.saveSetting('tpGuard', on).catch(() => {});
  setTpGuard(on);
  if (on) {
    status(Object.keys(tpGuardExpected).length
      ? 'TP Guard on — if Trading Paints overwrites your paint, Clearcoat instantly puts it back.'
      : 'TP Guard on — it arms after your next Save to iRacing.', 'ok');
  } else {
    status('TP Guard off.');
  }
});

// Put the snapshotted originals back and clear the snapshot, so the next
// Clearcoat save re-snapshots whatever is current.
$('btn-restore-original').addEventListener('click', async () => {
  const custid = validCustid();
  if (!custid) return;
  try {
    const handle = await effectivePaintsDir({ requestIfNeeded: true });
    if (!handle) { status('Folder permission lost — click Link Folder again.', 'err'); return; }
    const bdir = await persist.getBackupDir(handle, false);
    let restored = 0;
    if (bdir) {
      for (const name of paintFilenames(custid)) {
        if (!name) continue; // no spec map for this target
        const f = await persist.readFileFromFolder(bdir, name);
        if (!f) continue;
        await persist.writeFileToFolder(handle, name, f);
        await persist.deleteFromFolder(bdir, name);
        restored++;
      }
    }
    // disarm TP Guard — otherwise it would immediately overwrite the restore
    tpGuardExpected = {};
    status(restored
      ? 'Original paint restored.' + ($('tp-guard').checked ? ' TP Guard is disarmed until your next Clearcoat save.' : '')
      : 'No backup found to restore.', restored ? 'ok' : 'err');
    refreshRestoreButton(handle, custid);
  } catch (err) {
    status('Restore failed: ' + err.message, 'err');
  }
});

async function addTgaAsLayer(arrayBuffer, name) {
  // opaque: iRacing/TP paint alpha is sim data (decal masks), not
  // transparency — honoring it would hide most of the livery
  const canvas = tgaToCanvas(arrayBuffer, { opaque: true });
  const src = canvas.toDataURL('image/png');
  const img = await loadImage(src);
  const layer = createImageLayer(img, src, name);
  layer.x = SIZE / 2; layer.y = SIZE / 2; layer.scale = SIZE / img.width; // full sheet
  layer.locked = true; // full-sheet base — don't let it swallow canvas clicks
  doc.layers.push(layer);
  selectLayer(layer.id);
  markDirty();
}

// Custom Number lives in the doc (it decides the export filename, so it
// belongs to the project, like target does)
$('custom-number').addEventListener('change', () => {
  doc.customNumber = $('custom-number').checked;
  scheduleAutosave();
  refreshFsStatus(); // restore button depends on the filenames
});

// ---------- paint target (car / helmet / suit) ----------

// the Custom Number checkbox only applies to car paints
function syncPaintTarget() {
  $('paint-target').value = doc.target;
  $('custom-number').checked = !!doc.customNumber;
  const isCar = doc.target === 'car';
  $('custom-number').disabled = !isCar;
  $('custom-number').closest('.tb-check').classList.toggle('disabled', !isCar);
}

$('paint-target').addEventListener('change', () => {
  doc.target = $('paint-target').value;
  syncPaintTarget();
  scheduleAutosave();
  status(doc.target === 'car'
    ? 'Painting the car — saves car_<id>.tga + spec map.'
    : `Painting the ${doc.target} — saves ${doc.target}_<id>.tga${doc.target === 'helmet' ? ' at 1024×1024' : ''}, no spec map.`);
  refreshFsStatus(); // restore button depends on the target's filenames
});

// Download the sim-generated .mip files — the only way to get a custom spec
// map into Trading Paints (their servers can't create MIPs either).
$('btn-get-mips').addEventListener('click', async () => {
  const custid = validCustid();
  if (!custid) return;
  try {
    const handle = await effectivePaintsDir({ requestIfNeeded: true });
    if (!handle) { status('Link your paints folder first.', 'err'); return; }
    const mips = (await persist.listFolder(handle))
      .filter(n => /\.mip$/i.test(n) && n.includes(custid));
    if (!mips.length) {
      status('No .mip files for your ID yet — Save to iRacing, then open the sim showroom once so it generates them.', 'err');
      return;
    }
    for (const n of mips) {
      const f = await persist.readFileFromFolder(handle, n);
      if (f) downloadBlob(f, n);
    }
    status(`Copied ${mips.length} MIP file(s) to your Downloads — pick the car_spec one in Trading Paints' spec-map upload. The originals stay in your paints folder for the sim.`, 'ok');
  } catch (err) {
    status('MIP download failed: ' + err.message, 'err');
  }
});

// Pull the livery currently in the folder (e.g. your Trading Paints paint)
// into the editor as a full-sheet layer to design on top of.
// Trading Paints writes car_<id>.tga for Sim-Stamped Number paints but
// car_num_<id>.tga for Custom Number paints — try both, then any car TGA,
// then offer a manual file picker.
$('btn-import-paint').addEventListener('click', async () => {
  const custid = validCustid();
  if (!custid) return;
  try {
    const handle = await effectivePaintsDir({ requestIfNeeded: true });
    if (!handle) { status('Link your paints folder first.', 'err'); return; }
    const bdir = await persist.getBackupDir(handle, false);

    const candidates = doc.target === 'car'
      ? [`car_${custid}.tga`, `car_num_${custid}.tga`]
      : [`${doc.target}_${custid}.tga`];
    let file = null, picked = null, note = '';
    for (const name of candidates) {
      const live = await persist.readFileFromFolder(handle, name);
      const backup = bdir && await persist.readFileFromFolder(bdir, name);
      // Use the live folder file — that's what the sim is showing — UNLESS
      // it's provably Clearcoat's own write (TP Guard baseline match), in
      // which case the pristine backup is the user's real TP livery.
      const exp = tpGuardExpected[name];
      const liveIsOurs = live && exp && live.size === exp.size && live.lastModified === exp.lastModified;
      if (live && !liveIsOurs) { file = live; picked = name; break; }
      if (backup) { file = backup; picked = name; note = ' (from clearcoat-backup — the snapshot taken before Clearcoat overwrote it)'; break; }
      if (live) { file = live; picked = name; break; }
    }

    if (!file) {
      // maybe the paint lives in a different car folder under the linked
      // root — scan siblings and switch the dropdown to the first hit
      const root = await persist.getPaintsFolder().catch(() => null);
      if (root) {
        for (const sub of await persist.listSubdirs(root)) {
          if (sub === 'clearcoat-backup') continue;
          try {
            const dh = await root.getDirectoryHandle(sub);
            for (const name of candidates) {
              const f = await persist.readFileFromFolder(dh, name);
              if (f) {
                file = f; picked = name;
                note = ` (found in ${sub}/ — car dropdown switched to it)`;
                await persist.saveSetting('paintsCar', sub);
                refreshFsStatus();
                break;
              }
            }
          } catch { /* unreadable subfolder — skip */ }
          if (file) break;
        }
      }
    }

    if (!file) {
      // fall back: any TGA matching the target's prefix, newest first
      const tgas = (await persist.listFolder(handle)).filter(n => /\.tga$/i.test(n));
      const prefixed = tgas.filter(n => n.toLowerCase().startsWith(doc.target) && !/spec/i.test(n));
      const pool = prefixed.length ? prefixed : tgas;
      let newest = null;
      for (const n of pool) {
        const f = await persist.readFileFromFolder(handle, n);
        if (f && (!newest || f.lastModified > newest.file.lastModified)) newest = { file: f, name: n };
      }
      if (newest) {
        file = newest.file; picked = newest.name;
      } else {
        const all = await persist.listFolder(handle);
        status(`No .tga in the linked folder (${all.length} files: ${all.slice(0, 4).join(', ')}${all.length > 4 ? '…' : ''}) — pick one manually.`, 'err');
        $('file-tga').click(); // manual escape hatch
        return;
      }
    }

    await addTgaAsLayer(await file.arrayBuffer(), picked.replace(/\.tga$/i, ''));
    status(`Imported ${picked}${note} as a layer.`, 'ok');
  } catch (err) {
    status('Import failed: ' + err.message, 'err');
  }
});

// manual TGA import (fallback, and useful on Firefox/Safari)
$('file-tga').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    await addTgaAsLayer(await f.arrayBuffer(), f.name.replace(/\.tga$/i, ''));
    status(`Imported ${f.name} as a layer.`, 'ok');
  } catch (err) {
    status('Import failed: ' + err.message, 'err');
  }
});

// ---------- keyboard ----------

// document shortcuts must not fire behind an open dialog (worst case:
// Delete removing layers behind the Projects modal). Esc still passes
// through — the Escape branch below is what closes them.
function anyModalOpen() {
  return ['help-modal', 'projects-modal', 'library-modal', 'texture-modal', 'carpattern-modal', 'brief-modal' /* BRIEF */, 'advisor-modal', 'ask-modal']
    .some(id => { const el = document.getElementById(id); return el && !el.hidden; });
}

window.addEventListener('keydown', (e) => {
  if ($('community').open || $('seam').open || $('ad-dialog').open || $('cal').open) return;
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (anyModalOpen() && e.key !== 'Escape' && e.key !== 'F1') return;

  if (e.code === 'Space') { spaceHeld = true; e.preventDefault(); return; }
  if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) {
    e.preventDefault();
    if (e.shiftKey) redo(); else undo();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || e.key === 'Y')) { e.preventDefault(); redo(); return; }
  if (e.key === 'Delete' || e.key === 'Backspace') { deleteSelected(); return; }
  if (e.key === 'Escape') {
    if (!askModal.hidden) { closeAsk(null); return; }
    if (!$('help-modal').hidden) { $('help-modal').hidden = true; return; }
    if (!projectsModal.hidden) { closeProjects(); return; }
    if (!$('brief-modal').hidden) { closeBrief(); return; } // BRIEF
    if (!libraryModal.hidden) { closeLibrary(); return; }
    if (!textureModal.hidden) { closeTextures(); return; }
    if (!carPatternModal.hidden) { closeCarPatternPicker(); return; }
    if (annotateMode) { setAnnotateMode(false); return; }
    if (lassoMode) { setLassoMode(false); status('Lasso cancelled.'); return; }
    if (wandMode) { setWandMode(false); return; }
    if (studioView) { setStudioView(false); return; }
    selectLayer(null); return;
  }
  if (e.key === 'w' || e.key === 'W') { setWandMode(!wandMode); return; }
  if (e.key === 'l' || e.key === 'L') { setLassoMode(!lassoMode); return; }
  if (lassoMode && e.key === 'Enter') { e.preventDefault(); lassoClose(); return; }
  if (lassoMode && e.key === 'Backspace' && lassoPts.length) {
    e.preventDefault(); lassoPts.pop();
    status(`Lasso: ${lassoPts.length} point${lassoPts.length === 1 ? '' : 's'}.`);
    draw(); return;
  }
  if (e.key === 'f' || e.key === 'F') { fitView(); return; }
  if (e.key === 's' || e.key === 'S') {
    if (e.ctrlKey || e.metaKey) { e.preventDefault(); $('btn-save').click(); return; }
    $('btn-spec-view').click(); return;
  }
  if ((e.ctrlKey || e.metaKey) && (e.key === 'g' || e.key === 'G')) {
    e.preventDefault();
    if (e.shiftKey) ungroupSelected(); else groupSelected();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && (e.key === 'd' || e.key === 'D')) {
    e.preventDefault();
    if (e.shiftKey) mirrorSelected(); else duplicateSelected();
    return;
  }
  if (e.key === 'l' || e.key === 'L') { setShineView(!shineView); return; }

  // Ctrl+↑/↓ reorder layers; Ctrl+Shift+↑/↓ send to front/back
  if ((e.ctrlKey || e.metaKey) && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    e.preventDefault();
    const dir = e.key === 'ArrowUp' ? +1 : -1;
    if (e.shiftKey) {
      const sel = selectedLayers().filter(l => !l.locked);
      const ordered = dir > 0 ? sel : [...sel].reverse();
      for (const l of ordered) moveLayerToEnd(l, dir > 0);
    } else {
      moveSelected(dir);
    }
    return;
  }

  if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
    const targets = selectedLayers().filter(l => !l.locked);
    if (!targets.length) return;
    e.preventDefault();
    const step = e.shiftKey ? 10 : 1;
    const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
    const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
    for (const l of targets) {
      l.x += dx; l.y += dy;
      if (isRegionLayer(l)) { l.rx += dx; l.ry += dy; }
    }
    syncInspector();
    markDirty();
  }
});
window.addEventListener('keyup', (e) => { if (e.code === 'Space') spaceHeld = false; });

window.addEventListener('resize', requestRender);

// ═══════════ driver variants (variants.js) + sponsor row (layout.js) ═══════════
// Everything for both features lives between these markers, apart from the
// import line at the top, one line in draw() (previewRenderDoc), one line
// each in syncInspector (ins-text-variable, syncRowButton) and syncDocUI.

// ---------- driver variants ----------
// Previewing a driver never replaces `doc`: draw() asks previewRenderDoc()
// for the doc to composite, and gets a throwaway applyVariant() copy that is
// rebuilt whenever the master changes (dirty) or is swapped out (undo/open).
let variantPreview = null; // { driverId, base, vdoc } | null

function previewRenderDoc() {
  if (!variantPreview) return doc;
  const drv = (doc.drivers || []).find(d => d.id === variantPreview.driverId);
  if (!drv) { variantPreview = null; syncDriversUI(); return doc; }
  if (variantPreview.base !== doc || dirty || !variantPreview.vdoc) {
    variantPreview.vdoc = applyVariant(doc, drv);
    variantPreview.base = doc;
  }
  return variantPreview.vdoc;
}

function setPreviewDriver(id) {
  const drv = id ? (doc.drivers || []).find(d => d.id === id) : null;
  variantPreview = drv ? { driverId: drv.id, base: null, vdoc: null } : null;
  dirty = true;           // force a re-composite without touching autosave/undo
  requestRender();
  syncDriversUI();
  if (drv) {
    status(`Previewing ${drv.name || 'driver'}${drv.number ? ' #' + drv.number : ''} — the master design is unchanged. Click Show master to go back.`);
  } else {
    status('Showing the master design.');
  }
}

const previewingDriverId = () => variantPreview ? variantPreview.driverId : null;

function driverInput(value, cls, title, onInput) {
  const inp = document.createElement('input');
  inp.type = 'text';
  inp.value = value;
  inp.spellcheck = false;
  if (cls) inp.className = cls;
  inp.title = title;
  inp.addEventListener('input', () => { onInput(inp.value); markDirty(); });
  inp.addEventListener('change', syncDriversUI);
  return inp;
}

function syncDriversUI() {
  const body = $('drivers-body');
  if (!body) return;
  if (!Array.isArray(doc.drivers)) doc.drivers = [];
  const drivers = doc.drivers;
  const focusKey = document.activeElement && document.activeElement.dataset
    ? document.activeElement.dataset.dkey : null;
  body.innerHTML = '';
  for (const d of drivers) {
    const tr = document.createElement('tr');
    tr.dataset.id = d.id;
    if (previewingDriverId() === d.id) tr.classList.add('previewing');

    const tdOn = document.createElement('td'); tdOn.className = 'dt-on';
    const on = document.createElement('input');
    on.type = 'checkbox'; on.checked = d.enabled !== false;
    on.title = 'Include in Export all drivers';
    on.addEventListener('change', () => { d.enabled = on.checked; markDirty(); syncDriversUI(); });
    tdOn.appendChild(on);

    const tdName = document.createElement('td');
    const name = driverInput(d.name, '', 'Driver name — fills text layers bound to Driver name', v => { d.name = v; });
    name.placeholder = 'Name'; name.dataset.dkey = d.id + ':name';
    tdName.appendChild(name);

    const tdNum = document.createElement('td'); tdNum.className = 'dt-num';
    const num = driverInput(d.number, 'mono', 'Car number — fills text layers bound to Driver number', v => { d.number = v; });
    num.placeholder = '#'; num.inputMode = 'numeric'; num.dataset.dkey = d.id + ':number';
    tdNum.appendChild(num);

    const tdCust = document.createElement('td'); tdCust.className = 'dt-cust';
    const cust = driverInput(d.custid, 'mono' + (d.custid && !validCustidStr(d.custid) ? ' invalid' : ''),
      'iRacing customer ID — names this driver\'s files (car_<id>.tga + car_spec_<id>.tga)', v => { d.custid = v.trim(); });
    cust.placeholder = '123456'; cust.inputMode = 'numeric'; cust.dataset.dkey = d.id + ':custid';
    tdCust.appendChild(cust);

    const tdAct = document.createElement('td'); tdAct.className = 'dt-act';
    const prev = document.createElement('button');
    prev.className = 'sm-btn preview';
    prev.textContent = previewingDriverId() === d.id ? 'Master' : 'Preview';
    prev.title = previewingDriverId() === d.id
      ? 'Back to the master design'
      : 'Show this driver\'s number and name on the canvas (the master is not changed)';
    prev.addEventListener('click', () => setPreviewDriver(previewingDriverId() === d.id ? null : d.id));
    const del = document.createElement('button');
    del.className = 'sm-btn danger icon'; del.textContent = '✕'; del.title = 'Remove this driver';
    del.addEventListener('click', () => {
      doc.drivers = doc.drivers.filter(x => x.id !== d.id);
      if (previewingDriverId() === d.id) { variantPreview = null; dirty = true; requestRender(); }
      markDirty();
      syncDriversUI();
    });
    tdAct.append(prev, del);

    tr.append(tdOn, tdName, tdNum, tdCust, tdAct);
    body.appendChild(tr);
  }
  if (focusKey) {
    const el = body.querySelector(`[data-dkey="${focusKey}"]`);
    if (el) el.focus();
  }
  const ready = exportableDrivers(drivers).length;
  $('drivers-count').textContent = drivers.length ? `${ready} of ${drivers.length} ready` : '';
  $('drivers-master').hidden = !variantPreview;
  $('drivers-export').disabled = ready === 0;
  $('drivers-table').hidden = drivers.length === 0;
  const hint = $('drivers-hint');
  if (!drivers.length) {
    hint.innerHTML = 'Bind text layers to <b>Driver number</b> / <b>Driver name</b> (inspector → Text → Variable), add each driver here, then export once for everyone.';
  } else if (!hasVariables(doc)) {
    hint.textContent = 'No text layer is bound to a variable yet — every driver would get the same artwork. Select a text layer and set Variable in the inspector.';
  } else if (!ready) {
    hint.textContent = 'Tick a driver and give them a numeric Cust ID to export.';
  } else {
    const where = $('btn-save-iracing').disabled ? 'downloaded one by one' : 'written to the linked paints folder';
    hint.textContent = `Export all drivers renders ${ready} set${ready === 1 ? '' : 's'} of files, ${where}.`;
  }
}

$('drivers-add').addEventListener('click', () => {
  if (!Array.isArray(doc.drivers)) doc.drivers = [];
  const d = newDriver();
  doc.drivers.push(d);
  markDirty();
  $('drivers-panel').open = true;
  syncDriversUI();
  const el = $('drivers-body').querySelector(`[data-dkey="${d.id}:name"]`);
  if (el) el.focus();
});

$('drivers-master').addEventListener('click', () => setPreviewDriver(null));

// Render + write every enabled driver through the same export path the single
// Save/Export buttons use. The master doc is never modified: each driver gets
// its own applyVariant() copy. The engine's shared render canvases end up
// holding the last variant, so the viewport is re-composited afterwards.
async function exportAllDrivers() {
  const list = exportableDrivers(doc.drivers);
  if (!list.length) { status('Add a driver with a numeric Cust ID and tick it first.', 'err'); return; }
  const btn = $('drivers-export');
  btn.disabled = true;
  let handle = null;
  try { handle = await effectivePaintsDir({ requestIfNeeded: false }); } catch { handle = null; }
  const total = list.length;
  const written = [];
  const failed = [];
  try {
    for (let i = 0; i < total; i++) {
      const drv = list[i];
      const [paintName, specName] = paintFilenames(drv.custid);
      status(`${i + 1} of ${total}: ${paintName}`);
      await new Promise(r => setTimeout(r, 0)); // let the status line paint
      try {
        const vdoc = applyVariant(doc, drv);
        const paint = exportPaintCanvas(renderPaint(vdoc));
        assertExportable(paint);
        const paintBlob = canvasToTGA(paint);
        let specBlob = null;
        if (specName) {
          const spec = renderSpec(vdoc);
          assertExportable(spec);
          specBlob = canvasToTGA(spec, { alpha: true });
        }
        if (handle) {
          await backupOriginals(handle, drv.custid);
          await persist.writeFileToFolder(handle, paintName, paintBlob);
          if (specBlob) await persist.writeFileToFolder(handle, specName, specBlob);
        } else {
          downloadBlob(paintBlob, paintName);
          if (specBlob) {
            await new Promise(r => setTimeout(r, 300)); // back-to-back downloads get dropped
            downloadBlob(specBlob, specName);
          }
        }
        written.push(paintName);
      } catch (err) {
        failed.push(`${drv.name || drv.custid}: ${err.message}`);
      }
    }
  } finally {
    btn.disabled = false;
    dirty = true;      // shared render canvases hold the last variant
    requestRender();
  }
  const where = handle ? 'written to the paints folder' : 'downloaded';
  if (failed.length) {
    status(`${written.length} of ${total} driver${total === 1 ? '' : 's'} ${where}; failed — ${failed.join('; ')}`, 'err');
  } else {
    const dl = handle ? '' : ' If only some files arrived, allow automatic downloads for this site (address-bar icon) and run it again.';
    status(`${written.length} driver${written.length === 1 ? '' : 's'} ${where}: ${written.join(', ')}.${dl}`, 'ok');
  }
}
$('drivers-export').addEventListener('click', exportAllDrivers);
// Share the driver brief form: one click copies a paste-ready message (or opens
// the phone share sheet), so the link never has to be typed out per driver.
$('drivers-share').addEventListener('click', async () => {
  const url = new URL('brief.html', location.href).href;
  const team = (doc.name && doc.name !== 'untitled livery') ? ` for ${doc.name}` : '';
  const msg = `Fill in your livery brief${team}: ${url}
Takes two minutes — colours or a mood, style, finish, your number and any logos. Send me the file it downloads.`;
  if (navigator.share && /Mobi|Android/i.test(navigator.userAgent)) {
    try { await navigator.share({ title: 'Livery brief form', text: msg, url }); return; } catch { /* cancelled — fall through to copy */ }
  }
  try {
    await navigator.clipboard.writeText(msg);
    status('Brief form message copied — paste it to your drivers.', 'ok');
  } catch {
    window.prompt('Copy this message for your drivers:', msg);
  }
});

$('ins-text-variable').addEventListener('change', () => {
  const sel = selectedLayer();
  if (!sel || sel.type !== 'text') return;
  sel.variable = $('ins-text-variable').value || null;
  markDirty();
  syncDriversUI();
});

// ---------- sponsor row ----------
// Row = 2+ raster layers (image / text) distributed along a line with equal
// *optical* size. Corner-pinned layers are skipped: a warped quad has no
// single scale to set.
function rowCandidates() {
  return selectedLayers().filter(l =>
    (l.type === 'image' || l.type === 'text') && l.img && !l.locked && !(l.corners && l.corners.length === 4));
}

function rowZoneRect() {
  const first = rowCandidates()[0];
  if (!first || !doc.regionMap) return null;
  const r = regionAt(doc.regionMap, first.x, first.y);
  return r ? { x: r.x, y: r.y, w: r.w, h: r.h, name: r.name || r.id } : null;
}

function syncRowButton() {
  const n = rowCandidates().length;
  $('ins-row').disabled = n < 2;
  if (n < 2) $('ins-row-panel').hidden = true;
  if (!$('ins-row-panel').hidden) syncRowPanel();
}

function syncRowPanel() {
  const n = rowCandidates().length;
  const zone = rowZoneRect();
  const zoneCb = $('ins-row-zone');
  zoneCb.disabled = !zone;
  if (!zone) zoneCb.checked = false;
  zoneCb.parentElement.title = zone
    ? `Fit the row into the "${zone.name}" zone instead of the selection's own box`
    : 'Needs a region map with a zone under the first selected layer';
  $('ins-row-hint').textContent = `${n} layers → ${zoneCb.checked && zone ? `zone "${zone.name}"` : 'the selection\'s box'}. Rotation and skew are reset; sizes match by visible pixels, not canvas size.`;
}

$('ins-row').addEventListener('click', () => {
  const panel = $('ins-row-panel');
  panel.hidden = !panel.hidden;
  if (!panel.hidden) syncRowPanel();
});
$('ins-row-close').addEventListener('click', () => { $('ins-row-panel').hidden = true; });
for (const id of ['ins-row-dir', 'ins-row-gap', 'ins-row-align', 'ins-row-zone']) {
  $(id).addEventListener('change', syncRowPanel);
}

// optical boxes are per-raster, so cache them by img (text layers get a new
// img on every edit, which naturally invalidates the entry)
const opticalCache = new WeakMap();
function opticalBox(img) {
  let b = opticalCache.get(img);
  if (!b) { b = measureOptical(img); opticalCache.set(img, b); }
  return b;
}

function applyRow() {
  const layers = rowCandidates();
  if (layers.length < 2) { status('Select two or more image or text layers first.', 'err'); return; }
  const direction = $('ins-row-dir').value;
  // keep the user's current order along the row
  layers.sort((a, b) => direction === 'vertical' ? a.y - b.y : a.x - b.x);
  const zone = $('ins-row-zone').checked ? rowZoneRect() : null;
  const rect = zone || cornersRect(layers.map(layerCorners));
  if (!rect || rect.w < 1 || rect.h < 1) { status('The selection has no area to lay out in.', 'err'); return; }
  const items = layers.map(l => {
    const o = opticalBox(l.img);
    return { id: l.id, w: l.img.width, h: l.img.height, ox: o.x, oy: o.y, ow: o.w, oh: o.h, flipH: !!l.flipH, flipV: !!l.flipV };
  });
  const placed = layoutRow(items, rect, {
    direction, gap: $('ins-row-gap').value, align: $('ins-row-align').value,
  });
  // positions are applied directly — snapping only runs during pointer drags
  for (const p of placed) {
    const l = layers.find(x => x.id === p.id);
    l.x = p.x; l.y = p.y; l.scale = p.scale; l.scaleY = null;
    l.rotation = 0; l.skewX = 0; l.skewY = 0;
  }
  syncInspector();
  markDirty(); // one settled edit → one undo step
  status(`Row: ${layers.length} layers lined up ${direction === 'vertical' ? 'top to bottom' : 'left to right'} in ${zone ? `zone "${zone.name}"` : 'the selection box'}.`, 'ok');
}
$('ins-row-apply').addEventListener('click', applyRow);
// ═══════════ /driver variants + sponsor row ═══════════

// ---------- boot ----------

// ── Showroom: cinematic reveal videos ────────────────────────────────────────
let showroomRun = null;

function showroomTitle() {
  return $('showroom-title').value.trim() || 'My Livery';
}

function runShowroom(record) {
  if (showroomRun) showroomRun.cancel();
  $('showroom-status').textContent = record ? 'recording…' : 'previewing…';
  $('showroom-record').disabled = record;
  showroomRun = playShowroom(
    $('showroom-canvas'), renderPaint(doc), renderSpec(doc),
    showroomTitle(), record,
    () => {
      $('showroom-status').textContent = record ? 'saving…' : 'done — Replay or Record & save';
      $('showroom-record').disabled = false;
    });
  if (record) {
    showroomRun.blob.then((blob) => {
      if (!blob) return;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = showroomTitle().replace(/[^\w\- ]+/g, '').replace(/\s+/g, '-').toLowerCase()
        + '-reveal.webm';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      $('showroom-status').textContent = 'saved — drop the .webm straight into Discord';
      status('Showroom reveal saved.', 'ok');
    });
  }
}

$('btn-showroom').addEventListener('click', () => {
  if (!showroomSupported()) {
    status('Showroom needs WebGL and MediaRecorder — this browser lacks one of them.', 'danger');
    return;
  }
  $('showroom-overlay').hidden = false;
  runShowroom(false);
});
$('showroom-replay').addEventListener('click', () => runShowroom(false));
$('showroom-record').addEventListener('click', () => runShowroom(true));
$('showroom-close').addEventListener('click', () => {
  if (showroomRun) showroomRun.cancel();
  $('showroom-overlay').hidden = true;
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('showroom-overlay').hidden) {
    if (showroomRun) showroomRun.cancel();
    $('showroom-overlay').hidden = true;
  }
});

(async function boot() {
  buildMaterialGrid();
  initAdvisor(() => doc);   // Livery Advisor reads the live doc on demand

  if (!lightSweepSupported()) {
    $('btn-shine-view').disabled = true;
    $('btn-shine-view').title = 'Shine preview needs WebGL';
  }
  if (!studioSupported()) {
    $('btn-studio-view').disabled = true;
    $('btn-studio-view').title = 'Studio preview needs WebGL';
  }

  const savedCustid = await persist.loadSetting('custid').catch(() => null);
  if (savedCustid) $('custid').value = savedCustid;
  // pre-v0.31 stored Custom Number as a global setting; it now lives in the doc
  const legacyCustomNum = await persist.loadSetting('customNumber').catch(() => null);
  const liveSync = await persist.loadSetting('liveSync').catch(() => null);
  if (liveSync && persist.fsSupported()) $('live-sync').checked = true;
  const tpGuard = await persist.loadSetting('tpGuard').catch(() => null);
  if (tpGuard && persist.fsSupported()) { $('tp-guard').checked = true; setTpGuard(true); }

  let auto = await persist.loadAutosave().catch(() => null);
  if (typeof auto === 'string') { try { auto = JSON.parse(auto); } catch { auto = null; } }
  if (auto && (auto.layers?.length || auto.template || auto.baseColor !== '#1a6cff')) {
    try {
      doc = await deserializeDoc(auto);
      // migrate the legacy global Custom Number into a doc that predates the field
      if (legacyCustomNum && !('customNumber' in auto)) doc.customNumber = true;
      status('Restored autosaved project.');
    } catch { /* corrupt autosave — start fresh */ }
  }

  // the autosaved doc wins (crash recovery), but re-associate it with the
  // project it was writing through to so the link survives a browser restart
  const savedProject = await persist.loadSetting('currentProject').catch(() => null);
  if (savedProject) {
    const entry = (await persist.listProjects().catch(() => [])).find(p => p.id === savedProject);
    // set directly — setCurrentProject would redundantly re-save the setting
    if (entry) {
      currentProjectId = entry.id;
      $('current-project-label').textContent = entry.name;
    } else {
      persist.saveSetting('currentProject', null).catch(() => {}); // project was deleted
    }
  }

  afterDocLoad();
  wireSetup($,startStudio,path=>{
    if(path==='vision'){
      designDialog.close();
      $('seam-open').click();
      return;
    }
    if(path==='plan')selectDesignMode('vectors');
    else if(designMode==='vectors')selectDesignMode('illustration');
    if(path==='plan'){
      $('ai-source').value='ollama';
      resetAI();
      $('ai-prompt').focus();
    } else {
      $('art-brief').focus();
      artMessage('Checkpoint selected. Try one scene first or generate all four.');
    }
  });
  await refreshFsStatus();
})();

// ---------- service worker (offline shell + update notice) ----------
// sw.js precaches the app shell under a versioned cache; bump its VERSION
// together with #app-version on every deploy. Registered with a relative
// path so the scope resolves correctly under the /clearcoat/ subpath.

if ('serviceWorker' in navigator) {
  let swReloaded = false; // guard against controllerchange reload loops
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (swReloaded) return;
    swReloaded = true;
    location.reload();
  });

  const showUpdateToast = (worker) => {
    if (document.getElementById('sw-update-toast')) return;
    const toast = document.createElement('div');
    toast.id = 'sw-update-toast';

    const msg = document.createElement('span');
    msg.textContent = 'New version ready —';

    const reload = document.createElement('button');
    reload.className = 'sm-btn';
    reload.textContent = 'Reload';
    reload.addEventListener('click', () => {
      reload.disabled = true;
      worker.postMessage({ type: 'SKIP_WAITING' }); // activation fires controllerchange → reload
    });

    const dismiss = document.createElement('button');
    dismiss.className = 'sm-btn icon';
    dismiss.title = 'Dismiss — the update applies next visit';
    dismiss.textContent = '✕';
    dismiss.addEventListener('click', () => toast.remove());

    toast.append(msg, reload, dismiss);
    document.body.appendChild(toast);
  };

  window.addEventListener('load', async () => {
    try {
      const reg = await navigator.serviceWorker.register('./sw.js');
      // update already downloaded and parked while we weren't looking
      if (reg.waiting && navigator.serviceWorker.controller) showUpdateToast(reg.waiting);
      reg.addEventListener('updatefound', () => {
        const worker = reg.installing;
        if (!worker) return;
        worker.addEventListener('statechange', () => {
          // 'installed' with an existing controller = an update is waiting
          // (without a controller it's the very first install — no toast)
          if (worker.state === 'installed' && navigator.serviceWorker.controller) showUpdateToast(worker);
        });
      });
    } catch { /* blocked or unsupported — the app works fine without it */ }
  });
}

// ---------- BRIEF → livery (js/brief.js) ----------
// BRIEF BEGIN
// A driver's .brief.json → three panel-correct candidates in a dialog. All
// the planning/building logic is in brief.js; this block is file handling,
// the cards, and the one-undo-step swap into the live doc.

// The pattern catalogue (patterns.js) is built separately and may not be
// present yet — wire it when it is. The carpattern layer type self-wires in
// brief.js from engine.js's exports.
import('./patterns.js')
  .then(m => briefLib.wireAdapter({ loadCatalog: m.loadCatalog, getPattern: m.getPattern, patternRank: m.patternRank }))
  .catch(() => { /* no catalogue module yet — candidates use a plain base coat */ });

const briefModal = $('brief-modal');
let briefState = null; // { brief, seed, catalog, plans, docs, assets, busy, gen }

function briefCarSlug() {
  return doc.patternCar || briefLib.slugCar(doc.regionMap && doc.regionMap.car);
}

async function openBriefFile(file) {
  try {
    const brief = briefLib.parseBrief(await file.text());
    await showBrief(brief);
  } catch (err) {
    status('Could not read that brief: ' + (err.message || 'unknown error'), 'err');
  }
}

$('btn-brief').addEventListener('click', () => $('file-brief').click());
$('brief-load').addEventListener('click', () => $('file-brief').click());
$('file-brief').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) await openBriefFile(file);
});
$('brief-sample').addEventListener('click', async (e) => {
  e.preventDefault();
  try {
    const res = await fetch('samples/opmo-sample.brief.json');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    await showBrief(briefLib.parseBrief(await res.text()));
  } catch (err) {
    status('Could not load the sample brief: ' + (err.message || 'unknown error'), 'err');
  }
});
$('brief-close').addEventListener('click', closeBrief);
briefModal.addEventListener('click', (e) => { if (e.target === briefModal) closeBrief(); });
$('brief-regen').addEventListener('click', () => {
  if (!briefState || briefState.busy) return;
  briefState.seed++;
  generateBriefCandidates();
});

function closeBrief() { briefModal.hidden = true; }

async function showBrief(brief) {
  briefState = { brief, seed: 0, catalog: null, plans: [], docs: [], assets: null, busy: false, gen: 0 };
  renderBriefMeta(brief);
  $('brief-cards').innerHTML = '';
  $('brief-warn').hidden = true;
  briefModal.hidden = false;
  try { briefState.catalog = await briefLib.adapter.loadCatalog(briefCarSlug()); } catch { briefState.catalog = null; }
  renderBriefWarnings();
  await generateBriefCandidates();
}

function renderBriefMeta(brief) {
  const pal = briefLib.resolvePalette(brief);
  const el = $('brief-meta');
  el.innerHTML = '';
  const item = (k, v) => {
    const d = document.createElement('div');
    const kk = document.createElement('span'); kk.className = 'k'; kk.textContent = k;
    d.appendChild(kk);
    if (typeof v === 'string') d.appendChild(document.createTextNode(v || '—')); else d.appendChild(v);
    el.appendChild(d);
    return d;
  };
  const drv = [brief.driver.name, brief.driver.number && '#' + brief.driver.number, brief.driver.custid && `(ID ${brief.driver.custid})`]
    .filter(Boolean).join(' ');
  item('Driver', drv);
  item('Team', brief.team);
  item('Car', brief.car);
  const sw = document.createElement('span'); sw.className = 'brief-swatches';
  for (const c of [pal.primary, pal.secondary, pal.accent]) {
    const i = document.createElement('i'); i.style.background = c; i.title = c; sw.appendChild(i);
  }
  const palWrap = document.createElement('span');
  palWrap.append(sw, document.createTextNode(` ${brief.palette.mood ? brief.palette.mood + ' · ' : ''}${brief.style} · ${brief.finish}`));
  item('Look', palWrap);
  item('Logos', brief.logos.length ? brief.logos.map(l => l.name).join(', ') : 'none');
  if (brief.notes) item('Notes', brief.notes).classList.add('notes');
}

function renderBriefWarnings() {
  const st = briefState;
  const el = $('brief-warn');
  const warns = st ? briefLib.briefWarnings(st.brief, { regionMap: doc.regionMap, catalog: st.catalog, patternCar: doc.patternCar }) : [];
  el.innerHTML = '';
  for (const w of warns) { const p = document.createElement('p'); p.textContent = w; el.appendChild(p); }
  el.hidden = !warns.length;
}

// logos + pattern rasters the plans need; a logo that fails to load is
// skipped rather than failing the whole brief
async function briefAssets(brief, plans, catalog) {
  const logoImages = [];
  for (const logo of brief.logos) {
    try { logoImages.push(await loadImage(logo.src)); } catch { logoImages.push(null); }
  }
  const patternImages = {};
  for (const id of new Set(plans.map(p => p.patternId).filter(Boolean))) {
    try {
      const pat = briefLib.adapter.getPattern(catalog, id);
      const src = pat && (pat.blob instanceof Blob ? URL.createObjectURL(pat.blob) : pat.src);
      if (src) patternImages[id] = await loadImage(src);
    } catch { /* no raster — the plan falls back to a plain base */ }
  }
  return { regionMap: doc.regionMap, logoImages, patternImages, patternCar: doc.patternCar || null };
}

// the live doc's template context rides along so zones and wireframe stay put
function carryTemplate(built) {
  built.template = doc.template;
  built.paintMask = doc.paintMask;
  built.templateOpacity = doc.templateOpacity;
  built.templateColor = doc.templateColor;
  built.templateBold = doc.templateBold;
  built.target = doc.target;
  return built;
}

function briefCard(plan, i) {
  const card = document.createElement('div');
  card.className = 'brief-card';
  card.dataset.index = i;
  const preview = document.createElement('div'); preview.className = 'preview';
  const c = document.createElement('canvas'); c.width = c.height = 384;
  const spin = document.createElement('div'); spin.className = 'spinner'; spin.textContent = 'rendering…';
  preview.append(c, spin);
  const title = document.createElement('div'); title.className = 'title';
  const t = document.createElement('span'); t.textContent = `Candidate ${i + 1}`;
  const meta = document.createElement('span'); meta.className = 'meta';
  meta.textContent = (plan.patternId ? `pattern ${plan.patternId}` : 'plain base') + ` · ${plan.finish}`;
  title.append(t, meta);
  const use = document.createElement('button');
  use.className = 'sm-btn accent use'; use.textContent = 'Use this'; use.disabled = true;
  use.title = 'Replace the canvas with this candidate (one undo step)';
  use.addEventListener('click', () => useBriefCandidate(i));
  card.append(preview, title, use);
  return card;
}

async function generateBriefCandidates() {
  const st = briefState;
  if (!st) return;
  const gen = ++st.gen;
  st.busy = true;
  $('brief-regen').disabled = true;
  const cards = $('brief-cards');
  cards.innerHTML = '';
  st.plans = briefLib.planCandidates(st.brief, st.catalog, doc.regionMap, 3, { seed: st.seed });
  st.docs = [];
  const els = st.plans.map((plan, i) => { const el = briefCard(plan, i); cards.appendChild(el); return el; });
  st.assets = await briefAssets(st.brief, st.plans, st.catalog);
  for (let i = 0; i < st.plans.length; i++) {
    if (gen !== st.gen) return; // a newer run took over
    await new Promise(r => setTimeout(r, 0)); // let the spinner paint
    const el = els[i];
    try {
      const built = carryTemplate(briefLib.buildDoc(st.plans[i], st.brief, st.assets));
      st.docs[i] = built;
      const src = renderPaint(built);
      const c = el.querySelector('canvas');
      const cctx = c.getContext('2d');
      cctx.drawImage(src, 0, 0, c.width, c.height);
      // the wireframe over the paint, as in the viewport, so panels read
      const ov = templateOverlay(built);
      if (ov) {
        cctx.save();
        cctx.globalAlpha = Math.min(1, built.templateOpacity * 0.8);
        cctx.globalCompositeOperation = ov.multiply ? 'multiply' : 'source-over';
        cctx.drawImage(ov.img, 0, 0, c.width, c.height);
        cctx.restore();
      }
      el.querySelector('.spinner').remove();
      el.classList.add('ready');
      el.querySelector('.use').disabled = false;
    } catch (err) {
      el.querySelector('.spinner').textContent = 'Failed: ' + (err.message || 'render error');
    }
  }
  // the engine's shared paint canvas now holds the last candidate
  dirty = true;
  requestRender();
  st.busy = false;
  $('brief-regen').disabled = false;
}

function useBriefCandidate(i) {
  const st = briefState;
  if (!st || !st.docs[i]) return;
  if (doc.layers.length && !confirm('Replace the current livery with this candidate? Undo brings the current one back.')) return;
  // build afresh so the preview doc and the live doc never share layer objects
  const fresh = carryTemplate(briefLib.buildDoc(st.plans[i], st.brief, st.assets));
  // keep drivers already in the table that the brief doesn't cover
  const have = new Set(fresh.drivers.map(d => d.custid));
  for (const d of (doc.drivers || [])) if (!have.has(d.custid)) fresh.drivers.push(d);
  fresh.name = doc.name && doc.name !== 'untitled livery' ? doc.name : fresh.name;
  doc = fresh;
  afterDocLoad(); // syncDocUI + markDirty + ONE history snapshot (no history reset — undo returns to the old doc)
  closeBrief();
  const drv = fresh.drivers.length ? ` Driver row for ID ${fresh.drivers[0].custid} is ready in the Drivers panel.` : '';
  status(`Candidate ${i + 1} is on the canvas — ${fresh.layers.length} layers.${drv}`, 'ok');
}
// BRIEF END

// AutoDesign builds isolated candidates. Only Apply touches project state.
import { collections, composeDesign } from './autodesign.js';
const designDialog = $('ad-dialog');
const designCards = collections.map(({ name, colors }, i) => {
  const card = document.createElement('article');
  card.innerHTML = `<h3></h3><canvas width="640" height="640"></canvas>
    <div class="ad-palette"></div>
    <div class="ad-actions"><button class="sm-btn">Vary</button>
      <button class="sm-btn">Apply design</button></div>`;
  card.querySelector('h3').textContent = name;
  const canvas = card.querySelector('canvas');
  canvas.setAttribute('aria-label', name + ' paint sheet');
  const ctx = canvas.getContext('2d');
  const palette = card.querySelector('.ad-palette');
  const inputs = colors.map((color,j) => {
    const input = document.createElement('input');
    input.type = 'color';
    input.value = color;
    input.title = name + ' · ' + ['Base','Secondary','Detail','Trim'][j];
    input.setAttribute('aria-label', input.title);
    input.addEventListener('change', preview);
    palette.append(input);
    return input;
  });
  let seed = 1, candidate;
  function preview() {
    candidate = composeDesign(i, seed, inputs.map(el => el.value), $('ad-layout').value);
    ctx.save();
    ctx.scale(canvas.width / SIZE,canvas.height / SIZE);
    ctx.fillStyle = candidate.baseColor;
    ctx.fillRect(0,0,SIZE,SIZE);
    for (const layer of candidate.layers) drawLayer(ctx,layer);
    const overlay = templateOverlay(doc);
    if (overlay) {
      ctx.globalAlpha = doc.templateOpacity * .55;
      ctx.globalCompositeOperation = overlay.multiply ? 'multiply' : 'source-over';
      ctx.drawImage(overlay.img,0,0,SIZE,SIZE);
    }
    ctx.restore();
  }
  function vary() { seed = Math.floor(Math.random()*4294967296); preview(); }
  const [reroll,apply] = card.querySelectorAll('button');
  reroll.setAttribute('aria-label','Vary ' + name);
  apply.setAttribute('aria-label','Apply ' + name);
  reroll.onclick = vary;
  apply.onclick = () => {
    applyDesign(candidate, name);
  };
  $('ad-cards').append(card);
  return {preview,vary};
});
function applyDesign(candidate,name) {
    const keep = $('ad-keep').checked;
    if (!keep && doc.layers.length && !confirm('Replace all existing layers? Undo restores them.')) return;
    captureHistory();
    doc = {...doc, ...candidate, layers: [...candidate.layers, ...(keep ? doc.layers : [])],
      groups: keep ? doc.groups : []};
    designDialog.close();
    afterDocLoad();
    status(name + ' · ' + candidate.layers.length + ' editable artwork layers added.', 'ok');
}
function updateDesigns() {
  resetAI();
  $('ad-note').textContent = ($('ad-layout').value === 'p217'
    ? 'P217 layout · nose right. Check panel seams in the sim.'
    : 'Generic layout · adjust artwork to your car’s panels.') +
    ' Previews show new paint only. Select a swatch to change its color.';
  designCards.forEach(c => c.preview());
}
$('btn-autodesign').onclick = () => {
  const car = doc.patternCar || doc.regionMap?.car;
  $('ad-layout').value = (car && !/p217/i.test(car)) || doc.target !== 'car' ? 'sheet' : 'p217';
  $('ad-keep').checked = true;
  $('ad-keep').disabled = !doc.layers.length;
  updateDesigns();
  designDialog.showModal();
};
$('ad-layout').onchange = () => {updateDesigns(); previewArt();};
$('ad-roll').onclick = () => designCards.forEach(c => c.vary());
$('ad-close').onclick = () => designDialog.close();

import {generate,buildAI} from './design-ai.js';
let aiRun, aiResult;
function paintAI(){
    const result=aiResult;
    result.design=buildAI(result.plan,$('ad-layout').value,$('ai-trim').checked);
    const c=$('ai-output').querySelector('canvas'), ctx=c.getContext('2d');
    ctx.setTransform(c.width/SIZE,0,0,c.height/SIZE,0,0);
    ctx.fillStyle=result.design.baseColor;ctx.fillRect(0,0,SIZE,SIZE);
    for(const l of result.design.layers) drawLayer(ctx,l);
    $('ai-name').textContent=result.plan.name;
    $('ai-layers').textContent=result.design.layers.map(l=>l.name).join(' · ');
    $('ai-output').hidden=false;
}
$('ai-trim').onchange=()=>{if(aiResult)paintAI();};
const aiStatus = text => { $('ai-message').textContent=text; };
function resetAI() {
  aiRun?.abort();
  aiRun = aiResult = null;
  $('ai-output').hidden=true;
  $('ai-create').textContent='Generate with AI';
  const desktop=$('ai-source').value==='ollama';
  $('ai-model').hidden=!desktop;
  aiStatus(desktop?'Uses local Ollama on port 11434. Enter a downloaded model name.':
    globalThis.LanguageModel?'Runs on this device. Your browser may download a model on first use.':
    'Browser AI unavailable here. Choose Ollama or use the procedural collections below.');
}
$('ai-source').onchange=resetAI;
designDialog.addEventListener('close',resetAI);
$('ai-use').onclick=()=>applyDesign(aiResult.design,aiResult.plan.name);
$('ai-create').onclick=async()=>{
  if(aiRun){ resetAI();return; }
  const brief=$('ai-prompt').value.trim();
  if(!brief) {aiStatus('Enter a design idea first.');return;}
  const run=aiRun=new AbortController();
  $('ai-create').textContent='Cancel';
  $('ai-use').disabled=true;
  aiStatus('Checking local model…');
  try {
    const result=await generate({source:$('ai-source').value,model:$('ai-model').value.trim(),brief,
      layout:$('ad-layout').value,signal:run.signal,previous:aiResult?.plan,lock:$('ai-lock').checked,
      progress:text=>{if(aiRun===run)aiStatus(text);}});
    if(run!==aiRun) return;
    result.brief=aiResult?.brief||brief;
    aiResult=result;
    paintAI();
    $('ai-prompt').value='';
    aiStatus('Enter another instruction to refine this design. Close AutoDesign to start fresh.');
  } catch(err) {
    if(run===aiRun) aiStatus(err.message==='Failed to fetch'?'Could not reach Ollama. Check local access and the allowed site origin.':err.message);
  } finally {
    if(aiRun===run){
      aiRun=null;
      $('ai-create').textContent=aiResult?'Refine with AI':'Generate with AI';
      $('ai-use').disabled=false;
    }
  }
};

import {panels,wirePanels,drawGrid,scan,center} from './calibrate.js';
const cal=$('cal');
let detected,views,libraryCar;
const note=text=>{ $('cal-message').textContent=text; };
function gridCanvas(){
  const c=document.createElement('canvas');
  c.width=c.height=SIZE;drawGrid(c.getContext('2d'));return c;
}
function drawCalibration(){
  const canvas=$('cal-map'),ctx=canvas.getContext('2d');
  ctx.setTransform(canvas.width/SIZE,0,0,canvas.height/SIZE,0,0);
  ctx.fillStyle='#12161e';ctx.fillRect(0,0,SIZE,SIZE);
  if(doc.paintMask){
    ctx.globalAlpha=.35;ctx.drawImage(doc.paintMask,0,0,SIZE,SIZE);ctx.globalAlpha=1;
  } else if(!doc.template) ctx.drawImage(gridCanvas(),0,0,SIZE,SIZE);
  if(doc.template){
    ctx.globalAlpha=.42;
    ctx.drawImage(doc.template.img,0,0,SIZE,SIZE);
    ctx.globalAlpha=1;
  }
  ctx.lineWidth=4;ctx.font='bold 32px sans-serif';
  for(const r of detected.regions){
    ctx.strokeStyle=r.mirror?'#38c5c0':'#ffc375';
    ctx.strokeRect(r.x,r.y,r.w,r.h);
    ctx.fillStyle='#fff';ctx.fillText(r.name.replace(/^Panel /,''),r.x+6,r.y+33,Math.max(1,r.w-10));
  }
  for(const view of views) for(const tag of view.tags){
    const [x,y]=center(tag.id);
    ctx.fillStyle='#ff6100';ctx.fillRect(x-13,y-13,26,26);
  }
  $('cal-export').disabled=!views.length&&!detected.regions.length;
}
$('cal-open').onclick=()=>{
  views=[];
  libraryCar=null;
  const mask=doc.paintMask;
  let wire;
  if(doc.template){
    const c=document.createElement('canvas');
    c.width=c.height=SIZE;
    const ctx=c.getContext('2d');
    ctx.drawImage(doc.template.img,0,0,SIZE,SIZE);
    wire=wirePanels(ctx.getImageData(0,0,SIZE,SIZE));
  }
  const useWire=wire && wire.regions.length>=2;
  detected=useWire?wire:mask?panels(mask.getContext('2d').getImageData(0,0,mask.width,mask.height)):
    {regions:[],pairs:[],at:()=>null};
  $('cal-summary').textContent=useWire||mask?
    (useWire?'Wireframe · ':'Mask · ')+
    detected.regions.length+' candidate panels · '+detected.pairs.length+' probable vertical mirror pairs':
    'Load a PSD with a Mask layer to detect panels. The grid and screenshot reader also work without a mask.';
  $('cal-apply').disabled=!detected.regions.length;
  note('Only complete tags can be matched. Screenshots stay on this device.');
  drawCalibration();cal.showModal();
};
function openCalibration(data){
  views=data.views;
  libraryCar=data.car;
  detected={regions:data.regions,at:(x,y)=>regionAt(data,x,y)};
  $('cal-summary').textContent=libraryCar+' · '+data.regions.length+' panels · '+views.length+' grid views';
  $('cal-apply').disabled=!data.regions.length;
  note('Compare the outlines with your template. Add panels keeps existing labels. Orange dots mark saved grid matches.');
  drawCalibration();
  cal.showModal();
}
$('cal-close').onclick=()=>cal.close();
$('cal-download').onclick=()=>downloadBlob(canvasToTGA(gridCanvas()),'clearcoat-calibration.tga');
$('cal-files').onchange=async e=>{
  const files=Array.from(e.target.files),batch=views;
  e.target.value='';
  for(const file of files){
    let img;
    try {
      img=await createImageBitmap(file);
      if(batch!==views) return;
      const canvas=document.createElement('canvas');
      const ratio=Math.min(1,4096/Math.max(img.width,img.height));
      canvas.width=Math.round(img.width*ratio); canvas.height=Math.round(img.height*ratio);
      const ctx=canvas.getContext('2d');
      ctx.drawImage(img,0,0,canvas.width,canvas.height);
      const tags=scan(ctx.getImageData(0,0,canvas.width,canvas.height)).map(tag=>{
        const uv=center(tag.id);
        return {...tag,uv,panel:detected.at(...uv)?.id||null};
      });
      if(tags.length) views.push({width:canvas.width,height:canvas.height,tags});
      note(views.length+' views retained · '+tags.length+' tags in latest image. '+(tags.length?
        'Orange dots show matches. Export before closing.':'Zoom in on the coded paint and try again.'));
      drawCalibration();
    } catch(err) {note('Could not read screenshot. '+err.message);}
    finally {img?.close();}
  }
};
$('cal-export').onclick=()=>{
  const data={format:'clearcoat-measurements/1',size:SIZE,car:libraryCar||doc.regionMap?.car||doc.patternCar,
    regions:detected.regions,views};
  downloadBlob(new Blob([JSON.stringify(data)],{type:'application/json'}),'clearcoat-measurements.json');
};
$('cal-apply').onclick=()=>{
  const map=doc.regionMap||createRegionMap(libraryCar||doc.patternCar||'Template');
  if(libraryCar && (doc.regionMap || doc.patternCar) && (doc.regionMap?.car||doc.patternCar)!==libraryCar &&
    !confirm('Add '+libraryCar+' panels to the current car '+(doc.regionMap?.car||doc.patternCar)+'? Only continue if these are the same car.'))return;
  const additions=detected.regions.filter(r=>!regionById(map,r.id));
  if(!additions.length){note('These panel IDs are already present.');return;}
  const ids=new Set(additions.map(r=>r.id));
  const regions=additions.map(r=>ids.has(r.mirror)?r:{...r,mirror:undefined,mirrorKind:undefined});
  captureHistory();
  applyRegionMap({...map,regions:[...regions,...map.regions]});
  captureHistory();
  setRegionsView(true);
  note('Added '+regions.length+' panel bounds. Existing sponsor and number zones take priority.');
};
$('cal-return').onclick=async()=>{
  if(doc.target!=='car'||$('btn-save-iracing').disabled||!/^\d+$/.test($('custid').value.trim())) return note('Close this panel, enter your iRacing ID and link your car folder.');
  if(confirm('Write your current paint and spec to the linked iRacing folder?'))
    note(await saveToiRacing()?'Design written. Check the matching car in the showroom.':'Could not save. Check folder access.');
};
$('cal-send').onclick=async()=>{
  const id=$('custid').value.trim();
  if(doc.target!=='car'||!/^\d+$/.test(id)||$('btn-save-iracing').disabled)
    return note('Set the target to Car, enter an iRacing ID and link the paints folder first.');
  if($('live-sync').checked||$('tp-guard').checked||liveSyncBusy||tpGuardBusy)
    return note('Switch off Live and TP Guard and wait for writes to finish before sending the grid.');
  try{
    const handle=await effectivePaintsDir({requestIfNeeded:true});
    if(!handle || ($('paints-car').value && handle.name!==$('paints-car').value)) return note('Check your selected car folder and permissions.');
    const [name]=paintFilenames(id);
    if(!confirm('Replace '+handle.name+'/'+name+' with the calibration grid? Your project and spec remain unchanged. Use Send current design to repaint the car.')) return;
    let file;
    try {file=await (await handle.getFileHandle(name)).getFile();}
    catch(err){if(err.name!=='NotFoundError') throw err;}
    if(file){
      const backup=await persist.getBackupDir(handle,true);
      if(!backup) throw Error('Cannot back up paint. Grid was not sent.');
      let exists=true;
      try {await backup.getFileHandle(name);}
      catch(err){if(err.name!=='NotFoundError')throw err;exists=false;}
      if(!exists) await persist.writeFileToFolder(backup,name,file);
      else await persist.writeFileToFolder(backup,'before-grid-'+Date.now()+'-'+name,file);
    }
    await persist.writeFileToFolder(handle,name,canvasToTGA(gridCanvas()));
    await refreshRestoreButton(handle,id);
    note('Grid written. Open the matching car and capture close views. Use Send current design when finished.');
  }catch(err){note('Grid write failed. '+err.message);}
};

import {wireSetup} from './setup.js';
import {sections,graphicPrompts,requestArt,prepare,illustrationDesign,planIllustration,preserveNames,releaseGPU,startStudio} from './illustration.js';
const artImages=[], artMessage=text=>{ $('art-status').textContent=text; };
let artRun,previousArt;
let plannedBrief=$('art-brief').value.trim();
const artNames=['Rear','Middle','Nose','Fin'];
const artRows=sections.map((section,i)=>{
  const row=document.createElement('div');
  row.innerHTML='<label></label><textarea rows="2" maxlength="650"></textarea><button class="sm-btn">Render</button>';
  const input=row.querySelector('textarea');
  input.id='art-piece-'+i;
  input.value=section.prompt;
  const label=row.querySelector('label');
  label.htmlFor=input.id;label.textContent=artNames[i];
  const heading=document.createElement('div'), keepLabel=document.createElement('label');
  heading.className='art-label';
  const keep=document.createElement('input');
  keep.type='checkbox';
  keep.setAttribute('aria-label','Keep '+artNames[i]);
  keepLabel.append(keep,' Keep');
  row.prepend(heading);
  heading.append(label,keepLabel);
  const button=row.querySelector('button');
  button.setAttribute('aria-label','Render '+artNames[i]);
  button.onclick=()=>runIllustration([i],false,true);
  $('art-parts').append(row);
  return {input,button,keep};
});
function previewArt(){
  const design=illustrationDesign(artImages,$('ad-layout').value);
  const c=$('art-preview'),ctx=c.getContext('2d');
  ctx.setTransform(c.width/SIZE,0,0,c.height/SIZE,0,0);
  ctx.fillStyle=design.baseColor;
  ctx.fillRect(0,0,SIZE,SIZE);
  for(const layer of design.layers)drawLayer(ctx,layer);
  if(!design.layers.length){
    ctx.fillStyle='#aab8c5';ctx.textAlign='center';ctx.font='56px sans-serif';
    ctx.fillText('Your artwork will appear here',1024,1024);
  }
  $('art-apply').disabled=!design.layers.length || !!artRun;
  return design;
}
// The two ComfyUI workspaces share model settings but keep drafts separate.
let designMode='vectors';
const artDrafts=new Map();
const draftFields=['art-brief','art-focus','art-avoid','art-feedback'];
const graphicBrief='Patriotic red, white and midnight navy racing graphics with white stars, chevrons and sweeping stripes';
function selectDesignMode(next){
  if(artRun||next===designMode)return;
  const vectors=next==='vectors', illustrated=next==='illustration';
  const currentBrief=designMode==='vectors'
    ? (aiResult?.brief||$('ai-prompt').value.trim())
    : $('art-brief').value.trim();
  if(designMode!=='vectors'){
    artDrafts.set(designMode,{
      snapshot:snapshotArt(),previous:previousArt,keep:artRows.map(r=>r.keep.checked),
      fields:draftFields.map(id=>$(id).value),status:$('art-status').textContent
    });
  }else if(aiRun)resetAI();
  designMode=next;
  $('graphic-mode').setAttribute('aria-pressed',String(!illustrated));
  $('art-mode').setAttribute('aria-pressed',String(illustrated));
  $('ad-output-label').hidden=illustrated;
  if(!illustrated)$('ad-output').value=next;
  $('ad-mode-help').textContent=illustrated
    ? 'Paint a mural across four sections with ComfyUI. Use Ollama for planning or edit each prompt directly.'
    : vectors?'Build stripes, stars and geometric graphics as individually editable shapes.'
    :'Render flat emblems and patterns as image layers with ComfyUI. Use editable vectors for precise shapes.';
  $('art-panel').hidden=vectors;
  for(const node of designDialog.querySelectorAll('.ai-bar,#ad-roll,#ad-note,#ad-cards'))node.hidden=!vectors;
  if(vectors){
    if(!aiResult && !$('ai-prompt').value && currentBrief!==graphicBrief && currentBrief!==$('art-brief').defaultValue)
      $('ai-prompt').value=currentBrief;
    return;
  }
  const draft=artDrafts.get(next);
  const example=illustrated?$('art-brief').defaultValue:graphicBrief;
  const incoming=[graphicBrief,$('art-brief').defaultValue].includes(currentBrief)?'':currentBrief;
  const values=draft?.fields||[incoming||example,'','',''];
  draftFields.forEach((id,i)=>$(id).value=values[i]);
  previousArt=draft?.previous;
  $('art-back').hidden=!previousArt;
  artRows.forEach((r,i)=>r.keep.checked=draft?.keep[i]||false);
  syncKeeps();
  restoreArt(draft?.snapshot||{
    images:[],plannedBrief:example,
    prompts:incoming?['','','','']:illustrated?sections.map(s=>s.prompt):graphicPrompts
  });
  artMessage(draft?.status||(incoming?'Brief copied. Plan with Ollama or enter section prompts.':''));
}
$('graphic-mode').onclick=()=>selectDesignMode($('ad-output').value);
$('art-mode').onclick=()=>selectDesignMode('illustration');
$('ad-output').onchange=()=>selectDesignMode($('ad-output').value);
$('art-apply').onclick=()=>applyDesign(previewArt(),designMode==='print'?'Graphic livery':'Illustrated livery');
$('art-stop').onclick=()=>artRun?.abort();
designDialog.addEventListener('close',()=>artRun?.abort());
$('art-plan').onclick=()=>runIllustration(null);
const pendingScenes=()=>artRows.flatMap((row,i)=>row.keep.checked?[]:[i]);
function syncKeeps(){
  for(const row of artRows)row.button.disabled=row.keep.checked;
  $('art-generate').textContent=pendingScenes().length===4?'Generate all four':'Generate unlocked';
}
for(const row of artRows)row.keep.onchange=syncKeeps;
$('art-generate').onclick=()=>runIllustration(pendingScenes());
$('art-revise').onclick=()=>runIllustration(pendingScenes(),true);
function snapshotArt(){
  return {images:artImages.slice(),prompts:artRows.map(r=>r.input.value),plannedBrief};
}
function restoreArt(state){
  artImages.length=0;
  artImages.push(...state.images);
  plannedBrief=state.plannedBrief;
  artRows.forEach((r,i)=>{
    r.input.value=state.prompts[i];
    r.button.textContent=artImages[i]?'Redo':'Render';
  });
  previewArt();
}
$('art-back').onclick=()=>{
  if(!previousArt)return;
  restoreArt(previousArt);
  previousArt=null;
  $('art-back').hidden=true;
  artMessage('Previous images and prompts restored.');
};
async function runIllustration(indices,revise=false,manual=false){
  if(artRun)return;
  const run=artRun=new AbortController();
  const controls=designDialog.querySelectorAll('#setup-open,#art-mode,#graphic-mode,#ad-output,#art-panel input,#art-panel textarea,#art-panel button:not(#art-stop),#ad-layout');
  controls.forEach(el=>el.disabled=true);
  $('art-stop').hidden=false;
  let message='',connected=false,planning=false;
  const prior=snapshotArt();
  const brief=$('art-brief').value.trim(),focus=$('art-focus').value.trim(),avoid=$('art-avoid').value.trim();
  const feedback=revise?$('art-feedback').value.trim():'';
  try{
    if(!pendingScenes().length)throw Error('Uncheck Keep for at least one scene.');
    if(revise&&!feedback)throw Error('Describe what should change in the feedback field.');
    if(!indices||revise||(!manual && brief!==plannedBrief && brief)){
      planning=true;
      artMessage(revise?'Revising the unlocked scenes with Ollama…':'Planning the new brief with Ollama…');
      const prompts=await planIllustration(brief,$('art-model').value.trim(),run.signal,
        {focus,avoid,feedback,graphic:designMode==='print',previous:brief===plannedBrief?prior.prompts:undefined,keep:artRows.map(r=>r.keep.checked)});
      run.signal.throwIfAborted();
      for(const i of pendingScenes())artRows[i].input.value=prompts[i];
      plannedBrief=brief;
      planning=false;
    }
    if(!indices){
      message='Review the prompts, then render. Existing previews are unchanged.';
    } else {
      const checkpoint=$('art-checkpoint').value.trim();
      if(!checkpoint||indices.some(i=>!artRows[i].input.value.trim()))throw Error('Enter a checkpoint and a prompt for each requested image.');
      artMessage('Connecting to local ComfyUI…');
      await startStudio(run.signal);
      connected=true;
      for(const i of indices){
        const section=sections[i];
        const report=s=>artMessage('Rendering '+artNames[i]+' · '+s+'s');
        report(0);
        const scene=preserveNames(artRows[i].input.value.trim(),brief);
        const prompt=focus&&!scene.toLowerCase().startsWith(focus.toLowerCase())?focus+', '+scene:scene;
        const img=await requestArt(prompt,section.wide,checkpoint,run.signal,report,avoid,designMode==='print');
        const prepared=await prepare(section,img);
        run.signal.throwIfAborted();
        artImages[i]=prepared;
        artRows[i].button.textContent='Redo';
        previewArt();
      }
      if(prior.images.some(Boolean)){
        previousArt=prior;
        $('art-back').hidden=false;
      }
      if(revise)$('art-feedback').value='';
      message='Ready · '+artImages.filter(Boolean).length*2+' image layers.';
    }
  }catch(err){
    restoreArt(prior);
    message=run.signal.aborted?'Stopped. A submitted render may still finish.':
      err.message==='Failed to fetch'?(!planning?'Cannot reach ComfyUI. Check port 8188 and the allowed origin.':'Cannot reach Ollama on port 11434.'):err.message;
  }finally{
    if(connected){
      try{message+=await releaseGPU()?' GPU release requested.':' Queue busy, models left loaded.';}
      catch{message+=' GPU release could not be confirmed.';}
    }
    artMessage(message);
    artRun=null;
    controls.forEach(el=>el.disabled=false);
    for(const row of artRows)row.button.disabled=row.keep.checked;
    $('art-stop').hidden=true;
    previewArt();
  }
}

let openRepair;
import {zones,inspectView,matchesArt,makeCanvas,buildPatch,protectPoint,readRecipe} from './seams.js';

{
  const dialog=$('seam'), canvas=$('seam-preview'), controls=$('seam-controls');
  const note=text=>{ $('seam-note').textContent=text; };
  const boxes=Object.entries(zones).map(([key,title])=>{
    const label=document.createElement('label'), input=document.createElement('input');
    input.type='checkbox';
    input.value=key;
    label.append(input,' '+title);
    $('seam-zones').append(label);
    return input;
  });
  let base,patch,controller,protect=[],source;
  const recipe=()=>({format:'clearcoat-p217-illustrated/1',
    zones:boxes.filter(b=>b.checked).map(b=>b.value),strength:Number($('seam-power').value),protect});

  function show(){
    const ctx=canvas.getContext('2d');
    ctx.clearRect(0,0,SIZE,SIZE);
    if(patch && $('seam-view').value!=='before'){
      if($('seam-view').value==='mask'){
        ctx.drawImage(patch,0,0);
        ctx.globalCompositeOperation='source-in';
        ctx.fillStyle='#00ffdc';
        ctx.fillRect(0,0,SIZE,SIZE);
      } else ctx.drawImage(patch,0,0);
    }
    ctx.globalCompositeOperation='destination-over';
    ctx.drawImage(base,0,0);
    ctx.globalCompositeOperation='source-over';
  }
  function update(){
    const settings=recipe();
    patch=settings.zones.length ? buildPatch(base,source.layers,settings) : null;
    $('seam-apply').disabled=$('seam-save').disabled=!patch;
    show();
  }
  $('seam-open').onclick=()=>openRepair();
  openRepair=shared=>{
    if(!matchesArt(doc.layers,sections)){
      status('Seam repair needs all four P217 Illustrated pairs in their original positions at the bottom of the stack.','warn');
      return;
    }
    if(doc.layers.slice(8).some(l=>l.visible && l.name==='Seam repair · P217')){
      status('Hide or remove the previous P217 repair layer before another pass.','warn');
      return;
    }
    source=doc;
    base=makeCanvas();
    base.getContext('2d').drawImage(renderPaint({...doc,layers:doc.layers.slice(0,8)}),0,0);
    requestRender();
    controller=new AbortController();
    protect=[];
    controls.disabled=false;
    boxes.forEach(b=>b.checked=shared?.zones.includes(b.value)??false);
    if(shared){protect=shared.protect;$('seam-power').value=shared.strength;}
    $('seam-view').value='mask';
    note((shared?'Review this library recipe on both sides before applying.':'Select views for local AI suggestions or choose joins manually. Upper layers are hidden here.')+
      ($('live-sync').checked?' Live sync is on. Applying will sync the paint.':''));
    update();
    dialog.showModal();
  };
  $('seam-close').onclick=()=>dialog.close();
  dialog.onclose=()=>{
    controller.abort();
    base=patch=source=null;
    canvas.getContext('2d').clearRect(0,0,SIZE,SIZE);
  };
  $('seam-view').onchange=show;
  $('seam-zones').onchange=$('seam-power').onchange=update;
  $('seam-reset').onclick=()=>{protect=[];update();};
  canvas.onpointerdown=e=>{
    if(!controls.disabled && patch && $('seam-view').value!=='before'){
      canvas.setPointerCapture(e.pointerId);
      erase(e);
    }
  };
  canvas.onpointermove=e=>{if(canvas.hasPointerCapture(e.pointerId)) erase(e);};
  function erase(e){
    if(!patch)return;
    if(protect.length>=10000)return note('Protection limit reached. No more spots can be added.');
    const r=canvas.getBoundingClientRect();
    const p=[Math.round((e.clientX-r.left)*SIZE/r.width),Math.round((e.clientY-r.top)*SIZE/r.height)];
    if(p.some(v=>v<0||v>SIZE))return;
    protect.push(p);
    protectPoint(patch,p);
    show();
  }
  $('seam-save').onclick=()=>downloadBlob(new Blob([JSON.stringify(recipe())],{type:'application/json'}),'P217.seams.json');
  $('seam-load').onchange=async e=>{
    const file=e.target.files[0], {signal}=controller;
    e.target.value='';
    if(!file)return;
    try{
      if(file.size>250000)throw Error('Recipe too large.');
      const r=readRecipe(JSON.parse(await file.text()));
      if(signal.aborted)return;
      boxes.forEach(b=>b.checked=r.zones.includes(b.value));
      protect=r.protect;
      $('seam-power').value=r.strength;
      $('seam-view').value='mask';
      update();
      note('Loaded shared settings. Check highlighted areas before applying.');
    }catch(err){if(!signal.aborted)note(err.message);}
  };
  $('seam-files').onchange=async e=>{
    const files=Array.from(e.target.files), {signal}=controller;
    e.target.value='';
    if(!files.length)return;
    if(files.length>5)return note('Choose up to five screenshots.');
    controls.disabled=true;
    const votes=[];
    try{
      for(const file of files){
        note('Inspecting view '+(votes.length+1)+' of '+files.length+' locally…');
        if(!/^image\/(png|webp|jpeg)$/.test(file.type))throw Error('Choose PNG, JPEG or WebP screenshots.');
        const img=await createImageBitmap(file);
        const c=document.createElement('canvas'), scale=Math.min(1,1200/Math.max(img.width,img.height));
        c.width=Math.max(1,Math.round(img.width*scale));
        c.height=Math.max(1,Math.round(img.height*scale));
        c.getContext('2d').drawImage(img,0,0,c.width,c.height);
        img.close();
        const result=await inspectView(c.toDataURL().split(',')[1],signal);
        if(signal.aborted)return;
        votes.push(result.zone);
      }
      boxes.forEach(b=>b.checked=votes.includes(b.value));
      $('seam-view').value='mask';
      update();
      note(votes.map((z,i)=>'View '+(i+1)+' · '+(zones[z]||'No supported join')).join('\n')+
        '\nAI suggestions can be wrong. Review both sides.');
    }catch(err){
      if(!signal.aborted)note(err.message+' Check local Ollama on port 11434 or select joins manually.');
    }finally{if(!signal.aborted)controls.disabled=false;}
  };
  $('seam-apply').onclick=async()=>{
    if(!patch || source!==doc)return;
    const {signal}=controller;
    controls.disabled=true;
    try{
      if(!patch.getContext('2d').getImageData(0,0,SIZE,SIZE).data.some((v,i)=>i%4===3 && v))
        return note('No unprotected pixels left.');
      const src=patch.toDataURL(),img=await loadImage(src);
      if(signal.aborted || source!==doc)return;
      const layer=Object.assign(createImageLayer(img,src,'Seam repair · P217'),{scale:1,paintOnly:true});
      captureHistory();
      doc={...doc,layers:[...doc.layers.slice(0,8),layer,...doc.layers.slice(8)]};
      dialog.close();
      afterDocLoad();
      status('Repair layer added below existing decals. Undo to remove.','ok');
    }finally{if(!signal.aborted)controls.disabled=false;}
  };
}
