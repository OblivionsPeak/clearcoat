# Clearcoat — iRacing Livery Workbench

Photoshop-free iRacing livery editing in the browser, with **live preview on the real car** — Clearcoat saves directly into your iRacing paints folder and the sim showroom hot-reloads the paint within seconds.

**Live app:** https://oblivionspeak.github.io/clearcoat/

## AutoDesign

Open **Layers → AutoDesign** on a blank car or load your template first to see the wireframe. Choose the Dallara P217 layout (nose right) or a generic sheet (nose up). The three collections generate original vector artwork locally. No car pattern catalogue, AI service or network connection is required for generation.

Use **Vary** to change one composition, or **New variations** for all three. Swatches adjust each palette. **Apply design** replaces the base coat and adds named fill layers. Existing layers stay above the artwork by default, so a full-sheet image may obscure it. Clear the checkbox to replace them instead. Undo restores the prior project.

Each artwork layer has editable color, gradient, size, position and material. Save the project to retain its paths. Mirrored motifs share a layer. Check seams, number panels and sponsor placement in the iRacing showroom before racing. The P217 layout uses approximate panel positions. The generic layout needs manual fitting.

## How it works

1. **Load a template** — download your car's official template from [Trading Paints' template library](https://www.tradingpaints.com/cartemplates) (or in-sim via My Content → Car Manager → Download Template) and load the **PSD straight into Clearcoat** — it extracts the wireframe in the browser, no Photoshop needed. Plain PNG/JPG wireframes work too. The overlay is multiply-blended and never exported. A template PSD also brings the kit's **sponsor and number zones** in as a region map (twins paired, upside-down panels detected from the kit's own stock decals — fixable per region in the Template panel) so **Fit to zone** drops a logo into the official spot, sized, centred and turned the right way; its **Mask** layer powers a **bleed check** (a ⚠ badge on any layer that mostly lands on unpaintable area, and a **Show unpaintable** red tint).
2. **Build your livery in layers** — pick a base coat color, then drag-and-drop PNGs/JPGs/SVGs (sponsor logos, artwork) onto the canvas. **+ Text** adds names and numbers (Google Fonts or your own font file) with a **Curve** slider for arched text, **+ Fill** adds shapes and 2- or 3-stop gradients, **+ Library** inserts ready-made racing graphics (40 built in). Per-layer **Effects** add a contour outline, drop shadow, or glow to any logo or text, and **Halftone fade** dissolves any layer — stripes, textures, logos, text — into a screen of dots or bars along a chosen direction (the classic speed fade), or tear it off as a **Rip** (seeded torn-paper edge with shreds), thin it into **Scanlines**, or break it into a **Glitch** of shifted, dropping-out rows with an optional RGB split (the dice button rerolls the tear/glitch pattern) — one-click **From** arrows and **Flip** pick which side the dots run toward, since templates lay cars out nose-left or nose-right — with the spec map following the dots. Select two or more logos or text layers and **Row…** lines them up evenly (horizontal or vertical, even gaps or even centres, into the selection box or a region-map zone) with the same *visible* height — measured from each logo's opaque pixels, so a wide flat wordmark and a tall round crest read the same size. Move, scale, rotate, skew, flip, reorder, set opacity and per-layer **blend modes** (multiply for shading/weathering, screen for glows, overlay/soft-light for contrast) — with full undo/redo, multi-select (Ctrl+click the list, Shift+click or Shift+drag a marquee on the canvas) including **group scale/rotate** handles, and **snapping** to the sheet center/edges, region-map lines, and other layers' edges/centers (hold Alt to move freely). The **magic wand** (`W`) selects a color region on the finished livery and turns it into a material-only layer, recolors it outright, or — with **Pattern** armed — fills it with a tiling texture.
   - **+ Car pattern** — every official template PSD hides a *Car Patterns* group: ~24 of iRacing's own designs for that exact car, already correct across every panel of the sheet. Loading the PSD catalogues them (in your browser, per car) and **+ Car pattern** opens a picker: pick three colours, narrow by style (minimal / clean / bold / aggressive / classic / gradient), click a design and it drops in at the bottom of the stack as a panel-correct base livery — zero tracing. Swap or change the three colours any time in the inspector, put any material or fade on it like a fill.
3. **Pick materials, not spec maps** — every layer gets a finish: **gloss, matte, satin, metallic, chrome, candy, pearl, glaze, metal flake, glitter, brushed metal, carbon weave, or ghost**. Clearcoat bakes the iRacing spec map for you, including per-pixel micro-textures (flake sparkle, brushed grain, twill weave) that are effectively impossible to author by hand. **Ghost** layers are skipped in the paint map entirely — the design exists only in reflections. Toggle **Spec view** to inspect the result, or open **Studio** for an orbitable 3D proof (sphere / cylinder / door panel under showroom, neutral, or dusk lighting) — pearl, candy, flake and chrome only read truthfully on curvature.
4. **Tile seamless textures** — **+ Pattern** adds an image as a tiling fill across the whole sheet. **+ SimTex** opens [SimTex Pro](https://oblivionspeak.github.io/simtex-pro/) (500+ procedural textures) in bridge mode: design a texture there, hit **Send to Clearcoat**, and it lands straight in your layer stack — no export/import round-trip. Put any material on top.
5. **Know where you're painting** — load a **region map** for your car and the sheet's panels get hover labels, a **Regions** overlay, and one-click **Mirror** (drop a flipped copy of a layer onto the partner panel). No map for your car yet? **Annotate** mode lets you build one and export it as shareable JSON. Mirror pairs carry a `mirrorKind` (flip, flipV, rot180, same) so a twin panel that is mapped upside-down gets a rotated copy rather than a wrongly flipped one. Stuck on direction? The **Livery Advisor** turns a description of the look you want into concrete changes — fully local, no AI keys.
6. **Plays nice with Trading Paints** — saving to iRacing first snapshots whatever is already in the folder (your active Trading Paints livery) into `clearcoat-backup/`; one-click **Restore** swaps it back. **Import current car paint…** pulls the existing `car_<id>.tga` into the editor as a full-sheet layer so you can design on top of your TP livery instead of replacing it. The TP desktop app re-downloads your active TP livery over local files, so the sim can keep loading the TP paint instead of yours — turn on **TP Guard** and Clearcoat watches the files after every save and instantly writes your design back whenever TP clobbers them. For the permanent fix, **Send to TP** downloads the paint PNG and opens the Trading Paints upload page: upload it there and TP serves your Clearcoat livery instead of fighting it.
7. **Save to iRacing** — link your `Documents\iRacing\paints\` folder once (Chrome/Edge) and pick the car from the topbar dropdown (linking a single `paints\<car>\` folder directly still works), enter your customer ID, and hit **Save to iRacing**. Keep the sim showroom open on a second monitor: it reloads `car_<custid>.tga` automatically when the file changes. Turn on **Live Sync** and settled edits stream into the folder on their own (2.5 s debounce) — the showroom becomes your live preview. Helmets and suits are paint targets too (`helmet_<id>.tga` at 1024×1024, `suit_<id>.tga`), and a **Custom Number** toggle saves `car_num_<id>.tga` for number-rules series. Sharing one design across a team? Bind text layers to **Driver number** / **Driver name** (inspector → Text → Variable), list each driver in the **Drivers** panel, **Preview** any of them on the canvas without touching the master, and **Export all drivers** writes every driver's `car_<custid>.tga` + spec in one go.

8. **Start from a brief** — a driver fills in a short `.brief.json` (team, driver name/number/cust ID, three colours or a one-word mood, style, finish, sponsor logos in priority order) and **Brief** in the topbar — or dropping the file on the canvas — turns it into **three panel-correct livery candidates**, deterministically, with no AI: the base coat is one of the template's own hidden **Car Patterns** recoloured with the brief's palette, the main sponsor lands in the biggest sponsor zone *and* its mirror twin, the rest fill the zones by size, the number goes into every number zone (bound to **Driver number**), and the finish becomes the materials. Load the car's template PSD first so Clearcoat has its zones and patterns; **Use this** replaces the canvas as one undo step, and the brief's cust ID pre-fills the Drivers table. Try **Load sample** in the panel.

No install, no backend, no account. Everything runs client-side; projects autosave to your browser (IndexedDB) and can be exported/imported as `.clearcoat.json`.

Clearcoat is free. If it saves you time (or a Photoshop license), you can [support development on Ko-fi](https://ko-fi.com/metalprophecymedia). ♥

## Exports

| Output | Format |
|---|---|
| Car paint | `car_<custid>.tga` — 2048×2048, 24-bit uncompressed TGA (`car_num_<custid>.tga` with Custom Number on) |
| Spec map | `car_spec_<custid>.tga` — R = metallic, G = roughness, B = clearcoat (iRacing PBR convention) |
| Helmet / suit | `helmet_<custid>.tga` (1024×1024) / `suit_<custid>.tga` — no spec map, per iRacing |
| Spec MIPs | **Get MIPs** downloads the sim-generated `.mip` files for Trading Paints spec upload |
| Portable | PNG download (e.g. for Trading Paints upload) |
| Region map | Panel-label JSON, shareable with other painters of the same car |

## Brief form

Drivers who have never opened Clearcoat describe the livery they want at [`brief.html`](https://oblivionspeak.github.io/clearcoat/brief.html) — name, number, car, colours (or a mood), style, finish, sponsor logos — and download a `<driver>-<number>.brief.json` that the team's designer loads in Clearcoat to generate three livery candidates. Phone-friendly, works offline once cached, nothing is uploaded.

## Browser support

- **Chrome / Edge** — full experience including Save to iRacing (File System Access API).
- **Firefox / Safari** — editor and downloads work; direct folder save is unavailable.

## Shortcuts

| Key | Action |
|---|---|
| Drag / corner handles / teal handle | Move / scale / rotate (Shift = snap 15°) |
| Arrows (+ Shift) | Nudge layer 1px (10px) |
| `Delete` | Delete layer |
| `Ctrl+D` | Duplicate layer |
| `Ctrl+Shift+D` | Mirror Clone — copy the selection onto its mirrored partner panels (needs a region map) |
| `Ctrl+Z` / `Ctrl+Y` | Undo / redo |
| `Ctrl+click` (layer list) | Multi-select — group move, delete, duplicate, nudge |
| `Shift+click` (canvas) | Add/remove a layer from the selection |
| `Shift+drag` (empty canvas) | Marquee-select layers |
| `Alt` (while moving) | Disable snapping |
| `W` | Magic wand — select a contiguous color (Shift+click: that color everywhere) |
| `S` | Toggle spec view |
| `L` | Toggle Shine view — a light sweeps the livery so finishes preview in-app (gloss flashes, flake sparkles, ghost layers appear) |
| `F` | Fit to window |
| `F1` or `?` | Help overlay — workflow, shortcuts, tips |
| `Esc` | Exit tool / deselect |
| Scroll / Space-drag or right-drag | Zoom / pan |

## Development

Pure static site — no build step. Serve the folder with anything (`python -m http.server`) and open `index.html`. ES modules require http(s), not `file://`.

Bump the `#app-version` stamp in `index.html` with every deploy — GitHub Pages caches assets for 10 minutes, and the visible version (top-left, next to the wordmark) is how users confirm they're on the latest build after a hard refresh (Ctrl+F5).

```
index.html
css/app.css
js/main.js        UI, viewport, interactions
js/engine.js      document model, paint + spec compositing
js/tga.js         TGA encoder/decoder (24/32-bit, uncompressed + RLE read)
js/persist.js     IndexedDB autosave + File System Access handles
js/psd.js         PSD template import — wireframe extraction, no Photoshop
js/advisor.js     Livery Advisor — local expert system, no AI keys
js/studio.js      Studio — orbitable 3D material proofing bench
js/regions.js     region maps — labeled panels, mirror pairs, pure data helpers
js/zones.js       template intelligence — zone extraction, twin/orientation inference, fit, bleed check
js/wand.js        magic wand — color-based selection over the composited paint
js/lightsweep.js  Shine view — WebGL per-pixel light sweep over the sheet
js/library.js     built-in starter graphics (inline SVGs)
js/shaderball.js  material picker swatches rendered as shaded spheres
js/vendor/        vendored ag-psd (pinned, no runtime CDN dependency)
icons/            PWA install icons (any + maskable)
```

Unit tests (node only, no dependencies): `npm test` runs `node --test` over `test/` — the pure TGA encode/decode paths and the region-map helpers.

## Roadmap

- Studio improvements — car-shaped geometry, more environments
- Project gallery / shareable templates

## Community Library

Open **Template → Community Library** to browse car calibrations, panel maps and P217 seam recipes. Review the overlay before adding panels or preview a recipe on your own illustrated wrap. **Import JSON** saves private copies in this browser. **Check GitHub** reads the latest catalog. See the [library guide](maps/README.md) to contribute measurements or repair settings for review.

## Pearl finishes

Select a base coat or layer, choose **Pearl**, then compare **Classic**, **Deep** and **Soft**. Classic keeps the previous values. Deep narrows the underlying reflection and reduces clearcoat shine. Soft uses less metallic reflection for detailed art. These presets change only the three spec channels and retain your Tint. If the layer is set to Paint only, turn that off to export the finish. Check the same camera angle and lighting in iRacing before choosing a preset.

## AutoDesign styles

Choose **Graphic Design** for racing stripes, symbols, chevrons and pinstripes. **Editable vectors** uses Browser AI, Ollama or the built-in collections to produce shape layers. **Graphics · ComfyUI** renders flat graphic patterns into image layers. Choose **Illustrated Artwork** for scenes, portraits and murals. The ComfyUI modes keep separate previews, feedback, Keep choices and restore history during the session. Switching styles does not apply anything to your project.

## Illustrated AutoDesign

Open **AutoDesign → AI setup**. Choose **Illustrate** for artwork, **Plan a design** for text prompts or **Inspect seams** for P217 screenshots. Each works independently. Check the connection, confirm your model and continue. The wizard remembers model names in this browser. It checks local services and available models without downloading weights or running a render. A connection check cannot verify SDXL compatibility or guarantee enough GPU memory. Try a single scene first.

For [ComfyUI Portable on Windows](https://docs.comfy.org/installation/comfyui_portable_windows), extract the package and drag the inner **ComfyUI** folder containing **main.py** onto **Start Clearcoat.cmd** each time. Leave the adjacent **python_embeded** folder in place. This lets the launcher use the bundled Python. Close any previous launcher first.


Generate four scenes on your own machine. Each scene becomes a pair of independently editable raster layers. You can move, scale, tint or change their finishes, and regenerate individual scenes before applying. Use **Save** to keep the embedded images in a portable project. The public site does not provide GPU hosting.

### Windows quick start

1. Install [ComfyUI](https://github.com/Comfy-Org/ComfyUI) and confirm that it can run an SDXL workflow on your PC. Put an SDXL checkpoint in the ComfyUI **models/checkpoints** directory. Model weights are separate downloads.
2. [Download the Clearcoat ZIP](https://github.com/OblivionsPeak/clearcoat/archive/refs/heads/main.zip) and extract it. If you have a project on GitHub Pages, save it before switching. The local address has separate browser storage.
3. The launcher looks for **%USERPROFILE%\ComfyUI**. For a different location set **COMFY_HOME** to the folder containing ComfyUI's main.py. Set **COMFY_PYTHON** if the Python executable is outside its venv or .venv. The launcher itself requires Python 3.9 or later.
4. Close any existing ComfyUI on port 8188 for managed startup. Double-click **Start Clearcoat.cmd**, or run **python local_studio.py** from the extracted folder. Leave the console open and use [the local editor](http://127.0.0.1:8321/).
5. Open **AutoDesign → Illustrated Artwork → Local models**. Enter the exact SDXL checkpoint filename. The default is Juggernaut-XL_v9.safetensors. Edit the four prompts directly or use **Plan with Ollama** if you have a local model installed. Plan with Ollama previews new prompts. Generate all four plans a changed brief first. Individual Render buttons use the scene text directly.
6. Choose **Generate all four**, review the flat sheet and select **Apply artwork**. Existing layers stay on top by default. Check placement on your actual car, especially across seams. Only use the P217 layout for that car.

**Feedback** — Give a visible description in **Must show** and unwanted subjects in **Avoid**. Select **Keep** on scenes you like, describe your correction, then choose **Revise & regenerate**. Ollama receives the brief, feedback and same-brief prompts, without preview pixels. ComfyUI renders the unlocked scenes. **Restore previous** brings back the last images and scene prompts in this tab. Save applied work before reloading. The planner includes a fallback description for Prepotente when named with Dungeon Crawler Carl. Must show overrides that hint.

The launcher starts ComfyUI on demand with built-in nodes and allows the local editor origin. After generation, Clearcoat requests a model unload if the queue is empty. The launcher shuts down its own ComfyUI process after about 60 seconds of idle time. Stop cancels the browser wait. A submitted render may finish. Independently launched servers remain open and must allow the editor origin. Avoid sharing a server with other workflows if you need their models kept in memory.

## Local AI preview (v0.70)

**AutoDesign → Browser AI** uses the built-in LanguageModel API where available. A first use may download model weights. **Ollama · local** sends the prompt and previous design plan to the local loopback server on port 11434. Use a downloaded local model with structured output support, such as qwen2.5:3b. Run the site locally if your browser or server blocks the origin. There is no paid API fallback. The model produces editable geometric artwork and material choices. It does not generate photographs. Prompt again to refine, or close the dialog to start fresh.

## Template calibration preview

Load a PSD, then choose **Calibrate**. Clearcoat proposes panel bounds from the wireframe, falling back to the paint mask. Check proposed vertical pairs. **Add panels to map** keeps existing sponsor and number zones above them. Save via **Export map**.

For measured points, open the same car in the showroom. Pause Trading Paints and disable Live and TP Guard. **Send to showroom** replaces the linked car paint with a temporary grid and leaves the spec map alone. The first original is kept in clearcoat-backup. If an earlier backup exists, the current file is also copied there with a timestamp. Use **Send current design** to write the editor paint and spec again, or the normal Restore command for the original backup. Downloading the grid alone never writes into the linked folder.

Capture several zoomed-in views and select the screenshots before closing the dialog. Download measurements before closing. Each tag stores a sheet centre and four ordered screen corners in the recorded view dimensions. Measurements are for inspection and future projection work. They do not yet drive AutoDesign, reconstruct a mesh or guarantee seam continuity.

### Seam repair for illustrated P217 designs

Apply all four Illustrated sections using the P217 layout. Keep the eight original artwork layers visible, unlocked and in place at the bottom. Open **Seam repair · P217** from Layers. For automatic suggestions install Ollama, run `ollama pull qwen2.5vl:3b`, and open Clearcoat through the local launcher. Select one to five matching showroom screenshots. The browser sends them only to local Ollama and requests model unload after each view. No training or shared upload occurs.

The model proposes at most one join per view. The editor blends color locally across the existing fades or nose centerline on both sides. This cannot realign arbitrary UV islands or infer exact 3D panel coordinates. Check the highlighted zones, adjust strength and drag to protect details. Compare Before and After. Apply adds a paint-only image layer below your decals. Undo or remove it before trying another pass. If Live sync is enabled, applying can update the sim.

**Save recipe** shares only layout version, selected zones, strength and protected coordinates. Send the JSON to another user with the same layout. They can use **Load recipe** without any AI installation. Artwork and screenshots stay separate. Use the same source project to reproduce the look. Review protection on different artwork. For a community default, validate a recipe on multiple showroom views and distribute the reviewed JSON alongside a release.
