/**
 * 臨床影像即時畫筆標註引擎（EKG / CXR / CT / MRI / 臨床照片）
 * - 使用標準化相對座標 (0..1)，確保投影機大螢幕與考生手機畫面筆跡位置 100% 精準對齊
 * - 支援滑鼠、觸控螢幕、Apple Pencil (Pointer Events)
 * - 支援 4 種臨床教學筆具：自由畫筆 (pen)、箭頭指標 (arrow)、圈選標記 (circle)、螢光標記 (highlighter)
 * - 同時提供「可繪製模式（老師／出題老師）」與「唯讀同步疊加模式（考生端）」
 */

export const ANNOTATION_COLORS = [
  { value: "#ef4444", label: "紅筆（泛用高對比）" },
  { value: "#facc15", label: "黃筆（CXR/CT/MRI 深底最清晰）" },
  { value: "#22d3ee", label: "青藍（EKG 格線清晰）" },
  { value: "#4ade80", label: "亮綠（標註正常結構）" }
];

export const ANNOTATION_TOOLS = [
  { value: "pen", label: "✏️ 畫筆" },
  { value: "arrow", label: "➔ 箭頭" },
  { value: "circle", label: "⭕ 圈選" },
  { value: "highlighter", label: "🖍️ 螢光筆" }
];

export const ANNOTATION_WIDTHS = [
  { value: 0.0035, label: "細" },
  { value: 0.006, label: "中" },
  { value: 0.011, label: "粗" }
];

/**
 * 產生唯一的影像標註鍵值
 */
export function makeAnnotationKey(questionId, mediaId) {
  return `${String(questionId || "").trim()}__${String(mediaId || "").trim()}`;
}

/**
 * 將座標點四捨五入至小數點後 4 位，壓縮 Firestore 傳輸體積
 */
function roundCoord(v) {
  const clamped = Math.max(0, Math.min(1, Number(v) || 0));
  return Math.round(clamped * 10000) / 10000;
}

/**
 * 簡化單一筆劃的座標點，避免高速觸控產生過多冗餘點（保留曲線流暢度）
 */
export function simplifyPoints(points = [], minDist = 0.004, maxPoints = 220) {
  if (!Array.isArray(points) || points.length <= 2) return points;
  const kept = [points[0]];
  for (let i = 1; i < points.length - 1; i++) {
    const prev = kept[kept.length - 1];
    const curr = points[i];
    const dx = curr[0] - prev[0];
    const dy = curr[1] - prev[1];
    if (dx * dx + dy * dy >= minDist * minDist) {
      kept.push(curr);
    }
  }
  kept.push(points[points.length - 1]);
  if (kept.length <= maxPoints) return kept;
  // 等距抽樣上限保護
  const step = (kept.length - 1) / (maxPoints - 1);
  const sampled = [];
  for (let i = 0; i < maxPoints; i++) {
    sampled.push(kept[Math.min(kept.length - 1, Math.round(i * step))]);
  }
  return sampled;
}

/**
 * 清理並驗證單一影像的筆劃陣列（供存進 Firestore 前使用，上限 80 筆劃）
 */
export function sanitizeStrokeList(strokes = []) {
  if (!Array.isArray(strokes)) return [];
  return strokes
    .filter((s) => s && Array.isArray(s.points) && s.points.length >= 2)
    .slice(-80)
    .map((s) => ({
      id: String(s.id || `s_${Date.now()}`).slice(0, 40),
      tool: ["pen", "arrow", "circle", "highlighter"].includes(s.tool) ? s.tool : "pen",
      color: typeof s.color === "string" && /^#[0-9a-fA-F]{6}$/.test(s.color) ? s.color : "#ef4444",
      width: Math.max(0.002, Math.min(0.03, Number(s.width) || 0.006)),
      points: simplifyPoints(
        s.points.map((pt) => [roundCoord(pt[0]), roundCoord(pt[1])]),
        0.0035,
        200
      )
    }));
}

/**
 * 在指定 Canvas 2D Context 上繪製單一筆劃
 */
export function drawSingleStroke(ctx, stroke, width, height) {
  if (!stroke || !Array.isArray(stroke.points) || stroke.points.length < 2) return;
  const pts = stroke.points;
  const lineW = Math.max(2, (Number(stroke.width) || 0.006) * Math.max(width, height));

  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.strokeStyle = stroke.color || "#ef4444";
  ctx.fillStyle = stroke.color || "#ef4444";

  if (stroke.tool === "highlighter") {
    ctx.globalAlpha = 0.36;
    ctx.lineWidth = lineW * 2.8;
    ctx.beginPath();
    ctx.moveTo(pts[0][0] * width, pts[0][1] * height);
    for (let i = 1; i < pts.length; i++) {
      ctx.lineTo(pts[i][0] * width, pts[i][1] * height);
    }
    ctx.stroke();
  } else if (stroke.tool === "arrow") {
    const startX = pts[0][0] * width;
    const startY = pts[0][1] * height;
    const endX = pts[pts.length - 1][0] * width;
    const endY = pts[pts.length - 1][1] * height;
    const angle = Math.atan2(endY - startY, endX - startX);
    const headLen = Math.max(14, lineW * 4.2);

    ctx.lineWidth = lineW;
    // 外框微陰影讓紅/黃箭頭在任何底色都清楚
    ctx.shadowColor = "rgba(0, 0, 0, 0.45)";
    ctx.shadowBlur = 3;

    ctx.beginPath();
    ctx.moveTo(startX, startY);
    ctx.lineTo(endX, endY);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(endX, endY);
    ctx.lineTo(endX - headLen * Math.cos(angle - Math.PI / 6), endY - headLen * Math.sin(angle - Math.PI / 6));
    ctx.lineTo(endX - headLen * Math.cos(angle + Math.PI / 6), endY - headLen * Math.sin(angle + Math.PI / 6));
    ctx.closePath();
    ctx.fill();
  } else if (stroke.tool === "circle") {
    const x1 = pts[0][0] * width;
    const y1 = pts[0][1] * height;
    const x2 = pts[pts.length - 1][0] * width;
    const y2 = pts[pts.length - 1][1] * height;
    const cx = (x1 + x2) / 2;
    const cy = (y1 + y2) / 2;
    const rx = Math.abs(x2 - x1) / 2;
    const ry = Math.abs(y2 - y1) / 2;

    ctx.lineWidth = lineW;
    ctx.shadowColor = "rgba(0, 0, 0, 0.45)";
    ctx.shadowBlur = 3;
    ctx.beginPath();
    ctx.ellipse(cx, cy, Math.max(2, rx), Math.max(2, ry), 0, 0, Math.PI * 2);
    ctx.stroke();
  } else {
    // 自由畫筆 (pen)
    ctx.lineWidth = lineW;
    ctx.shadowColor = "rgba(0, 0, 0, 0.35)";
    ctx.shadowBlur = 2;
    ctx.beginPath();
    ctx.moveTo(pts[0][0] * width, pts[0][1] * height);
    for (let i = 1; i < pts.length; i++) {
      ctx.lineTo(pts[i][0] * width, pts[i][1] * height);
    }
    ctx.stroke();
  }

  ctx.restore();
}

/**
 * 重繪整張 Canvas 的所有筆劃
 */
export function renderStrokesToCanvas(canvas, strokes = [], draftStroke = null) {
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const cssW = Math.max(1, Math.round(rect.width));
  const cssH = Math.max(1, Math.round(rect.height));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const targetW = Math.round(cssW * dpr);
  const targetH = Math.round(cssH * dpr);

  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, targetW, targetH);

  for (const s of strokes || []) {
    drawSingleStroke(ctx, s, targetW, targetH);
  }
  if (draftStroke) {
    drawSingleStroke(ctx, draftStroke, targetW, targetH);
  }
}

/**
 * 將互動式畫筆綁定到指定 <canvas> 上（供老師／出題老師在影像上即時標註）
 * @param {HTMLCanvasElement} canvas
 * @param {Object} opts
 * @param {() => Array} opts.getStrokes 取得目前此圖筆劃陣列
 * @param {() => { enabled: boolean, tool: string, color: string, width: number }} opts.getBrush 取得目前畫筆設定
 * @param {(nextStrokes: Array, isFinal: boolean) => void} opts.onChange 筆劃更新回呼（含節流同步）
 */
export function attachInteractiveAnnotator(canvas, { getStrokes, getBrush, onChange }) {
  if (!canvas) return () => {};

  let isDrawing = false;
  let activePointerId = null;
  let currentStroke = null;
  let lastSyncMs = 0;

  const getNormalizedPoint = (e) => {
    const rect = canvas.getBoundingClientRect();
    const x = (e.clientX - rect.left) / Math.max(1, rect.width);
    const y = (e.clientY - rect.top) / Math.max(1, rect.height);
    return [roundCoord(x), roundCoord(y)];
  };

  const handlePointerDown = (e) => {
    const brush = getBrush();
    if (!brush?.enabled) return;
    if (e.button !== undefined && e.button !== 0 && e.pointerType === "mouse") return;
    e.preventDefault();
    e.stopPropagation();

    isDrawing = true;
    activePointerId = e.pointerId;
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }

    const pt = getNormalizedPoint(e);
    currentStroke = {
      id: `s_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      tool: brush.tool || "pen",
      color: brush.color || "#ef4444",
      width: Number(brush.width) || 0.006,
      points: [pt, pt]
    };
    renderStrokesToCanvas(canvas, getStrokes(), currentStroke);
  };

  const handlePointerMove = (e) => {
    if (!isDrawing || e.pointerId !== activePointerId || !currentStroke) return;
    e.preventDefault();
    const pt = getNormalizedPoint(e);

    if (currentStroke.tool === "arrow" || currentStroke.tool === "circle") {
      currentStroke.points = [currentStroke.points[0], pt];
    } else {
      const prev = currentStroke.points[currentStroke.points.length - 1];
      const dx = pt[0] - prev[0];
      const dy = pt[1] - prev[1];
      if (dx * dx + dy * dy >= 0.000009) {
        currentStroke.points.push(pt);
      }
    }

    renderStrokesToCanvas(canvas, getStrokes(), currentStroke);

    // 每 220ms 節流推播一次「正在畫」的筆劃，讓考生手機幾乎即時看到老師筆跡！
    const now = Date.now();
    if (now - lastSyncMs >= 220) {
      lastSyncMs = now;
      const previewList = sanitizeStrokeList([...getStrokes(), currentStroke]);
      onChange(previewList, false);
    }
  };

  const finishStroke = (e) => {
    if (!isDrawing || (e && e.pointerId !== activePointerId)) return;
    isDrawing = false;
    activePointerId = null;
    const finished = currentStroke;
    currentStroke = null;

    if (finished && finished.points.length >= 2) {
      const nextList = sanitizeStrokeList([...getStrokes(), finished]);
      renderStrokesToCanvas(canvas, nextList, null);
      onChange(nextList, true);
    } else {
      renderStrokesToCanvas(canvas, getStrokes(), null);
    }
  };

  canvas.addEventListener("pointerdown", handlePointerDown);
  canvas.addEventListener("pointermove", handlePointerMove);
  canvas.addEventListener("pointerup", finishStroke);
  canvas.addEventListener("pointercancel", finishStroke);

  return () => {
    canvas.removeEventListener("pointerdown", handlePointerDown);
    canvas.removeEventListener("pointermove", handlePointerMove);
    canvas.removeEventListener("pointerup", finishStroke);
    canvas.removeEventListener("pointercancel", finishStroke);
  };
}
