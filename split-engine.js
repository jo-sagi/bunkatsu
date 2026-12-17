/**
 * split-engine.js
 * 完成時の大きさから必要枚数が最小となる用紙向き・均等分割レイアウトを自動算出するエンジン。
 * 外部ライブラリ非依存（純粋な計算＋Canvas描画）。
 */
(function (global) {
  'use strict';

  const PT_PER_INCH = 72;
  const MM_PER_INCH = 25.4;
  const PT_PER_MM = PT_PER_INCH / MM_PER_INCH; // 2.834645669291339
  const PT_PER_CM = PT_PER_MM * 10;

  // 標準用紙サイズ（縦置き基準・mm）
  const PAPER_SIZES_MM = {
    A4: { label: 'A4', w: 210, h: 297 },
    A3: { label: 'A3', w: 297, h: 420 },
    A5: { label: 'A5', w: 148, h: 210 },
    B4: { label: 'B4', w: 257, h: 364 },
    B5: { label: 'B5', w: 182, h: 257 },
    Letter: { label: 'Letter', w: 215.9, h: 279.4 },
  };

  function mmToPt(mm) {
    return mm * PT_PER_MM;
  }

  function ptToMm(pt) {
    return pt / PT_PER_MM;
  }

  function cmToPt(cm) {
    return cm * PT_PER_CM;
  }

  function ptToCm(pt) {
    return pt / PT_PER_CM;
  }

  function clamp(val, min, max) {
    return Math.max(min, Math.min(max, val));
  }

  function round1(n) {
    return Math.round(n * 10) / 10;
  }

  function round2(n) {
    return Math.round(n * 100) / 100;
  }

  /**
   * 行・列数に応じた日本語のタイル名を生成する（ajijo.py 互換）。
   * 例: 2列 → 1段目左 / 1段目右、3列 → 1段目左 / 1段目中 / 1段目右、4列以上 → 1段目1列目…
   */
  function getRowName(r, rows) {
    if (rows === 1) return '';
    return `${r + 1}段目`;
  }

  function getColName(c, cols) {
    if (cols === 1) return '';
    if (cols === 2) return c === 0 ? '左' : '右';
    if (cols === 3) return c === 0 ? '左' : c === 1 ? '中' : '右';
    return `${c + 1}列目`;
  }

  function getTileLabel(r, c, rows, cols) {
    if (rows === 1 && cols === 1) return '全体';
    const rn = getRowName(r, rows);
    const cn = getColName(c, cols);
    return rn + cn;
  }

  /**
   * すでに分割出力されたPDFファイルかどうかを判定する（ajijo.py の is_output 相当）。
   */
  function isGeneratedOutputFile(filename) {
    const base = String(filename || '').split(/[\\/]/).pop();
    if (!/\.pdf$/i.test(base)) return false;
    if (/_\d+分割\.pdf$/i.test(base)) return true;
    if (/_\d+段目(?:左|中|右|\d+列目)\.pdf$/i.test(base)) return true;
    if (/_(?:左|中|右|\d+列目|\d+段目|全体)\.pdf$/i.test(base)) return true;
    return false;
  }

  /**
   * 印刷可能領域 (innerWMm × innerHMm) に対し、完成寸法 (targetWMm × targetHMm) と
   * 最小のりしろ (minOverlapMm) を満たす最小の縦横枚数を算出する。
   */
  function solveSheetGrid(innerWMm, innerHMm, targetWMm, targetHMm, minOverlapMm) {
    const safeOvX = Math.min(minOverlapMm, innerWMm * 0.65);
    const safeOvY = Math.min(minOverlapMm, innerHMm * 0.65);
    const effStepX = Math.max(5, innerWMm - safeOvX);
    const effStepY = Math.max(5, innerHMm - safeOvY);
    const eps = 0.01; // 浮動小数点誤差吸収（0.01mm）

    const rawCols =
      targetWMm <= innerWMm + eps
        ? 1
        : 1 + Math.ceil((targetWMm - innerWMm - eps) / effStepX);
    const rawRows =
      targetHMm <= innerHMm + eps
        ? 1
        : 1 + Math.ceil((targetHMm - innerHMm - eps) / effStepY);
    const rawTotal = rawCols * rawRows;
    const clamped = rawCols > 20 || rawRows > 20;
    const cols = clamp(rawCols, 1, 20);
    const rows = clamp(rawRows, 1, 20);
    const total = cols * rows;
    const seamCount = cols - 1 + (rows - 1);
    const seamLengthMm = (cols - 1) * targetHMm + (rows - 1) * targetWMm;

    return { cols, rows, total, rawTotal, seamCount, seamLengthMm, clamped };
  }

  function resolveTargetMm(opts, srcW, srcH) {
    const aspect = srcW / Math.max(1e-6, srcH);
    const axis = opts.sizeAxis === 'height' ? 'height' : 'width';
    const rawW = Number(opts.targetWidthCm);
    const rawH = Number(opts.targetHeightCm);

    if (axis === 'height' && Number.isFinite(rawH) && rawH > 0) {
      const hMm = clamp(rawH * 10, 20, 5000);
      return { targetWmm: hMm * aspect, targetHmm: hMm };
    }
    if (Number.isFinite(rawW) && rawW > 0) {
      const wMm = clamp(rawW * 10, 20, 5000);
      return { targetWmm: wMm, targetHmm: wMm / aspect };
    }
    // フォールバック：元の物理サイズ（pt → mm）
    return { targetWmm: ptToMm(srcW), targetHmm: ptToMm(srcH) };
  }

  /**
   * 用紙サイズと向きを解決する。
   * 向きが 'auto' のときは縦置き・横置きの両方から「用紙枚数が最小となる向き」を選ぶ。
   */
  function resolvePaperPt(opts, targetWmm, targetHmm, marginMm, minOverlapMm) {
    const paperKey = PAPER_SIZES_MM[opts.paperSize] ? opts.paperSize : 'A4';
    const baseWmm = PAPER_SIZES_MM[paperKey].w;
    const baseHmm = PAPER_SIZES_MM[paperKey].h;

    const shortMm = Math.min(baseWmm, baseHmm);
    const longMm = Math.max(baseWmm, baseHmm);
    const safeMarginMm = Math.min(marginMm, shortMm * 0.35);

    const pInnerW = Math.max(10, shortMm - safeMarginMm * 2);
    const pInnerH = Math.max(10, longMm - safeMarginMm * 2);
    const lInnerW = Math.max(10, longMm - safeMarginMm * 2);
    const lInnerH = Math.max(10, shortMm - safeMarginMm * 2);

    const portraitGrid = solveSheetGrid(pInnerW, pInnerH, targetWmm, targetHmm, minOverlapMm);
    const landscapeGrid = solveSheetGrid(lInnerW, lInnerH, targetWmm, targetHmm, minOverlapMm);

    const orient = opts.orientation || 'auto';
    let resolved = orient;

    if (orient === 'auto') {
      if (landscapeGrid.rawTotal < portraitGrid.rawTotal) {
        resolved = 'landscape';
      } else if (portraitGrid.rawTotal < landscapeGrid.rawTotal) {
        resolved = 'portrait';
      } else if (landscapeGrid.seamCount !== portraitGrid.seamCount) {
        // 同枚数なら継ぎ目の本数が少ない向きを優先
        resolved = landscapeGrid.seamCount < portraitGrid.seamCount ? 'landscape' : 'portrait';
      } else if (Math.abs(landscapeGrid.seamLengthMm - portraitGrid.seamLengthMm) > 0.1) {
        // 継ぎ目本数も同じなら貼り合わせ全長が短い向きを優先
        resolved = landscapeGrid.seamLengthMm < portraitGrid.seamLengthMm ? 'landscape' : 'portrait';
      } else {
        // 1枚に収まる場合や完全対称時は仕上がり縦横比と揃える
        resolved = targetWmm > targetHmm + 0.1 ? 'landscape' : 'portrait';
      }
    }

    const finalWmm = resolved === 'landscape' ? longMm : shortMm;
    const finalHmm = resolved === 'landscape' ? shortMm : longMm;
    const chosenGrid = resolved === 'landscape' ? landscapeGrid : portraitGrid;

    return {
      paperKey,
      paperLabel: PAPER_SIZES_MM[paperKey].label,
      orientation: orient,
      resolvedOrientation: resolved,
      pageW: mmToPt(finalWmm),
      pageH: mmToPt(finalHmm),
      pageWMm: finalWmm,
      pageHMm: finalHmm,
      safeMarginMm,
      chosenGrid,
      altTotal: resolved === 'landscape' ? portraitGrid.total : landscapeGrid.total,
    };
  }

  /**
   * 入力ドキュメントの寸法 (srcW, srcH in pt) と完成時の大きさ指定から、
   * 用紙枚数最小となる完全な均等分割計画を計算する。
   */
  function computeSplitPlan(srcW, srcH, rawOpts) {
    if (!Number.isFinite(srcW) || !Number.isFinite(srcH) || srcW <= 0 || srcH <= 0) {
      throw new Error('入力サイズが無効です。');
    }

    const opts = rawOpts || {};
    const marginMm = clamp(Number(opts.marginMm) || 0, 0, 40);
    const minOverlapMm = clamp(Number(opts.minOverlapMm ?? opts.overlapMm) || 0, 0, 100);
    const { targetWmm, targetHmm } = resolveTargetMm(opts, srcW, srcH);

    const paper = resolvePaperPt(opts, targetWmm, targetHmm, marginMm, minOverlapMm);
    const pageW = paper.pageW;
    const pageH = paper.pageH;
    const marginPt = mmToPt(paper.safeMarginMm);
    const innerW = Math.max(10, pageW - marginPt * 2);
    const innerH = Math.max(10, pageH - marginPt * 2);

    const grid = paper.chosenGrid;
    const cols = grid.cols;
    const rows = grid.rows;
    let warning = null;

    let artW = mmToPt(targetWmm);
    let artH = mmToPt(targetHmm);

    if (grid.clamped) {
      const maxReachW = innerW * cols;
      const maxReachH = innerH * rows;
      const shrink = Math.min(1, maxReachW / artW, maxReachH / artH);
      artW *= shrink;
      artH *= shrink;
      warning = '分割数が上限（20×20）を超えたため、上限内に収めています。';
    }

    const fullW = Math.max(artW, innerW);
    const fullH = Math.max(artH, innerH);
    const stepX = cols > 1 ? Math.min(innerW, Math.max(0, (fullW - innerW) / (cols - 1))) : 0;
    const stepY = rows > 1 ? Math.min(innerH, Math.max(0, (fullH - innerH) / (rows - 1))) : 0;

    // 1枚未満の辺だけ用紙中央に配置し、複数枚の辺は外周ぴったりの均等分割
    const artX = (fullW - artW) / 2;
    const artY = (fullH - artH) / 2;

    const overlapXPt = cols > 1 ? Math.max(0, innerW - stepX) : 0;
    const overlapYPt = rows > 1 ? Math.max(0, innerH - stepY) : 0;

    // タイル一覧を構築（左→右、上→下の順：ajijo.py と同一順）
    const tiles = [];
    let index = 0;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        index += 1;
        const innerOriginX = c * stepX; // 全体座標（左上原点）における印刷領域左端
        const innerOriginY = r * stepY; // 全体座標（左上原点）における印刷領域上端

        // このページの左上原点におけるアートワーク配置位置 (pt)
        const pageArtLeft = marginPt + (artX - innerOriginX);
        const pageArtTop = marginPt + (artY - innerOriginY);

        // PDF 座標系（左下原点）における drawPage / drawImage 用座標
        const pdfArtX = pageArtLeft;
        const pdfArtY = pageH - (pageArtTop + artH);

        // のりしろ帯（印刷領域内のどの端が隣ページと重なるか、pt）
        const seamLeft = c > 0 ? overlapXPt : 0;
        const seamRight = c < cols - 1 ? overlapXPt : 0;
        const seamTop = r > 0 ? overlapYPt : 0;
        const seamBottom = r < rows - 1 ? overlapYPt : 0;

        tiles.push({
          index, // 1..N
          row: r,
          col: c,
          label: getTileLabel(r, c, rows, cols),
          // 全体座標系（0..fullW, 0..fullH）での印刷領域
          x: innerOriginX,
          y: innerOriginY,
          w: innerW,
          h: innerH,
          // ページ座標系（左上原点）
          pageArtLeft,
          pageArtTop,
          // PDF 座標系（左下原点）
          pdfArtX,
          pdfArtY,
          pdfArtW: artW,
          pdfArtH: artH,
          // のりしろ情報
          seamLeft,
          seamRight,
          seamTop,
          seamBottom,
        });
      }
    }

    const scalePercentX = (artW / srcW) * 100;
    const scalePercentY = (artH / srcH) * 100;

    return {
      paper,
      pageW,
      pageH,
      pageWMm: paper.pageWMm,
      pageHMm: paper.pageHMm,
      marginPt,
      marginMm: paper.safeMarginMm,
      innerW,
      innerH,
      cols,
      rows,
      totalTiles: cols * rows,
      altTotal: paper.altTotal,
      stepX,
      stepY,
      overlapXPt,
      overlapYPt,
      overlapXMm: ptToMm(overlapXPt),
      overlapYMm: ptToMm(overlapYPt),
      fullW,
      fullH,
      fullWMm: ptToMm(fullW),
      fullHMm: ptToMm(fullH),
      fullWCm: ptToCm(fullW),
      fullHCm: ptToCm(fullH),
      artX,
      artY,
      artW,
      artH,
      artWCm: ptToCm(artW),
      artHCm: ptToCm(artH),
      scalePercentX,
      scalePercentY,
      srcW,
      srcH,
      tiles,
      warning,
    };
  }

  /**
   * プレビューキャンバスへ「元画像＋分割ライン＋のりしろ網掛け＋タイル番号・選択状態」を描画する。
   * 描画した座標変換メタ情報を返す（クリック時のタイル判定に利用）。
   */
  function renderSplitPreviewToCanvas(source, plan, viewOpts, targetCanvas) {
    const opts = viewOpts || {};
    const maxDim = opts.maxDim || 1800;
    const padPx = opts.padPx != null ? opts.padPx : 0;
    const showOverlay = opts.showOverlay !== false;
    const showOverlap = opts.showOverlap !== false;
    const selectedSet = opts.selectedSet || null; // Set<number> (1-based tile index) or null (=all)
    const hoveredTile = opts.hoveredTile || 0;
    const isDark = opts.isDark !== false;

    const aspect = plan.fullW / Math.max(1e-6, plan.fullH);
    let innerCanvasW;
    let innerCanvasH;
    const maxContent = Math.max(320, maxDim - padPx * 2);
    if (aspect >= 1) {
      innerCanvasW = maxContent;
      innerCanvasH = Math.max(120, Math.round(maxContent / aspect));
    } else {
      innerCanvasH = maxContent;
      innerCanvasW = Math.max(120, Math.round(maxContent * aspect));
    }

    const cw = innerCanvasW + padPx * 2;
    const ch = innerCanvasH + padPx * 2;
    const canvas = targetCanvas || document.createElement('canvas');
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw;
      canvas.height = ch;
    }

    const ctx = canvas.getContext('2d', { alpha: false });
    // シート背景（白紙）
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, cw, ch);

    const sx = innerCanvasW / plan.fullW;
    const sy = innerCanvasH / plan.fullH;
    const ox = padPx;
    const oy = padPx;

    // 1. ポスター本体を描画（fullW × fullH の内側にクリップ）
    ctx.save();
    ctx.beginPath();
    ctx.rect(ox, oy, innerCanvasW, innerCanvasH);
    ctx.clip();

    if (source) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(
        source,
        ox + plan.artX * sx,
        oy + plan.artY * sy,
        plan.artW * sx,
        plan.artH * sy
      );
    }

    // 2. オーバーレイ（元画像プレビュー時はスキップ）
    if (showOverlay) {
      const hasSubset = selectedSet && selectedSet.size > 0 && selectedSet.size < plan.totalTiles;
      // 非選択タイルの均等区分を淡く暗くする（重なり部分は境界中央で区切って視覚的に分かりやすくする）
      for (let i = 0; i < plan.tiles.length; i++) {
        const t = plan.tiles[i];
        const cellL = t.col === 0 ? 0 : t.x + plan.overlapXPt * 0.5;
        const cellR = t.col === plan.cols - 1 ? plan.fullW : t.x + t.w - plan.overlapXPt * 0.5;
        const cellT = t.row === 0 ? 0 : t.y + plan.overlapYPt * 0.5;
        const cellB = t.row === plan.rows - 1 ? plan.fullH : t.y + t.h - plan.overlapYPt * 0.5;

        const isSel = !hasSubset || selectedSet.has(t.index);
        if (!isSel) {
          ctx.fillStyle = 'rgba(17, 17, 20, 0.52)';
          ctx.fillRect(
            ox + cellL * sx,
            oy + cellT * sy,
            (cellR - cellL) * sx,
            (cellB - cellT) * sy
          );
        }
      }

      // のりしろ（重なり帯）を繊細に可視化
      if (showOverlap && (plan.overlapXPt > 0.5 || plan.overlapYPt > 0.5)) {
        ctx.fillStyle = 'rgba(59, 130, 246, 0.16)';
        for (let c = 1; c < plan.cols; c++) {
          const ovX = ox + c * plan.stepX * sx;
          const ovW = plan.overlapXPt * sx;
          ctx.fillRect(ovX, oy, ovW, innerCanvasH);
        }
        for (let r = 1; r < plan.rows; r++) {
          const ovY = oy + r * plan.stepY * sy;
          const ovH = plan.overlapYPt * sy;
          ctx.fillRect(ox, ovY, innerCanvasW, ovH);
        }
      }

      // 各用紙の境界線を描画
      const baseLineW = Math.max(1.2, Math.min(2.6, Math.round(Math.min(cw, ch) / 480)));

      // のりしろ端の細い破線
      if (showOverlap && (plan.overlapXPt > 0.5 || plan.overlapYPt > 0.5)) {
        ctx.save();
        ctx.strokeStyle = 'rgba(37, 99, 235, 0.58)';
        ctx.lineWidth = Math.max(1, baseLineW * 0.78);
        ctx.setLineDash([Math.max(4, baseLineW * 3), Math.max(3, baseLineW * 2.2)]);
        for (let c = 1; c < plan.cols; c++) {
          const x1 = ox + c * plan.stepX * sx;
          const x2 = x1 + plan.overlapXPt * sx;
          ctx.beginPath();
          ctx.moveTo(x1, oy);
          ctx.lineTo(x1, oy + innerCanvasH);
          ctx.moveTo(x2, oy);
          ctx.lineTo(x2, oy + innerCanvasH);
          ctx.stroke();
        }
        for (let r = 1; r < plan.rows; r++) {
          const y1 = oy + r * plan.stepY * sy;
          const y2 = y1 + plan.overlapYPt * sy;
          ctx.beginPath();
          ctx.moveTo(ox, y1);
          ctx.lineTo(ox + innerCanvasW, y1);
          ctx.moveTo(ox, y2);
          ctx.lineTo(ox + innerCanvasW, y2);
          ctx.stroke();
        }
        ctx.restore();
      }

      // タイル中央分割線（白縁＋くっきりした実線）
      const drawSeamCenterLine = (x1, y1, x2, y2) => {
        ctx.save();
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.75)';
        ctx.lineWidth = baseLineW + 1.5;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();

        ctx.strokeStyle = 'rgba(24, 24, 27, 0.72)';
        ctx.lineWidth = baseLineW;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
        ctx.restore();
      };

      for (let c = 1; c < plan.cols; c++) {
        const cx = ox + (c * plan.stepX + plan.overlapXPt * 0.5) * sx;
        drawSeamCenterLine(cx, oy, cx, oy + innerCanvasH);
      }
      for (let r = 1; r < plan.rows; r++) {
        const cy = oy + (r * plan.stepY + plan.overlapYPt * 0.5) * sy;
        drawSeamCenterLine(ox, cy, ox + innerCanvasW, cy);
      }

      // 選択中またはホバー中のタイルを実用紙サイズでハイライト
      for (let i = 0; i < plan.tiles.length; i++) {
        const t = plan.tiles[i];
        const isHov = hoveredTile === t.index;
        const isExplicitSel = hasSubset && selectedSet.has(t.index);
        if (!isHov && !isExplicitSel) continue;

        const rx = ox + t.x * sx;
        const ry = oy + t.y * sy;
        const rw = t.w * sx;
        const rh = t.h * sy;

        ctx.save();
        ctx.strokeStyle = isHov ? '#38bdf8' : '#2563eb';
        ctx.lineWidth = Math.max(2.5, baseLineW * 1.9);
        ctx.strokeRect(rx + 1, ry + 1, rw - 2, rh - 2);
        ctx.restore();
      }
    }

    ctx.restore();

    return {
      canvasWidth: cw,
      canvasHeight: ch,
      ox,
      oy,
      innerCanvasW,
      innerCanvasH,
      sx,
      sy,
    };
  }

  /**
   * プレビューキャンバス内座標 (px) から該当タイル番号 (1..N) を返す。範囲外は 0。
   */
  function hitTestTile(plan, renderMeta, canvasX, canvasY) {
    if (!plan || !renderMeta) return 0;
    const fx = (canvasX - renderMeta.ox) / renderMeta.sx;
    const fy = (canvasY - renderMeta.oy) / renderMeta.sy;
    if (fx < 0 || fy < 0 || fx > plan.fullW || fy > plan.fullH) return 0;

    for (let i = 0; i < plan.tiles.length; i++) {
      const t = plan.tiles[i];
      const cellL = t.col === 0 ? 0 : t.x + plan.overlapXPt * 0.5;
      const cellR = t.col === plan.cols - 1 ? plan.fullW : t.x + t.w - plan.overlapXPt * 0.5;
      const cellT = t.row === 0 ? 0 : t.y + plan.overlapYPt * 0.5;
      const cellB = t.row === plan.rows - 1 ? plan.fullH : t.y + t.h - plan.overlapYPt * 0.5;
      if (fx >= cellL && fx <= cellR && fy >= cellT && fy <= cellB) {
        return t.index;
      }
    }
    return 0;
  }

  /**
   * 動作確認用のサンプルポスター（縦横比 5:8、709×1134pt相当）をブラウザ内で生成する。
   * ajijo.py の 5:8 ポスターと同じ比率で、分割結果・のりしろ・文字の鮮明さを即座に試せる。
   */
  function createSamplePosterCanvas() {
    const w = 1500;
    const h = 2400; // 5:8 比率
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d', { alpha: false });

    // 夜空の深いグラデーション
    const bg = ctx.createLinearGradient(0, 0, 0, h);
    bg.addColorStop(0, '#0b1120');
    bg.addColorStop(0.45, '#172554');
    bg.addColorStop(0.78, '#1e3a5f');
    bg.addColorStop(1, '#0f172a');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    // 淡い月の光彩
    const glow = ctx.createRadialGradient(w * 0.72, h * 0.24, 60, w * 0.72, h * 0.24, 340);
    glow.addColorStop(0, 'rgba(254, 249, 195, 0.5)');
    glow.addColorStop(0.45, 'rgba(254, 249, 195, 0.14)');
    glow.addColorStop(1, 'rgba(254, 249, 195, 0)');
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(w * 0.72, h * 0.24, 340, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#fef9c3';
    ctx.beginPath();
    ctx.arc(w * 0.72, h * 0.24, 118, 0, Math.PI * 2);
    ctx.fill();

    // 星空（決定論的）
    let seed = 109;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };
    for (let i = 0; i < 180; i++) {
      const sx = rand() * w;
      const sy = rand() * h * 0.72;
      const r = 1.8 + rand() * 3.8;
      ctx.fillStyle = `rgba(255, 255, 255, ${0.3 + rand() * 0.7})`;
      ctx.beginPath();
      ctx.arc(sx, sy, r, 0, Math.PI * 2);
      ctx.fill();
    }

    // 装飾的な外枠フレーム
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.26)';
    ctx.lineWidth = 6;
    ctx.strokeRect(72, 72, w - 144, h - 144);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
    ctx.lineWidth = 2;
    ctx.strokeRect(94, 94, w - 188, h - 188);

    // 遠景の山並みと水面
    ctx.fillStyle = '#1e293b';
    ctx.beginPath();
    ctx.moveTo(0, h * 0.76);
    ctx.quadraticCurveTo(w * 0.26, h * 0.68, w * 0.56, h * 0.73);
    ctx.quadraticCurveTo(w * 0.82, h * 0.77, w, h * 0.70);
    ctx.lineTo(w, h);
    ctx.lineTo(0, h);
    ctx.closePath();
    ctx.fill();

    // 水面の反射ライン
    ctx.fillStyle = '#09111f';
    ctx.fillRect(0, h * 0.79, w, h * 0.21);
    for (let i = 0; i < 14; i++) {
      const y = h * 0.81 + i * 26;
      const rw = 280 - i * 14;
      ctx.fillStyle = `rgba(254, 249, 195, ${Math.max(0.04, 0.22 - i * 0.013)})`;
      ctx.fillRect(w * 0.72 - rw / 2, y, rw, 6);
    }

    // 中央の幾何学エンブレム＋白鷺モチーフ
    const cx = w * 0.5;
    const cy = h * 0.50;
    ctx.save();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.arc(cx, cy, 260, 0, Math.PI * 2);
    ctx.stroke();

    // 白鷺アイコン（24×24 SVG 座標を拡大描画）
    ctx.translate(cx - 190, cy - 190);
    ctx.scale(380 / 24, 380 / 24);
    ctx.strokeStyle = '#f8fafc';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 1.36;
    const drawPath = (d, lw, alpha) => {
      ctx.save();
      if (lw) ctx.lineWidth = lw;
      if (alpha != null) ctx.globalAlpha = alpha;
      ctx.stroke(new Path2D(d));
      ctx.restore();
    };
    drawPath('M12.3 2.1 C13.7 1.3 15.3 1.5 16.5 2.4');
    drawPath('M16.5 2.4 L21.2 4.1', 1.18);
    drawPath('M16.1 2.8 C14.3 3.4 13.3 5.0 13.7 6.9 C14.1 8.1 15.3 8.9 14.4 10.6 C13.5 12.2 11.2 13.3 8.2 14.2 C6.6 14.7 5.1 15.1 3.8 15.7');
    drawPath('M3.8 15.7 C5.7 12.6 9.0 9.8 13.5 8.4');
    drawPath('M11.1 13.2 L11.1 21.1');
    drawPath('M9.3 13.9 L7.7 16.9 L10.1 18.6');
    drawPath('M5.7 21.1 L16.5 21.1', 1.26);
    drawPath('M8.4 22.8 L13.8 22.8', 1.06, 0.65);
    ctx.restore();

    // タイポグラフィ（分割継ぎ目が見やすい位置に配置）
    ctx.textAlign = 'center';
    ctx.fillStyle = '#e2e8f0';
    ctx.font = '600 44px "Inter", "Noto Sans JP", sans-serif';
    ctx.fillText('SAMPLE POSTER  5 : 8', cx, h * 0.14);

    ctx.fillStyle = '#ffffff';
    ctx.font = '700 124px "Noto Sans JP", "Inter", sans-serif';
    ctx.fillText('白鷺の夜', cx, h * 0.25);

    ctx.fillStyle = '#cbd5e1';
    ctx.font = '500 50px "Inter", "Noto Sans JP", sans-serif';
    ctx.fillText('50 cm × 80 cm  Poster Sample', cx, h * 0.87);

    ctx.fillStyle = '#94a3b8';
    ctx.font = '400 36px "Inter", "Noto Sans JP", sans-serif';
    ctx.fillText('分割印刷  /  A4 × 8 (2 × 4)', cx, h * 0.915);

    return {
      canvas: c,
      width: w,
      height: h,
      // ajijo.py の元ポスター相当の物理サイズ (709×1134pt, 5:8)
      ptWidth: 709,
      ptHeight: 1134.4,
    };
  }

  global.SplitEngine = {
    PT_PER_MM,
    PT_PER_CM,
    PAPER_SIZES_MM,
    mmToPt,
    ptToMm,
    cmToPt,
    ptToCm,
    round1,
    round2,
    getTileLabel,
    isGeneratedOutputFile,
    solveSheetGrid,
    computeSplitPlan,
    renderSplitPreviewToCanvas,
    hitTestTile,
    createSamplePosterCanvas,
  };
})(window);
