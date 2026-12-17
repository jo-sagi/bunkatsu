/**
 * pdf-exporter.js
 * pdf-lib による完全ベクターPDF分割出力・画像埋め込みPDF出力。
 */
(function (global) {
  'use strict';

  const PDFLIB_URL = 'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js';

  let pdfLibPromise = null;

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

  function loadPdfLib() {
    if (global.PDFLib) return Promise.resolve(global.PDFLib);
    if (!pdfLibPromise) {
      pdfLibPromise = loadScriptOnce(PDFLIB_URL)
        .then(() => {
          if (!global.PDFLib) throw new Error('pdf-lib の初期化に失敗しました。');
          return global.PDFLib;
        })
        .catch((err) => {
          pdfLibPromise = null;
          throw err;
        });
    }
    return pdfLibPromise;
  }

  /**
   * Canvas または HTMLImageElement / ImageBitmap を PNG バイト列 (Uint8Array) へ変換する。
   */
  async function sourceToPngBytes(source, width, height) {
    let canvas;
    let tempCanvas = false;
    if (source instanceof HTMLCanvasElement) {
      canvas = source;
    } else {
      canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(width));
      canvas.height = Math.max(1, Math.round(height));
      const ctx = canvas.getContext('2d');
      ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
      tempCanvas = true;
    }
    try {
      const blob = await new Promise((resolve, reject) => {
        canvas.toBlob((b) => {
          if (b) resolve(b);
          else reject(new Error('画像のPNG変換に失敗しました。'));
        }, 'image/png');
      });
      const buf = await blob.arrayBuffer();
      return new Uint8Array(buf);
    } finally {
      if (tempCanvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
    }
  }

  /**
   * 入力アイテム（PDF または画像）を出力先 PDFDocument へ1回だけ埋め込む。
   * PDF は Form XObject（ベクターそのまま）で埋め込み、PNG / JPG も劣化なく直接埋め込む。
   */
  async function embedInputIntoDoc(dstDoc, item, PDFLib) {
    if (item.sourceType === 'pdf' && item.rawPdfBytes) {
      const srcDoc = await PDFLib.PDFDocument.load(item.rawPdfBytes, {
        ignoreEncryption: true,
        updateMetadata: false,
      });
      const pageCount = srcDoc.getPageCount();
      const pageIdx = Math.max(0, Math.min(pageCount - 1, (item.pdfPage || 1) - 1));
      const srcPage = srcDoc.getPage(pageIdx);
      const box = srcPage.getCropBox() || srcPage.getMediaBox();
      const rawRot = srcPage.getRotation() ? srcPage.getRotation().angle : 0;
      const rotation = ((rawRot % 360) + 360) % 360;

      const embeddedPage = await dstDoc.embedPage(srcPage, {
        left: box.x,
        bottom: box.y,
        right: box.x + box.width,
        top: box.y + box.height,
      });
      return {
        kind: 'pdf',
        embeddedPage,
        rotation,
        srcBoxW: box.width,
        srcBoxH: box.height,
      };
    }

    // 画像（PNG / JPG は生バイト優先、その他は PNG 変換）
    if (item.rawImageBytes && item.rawImageMime === 'image/jpeg') {
      const embeddedImage = await dstDoc.embedJpg(item.rawImageBytes);
      return { kind: 'image', embeddedImage };
    }
    if (item.rawImageBytes && item.rawImageMime === 'image/png') {
      const embeddedImage = await dstDoc.embedPng(item.rawImageBytes);
      return { kind: 'image', embeddedImage };
    }

    const pngBytes = await sourceToPngBytes(item.imageSource, item.imageWidth, item.imageHeight);
    const embeddedImage = await dstDoc.embedPng(pngBytes);
    return { kind: 'image', embeddedImage };
  }

  /**
   * 1ページ分のタイルを出力PDFへ描画する（回転・のりしろガイド線対応）。
   */
  function drawTilePage(dstDoc, embedded, plan, tile, exportOpts, PDFLib) {
    const page = dstDoc.addPage([plan.pageW, plan.pageH]);
    const white = PDFLib.rgb(1, 1, 1);

    // 1. ページ白下地
    page.drawRectangle({
      x: 0,
      y: 0,
      width: plan.pageW,
      height: plan.pageH,
      color: white,
    });

    // 2. 元PDF（ベクター）または画像を描画
    if (embedded.kind === 'pdf') {
      const ep = embedded.embeddedPage;
      const rot = embedded.rotation;
      const x = tile.pdfArtX;
      const y = tile.pdfArtY;
      const w = tile.pdfArtW;
      const h = tile.pdfArtH;

      if (rot === 90) {
        page.drawPage(ep, {
          x,
          y: y + h,
          xScale: h / ep.width,
          yScale: w / ep.height,
          rotate: PDFLib.degrees(-90),
        });
      } else if (rot === 180) {
        page.drawPage(ep, {
          x: x + w,
          y: y + h,
          xScale: w / ep.width,
          yScale: h / ep.height,
          rotate: PDFLib.degrees(180),
        });
      } else if (rot === 270) {
        page.drawPage(ep, {
          x: x + w,
          y,
          xScale: h / ep.width,
          yScale: w / ep.height,
          rotate: PDFLib.degrees(90),
        });
      } else {
        page.drawPage(ep, {
          x,
          y,
          xScale: w / ep.width,
          yScale: h / ep.height,
        });
      }
    } else {
      page.drawImage(embedded.embeddedImage, {
        x: tile.pdfArtX,
        y: tile.pdfArtY,
        width: tile.pdfArtW,
        height: tile.pdfArtH,
      });
    }

    // 3. 印刷余白（margin > 0）の外側を白でマスクして非印刷領域へのはみ出しを防ぐ
    const m = plan.marginPt;
    if (m > 0.05) {
      page.drawRectangle({ x: 0, y: 0, width: plan.pageW, height: m, color: white });
      page.drawRectangle({ x: 0, y: plan.pageH - m, width: plan.pageW, height: m, color: white });
      page.drawRectangle({ x: 0, y: 0, width: m, height: plan.pageH, color: white });
      page.drawRectangle({ x: plan.pageW - m, y: 0, width: m, height: plan.pageH, color: white });
    }

    // 4. のりしろガイド線（必要最低限：右・下の紙を上に重ねたとき隠れる境目側のみに印字）
    if (exportOpts.drawGuides) {
      const guideColor = PDFLib.rgb(0.42, 0.45, 0.52);
      const left = m;
      const right = plan.pageW - m;
      const bottom = m;
      const top = plan.pageH - m;
      const inset = 0.35; // 重ねた紙の端のすぐ内側に収め、貼り合わせ後に点線が見えないようにする

      // 右に隣ページがある場合：右の紙を上に重ねる境目ラインのみ
      if (tile.seamRight > 0.5) {
        const sx = Math.min(right - 0.25, right - tile.seamRight + inset);
        page.drawLine({
          start: { x: sx, y: bottom },
          end: { x: sx, y: top },
          thickness: 0.45,
          color: guideColor,
          dashArray: [3, 4],
          opacity: 0.55,
        });
      }

      // 下に隣ページがある場合：下の紙を上に重ねる境目ラインのみ
      if (tile.seamBottom > 0.5) {
        const sy = Math.max(bottom + 0.25, bottom + tile.seamBottom - inset);
        page.drawLine({
          start: { x: left, y: sy },
          end: { x: right, y: sy },
          thickness: 0.45,
          color: guideColor,
          dashArray: [3, 4],
          opacity: 0.55,
        });
      }
    }
  }

  /**
   * 指定タイル群を1つの結合PDF (Uint8Array) として構築する。
   */
  async function buildCombinedPdfBytes(item, plan, targetTiles, exportOpts) {
    const PDFLib = await loadPdfLib();
    const dstDoc = await PDFLib.PDFDocument.create();
    dstDoc.setProducer('分割印刷');
    const embedded = await embedInputIntoDoc(dstDoc, item, PDFLib);

    for (let i = 0; i < targetTiles.length; i++) {
      drawTilePage(dstDoc, embedded, plan, targetTiles[i], exportOpts, PDFLib);
    }
    return dstDoc.save({ useObjectStreams: true });
  }

  function sanitizeStem(raw) {
    return String(raw || 'poster')
      .replace(/[\\/:*?"<>|]+/g, '_')
      .replace(/\.pdf$/i, '')
      .trim() || 'poster';
  }

  function buildCombinedFilename(stem, plan, selectedTiles, customOutputName) {
    if (customOutputName && String(customOutputName).trim()) {
      let name = String(customOutputName).trim().replace(/[\\/:*?"<>|]+/g, '_');
      if (!/\.pdf$/i.test(name)) name += '.pdf';
      return name;
    }
    const base = sanitizeStem(stem);
    if (selectedTiles && selectedTiles.length === 1) {
      return `${base}_${selectedTiles[0].label}.pdf`;
    }
    if (selectedTiles && selectedTiles.length < plan.totalTiles) {
      return `${base}_${plan.totalTiles}分割_選択${selectedTiles.length}枚.pdf`;
    }
    return `${base}_${plan.totalTiles}分割.pdf`;
  }

  /**
   * 単一ファイルの結合PDF分割出力を実行し、PDF Blob を返す。
   */
  async function exportSplitPdf(item, plan, exportOpts) {
    const opts = exportOpts || {};
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
    const selectedIndices = opts.selectedIndices || null;
    const targetTiles =
      selectedIndices && selectedIndices.size > 0 && selectedIndices.size < plan.totalTiles
        ? plan.tiles.filter((t) => selectedIndices.has(t.index))
        : plan.tiles;

    if (!targetTiles.length) {
      throw new Error('出力対象のページがありません。');
    }

    onProgress('PDFを作成中...');
    const bytes = await buildCombinedPdfBytes(item, plan, targetTiles, opts);
    const isSubset = targetTiles.length < plan.totalTiles;
    const filename = buildCombinedFilename(
      item.fileStem || 'poster',
      plan,
      isSubset ? targetTiles : null,
      opts.customOutputName || ''
    );

    return {
      blob: new Blob([bytes], { type: 'application/pdf' }),
      filename,
      mime: 'application/pdf',
    };
  }

  global.PdfExporter = {
    loadPdfLib,
    buildCombinedFilename,
    exportSplitPdf,
  };
})(window);
