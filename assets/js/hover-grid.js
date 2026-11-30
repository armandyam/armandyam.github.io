/*
 * Hover grid: faint boxes that light up and fade behind the page content as
 * the mouse moves. The viewport is treated as an invisible grid; the cell
 * under the cursor is outlined, and each time the cursor enters a new cell a
 * random subset of its eight neighbours flashes and fades out.
 */
(function () {
  'use strict';

  var CELL_SIZE = 75;           // px, side of one grid cell
  var NEIGHBOUR_CHANCE = 0.5;   // probability that each neighbour lights up
  var FADE_MS = 850;            // how long a neighbour takes to fade out
  var COLOR = '122, 130, 136';  // site grey ($primary-color)
  var CURSOR_STROKE_ALPHA = 0.3;
  var NEIGHBOUR_STROKE_ALPHA = 0.35;
  var NEIGHBOUR_FILL_ALPHA = 0.07;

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
  var cursorCol = null;   // cell under the cursor, null when outside the window
  var cursorRow = null;
  var cells = [];         // fading neighbours: { col, row, born }
  var frameRequested = false;

  function resize() {
    var dpr = window.devicePixelRatio || 1;
    width = window.innerWidth;
    height = window.innerHeight;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    requestFrame();
  }

  function requestFrame() {
    if (frameRequested) return;
    frameRequested = true;
    window.requestAnimationFrame(draw);
  }

  function drawCell(col, row, strokeAlpha, fillAlpha) {
    var x = col * CELL_SIZE;
    var y = row * CELL_SIZE;
    if (fillAlpha > 0) {
      ctx.fillStyle = 'rgba(' + COLOR + ',' + fillAlpha + ')';
      ctx.fillRect(x, y, CELL_SIZE, CELL_SIZE);
    }
    ctx.strokeStyle = 'rgba(' + COLOR + ',' + strokeAlpha + ')';
    // Offset by half a pixel so the 1px outline stays crisp.
    ctx.strokeRect(x + 0.5, y + 0.5, CELL_SIZE - 1, CELL_SIZE - 1);
  }

  function draw(now) {
    frameRequested = false;
    ctx.clearRect(0, 0, width, height);
    ctx.lineWidth = 1;

    var alive = [];
    for (var i = 0; i < cells.length; i++) {
      var cell = cells[i];
      var life = 1 - (now - cell.born) / FADE_MS;
      if (life <= 0) continue;
      alive.push(cell);
      drawCell(cell.col, cell.row, NEIGHBOUR_STROKE_ALPHA * life, NEIGHBOUR_FILL_ALPHA * life);
    }
    cells = alive;

    if (cursorCol !== null) {
      drawCell(cursorCol, cursorRow, CURSOR_STROKE_ALPHA, 0);
    }

    // Keep animating only while something is still fading.
    if (cells.length) requestFrame();
  }

  function addNeighbours(col, row) {
    var now = window.performance.now();
    var maxCol = Math.ceil(width / CELL_SIZE);
    var maxRow = Math.ceil(height / CELL_SIZE);
    for (var dRow = -1; dRow <= 1; dRow++) {
      for (var dCol = -1; dCol <= 1; dCol++) {
        if (dRow === 0 && dCol === 0) continue;
        var c = col + dCol;
        var r = row + dRow;
        if (c < 0 || r < 0 || c >= maxCol || r >= maxRow) continue;
        if (Math.random() < NEIGHBOUR_CHANCE) {
          cells.push({ col: c, row: r, born: now });
        }
      }
    }
  }

  function onMove(event) {
    var col = Math.floor(event.clientX / CELL_SIZE);
    var row = Math.floor(event.clientY / CELL_SIZE);
    if (col === cursorCol && row === cursorRow) return;
    cursorCol = col;
    cursorRow = row;
    addNeighbours(col, row);
    requestFrame();
  }

  function onLeave() {
    cursorCol = null;
    cursorRow = null;
    requestFrame();
  }

  function start() {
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
