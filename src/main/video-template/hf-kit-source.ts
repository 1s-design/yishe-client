/**
 * Lightweight Free-Director Runtime SDK mounted to `vendor/hf-kit.js`
 * inside every HyperFrames render project.
 *
 * Design principle: ONLY provide safe, deterministic, offline-seek-compatible
 * primitives (timeline mount, audio-synced captions, smooth transitions,
 * Ken Burns drift, proxy counters, SVG path draw) — NEVER lock scene layout
 * or creative templates.
 */
export const HF_KIT_JS = `(function (global) {
  "use strict";

  var HF = global.HF || {};

  HF.version = "1.0.0";

  HF.mountTimeline = function (id, durationSec) {
    var compId = id || "main";
    var tl = global.gsap.timeline({ paused: true });
    global.__timelines = global.__timelines || {};
    global.__timelines[compId] = tl;
    if (typeof durationSec === "number" && durationSec > 0) {
      tl.set({}, {}, durationSec);
    }
    return tl;
  };

  HF.transition = function (tl, fromEl, toEl, at, opts) {
    var o = opts || {};
    var type = o.type || "crossfade";
    var dur = typeof o.duration === "number" ? o.duration : 0.48;
    var ease = o.ease || "power2.inOut";
    var from = typeof fromEl === "string" ? document.querySelector(fromEl) : fromEl;
    var to = typeof toEl === "string" ? document.querySelector(toEl) : toEl;
    if (!tl || !to) return;

    var baseZ = typeof o.zIndex === "number" ? o.zIndex : 10;
    tl.set(to, { zIndex: baseZ, visibility: "visible", pointerEvents: "auto" }, at);

    if (type === "wipe-up") {
      tl.fromTo(
        to,
        { opacity: 1, clipPath: "inset(100% 0% 0% 0%)" },
        { opacity: 1, clipPath: "inset(0% 0% 0% 0%)", duration: dur, ease: ease },
        at
      );
    } else if (type === "wipe-left") {
      tl.fromTo(
        to,
        { opacity: 1, clipPath: "inset(0% 0% 0% 100%)" },
        { opacity: 1, clipPath: "inset(0% 0% 0% 0%)", duration: dur, ease: ease },
        at
      );
    } else if (type === "push-left") {
      tl.fromTo(
        to,
        { opacity: 1, xPercent: 100 },
        { opacity: 1, xPercent: 0, duration: dur, ease: ease },
        at
      );
      if (from) {
        tl.to(from, { xPercent: -18, opacity: 0.4, duration: dur, ease: ease }, at);
      }
    } else if (type === "zoom-through") {
      tl.fromTo(
        to,
        { opacity: 0, scale: 1.06 },
        { opacity: 1, scale: 1, duration: dur, ease: ease },
        at
      );
      if (from) {
        tl.to(from, { scale: 0.96, opacity: 0, duration: dur, ease: ease }, at);
      }
    } else {
      // default smooth crossfade: incoming covers first, zero blank gap
      tl.fromTo(to, { opacity: 0 }, { opacity: 1, duration: dur, ease: ease }, at);
    }

    if (from && type !== "zoom-through") {
      tl.to(from, { opacity: 0, duration: dur * 0.7, ease: "power1.out" }, at + dur * 0.35);
    }
    if (from) {
      tl.set(from, { visibility: "hidden", zIndex: 1 }, at + dur + 0.08);
    }
  };

  HF.kenBurns = function (tl, imgEl, start, end, opts) {
    var o = opts || {};
    var el = typeof imgEl === "string" ? document.querySelector(imgEl) : imgEl;
    if (!tl || !el || end <= start) return;
    var sFrom = typeof o.scaleFrom === "number" ? o.scaleFrom : 1.0;
    var sTo = typeof o.scaleTo === "number" ? o.scaleTo : 1.08;
    var xFrom = typeof o.xFrom === "number" ? o.xFrom : 0;
    var xTo = typeof o.xTo === "number" ? o.xTo : -10;
    var yFrom = typeof o.yFrom === "number" ? o.yFrom : 0;
    var yTo = typeof o.yTo === "number" ? o.yTo : -6;
    tl.fromTo(
      el,
      { scale: sFrom, x: xFrom, y: yFrom, transformOrigin: "50% 50%" },
      { scale: sTo, x: xTo, y: yTo, duration: end - start, ease: "none" },
      start
    );
  };

  HF.counter = function (tl, targetEl, fromVal, toVal, start, duration, opts) {
    var o = opts || {};
    var el = typeof targetEl === "string" ? document.querySelector(targetEl) : targetEl;
    if (!tl || !el) return;
    var decimals = typeof o.decimals === "number" ? o.decimals : 0;
    var prefix = o.prefix || "";
    var suffix = o.suffix || "";
    var useComma = o.comma === true;
    var ease = o.ease || "power2.out";

    function fmt(v) {
      var n = Number(v);
      if (!isFinite(n)) n = 0;
      var s = n.toFixed(decimals);
      if (useComma) {
        var parts = s.split(".");
        parts[0] = parts[0].replace(/\\B(?=(\\d{3})+(?!\\d))/g, ",");
        s = parts.join(".");
      }
      return prefix + s + suffix;
    }

    var state = { _v: fromVal };
    Object.defineProperty(state, "val", {
      enumerable: true,
      get: function () { return state._v; },
      set: function (v) {
        state._v = v;
        el.textContent = fmt(v);
      },
    });
    el.textContent = fmt(fromVal);
    tl.to(state, { val: toVal, duration: Math.max(0.1, duration || 1.2), ease: ease }, start);
  };

  HF.drawPath = function (tl, pathEl, start, duration, opts) {
    var o = opts || {};
    var els = typeof pathEl === "string" ? document.querySelectorAll(pathEl) : [pathEl];
    var ease = o.ease || "power2.out";
    var stagger = typeof o.stagger === "number" ? o.stagger : 0.08;
    for (var i = 0; i < els.length; i++) {
      var p = els[i];
      if (!p || typeof p.getTotalLength !== "function") continue;
      var len = p.getTotalLength();
      if (!len || !isFinite(len)) continue;
      p.style.strokeDasharray = String(len);
      p.style.strokeDashoffset = String(len);
      tl.fromTo(
        p,
        { strokeDashoffset: len },
        { strokeDashoffset: 0, duration: Math.max(0.15, duration || 1.0), ease: ease },
        start + i * stagger
      );
    }
  };

  HF.captions = function (tl, segments, opts) {
    if (!tl || !Array.isArray(segments) || segments.length === 0) return null;
    var o = opts || {};
    var root = o.container
      ? (typeof o.container === "string" ? document.querySelector(o.container) : o.container)
      : document.getElementById("root") || document.body;
    if (!root) return null;

    var bottomPx = typeof o.bottom === "number" ? o.bottom : 260;
    var sidePx = typeof o.side === "number" ? o.side : 64;
    var fontSize = typeof o.fontSize === "number" ? o.fontSize : 36;
    var accent = o.accent || "#D9532F";
    var zIndex = typeof o.zIndex === "number" ? o.zIndex : 900;

    var wrap = document.createElement("div");
    wrap.id = "hf-caption-track";
    wrap.style.cssText =
      "position:absolute;left:" + sidePx + "px;right:" + sidePx + "px;bottom:" + bottomPx + "px;" +
      "z-index:" + zIndex + ";pointer-events:none;display:flex;justify-content:center;align-items:center;";
    root.appendChild(wrap);

    var highlightWords = Array.isArray(o.highlightWords) ? o.highlightWords : [];
    function formatText(text) {
      var safe = String(text || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
      highlightWords.forEach(function (w) {
        if (!w) return;
        var esc = String(w).replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&");
        safe = safe.replace(
          new RegExp(esc, "g"),
          '<span style="color:' + accent + ';font-weight:700;">' + w + "</span>"
        );
      });
      return safe;
    }

    segments.forEach(function (seg, idx) {
      if (!seg || !seg.text) return;
      var s = typeof seg.start === "number" ? seg.start : idx * 3;
      var e = typeof seg.end === "number" ? seg.end : s + 3;
      if (e <= s) e = s + 0.5;

      var pill = document.createElement("div");
      pill.style.cssText =
        "position:absolute;left:0;right:0;margin:0 auto;max-width:100%;" +
        "display:flex;justify-content:center;opacity:0;transform:translateY(10px);";

      var inner = document.createElement("div");
      inner.style.cssText =
        "display:inline-block;padding:12px 24px;border-radius:10px;" +
        "background:rgba(12,15,20,0.78);color:#F7F5F0;" +
        "font-family:'PingFang SC','Helvetica Neue',sans-serif;" +
        "font-size:" + fontSize + "px;font-weight:500;line-height:1.42;" +
        "letter-spacing:0.02em;text-align:center;max-width:100%;word-break:break-word;" +
        "box-shadow:0 6px 24px rgba(0,0,0,0.22);";
      inner.innerHTML = formatText(seg.text);

      pill.appendChild(inner);
      wrap.appendChild(pill);

      var fadeIn = Math.min(0.22, (e - s) * 0.25);
      var fadeOut = Math.min(0.18, (e - s) * 0.2);
      tl.fromTo(
        pill,
        { opacity: 0, y: 10 },
        { opacity: 1, y: 0, duration: fadeIn, ease: "power2.out" },
        s
      );
      tl.to(
        pill,
        { opacity: 0, y: -6, duration: fadeOut, ease: "power1.in" },
        Math.max(s + fadeIn + 0.05, e - fadeOut)
      );
    });

    return wrap;
  };

  global.HF = HF;
})(window);
`;
