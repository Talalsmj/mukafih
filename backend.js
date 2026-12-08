// backend.js - بديل خادم المحطة (app.py) داخل المتصفح.
//
// الواجهة (index.html و twin.html) تبقى كما هي: تطلب /api/... وتستمع إلى /events.
// هذا الملف يلتقط تلك الطلبات ويرسلها إلى كود المحطة نفسه (بايثون في worker.js)، ويقرأ
// الصورة من الكاميرا أو المقطع ويرسل كل لقطة للمحطة، ويعرضها في مكان بث /cam.mjpg.
(() => {
"use strict";

const L = (ar, en) => ({ar, en});
const MSG = {
  camera: L("تعذّر فتح الكاميرا (قد تكون مستخدمة في برنامج آخر أو غير موصولة)",
            "Could not open the camera (in use by another program, or not connected)"),
  denied: L("لم يُسمح للصفحة باستخدام الكاميرا. فعّل الكاميرا للمتصفح من إعدادات الجهاز (في الآيباد: تطبيق الإعدادات ثم Chrome أو Safari ثم الكاميرا) ومن أذونات الموقع في المتصفح، ثم أغلق الصفحة وافتحها من جديد.",
            "The page was not allowed to use the camera. Enable the camera for the browser in the device settings (on iPad: Settings app, then Chrome or Safari, then Camera) and in the site permissions in the browser, then close and reopen the page."),
  tap: L("المتصفح أوقف التشغيل التلقائي (قد يكون وضع توفير الطاقة مفعّلاً). المس الصفحة لبدء التشغيل.",
         "The browser blocked autoplay (Low Power Mode may be on). Tap the page to start playback."),
  nopermit: L("المتصفح لم يرد على طلب الكاميرا. فعّل إذن الكاميرا للمتصفح (في الآيباد: تطبيق الإعدادات ثم Chrome أو Safari ثم الكاميرا)، ثم أغلق الصفحة وافتحها من جديد.",
              "The browser did not answer the camera request. Enable camera access for the browser (on iPad: Settings app, then Chrome or Safari, then Camera), then close and reopen the page."),
  https: L("الكاميرا تعمل فقط عند فتح الصفحة من رابط آمن (https).",
           "The camera only works when the page is opened from a secure (https) link."),
  url: L("تعذّر الاتصال بالرابط: المتصفح لا يقرأ بث rtsp ولا بثاً من موقع آخر. هذا المصدر متاح في نسخة ويندوز.",
         "Could not connect to the stream URL: a browser cannot read rtsp or another site's stream. Use the Windows station for this source."),
  file: L("تعذّر فتح ملف الفيديو", "Could not open the video file"),
};
const STAGES = {
  python: L("تحميل بيئة بايثون (أول مرة فقط، نحو 25 ميغابايت)...", "Loading Python (first time only, about 25 MB)..."),
  libs: L("تحميل OpenCV و NumPy...", "Loading OpenCV and NumPy..."),
  app: L("تشغيل كود المحطة...", "Starting the station code..."),
  first: L("فتح المصدر...", "Opening the source..."),
};
const PROC_W = 480;      // عرض الصورة المرسلة للكاشف (يصغّرها هو إلى 320)
const lang = () => (localStorage.getItem("mukafih-lang") || "ar") === "en" ? "en" : "ar";
const basename = p => String(p).split(/[\\/]/).pop();

// ------------------------------------------------------------------ صفحة فرعية (الغرفة الافتراضية)
function host() {
  try { if (window.parent !== window && window.parent.__MK) return window.parent.__MK; } catch (e) { /* */ }
  try { if (window.opener && window.opener.__MK) return window.opener.__MK; } catch (e) { /* */ }
  return null;
}
const existing = host();
const MK = window.__MK = existing || createBackend();   // الصفحات الفرعية تمرره لنوافذها أيضاً
installClient(MK);

function installClient(B) {
  const realFetch = window.fetch.bind(window);
  window.fetch = (input, opts = {}) => {
    const url = typeof input === "string" ? input : input.url;
    if (!url.startsWith("/api/")) return realFetch(input, opts);
    return B.request((opts.method || "GET").toUpperCase(), url, opts.body);
  };
  window.EventSource = class {
    constructor() { this.onmessage = null; this.onerror = null; B.listen(this); window.addEventListener("pagehide", () => this.close()); }
    addEventListener(type, fn) { if (type === "message") this.onmessage = fn; }
    close() { B.unlisten(this); }
  };
  document.addEventListener("click", e => {
    const a = e.target.closest && e.target.closest('a[href="/api/log.csv"]');
    if (a) { e.preventDefault(); B.downloadLog(); }
    // سفاري يطلب إذن الكاميرا من لمسة المستخدم نفسها، والطلب هنا يمر بالمحطة أولاً فتضيع اللمسة:
    // يُفتح البث فور الضغط على «بحث» أو «تشغيل المصدر» ويستلمه المصدر بعدها
    const b = e.target.closest && e.target.closest("#applySrc, #scanCams");
    const cam = document.querySelector('.seg[data-group=src] button[data-v=camera]');
    if (b && cam && cam.classList.contains("on")) B.primeCamera();
  }, true);
}

// ------------------------------------------------------------------ الخادم
function createBackend() {
  const INITIAL = {kind: "file", value: "/app/runs/uploads/battery_fire_living_room.mp4", vr: false};
  const worker = new Worker("worker.js");
  const listeners = new Set(), pending = new Map(), blobs = {};
  const stats = {frames: 0, idle: 0, ms: 0};
  let nextId = 1, started = false, stopped = false, T = null, tJson = null;
  let inflight = false, lastSend = 0, newFrame = false, lastCT = -1, presented = [], lastMark = 0;
  let video = null, stream = null, gen = 0, cur = null, camCanvas = null, camCtx = null, vr = null;
  const cap = document.createElement("canvas"), capCtx = cap.getContext("2d", {willReadFrequently: true});

  // ---------- شاشة التحميل
  let overlay = null;
  function showOverlay(stage, error) {
    if (!document.body) { addEventListener("DOMContentLoaded", () => showOverlay(stage, error), {once: true}); return; }
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.style.cssText = "position:fixed;inset:0;z-index:99;display:grid;place-items:center;background:#0e0e0f;color:#e4e6ea;" +
        "font:15px 'Readex Pro','Segoe UI',Tahoma,sans-serif;text-align:center;padding:24px";
      document.body.appendChild(overlay);
    }
    const l = lang();
    overlay.dir = l === "ar" ? "rtl" : "ltr";
    overlay.innerHTML = `<div style="max-width:440px;line-height:1.9"><div style="font-size:28px;font-weight:700;color:#fff;margin-bottom:10px">${l === "ar" ? "مكافح" : "Mukafih"}</div>` +
      (error ? `<div style="color:#ffb3c0">${l === "ar" ? "تعذّر تشغيل المحطة. تأكد من الاتصال بالإنترنت ثم حدّث الصفحة." : "The station could not start. Check the internet connection, then reload."}</div>` +
               `<div style="opacity:.55;font-size:12px;margin-top:8px;direction:ltr">${String(error).replace(/[<&]/g, "")}</div>`
             : `<div style="opacity:.8">${STAGES[stage][l]}</div><div style="margin:16px auto 0;width:180px;height:3px;border-radius:2px;background:rgba(255,255,255,.12);overflow:hidden">` +
               `<div style="width:40%;height:100%;background:#d6202a;animation:mkload 1.2s ease-in-out infinite"></div></div>` +
               `<style>@keyframes mkload{0%{transform:translateX(-120%)}100%{transform:translateX(280%)}}</style>`) + `</div>`;
  }
  function hideOverlay() { if (overlay) { overlay.remove(); overlay = null; } }
  showOverlay("python");

  // ---------- التواصل مع worker
  worker.onmessage = e => {
    const m = e.data;
    if (m.type === "progress") showOverlay(m.stage);
    else if (m.type === "ready") { showOverlay("first"); worker.postMessage({type: "init", source: JSON.stringify(INITIAL)}); }
    else if (m.type === "telemetry") {
      if (m.frame || m.idle) inflight = false;
      if (m.frame) { stats.frames++; stats.ms = stats.ms ? stats.ms * 0.9 + m.ms * 0.1 : m.ms; }
      if (m.idle) stats.idle++;
      if (m.data) {
        const d = JSON.parse(m.data);
        if (d.cmd) { tJson = m.data; T = d; hideOverlay(); }       // أول قياس كامل يصل بعد أول خطوة
      }
      if (!started) { started = true; openSource(INITIAL); }
    }
    else if (m.type === "api") { const p = pending.get(m.id); pending.delete(m.id); if (p) p(m); }
    else if (m.type === "fatal") showOverlay(null, m.error);
    else if (m.type === "error") { inflight = false; console.warn("station:", m.where, m.error); }
  };
  worker.onerror = e => showOverlay(null, e.message || "worker");
  function api(method, path, body) {
    return new Promise(res => {
      const id = nextId++;
      pending.set(id, res);
      worker.postMessage({type: "api", id, method, path, body: body || "{}"});
    });
  }
  const json = (obj, status = 200) => new Response(JSON.stringify(obj), {status, headers: {"Content-Type": "application/json"}});

  async function request(method, url, body) {
    const [path, query] = url.split("?");
    const q = new URLSearchParams(query || "");
    if (path === "/api/info") return json({edition: "web"});
    if (path === "/api/version") return json({stamp: "web"});
    if (path === "/api/cameras") {
      // بعد الإذن فقط يعرض المتصفح كل الكاميرات (الأمامية والخلفية)
      const p = takePrimed();
      if (p) { const r = await settle(p, 8000); if (r.v) r.v.getTracks().forEach(t => t.stop()); }
      const n = await countCams();
      const busy = T && T.settings.source.kind === "camera" ? [+T.settings.source.value] : [];
      return json({cameras: [...new Set([...Array(n).keys(), ...busy])].sort((a, b) => a - b)});
    }
    if (path === "/api/upload") {
      const r = await api("POST", path, JSON.stringify({name: q.get("name") || "video.mp4"}));
      if (r.code === 200) blobs[JSON.parse(r.body).path] = URL.createObjectURL(body);
      return new Response(r.body, {status: r.code, headers: {"Content-Type": "application/json"}});
    }
    if (path === "/api/log.csv") {
      const r = await api("GET", path);
      return new Response(JSON.parse(r.body).text, {headers: {"Content-Type": "text/csv; charset=utf-8"}});
    }
    const r = await api(method, path, method === "POST" ? (body || "{}") : "{}");
    if (r.code === 200 && path === "/api/source") openSource(JSON.parse(r.body).settings.source);
    if (path === "/api/quit") stop();
    return new Response(r.body, {status: r.code, headers: {"Content-Type": "application/json"}});
  }

  async function downloadLog() {
    const r = await api("GET", "/api/log.csv");
    const j = JSON.parse(r.body);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob(["﻿" + j.text], {type: "text/csv;charset=utf-8"}));
    a.download = j.name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }

  // ---------- /events: القياسات 15 مرة في الثانية كما في app.py
  setInterval(() => { if (tJson && !stopped) for (const l of listeners) if (l.onmessage) l.onmessage({data: tJson}); }, 1000 / 15);

  // ---------- المصدر
  async function countCams() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return 0;
    try { return Math.max(1, (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === "videoinput").length); }
    catch (e) { return 1; }
  }
  let primed = null;                       // {p: وعد البث, t: وقت الطلب}
  function primeCamera() {
    if (primed || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
    const p = navigator.mediaDevices.getUserMedia({video: {width: {ideal: 1280}, height: {ideal: 720}}, audio: false});
    p.catch(() => {});
    primed = {p, t: performance.now()};
  }
  // وعد الكاميرا قد لا ينتهي أبداً إن لم يعرض المتصفح سؤال الإذن: انتظار بحد أقصى، ثم يُغلق البث متى وصل
  async function settle(p, ms) {
    const r = await Promise.race([p.then(v => ({v}), e => ({e})), new Promise(ok => setTimeout(() => ok({late: true}), ms))]);
    if (r.late) p.then(st => st.getTracks().forEach(t => t.stop()), () => {});
    return r;
  }
  function takePrimed() {                // وعد البث المفتوح من لمسة المستخدم إن كان حديثاً (دون انتظاره)
    const pr = primed; primed = null;
    if (!pr) return null;
    if (performance.now() - pr.t > 20000) { pr.p.then(st => st.getTracks().forEach(t => t.stop()), () => {}); return null; }
    return pr.p;
  }
  function srcError(msg) { worker.postMessage({type: "srcerr", ar: msg ? msg.ar : "", en: msg ? msg.en : ""}); }
  function closeSource() {
    if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
    if (video) { video.pause(); video.srcObject = null; video.removeAttribute("src"); video.load(); }
    presented = []; newFrame = false; lastCT = -1;
  }
  function getVideo() {
    if (video) return video;
    video = document.createElement("video");
    video.muted = true; video.playsInline = true; video.setAttribute("playsinline", ""); video.preload = "auto";
    video.style.cssText = "position:fixed;left:0;top:0;width:2px;height:2px;opacity:0.01;pointer-events:none";
    document.body.appendChild(video);
    return video;
  }
  function watchFrames(v, g) {
    if (!v.requestVideoFrameCallback) return;
    const cb = () => { if (g !== gen) return; markFrame(); v.requestVideoFrameCallback(cb); };
    v.requestVideoFrameCallback(cb);
  }
  function markFrame() {
    lastMark = performance.now();
    presented.push(lastMark);
    if (presented.length > 30) presented.shift();
    newFrame = true;
  }
  // سفاري (خاصة مع توفير الطاقة) قد يرفض التشغيل التلقائي: يُشغَّل عند أول لمسة للصفحة
  async function play(v, g) {
    try { await v.play(); }
    catch (e) {
      if (!e || e.name !== "NotAllowedError") throw e;
      srcError(MSG.tap);
      const go = () => { if (g === gen) v.play().catch(() => {}); };
      document.addEventListener("pointerdown", go, {once: true});
    }
  }
  async function openSource(s) {
    const g = ++gen;
    cur = s;
    closeSource();
    const v = getVideo();
    try {
      if (s.kind === "file") {
        v.loop = true;
        v.src = blobs[s.value] || ("clips/" + encodeURIComponent(basename(s.value)));
        await new Promise((ok, bad) => { v.onloadedmetadata = ok; v.onerror = bad; });
        if (g !== gen) return;
        if (s.start) v.currentTime = Math.min(+s.start, Math.max(0, v.duration - 0.2));
        watchFrames(v, g);
        await play(v, g);
      } else if (s.kind === "camera") {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { srcError(MSG.https); return; }
        const denied = e => e && (e.name === "NotAllowedError" || e.name === "SecurityError");
        const deniedMsg = e => ({ar: MSG.denied.ar + ` (${e.name})`, en: MSG.denied.en + ` (${e.name})`});
        let st = null;
        const p = takePrimed();
        if (p) {
          const r = await settle(p, 15000);
          if (r.late) { if (g === gen) srcError(MSG.nopermit); return; }
          if (r.e && denied(r.e)) { srcError(deniedMsg(r.e)); return; }
          st = r.v || null;
        }
        const devs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === "videoinput");
        const d = devs[+s.value];
        if (st && d && d.deviceId) {             // كاميرا غير المطلوبة: تُغلق ويُطلب المختار
          const got = st.getVideoTracks()[0].getSettings().deviceId;
          if (got && got !== d.deviceId) { st.getTracks().forEach(t => t.stop()); st = null; }
        }
        if (!st) {
          const c = {width: {ideal: 1280}, height: {ideal: 720}};
          if (d && d.deviceId) c.deviceId = {exact: d.deviceId};
          const r = await settle(navigator.mediaDevices.getUserMedia({video: c, audio: false}), 15000);
          if (r.late) { if (g === gen) srcError(MSG.nopermit); return; }
          if (r.e) { if (denied(r.e)) { srcError(deniedMsg(r.e)); return; } throw r.e; }
          st = r.v;
        }
        if (g !== gen) { st.getTracks().forEach(t => t.stop()); return; }
        stream = st;
        v.loop = false;
        v.srcObject = st;
        watchFrames(v, g);
        await play(v, g);
      } else {
        srcError(MSG.url);
      }
    } catch (e) {
      if (g !== gen) return;
      const m = s.kind === "camera" ? MSG.camera : MSG.file, why = e && e.name ? ` (${e.name})` : "";
      srcError({ar: m.ar + why, en: m.en + why});
    }
  }

  // ---------- قراءة اللقطات وإرسالها للمحطة
  function display() {
    if (!camCanvas) {
      const el = document.getElementById("cam");
      if (!el || el.tagName !== "CANVAS") return null;
      camCanvas = el; camCtx = el.getContext("2d");
    }
    return camCtx;
  }
  function sendFrame() {
    const v = video, vw = v.videoWidth, vh = v.videoHeight;
    if (!vw || !vh) return;
    const isVR = cur && cur.kind !== "camera" && cur.vr;
    let w, h, buf;
    const ctx = display();
    if (isVR) {
      vr = vr || makeVR();
      if (!vr) { srcError(L("المتصفح لا يدعم WebGL2 اللازم لعرض فيديو 360°", "This browser lacks WebGL2, needed for 360° video")); return; }
      const yaw = T && T.vr ? T.vr.yaw : (cur.yaw || 0);
      const hfov = T ? T.hfov : 70, pitch = T ? +T.settings.pitch_deg : 0;
      const img = vr.render(v, yaw, hfov, pitch);
      w = img.width; h = img.height; buf = img.data.buffer;
      if (ctx) { if (camCanvas.width !== w || camCanvas.height !== h) { camCanvas.width = w; camCanvas.height = h; } ctx.putImageData(img, 0, 0); }
    } else {
      // العرض بدقة البث نفسها (حتى 1280)، والمعالجة بنسخة أصغر: الكاشف يصغّر الصورة إلى عرض
      // 320 قبل أي حساب، وكل القياسات نسبية لعرض الصورة، فالنتيجة واحدة والسرعة ضعفها تقريباً
      const ds = Math.min(1, 1280 / vw), ps = Math.min(1, PROC_W / vw);
      w = Math.round(vw * ps); h = Math.round(vh * ps);
      if (cap.width !== w || cap.height !== h) { cap.width = w; cap.height = h; }
      capCtx.drawImage(v, 0, 0, w, h);
      buf = capCtx.getImageData(0, 0, w, h).data.buffer;
      if (ctx) {
        const dw = Math.round(vw * ds), dh = Math.round(vh * ds);
        if (camCanvas.width !== dw || camCanvas.height !== dh) { camCanvas.width = dw; camCanvas.height = dh; }
        ctx.drawImage(v, 0, 0, dw, dh);
      }
    }
    const fps = presented.length > 1 ? (presented.length - 1) / ((presented[presented.length - 1] - presented[0]) / 1000) : 0;
    inflight = true; lastSend = performance.now();
    worker.postMessage({type: "frame", buf, w, h, cap: Date.now(), fps, sw: vw, sh: vh}, [buf]);
  }
  function tick() {
    requestAnimationFrame(tick);
    if (stopped || !started || !video || video.readyState < 2) return;
    if (!video.requestVideoFrameCallback && video.currentTime !== lastCT) { lastCT = video.currentTime; markFrame(); }
    // بعض المتصفحات (سفاري على الآيباد) لا تستدعي requestVideoFrameCallback لبث الكاميرا: البث يأتي
    // بصورة جديدة دائماً، فتُقرأ صورة كل 40 م.ث على الأقل إن لم يصل نداء
    else if (stream && performance.now() - lastMark > 40) markFrame();
    if (newFrame && !inflight) { newFrame = false; sendFrame(); }
  }
  requestAnimationFrame(tick);
  // بلا صورة جديدة: خطوة ثبات كل 50 م.ث (نفس حلقة المحطة)
  setInterval(() => {
    if (stopped || !started || inflight || performance.now() - lastSend < 50) return;
    inflight = true; lastSend = performance.now();
    worker.postMessage({type: "idle"});
  }, 50);

  function stop() {
    stopped = true;
    closeSource();
    setTimeout(() => worker.terminate(), 300);
  }

  return {
    request, downloadLog, primeCamera,
    listen: l => { listeners.add(l); if (tJson && l.onmessage) setTimeout(() => l.onmessage && l.onmessage({data: tJson}), 0); },
    unlisten: l => listeners.delete(l),
    ready: () => started,
    stats: () => ({...stats}),
  };
}

// ------------------------------------------------------------------ فيديو 360°
// نفس معادلات VRView في station.py (كاميرا عادية داخل صورة equirectangular)، على كرت الشاشة.
function makeVR(OUT_W = 960) {
  const OUT_H = Math.floor(OUT_W * 9 / 16);
  const c = document.createElement("canvas");
  c.width = OUT_W; c.height = OUT_H;
  const gl = c.getContext("webgl2", {antialias: false, premultipliedAlpha: false, preserveDrawingBuffer: true});
  if (!gl) return null;
  const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
  const prog = gl.createProgram();
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, `#version 300 es
in vec2 p; void main(){ gl_Position = vec4(p, 0.0, 1.0); }`));
  gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, `#version 300 es
precision highp float;
uniform sampler2D tex; uniform vec2 outSize; uniform vec2 texel; uniform float fx; uniform float pitch; uniform float yaw01;
out vec4 o;
const float PI = 3.141592653589793;
void main(){
  float x = (gl_FragCoord.x - outSize.x * 0.5) / fx;
  float y = (outSize.y * 0.5 - gl_FragCoord.y) / fx;
  float y2 = y * cos(pitch) + sin(pitch);
  float z2 = -y * sin(pitch) + cos(pitch);
  float lon = atan(x, z2);
  float lat = atan(y2, length(vec2(x, z2)));
  vec2 st = vec2(lon / (2.0 * PI) + 0.5 + yaw01, lat / PI + 0.5) + texel;
  o = texture(tex, vec2(fract(st.x), clamp(st.y, 0.0, 1.0)));
}`));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
  gl.useProgram(prog);
  const vb = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vb);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, "p");
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const U = n => gl.getUniformLocation(prog, n);
  const raw = new Uint8Array(OUT_W * OUT_H * 4);
  gl.viewport(0, 0, OUT_W, OUT_H);
  return {
    render(video, yawDeg, hfovDeg, pitchDeg) {
      const W = video.videoWidth, H = video.videoHeight;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
      gl.uniform2f(U("outSize"), OUT_W, OUT_H);
      gl.uniform2f(U("texel"), 0.5 / W, 0.5 / H);
      gl.uniform1f(U("fx"), (OUT_W / 2) / Math.tan(hfovDeg * Math.PI / 360));
      gl.uniform1f(U("pitch"), pitchDeg * Math.PI / 180);
      gl.uniform1f(U("yaw01"), yawDeg / 360);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.readPixels(0, 0, OUT_W, OUT_H, gl.RGBA, gl.UNSIGNED_BYTE, raw);
      const img = new ImageData(OUT_W, OUT_H), row = OUT_W * 4;
      for (let y = 0; y < OUT_H; y++) img.data.set(raw.subarray((OUT_H - 1 - y) * row, (OUT_H - y) * row), y * row);
      return img;
    },
  };
}
})();
