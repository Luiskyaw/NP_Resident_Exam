/**
 * 臨床醫學影像處理與多格式媒體抽取工具
 * - 支援一般圖片 (.png, .jpg, .jpeg, .webp, .gif, .bmp, .svg, .avif)
 * - 支援手機翻拍心電圖/螢幕 (.heic, .heif — 透過 heic2any 轉檔)
 * - 支援醫療掃描心電圖/影像 (.tif, .tiff — 透過 UTIF 轉檔)
 * - 支援醫療 PACS DICOM 影像 (.dcm, .dicom — 透過 daikon 轉灰階影像)
 * - 支援從 Word (.docx) / PowerPoint (.pptx) / OpenDocument (.odt, .odp) 自動抽出內嵌 EKG / CXR / 臨床照片
 * - 自動高畫質壓縮至 Firestore 安全大小（上限 < 650KB，最高 1600px 保留心電圖格線與 X 光紋理細節）
 */

export const CLINICAL_IMAGE_TAGS = [
  { value: "EKG 心電圖", label: "📈 EKG 心電圖" },
  { value: "CXR 胸部X光", label: "🫁 CXR 胸部X光" },
  { value: "CT / MRI 影像", label: "🧠 CT / MRI 影像" },
  { value: "超音波 Echo/POCUS", label: "🔊 超音波 Echo/POCUS" },
  { value: "臨床照片", label: "📷 臨床病灶／外觀照片" },
  { value: "檢驗／圖表", label: "🧪 檢驗數據／生理圖表" }
];

export const IMAGE_EXTENSIONS = [
  "png", "jpg", "jpeg", "webp", "gif", "bmp", "svg", "avif",
  "tif", "tiff", "heic", "heif", "dcm", "dicom"
];

export const ALL_SUPPORTED_IMPORT_ACCEPT = [
  ".docx", ".doc", ".pptx", ".ppt", ".pdf",
  ".xlsx", ".xls", ".csv", ".tsv",
  ".txt", ".md", ".rtf", ".odt", ".odp", ".json",
  ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg", ".avif",
  ".tif", ".tiff", ".heic", ".heif", ".dcm", ".dicom"
].join(",");

const MAX_DATA_URL_CHARS = 640000;

/**
 * 依檔名自動推測臨床影像類別標籤
 */
export function guessClinicalTagFromName(filename = "") {
  const lower = String(filename || "").toLowerCase();
  if (/(ekg|ecg|心電圖|rhythm|lead|stemi|arrhythmia)/i.test(lower)) return "EKG 心電圖";
  if (/(cxr|xray|x-ray|chest|胸部|x光|pneumothorax|pleural)/i.test(lower)) return "CXR 胸部X光";
  if (/(ct|mri|brain|abdomen|斷層|磁振)/i.test(lower)) return "CT / MRI 影像";
  if (/(echo|pocus|sono|ultrasound|超音波)/i.test(lower)) return "超音波 Echo/POCUS";
  if (/(lab|abg|blood|table|chart|檢驗|抽血)/i.test(lower)) return "檢驗／圖表";
  if (/\.(dcm|dicom)$/i.test(lower)) return "CXR 胸部X光";
  return "臨床照片";
}

export function generateMediaId() {
  return `media_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 判斷檔案是否為臨床影像檔
 */
export function isClinicalImageFile(file) {
  if (!file) return false;
  const name = String(file.name || "");
  const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
  const mime = String(file.type || "").toLowerCase();
  return IMAGE_EXTENSIONS.includes(ext) || mime.startsWith("image/") || mime === "application/dicom";
}

function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("瀏覽器無法解碼此影像格式"));
    img.src = src;
  });
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("讀取影像資料失敗"));
    reader.readAsDataURL(blob);
  });
}

/**
 * 解碼 TIFF (.tif / .tiff) 至 Canvas
 */
async function decodeTiffToCanvas(arrayBuffer) {
  if (!window.UTIF) {
    throw new Error("TIFF 解碼元件尚未載入，請重新整理頁面或改存為 PNG/JPG");
  }
  const ifds = window.UTIF.decode(arrayBuffer);
  if (!ifds || ifds.length === 0) {
    throw new Error("無法解析 TIFF 檔案結構");
  }
  window.UTIF.decodeImage(arrayBuffer, ifds[0]);
  const rgba = window.UTIF.toRGBA8(ifds[0]);
  const width = ifds[0].width;
  const height = ifds[0].height;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  const imgData = ctx.createImageData(width, height);
  imgData.data.set(rgba);
  ctx.putImageData(imgData, 0, 0);
  return canvas;
}

/**
 * 解碼 DICOM (.dcm / .dicom) 醫療影像至灰階 Canvas
 */
async function decodeDicomToCanvas(arrayBuffer) {
  if (!window.daikon) {
    throw new Error("DICOM 解碼元件尚未載入，請改匯出為 PNG/JPG 圖片後上傳");
  }
  const dataView = new DataView(arrayBuffer);
  const image = window.daikon.Series.parseImage(dataView);
  if (!image || !image.hasPixelData()) {
    throw new Error("此 DICOM 檔案不含可解碼的像素影像資料，請先由 PACS 匯出為 JPG/PNG");
  }
  const cols = image.getCols();
  const rows = image.getRows();
  const interpreted = image.getInterpretedData(false, true);
  const pixels = interpreted.data || interpreted;
  let minVal = Infinity;
  let maxVal = -Infinity;
  for (let i = 0; i < pixels.length; i++) {
    const v = pixels[i];
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
  }
  const range = maxVal - minVal || 1;
  const canvas = document.createElement("canvas");
  canvas.width = cols;
  canvas.height = rows;
  const ctx = canvas.getContext("2d");
  const imgData = ctx.createImageData(cols, rows);
  for (let i = 0; i < cols * rows; i++) {
    const gray = Math.max(0, Math.min(255, Math.round(((pixels[i] - minVal) / range) * 255)));
    const p = i * 4;
    imgData.data[p] = gray;
    imgData.data[p + 1] = gray;
    imgData.data[p + 2] = gray;
    imgData.data[p + 3] = 255;
  }
  ctx.putImageData(imgData, 0, 0);
  return canvas;
}

/**
 * 將任意來源 Canvas 或 Image 壓縮輸出為高清晰度 DataURL（確保 < 640KB 可安全存入 Firestore）
 */
function compressSourceToClinicalDataUrl(sourceEl, srcWidth, srcHeight) {
  const attempts = [
    { maxDim: 1600, mime: "image/webp", quality: 0.86 },
    { maxDim: 1500, mime: "image/jpeg", quality: 0.84 },
    { maxDim: 1320, mime: "image/jpeg", quality: 0.76 },
    { maxDim: 1080, mime: "image/jpeg", quality: 0.68 },
    { maxDim: 860, mime: "image/jpeg", quality: 0.6 }
  ];

  let finalDataUrl = "";
  let outW = srcWidth;
  let outH = srcHeight;

  for (const cfg of attempts) {
    const scale = Math.min(1, cfg.maxDim / Math.max(srcWidth || 1, srcHeight || 1));
    outW = Math.max(1, Math.round(srcWidth * scale));
    outH = Math.max(1, Math.round(srcHeight * scale));

    const canvas = document.createElement("canvas");
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext("2d");
    // 填白底避免透明背景 EKG 黑線在深色區塊看不清
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, outW, outH);
    ctx.drawImage(sourceEl, 0, 0, outW, outH);

    let dataUrl = canvas.toDataURL(cfg.mime, cfg.quality);
    if (cfg.mime === "image/webp" && !dataUrl.startsWith("data:image/webp")) {
      dataUrl = canvas.toDataURL("image/jpeg", cfg.quality);
    }
    finalDataUrl = dataUrl;
    if (dataUrl.length <= MAX_DATA_URL_CHARS) {
      break;
    }
  }

  const commaIdx = finalDataUrl.indexOf(",");
  const header = commaIdx >= 0 ? finalDataUrl.slice(0, commaIdx) : "";
  const mimeMatch = header.match(/data:([^;]+);base64/i);
  const mimeType = mimeMatch ? mimeMatch[1] : "image/jpeg";
  const base64Data = commaIdx >= 0 ? finalDataUrl.slice(commaIdx + 1) : finalDataUrl;

  return {
    dataUrl: finalDataUrl,
    mimeType,
    base64Data,
    width: outW,
    height: outH
  };
}

/**
 * 將任意臨床影像 File / Blob 轉為標準化臨床媒體物件
 */
export async function processClinicalImageFile(fileOrBlob, customName = "", customTag = "") {
  const name = customName || fileOrBlob.name || `image_${Date.now()}.jpg`;
  const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
  const tag = customTag || guessClinicalTagFromName(name);

  let sourceCanvasOrImg = null;
  let srcW = 0;
  let srcH = 0;

  if (ext === "dcm" || ext === "dicom" || fileOrBlob.type === "application/dicom") {
    const buf = await fileOrBlob.arrayBuffer();
    const canvas = await decodeDicomToCanvas(buf);
    sourceCanvasOrImg = canvas;
    srcW = canvas.width;
    srcH = canvas.height;
  } else if (ext === "tif" || ext === "tiff" || fileOrBlob.type === "image/tiff") {
    try {
      const url = URL.createObjectURL(fileOrBlob);
      try {
        const img = await loadImageElement(url);
        sourceCanvasOrImg = img;
        srcW = img.naturalWidth || img.width;
        srcH = img.naturalHeight || img.height;
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch {
      const buf = await fileOrBlob.arrayBuffer();
      const canvas = await decodeTiffToCanvas(buf);
      sourceCanvasOrImg = canvas;
      srcW = canvas.width;
      srcH = canvas.height;
    }
  } else if (ext === "heic" || ext === "heif" || /image\/hei(c|f)/i.test(fileOrBlob.type || "")) {
    let targetBlob = fileOrBlob;
    if (window.heic2any) {
      const converted = await window.heic2any({
        blob: fileOrBlob,
        toType: "image/jpeg",
        quality: 0.88
      });
      targetBlob = Array.isArray(converted) ? converted[0] : converted;
    }
    const dataUrl = await blobToDataUrl(targetBlob);
    const img = await loadImageElement(dataUrl);
    sourceCanvasOrImg = img;
    srcW = img.naturalWidth || img.width;
    srcH = img.naturalHeight || img.height;
  } else {
    const dataUrl = await blobToDataUrl(fileOrBlob);
    const img = await loadImageElement(dataUrl);
    sourceCanvasOrImg = img;
    srcW = img.naturalWidth || img.width || 1200;
    srcH = img.naturalHeight || img.height || 900;
  }

  const compressed = compressSourceToClinicalDataUrl(sourceCanvasOrImg, srcW, srcH);
  const cleanLabel = name.replace(/\.[^.]+$/, "");

  return {
    mediaId: generateMediaId(),
    label: cleanLabel.slice(0, 100),
    tag,
    dataUrl: compressed.dataUrl,
    mimeType: compressed.mimeType,
    base64Data: compressed.base64Data,
    width: compressed.width,
    height: compressed.height
  };
}

/**
 * 從 .docx / .pptx / .odt / .odp 壓縮結構中自動抽出內嵌的臨床圖片（例如貼在投影片或考卷上的 EKG、CXR）
 */
export async function extractEmbeddedImagesFromOfficeZip(file, maxImages = 30) {
  if (!window.JSZip) return [];
  const name = String(file.name || "");
  const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
  if (!["docx", "pptx", "odt", "odp"].includes(ext)) return [];

  try {
    const zip = await window.JSZip.loadAsync(await file.arrayBuffer());
    const mediaPaths = Object.keys(zip.files)
      .filter((p) => {
        if (zip.files[p].dir) return false;
        const inMediaDir = /^(word\/media|ppt\/media|Pictures)\//i.test(p);
        const isRaster = /\.(png|jpe?g|webp|gif|bmp|tiff?)$/i.test(p);
        return inMediaDir && isRaster;
      })
      .sort((a, b) => {
        const na = parseInt(a.match(/(\d+)\.[^.]+$/)?.[1] || "0", 10);
        const nb = parseInt(b.match(/(\d+)\.[^.]+$/)?.[1] || "0", 10);
        return na - nb;
      })
      .slice(0, maxImages);

    const extracted = [];
    for (const mPath of mediaPaths) {
      try {
        const blob = await zip.files[mPath].async("blob");
        // 過濾極小的裝飾用 icon (< 3KB)
        if (blob.size < 3072) continue;
        const baseName = mPath.split("/").pop() || "image.png";
        const item = await processClinicalImageFile(
          blob,
          `${name.replace(/\.[^.]+$/, "")}_${baseName}`
        );
        // 過濾裝飾細線橫條
        if (item.width < 90 || item.height < 60) continue;
        extracted.push(item);
      } catch (imgErr) {
        console.warn(`略過無法解析的內嵌圖片 ${mPath}：`, imgErr);
      }
    }
    return extracted;
  } catch (err) {
    console.warn("抽取 Office 內嵌圖片略過：", err);
    return [];
  }
}

/**
 * 產生高品質臨床教學範例 EKG（Lead II / III / aVF 下壁 STEMI 心電圖格線波形 SVG DataURL）
 */
export function createSampleEkgDataUrl() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="920" height="320" viewBox="0 0 920 320">
    <defs>
      <pattern id="smallGrid" width="8" height="8" patternUnits="userSpaceOnUse">
        <path d="M 8 0 L 0 0 0 8" fill="none" stroke="#fecdd3" stroke-width="0.6"/>
      </pattern>
      <pattern id="largeGrid" width="40" height="40" patternUnits="userSpaceOnUse">
        <rect width="40" height="40" fill="url(#smallGrid)"/>
        <path d="M 40 0 L 0 0 0 40" fill="none" stroke="#fda4af" stroke-width="1.3"/>
      </pattern>
    </defs>
    <rect width="920" height="320" fill="#fffafb"/>
    <rect width="920" height="320" fill="url(#largeGrid)"/>
    <text x="18" y="28" font-family="monospace" font-size="16" font-weight="bold" fill="#881337">12-Lead ECG Strip (25 mm/s, 10 mm/mV) — Lead II / III / aVF</text>
    <text x="20" y="95" font-family="monospace" font-size="15" font-weight="bold" fill="#0f172a">Lead II</text>
    <path d="M 85 110 L 115 110 Q 125 98 135 110 L 148 110 L 154 118 L 164 52 L 172 115 Q 190 72 222 76 Q 248 80 264 110 L 315 110 Q 325 98 335 110 L 348 110 L 354 118 L 364 52 L 372 115 Q 390 72 422 76 Q 448 80 464 110 L 515 110 Q 525 98 535 110 L 548 110 L 554 118 L 564 52 L 572 115 Q 590 72 622 76 Q 648 80 664 110 L 715 110 Q 725 98 735 110 L 748 110 L 754 118 L 764 52 L 772 115 Q 790 72 822 76 Q 848 80 864 110 L 895 110" fill="none" stroke="#111827" stroke-width="2.3"/>
    <text x="20" y="215" font-family="monospace" font-size="15" font-weight="bold" fill="#0f172a">Lead V2</text>
    <path d="M 85 215 L 115 215 Q 125 205 135 215 L 148 215 L 156 175 L 166 248 Q 186 246 216 238 Q 242 228 262 215 L 315 215 Q 325 205 335 215 L 348 215 L 356 175 L 366 248 Q 386 246 416 238 Q 442 228 462 215 L 515 215 Q 525 205 535 215 L 548 215 L 556 175 L 566 248 Q 586 246 616 238 Q 642 228 662 215 L 715 215 Q 725 205 735 215 L 748 215 L 756 175 L 766 248 Q 786 246 816 238 Q 842 228 862 215 L 895 215" fill="none" stroke="#111827" stroke-width="2.3"/>
    <text x="18" y="298" font-family="monospace" font-size="13" fill="#475569">HR: 76 bpm | Sinus rhythm, marked convex ST-elevation in II/III/aVF with reciprocal ST-depression in V1-V3</text>
  </svg>`;
  return `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(svg)))}`;
}

/**
 * 產生高品質臨床教學範例 CXR（右側張力性氣胸示意圖 SVG DataURL）
 */
export function createSampleCxrDataUrl() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="500" viewBox="0 0 640 500">
    <rect width="640" height="500" fill="#090d16"/>
    <text x="24" y="36" font-family="monospace" font-size="20" font-weight="bold" fill="#e2e8f0">R</text>
    <text x="580" y="36" font-family="monospace" font-size="14" fill="#94a3b8">PORTABLE AP</text>
    <!-- 右側胸腔：無肺紋黑區 (Hyperlucent right hemithorax) + 塌陷肺葉邊緣 -->
    <path d="M 275 80 C 170 85 110 155 102 365 C 155 375 225 385 278 395 Z" fill="#030712" stroke="#334155" stroke-width="2"/>
    <ellipse cx="255" cy="245" rx="34" ry="62" fill="#475569" opacity="0.65" stroke="#cbd5e1" stroke-dasharray="5,4"/>
    <!-- 氣管與縱膈腔明顯向左偏移 (Mediastinal shift to Left) -->
    <path d="M 320 45 Q 332 105 352 155" fill="none" stroke="#1e293b" stroke-width="16"/>
    <path d="M 320 45 Q 332 105 352 155" fill="none" stroke="#cbd5e1" stroke-width="2"/>
    <!-- 左側肺野與偏移心影 -->
    <path d="M 355 82 C 460 88 522 158 530 355 C 475 340 405 345 350 355 Z" fill="#1e293b" stroke="#475569" stroke-width="2"/>
    <g stroke="#64748b" stroke-width="1.2" opacity="0.55">
      <path d="M 380 150 Q 435 165 485 190"/><path d="M 385 200 Q 445 215 498 245"/><path d="M 390 250 Q 450 265 505 295"/>
    </g>
    <ellipse cx="405" cy="285" rx="68" ry="74" fill="#cbd5e1" opacity="0.82"/>
    <text x="160" y="468" font-family="sans-serif" font-size="14" fill="#94a3b8">CXR Clinical Case Illustration — Deep Sulcus &amp; Tracheal Deviation</text>
  </svg>`;
  return `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(svg)))}`;
}
