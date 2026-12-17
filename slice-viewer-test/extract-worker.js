// Runs the wall extraction off the panel's main thread, so the panel stays responsive.
/* global importScripts, FloorplanExtract */
self.onmessage = (e) => {
  try {
    if (!self.FloorplanExtract) importScripts(`extract.js?v=${e.data.v || ""}`);
    const t = Date.now();
    const result = FloorplanExtract.extractFloorplan(e.data.xy, e.data.params, e.data.z, e.data.cls);
    self.postMessage({ ok: true, result, ms: Date.now() - t });
  } catch (err) {
    self.postMessage({ ok: false, error: (err && err.message) || String(err) });
  }
};
