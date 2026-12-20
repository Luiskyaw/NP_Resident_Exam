/**
 * 多格式臨床教案考卷智慧匯入模組
 * 支援：Word (.docx/.doc/.odt/.rtf)、PowerPoint (.pptx/.ppt/.odp)、PDF (.pdf)、
 *       Excel/試算表 (.xlsx/.xls/.csv/.tsv)、純文字 (.txt/.md)、
 *       臨床醫學影像 (.png/.jpg/.jpeg/.webp/.gif/.bmp/.tif/.tiff/.heic/.heif/.dcm/.dicom)
 * 使用 Gemini Interactions API (v1) + gemini-4-hydrogen 進行結構化抽題、臨床影像配對與詳解生成
 */

import {
  isClinicalImageFile,
  processClinicalImageFile,
  extractEmbeddedImagesFromOfficeZip
} from "./media-utils.js";

export const GEMINI_MODEL = "gemini-4-hydrogen";
export const GEMINI_FALLBACK_MODELS = [
  "gemini-4-hydrogen",
  "gemini-3.5-flash-lite",
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-3.1-flash-lite"
];
const INTERACTIONS_ENDPOINT = "https://generativelanguage.googleapis.com/v1/interactions";

/**
 * 將 File 轉成純 Base64 字串（不含 data:...;base64, 前綴）
 */
function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      const idx = result.indexOf(",");
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(new Error(`無法讀取檔案：${file.name}`));
    reader.readAsDataURL(file);
  });
}

/**
 * 使用 mammoth.js 抽出 .docx 文字
 */
async function extractDocxText(file) {
  if (!window.mammoth) {
    throw new Error("Word 解析元件 (mammoth) 尚未載入");
  }
  const arrayBuffer = await file.arrayBuffer();
  const result = await window.mammoth.extractRawText({ arrayBuffer });
  return result.value || "";
}

/**
 * 使用 SheetJS (XLSX) 抽出 .xlsx / .xls 試算表題庫文字
 */
async function extractSpreadsheetText(file) {
  if (!window.XLSX) {
    throw new Error("Excel 解析元件 (XLSX) 尚未載入");
  }
  const arrayBuffer = await file.arrayBuffer();
  const workbook = window.XLSX.read(arrayBuffer, { type: "array" });
  const sheetsText = [];
  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    const csv = window.XLSX.utils.sheet_to_csv(sheet, { blankrows: false });
    if (csv && csv.trim()) {
      sheetsText.push(`--- 工作表：${sheetName} ---\n${csv}`);
    }
  }
  return sheetsText.join("\n\n");
}

/**
 * 使用 JSZip 抽出 .odt / .odp OpenDocument 文字
 */
async function extractOpenDocumentText(file) {
  if (!window.JSZip) return "";
  const zip = await window.JSZip.loadAsync(await file.arrayBuffer());
  if (!zip.files["content.xml"]) return "";
  const xmlStr = await zip.files["content.xml"].async("string");
  const doc = new DOMParser().parseFromString(xmlStr, "application/xml");
  return (doc.documentElement?.textContent || "").replace(/\s+/g, " ").trim();
}

/**
 * 使用 JSZip 抽出 .pptx 每張投影片與講者備忘稿文字
 */
async function extractPptxText(file) {
  if (!window.JSZip) {
    throw new Error("PowerPoint 解析元件 (JSZip) 尚未載入");
  }
  const zip = await window.JSZip.loadAsync(await file.arrayBuffer());

  const slideFiles = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => {
      const numA = parseInt(a.match(/slide(\d+)\.xml/i)?.[1] || "0", 10);
      const numB = parseInt(b.match(/slide(\d+)\.xml/i)?.[1] || "0", 10);
      return numA - numB;
    });

  const parser = new DOMParser();
  const chunks = [];

  for (const slidePath of slideFiles) {
    const slideNum = slidePath.match(/slide(\d+)\.xml/i)?.[1] || "?";
    const xmlStr = await zip.files[slidePath].async("string");
    const xmlDoc = parser.parseFromString(xmlStr, "application/xml");
    const texts = Array.from(xmlDoc.getElementsByTagName("a:t"))
      .map((node) => node.textContent || "")
      .filter(Boolean);

    const notePath = `ppt/notesSlides/notesSlide${slideNum}.xml`;
    let noteText = "";
    if (zip.files[notePath]) {
      const noteXml = await zip.files[notePath].async("string");
      const noteDoc = parser.parseFromString(noteXml, "application/xml");
      const noteParts = Array.from(noteDoc.getElementsByTagName("a:t"))
        .map((node) => node.textContent || "")
        .filter(Boolean);
      if (noteParts.length > 0) {
        noteText = `\n[講者備忘稿] ${noteParts.join(" ")}`;
      }
    }

    if (texts.length > 0 || noteText) {
      chunks.push(`--- 投影片 ${slideNum} ---\n${texts.join(" ")}${noteText}`);
    }
  }

  return chunks.join("\n\n");
}

/**
 * 準備檔案成為 Gemini Interactions API 的 input content items，同時收集可附加至題目的臨床影像（EKG / CXR / 照片）
 */
async function prepareFileContentItems(file, clinicalMediaPool, onProgress) {
  const name = file.name || "unnamed";
  const ext = name.split(".").pop()?.toLowerCase() || "";
  const mime = file.type || "";
  const parts = [];

  // 1. 臨床影像檔（含 PNG/JPG/WebP/GIF/BMP/TIFF/HEIC/DICOM 等）
  if (isClinicalImageFile(file)) {
    onProgress(`正在處理臨床影像：${name}...`);
    const mediaItem = await processClinicalImageFile(file);
    clinicalMediaPool.push(mediaItem);
    const refNumber = clinicalMediaPool.length;
    parts.push({
      type: "text",
      text: `【臨床影像 #${refNumber}｜檔名：${name}｜預設分類：${mediaItem.tag}】`
    });
    parts.push({
      type: "image",
      data: mediaItem.base64Data,
      mime_type: mediaItem.mimeType
    });
    return parts;
  }

  // 2. 純文字 / CSV / TSV / RTF / Markdown
  if (["txt", "md", "csv", "tsv", "json", "rtf", "html", "htm", "xml"].includes(ext) || mime.startsWith("text/")) {
    const text = await file.text();
    parts.push({
      type: "text",
      text: `【文字／表格檔案：${name}】\n${text}`
    });
    return parts;
  }

  // 3. Excel 試算表 (.xlsx / .xls)
  if (["xlsx", "xls"].includes(ext)) {
    try {
      const sheetText = await extractSpreadsheetText(file);
      if (sheetText.trim().length > 0) {
        parts.push({
          type: "text",
          text: `【Excel 題庫檔案：${name}】\n${sheetText}`
        });
        return parts;
      }
    } catch (err) {
      console.warn("Excel 本地解析失敗，改以原始文件傳送：", err);
    }
    const base64 = await fileToBase64(file);
    parts.push({
      type: "document",
      data: base64,
      mime_type:
        ext === "xlsx"
          ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          : "application/vnd.ms-excel"
    });
    return parts;
  }

  // 4. Word (.docx) / PowerPoint (.pptx) / OpenDocument (.odt, .odp)：抽文字＋自動抽內嵌 EKG/CXR 圖片！
  if (["docx", "pptx", "odt", "odp"].includes(ext)) {
    let extractedText = "";
    try {
      if (ext === "docx") extractedText = await extractDocxText(file);
      else if (ext === "pptx") extractedText = await extractPptxText(file);
      else extractedText = await extractOpenDocumentText(file);
    } catch (err) {
      console.warn(`${ext} 本地抽字略過：`, err);
    }

    const embeddedImages = await extractEmbeddedImagesFromOfficeZip(file);
    if (extractedText.trim().length > 0) {
      parts.push({
        type: "text",
        text: `【${ext.toUpperCase()} 教案／考卷檔案：${name}】\n${extractedText}`
      });
    } else if (ext === "docx" || ext === "pptx") {
      const base64 = await fileToBase64(file);
      parts.push({
        type: "document",
        data: base64,
        mime_type:
          ext === "docx"
            ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            : "application/vnd.openxmlformats-officedocument.presentationml.presentation"
      });
    }

    for (const mediaItem of embeddedImages) {
      clinicalMediaPool.push(mediaItem);
      const refNumber = clinicalMediaPool.length;
      parts.push({
        type: "text",
        text: `【臨床影像 #${refNumber}（自動從 ${name} 抽出之內嵌圖片：${mediaItem.label}）】`
      });
      parts.push({
        type: "image",
        data: mediaItem.base64Data,
        mime_type: mediaItem.mimeType
      });
    }
    return parts;
  }

  // 5. PDF（原生多模態理解文字、表格、心電圖與影像）
  if (ext === "pdf" || mime === "application/pdf") {
    const base64 = await fileToBase64(file);
    parts.push({
      type: "document",
      data: base64,
      mime_type: "application/pdf"
    });
    return parts;
  }

  // 6. 舊版 Office (.doc / .ppt)
  if (["doc", "ppt"].includes(ext)) {
    const mimeMap = {
      doc: "application/msword",
      ppt: "application/vnd.ms-powerpoint"
    };
    const base64 = await fileToBase64(file);
    parts.push({
      type: "document",
      data: base64,
      mime_type: mimeMap[ext]
    });
    return parts;
  }

  throw new Error(
    `不支援的檔案格式：${name}（支援 Word、PPT、PDF、Excel、CSV、TXT 及 EKG/CXR 各類影像 PNG/JPG/TIFF/HEIC/DICOM 等）`
  );
}

/**
 * 定義嚴格 JSON Schema 讓 Gemini 4 Hydrogen 回傳結構化題庫、詳解與臨床影像對應編號
 */
const EXAM_JSON_SCHEMA = {
  type: "object",
  properties: {
    examTitle: {
      type: "string",
      description: "從檔案偵測到的教案或考卷標題，若無則回傳空字串"
    },
    instructorName: {
      type: "string",
      description: "若檔案中有標註出題醫師／授課老師姓名則填入，否則回傳空字串"
    },
    mcqQuestions: {
      type: "array",
      description: "所有選擇題（單選題）清單，依原始題號順序排列",
      items: {
        type: "object",
        properties: {
          stem: { type: "string", description: "題幹文字（不含開頭題號如 1. 或 (1)）" },
          options: {
            type: "array",
            description: "選項清單，依序標記 key 為 A, B, C, D（或 E）",
            items: {
              type: "object",
              properties: {
                key: { type: "string", description: "單一大寫英文字母，如 A, B, C, D" },
                text: { type: "string", description: "選項內容（不含開頭 (A) 或 A.）" }
              },
              required: ["key", "text"]
            }
          },
          correctKey: {
            type: "string",
            description: "正確答案代號（單一大寫字母如 A/B/C/D）；若檔案未提供解答則回傳空字串"
          },
          explanation: {
            type: "string",
            description: "該題的解答內容與臨床醫學詳解（包含正解理由、EKG/CXR 判讀重點或選項鑑別，供測驗後解答系統顯示）"
          },
          imageRefs: {
            type: "array",
            description: "若本題附有對應的【臨床影像 #N】（例如 EKG、CXR、病灶照片），請填入該編號整數 N（從 1 起算）；若本題無圖片則回傳空陣列 []",
            items: { type: "integer" }
          },
          imageTag: {
            type: "string",
            description: "若有配對圖片，標註影像種類（例如：EKG 心電圖、CXR 胸部X光、CT / MRI 影像、超音波 Echo/POCUS、臨床照片、檢驗／圖表）"
          },
          points: {
            type: "number",
            description: "若題目有明確標註該題配分則填入數字，否則填入 0"
          }
        },
        required: ["stem", "options", "correctKey", "explanation", "imageRefs"]
      }
    },
    essayQuestions: {
      type: "array",
      description: "所有問答題 / 簡答題 / 臨床情境申論題清單",
      items: {
        type: "object",
        properties: {
          stem: { type: "string", description: "問答題題幹文字" },
          keywords: {
            type: "array",
            description: "評分關鍵字清單（同義詞或中英文縮寫可用 / 分隔，例如 ST段上升/STEMI）",
            items: { type: "string" }
          },
          referenceAnswer: {
            type: "string",
            description: "問答題完整參考解答內容"
          },
          explanation: {
            type: "string",
            description: "該題臨床解析與教案重點說明（供測驗後解答系統顯示）"
          },
          imageRefs: {
            type: "array",
            description: "若本題附有對應的【臨床影像 #N】，填入編號整數 N；無則回傳 []",
            items: { type: "integer" }
          },
          imageTag: {
            type: "string",
            description: "若有配對圖片，標註影像種類（如 EKG 心電圖、CXR 胸部X光 等）"
          },
          points: {
            type: "number",
            description: "若題目有明確標註該題配分則填入數字，否則填入 0"
          }
        },
        required: ["stem", "keywords", "explanation", "imageRefs"]
      }
    },
    notes: {
      type: "string",
      description: "解析備註（例如哪些題目未附標準答案需老師確認、或已自動配對幾張 EKG/CXR 影像）"
    }
  },
  required: ["mcqQuestions", "essayQuestions"]
};

function extractTextFromInteractionResponse(data) {
  if (typeof data?.output_text === "string" && data.output_text.trim()) {
    return data.output_text;
  }
  const steps = Array.isArray(data?.steps) ? data.steps : [];
  const textParts = [];
  for (const step of steps) {
    if (step?.type === "model_output" && Array.isArray(step.content)) {
      for (const item of step.content) {
        if (item?.type === "text" && typeof item.text === "string") {
          textParts.push(item.text);
        }
      }
    }
  }
  if (textParts.length > 0) {
    return textParts.join("\n");
  }
  const outputs = Array.isArray(data?.outputs) ? data.outputs : [];
  for (const out of outputs) {
    if (out?.type === "text" && typeof out.text === "string") {
      textParts.push(out.text);
    }
  }
  return textParts.join("\n");
}

function isRetryableModelError(status, message = "") {
  const lower = String(message || "").toLowerCase();
  return (
    status === 503 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 504 ||
    lower.includes("high demand") ||
    lower.includes("overloaded") ||
    lower.includes("unavailable") ||
    lower.includes("temporarily") ||
    lower.includes("resource exhausted")
  );
}

async function callGeminiInteraction(trimmedKey, modelName, inputParts) {
  const response = await fetch(INTERACTIONS_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": trimmedKey
    },
    body: JSON.stringify({
      model: modelName,
      store: false,
      input: inputParts,
      response_format: {
        type: "text",
        mime_type: "application/json",
        schema: EXAM_JSON_SCHEMA
      }
    })
  });

  if (!response.ok) {
    let errDetail = `HTTP ${response.status}`;
    try {
      const errJson = await response.json();
      errDetail = errJson?.error?.message || JSON.stringify(errJson);
    } catch {
      errDetail = await response.text();
    }
    const err = new Error(errDetail);
    err.httpStatus = response.status;
    throw err;
  }

  return response.json();
}

/**
 * 呼叫 Gemini API 解析多個考卷/答案/臨床影像檔案，回傳標準化題庫陣列與抽取出的臨床影像庫
 */
export async function parseExamFilesWithGemini({
  apiKey,
  model = "auto",
  files = [],
  extraText = "",
  defaultMcqPoints = 4,
  defaultEssayPoints = 6,
  autoGenerateExplanations = true,
  onProgress = () => {}
}) {
  const trimmedKey = String(apiKey || "").trim();
  if (!trimmedKey) {
    throw new Error("請先輸入您的 Gemini API Key。");
  }
  if ((!files || files.length === 0) && !String(extraText || "").trim()) {
    throw new Error("請至少上傳一個檔案（Word / PPT / PDF / Excel / EKG / CXR 圖片），或貼上題目文字。");
  }

  onProgress("正在讀取檔案與萃取內嵌臨床影像（EKG / CXR / 照片）...");
  const inputParts = [];
  const clinicalMediaPool = [];

  for (const file of files) {
    onProgress(`正在處理檔案：${file.name}...`);
    const items = await prepareFileContentItems(file, clinicalMediaPool, onProgress);
    inputParts.push(...items);
  }

  if (String(extraText || "").trim()) {
    inputParts.push({
      type: "text",
      text: `【老師額外貼上的文字／解答／詳解／關鍵字】\n${extraText.trim()}`
    });
  }

  const explanationRule = autoGenerateExplanations
    ? `4. 解答內容與詳解（explanation）：
   - 若上傳檔案已有詳解或講者備忘稿解析，請完整整理進 explanation。
   - 若原檔僅有答案而未附詳解，請以資深臨床主治醫師教學水準，為每一題自動撰寫清晰精要的繁體中文「解答內容／臨床解析」（約 2~5 句，說明正解臨床依據、EKG/CXR 判讀特徵或常見陷阱），以利考後老師直接投影講解！`
    : `4. 解答內容與詳解（explanation）：
   - 若上傳檔案中有附解析、備註或講者備忘稿詳解，請完整抽取填入 explanation；若無則回傳空字串 ""。`;

  const promptText = `你是一位台灣醫學中心專業的「住院醫師／專科護理師（NP）臨床教案測驗」助教。請仔細閱讀以上所有上傳的教案、考卷、解答與臨床影像（可能包含 EKG 心電圖、CXR 胸部 X 光、CT、超音波或病灶照片），精準萃取出所有「選擇題」與「問答題」，並依照指定的 JSON Schema 輸出。

重要規則：
1. 請完整保留繁體中文與英文醫學專有名詞、藥名、檢驗數值與單位（如 mmHg, mg/dL, mEq/L, Troponin-I, PaCO2），切勿遺漏題幹細節。
2. 選擇題：
   - 去除題幹開頭的題號（如 "1."、"(1)"、"Q1:"）。
   - 選項 key 統一轉成大寫 A、B、C、D（若有第 5 選項則用 E），去除選項開頭的 "(A)"、"A." 等前綴。
   - 若答案標註為 (1)(2)(3)(4) 或 1/2/3/4，請自動對應轉成 A/B/C/D。
   - 若完全沒有提供某題標準答案（但若該題是純圖片考題且圖片上有明顯標記答案可萃取，否則請勿亂猜），correctKey 請留空字串 "" 並在 notes 提醒老師確認。
3. 問答題：
   - 抽取題幹、評分關鍵字（keywords 陣列，中英文同義詞用 "/" 並列，例如 "心包膜填塞/Cardiac tamponade"）與完整參考答案（referenceAnswer）。
${explanationRule}
5. 臨床影像自動配對（imageRefs）：
   - 目前共有 ${clinicalMediaPool.length} 張已編號的【臨床影像 #1】～【臨床影像 #${clinicalMediaPool.length}】。
   - 若某題是針對某張 EKG、CXR 或臨床照片提問（或該圖片本身是一張翻拍的單題考題且題內含有 EKG/CXR 圖形），請在該題的 imageRefs 填入對應的影像編號（例如 [1]），並在 imageTag 標註類別（如 "EKG 心電圖"、"CXR 胸部X光"、"CT / MRI 影像"、"超音波 Echo/POCUS"、"臨床照片"）。若該圖片只是純文字考卷截圖不含臨床圖形，則 imageRefs 填 []。
6. 若題目中有寫單題配分則填入 points，沒有寫就填 0（系統會自動套用預設配分：選擇題 ${defaultMcqPoints} 分、問答題 ${defaultEssayPoints} 分）。`;

  inputParts.push({ type: "text", text: promptText });

  const candidateModels =
    !model || model === "auto"
      ? GEMINI_FALLBACK_MODELS
      : [model];

  let data = null;
  let usedModel = candidateModels[0];
  let lastError = null;

  for (let i = 0; i < candidateModels.length; i++) {
    const currentModel = candidateModels[i];
    onProgress(
      i === 0
        ? `正在呼叫 Gemini (${currentModel}) 解析臨床考題、影像配對與詳解...`
        : `前一個模型目前尖峰壅塞，自動切換至 ${currentModel} 重試中...`
    );

    try {
      data = await callGeminiInteraction(trimmedKey, currentModel, inputParts);
      usedModel = currentModel;
      break;
    } catch (err) {
      lastError = err;
      const hasNext = i < candidateModels.length - 1;
      if (hasNext && (isRetryableModelError(err.httpStatus, err.message) || err.httpStatus === 404)) {
        console.warn(`模型 ${currentModel} 暫時無法使用，切換下一個備援模型：`, err.message);
        continue;
      }
      if (!hasNext && candidateModels.length === 1 && isRetryableModelError(err.httpStatus, err.message)) {
        onProgress(`${currentModel} 目前尖峰壅塞，2 秒後自動重試一次...`);
        await new Promise((r) => setTimeout(r, 2000));
        try {
          data = await callGeminiInteraction(trimmedKey, currentModel, inputParts);
          usedModel = currentModel;
          break;
        } catch (retryErr) {
          lastError = retryErr;
        }
      }
      throw new Error(`Gemini API 呼叫失敗（${currentModel}）：${lastError.message}`);
    }
  }

  if (!data) {
    throw new Error(`Gemini API 呼叫失敗：${lastError?.message || "所有備援模型皆暫時壅塞，請稍後再試。"}`);
  }

  const rawJsonText = extractTextFromInteractionResponse(data);
  if (!rawJsonText) {
    throw new Error("Gemini 未回傳有效內容，請再試一次或檢查檔案是否為空白。");
  }

  let parsed;
  try {
    const cleaned = rawJsonText.replace(/^```json\s*/i, "").replace(/```\s*$/i, "").trim();
    parsed = JSON.parse(cleaned);
  } catch (e) {
    throw new Error(`AI 回傳格式無法解析為 JSON：${e.message}`);
  }

  const resolveImagesForQuestion = (refs, suggestedTag) => {
    if (!Array.isArray(refs) || refs.length === 0) return [];
    const bound = [];
    const seen = new Set();
    for (const refNum of refs) {
      const idx = Math.trunc(Number(refNum)) - 1;
      if (idx >= 0 && idx < clinicalMediaPool.length && !seen.has(idx)) {
        seen.add(idx);
        const media = clinicalMediaPool[idx];
        bound.push({
          mediaId: media.mediaId,
          label: media.label,
          tag: String(suggestedTag || media.tag || "臨床照片").trim(),
          dataUrl: media.dataUrl
        });
      }
    }
    return bound;
  };

  const normalizedQuestions = [];
  let seq = 1;

  for (const q of parsed.mcqQuestions || []) {
    const opts = (q.options || []).map((opt, idx) => ({
      key: String(opt.key || String.fromCharCode(65 + idx)).trim().toUpperCase(),
      text: String(opt.text || "").trim()
    }));
    normalizedQuestions.push({
      id: `q_${seq}`,
      order: seq,
      type: "mcq",
      stem: String(q.stem || "").trim(),
      options: opts.length > 0 ? opts : [
        { key: "A", text: "" },
        { key: "B", text: "" },
        { key: "C", text: "" },
        { key: "D", text: "" }
      ],
      correctKey: String(q.correctKey || "").trim().toUpperCase(),
      explanation: String(q.explanation || "").trim(),
      images: resolveImagesForQuestion(q.imageRefs, q.imageTag),
      points: Number(q.points) > 0 ? Number(q.points) : Number(defaultMcqPoints)
    });
    seq += 1;
  }

  for (const q of parsed.essayQuestions || []) {
    normalizedQuestions.push({
      id: `q_${seq}`,
      order: seq,
      type: "essay",
      stem: String(q.stem || "").trim(),
      keywords: (q.keywords || []).map((k) => String(k || "").trim()).filter(Boolean),
      referenceAnswer: String(q.referenceAnswer || "").trim(),
      explanation: String(q.explanation || "").trim(),
      images: resolveImagesForQuestion(q.imageRefs, q.imageTag),
      rounding: "round1",
      points: Number(q.points) > 0 ? Number(q.points) : Number(defaultEssayPoints)
    });
    seq += 1;
  }

  return {
    examTitle: String(parsed.examTitle || "").trim(),
    instructorName: String(parsed.instructorName || "").trim(),
    questions: normalizedQuestions,
    extractedMediaPool: clinicalMediaPool,
    notes: String(parsed.notes || "").trim(),
    usedModel
  };
}
