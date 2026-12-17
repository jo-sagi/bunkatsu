/**
 * app.js
 * 分割印刷 UI制御・PDF/画像読込・タイル選択プレビュー・ベクターPDF書き出し。
 */
(function () {
  'use strict';

  const STORAGE_KEY = 'tilesplit-web:settings:v3';
  const THEME_STORAGE_KEY = 'tilesplit-web:theme:v1';
  const PDFJS_CDN_BASE = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174';
  const HEIC_SCRIPT_URL = 'https://cdn.jsdelivr.net/npm/heic-to@1/dist/iife/heic-to.js';

  let pdfJsLoaderPromise = null;
  let heicLoaderPromise = null;

  const DEFAULT_SETTINGS = {
    paperSize: 'A4',
    orientation: 'auto', // 'auto' (最小枚数) | 'portrait' | 'landscape'
    sizeAxis: 'height',  // 'width' | 'height'
    targetWidthCm: '50',
    targetHeightCm: '80',
    drawGuides: false,
  };

  // アプリ状態
  const state = {
    currentItem: null,        // 読み込み中のPDF/画像
    nextItemId: 1,
    currentPlan: null,        // SplitEngine.computeSplitPlan の結果
    renderMeta: null,         // SplitEngine.renderSplitPreviewToCanvas の結果
    selectedTiles: new Set(), // 空 = 全タイル出力、1個以上 = 指定タイルのみ
    hoveredTile: 0,
    isComparing: false,
    outputNameEdited: false,

    // ズーム・パン
    zoomMode: 'fit',
    zoomScale: 1,
    needsRecenter: true,
    isPanning: false,
    panStartX: 0,
    panStartY: 0,
    panStartScrollLeft: 0,
    panStartScrollTop: 0,

    // 隠れ白鷺ランダム位置比率
    egretRandX: 0.5,
    egretRandY: 0.5,

    renderTimer: null,
    renderSeq: 0,
    isExporting: false,
  };

  // DOM 参照
  const el = {
    appShell: document.querySelector('.app-shell'),
    topbar: document.getElementById('topbar'),
    btnTopbarSample: document.getElementById('btn-topbar-sample'),
    btnTheme: document.getElementById('btn-theme'),
    stagePdfNav: document.getElementById('topbar-pdf-nav'),
    stagePdfPrev: document.getElementById('stage-pdf-prev'),
    stagePdfLabel: document.getElementById('stage-pdf-label'),
    stagePdfNext: document.getElementById('stage-pdf-next'),

    fileInput: document.getElementById('file-input'),
    inspectorScroll: document.querySelector('.inspector-scroll'),

    orientationBtns: Array.from(document.querySelectorAll('[data-orientation]')),
    paperBtns: Array.from(document.querySelectorAll('[data-paper]')),

    inputTargetW: document.getElementById('input-target-w'),
    inputTargetH: document.getElementById('input-target-h'),

    planSummaryMain: document.getElementById('plan-summary-main'),
    planSummarySize: document.getElementById('plan-summary-size'),
    planSummaryOverlap: document.getElementById('plan-summary-overlap'),

    tileSelectLabel: document.getElementById('tile-select-label'),
    btnTilesAll: document.getElementById('btn-tiles-all'),
    tileChipGrid: document.getElementById('tile-chip-grid'),

    btnDetailToggle: document.getElementById('btn-detail-toggle'),
    detailBody: document.getElementById('detail-body'),
    btnToggleGuides: document.getElementById('btn-toggle-guides'),
    guidesStateLabel: document.getElementById('guides-state-label'),
    inputOutputName: document.getElementById('input-output-name'),

    errorNotice: document.getElementById('error-notice'),
    warningNotice: document.getElementById('warning-notice'),
    btnDownload: document.getElementById('btn-download'),
    btnDownloadLabel: document.getElementById('btn-download-label'),

    stageViewport: document.getElementById('stage-viewport'),
    stageFileGroup: document.getElementById('stage-file-group'),
    stageFileChip: document.getElementById('stage-file-chip'),
    fileName: document.getElementById('file-name'),
    fileMeta: document.getElementById('file-meta'),
    btnFileChange: document.getElementById('btn-file-change'),
    btnFileClear: document.getElementById('btn-file-clear'),
    btnCompare: document.getElementById('btn-compare'),

    emptyState: document.getElementById('empty-state'),
    emptyDropzone: document.getElementById('empty-dropzone'),
    loadingOverlay: document.getElementById('loading-overlay'),
    loadingLabel: document.getElementById('loading-label'),
    stageEgretHidden: document.getElementById('stage-egret-hidden'),
    canvasStage: document.getElementById('canvas-stage'),
    canvasScrollInner: document.getElementById('canvas-scroll-inner'),
    previewCanvas: document.getElementById('preview-canvas'),
    zoomToolbar: document.getElementById('zoom-toolbar'),
    zoomFit: document.getElementById('zoom-fit'),
    toast: document.getElementById('toast'),
  };

  let settings = loadSettings();

  const stageCache = {
    fitScale: 1,
    restLeft: 0,
    restTop: 0,
    padX: 0,
    padY: 0,
    dispW: 0,
    dispH: 0,
    canScroll: false,
    lastShowFit: null,
    lastPannable: null,
    scrollRafId: 0,
  };

  const scrollLock = {
    active: false,
    left: 0,
    top: 0,
    releaseTimer: null,
    maxTimer: null,
    rafId: 0,
  };

  const mobileViewport = {
    restHeight: 0,
    lastWidth: 0,
    kbOpen: false,
    stageVvHeight: 0,
    usesVisualViewportOnly: false,
    appliedTransform: '',
    appliedScrollPad: '',
    rafId: 0,
    pendingScrollInput: false,
    pendingForceStage: false,
    stageSettleTimer: null,
    blurCheckTimer: null,
    inputFocusBlurTimer: null,
    postCloseResetTimer: null,
  };

  /* ========================================================================
     設定・テーマ永続化
     ======================================================================== */

  function loadSettings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return { ...DEFAULT_SETTINGS };
      const parsed = JSON.parse(raw);
      return { ...DEFAULT_SETTINGS, ...parsed };
    } catch (_) {
      return { ...DEFAULT_SETTINGS };
    }
  }

  let saveSettingsTimer = null;
  function flushSaveSettings() {
    clearTimeout(saveSettingsTimer);
    saveSettingsTimer = null;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch (_) {}
  }

  function saveSettings() {
    clearTimeout(saveSettingsTimer);
    saveSettingsTimer = setTimeout(flushSaveSettings, 250);
  }

  window.addEventListener('pagehide', flushSaveSettings);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushSaveSettings();
  });

  function getCurrentTheme() {
    return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  }

  let themeAnimTimer = null;
  function applyTheme(theme, animate) {
    const next = theme === 'dark' ? 'dark' : 'light';
    const prev = getCurrentTheme();
    document.documentElement.setAttribute('data-theme', next);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch (_) {}

    if (el.btnTheme) {
      el.btnTheme.setAttribute(
        'aria-label',
        next === 'dark' ? 'ライトモードへ切替' : 'ダークモードへ切替'
      );
      clearTimeout(themeAnimTimer);
      el.btnTheme.classList.remove('is-orbit-to-light', 'is-orbit-to-dark');
      if (animate && prev !== next) {
        void el.btnTheme.offsetWidth;
        const cls = next === 'light' ? 'is-orbit-to-light' : 'is-orbit-to-dark';
        el.btnTheme.classList.add(cls);
        themeAnimTimer = setTimeout(() => {
          el.btnTheme.classList.remove('is-orbit-to-light', 'is-orbit-to-dark');
        }, 560);
      }
    }
    if (state.currentPlan) {
      renderPreviewOnly();
    }
  }

  /* ========================================================================
     UI ヘルパー
     ======================================================================== */

  let toastTimer = null;
  function showToast(message) {
    if (!el.toast) return;
    el.toast.textContent = message;
    el.toast.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.toast.classList.remove('is-visible');
    }, 2400);
  }

  function setError(message) {
    if (!el.errorNotice) return;
    if (message) {
      el.errorNotice.textContent = message;
      el.errorNotice.classList.remove('is-hidden');
    } else {
      el.errorNotice.textContent = '';
      el.errorNotice.classList.add('is-hidden');
    }
  }

  function setWarning(message) {
    if (!el.warningNotice) return;
    if (message) {
      el.warningNotice.textContent = message;
      el.warningNotice.classList.remove('is-hidden');
    } else {
      el.warningNotice.textContent = '';
      el.warningNotice.classList.add('is-hidden');
    }
  }

  function setLoading(active, label) {
    if (!el.loadingOverlay) return;
    if (active) {
      el.loadingLabel.textContent = label || '読み込み中...';
      el.loadingOverlay.classList.remove('is-hidden');
    } else {
      el.loadingOverlay.classList.add('is-hidden');
    }
  }

  function stripExtension(name) {
    const idx = String(name || '').lastIndexOf('.');
    return idx > 0 ? name.slice(0, idx) : String(name || 'poster');
  }

  function getActiveItem() {
    return state.currentItem;
  }

  /* ========================================================================
     外部ライブラリ遅延ロード（PDF.js / HEIC）
     ======================================================================== */

  function loadScriptOnce(url) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = url;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error(`ライブラリの読み込みに失敗しました: ${url}`));
      document.head.appendChild(s);
    });
  }

  function loadPdfJs() {
    if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib);
    if (!pdfJsLoaderPromise) {
      pdfJsLoaderPromise = loadScriptOnce(`${PDFJS_CDN_BASE}/build/pdf.min.js`)
        .then(() => {
          if (!window.pdfjsLib) throw new Error('PDF.js の初期化に失敗しました。');
          window.pdfjsLib.GlobalWorkerOptions.workerSrc = `${PDFJS_CDN_BASE}/build/pdf.worker.min.js`;
          return window.pdfjsLib;
        })
        .catch((err) => {
          pdfJsLoaderPromise = null;
          throw err;
        });
    }
    return pdfJsLoaderPromise;
  }

  function loadHeicConverter() {
    if (window.HeicTo) return Promise.resolve(window.HeicTo);
    if (!heicLoaderPromise) {
      heicLoaderPromise = loadScriptOnce(HEIC_SCRIPT_URL)
        .then(() => {
          if (!window.HeicTo) throw new Error('HEIC変換ライブラリの読み込みに失敗しました。');
          return window.HeicTo;
        })
        .catch((err) => {
          heicLoaderPromise = null;
          throw err;
        });
    }
    return heicLoaderPromise;
  }

  function looksLikeHeic(file) {
    return (
      /\.heic$|\.heif$/i.test(file.name || '') ||
      /image\/hei[cf]/i.test(file.type || '')
    );
  }

  function isSupportedFile(file) {
    if (!file) return false;
    const name = String(file.name || '');
    const type = String(file.type || '');
    return (
      type === 'application/pdf' ||
      /\.pdf$/i.test(name) ||
      type.startsWith('image/') ||
      /\.(png|jpe?g|webp|gif|bmp|avif|svg|heic|heif)$/i.test(name)
    );
  }

  function detectFormatLabel(file) {
    const name = String(file.name || '').toLowerCase();
    const type = String(file.type || '').toLowerCase();
    if (type === 'application/pdf' || name.endsWith('.pdf')) return 'PDF';
    if (type === 'image/png' || name.endsWith('.png')) return 'PNG';
    if (type === 'image/jpeg' || name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'JPG';
    if (type === 'image/svg+xml' || name.endsWith('.svg')) return 'SVG';
    if (type === 'image/webp' || name.endsWith('.webp')) return 'WebP';
    if (looksLikeHeic(file)) return 'HEIC';
    return 'IMG';
  }

  /* ========================================================================
     ファイル読み込み（単一・複数・フォルダ・サンプル）
     ======================================================================== */

  function releaseItemResources(item) {
    if (!item) return;
    if (item.imageSource && typeof item.imageSource.close === 'function') {
      try { item.imageSource.close(); } catch (_) {}
    }
    if (item.imageSource instanceof HTMLCanvasElement) {
      item.imageSource.width = 0;
      item.imageSource.height = 0;
    }
    if (item.pdfDoc && typeof item.pdfDoc.destroy === 'function') {
      try { item.pdfDoc.destroy(); } catch (_) {}
    }
  }

  function decodeWithImageElement(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('画像をデコードできませんでした。'));
      };
      img.src = url;
    });
  }

  async function decodeImageFile(file) {
    const isSvg = file.type === 'image/svg+xml' || /\.svg$/i.test(file.name || '');
    let rawBytes = null;
    let rawMime = '';
    if (file.type === 'image/png' || /\.png$/i.test(file.name || '')) {
      rawBytes = new Uint8Array(await file.arrayBuffer());
      rawMime = 'image/png';
    } else if (file.type === 'image/jpeg' || /\.jpe?g$/i.test(file.name || '')) {
      rawBytes = new Uint8Array(await file.arrayBuffer());
      rawMime = 'image/jpeg';
    }

    let blobToDecode = file;
    let imgSource = null;
    let w = 0;
    let h = 0;

    try {
      if (!isSvg && typeof createImageBitmap === 'function') {
        try {
          const bmp = await createImageBitmap(blobToDecode, { imageOrientation: 'from-image' });
          imgSource = bmp;
          w = bmp.width;
          h = bmp.height;
        } catch (_) {
          const img = await decodeWithImageElement(blobToDecode);
          imgSource = img;
          w = img.naturalWidth || img.width;
          h = img.naturalHeight || img.height;
        }
      } else {
        const img = await decodeWithImageElement(blobToDecode);
        imgSource = img;
        w = img.naturalWidth || img.width;
        h = img.naturalHeight || img.height;
      }
    } catch (nativeErr) {
      if (!looksLikeHeic(file)) throw nativeErr;
      const HeicTo = await loadHeicConverter();
      const pngBlob = await HeicTo({ blob: file, type: 'image/png', quality: 0.96 });
      rawBytes = new Uint8Array(await pngBlob.arrayBuffer());
      rawMime = 'image/png';
      const img = await decodeWithImageElement(pngBlob);
      imgSource = img;
      w = img.naturalWidth || img.width;
      h = img.naturalHeight || img.height;
    }

    if (!w || !h) throw new Error('画像のサイズを取得できませんでした。');

    // 画像の物理サイズ推定（96dpi相当 → 72/96 pt）
    const ptW = w * 0.75;
    const ptH = h * 0.75;

    return {
      id: state.nextItemId++,
      sourceType: 'image',
      fileName: file.name || 'image.png',
      fileStem: stripExtension(file.name || 'image'),
      fileFormat: detectFormatLabel(file),
      rawPdfBytes: null,
      rawImageBytes: rawBytes,
      rawImageMime: rawMime,
      pdfDoc: null,
      pdfNumPages: 0,
      pdfPage: 1,
      pdfRenderedPage: 0,
      imageSource: imgSource,
      imageWidth: w,
      imageHeight: h,
      ptWidth: ptW,
      ptHeight: ptH,
    };
  }

  async function loadPdfItem(file) {
    const rawPdfBytes = new Uint8Array(await file.arrayBuffer());
    const pdfjsLib = await loadPdfJs();
    // pdf.js の worker へ渡す際は slice() でコピーし、pdf-lib 用の rawPdfBytes を分離保護する
    const loadingTask = pdfjsLib.getDocument({
      data: rawPdfBytes.slice(),
      cMapUrl: `${PDFJS_CDN_BASE}/cmaps/`,
      cMapPacked: true,
      standardFontDataUrl: `${PDFJS_CDN_BASE}/standard_fonts/`,
    });
    const pdfDoc = await loadingTask.promise;
    const page1 = await pdfDoc.getPage(1);
    const vp1 = page1.getViewport({ scale: 1 });

    return {
      id: state.nextItemId++,
      sourceType: 'pdf',
      fileName: file.name || 'document.pdf',
      fileStem: stripExtension(file.name || 'document'),
      fileFormat: 'PDF',
      rawPdfBytes,
      rawImageBytes: null,
      rawImageMime: '',
      pdfDoc,
      pdfNumPages: pdfDoc.numPages,
      pdfPage: 1,
      pdfRenderedPage: 0,
      imageSource: null,
      imageWidth: 0,
      imageHeight: 0,
      ptWidth: vp1.width,
      ptHeight: vp1.height,
    };
  }

  async function ensurePdfPreviewRendered(item) {
    if (!item || item.sourceType !== 'pdf' || !item.pdfDoc) return;
    const targetPage = Math.max(1, Math.min(item.pdfNumPages, item.pdfPage || 1));
    item.pdfPage = targetPage;
    if (item.pdfRenderedPage === targetPage && item.imageSource) return;

    const page = await item.pdfDoc.getPage(targetPage);
    const baseVp = page.getViewport({ scale: 1 });
    item.ptWidth = baseVp.width;
    item.ptHeight = baseVp.height;

    const maxPreviewDim = isMobileLayout() ? 1200 : 1800;
    const renderScale = Math.min(3.0, Math.max(0.5, maxPreviewDim / Math.max(baseVp.width, baseVp.height)));
    const vp = page.getViewport({ scale: renderScale });

    const offscreen = document.createElement('canvas');
    offscreen.width = Math.max(1, Math.round(vp.width));
    offscreen.height = Math.max(1, Math.round(vp.height));
    const ctx = offscreen.getContext('2d', { alpha: false });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, offscreen.width, offscreen.height);

    await page.render({ canvasContext: ctx, viewport: vp }).promise;

    if (item.imageSource instanceof HTMLCanvasElement && item.imageSource !== offscreen) {
      item.imageSource.width = 0;
      item.imageSource.height = 0;
    }
    item.imageSource = offscreen;
    item.imageWidth = offscreen.width;
    item.imageHeight = offscreen.height;
    item.pdfRenderedPage = targetPage;
  }

  async function handleIncomingFile(file) {
    if (!file || !isSupportedFile(file)) {
      setError('対応しているPDFまたは画像ファイルを選んでください。');
      return;
    }

    setError(null);
    setWarning(null);
    setLoading(true, '読み込み中...');

    try {
      const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '');
      const item = isPdf ? await loadPdfItem(file) : await decodeImageFile(file);

      releaseItemResources(state.currentItem);
      state.currentItem = item;
      state.selectedTiles.clear();
      state.outputNameEdited = false;
      el.inputOutputName.value = '';
      rollHiddenEgretPosition();
      resetViewToFit();

      await ensurePdfPreviewRendered(item);
      syncTargetSizeInputsFromAspect(false);
      updateAllUi();
      await renderNow();
    } catch (err) {
      setError(`読み込みに失敗しました: ${err.message || err}`);
    } finally {
      setLoading(false);
    }
  }

  async function loadSamplePoster() {
    setError(null);
    setWarning(null);
    const sample = SplitEngine.createSamplePosterCanvas();

    releaseItemResources(state.currentItem);
    state.currentItem = {
      id: state.nextItemId++,
      sourceType: 'sample',
      fileName: 'sample.png',
      fileStem: 'sample',
      fileFormat: 'PNG',
      rawPdfBytes: null,
      rawImageBytes: null,
      rawImageMime: '',
      pdfDoc: null,
      pdfNumPages: 0,
      pdfPage: 1,
      pdfRenderedPage: 0,
      imageSource: sample.canvas,
      imageWidth: sample.width,
      imageHeight: sample.height,
      ptWidth: sample.ptWidth,
      ptHeight: sample.ptHeight,
    };
    state.selectedTiles.clear();
    state.outputNameEdited = false;
    el.inputOutputName.value = '';
    rollHiddenEgretPosition();
    resetViewToFit();

    syncTargetSizeInputsFromAspect(false);
    updateAllUi();
    await renderNow();
    showToast('5:8 サンプルポスターを読み込みました');
  }

  function clearAllFiles() {
    clearTimeout(state.renderTimer);
    state.renderSeq += 1;
    releaseItemResources(state.currentItem);
    state.currentItem = null;
    state.currentPlan = null;
    state.renderMeta = null;
    state.selectedTiles.clear();
    state.hoveredTile = 0;
    state.isComparing = false;
    state.outputNameEdited = false;
    el.inputOutputName.value = '';
    resetViewToFit();

    el.canvasStage.classList.add('is-hidden');
    el.emptyState.classList.remove('is-hidden');
    el.previewCanvas.width = 0;
    el.previewCanvas.height = 0;
    el.previewCanvas.style.width = '';
    el.previewCanvas.style.height = '';
    stageCache.dispW = 0;
    stageCache.dispH = 0;
    stageCache.lastShowFit = false;
    stageCache.lastPannable = false;
    el.zoomToolbar.classList.remove('is-visible');
    el.zoomToolbar.setAttribute('aria-hidden', 'true');
    el.zoomFit.tabIndex = -1;

    setError(null);
    setWarning(null);
    updateAllUi();
    syncStageEgrets();
    syncMobileStageHeight();
  }

  /* ========================================================================
     分割計算 & プレビュー描画
     ======================================================================== */

  function getPlanOptions() {
    return {
      paperSize: settings.paperSize,
      orientation: settings.orientation,
      sizeAxis: settings.sizeAxis,
      targetWidthCm: Number(settings.targetWidthCm) || 50,
      targetHeightCm: Number(settings.targetHeightCm) || 80,
      minOverlapMm: 0,
      marginMm: 0,
    };
  }

  function computeFallbackPreviewPlan() {
    const w = Number(settings.targetWidthCm);
    const h = Number(settings.targetHeightCm);
    const wCm = Number.isFinite(w) && w > 0 ? w : 50;
    const hCm = Number.isFinite(h) && h > 0 ? h : 80;
    try {
      return SplitEngine.computeSplitPlan(
        SplitEngine.cmToPt(wCm),
        SplitEngine.cmToPt(hCm),
        getPlanOptions()
      );
    } catch (_) {
      return null;
    }
  }

  function syncTargetSizeInputsFromAspect(forceBoth) {
    const item = getActiveItem();
    const aspect = item ? item.ptWidth / Math.max(1e-6, item.ptHeight) : 5 / 8;

    if (settings.sizeAxis === 'height') {
      const h = Number(settings.targetHeightCm);
      if (Number.isFinite(h) && h > 0) {
        const calcW = SplitEngine.round1(h * aspect);
        settings.targetWidthCm = String(calcW);
        if (document.activeElement !== el.inputTargetW || forceBoth) {
          el.inputTargetW.value = settings.targetWidthCm;
        }
      }
      if (document.activeElement !== el.inputTargetH || forceBoth) {
        el.inputTargetH.value = settings.targetHeightCm;
      }
    } else {
      const w = Number(settings.targetWidthCm);
      if (Number.isFinite(w) && w > 0) {
        const calcH = SplitEngine.round1(w / aspect);
        settings.targetHeightCm = String(calcH);
        if (document.activeElement !== el.inputTargetH || forceBoth) {
          el.inputTargetH.value = settings.targetHeightCm;
        }
      }
      if (document.activeElement !== el.inputTargetW || forceBoth) {
        el.inputTargetW.value = settings.targetWidthCm;
      }
    }
  }

  function scheduleRender(immediate) {
    clearTimeout(state.renderTimer);
    if (immediate) {
      renderNow();
    } else {
      state.renderTimer = setTimeout(() => renderNow(), 50);
    }
  }

  function renderPreviewOnly() {
    const item = getActiveItem();
    if (!item || !item.imageSource || !state.currentPlan) return;
    const maxDim = isMobileLayout() ? 1200 : 1800;
    state.renderMeta = SplitEngine.renderSplitPreviewToCanvas(
      item.imageSource,
      state.currentPlan,
      {
        maxDim,
        showOverlay: !state.isComparing,
        showOverlap: true,
        selectedSet: state.selectedTiles.size > 0 ? state.selectedTiles : null,
        hoveredTile: state.isComparing ? 0 : state.hoveredTile,
        isDark: getCurrentTheme() === 'dark',
      },
      el.previewCanvas
    );
  }

  async function renderNow() {
    const item = getActiveItem();
    if (!item) {
      updatePlanSummary(null);
      updateTileChips(null);
      updateDownloadButton();
      return;
    }

    const seq = ++state.renderSeq;
    try {
      if (item.sourceType === 'pdf' && (!item.imageSource || item.pdfRenderedPage !== item.pdfPage)) {
        setLoading(true, `PDF ${item.pdfPage}ページ目を展開中...`);
        await ensurePdfPreviewRendered(item);
        setLoading(false);
        if (seq !== state.renderSeq) return;
      }

      const plan = SplitEngine.computeSplitPlan(item.ptWidth, item.ptHeight, getPlanOptions());
      state.currentPlan = plan;

      // 範囲外になった選択タイルを掃除
      for (const idx of Array.from(state.selectedTiles)) {
        if (idx < 1 || idx > plan.totalTiles) state.selectedTiles.delete(idx);
      }
      if (state.selectedTiles.size >= plan.totalTiles) {
        state.selectedTiles.clear();
      }

      renderPreviewOnly();

      el.emptyState.classList.add('is-hidden');
      el.canvasStage.classList.remove('is-hidden');

      setWarning(plan.warning);
      updatePlanSummary(plan);
      updateTileChips(plan);
      updateFileBarUi();
      updateDownloadButton();
      syncMobileStageHeight({ fromRender: true });
      applyCanvasTransform();
      syncStageEgrets();
    } catch (err) {
      setLoading(false);
      setError(err.message || 'プレビューの計算に失敗しました。');
    }
  }

  /* ========================================================================
     UI 同期
     ======================================================================== */

  function syncUiFromSettings() {
    el.orientationBtns.forEach((btn) => {
      const active = btn.dataset.orientation === settings.orientation;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    });

    el.paperBtns.forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.paper === settings.paperSize);
    });

    syncTargetSizeInputsFromAspect(true);
    const guidesOn = Boolean(settings.drawGuides);
    el.btnToggleGuides.setAttribute('aria-checked', String(guidesOn));
    if (el.guidesStateLabel) {
      el.guidesStateLabel.textContent = guidesOn ? 'オン' : 'オフ';
      el.guidesStateLabel.classList.toggle('is-on', guidesOn);
    }
  }

  function updatePlanSummary(plan) {
    const activePlan = plan || computeFallbackPreviewPlan();
    if (!activePlan) {
      el.planSummaryMain.textContent = 'A4 自動分割';
      el.planSummarySize.textContent = '完成時の大きさを入力してください';
      el.planSummaryOverlap.textContent = '';
      return;
    }

    const orientJp = activePlan.paper.resolvedOrientation === 'landscape' ? '横' : '縦';
    const orientNote = activePlan.paper.orientation === 'auto' ? '' : '（向き固定）';
    el.planSummaryMain.textContent = `${activePlan.paper.paperLabel}${orientJp}  ${activePlan.cols}×${activePlan.rows}（計 ${activePlan.totalTiles} 枚）${orientNote}`;

    const artW = SplitEngine.round1(activePlan.artWCm);
    const artH = SplitEngine.round1(activePlan.artHCm);
    const ovParts = [];
    if (activePlan.cols > 1) ovParts.push(`横 ${SplitEngine.round1(activePlan.overlapXMm / 10)}cm`);
    if (activePlan.rows > 1) ovParts.push(`縦 ${SplitEngine.round1(activePlan.overlapYMm / 10)}cm`);
    el.planSummarySize.textContent = `仕上がり ${artW} × ${artH} cm`;
    el.planSummaryOverlap.textContent = ovParts.length ? `のりしろ ${ovParts.join('・')}` : '分割なし（1枚）';

    const item = getActiveItem();
    if (plan && item && !state.outputNameEdited) {
      const selectedTiles =
        state.selectedTiles.size > 0
          ? plan.tiles.filter((t) => state.selectedTiles.has(t.index))
          : null;
      el.inputOutputName.placeholder = PdfExporter.buildCombinedFilename(
        item.fileStem,
        plan,
        selectedTiles,
        ''
      );
    }
  }

  let lastTileChipSig = '';

  function updateTileChips(plan) {
    if (!el.tileChipGrid) return;
    const fallbackPlan = plan ? null : computeFallbackPreviewPlan();
    const total = plan ? plan.totalTiles : (fallbackPlan ? fallbackPlan.totalTiles : 1);
    const hasSubset = Boolean(plan) && state.selectedTiles.size > 0 && state.selectedTiles.size < total;

    if (hasSubset) {
      el.tileSelectLabel.textContent = `選択中の紙：${state.selectedTiles.size} / ${total} 枚`;
      el.btnTilesAll.classList.remove('is-hidden');
    } else {
      el.tileSelectLabel.textContent = `出力する紙：すべて (${total}枚)`;
      el.btnTilesAll.classList.add('is-hidden');
    }

    if (!plan) {
      if (lastTileChipSig !== 'empty') {
        lastTileChipSig = 'empty';
        el.tileChipGrid.innerHTML = '';
        const hint = document.createElement('span');
        hint.className = 'tile-chip-more';
        hint.textContent = '読込後、プレビューまたは下のボタンから特定の紙だけ選択できます';
        el.tileChipGrid.appendChild(hint);
      }
      return;
    }

    if (plan.totalTiles > 24) {
      if (lastTileChipSig !== 'many') {
        lastTileChipSig = 'many';
        el.tileChipGrid.innerHTML = '';
        const hint = document.createElement('span');
        hint.className = 'tile-chip-more';
        hint.textContent = 'プレビュー上の各マスをクリックして特定の紙だけ選択できます';
        el.tileChipGrid.appendChild(hint);
      }
      return;
    }

    const sig = `${plan.cols}x${plan.rows}`;
    if (lastTileChipSig !== sig) {
      lastTileChipSig = sig;
      el.tileChipGrid.innerHTML = '';
      const showShortName = plan.totalTiles <= 12;
      plan.tiles.forEach((t) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'tile-chip';
        btn.dataset.tileIndex = String(t.index);
        btn.title = t.label;
        btn.textContent = showShortName ? t.label : `${t.row + 1}-${t.col + 1}`;
        el.tileChipGrid.appendChild(btn);
      });
    }

    // 既存チップの選択状態だけ高速にクラス更新（DOM再生成によるフォーカス消失を防ぐ）
    el.tileChipGrid.querySelectorAll('.tile-chip').forEach((btn) => {
      const idx = Number(btn.dataset.tileIndex);
      const isSelected = hasSubset && state.selectedTiles.has(idx);
      const isDimmed = hasSubset && !isSelected;
      btn.classList.toggle('is-selected', isSelected);
      btn.classList.toggle('is-dimmed', isDimmed);
    });
  }

  function toggleTileSelection(tileIndex) {
    if (!state.currentPlan) return;
    const total = state.currentPlan.totalTiles;
    if (tileIndex < 1 || tileIndex > total) return;

    if (state.selectedTiles.size === 0) {
      // 全選択中から1枚タップ → その1枚だけフォーカス（-t 指定の感覚）
      if (total > 1) {
        state.selectedTiles.add(tileIndex);
      }
    } else if (state.selectedTiles.has(tileIndex)) {
      state.selectedTiles.delete(tileIndex);
    } else {
      state.selectedTiles.add(tileIndex);
      if (state.selectedTiles.size >= total) {
        state.selectedTiles.clear();
      }
    }

    renderPreviewOnly();
    updateTileChips(state.currentPlan);
    updatePlanSummary(state.currentPlan);
    updateDownloadButton();
  }

  function updateFileBarUi() {
    const item = getActiveItem();
    const hasFile = Boolean(item);
    el.topbar.classList.toggle('has-file', hasFile);
    el.btnTopbarSample.classList.toggle('is-hidden', hasFile);
    el.stageFileGroup.classList.toggle('is-hidden', !hasFile);
    el.btnCompare.classList.toggle('is-hidden', !hasFile);

    if (hasFile) {
      el.fileName.textContent = item.fileName;
      if (item.sourceType === 'pdf') {
        const wMm = Math.round(SplitEngine.ptToMm(item.ptWidth));
        const hMm = Math.round(SplitEngine.ptToMm(item.ptHeight));
        el.fileMeta.textContent = `${item.fileFormat}  ${wMm} × ${hMm} mm`;
      } else {
        el.fileMeta.textContent = `${item.fileFormat}  ${item.imageWidth} × ${item.imageHeight} px`;
      }

      const showPdfNav = item.sourceType === 'pdf' && item.pdfNumPages > 1;
      el.stagePdfNav.classList.toggle('is-hidden', !showPdfNav);
      el.topbar.classList.toggle('has-pdf-nav', showPdfNav);
      if (showPdfNav) {
        el.stagePdfLabel.textContent = `${item.pdfPage} / ${item.pdfNumPages}`;
        el.stagePdfPrev.disabled = item.pdfPage <= 1;
        el.stagePdfNext.disabled = item.pdfPage >= item.pdfNumPages;
      }
    } else {
      el.stagePdfNav.classList.add('is-hidden');
      el.topbar.classList.remove('has-pdf-nav');
    }
  }

  function updateDownloadButton() {
    const hasFile = Boolean(state.currentItem) && Boolean(state.currentPlan);
    el.btnDownload.disabled = !hasFile || state.isExporting;

    if (!hasFile) {
      el.btnDownloadLabel.textContent = 'PDFを保存・共有';
      return;
    }

    const plan = state.currentPlan;
    const count = state.selectedTiles.size > 0 ? state.selectedTiles.size : plan.totalTiles;

    if (state.selectedTiles.size === 1) {
      const onlyIdx = Array.from(state.selectedTiles)[0];
      const t = plan.tiles.find((x) => x.index === onlyIdx);
      el.btnDownloadLabel.textContent = `${t ? t.label : '1枚'}のPDFを保存・共有`;
    } else if (state.selectedTiles.size > 1) {
      el.btnDownloadLabel.textContent = `選択した${count}枚のPDFを保存・共有`;
    } else if (plan.totalTiles === 1) {
      el.btnDownloadLabel.textContent = 'PDFを保存・共有';
    } else {
      el.btnDownloadLabel.textContent = `${plan.totalTiles}分割PDFを保存・共有`;
    }
  }

  function updateAllUi() {
    syncUiFromSettings();
    updateFileBarUi();
    updatePlanSummary(state.currentPlan);
    updateTileChips(state.currentPlan);
    updateDownloadButton();
  }

  /* ========================================================================
     隠れ白鷺（画像裏にランダム配置＋タップで水面波紋）
     ======================================================================== */

  const egretRippleTimers = new WeakMap();
  let isHiddenEgretHovered = false;

  function rollHiddenEgretPosition() {
    state.egretRandX = Math.random();
    state.egretRandY = Math.random();
  }

  function positionHiddenEgret(stageW, stageH, fitScale) {
    if (!el.stageEgretHidden || !state.currentPlan) return;
    const cw = el.previewCanvas.width;
    const ch = el.previewCanvas.height;
    if (!cw || !ch) return;

    const sw = typeof stageW === 'number' && stageW > 0 ? stageW : el.canvasStage.clientWidth;
    const sh = typeof stageH === 'number' && stageH > 0 ? stageH : el.canvasStage.clientHeight;
    if (!sw || !sh) return;

    const fs = typeof fitScale === 'number' && fitScale > 0 ? fitScale : computeFitScale(sw, sh);
    const fitW = cw * fs;
    const fitH = ch * fs;
    const isMobile = isMobileLayout();
    const isKbOpen = isMobile && mobileViewport.kbOpen;
    const offsetY = isKbOpen ? 0 : isMobile ? -13 : 10;

    const centerX = sw / 2;
    const centerY = sh / 2 - offsetY;
    const imgLeft = centerX - fitW / 2;
    const imgRight = centerX + fitW / 2;
    const imgTop = centerY - fitH / 2;
    const imgBottom = centerY + fitH / 2;

    const half = isMobile ? 18 : 22;
    const topSafe = isKbOpen ? 10 : isMobile ? 44 : 56;
    const minX = Math.max(half + 10, imgLeft + half);
    const maxX = Math.min(sw - half - 10, imgRight - half);
    const minY = Math.max(topSafe + half, imgTop + half);
    const maxY = Math.min(sh - half - 16, imgBottom - half);

    let x = minX <= maxX ? minX + state.egretRandX * (maxX - minX) : centerX;
    let y = minY <= maxY ? minY + state.egretRandY * (maxY - minY) : centerY;

    const fitBtnAvoidW = isMobile ? 126 : 148;
    const fitBtnAvoidH = isMobile ? 54 : 74;
    if (x > sw - fitBtnAvoidW && y > sh - fitBtnAvoidH && minY < sh - fitBtnAvoidH) {
      y = Math.max(minY, sh - fitBtnAvoidH);
    }

    el.stageEgretHidden.style.left = `${Math.round(x)}px`;
    el.stageEgretHidden.style.top = `${Math.round(y)}px`;
  }

  function setHiddenEgretHover(active) {
    const next = Boolean(active);
    if (isHiddenEgretHovered === next) return;
    isHiddenEgretHovered = next;
    if (el.stageEgretHidden) el.stageEgretHidden.classList.toggle('is-hovered', next);
    if (el.canvasStage) el.canvasStage.classList.toggle('is-egret-hover', next);
  }

  function syncStageEgrets() {
    const hasImage = Boolean(state.currentPlan);
    if (!el.stageEgretHidden) return;
    el.stageEgretHidden.classList.toggle('is-hidden', !hasImage);
    if (!hasImage) {
      el.stageEgretHidden.classList.remove('is-concealed');
      setHiddenEgretHover(false);
    } else {
      positionHiddenEgret();
      const isTinyCentered =
        isViewNearCenter() &&
        stageCache.dispW > 0 &&
        stageCache.dispH > 0 &&
        (stageCache.dispW < 38 || stageCache.dispH < 38);
      el.stageEgretHidden.classList.toggle('is-concealed', isTinyCentered);
      if (isTinyCentered) setHiddenEgretHover(false);
    }
  }

  function isPointOverVisibleHiddenEgret(clientX, clientY) {
    if (
      !state.currentPlan ||
      !el.stageEgretHidden ||
      el.stageEgretHidden.classList.contains('is-hidden') ||
      el.stageEgretHidden.classList.contains('is-concealed')
    ) {
      return false;
    }
    const egretRect = el.stageEgretHidden.getBoundingClientRect();
    if (egretRect.width <= 0 || egretRect.height <= 0) return false;
    const hitPad = 10;
    if (
      clientX < egretRect.left - hitPad ||
      clientX > egretRect.right + hitPad ||
      clientY < egretRect.top - hitPad ||
      clientY > egretRect.bottom + hitPad
    ) {
      return false;
    }
    const imgRect = el.previewCanvas.getBoundingClientRect();
    if (
      imgRect.width > 0 &&
      imgRect.height > 0 &&
      clientX >= imgRect.left &&
      clientX <= imgRect.right &&
      clientY >= imgRect.top &&
      clientY <= imgRect.bottom
    ) {
      return false;
    }
    return true;
  }

  function triggerEgretRipple(egretEl) {
    if (!egretEl) return;
    const prevTimers = egretRippleTimers.get(egretEl);
    if (prevTimers) {
      clearTimeout(prevTimers.pulse);
      clearTimeout(prevTimers.glow);
    }
    egretEl.classList.remove('is-water-pulse');
    void egretEl.offsetWidth;
    egretEl.classList.add('is-water-pulse', 'is-rippling');

    const pulseTimer = setTimeout(() => egretEl.classList.remove('is-water-pulse'), 1040);
    const glowTimer = setTimeout(() => egretEl.classList.remove('is-rippling'), 1520);
    egretRippleTimers.set(egretEl, { pulse: pulseTimer, glow: glowTimer });

    const rippleHost = egretEl.querySelector('.egret-ripples');
    if (!rippleHost) return;
    const svgNS = 'http://www.w3.org/2000/svg';
    const spawnWave = (isSecondary) => {
      while (rippleHost.childElementCount >= 6) {
        rippleHost.firstElementChild.remove();
      }
      const waveSvg = document.createElementNS(svgNS, 'svg');
      waveSvg.setAttribute('viewBox', '0 0 120 42');
      waveSvg.setAttribute('aria-hidden', 'true');
      waveSvg.setAttribute('class', isSecondary ? 'egret-ripple-svg is-secondary' : 'egret-ripple-svg');

      const g = document.createElementNS(svgNS, 'g');
      g.setAttribute('transform', 'translate(60 21)');
      const ellipse = document.createElementNS(svgNS, 'ellipse');
      ellipse.setAttribute('class', 'egret-ripple-ring');
      ellipse.setAttribute('cx', '0');
      ellipse.setAttribute('cy', '0');
      ellipse.setAttribute('rx', '16');
      ellipse.setAttribute('ry', '4.4');
      ellipse.setAttribute('vector-effect', 'non-scaling-stroke');

      g.appendChild(ellipse);
      waveSvg.appendChild(g);
      rippleHost.appendChild(waveSvg);

      let removed = false;
      const cleanup = () => {
        if (removed) return;
        removed = true;
        waveSvg.remove();
      };
      ellipse.addEventListener('animationend', cleanup, { once: true });
      setTimeout(cleanup, isSecondary ? 1750 : 1400);
    };
    spawnWave(false);
    spawnWave(true);
  }

  /* ========================================================================
     モバイルビューポート・キーボード追従 & ズーム・パン制御
     ======================================================================== */

  function isMobileLayout() {
    return window.innerWidth <= 860;
  }

  function isTouchDevice() {
    return Boolean(
      (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) ||
        navigator.maxTouchPoints > 0
    );
  }

  function isEditableInput(node) {
    if (!node || node.nodeType !== 1) return false;
    if (node.tagName === 'TEXTAREA') return !node.disabled && !node.readOnly;
    if (node.tagName === 'INPUT') {
      const t = (node.type || 'text').toLowerCase();
      if (['button', 'submit', 'reset', 'checkbox', 'radio', 'range', 'file', 'hidden'].includes(t)) {
        return false;
      }
      return !node.disabled && !node.readOnly;
    }
    return false;
  }

  function getMobileSafeVisibleHeight(vvHeightHint) {
    const winH = window.innerHeight;
    const vv = window.visualViewport;
    const vvScale = vv && vv.scale > 0 ? vv.scale : 1;
    const rawVvH =
      typeof vvHeightHint === 'number' && vvHeightHint > 0
        ? vvHeightHint
        : vv && vv.height > 0
        ? Math.round(vv.height * vvScale)
        : winH;
    const iosFloatingCap = Math.round(winH * 0.445);
    return Math.max(180, Math.min(rawVvH - 12, iosFloatingCap));
  }

  function scrollFocusedInputIntoInspector(target) {
    if (!isMobileLayout() || !target || !el.inspectorScroll || !el.inspectorScroll.contains(target)) {
      return;
    }
    const anchor = target.closest('.field, .option-row') || target;
    const containerRect = el.inspectorScroll.getBoundingClientRect();
    if (containerRect.height <= 0) return;
    const anchorRect = anchor.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const vv = window.visualViewport;
    const vvTop = vv && (!vv.scale || vv.scale <= 1.05) ? Math.max(0, Math.round(vv.offsetTop || 0)) : 0;
    const safeBottom = Math.min(containerRect.bottom - 10, vvTop + getMobileSafeVisibleHeight());

    if (anchorRect.top < containerRect.top + 8) {
      el.inspectorScroll.scrollTop -= containerRect.top + 8 - anchorRect.top;
      return;
    }
    if (targetRect.bottom > safeBottom) {
      el.inspectorScroll.scrollTop += targetRect.bottom - safeBottom;
    }
  }

  function applyAppShellTransform(transformCss) {
    if (!el.appShell) return;
    if (mobileViewport.appliedTransform !== transformCss) {
      mobileViewport.appliedTransform = transformCss;
      el.appShell.style.transform = transformCss;
    }
  }

  function applyInspectorScrollPad(padCss) {
    if (!el.inspectorScroll) return;
    if (mobileViewport.appliedScrollPad !== padCss) {
      mobileViewport.appliedScrollPad = padCss;
      el.inspectorScroll.style.paddingBottom = padCss;
    }
  }

  function clearMobileViewportVars() {
    clearTimeout(mobileViewport.stageSettleTimer);
    clearTimeout(mobileViewport.blurCheckTimer);
    clearTimeout(mobileViewport.inputFocusBlurTimer);
    clearTimeout(mobileViewport.postCloseResetTimer);
    if (mobileViewport.rafId) {
      cancelAnimationFrame(mobileViewport.rafId);
      mobileViewport.rafId = 0;
    }
    document.documentElement.classList.remove('is-kb-open', 'is-input-focused');
    applyAppShellTransform('');
    applyInspectorScrollPad('');
    mobileViewport.kbOpen = false;
    mobileViewport.stageVvHeight = 0;
  }

  function syncMobileStageHeight(options) {
    const opts = options || {};
    if (!isMobileLayout()) {
      el.stageViewport.style.height = '';
      mobileViewport.stageVvHeight = 0;
      return;
    }

    const winH = window.innerHeight;
    const rawAvailH =
      typeof opts.availHeight === 'number' && opts.availHeight > 0
        ? opts.availHeight
        : mobileViewport.kbOpen
        ? mobileViewport.stageVvHeight || getMobileSafeVisibleHeight()
        : mobileViewport.restHeight || winH;
    const cw = el.previewCanvas.width;
    const ch = el.previewCanvas.height;

    if (mobileViewport.kbOpen) {
      mobileViewport.stageVvHeight = rawAvailH;
      const minInspectorH = rawAvailH < 280 ? 94 : 114;
      const maxKbH = Math.max(104, Math.min(Math.round(rawAvailH * 0.66), rawAvailH - minInspectorH));
      if (!state.currentPlan || !cw || !ch) {
        el.stageViewport.style.height = `${Math.min(130, maxKbH)}px`;
        return;
      }
      const viewportW = el.stageViewport.clientWidth || window.innerWidth;
      const availW = Math.max(120, viewportW - 20);
      const idealImgH = (availW * ch) / cw;
      const targetH = Math.max(Math.min(120, maxKbH), Math.min(maxKbH, Math.ceil(idealImgH + 16)));
      const currentH = parseFloat(el.stageViewport.style.height);
      if (opts.fromRender && !opts.force && Number.isFinite(currentH) && Math.abs(currentH - targetH) < 24) {
        return;
      }
      el.stageViewport.style.height = `${targetH}px`;
      return;
    }

    mobileViewport.stageVvHeight = rawAvailH;
    if (!state.currentPlan || !cw || !ch) {
      el.stageViewport.style.height = '';
      return;
    }

    const viewportW = el.stageViewport.clientWidth || window.innerWidth;
    const availW = Math.max(120, viewportW - 24);
    const idealImgH = (availW * ch) / cw;
    const maxH = Math.max(120, Math.min(Math.round(rawAvailH * 0.42), rawAvailH - 170));
    const minH = Math.min(168, maxH);
    const targetH = Math.max(minH, Math.min(maxH, Math.ceil(idealImgH + 54)));
    el.stageViewport.style.height = `${targetH}px`;
  }

  function scheduleMobileViewportSync(options) {
    const opts = options || {};
    if (opts.scrollInput) mobileViewport.pendingScrollInput = true;
    if (opts.forceStage) mobileViewport.pendingForceStage = true;
    if (mobileViewport.rafId) return;
    mobileViewport.rafId = requestAnimationFrame(() => {
      mobileViewport.rafId = 0;
      const runOpts = {
        scrollInput: mobileViewport.pendingScrollInput,
        forceStage: mobileViewport.pendingForceStage,
      };
      mobileViewport.pendingScrollInput = false;
      mobileViewport.pendingForceStage = false;
      syncMobileViewport(runOpts);
    });
  }

  function syncMobileViewport(options) {
    const opts = options || {};
    const root = document.documentElement;
    if (!isMobileLayout()) {
      if (mobileViewport.kbOpen || mobileViewport.appliedTransform || mobileViewport.appliedScrollPad) {
        clearMobileViewportVars();
        syncMobileStageHeight({ force: true });
        if (state.currentPlan) applyCanvasTransform();
      }
      return;
    }

    const vv = window.visualViewport;
    const vvScale = vv && vv.scale > 0 ? vv.scale : 1;
    const isPageZoomed = vvScale > 1.05;
    const winW = window.innerWidth;
    const winH = window.innerHeight;
    const vvH = !isPageZoomed && vv && vv.height > 0 ? Math.round(vv.height) : winH;
    const unzoomedVvH = vv && vv.height > 0 ? Math.round(vv.height * vvScale) : winH;
    const rawVvTop = !isPageZoomed && vv ? Math.round(vv.offsetTop || 0) : 0;
    const vvTop = Math.max(0, Math.min(rawVvTop, Math.max(0, winH - vvH)));

    const widthChanged = mobileViewport.lastWidth === 0 || Math.abs(winW - mobileViewport.lastWidth) > 40;
    if (widthChanged) {
      mobileViewport.lastWidth = winW;
      mobileViewport.restHeight = Math.max(vvH, winH);
    }

    const activeEl = document.activeElement;
    const inputFocused = isEditableInput(activeEl);
    const touchMobile = isTouchDevice();
    const iosLayoutGap = Math.max(0, winH - unzoomedVvH);
    if (inputFocused && iosLayoutGap >= 100) mobileViewport.usesVisualViewportOnly = true;

    if (!mobileViewport.kbOpen && !inputFocused && iosLayoutGap < 50) {
      mobileViewport.restHeight = Math.max(vvH, winH);
    } else if (vvH > mobileViewport.restHeight) {
      mobileViewport.restHeight = vvH;
    }

    const restGap = Math.max(0, mobileViewport.restHeight - unzoomedVvH);
    const viewportClearlyShrunk = mobileViewport.usesVisualViewportOnly
      ? iosLayoutGap >= 110
      : iosLayoutGap >= 110 || restGap >= 120;
    const viewportRestored = mobileViewport.usesVisualViewportOnly
      ? iosLayoutGap < 50
      : iosLayoutGap < 50 && restGap < 90;

    let nextKbOpen = mobileViewport.kbOpen;
    if (!mobileViewport.kbOpen) {
      if (inputFocused && (viewportClearlyShrunk || touchMobile)) nextKbOpen = true;
    } else if (!inputFocused && viewportRestored) {
      nextKbOpen = false;
    } else if (!touchMobile && viewportRestored) {
      nextKbOpen = false;
    }

    const prevKbOpen = mobileViewport.kbOpen;
    const kbChanged = prevKbOpen !== nextKbOpen;
    const wasCenteredBefore = kbChanged || widthChanged || opts.forceStage ? isViewNearCenter() : false;
    mobileViewport.kbOpen = nextKbOpen;

    if (!isPageZoomed) {
      if (nextKbOpen || viewportClearlyShrunk) {
        applyAppShellTransform(vvTop > 0 ? `translate3d(0, ${vvTop}px, 0)` : '');
      } else {
        applyAppShellTransform('');
      }
    }

    if (nextKbOpen || inputFocused) {
      const kbInset = Math.max(iosLayoutGap, restGap);
      applyInspectorScrollPad(`${Math.max(Math.round(winH * 0.58), kbInset + 150)}px`);
    } else {
      applyInspectorScrollPad('');
    }

    if (kbChanged) root.classList.toggle('is-kb-open', nextKbOpen);

    const kbStageBasisH = getMobileSafeVisibleHeight(unzoomedVvH);
    if (kbChanged || widthChanged || opts.forceStage) {
      syncMobileStageHeight({
        availHeight: nextKbOpen ? kbStageBasisH : mobileViewport.restHeight,
        force: true,
      });
      if (state.currentPlan) {
        if (state.zoomMode === 'fit' && wasCenteredBefore) state.needsRecenter = true;
        applyCanvasTransform();
      }
    }

    if ((nextKbOpen || inputFocused) && inputFocused && (kbChanged || opts.scrollInput)) {
      scrollFocusedInputIntoInspector(activeEl);
    }

    if (prevKbOpen && !nextKbOpen) {
      clearTimeout(mobileViewport.postCloseResetTimer);
      if (window.scrollY !== 0 || window.scrollX !== 0 || rawVvTop > 0) window.scrollTo(0, 0);
      mobileViewport.postCloseResetTimer = setTimeout(() => {
        if (!isMobileLayout() || mobileViewport.kbOpen || isEditableInput(document.activeElement)) return;
        if (window.scrollY !== 0 || window.scrollX !== 0) window.scrollTo(0, 0);
        applyAppShellTransform('');
      }, 180);
    }
  }

  function computeFitScale(stageW, stageH) {
    const cw = el.previewCanvas.width;
    const ch = el.previewCanvas.height;
    if (!cw || !ch) return 1;
    const isMobile = isMobileLayout();
    const isKbOpen = isMobile && mobileViewport.kbOpen;
    const padX = isKbOpen ? 20 : isMobile ? 24 : 64;
    const padY = isKbOpen ? 16 : isMobile ? 54 : 116;
    const clientW = typeof stageW === 'number' ? stageW : el.canvasStage.clientWidth;
    const clientH = typeof stageH === 'number' ? stageH : el.canvasStage.clientHeight;
    return Math.min(Math.max(40, clientW - padX) / cw, Math.max(40, clientH - padY) / ch, 1);
  }

  function resetViewToFit() {
    state.zoomMode = 'fit';
    state.needsRecenter = true;
  }

  function clearScrollMomentumLock() {
    scrollLock.active = false;
    clearTimeout(scrollLock.releaseTimer);
    clearTimeout(scrollLock.maxTimer);
    if (scrollLock.rafId) {
      cancelAnimationFrame(scrollLock.rafId);
      scrollLock.rafId = 0;
    }
  }

  function fitAndStopScrollMomentum() {
    if (!state.currentPlan) return;
    clearScrollMomentumLock();
    el.canvasStage.style.overflow = 'hidden';
    void el.canvasStage.offsetHeight;
    el.canvasStage.style.overflow = '';

    resetViewToFit();
    applyCanvasTransform();
    const rest = getRestingScrollCenter();
    el.canvasStage.scrollLeft = rest.left;
    el.canvasStage.scrollTop = rest.top;

    scrollLock.active = true;
    scrollLock.left = rest.left;
    scrollLock.top = rest.top;
    let frames = 0;
    const pin = () => {
      if (!scrollLock.active) return;
      el.canvasStage.scrollLeft = scrollLock.left;
      el.canvasStage.scrollTop = scrollLock.top;
      if (++frames < 4) scrollLock.rafId = requestAnimationFrame(pin);
      else scrollLock.rafId = 0;
    };
    scrollLock.rafId = requestAnimationFrame(pin);
    scrollLock.releaseTimer = setTimeout(() => {
      clearScrollMomentumLock();
      updateFitButtonVisibility();
    }, 150);
    scrollLock.maxTimer = setTimeout(() => {
      clearScrollMomentumLock();
      updateFitButtonVisibility();
    }, 600);
    updateFitButtonVisibility();
  }

  function computeRestingCenterFromMetrics(dispW, dispH, padX, padY, stageW, stageH) {
    const scrollW = dispW + padX * 2;
    const scrollH = dispH + padY * 2;
    const maxScrollLeft = Math.max(0, scrollW - stageW);
    const maxScrollTop = Math.max(0, scrollH - stageH);
    const isMobile = isMobileLayout();
    const isKbOpen = isMobile && mobileViewport.kbOpen;
    const offsetY = isKbOpen ? 0 : isMobile ? -13 : 10;
    return {
      left: Math.round(maxScrollLeft / 2),
      top: Math.max(0, Math.min(maxScrollTop, Math.round(maxScrollTop / 2 + offsetY))),
      canScroll: scrollW > stageW + 1 || scrollH > stageH + 1,
    };
  }

  function getRestingScrollCenter() {
    if (stageCache.dispW > 0 && stageCache.dispH > 0) {
      return { left: stageCache.restLeft, top: stageCache.restTop };
    }
    const maxL = Math.max(0, el.canvasStage.scrollWidth - el.canvasStage.clientWidth);
    const maxT = Math.max(0, el.canvasStage.scrollHeight - el.canvasStage.clientHeight);
    const isMobile = isMobileLayout();
    const isKbOpen = isMobile && mobileViewport.kbOpen;
    const offsetY = isKbOpen ? 0 : isMobile ? -13 : 10;
    return {
      left: Math.round(maxL / 2),
      top: Math.max(0, Math.min(maxT, Math.round(maxT / 2 + offsetY))),
    };
  }

  function isViewNearCenter() {
    const rest = getRestingScrollCenter();
    return (
      Math.abs(el.canvasStage.scrollLeft - rest.left) <= 12 &&
      Math.abs(el.canvasStage.scrollTop - rest.top) <= 12
    );
  }

  function updateFitButtonVisibility() {
    if (!state.currentPlan) {
      if (stageCache.lastShowFit !== false) {
        stageCache.lastShowFit = false;
        el.zoomToolbar.classList.remove('is-visible');
        el.zoomToolbar.setAttribute('aria-hidden', 'true');
        el.zoomFit.tabIndex = -1;
      }
      return;
    }
    const fitScale = stageCache.dispW > 0 ? stageCache.fitScale : computeFitScale();
    const isScaleChanged =
      state.zoomMode === 'manual' && Math.abs(state.zoomScale - fitScale) > fitScale * 0.01;
    const isPannedAway = !isViewNearCenter();
    if (el.stageEgretHidden) {
      const isTinyCentered =
        !isPannedAway &&
        stageCache.dispW > 0 &&
        stageCache.dispH > 0 &&
        (stageCache.dispW < 38 || stageCache.dispH < 38);
      el.stageEgretHidden.classList.toggle('is-concealed', isTinyCentered);
    }
    const showFit = isScaleChanged || isPannedAway;
    if (stageCache.lastShowFit !== showFit) {
      stageCache.lastShowFit = showFit;
      el.zoomToolbar.classList.toggle('is-visible', showFit);
      el.zoomToolbar.setAttribute('aria-hidden', String(!showFit));
      el.zoomFit.tabIndex = showFit ? 0 : -1;
    }
  }

  function applyCanvasTransform(anchorClientX, anchorClientY) {
    const cw = el.previewCanvas.width;
    const ch = el.previewCanvas.height;
    if (!cw || !ch) return;

    const stageW = el.canvasStage.clientWidth;
    const stageH = el.canvasStage.clientHeight;
    const fitScale = computeFitScale(stageW, stageH);
    const minScale = fitScale * 0.5;
    if (state.zoomMode === 'manual') {
      state.zoomScale = Math.max(minScale, Math.min(8, state.zoomScale));
      if (Math.abs(state.zoomScale - fitScale) <= fitScale * 0.01) {
        state.zoomMode = 'fit';
      }
    }

    const hasAnchor =
      state.zoomMode === 'manual' &&
      typeof anchorClientX === 'number' &&
      typeof anchorClientY === 'number';
    let ratioX = 0.5;
    let ratioY = 0.5;
    let anchorInStageX = stageW / 2;
    let anchorInStageY = stageH / 2;
    if (hasAnchor) {
      const stageRect = el.canvasStage.getBoundingClientRect();
      anchorInStageX = anchorClientX - stageRect.left;
      anchorInStageY = anchorClientY - stageRect.top;
      if (stageCache.dispW > 0 && stageCache.dispH > 0 && stageCache.padX > 0) {
        ratioX = (el.canvasStage.scrollLeft + anchorInStageX - stageCache.padX) / stageCache.dispW;
        ratioY = (el.canvasStage.scrollTop + anchorInStageY - stageCache.padY) / stageCache.dispH;
      }
    }

    const scale = state.zoomMode === 'fit' ? fitScale : state.zoomScale;
    state.zoomScale = scale;
    const shouldRecenter =
      state.zoomMode === 'fit' && (state.needsRecenter || (!hasAnchor && isViewNearCenter()));

    const extraPad = isMobileLayout() ? 52 : 76;
    const padX = Math.max(32, Math.ceil(stageW / 2) + extraPad);
    const padY = Math.max(32, Math.ceil(stageH / 2) + extraPad);
    const displayW = Math.max(1, Math.round(cw * scale));
    const displayH = Math.max(1, Math.round(ch * scale));

    if (el.canvasScrollInner && (stageCache.padX !== padX || stageCache.padY !== padY)) {
      el.canvasScrollInner.style.padding = `${padY}px ${padX}px`;
    }
    if (stageCache.dispW !== displayW) el.previewCanvas.style.width = `${displayW}px`;
    if (stageCache.dispH !== displayH) el.previewCanvas.style.height = `${displayH}px`;

    const metrics = computeRestingCenterFromMetrics(displayW, displayH, padX, padY, stageW, stageH);
    stageCache.fitScale = fitScale;
    stageCache.restLeft = metrics.left;
    stageCache.restTop = metrics.top;
    stageCache.padX = padX;
    stageCache.padY = padY;
    stageCache.dispW = displayW;
    stageCache.dispH = displayH;

    if (shouldRecenter) {
      el.canvasStage.scrollLeft = metrics.left;
      el.canvasStage.scrollTop = metrics.top;
      state.needsRecenter = false;
    } else if (hasAnchor) {
      el.canvasStage.scrollLeft = Math.max(0, padX + ratioX * displayW - anchorInStageX);
      el.canvasStage.scrollTop = Math.max(0, padY + ratioY * displayH - anchorInStageY);
    }

    positionHiddenEgret(stageW, stageH, fitScale);
    updateFitButtonVisibility();
    if (stageCache.lastPannable !== metrics.canScroll) {
      stageCache.lastPannable = metrics.canScroll;
      el.canvasStage.classList.toggle('is-pannable', metrics.canScroll);
    }
  }

  function setManualZoom(nextScale, anchorClientX, anchorClientY) {
    const fitScale = stageCache.dispW > 0 ? stageCache.fitScale : computeFitScale();
    const clamped = Math.max(fitScale * 0.5, Math.min(8, nextScale));
    if (Math.abs(clamped - fitScale) <= fitScale * 0.01) {
      resetViewToFit();
      applyCanvasTransform();
      return;
    }
    state.zoomMode = 'manual';
    state.zoomScale = clamped;
    applyCanvasTransform(anchorClientX, anchorClientY);
  }

  function clientPointToCanvasTile(clientX, clientY) {
    if (!state.currentPlan || !state.renderMeta || state.isComparing) return 0;
    const rect = el.previewCanvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return 0;
    if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) {
      return 0;
    }
    const cx = ((clientX - rect.left) / rect.width) * el.previewCanvas.width;
    const cy = ((clientY - rect.top) / rect.height) * el.previewCanvas.height;
    return SplitEngine.hitTestTile(state.currentPlan, state.renderMeta, cx, cy);
  }

  /* ========================================================================
     PDF / ZIP 書き出し・保存・iOS共有
     ======================================================================== */

  function isIosLikeDevice() {
    const ua = navigator.userAgent || '';
    if (/iPad|iPhone|iPod/i.test(ua)) return true;
    return /Macintosh/i.test(ua) && navigator.maxTouchPoints > 1;
  }

  function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    showToast(`「${filename}」を保存しました`);
  }

  async function exportAll() {
    const item = getActiveItem();
    if (!item || !state.currentPlan || state.isExporting) return;
    state.isExporting = true;
    updateDownloadButton();
    setError(null);
    setLoading(true, 'PDFを作成中...');

    try {
      await new Promise((r) => requestAnimationFrame(r));
      const result = await PdfExporter.exportSplitPdf(item, state.currentPlan, {
        selectedIndices: state.selectedTiles.size > 0 ? state.selectedTiles : null,
        customOutputName: (el.inputOutputName.value || '').trim(),
        drawGuides: Boolean(settings.drawGuides),
        onProgress: (msg) => setLoading(true, msg),
      });

      setLoading(false);

      // iPhone / iPad でPDF出力時は共有シートで「ファイルに保存」「プリント」をすぐ使えるようにする
      if (
        isIosLikeDevice() &&
        typeof window.File === 'function' &&
        typeof navigator.share === 'function'
      ) {
        const pdfFile = new File([result.blob], result.filename, { type: 'application/pdf' });
        const canShareFile =
          typeof navigator.canShare !== 'function' || navigator.canShare({ files: [pdfFile] });
        if (canShareFile) {
          try {
            await navigator.share({ files: [pdfFile] });
            showToast('PDFの保存・共有が完了しました');
            return;
          } catch (shareErr) {
            if (shareErr && shareErr.name === 'AbortError') return;
          }
        }
      }

      triggerBlobDownload(result.blob, result.filename);
    } catch (err) {
      setError(err.message || '書き出しに失敗しました。');
    } finally {
      setLoading(false);
      state.isExporting = false;
      updateDownloadButton();
    }
  }

  /* ========================================================================
     イベントバインド
     ======================================================================== */

  function bindEvents() {
    const openPicker = (anchorEl) => {
      if (el.fileInput && anchorEl && typeof anchorEl.getBoundingClientRect === 'function') {
        const rect = anchorEl.getBoundingClientRect();
        const x = Math.max(16, Math.min(window.innerWidth - 16, Math.round(rect.left + rect.width / 2)));
        const y = Math.max(16, Math.min(window.innerHeight - 24, Math.round(rect.bottom + 24)));
        el.fileInput.style.left = `${x}px`;
        el.fileInput.style.top = `${y}px`;
      }
      el.fileInput.click();
    };

    el.emptyDropzone.addEventListener('click', () => openPicker(el.emptyDropzone));
    el.emptyDropzone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openPicker(el.emptyDropzone);
      }
    });
    el.btnTopbarSample.addEventListener('click', loadSamplePoster);
    el.btnFileChange.addEventListener('click', () => openPicker(el.btnFileChange));
    el.btnFileClear.addEventListener('click', clearAllFiles);

    el.fileInput.addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      if (f) handleIncomingFile(f);
      e.target.value = '';
    });

    // D&D
    let dragDepth = 0;
    el.stageViewport.addEventListener('dragenter', (e) => {
      e.preventDefault();
      dragDepth += 1;
      el.stageViewport.classList.add('is-dragover');
    });
    el.stageViewport.addEventListener('dragover', (e) => e.preventDefault());
    el.stageViewport.addEventListener('dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) el.stageViewport.classList.remove('is-dragover');
    });
    el.stageViewport.addEventListener('drop', (e) => {
      e.preventDefault();
      dragDepth = 0;
      el.stageViewport.classList.remove('is-dragover');
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) handleIncomingFile(f);
    });

    // クリップボード貼付
    window.addEventListener('paste', (e) => {
      const items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      for (let i = 0; i < items.length; i++) {
        if (items[i].type.startsWith('image/') || items[i].type === 'application/pdf') {
          const f = items[i].getAsFile();
          if (f) {
            e.preventDefault();
            handleIncomingFile(f);
            return;
          }
        }
      }
    });

    // テーマ切替
    el.btnTheme.addEventListener('click', () => {
      applyTheme(getCurrentTheme() === 'dark' ? 'light' : 'dark', true);
    });

    // 用紙サイズ・向き（詳細設定内）
    el.paperBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        settings.paperSize = btn.dataset.paper;
        saveSettings();
        syncUiFromSettings();
        scheduleRender(true);
      });
    });

    el.orientationBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        settings.orientation = btn.dataset.orientation;
        saveSettings();
        syncUiFromSettings();
        scheduleRender(true);
      });
    });

    // 完成時の大きさ入力（横・縦自動連動）
    el.inputTargetW.addEventListener('input', () => {
      settings.sizeAxis = 'width';
      settings.targetWidthCm = el.inputTargetW.value;
      syncTargetSizeInputsFromAspect(false);
      saveSettings();
      scheduleRender(false);
    });

    el.inputTargetH.addEventListener('input', () => {
      settings.sizeAxis = 'height';
      settings.targetHeightCm = el.inputTargetH.value;
      syncTargetSizeInputsFromAspect(false);
      saveSettings();
      scheduleRender(false);
    });

    // 左右 ‹ › ステッパー
    document.querySelectorAll('.grid-stepper-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const targetId = btn.dataset.stepTarget;
        const delta = Number(btn.dataset.stepDelta) || 0;
        const inputEl = targetId ? document.getElementById(targetId) : null;
        if (!inputEl || !delta) return;
        const min = inputEl.min !== '' ? Number(inputEl.min) : 0;
        const max = inputEl.max !== '' ? Number(inputEl.max) : Infinity;
        const cur = Number(inputEl.value);
        const base = Number.isFinite(cur) ? cur : min;
        const eps = 1e-9;
        const isInt = Math.abs(base - Math.round(base)) < eps;
        let next = isInt
          ? Math.round(base) + delta
          : delta > 0
          ? Math.ceil(base - eps)
          : Math.floor(base + eps);
        next = Math.max(min, Math.min(max, next));
        if (String(next) === inputEl.value) return;
        inputEl.value = String(next);
        inputEl.dispatchEvent(new Event('input', { bubbles: true }));
      });
    });

    // タイルチップクリック＆全選択
    el.tileChipGrid.addEventListener('click', (e) => {
      const chip = e.target.closest('.tile-chip');
      if (!chip) return;
      toggleTileSelection(Number(chip.dataset.tileIndex));
    });

    el.btnTilesAll.addEventListener('click', () => {
      state.selectedTiles.clear();
      renderPreviewOnly();
      updateTileChips(state.currentPlan);
      updatePlanSummary(state.currentPlan);
      updateDownloadButton();
    });

    // 詳細設定アコーディオン
    el.btnDetailToggle.addEventListener('click', () => {
      const willOpen = el.detailBody.classList.contains('is-hidden');
      el.detailBody.classList.toggle('is-hidden', !willOpen);
      el.btnDetailToggle.setAttribute('aria-expanded', String(willOpen));
      if (willOpen && el.inspectorScroll) {
        requestAnimationFrame(() => {
          el.inspectorScroll.scrollTop = el.inspectorScroll.scrollHeight;
        });
      }
    });

    el.btnToggleGuides.addEventListener('click', () => {
      settings.drawGuides = !settings.drawGuides;
      saveSettings();
      syncUiFromSettings();
    });

    el.inputOutputName.addEventListener('input', () => {
      state.outputNameEdited = el.inputOutputName.value.trim().length > 0;
    });

    // PDF ページ切替
    const changePdfPage = async (delta) => {
      const item = getActiveItem();
      if (!item || item.sourceType !== 'pdf') return;
      const next = Math.max(1, Math.min(item.pdfNumPages, item.pdfPage + delta));
      if (next === item.pdfPage) return;
      item.pdfPage = next;
      await renderNow();
    };
    el.stagePdfPrev.addEventListener('click', () => changePdfPage(-1));
    el.stagePdfNext.addEventListener('click', () => changePdfPage(1));

    // 元画像比較（押している間だけ分割線非表示）
    let comparePtr = null;
    const setCompare = (on) => {
      if (state.isComparing === on) return;
      state.isComparing = on;
      el.btnCompare.classList.toggle('is-active', on);
      renderPreviewOnly();
    };
    el.btnCompare.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault();
      comparePtr = e.pointerId;
      setCompare(true);
    });
    const endCompare = () => {
      if (comparePtr === null) return;
      comparePtr = null;
      setCompare(false);
    };
    window.addEventListener('pointerup', endCompare);
    window.addEventListener('pointercancel', endCompare);
    window.addEventListener('blur', endCompare);

    // 出力ボタン
    el.btnDownload.addEventListener('click', exportAll);

    // 画面に合わせる
    el.zoomFit.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault();
      fitAndStopScrollMomentum();
    });
    el.zoomFit.addEventListener('click', () => {
      if (!scrollLock.active) fitAndStopScrollMomentum();
    });

    // ステージスクロール・ズーム・パン・タイルクリック・隠れ白鷺
    el.canvasStage.addEventListener(
      'scroll',
      () => {
        if (scrollLock.active) {
          el.canvasStage.scrollLeft = scrollLock.left;
          el.canvasStage.scrollTop = scrollLock.top;
          return;
        }
        if (stageCache.scrollRafId) return;
        stageCache.scrollRafId = requestAnimationFrame(() => {
          stageCache.scrollRafId = 0;
          updateFitButtonVisibility();
        });
      },
      { passive: true }
    );

    el.canvasStage.addEventListener('dblclick', (e) => {
      if (!state.currentPlan) return;
      if (isPointOverVisibleHiddenEgret(e.clientX, e.clientY)) return;
      if (clientPointToCanvasTile(e.clientX, e.clientY) > 0) return;
      if (state.zoomMode === 'fit' && isViewNearCenter()) {
        const fs = computeFitScale();
        setManualZoom(fs < 0.95 ? 1 : 2, e.clientX, e.clientY);
      } else {
        fitAndStopScrollMomentum();
      }
    });

    let wheelRaf = 0;
    let wheelFactor = 1;
    let wheelX = 0;
    let wheelY = 0;
    el.canvasStage.addEventListener(
      'wheel',
      (e) => {
        if (!state.currentPlan || (!e.ctrlKey && !e.metaKey)) return;
        e.preventDefault();
        clearScrollMomentumLock();
        const rawDy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * 100 : e.deltaY;
        if (!rawDy) return;
        const delta = Math.sign(rawDy) * (0.014 * Math.pow(Math.min(150, Math.abs(rawDy)), 0.56));
        wheelFactor *= Math.exp(-delta);
        wheelX = e.clientX;
        wheelY = e.clientY;
        if (wheelRaf) return;
        wheelRaf = requestAnimationFrame(() => {
          wheelRaf = 0;
          const f = wheelFactor;
          wheelFactor = 1;
          if (state.currentPlan && f !== 1) setManualZoom(state.zoomScale * f, wheelX, wheelY);
        });
      },
      { passive: false }
    );

    let panMoved = false;
    let panDownInteractive = false;

    el.canvasStage.addEventListener('pointerdown', (e) => {
      clearScrollMomentumLock();
      if (e.pointerType === 'touch' || e.button !== 0 || !state.currentPlan) return;
      const rect = el.canvasStage.getBoundingClientRect();
      if (
        e.clientX >= rect.left + el.canvasStage.clientWidth ||
        e.clientY >= rect.top + el.canvasStage.clientHeight
      ) {
        return;
      }
      const onEgret = isPointOverVisibleHiddenEgret(e.clientX, e.clientY);
      const onTile = !onEgret && clientPointToCanvasTile(e.clientX, e.clientY) > 0;
      panDownInteractive = onEgret || onTile;
      panMoved = false;
      state.isPanning = true;
      state.panStartX = e.clientX;
      state.panStartY = e.clientY;
      state.panStartScrollLeft = el.canvasStage.scrollLeft;
      state.panStartScrollTop = el.canvasStage.scrollTop;
      if (!panDownInteractive) el.canvasStage.classList.add('is-panning');
      try { el.canvasStage.setPointerCapture(e.pointerId); } catch (_) {}
    });

    el.canvasStage.addEventListener('pointermove', (e) => {
      if (!state.isPanning) {
        if (e.pointerType !== 'touch' && state.currentPlan) {
          const onEgret = isPointOverVisibleHiddenEgret(e.clientX, e.clientY);
          setHiddenEgretHover(onEgret);
          const nextHoverTile = onEgret ? 0 : clientPointToCanvasTile(e.clientX, e.clientY);
          el.canvasStage.classList.toggle('is-tile-hover', nextHoverTile > 0);
          if (state.hoveredTile !== nextHoverTile) {
            state.hoveredTile = nextHoverTile;
            renderPreviewOnly();
          }
        }
        return;
      }
      const dx = e.clientX - state.panStartX;
      const dy = e.clientY - state.panStartY;
      if (!panMoved && Math.hypot(dx, dy) >= 5) {
        panMoved = true;
        setHiddenEgretHover(false);
        el.canvasStage.classList.add('is-panning');
      }
      if (panMoved || !panDownInteractive) {
        el.canvasStage.scrollLeft = state.panStartScrollLeft - dx;
        el.canvasStage.scrollTop = state.panStartScrollTop - dy;
      }
    });

    const endPan = (e) => {
      if (!state.isPanning) return;
      const wasClick = e && e.type === 'pointerup' && !panMoved && e.pointerType !== 'touch';
      const cx = e ? e.clientX : 0;
      const cy = e ? e.clientY : 0;
      state.isPanning = false;
      panMoved = false;
      panDownInteractive = false;
      el.canvasStage.classList.remove('is-panning');

      if (wasClick) {
        if (isPointOverVisibleHiddenEgret(cx, cy)) {
          triggerEgretRipple(el.stageEgretHidden);
        } else {
          const tileIdx = clientPointToCanvasTile(cx, cy);
          if (tileIdx > 0) toggleTileSelection(tileIdx);
        }
      }
    };
    el.canvasStage.addEventListener('pointerup', endPan);
    el.canvasStage.addEventListener('pointercancel', endPan);
    el.canvasStage.addEventListener('pointerleave', () => {
      if (!state.isPanning) {
        setHiddenEgretHover(false);
        el.canvasStage.classList.remove('is-tile-hover');
        if (state.hoveredTile !== 0) {
          state.hoveredTile = 0;
          renderPreviewOnly();
        }
      }
    });

    // スマホ 2本指ピンチズーム
    let pinchActive = false;
    let pinchStartDist = 0;
    let pinchStartScale = 1;
    let pinchRaf = 0;
    let pinchScale = 1;
    let pinchMidX = 0;
    let pinchMidY = 0;

    el.canvasStage.addEventListener(
      'touchstart',
      (e) => {
        if (e.touches.length === 2 && state.currentPlan) {
          clearScrollMomentumLock();
          pinchActive = true;
          pinchStartDist = Math.hypot(
            e.touches[1].clientX - e.touches[0].clientX,
            e.touches[1].clientY - e.touches[0].clientY
          );
          pinchStartScale = state.zoomScale || computeFitScale();
          e.preventDefault();
        }
      },
      { passive: false }
    );
    el.canvasStage.addEventListener(
      'touchmove',
      (e) => {
        if (!pinchActive || e.touches.length !== 2) return;
        e.preventDefault();
        const dist = Math.hypot(
          e.touches[1].clientX - e.touches[0].clientX,
          e.touches[1].clientY - e.touches[0].clientY
        );
        if (pinchStartDist <= 0) return;
        pinchScale = pinchStartScale * (dist / pinchStartDist);
        pinchMidX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
        pinchMidY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        if (pinchRaf) return;
        pinchRaf = requestAnimationFrame(() => {
          pinchRaf = 0;
          if (pinchActive && state.currentPlan) setManualZoom(pinchScale, pinchMidX, pinchMidY);
        });
      },
      { passive: false }
    );
    const endPinch = (e) => {
      if (!pinchActive) return;
      if (!e.touches || e.touches.length < 2) pinchActive = false;
    };
    el.canvasStage.addEventListener('touchend', endPinch);
    el.canvasStage.addEventListener('touchcancel', endPinch);

    // プレビュー以外のブラウザ拡大を全面抑止＋タップタイル選択・隠れ白鷺波紋
    const blockNativeGesture = (e) => e.preventDefault();
    document.addEventListener('gesturestart', blockNativeGesture, { passive: false });
    document.addEventListener('gesturechange', blockNativeGesture, { passive: false });
    document.addEventListener('gestureend', blockNativeGesture, { passive: false });

    window.addEventListener(
      'wheel',
      (e) => {
        if (!e.ctrlKey && !e.metaKey) return;
        const inLoaded = Boolean(state.currentPlan) && e.target && e.target.nodeType === 1 && Boolean(e.target.closest('#canvas-stage'));
        if (!inLoaded) e.preventDefault();
      },
      { passive: false }
    );

    let uiTouchStart = null;
    let uiTouchMoved = false;
    let uiMultiTouch = false;
    let lastAnyTouchEnd = 0;

    const isNativeSheetTrigger = (node) =>
      node === el.emptyDropzone ||
      node === el.btnFileChange ||
      node === el.btnDownload;

    document.addEventListener(
      'touchstart',
      (e) => {
        if (e.touches.length > 1) {
          uiMultiTouch = true;
          uiTouchStart = null;
          const inLoaded = Boolean(state.currentPlan) && e.target && e.target.nodeType === 1 && Boolean(e.target.closest('#canvas-stage'));
          if (!inLoaded && e.cancelable) e.preventDefault();
          return;
        }
        uiMultiTouch = false;
        uiTouchMoved = false;
        uiTouchStart = { x: e.touches[0].clientX, y: e.touches[0].clientY };
      },
      { passive: false }
    );

    document.addEventListener(
      'touchmove',
      (e) => {
        if (e.touches.length >= 2) {
          const inLoaded = Boolean(state.currentPlan) && e.target && e.target.nodeType === 1 && Boolean(e.target.closest('#canvas-stage'));
          if (!inLoaded && e.cancelable) e.preventDefault();
          return;
        }
        if (!uiTouchStart || e.touches.length !== 1) return;
        const t = e.touches[0];
        if (Math.hypot(t.clientX - uiTouchStart.x, t.clientY - uiTouchStart.y) >= 10) {
          uiTouchMoved = true;
        }
      },
      { passive: false }
    );

    document.addEventListener(
      'touchend',
      (e) => {
        const wasSingleTap =
          !uiMultiTouch && !uiTouchMoved && e.touches.length === 0 && e.changedTouches.length === 1;
        uiTouchStart = null;
        uiTouchMoved = false;
        if (e.touches.length === 0) uiMultiTouch = false;
        if (!wasSingleTap) return;

        const target = e.target;
        if (!target || target.nodeType !== 1 || isEditableInput(target)) return;
        const touch = e.changedTouches[0];

        if (target.closest('#canvas-stage')) {
          if (isEditableInput(document.activeElement)) return;
          if (isPointOverVisibleHiddenEgret(touch.clientX, touch.clientY)) {
            if (e.cancelable) e.preventDefault();
            triggerEgretRipple(el.stageEgretHidden);
            return;
          }
          const tileIdx = clientPointToCanvasTile(touch.clientX, touch.clientY);
          if (tileIdx > 0) {
            if (e.cancelable) e.preventDefault();
            toggleTileSelection(tileIdx);
          }
          return;
        }

        const clickable = target.closest('button, [role="button"]');
        const now = performance.now();
        const isRapidTap = now - lastAnyTouchEnd <= 500;
        lastAnyTouchEnd = now;

        if (clickable && !isNativeSheetTrigger(clickable)) {
          if (e.cancelable) e.preventDefault();
          if (!clickable.disabled && clickable !== el.btnCompare && clickable !== el.zoomFit) {
            clickable.click();
          }
          return;
        }
        if (isRapidTap && e.cancelable) {
          e.preventDefault();
          if (clickable && !clickable.disabled) clickable.click();
        }
      },
      { passive: false }
    );

    // スマホ長押しコンテキスト抑止
    document.addEventListener('contextmenu', (e) => {
      if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches && !isEditableInput(e.target)) {
        e.preventDefault();
      }
    });

    // モバイルキーボードフォーカス連動
    document.addEventListener('focusin', (e) => {
      if (!isMobileLayout() || !isEditableInput(e.target)) return;
      clearTimeout(mobileViewport.blurCheckTimer);
      clearTimeout(mobileViewport.inputFocusBlurTimer);
      document.documentElement.classList.add('is-input-focused');
      syncMobileViewport({ scrollInput: true });
      setTimeout(() => scrollFocusedInputIntoInspector(e.target), 120);
    });

    document.addEventListener('focusout', () => {
      if (!isMobileLayout()) return;
      clearTimeout(mobileViewport.inputFocusBlurTimer);
      mobileViewport.inputFocusBlurTimer = setTimeout(() => {
        if (!isEditableInput(document.activeElement)) {
          document.documentElement.classList.remove('is-input-focused');
          scheduleMobileViewportSync();
        }
      }, 100);
    });

    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', () => {
        if (isMobileLayout()) scheduleMobileViewportSync();
      });
      window.visualViewport.addEventListener('scroll', () => {
        if (isMobileLayout()) scheduleMobileViewportSync();
      });
    }

    window.addEventListener('resize', () => {
      if (isMobileLayout()) {
        scheduleMobileViewportSync();
      } else {
        const wasCentered = isViewNearCenter();
        clearMobileViewportVars();
        syncMobileStageHeight({ force: true });
        if (state.currentPlan) {
          if (state.zoomMode === 'fit' && wasCentered) state.needsRecenter = true;
          applyCanvasTransform();
        }
      }
    });
  }

  /* ========================================================================
     初期化
     ======================================================================== */

  function init() {
    applyTheme(getCurrentTheme(), false);
    updateAllUi();
    syncStageEgrets();
    bindEvents();
    syncMobileViewport();
  }

  init();
})();
