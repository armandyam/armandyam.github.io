/*
 * Hover mesh: an invisible anisotropic triangular mesh sits behind the page.
 * The triangle under the cursor is outlined, and each time the cursor enters
 * a new triangle a random subset of the triangles touching it flash and fade.
 *
 * The mesh is a lattice in (along, across) coordinates of a curved diagonal
 * feature line. Spacing along the feature is coarse; spacing across it is
 * very fine at the feature and grows geometrically away from it, so the
 * triangles are thin and aligned with the feature nearby (like a mesh adapted
 * to a shock) and roughly isotropic far from it. Points are jittered and each
 * quad is split along a random diagonal so the mesh looks unstructured.
 */
(function () {
  'use strict';

  var H_ALONG = 120;            // px, spacing along the feature
  var H_ACROSS_MIN = 13;        // px, finest spacing across the feature
  var H_ACROSS_MAX = 105;       // px, coarsest spacing across the feature
  var GROWTH = [1.22, 1.38];    // geometric growth of across-spacing, per side
  var JITTER = 0.4;             // point jitter, as a fraction of local spacing
  var FEATURE_ANGLE = -1.08;    // rad, direction of the feature line
  var FEATURE_ORIGIN = [0.6, 0.5]; // feature passes here (fraction of viewport)
  var CURVE_AMPLITUDE = 120;    // px, how far the feature bends
  var CURVE_LENGTH = 450;       // px, length scale of the bend
  var SEED = 1991;

  var NEIGHBOUR_CHANCE = 0.5;   // probability that each touching triangle lights up
  var FADE_MS = 850;            // how long a triangle takes to fade out
  var COLOR = '122, 130, 136';  // site grey ($primary-color)
  var CURSOR_STROKE_ALPHA = 0.35;
  var NEIGHBOUR_STROKE_ALPHA = 0.35;
  var NEIGHBOUR_FILL_ALPHA = 0.07;
  var BUCKET = 64;              // px, cell size of the hit-test index

  if (!window.matchMedia || !window.requestAnimationFrame) return;
  // Needs a real pointer; skip touch-only devices and reduced-motion users.
  if (!window.matchMedia('(hover: hover) and (pointer: fine)').matches) return;
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

  var canvas = document.createElement('canvas');
  canvas.setAttribute('aria-hidden', 'true');
  canvas.style.cssText =
    'position:fixed;top:0;left:0;width:100%;height:100%;z-index:-1;pointer-events:none;';
  var ctx = canvas.getContext('2d');
  if (!ctx) return;

  var width = 0;
  var height = 0;
  var px = [];            // vertex coordinates
  var py = [];
  var tris = [];          // flat vertex indices, three per triangle
  var vertexTris = [];    // vertex index -> triangles using it
  var buckets = [];       // hit-test index: bucket -> candidate triangles
  var bucketCols = 0;
  var bucketRows = 0;
  var cursorTri = -1;     // triangle under the cursor, -1 when none
  var fading = [];        // { tri, born }
  var frameRequested = false;

  // Small seeded generator so the mesh is the same on every page and visit.
  function makeRandom(seed) {
    var state = seed >>> 0;
    return function () {
      state = (state + 0x6D2B79F5) >>> 0;
      var t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Across-feature offsets from 0 out to `reach`, growing geometrically.
  function gradedOffsets(reach, growth) {
    var offsets = [];
    var h = H_ACROSS_MIN;
    var n = 0;
    while (n < reach) {
      n += h;
      offsets.push(n);
      h = Math.min(h * growth, H_ACROSS_MAX);
    }
    return offsets;
  }

  function buildMesh() {
    var random = makeRandom(SEED);
    var ox = FEATURE_ORIGIN[0] * width;
    var oy = FEATURE_ORIGIN[1] * height;
    var tx = Math.cos(FEATURE_ANGLE);   // unit vector along the feature
    var ty = Math.sin(FEATURE_ANGLE);
    var nx = -ty;                       // unit vector across the feature
    var ny = tx;
    // Far enough to cover every viewport corner from the origin, with margin.
    var reach = Math.sqrt(width * width + height * height) + CURVE_AMPLITUDE + H_ALONG;

    var negative = gradedOffsets(reach, GROWTH[0]);
    var positive = gradedOffsets(reach, GROWTH[1]);
    var across = [];
    var i, j;
    for (i = negative.length - 1; i >= 0; i--) across.push(-negative[i]);
    across.push(0);
    for (i = 0; i < positive.length; i++) across.push(positive[i]);

    var nAlong = 2 * Math.ceil(reach / H_ALONG) + 1;
    var nAcross = across.length;
    var gx = new Array(nAlong * nAcross);
    var gy = new Array(nAlong * nAcross);

    for (i = 0; i < nAlong; i++) {
      for (j = 0; j < nAcross; j++) {
        var before = j > 0 ? across[j] - across[j - 1] : H_ACROSS_MAX;
        var after = j < nAcross - 1 ? across[j + 1] - across[j] : H_ACROSS_MAX;
        var a = (i - (nAlong - 1) / 2) * H_ALONG + (random() - 0.5) * JITTER * H_ALONG;
        var n = across[j] + (random() - 0.5) * JITTER * Math.min(before, after);
        n += CURVE_AMPLITUDE * Math.sin(a / CURVE_LENGTH);  // bend the feature
        gx[i * nAcross + j] = ox + a * tx + n * nx;
        gy[i * nAcross + j] = oy + a * ty + n * ny;
      }
    }

    // Split each quad along a random diagonal, keeping only visible triangles
    // and renumbering the vertices they use.
    px = [];
    py = [];
    tris = [];
    vertexTris = [];
    var renumber = {};

    function vertex(g) {
      if (renumber[g] === undefined) {
        renumber[g] = px.length;
        px.push(gx[g]);
        py.push(gy[g]);
        vertexTris.push([]);
      }
      return renumber[g];
    }

    function addTriangle(a, b, c) {
      var minX = Math.min(gx[a], gx[b], gx[c]);
      var maxX = Math.max(gx[a], gx[b], gx[c]);
      var minY = Math.min(gy[a], gy[b], gy[c]);
      var maxY = Math.max(gy[a], gy[b], gy[c]);
      if (maxX < 0 || minX > width || maxY < 0 || minY > height) return;
      var index = tris.length / 3;
      var corners = [vertex(a), vertex(b), vertex(c)];
      for (var k = 0; k < 3; k++) {
        tris.push(corners[k]);
        vertexTris[corners[k]].push(index);
      }
    }

    for (i = 0; i < nAlong - 1; i++) {
      for (j = 0; j < nAcross - 1; j++) {
        var p00 = i * nAcross + j;
        var p01 = p00 + 1;
        var p10 = p00 + nAcross;
        var p11 = p10 + 1;
        if (random() < 0.5) {
          addTriangle(p00, p10, p11);
          addTriangle(p00, p11, p01);
        } else {
          addTriangle(p00, p10, p01);
          addTriangle(p10, p11, p01);
        }
      }
    }

    buildBuckets();
  }

  function buildBuckets() {
    bucketCols = Math.ceil(width / BUCKET) + 1;
    bucketRows = Math.ceil(height / BUCKET) + 1;
    buckets = new Array(bucketCols * bucketRows);
    for (var t = 0; t < tris.length / 3; t++) {
      var a = tris[3 * t], b = tris[3 * t + 1], c = tris[3 * t + 2];
      var c0 = Math.max(0, Math.floor(Math.min(px[a], px[b], px[c]) / BUCKET));
      var c1 = Math.min(bucketCols - 1, Math.floor(Math.max(px[a], px[b], px[c]) / BUCKET));
      var r0 = Math.max(0, Math.floor(Math.min(py[a], py[b], py[c]) / BUCKET));
      var r1 = Math.min(bucketRows - 1, Math.floor(Math.max(py[a], py[b], py[c]) / BUCKET));
      for (var r = r0; r <= r1; r++) {
        for (var col = c0; col <= c1; col++) {
          var key = r * bucketCols + col;
          if (!buckets[key]) buckets[key] = [];
          buckets[key].push(t);
        }
      }
    }
  }

  function contains(t, x, y) {
    var a = tris[3 * t], b = tris[3 * t + 1], c = tris[3 * t + 2];
    var d1 = (x - px[b]) * (py[a] - py[b]) - (px[a] - px[b]) * (y - py[b]);
    var d2 = (x - px[c]) * (py[b] - py[c]) - (px[b] - px[c]) * (y - py[c]);
    var d3 = (x - px[a]) * (py[c] - py[a]) - (px[c] - px[a]) * (y - py[a]);
    var hasNegative = d1 < 0 || d2 < 0 || d3 < 0;
    var hasPositive = d1 > 0 || d2 > 0 || d3 > 0;
    return !(hasNegative && hasPositive);
  }

  function triangleAt(x, y) {
    if (x < 0 || y < 0 || x > width || y > height) return -1;
    var candidates = buckets[Math.floor(y / BUCKET) * bucketCols + Math.floor(x / BUCKET)];
    if (!candidates) return -1;
    for (var i = 0; i < candidates.length; i++) {
      if (contains(candidates[i], x, y)) return candidates[i];
    }
    return -1;
  }

  function resize() {
    var dpr = window.devicePixelRatio || 1;
    width = window.innerWidth;
    height = window.innerHeight;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // Triangle numbering changes with the viewport, so drop anything in flight.
    cursorTri = -1;
    fading = [];
    buildMesh();
    requestFrame();
  }

  function requestFrame() {
    if (frameRequested) return;
    frameRequested = true;
    window.requestAnimationFrame(draw);
  }

  function drawTriangle(t, strokeAlpha, fillAlpha) {
    var a = tris[3 * t], b = tris[3 * t + 1], c = tris[3 * t + 2];
    ctx.beginPath();
    ctx.moveTo(px[a], py[a]);
    ctx.lineTo(px[b], py[b]);
    ctx.lineTo(px[c], py[c]);
    ctx.closePath();
    if (fillAlpha > 0) {
      ctx.fillStyle = 'rgba(' + COLOR + ',' + fillAlpha + ')';
      ctx.fill();
    }
    ctx.strokeStyle = 'rgba(' + COLOR + ',' + strokeAlpha + ')';
    ctx.stroke();
  }

  function draw(now) {
    frameRequested = false;
    ctx.clearRect(0, 0, width, height);
    ctx.lineWidth = 1;
    ctx.lineJoin = 'round';

    var alive = [];
    for (var i = 0; i < fading.length; i++) {
      var item = fading[i];
      var life = 1 - (now - item.born) / FADE_MS;
      if (life <= 0) continue;
      alive.push(item);
      drawTriangle(item.tri, NEIGHBOUR_STROKE_ALPHA * life, NEIGHBOUR_FILL_ALPHA * life);
    }
    fading = alive;

    if (cursorTri >= 0) drawTriangle(cursorTri, CURSOR_STROKE_ALPHA, 0);

    // Keep animating only while something is still fading.
    if (fading.length) requestFrame();
  }

  // Light up a random subset of the triangles sharing a vertex with `t`.
  function addNeighbours(t) {
    var now = window.performance.now();
    var seen = {};
    seen[t] = true;
    for (var k = 0; k < 3; k++) {
      var around = vertexTris[tris[3 * t + k]];
      for (var i = 0; i < around.length; i++) {
        var other = around[i];
        if (seen[other]) continue;
        seen[other] = true;
        if (Math.random() < NEIGHBOUR_CHANCE) fading.push({ tri: other, born: now });
      }
    }
  }

  function onMove(event) {
    var t = triangleAt(event.clientX, event.clientY);
    if (t === cursorTri) return;
    cursorTri = t;
    if (t >= 0) addNeighbours(t);
    requestFrame();
  }

  function onLeave() {
    cursorTri = -1;
    requestFrame();
  }

  // The canvas sits behind the content (z-index -1), so an opaque <body>
  // background would paint over it. Move that background up to <html>.
  function exposeBackground() {
    var body = document.body;
    var background = window.getComputedStyle(body).backgroundColor;
    if (!background || background === 'transparent' || background === 'rgba(0, 0, 0, 0)') return;
    document.documentElement.style.backgroundColor = background;
    body.style.backgroundColor = 'transparent';
  }

  function start() {
    exposeBackground();
    document.body.appendChild(canvas);
    resize();
    window.addEventListener('resize', resize);
    window.addEventListener('mousemove', onMove, { passive: true });
    document.documentElement.addEventListener('mouseleave', onLeave);
    window.addEventListener('blur', onLeave);
  }

  if (document.body) {
    start();
  } else {
    document.addEventListener('DOMContentLoaded', start);
  }
})();
