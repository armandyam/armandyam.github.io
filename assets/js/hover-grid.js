/*
 * Hover mesh: an invisible triangular mesh sits behind the page. The triangle
 * under the cursor is outlined, and each time the cursor enters a new
 * triangle a random subset of the triangles touching it flash and fade.
 *
 * The mesh is a lattice of near-equilateral triangles with jittered points,
 * so it reads as an unstructured but good-quality isotropic mesh.
 *
 * Nothing is drawn on top of page content. Every piece of text, image and
 * icon is measured and cut out of the canvas, with small gaps between pieces
 * (between lines, paragraphs, a heading and its text) closed up so the mesh
 * never shows as slivers inside the content. It shows in all the remaining
 * white space: the page margins, the gaps in the top bar, below the sidebar,
 * beside a narrow card, and so on.
 */
(function () {
  'use strict';

  var EDGE = 84;                // px, target triangle edge length
  var JITTER = 0.22;            // point jitter, as a fraction of EDGE
  var SEED = 1991;

  var NEIGHBOUR_CHANCE = 0.5;   // probability that each touching triangle lights up
  var FADE_MS = 850;            // how long a triangle takes to fade out
  var COLOR = '122, 130, 136';  // site grey ($primary-color)
  var CURSOR_STROKE_ALPHA = 0.35;
  var NEIGHBOUR_STROKE_ALPHA = 0.35;
  var NEIGHBOUR_FILL_ALPHA = 0.07;
  var BUCKET = 64;              // px, cell size of the hit-test index

  // Content the mesh must stay out of.
  // Regions are measured separately and never merged with each other, so the
  // sidebar and the article stay two blocks with free space below the shorter.
  var REGION_SELECTOR = '.masthead, .sidebar, .page__footer';
  // Non-text content (text is picked up automatically), plus rows whose
  // columns should be cut out as one piece (date + text in the updates list).
  var SOLID_SELECTOR = 'img, svg, video, iframe, canvas, input, button, select, textarea, i[class], .update-item';
  var MASK_CELL = 6;            // px, resolution the cut-outs are computed at
  var CLOSE_CELLS = 8;          // gaps up to twice this many cells are closed up
  var MARGIN_CELLS = 2;         // breathing room kept around content, in cells
  var CONTAINER_SLACK = 60;     // px, a block this much taller than its text is a container
  var SHORT_TEXT_RATIO = 0.6;   // text narrower than this share of its block is hugged
  var REMEASURE_MS = 150;       // debounce for re-measuring the content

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
  var regions = [];       // { root, blocks: [{ x, y, w, h }] relative to root }
  var measureTimer = null;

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

  function buildMesh() {
    var random = makeRandom(SEED);
    var rowHeight = EDGE * Math.sqrt(3) / 2;
    // One extra ring of points on every side so the viewport is fully covered.
    var nCols = Math.ceil(width / EDGE) + 4;
    var nRows = Math.ceil(height / rowHeight) + 4;
    var r, c;

    px = [];
    py = [];
    for (r = 0; r < nRows; r++) {
      for (c = 0; c < nCols; c++) {
        var shift = r % 2 ? 0.5 : 0;   // odd rows sit half an edge to the right
        px.push((c - 2 + shift) * EDGE + (random() - 0.5) * 2 * JITTER * EDGE);
        py.push((r - 2) * rowHeight + (random() - 0.5) * 2 * JITTER * EDGE);
      }
    }

    tris = [];
    vertexTris = [];
    for (var v = 0; v < px.length; v++) vertexTris.push([]);

    function addTriangle(a, b, d) {
      var index = tris.length / 3;
      tris.push(a, b, d);
      vertexTris[a].push(index);
      vertexTris[b].push(index);
      vertexTris[d].push(index);
    }

    for (r = 0; r < nRows - 1; r++) {
      for (c = 0; c < nCols - 1; c++) {
        var top = r * nCols + c;
        var bottom = top + nCols;
        if (r % 2) {
          // Upper row is the shifted one.
          addTriangle(top, bottom + 1, bottom);
          addTriangle(top, top + 1, bottom + 1);
        } else {
          // Lower row is the shifted one.
          addTriangle(top, top + 1, bottom);
          addTriangle(top + 1, bottom + 1, bottom);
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

  function isVisible(element) {
    if (typeof element.checkVisibility === 'function') {
      return element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    }
    return true;
  }

  // Grow (or shrink) the filled cells of a grid by `radius` cells in every
  // direction, one axis at a time. Cells outside the grid count as empty.
  function morph(grid, cols, rows, radius, grow) {
    var out = new Uint8Array(grid.length);
    var pass, line, i, count, lines, length, stride, offset;
    for (pass = 0; pass < 2; pass++) {
      lines = pass ? cols : rows;
      length = pass ? rows : cols;
      stride = pass ? cols : 1;
      for (line = 0; line < lines; line++) {
        offset = pass ? line : line * cols;
        count = 0;
        for (i = 0; i < Math.min(radius, length); i++) count += grid[offset + i * stride];
        for (i = 0; i < length; i++) {
          if (i + radius < length) count += grid[offset + (i + radius) * stride];
          if (i - radius - 1 >= 0) count -= grid[offset + (i - radius - 1) * stride];
          out[offset + i * stride] = grow ? (count > 0 ? 1 : 0) : (count === 2 * radius + 1 ? 1 : 0);
        }
      }
      grid = out;
      out = new Uint8Array(grid.length);
    }
    return grid;
  }

  // Turn loose content pieces into the rectangles to cut out. The pieces are
  // drawn on a coarse grid, grown so that nearby pieces fuse, then shrunk
  // back to leave just a small margin. Unlike a bounding box, this closes
  // small gaps without swallowing large empty areas next to narrow content.
  function buildBlocks(pieces) {
    var pad = CLOSE_CELLS + 1;
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    var i, x, y;
    for (i = 0; i < pieces.length; i++) {
      minX = Math.min(minX, pieces[i].x);
      minY = Math.min(minY, pieces[i].y);
      maxX = Math.max(maxX, pieces[i].x + pieces[i].w);
      maxY = Math.max(maxY, pieces[i].y + pieces[i].h);
    }
    var originX = Math.floor(minX / MASK_CELL) - pad;
    var originY = Math.floor(minY / MASK_CELL) - pad;
    var cols = Math.ceil(maxX / MASK_CELL) + pad - originX;
    var rows = Math.ceil(maxY / MASK_CELL) + pad - originY;
    var grid = new Uint8Array(cols * rows);

    for (i = 0; i < pieces.length; i++) {
      var x0 = Math.floor(pieces[i].x / MASK_CELL) - originX;
      var x1 = Math.ceil((pieces[i].x + pieces[i].w) / MASK_CELL) - originX;
      var y0 = Math.floor(pieces[i].y / MASK_CELL) - originY;
      var y1 = Math.ceil((pieces[i].y + pieces[i].h) / MASK_CELL) - originY;
      for (y = y0; y < y1; y++) grid.fill(1, y * cols + x0, y * cols + x1);
    }

    grid = morph(grid, cols, rows, CLOSE_CELLS, true);
    grid = morph(grid, cols, rows, CLOSE_CELLS - MARGIN_CELLS, false);

    // Read the grid back as rectangles: horizontal runs of filled cells,
    // stacked into one rectangle while consecutive rows repeat the same run.
    var blocks = [];
    var open = {};
    for (y = 0; y <= rows; y++) {
      var next = {};
      if (y < rows) {
        x = 0;
        while (x < cols) {
          if (!grid[y * cols + x]) { x++; continue; }
          var start = x;
          while (x < cols && grid[y * cols + x]) x++;
          var key = start + ':' + x;
          next[key] = open[key] || { x: start, w: x - start, y: y, h: 0 };
          next[key].h++;
          delete open[key];
        }
      }
      for (var done in open) {
        blocks.push({
          x: (open[done].x + originX) * MASK_CELL,
          y: (open[done].y + originY) * MASK_CELL,
          w: open[done].w * MASK_CELL,
          h: open[done].h * MASK_CELL
        });
      }
      open = next;
    }
    return blocks;
  }

  // Find every piece of visible content and store it as cut-out blocks,
  // positioned relative to its region so sticky regions can move on scroll.
  function measureContent() {
    var roots = [document.body];
    var found = document.querySelectorAll(REGION_SELECTOR);
    var i, k;
    for (i = 0; i < found.length; i++) roots.push(found[i]);
    var origins = [];
    var pieces = [];
    for (i = 0; i < roots.length; i++) {
      origins.push(roots[i].getBoundingClientRect());
      pieces.push([]);
    }

    function regionOf(element) {
      var region = element.closest(REGION_SELECTOR);
      var index = region ? roots.indexOf(region) : 0;
      return index < 0 ? 0 : index;
    }

    function add(element, boxes) {
      var index = regionOf(element);
      for (var b = 0; b < boxes.length; b++) {
        var box = boxes[b];
        if (box.width < 2 || box.height < 2) continue;
        pieces[index].push({
          x: box.left - origins[index].left,
          y: box.top - origins[index].top,
          w: box.width,
          h: box.height
        });
      }
    }

    // Text is cut out as the box of the block that holds it (the paragraph,
    // heading, list item, link button or card), not line by line, so a column
    // of text gets one straight edge instead of following every line ending.
    // Two exceptions, where the block's box says little about where the text
    // is and the text's own line boxes are used instead: loose text sitting
    // directly in a big container, and (in the main content) short text in a
    // wide block, such as a section heading, which would otherwise leave a
    // blank strip running across the page next to it.
    var range = document.createRange();
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
    var blocks = [];      // block elements holding text
    var texts = [];       // per block: { lines: [boxes], top, bottom, left, right }
    var node;
    while ((node = walker.nextNode())) {
      var parent = node.parentElement;
      if (!parent || !/\S/.test(node.nodeValue)) continue;
      var tag = parent.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') continue;
      if (!isVisible(parent)) continue;
      var block = parent;
      while (block !== document.body && block.parentElement &&
             /^(inline|contents)$/.test(window.getComputedStyle(block).display)) {
        block = block.parentElement;
      }
      var at = blocks.indexOf(block);
      if (at < 0) {
        at = blocks.length;
        blocks.push(block);
        texts.push({ lines: [], top: Infinity, bottom: -Infinity, left: Infinity, right: -Infinity });
      }
      range.selectNodeContents(node);
      var lines = range.getClientRects();
      for (k = 0; k < lines.length; k++) {
        texts[at].lines.push(lines[k]);
        texts[at].top = Math.min(texts[at].top, lines[k].top);
        texts[at].bottom = Math.max(texts[at].bottom, lines[k].bottom);
        texts[at].left = Math.min(texts[at].left, lines[k].left);
        texts[at].right = Math.max(texts[at].right, lines[k].right);
      }
    }
    for (i = 0; i < blocks.length; i++) {
      var box = blocks[i].getBoundingClientRect();
      var textHeight = texts[i].bottom - texts[i].top;
      var textWidth = texts[i].right - texts[i].left;
      var isContainer = blocks[i] === document.body || box.height > textHeight + CONTAINER_SLACK;
      var isShortText = regionOf(blocks[i]) === 0 && textWidth < SHORT_TEXT_RATIO * box.width;
      if (!isContainer && !isShortText) {
        add(blocks[i], [box]);
      } else {
        add(blocks[i], texts[i].lines);
      }
    }

    var solids = document.querySelectorAll(SOLID_SELECTOR);
    for (k = 0; k < solids.length; k++) {
      if (solids[k] === canvas || !isVisible(solids[k])) continue;
      add(solids[k], [solids[k].getBoundingClientRect()]);
    }

    regions = [];
    for (i = 0; i < roots.length; i++) {
      if (pieces[i].length) regions.push({ root: roots[i], blocks: buildBlocks(pieces[i]) });
    }
    requestFrame();
  }

  function scheduleMeasure() {
    if (measureTimer) window.clearTimeout(measureTimer);
    measureTimer = window.setTimeout(function () {
      measureTimer = null;
      measureContent();
    }, REMEASURE_MS);
  }

  // Viewport rectangles currently covered by page content.
  function contentRects() {
    var rects = [];
    for (var i = 0; i < regions.length; i++) {
      var origin = regions[i].root.getBoundingClientRect();
      var blocks = regions[i].blocks;
      for (var b = 0; b < blocks.length; b++) {
        var x = origin.left + blocks[b].x;
        var y = origin.top + blocks[b].y;
        var w = blocks[b].w;
        var h = blocks[b].h;
        if (x > width || y > height || x + w < 0 || y + h < 0) continue;
        rects.push({ x: x, y: y, w: w, h: h });
      }
    }
    return rects;
  }

  function overContent(x, y, rects) {
    for (var i = 0; i < rects.length; i++) {
      var rect = rects[i];
      if (x >= rect.x && x <= rect.x + rect.w && y >= rect.y && y <= rect.y + rect.h) return true;
    }
    return false;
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

    // Cut the mesh out of everywhere the page has content.
    var rects = contentRects();
    for (var k = 0; k < rects.length; k++) {
      ctx.clearRect(rects[k].x, rects[k].y, rects[k].w, rects[k].h);
    }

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
    // Over content the effect is switched off entirely.
    var t = overContent(event.clientX, event.clientY, contentRects())
      ? -1
      : triangleAt(event.clientX, event.clientY);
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
    measureContent();
    window.addEventListener('resize', resize);
    // Re-measure whenever the layout can have changed: resize, late-loading
    // images and fonts, the theme's intro animation, content changing height.
    window.addEventListener('resize', scheduleMeasure);
    window.addEventListener('load', scheduleMeasure);
    window.setTimeout(measureContent, 1200);
    if (window.ResizeObserver) new window.ResizeObserver(scheduleMeasure).observe(document.body);
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(scheduleMeasure);
    window.addEventListener('mousemove', onMove, { passive: true });
    // Content moves under a fixed canvas, so the cut-outs must follow it.
    window.addEventListener('scroll', requestFrame, { passive: true });
    document.documentElement.addEventListener('mouseleave', onLeave);
    window.addEventListener('blur', onLeave);
  }

  if (document.body) {
    start();
  } else {
    document.addEventListener('DOMContentLoaded', start);
  }
})();
