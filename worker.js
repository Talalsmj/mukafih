// worker.js - محطة مكافح (كود بايثون نفسه) داخل Pyodide في خيط مستقل حتى لا تتوقف الواجهة.
const PYODIDE = "https://cdn.jsdelivr.net/pyodide/v0.28.3/full/";
importScripts(PYODIDE + "pyodide.js");

let py = null, D = null;
const queue = [];

(async () => {
  try {
    postMessage({type: "progress", stage: "python"});
    py = await loadPyodide({indexURL: PYODIDE});
    postMessage({type: "progress", stage: "libs"});
    await py.loadPackage(["numpy", "opencv-python"]);
    postMessage({type: "progress", stage: "app"});
    const r = await fetch("app.zip");
    if (!r.ok) throw new Error("app.zip " + r.status);
    py.unpackArchive(await r.arrayBuffer(), "zip", {extractDir: "/app"});
    py.runPython("import sys; sys.path.insert(0, '/app')");
    D = py.pyimport("driver");
    postMessage({type: "ready"});
    while (queue.length) handle(queue.shift());
  } catch (e) {
    postMessage({type: "fatal", error: String(e && e.message || e)});
  }
})();

function handle(m) {
  try {
    if (m.type === "init") {
      try { D.set_timezone(-new Date().getTimezoneOffset()); } catch (e) { /* يبقى UTC */ }
      postMessage({type: "telemetry", data: D.init(m.source)});
    } else if (m.type === "frame") {
      const age = Math.max(0, (Date.now() - m.cap) / 1000), t0 = performance.now();
      const out = D.frame(new Uint8Array(m.buf), m.w, m.h, age, m.fps, m.sw, m.sh);
      postMessage({type: "telemetry", data: out, frame: true, ms: performance.now() - t0});
    } else if (m.type === "idle") {
      postMessage({type: "telemetry", data: D.idle(), idle: true});
    } else if (m.type === "srcerr") {
      D.source_error(m.ar || "", m.en || "");
    } else if (m.type === "api") {
      const res = D.api(m.method, m.path, m.body || "{}");
      const [code, body] = res.toJs();
      res.destroy();
      postMessage({type: "api", id: m.id, code, body});
    }
  } catch (e) {
    const msg = String(e && e.message || e);
    if (m.type === "api") postMessage({type: "api", id: m.id, code: 500, body: JSON.stringify({error: msg})});
    else postMessage({type: "error", where: m.type, error: msg});
  }
}

onmessage = e => { if (D) handle(e.data); else queue.push(e.data); };
