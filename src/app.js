/* A3/A4 试卷裁切工具 —— 本地离线版
 * PDF 使用 pdf.js 预览 + pdf-lib 原生矢量裁切，图片使用 Canvas 裁切；
 * 全部文件仅在浏览器本地处理，不上传服务器。 */
(function () {
  'use strict';

  var A4_W = 595.28, A4_H = 841.89, A4_RATIO = 210 / 297;
  var IS_WECHAT = /MicroMessenger/i.test(navigator.userAgent || '');
  var IS_MOBILE = /Android|iPhone|iPad|iPod|Mobile|HarmonyOS|MicroMessenger/i.test(navigator.userAgent || '') ||
    ((navigator.maxTouchPoints || 0) > 1 && Math.min(window.innerWidth, window.innerHeight) < 820);
  var PREVIEW_EDGE = IS_WECHAT ? 900 : (IS_MOBILE ? 1100 : 1800);
  var PREVIEW_PIXELS = IS_WECHAT ? 500000 : (IS_MOBILE ? 800000 : 2500000);
  var IMAGE_EDGE = IS_WECHAT ? 1600 : (IS_MOBILE ? 2000 : 3600);
  var RASTER_EDGE = IS_WECHAT ? 1500 : 1800;
  var SNAP_STEPS = [0.25, 1 / 3, 0.5, 2 / 3, 0.75];

  var $ = function (id) { return document.getElementById(id); };
  var dom = {
    fileInput: $('fileInput'), uploadArea: $('uploadArea'), fileMeta: $('fileMeta'),
    pageList: $('pageList'), pageCount: $('pageCount'), estimateCount: $('estimateCount'),
    toast: $('toast'), loading: $('loadingOverlay'), loadingText: $('loadingText'),
    progressFill: $('progressFill'), progressText: $('progressText'),
    result: $('resultOverlay'), resultTitle: $('resultTitle'), resultText: $('resultText'),
    resultHint: $('resultHint'), resultDownload: $('resultDownload'),
    wechatNotice: $('wechatNotice'), exportScope: $('exportScope'),
    rangeWrap: $('rangeWrap'), pageRange: $('pageRange'), undoBtn: $('undoBtn'),
    exportName: $('exportName')
  };

  var state = {
    pages: [], selected: -1, resultUrl: null, busy: false,
    loadToken: 0, undo: []
  };
  var srcDocCache = new Map();

  function toast(msg, ms) {
    dom.toast.textContent = msg;
    dom.toast.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { dom.toast.hidden = true; }, ms || 3500);
  }
  function showLoading(text) {
    dom.loadingText.textContent = text || '处理中…';
    dom.progressFill.style.width = '0%';
    dom.progressText.textContent = '';
    dom.loading.hidden = false;
  }
  function progress(pct, text) {
    dom.progressFill.style.width = Math.max(0, Math.min(100, pct)) + '%';
    if (text) dom.progressText.textContent = text;
  }
  function hideLoading() { dom.loading.hidden = true; }
  function nextTick() { return new Promise(function (r) { setTimeout(r, 0); }); }
  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
  function base64ToUint8(base64) {
    var bin = atob(base64), len = bin.length, out = new Uint8Array(len);
    for (var i = 0; i < len; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function canvasToJpegBytes(canvas, quality) {
    var url = canvas.toDataURL('image/jpeg', quality || 0.9);
    return base64ToUint8(url.split(',')[1]);
  }
  function freeCanvas(c) { try { c.width = 0; c.height = 0; } catch (e) {} }

  function parseRange(str, total) {
    var found = {};
    String(str || '').split(/[,，\s]+/).forEach(function (part) {
      if (!part) return;
      var m = part.match(/^(\d+)\s*[-~]\s*(\d+)$/);
      if (m) {
        var a = +m[1], b = +m[2];
        if (a > b) { var t = a; a = b; b = t; }
        for (var i = Math.max(1, a); i <= Math.min(total, b); i++) found[i] = true;
      } else if (/^\d+$/.test(part)) {
        var n = +part;
        if (n >= 1 && n <= total) found[n] = true;
      }
    });
    return Object.keys(found).map(Number).sort(function (a, b) { return a - b; })
      .map(function (n) { return n - 1; });
  }

  function getExportPages() {
    var scope = dom.exportScope.value;
    if (scope === 'selected') return state.selected >= 0 ? [state.selected] : [];
    if (scope === 'custom') return parseRange(dom.pageRange.value, state.pages.length);
    return state.pages.map(function (p, i) { return i; });
  }

  function getPageRegions(page, mode) {
    var regions = [];
    if (mode === 'cut') {
      var vRatios = page.cutLines.filter(function (l) { return l.dir !== 'h'; })
        .map(function (l) { return l.ratio; }).sort(function (a, b) { return a - b; });
      var hRatios = page.cutLines.filter(function (l) { return l.dir === 'h'; })
        .map(function (l) { return l.ratio; }).sort(function (a, b) { return a - b; });
      var xs = [0].concat(vRatios.filter(function (r, k, arr) { return k === 0 || r !== arr[k - 1]; }), [1]);
      var ys = [0].concat(hRatios.filter(function (r, k, arr) { return k === 0 || r !== arr[k - 1]; }), [1]);
      for (var xi = 0; xi < xs.length - 1; xi++) {
        for (var yi = 0; yi < ys.length - 1; yi++) {
          regions.push({ x1: xs[xi], x2: xs[xi + 1], y1: ys[yi], y2: ys[yi + 1] });
        }
      }
    }
    page.masks.forEach(function (m) {
      regions.push({
        x1: m.xRatio, x2: m.xRatio + m.widthRatio,
        y1: m.yRatio, y2: m.yRatio + m.heightRatio
      });
    });
    return regions;
  }

  // ---------- 文件导入 ----------
  function isPdf(f) { return /\.pdf$/i.test(f.name) || f.type === 'application/pdf'; }

  async function handleFiles(files) {
    if (!files || !files.length) return;
    if (state.busy) { toast('正在处理中，请稍候'); return; }
    var pdfFiles = [], images = [];
    for (var i = 0; i < files.length; i++) {
      if (isPdf(files[i])) pdfFiles.push(files[i]);
      else if (/^image\//.test(files[i].type || '')) images.push(files[i]);
    }
    if (!pdfFiles.length && !images.length) { toast('仅支持 PDF 或图片文件'); return; }

    state.busy = true; setButtonsDisabled(true);
    var token = ++state.loadToken;
    try {
      for (var k = 0; k < pdfFiles.length; k++) {
        if (token !== state.loadToken) return;
        await loadPdf(pdfFiles[k], token);
      }
      if (token !== state.loadToken) return;
      if (images.length) await loadImages(images, token);
      if (token !== state.loadToken) return;
      refreshAll();
      toast('已加载，共 ' + state.pages.length + ' 页');
    } catch (err) {
      console.error(err);
      toast('文件处理失败：' + (err && err.message ? err.message : '请重试'));
    } finally {
      state.busy = false; setButtonsDisabled(false); hideLoading();
      dom.fileInput.value = '';
    }
  }

  async function loadPdf(file, token) {
    showLoading('正在读取 PDF…');
    progress(10, file.name || '读取文件中');
    var data = new Uint8Array(await file.arrayBuffer());
    await nextTick();
    var doc = await pdfjsLib.getDocument({ data: data, useWorkerFetch: false }).promise;
    if (token !== state.loadToken) { try { doc.destroy(); } catch (e) {} return; }
    progress(25, '共 ' + doc.numPages + ' 页，正在生成预览');
    var origCount = state.pages.length;
    for (var i = 1; i <= doc.numPages; i++) {
      if (token !== state.loadToken) return;
      var pdfPage = await doc.getPage(i);
      var vp0 = pdfPage.getViewport({ scale: 1 });
      var page = {
        type: 'pdf', pdfFile: file, pdfDoc: doc, pdfIndex: i - 1, pdfPage: pdfPage,
        canvas: document.createElement('canvas'),
        cutLines: [], masks: [], card: null, stage: null, footer: null,
        name: file.name || 'PDF', widthPt: vp0.width, heightPt: vp0.height
      };
      state.pages.push(page);
      await renderPreview(page);
      progress(25 + 70 * i / doc.numPages, '预览 ' + i + ' / ' + doc.numPages + ' 页');
      await nextTick();
    }
    if (state.selected < 0 && origCount < state.pages.length) state.selected = origCount;
  }

  async function loadImages(files, token) {
    for (var k = 0; k < files.length; k++) {
      if (token !== state.loadToken) return;
      progress(0, '正在处理图片 ' + (k + 1) + ' / ' + files.length);
      var img = await fileToImage(files[k]);
      var edge = Math.max(img.naturalWidth || img.width, img.naturalHeight || img.height);
      var scale = Math.min(1, IMAGE_EDGE / edge);
      var w = Math.max(1, Math.round((img.naturalWidth || img.width) * scale));
      var h = Math.max(1, Math.round((img.naturalHeight || img.height) * scale));
      var canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      canvas.getContext('2d').drawImage(img, 0, 0, w, h);
      if (state.selected < 0) state.selected = state.pages.length;
      state.pages.push({
        type: 'image', canvas: canvas, file: files[k],
        cutLines: [], masks: [], card: null, stage: null, footer: null,
        name: files[k].name || ('图片' + (k + 1)), widthPt: w, heightPt: h
      });
      revokeImage(img);
      await nextTick();
    }
  }

  function fileToImage(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () { img._objUrl = url; resolve(img); };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('图片解码失败')); };
      img.src = url;
    });
  }
  function revokeImage(img) { try { URL.revokeObjectURL(img._objUrl); } catch (e) {} img.src = ''; }

  async function renderPreview(page) {
    if (page.type === 'image' || !page.pdfPage) return;
    var vp0 = page.pdfPage.getViewport({ scale: 1 });
    var scale = Math.min(PREVIEW_EDGE / Math.max(vp0.width, vp0.height),
      Math.sqrt(PREVIEW_PIXELS / Math.max(1, vp0.width * vp0.height)), 1.5);
    scale = Math.max(0.05, scale);
    var vp = page.pdfPage.getViewport({ scale: scale });
    page.canvas.width = Math.max(1, Math.floor(vp.width));
    page.canvas.height = Math.max(1, Math.floor(vp.height));
    try {
      await page.pdfPage.render({ canvasContext: page.canvas.getContext('2d'), viewport: vp }).promise;
    } catch (e) { console.warn('预览渲染失败', e); }
  }

  // ---------- 页面卡片与交互 ----------
  function refreshAll() {
    dom.pageCount.textContent = '(' + state.pages.length + ')';
    dom.pageList.innerHTML = '';
    state.pages.forEach(function (page, i) { createCard(page, i); });
    if (!state.pages.length) {
      dom.pageList.innerHTML = '<div class="empty-state">还没有页面，请先上传 PDF / 图片，或点击右上角「加载示例」</div>';
    }
    dom.fileMeta.hidden = !state.pages.length;
    if (state.pages.length) {
      var pdfCount = state.pages.filter(function (p) { return p.type === 'pdf'; }).length;
      dom.fileMeta.innerHTML = '';
      var text = document.createElement('span');
      text.textContent = '共 ' + state.pages.length + ' 页' +
        (pdfCount ? '（PDF ' + pdfCount + ' 页' + (state.pages.length > pdfCount ? ' + 图片 ' + (state.pages.length - pdfCount) + ' 张' : '') + '）' : '');
      dom.fileMeta.appendChild(text);
      var clearBtn = document.createElement('button');
      clearBtn.type = 'button'; clearBtn.className = 'btn btn-sm btn-ghost';
      clearBtn.textContent = '清空全部';
      clearBtn.addEventListener('click', clearAll);
      dom.fileMeta.appendChild(clearBtn);
    }
    updateEstimate();
  }

  function createCard(page, index) {
    var card = document.createElement('div');
    card.className = 'page-card' + (index === state.selected ? ' selected' : '');
    var header = document.createElement('div');
    header.className = 'page-header';

    var title = document.createElement('div');
    title.className = 'page-title';
    var b = document.createElement('b');
    b.textContent = '第 ' + (index + 1) + ' 页';
    var badge = document.createElement('span');
    badge.className = 'page-badge';
    badge.textContent = page.type === 'pdf' ? 'PDF' : '图片';
    title.appendChild(b); title.appendChild(badge);

    var right = document.createElement('div');
    right.style.display = 'flex'; right.style.alignItems = 'center'; right.style.gap = '4px';
    var size = document.createElement('span');
    size.className = 'page-size';
    var ratio = page.widthPt / Math.max(1, page.heightPt);
    var orient = ratio > 1.03 ? '横向' : (ratio < 0.97 ? '纵向' : '方形');
    size.textContent = Math.round(page.widthPt) + '×' + Math.round(page.heightPt) + ' ' + orient;
    var del = document.createElement('button');
    del.type = 'button'; del.className = 'page-del'; del.title = '删除此页'; del.textContent = '×';
    del.addEventListener('click', function (e) {
      e.stopPropagation();
      pushUndoFor(page);
      removePageAt(state.pages.indexOf(page));
    });
    right.appendChild(size); right.appendChild(del);
    header.appendChild(title); header.appendChild(right);

    var stage = document.createElement('div');
    stage.className = 'page-stage';
    stage.appendChild(page.canvas);

    var footer = document.createElement('div');
    footer.className = 'page-footer';
    card.appendChild(header); card.appendChild(stage); card.appendChild(footer);
    dom.pageList.appendChild(card);
    page.card = card; page.stage = stage; page.footer = footer;

    card.addEventListener('click', function () { selectPage(index); });
    page.cutLines.slice().forEach(function (line) { drawCutLine(page, line); });
    page.masks.slice().forEach(function (m) { drawMask(page, m); });
    updateFooter(page);
  }

  function removePageAt(index) {
    if (index < 0 || index >= state.pages.length) return;
    state.pages.splice(index, 1);
    if (state.selected === index) state.selected = state.pages.length ? Math.min(index, state.pages.length - 1) : -1;
    else if (state.selected > index) state.selected--;
    refreshAll();
    toast('已删除第 ' + (index + 1) + ' 页');
  }

  function selectPage(index) {
    state.selected = index;
    state.pages.forEach(function (p, i) { p.card.classList.toggle('selected', i === index); });
    updateEstimate();
  }

  function updateFooter(page) {
    if (!page.footer) return;
    var v = page.cutLines.filter(function (l) { return l.dir !== 'h'; }).length;
    var h = page.cutLines.length - v;
    var out = getPageRegions(page, 'cut').length;
    page.footer.innerHTML = '';
    var left = document.createElement('span');
    left.innerHTML = '竖线 <b>' + v + '</b> · 横线 <b>' + h + '</b> · 遮罩 <b>' + page.masks.length + '</b>';
    var est = document.createElement('span');
    est.className = 'est';
    est.textContent = '≈ ' + out + ' 张 A4';
    page.footer.appendChild(left); page.footer.appendChild(est);
  }

  function updateEstimate() {
    var indices = getExportPages();
    var total = 0;
    indices.forEach(function (i) {
      var p = state.pages[i];
      if (p) total += getPageRegions(p, 'cut').length;
    });
    dom.estimateCount.textContent = String(total);
    updateUndoButton();
  }

  function updateUndoButton() {
    dom.undoBtn.disabled = !state.undo.length || state.busy;
  }

  function snapshot(page) {
    return {
      cutLines: page.cutLines.map(function (l) { return { ratio: l.ratio, dir: l.dir }; }),
      masks: page.masks.map(function (m) {
        return { xRatio: m.xRatio, yRatio: m.yRatio, widthRatio: m.widthRatio, heightRatio: m.heightRatio };
      })
    };
  }
  function pushUndoFor(page) {
    if (!page) return;
    state.undo.push({ pageIndex: state.pages.indexOf(page), snap: snapshot(page) });
    if (state.undo.length > 60) state.undo.shift();
    updateUndoButton();
  }
  function undo() {
    if (!state.undo.length || state.busy) return;
    var action = state.undo.pop();
    var page = state.pages[action.pageIndex];
    if (page) {
      clearLines(page); clearMasks(page);
      action.snap.cutLines.forEach(function (l) { addCutLine(page, l.ratio, l.dir); });
      action.snap.masks.forEach(function (m) { addMask(page, m); });
      updateFooter(page);
      selectPage(state.pages.indexOf(page));
      toast('已撤销上一步');
    }
    updateEstimate();
  }

  function snapRatio(r) {
    for (var i = 0; i < SNAP_STEPS.length; i++) {
      if (Math.abs(r - SNAP_STEPS[i]) < 0.012) return SNAP_STEPS[i];
    }
    return r;
  }

  function addCutLine(page, ratio, dir) {
    if (!page || !page.stage) return;
    dir = dir === 'h' ? 'h' : 'v';
    var line = { ratio: ratio == null ? 0.5 : ratio, dir: dir, el: null };
    page.cutLines.push(line);
    drawCutLine(page, line);
    updateFooter(page);
    return line;
  }
  function drawCutLine(page, line) {
    var horizontal = line.dir === 'h';
    var el = document.createElement('div');
    el.className = 'cut-line' + (horizontal ? ' horizontal' : '');
    function layout() {
      if (horizontal) el.style.top = (line.ratio * 100) + '%';
      else el.style.left = (line.ratio * 100) + '%';
      el.dataset.label = Math.round(line.ratio * 100) + '%';
    }
    layout();
    line.el = el;
    page.stage.appendChild(el);

    el.addEventListener('pointerdown', function (e) {
      e.stopPropagation(); e.preventDefault();
      pushUndoFor(page);
      selectPage(state.pages.indexOf(page));
      el.setPointerCapture(e.pointerId);
      var rect = page.stage.getBoundingClientRect();
      var startX = e.clientX, startY = e.clientY;
      var moved = false;
      var longPress = setTimeout(function () {
        if (!moved) { removeLine(page, line); }
      }, 650);
      function move(ev) {
        if (Math.abs(ev.clientX - startX) > 5 || Math.abs(ev.clientY - startY) > 5) moved = true;
        var r = horizontal
          ? (ev.clientY - rect.top) / rect.height
          : (ev.clientX - rect.left) / rect.width;
        line.ratio = clamp(snapRatio(r), 0.02, 0.98);
        layout();
      }
      function up() {
        clearTimeout(longPress);
        el.removeEventListener('pointermove', move);
        el.removeEventListener('pointerup', up);
        el.removeEventListener('pointercancel', up);
      }
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', up);
      el.addEventListener('pointercancel', up);
    });
    el.addEventListener('dblclick', function (e) {
      e.stopPropagation();
      pushUndoFor(page);
      removeLine(page, line);
    });
  }
  function removeLine(page, line) {
    var i = page.cutLines.indexOf(line);
    if (i >= 0) page.cutLines.splice(i, 1);
    if (line.el && line.el.parentNode) line.el.parentNode.removeChild(line.el);
    updateFooter(page);
    updateEstimate();
  }
  function clearLines(page) {
    page.cutLines.slice().forEach(function (l) { removeLine(page, l); });
  }

  function initialMaskRect(page) {
    var p = page.widthPt / Math.max(1, page.heightPt);
    var w = Math.min(0.92, 0.92 * A4_RATIO / p);
    var h = w * p / A4_RATIO;
    return { xRatio: (1 - w) / 2, yRatio: (1 - h) / 2, widthRatio: w, heightRatio: h };
  }
  function addMask(page, rect) {
    if (!page || !page.stage) return;
    var m = rect ? {
      xRatio: rect.xRatio, yRatio: rect.yRatio,
      widthRatio: rect.widthRatio, heightRatio: rect.heightRatio
    } : initialMaskRect(page);
    page.masks.push(m);
    drawMask(page, m);
    updateFooter(page);
    updateEstimate();
    return m;
  }
  function addTwoMasks(page) {
    var p = page.widthPt / Math.max(1, page.heightPt);
    var rects;
    if (p >= 1) {
      // 横向 A3：左右各一张 A4 竖版
      var w = Math.min(0.5, 0.96 * A4_RATIO / p);
      var h = w * p / A4_RATIO;
      rects = [
        { xRatio: (1 - 2 * w) / 2, yRatio: (1 - h) / 2, widthRatio: w, heightRatio: h },
        { xRatio: (1 - 2 * w) / 2 + w, yRatio: (1 - h) / 2, widthRatio: w, heightRatio: h }
      ];
    } else {
      // 纵向 A3：上下各一张 A4 横版
      var h2 = Math.min(0.5, 0.96 * p / A4_RATIO);
      var w2 = h2 * A4_RATIO / p;
      rects = [
        { xRatio: (1 - w2) / 2, yRatio: (1 - 2 * h2) / 2, widthRatio: w2, heightRatio: h2 },
        { xRatio: (1 - w2) / 2, yRatio: (1 - 2 * h2) / 2 + h2, widthRatio: w2, heightRatio: h2 }
      ];
    }
    pushUndoFor(page);
    rects.forEach(function (r) { addMask(page, r); });
    updateFooter(page);
    selectPage(state.pages.indexOf(page));
  }
  function drawMask(page, m) {
    var el = document.createElement('div');
    el.className = 'a4-mask';
    el.innerHTML = '<div class="mask-label">A4</div><button type="button" class="mask-remove" aria-label="移除">×</button><div class="mask-handle"></div>';
    m.el = el;
    page.stage.appendChild(el);
    function layout() {
      el.style.left = (m.xRatio * 100) + '%';
      el.style.top = (m.yRatio * 100) + '%';
      el.style.width = (m.widthRatio * 100) + '%';
      el.style.height = (m.heightRatio * 100) + '%';
    }
    layout();
    var p = page.widthPt / Math.max(1, page.heightPt);
    el.querySelector('.mask-remove').addEventListener('pointerdown', function (e) { e.stopPropagation(); });
    el.querySelector('.mask-remove').addEventListener('click', function (e) {
      e.stopPropagation();
      pushUndoFor(page);
      removeMask(page, m);
    });
    el.addEventListener('pointerdown', function (e) {
      if (e.target.classList.contains('mask-handle') || e.target.classList.contains('mask-remove')) return;
      e.stopPropagation(); e.preventDefault();
      pushUndoFor(page);
      selectPage(state.pages.indexOf(page));
      el.setPointerCapture(e.pointerId);
      var rect = page.stage.getBoundingClientRect();
      var startX = e.clientX, startY = e.clientY, ox = m.xRatio, oy = m.yRatio;
      function move(ev) {
        m.xRatio = clamp(ox + (ev.clientX - startX) / rect.width, 0, 1 - m.widthRatio);
        m.yRatio = clamp(oy + (ev.clientY - startY) / rect.height, 0, 1 - m.heightRatio);
        layout();
      }
      function up() {
        el.removeEventListener('pointermove', move);
        el.removeEventListener('pointerup', up);
        el.removeEventListener('pointercancel', up);
      }
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', up);
      el.addEventListener('pointercancel', up);
    });
    el.querySelector('.mask-handle').addEventListener('pointerdown', function (e) {
      e.stopPropagation(); e.preventDefault();
      pushUndoFor(page);
      el.setPointerCapture(e.pointerId);
      var rect = page.stage.getBoundingClientRect();
      var startX = e.clientX, ow = m.widthRatio, ox = m.xRatio, oy = m.yRatio, oh = m.heightRatio;
      function move(ev) {
        var maxW = Math.min(1 - ox, (1 - oy) * A4_RATIO / p);
        var maxH = Math.min(1 - oy, (1 - ox) * p / A4_RATIO);
        var w = clamp(ow + (ev.clientX - startX) / rect.width, 0.12, maxW);
        var h = clamp(oh + w / (A4_RATIO / p) - ow / (A4_RATIO / p), 0.12, maxH);
        m.widthRatio = Math.min(w, h * A4_RATIO / p);
        m.heightRatio = m.widthRatio * p / A4_RATIO;
        layout();
      }
      function up() {
        el.removeEventListener('pointermove', move);
        el.removeEventListener('pointerup', up);
        el.removeEventListener('pointercancel', up);
      }
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', up);
      el.addEventListener('pointercancel', up);
    });
  }
  function removeMask(page, m) {
    var i = page.masks.indexOf(m);
    if (i >= 0) page.masks.splice(i, 1);
    if (m.el && m.el.parentNode) m.el.parentNode.removeChild(m.el);
    updateFooter(page);
    updateEstimate();
  }
  function clearMasks(page) {
    page.masks.slice().forEach(function (m) { removeMask(page, m); });
  }

  function smartSplit(page) {
    var ratio = page.widthPt / Math.max(1, page.heightPt);
    var dir = ratio >= 1 ? 'v' : 'h';
    pushUndoFor(page);
    addCutLine(page, 0.5, dir);
    updateFooter(page);
    return dir;
  }

  function clearAll() {
    if (state.busy) return;
    if (state.pages.length && !confirm('确定清空所有页面吗？')) return;
    state.pages = []; state.selected = -1; state.undo = [];
    state.pages.forEach(function (p) { if (p.pdfDoc) { try { p.pdfDoc.destroy(); } catch (e) {} } });
    srcDocCache.clear();
    state.loadToken++;
    refreshAll();
    toast('已清空');
  }

  function setButtonsDisabled(disabled) {
    ['smartSplitAll', 'selectAllAddCutLines', 'selectAllAddHLine', 'addCutLine', 'addHLine',
      'removeCutLines', 'removeMasks', 'addA4Mask', 'addTwoMasks', 'exportCutPdf',
      'exportMaskPdf', 'clearAll', 'loadDemo', 'undoBtn'].forEach(function (id) {
      var el = $(id);
      if (el) el.disabled = disabled || (id === 'undoBtn' && !state.undo.length);
    });
  }

  // ---------- 示例试卷 ----------
  function loadDemo() {
    if (state.busy) return;
    var c = document.createElement('canvas');
    c.width = 1190; c.height = 842; // A3 横向
    var ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.strokeStyle = '#d8dbe3'; ctx.lineWidth = 2;
    ctx.strokeRect(24, 24, c.width - 48, c.height - 48);
    ctx.setLineDash([8, 8]); ctx.beginPath();
    ctx.moveTo(c.width / 2, 24); ctx.lineTo(c.width / 2, c.height - 24); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#1f2430'; ctx.textAlign = 'center';
    ctx.font = 'bold 30px "Microsoft YaHei", sans-serif';
    ctx.fillText('小学数学单元测试卷（A3 示例）', c.width / 2, 78);
    ctx.font = '16px "Microsoft YaHei", sans-serif'; ctx.fillStyle = '#6b7280';
    ctx.fillText('姓名：__________   班级：__________   得分：__________', c.width / 2, 112);
    ctx.textAlign = 'left'; ctx.fillStyle = '#1f2430'; ctx.font = 'bold 20px "Microsoft YaHei", sans-serif';
    ctx.fillText('一、计算题', 60, 165); ctx.fillText('二、应用题', 655, 165);
    ctx.font = '17px "Microsoft YaHei", sans-serif';
    for (var i = 0; i < 8; i++) {
      var col = i < 4 ? 60 : 655;
      var row = i < 4 ? i : i - 4;
      ctx.fillText((i + 1) + '. ' + (col === 60 ? '计算：' + (12 + i) + ' × ' + (7 + i) + ' = ______' : '应用：一箱苹果有 ' + (20 + i * 3) + ' 个，卖出 ' + (5 + i) + ' 个，还剩多少个？'), col, 215 + row * 90);
      ctx.strokeStyle = '#eef0f5'; ctx.beginPath();
      ctx.moveTo(col, 240 + row * 90); ctx.lineTo(col + 470, 240 + row * 90); ctx.stroke();
    }
    ctx.fillStyle = '#e8590c'; ctx.font = '15px "Microsoft YaHei", sans-serif';
    ctx.fillText('虚线为 A3 中线，拆分为两张标准 A4 后正好各占一页', 60, 790);
    state.pages.push({
      type: 'image', canvas: c, file: null,
      cutLines: [], masks: [], card: null, stage: null, footer: null,
      name: '示例试卷.png', widthPt: c.width, heightPt: c.height
    });
    state.selected = state.pages.length - 1;
    refreshAll();
    smartSplit(state.pages[state.selected]);
    refreshAll();
    toast('已加载示例 A3 试卷并自动添加竖向中线');
  }

  // ---------- 导出 ----------
  function getSrcDoc(file) {
    if (!srcDocCache.has(file)) {
      srcDocCache.set(file, file.arrayBuffer().then(function (ab) {
        return PDFLib.PDFDocument.load(new Uint8Array(ab), { ignoreEncryption: true });
      }));
    }
    return srcDocCache.get(file);
  }

  async function exportPdf(mode) {
    if (state.busy) return;
    if (!state.pages.length) { toast('请先上传文件'); return; }
    var indices = getExportPages();
    if (!indices.length) { toast('没有符合范围的页面，请检查页码范围'); return; }
    var maskTotal = indices.reduce(function (s, i) { return s + state.pages[i].masks.length; }, 0);
    if (mode === 'mask' && !maskTotal) { toast('请至少添加一个 A4 遮罩'); return; }

    var pref = $('exportMode').value;
    var compact = pref === 'compact';
    var quality = pref === 'compact' ? 0.68 : (pref === 'balanced' ? 0.85 : 0.94);
    var rot = getRotate();

    state.busy = true; setButtonsDisabled(true);
    showLoading((mode === 'mask' ? '正在生成遮罩 PDF…' : '正在生成裁切线 PDF…') +
      (compact ? '（省空间模式）' : '（原始高清）'));
    try {
      var out = await PDFLib.PDFDocument.create();
      out.setTitle((dom.exportName.value || 'A4试卷导出').trim() || 'A4试卷导出');
      var total = indices.length, count = 0;
      for (var k = 0; k < total; k++) {
        var pageIndex = indices[k];
        var page = state.pages[pageIndex];
        progress(k / total * 100, '正在处理第 ' + (k + 1) + ' / ' + total + ' 页');
        var regions = getPageRegions(page, mode);
        var srcDoc = (!compact && page.type === 'pdf') ? await getSrcDoc(page.pdfFile) : null;
        for (var r = 0; r < regions.length; r++) {
          await addRegion(out, srcDoc, page, regions[r], pageIndex, compact, quality, rot);
          count++;
        }
        await nextTick();
      }
      if (!count) { toast('没有可导出的区域，请检查裁切线或遮罩'); return; }
      progress(96, '正在保存 PDF…');
      await nextTick();
      var bytes = await out.save();
      var blob = new Blob([bytes], { type: 'application/pdf' });
      var baseName = (dom.exportName.value || '').trim();
      if (!baseName && state.pages[indices[0]] && state.pages[indices[0]].name) {
        baseName = state.pages[indices[0]].name.replace(/\.[^.]+$/, '');
      }
      var name = (baseName || 'A4试卷导出') + (mode === 'mask' ? '_遮罩' : '_裁切线') + '.pdf';
      deliverPdf(blob, name, count, compact);
      progress(100, '完成');
    } catch (err) {
      console.error('导出失败', err);
      toast('导出失败：' + (err && err.message ? err.message : '请重试'));
    } finally {
      state.busy = false; setButtonsDisabled(false); hideLoading();
    }
  }

  function getRotate() {
    var v = parseInt($('rotateMode').value, 10);
    return (v === 90 || v === 180 || v === 270) ? v : 0;
  }
  function pdfRotate(rot) { return (360 - (rot || 0)) % 360; }

  async function addRegion(out, srcDoc, page, rect, pageIndex, compact, quality, rotateMode) {
    var rot = typeof rotateMode === 'number' ? rotateMode : getRotate();
    var x1 = clamp(rect.x1, 0, 1), x2 = clamp(rect.x2, 0, 1);
    var y1 = clamp(rect.y1, 0, 1), y2 = clamp(rect.y2, 0, 1);
    if (x2 - x1 < 0.002 || y2 - y1 < 0.002) return;

    if (page.type === 'pdf') {
      if (compact) {
        var rasterCompact = await renderPdfRaster(page.pdfDoc, page.pdfIndex, true);
        await addRasterRegion(out, rasterCompact, x1, y1, x2, y2, quality, rot);
        freeCanvas(rasterCompact);
        return;
      }
      if (srcDoc) {
        await addNativeRegion(out, srcDoc, page.pdfIndex, x1, y1, x2, y2, rot);
        return;
      }
      var raster = await renderPdfRaster(page.pdfDoc, page.pdfIndex, false);
      await addRasterRegion(out, raster, x1, y1, x2, y2, 1.0, rot);
      freeCanvas(raster);
      return;
    }
    await addRasterRegion(out, page.canvas, x1, y1, x2, y2, quality, rot);
  }

  // 将 /Rotate 与 CropBox 归一化到 0 度，使裁切坐标与 pdf.js 预览的视觉坐标一致，全程保持矢量。
  // PDF 的 cm 是前乘（CTM' = M × CTM），因此前缀矩阵表示「原 PDF 用户坐标 -> 归一化坐标」，
  // 即视觉旋转矩阵的逆：把原页面内容映射到与预览一致的视觉方向。
  function normalizePageRotation(page, doc) {
    var rot = ((page.getRotation().angle % 360) + 360) % 360;
    var crop = page.getCropBox();
    var media = page.getMediaBox();
    var x0 = Math.max(crop.x, media.x), y0 = Math.max(crop.y, media.y);
    var x1 = Math.min(crop.x + crop.width, media.x + media.width);
    var y1 = Math.min(crop.y + crop.height, media.y + media.height);
    if (x1 - x0 < 1 || y1 - y0 < 1) {
      x0 = media.x; y0 = media.y; x1 = media.x + media.width; y1 = media.y + media.height;
    }
    var W = x1 - x0, H = y1 - y0;
    var swap = (rot === 90 || rot === 270);
    var vw = swap ? H : W, vh = swap ? W : H;
    var m;
    if (rot === 90) m = [0, -1, 1, 0, -y0, x0 + W];
    else if (rot === 180) m = [-1, 0, 0, -1, x0 + W, y0 + H];
    else if (rot === 270) m = [0, 1, -1, 0, y0 + H, -x0];
    else m = [1, 0, 0, 1, -x0, -y0];

    page.setRotation(PDFLib.degrees(0));
    var ctx = doc.context;
    var dict = PDFLib.PDFDict.withContext(ctx);
    var prefix = PDFLib.PDFContentStream.of(dict, [
      PDFLib.PDFOperator.of('q', []),
      PDFLib.PDFOperator.of('cm', m.map(function (v) { return PDFLib.PDFNumber.of(v); }))
    ], false);
    var suffix = PDFLib.PDFContentStream.of(dict, [PDFLib.PDFOperator.of('Q', [])], false);
    var contents = page.node.Contents();
    var prefixRef = ctx.register(prefix), suffixRef = ctx.register(suffix);
    if (contents instanceof PDFLib.PDFArray) {
      contents.insert(0, prefixRef);
      contents.push(suffixRef);
    } else if (contents) {
      page.node.set(PDFLib.PDFName.of('Contents'), ctx.register(PDFLib.PDFArray.withContext(ctx, [prefixRef, contents, suffixRef])));
    } else {
      page.node.set(PDFLib.PDFName.of('Contents'), ctx.register(PDFLib.PDFArray.withContext(ctx, [prefixRef, suffixRef])));
    }
    page.setMediaBox(0, 0, vw, vh);
    page.setCropBox(0, 0, vw, vh);
    return { width: vw, height: vh };
  }

  async function addNativeRegion(out, srcDoc, pageIndex, x1, y1, x2, y2, rot) {
    var copies = await out.copyPages(srcDoc, [pageIndex]);
    var copy = copies[0];
    var size = normalizePageRotation(copy, out);
    var x = x1 * size.width;
    var y = (1 - y2) * size.height;
    var w = Math.max(0.01, (x2 - x1) * size.width);
    var h = Math.max(0.01, (y2 - y1) * size.height);
    copy.setMediaBox(x, y, w, h);
    copy.setCropBox(x, y, w, h);
    copy.translateContent(-x, -y);
    var embedded = await out.embedPage(copy);
    drawEmbedded(out, embedded, w, h, rot);
  }

  function drawEmbedded(out, embedded, w, h, rot) {
    rot = rot || 0;
    var swap = (rot === 90 || rot === 270);
    var vw = swap ? h : w, vh = swap ? w : h;
    if (!(w > 0) || !(h > 0) || !(vw > 0) || !(vh > 0)) return;
    var a4 = out.addPage([A4_W, A4_H]);
    var scale = Math.min(A4_W / vw, A4_H / vh);
    var fw = w * scale, fh = h * scale;
    var deg = pdfRotate(rot);
    var theta = deg * Math.PI / 180;
    var cos = Math.cos(theta), sin = Math.sin(theta);
    var xs = [0, fw * cos, -fh * sin, fw * cos - fh * sin];
    var ys = [0, fw * sin, fh * cos, fw * sin + fh * cos];
    var minX = Math.min.apply(null, xs), maxX = Math.max.apply(null, xs);
    var minY = Math.min.apply(null, ys), maxY = Math.max.apply(null, ys);
    var x = (A4_W - (maxX - minX)) / 2 - minX;
    var y = (A4_H - (maxY - minY)) / 2 - minY;
    a4.drawPage(embedded, {
      x: x, y: y, width: fw, height: fh,
      rotate: PDFLib.degrees(deg)
    });
  }

  async function renderPdfRaster(pdfDoc, pageIndex, compact) {
    var pdfPage = await pdfDoc.getPage(pageIndex + 1);
    var vp0 = pdfPage.getViewport({ scale: 1 });
    var edge = compact ? (IS_WECHAT ? 1200 : 1500) : RASTER_EDGE;
    var pixels = compact ? 900000 : 1600000;
    var scale = Math.min(edge / Math.max(vp0.width, vp0.height),
      Math.sqrt(pixels / Math.max(1, vp0.width * vp0.height)));
    scale = Math.max(0.05, scale);
    var vp = pdfPage.getViewport({ scale: scale });
    var c = document.createElement('canvas');
    c.width = Math.max(1, Math.floor(vp.width));
    c.height = Math.max(1, Math.floor(vp.height));
    await pdfPage.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
    return c;
  }

  async function addRasterRegion(out, source, x1, y1, x2, y2, quality, rotateMode) {
    if (!source || !source.width || !source.height) return;
    var sx = Math.round(x1 * source.width), sy = Math.round(y1 * source.height);
    var sw = Math.max(1, Math.round((x2 - x1) * source.width));
    var sh = Math.max(1, Math.round((y2 - y1) * source.height));
    sw = Math.min(sw, source.width - sx); sh = Math.min(sh, source.height - sy);
    if (sw <= 0 || sh <= 0) return;
    var rot = typeof rotateMode === 'number' ? rotateMode : getRotate();
    var swap = (rot === 90 || rot === 270);
    var crop = document.createElement('canvas');
    crop.width = swap ? sh : sw; crop.height = swap ? sw : sh;
    var ctx = crop.getContext('2d');
    if (!rot) {
      ctx.drawImage(source, sx, sy, sw, sh, 0, 0, sw, sh);
    } else {
      ctx.save();
      ctx.translate(crop.width / 2, crop.height / 2);
      ctx.rotate(rot * Math.PI / 180);
      ctx.drawImage(source, sx, sy, sw, sh, -sw / 2, -sh / 2, sw, sh);
      ctx.restore();
    }
    var jpg = canvasToJpegBytes(crop, quality);
    freeCanvas(crop);
    var img = await out.embedJpg(jpg);
    var a4 = out.addPage([A4_W, A4_H]);
    var vw = swap ? sh : sw, vh = swap ? sw : sh;
    var scale = Math.min(A4_W / vw, A4_H / vh);
    var fw = vw * scale, fh = vh * scale;
    a4.drawImage(img, { x: (A4_W - fw) / 2, y: (A4_H - fh) / 2, width: fw, height: fh });
  }

  function deliverPdf(blob, filename, count, compact) {
    if (state.resultUrl) { try { URL.revokeObjectURL(state.resultUrl); } catch (e) {} }
    var url = URL.createObjectURL(blob);
    state.resultUrl = url;
    dom.resultTitle.textContent = '导出成功';
    dom.resultText.textContent = '共 ' + count + ' 页 A4 PDF（' + (blob.size / 1024 / 1024).toFixed(2) + ' MB' +
      (compact ? '，省空间模式' : '，原始高清') + '）';
    dom.resultHint.textContent = IS_WECHAT
      ? '微信内若未自动下载，请点右上角「···」→「在浏览器打开」，或长按下方按钮选择“在新标签页打开”。'
      : '若浏览器阻止了自动下载，请点击下方按钮。';
    dom.resultDownload.href = url;
    dom.resultDownload.download = filename;
    dom.result.hidden = false;
    try {
      var a = document.createElement('a');
      a.href = url; a.download = filename; a.style.display = 'none';
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
    } catch (e) { /* 结果弹窗里仍可手动下载 */ }
  }

  // ---------- 事件绑定 ----------
  dom.uploadArea.addEventListener('click', function () { dom.fileInput.click(); });
  dom.uploadArea.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); dom.fileInput.click(); }
  });
  dom.fileInput.addEventListener('change', function (e) {
    var files = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    handleFiles(files);
  });
  ['dragenter', 'dragover'].forEach(function (evt) {
    dom.uploadArea.addEventListener(evt, function (e) {
      e.preventDefault(); dom.uploadArea.classList.add('dragover');
    });
  });
  ['dragleave', 'drop'].forEach(function (evt) {
    dom.uploadArea.addEventListener(evt, function (e) {
      e.preventDefault(); dom.uploadArea.classList.remove('dragover');
    });
  });
  dom.uploadArea.addEventListener('drop', function (e) {
    handleFiles(e.dataTransfer && e.dataTransfer.files ? Array.from(e.dataTransfer.files) : []);
  });

  dom.exportScope.addEventListener('change', function () {
    dom.rangeWrap.classList.toggle('show', dom.exportScope.value === 'custom');
    updateEstimate();
  });
  dom.pageRange.addEventListener('input', updateEstimate);
  dom.undoBtn.addEventListener('click', undo);
  $('loadDemo').addEventListener('click', loadDemo);

  $('smartSplitAll').addEventListener('click', function () {
    if (!state.pages.length) { toast('请先上传文件'); return; }
    var count = 0, dirs = {};
    state.pages.forEach(function (p) {
      var d = smartSplit(p);
      dirs[d] = true; count++;
    });
    refreshAll();
    toast('已为 ' + count + ' 页添加 ' + (dirs.v && dirs.h ? '自适应' : (dirs.v ? '竖向' : '横向')) + '中线');
  });
  $('selectAllAddCutLines').addEventListener('click', function () {
    var added = 0;
    state.pages.forEach(function (p) {
      if (!p.cutLines.some(function (l) { return l.dir !== 'h'; })) {
        pushUndoFor(p); addCutLine(p, 0.5, 'v'); added++;
      }
    });
    refreshAll();
    toast(added ? '已为 ' + added + ' 页添加中线竖线' : '所有页面都已有竖向裁切线');
  });
  $('addCutLine').addEventListener('click', function () {
    var p = state.pages[state.selected];
    if (!p) { toast('请先点选一页'); return; }
    pushUndoFor(p); addCutLine(p, 0.5, 'v');
  });
  $('selectAllAddHLine').addEventListener('click', function () {
    var added = 0;
    state.pages.forEach(function (p) {
      if (!p.cutLines.some(function (l) { return l.dir === 'h'; })) {
        pushUndoFor(p); addCutLine(p, 0.5, 'h'); added++;
      }
    });
    refreshAll();
    toast(added ? '已为 ' + added + ' 页添加横向中线' : '所有页面都已有横向裁切线');
  });
  $('addHLine').addEventListener('click', function () {
    var p = state.pages[state.selected];
    if (!p) { toast('请先点选一页'); return; }
    pushUndoFor(p); addCutLine(p, 0.5, 'h');
  });
  $('removeCutLines').addEventListener('click', function () {
    var p = state.pages[state.selected];
    if (!p) { toast('请先点选一页'); return; }
    pushUndoFor(p); clearLines(p); updateEstimate();
  });
  $('removeMasks').addEventListener('click', function () {
    var p = state.pages[state.selected];
    if (!p) { toast('请先点选一页'); return; }
    pushUndoFor(p); clearMasks(p); updateEstimate();
  });
  $('addA4Mask').addEventListener('click', function () {
    var p = state.pages[state.selected];
    if (!p) { toast('请先点选一页'); return; }
    pushUndoFor(p); addMask(p); selectPage(state.pages.indexOf(p));
  });
  $('addTwoMasks').addEventListener('click', function () {
    var p = state.pages[state.selected];
    if (!p) { toast('请先点选一页'); return; }
    addTwoMasks(p);
  });
  $('exportCutPdf').addEventListener('click', function () { exportPdf('cut'); });
  $('exportMaskPdf').addEventListener('click', function () { exportPdf('mask'); });
  $('resultClose').addEventListener('click', function () { dom.result.hidden = true; });
  dom.resultDownload.addEventListener('click', function () {
    setTimeout(function () { dom.result.hidden = true; }, 600);
  });

  if (!IS_WECHAT) dom.wechatNotice.style.display = 'none';
  if (typeof PDFLib === 'undefined' || typeof pdfjsLib === 'undefined') {
    toast('组件加载失败，请刷新页面重试', 8000);
  }
  refreshAll();
})();
