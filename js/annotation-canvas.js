/**
 * 臨床影像即時畫筆標註引擎（EKG / CXR / CT / MRI / 臨床照片）
 * - 使用標準化相對座標 (0..1) 並以一維扁平數字陣列 pts: [x0, y0, x1, y1, ...] 儲存
 *   （完全符合 Cloud Firestore 規範，避免巢狀陣列 [[x,y]] 導致寫入失敗！）
 * - 落筆時鎖定 baseStrokes 快照並以 stroke.id 去重，確保箭頭／圈選拖曳只會產生單一精準圖形
 * - 支援滑鼠、觸控螢幕、Apple Pencil (Pointer Events)
 * - 支援 4 種筆具：自由畫筆 (pen)、箭頭指標 (arrow)、圈選標記 (circle)、螢光標記 (highlighter)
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

function roundCoord(v) {
  const clamped = Math.max(0, Math.min(1, Number(v) || 0));
  return Math.round(clamped * 10000) / 10000;
}

/**
 * 將任意格式（扁平陣列 [x0,y0,x1,y1] 或點陣列 [[x,y]] / [{x,y}]）轉為統一的點對陣列 [[x,y], ...]
 */
export function extractPointPairs(stroke) {
  if (!stroke) return [];
  if (Array.isArray(stroke.pts) && stroke.pts.length >= 4) {
    const pairs = [];
    for (let i = 0; i + 1 < stroke.pts.length; i += 2) {
      pairs.push([roundCoord(stroke.pts[i]), roundCoord(stroke.pts[i + 1])]);
    }
    return pairs;
  }
  if (Array.isArray(stroke.points) && stroke.points.length >= 2) {
    return stroke.points
      .map((pt) => {
        if (Array.isArray(pt) && pt.length >= 2) return [roundCoord(pt[0]), roundCoord(pt[1])];
        if (pt && typeof pt === "object") return [roundCoord(pt.x), roundCoord(pt.y)];
        return null;
      })
      .filter(Boolean);
  }
  return [];
}

/**
 * 將點對陣列 [[x,y], ...] 轉成 Cloud Firestore 支援的一維扁平數字陣列 [x0, y0, x1, y1, ...]
 */
export function flattenPointPairs(pairs = []) {
  const flat = [];
  for (const pt of pairs) {
    if (Array.isArray(pt) && pt.length >= 2) {
      flat.push(roundCoord(pt[0]), roundCoord(pt[1]));
    }
  }
  return flat;
}

/**
 * 簡化單一筆劃的座標點，避免高速觸控產生過多冗餘點
 */
export function simplifyPoints(points = [], minDist = 0.004, maxPoints = 200) {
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
  const step = (kept.length - 1) / (maxPoints - 1);
  const sampled = [];
  for (let i = 0; i < maxPoints; i++) {
    sampled.push(kept[Math.min(kept.length - 1, Math.round(i * step))]);
  }
  return sampled;
}

/**
 * 清理、依 id 去重並轉換為 100% 符合 Firestore 規範（無巢狀陣列）的筆劃陣列
 */
export function sanitizeStrokeList(strokes = []) {
  if (!Array.isArray(strokes)) return [];
  const byId = new Map();
  let seq = 0;

  for (const s of strokes) {
    if (!s) continue;
    const rawPairs = extractPointPairs(s);
    if (rawPairs.length < 2) continue;
    const tool = ["pen", "arrow", "circle", "highlighter"].includes(s.tool) ? s.tool : "pen";
    const finalPairs =
      tool === "arrow" || tool === "circle"
        ? [rawPairs[0], rawPairs[rawPairs.length - 1]]
        : simplifyPoints(rawPairs, 0.0035, 180);

    const id = String(s.id || `s_${Date.now()}_${seq++}`).slice(0, 48);
    byId.set(id, {
      id,
      tool,
      color: typeof s.color === "string" && /^#[0-9a-fA-F]{6}$/.test(s.color) ? s.color : "#ef4444",
      width: Math.max(0.002, Math.min(0.03, Number(s.width) || 0.006)),
      pts: flattenPointPairs(finalPairs)
    });
  }

  return Array.from(byId.values()).slice(-80);
}

/**
 * 在指定 Canvas 2D Context 上繪製單一筆劃
 */
export function drawSingleStroke(ctx, stroke, width, height) {
  const pts = extractPointPairs(stroke);
  if (pts.length < 2) return;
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
    const dist = Math.hypot(endX - startX, endY - startY);
    if (dist < 4) {
      ctx.restore();
      return;
    }
    const angle = Math.atan2(endY - startY, endX - startX);
    const headLen = Math.max(14, Math.min(dist * 0.45, lineW * 4.2));

    ctx.lineWidth = lineW;
    ctx.shadowColor = "rgba(0, 0, 0, 0.45)";
    ctx.shadowBlur = 3;

    ctx.beginPath();
    ctx.moveTo(startX, startY);
    ctx.lineTo(endX - headLen * 0.55 * Math.cos(angle), endY - headLen * 0.55 * Math.sin(angle));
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
    if (rx < 2 && ry < 2) {
      ctx.restore();
      return;
    }

    ctx.lineWidth = lineW;
    ctx.shadowColor = "rgba(0, 0, 0, 0.45)";
    ctx.shadowBlur = 3;
    ctx.beginPath();
    ctx.ellipse(cx, cy, Math.max(2, rx), Math.max(2, ry), 0, 0, Math.PI * 2);
    ctx.stroke();
  } else {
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
  if (rect.width < 2 || rect.height < 2) return;
  const cssW = Math.round(rect.width);
  const cssH = Math.round(rect.height);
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
 * - 落筆時以 baseStrokes 鎖定既有筆劃，拖曳過程中只更新同一筆 currentStroke（絕不重複產生多個箭頭或圓圈）
 */
export function attachInteractiveAnnotator(canvas, { getStrokes, getBrush, onChange }) {
  if (!canvas) return () => {};

  let isDrawing = false;
  let activePointerId = null;
  let baseStrokes = [];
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
    canvas.dataset.isDrawing = "1";
    activePointerId = e.pointerId;
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }

    // 鎖定落筆前的既有筆劃快照，拖曳更新時永遠只附加這 1 筆 currentStroke
    baseStrokes = sanitizeStrokeList(getStrokes() || []);
    const pt = getNormalizedPoint(e);
    currentStroke = {
      id: `s_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      tool: brush.tool || "pen",
      color: brush.color || "#ef4444",
      width: Number(brush.width) || 0.006,
      points: [pt, pt]
    };
    renderStrokesToCanvas(canvas, baseStrokes, currentStroke);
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
      if (dx * dx + dy * dy >= 0.000012) {
        currentStroke.points.push(pt);
      }
    }

    renderStrokesToCanvas(canvas, baseStrokes, currentStroke);

    // 節流推播（自由畫筆／螢光筆每 250ms 同步一次；箭頭與圓圈使用同一 stroke.id 覆蓋更新，絕不重複！）
    const now = Date.now();
    if (now - lastSyncMs >= 250) {
      lastSyncMs = now;
      const previewList = sanitizeStrokeList([...baseStrokes, currentStroke]);
      onChange(previewList, false);
    }
  };

  const finishStroke = (e) => {
    if (!isDrawing || (e && e.pointerId !== activePointerId)) return;
    isDrawing = false;
    delete canvas.dataset.isDrawing;
    activePointerId = null;
    const finished = currentStroke;
    const snapshotBase = baseStrokes;
    currentStroke = null;
    baseStrokes = [];

    if (finished && finished.points.length >= 2) {
      const p0 = finished.points[0];
      const pEnd = finished.points[finished.points.length - 1];
      const movedEnough =
        finished.tool === "pen" || finished.tool === "highlighter"
          ? finished.points.length >= 2
          : Math.hypot(pEnd[0] - p0[0], pEnd[1] - p0[1]) >= 0.008;

      if (movedEnough) {
        const nextList = sanitizeStrokeList([...snapshotBase, finished]);
        renderStrokesToCanvas(canvas, nextList, null);
        onChange(nextList, true);
        return;
      }
    }
    renderStrokesToCanvas(canvas, snapshotBase, null);
  };

  canvas.addEventListener("pointerdown", handlePointerDown);
  canvas.addEventListener("pointermove", handlePointerMove);
  canvas.addEventListener("pointerup", finishStroke);
  canvas.addEventListener("pointercancel", finishStroke);

  return () => {
    delete canvas.dataset.isDrawing;
    canvas.removeEventListener("pointerdown", handlePointerDown);
    canvas.removeEventListener("pointermove", handlePointerMove);
    canvas.removeEventListener("pointerup", finishStroke);
    canvas.removeEventListener("pointercancel", finishStroke);
  };
}
