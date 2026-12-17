# Clearcoat Community Library

Open **Template → Community Library**. Search by car or filter by type. The bundled catalog also works offline after the app has cached it. **Check GitHub** reads the current public catalog for this session. A failed refresh leaves the existing catalog available.

- **Calibrations** open over your template. Review the outlines, then choose **Add panels to map**. Existing labels and sponsor zones take priority. Orange points represent measured grid matches when supplied. Additional views can be captured and exported from Calibrate.
- **Panel maps** load named regions and mirror rules. Confirm before replacing an existing map. Undo restores the previous map.
- **Seam recipes** open a preview on the four original illustrated P217 pairs. Check both sides, protect details and apply only if the preview looks right. The example strengths are starting points. Reusing a recipe requires no AI installation.
- **My imports** holds private browser copies. Import several JSON files at once. Download a copy to move it between browsers or the hosted and local editors.

## Contribute

1. In Calibrate choose **Download measurements**, in Template choose **Export map**, or in Seam repair choose **Save recipe**.
2. Use **Import JSON** in Community Library, inspect the preview and choose **Download JSON**. Check names and IDs for private information. Share only measurements or settings you can distribute.
3. Open a [public submission](https://github.com/OblivionsPeak/clearcoat/issues/new?template=community.md) and attach the JSON for review. Include car, template version and showroom checks. No automatic upload or model training takes place.

## Review and release

Store each accepted JSON file in this directory. Add a record to index.json with file, car, label, kind, source and note. Use kind calibration for clearcoat-measurements/1, map for clearcoat-regions/1 and recipe for clearcoat-p217-illustrated/1. Keep filenames unique and flat. The car should match the payload. Clearly label unverified results. Update the service worker precache, bump the app and cache version together and run the Node tests before release.

The Livery Kit converter requires Python 3 and NumPy. Run `python maps/import_kit.py path/to/livery-kit/cars staging` from the repository root and review the output before copying it here. Only car names, panel names, bounds and mirror relationships are included. Each axis-crossing island becomes two regions. Paired bounds are expanded to preserve the source reflection axis. Rectangles can overlap or contain empty space. They do not reproduce exact island contours. The converted files contain no screenshot matches. Verify in the showroom before relying on fine placement.
