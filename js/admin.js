/**
 * 老師後台控制台主程式 — 住院醫師／專科護理師教案測驗系統
 * - Google 帳號授權驗證
 * - 每月授課老師、系統大標題、教案名稱與標題顯示位置（置左／置中／頁首橫幅）即時設定
 * - 多格式檔案匯入（Word / PPT / PDF / Excel / CSV / 圖片 / TIFF / HEIC / DICOM）+ 內嵌 EKG/CXR 自動抽取
 * - 單題臨床影像上傳、剪貼簿 Ctrl+V 貼圖、300% 放大判讀檢視與雲端 exam_media 分離儲存
 * - 測驗後同步解答系統：老師講台切題與公佈詳解時，全體考生手機畫面即時連動顯示
 * - 自動批改引擎、防作弊離頁偵測與逐題統計分析
 */
import {
  COLLECTIONS,
  getFirebaseServices,
  isFirebaseConfigured,
  isAllowedTeacherEmail,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  onAuthStateChanged,
  doc,
  collection,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  onSnapshot,
  serverTimestamp,
  Timestamp,
  writeBatch
} from "./firebase-client.js";
import {
  gradeFullSubmission,
  parseRosterText,
  selectQuestionsForStudent,
  buildStudentResultPayload,
  computeQuestionStatistics,
  sanitizeQuestionImagesMeta,
  buildLiveReviewPayload,
  buildMonthlyArchivePayload,
  sortAndRankGradeEntries
} from "./scoring.js";
import { parseExamFilesWithGemini } from "./gemini-importer.js";
import {
  CLINICAL_IMAGE_TAGS,
  processClinicalImageFile,
  createSampleEkgDataUrl,
  createSampleCxrDataUrl,
  generateMediaId
} from "./media-utils.js";
import {
  ANNOTATION_COLORS,
  ANNOTATION_TOOLS,
  ANNOTATION_WIDTHS,
  makeAnnotationKey,
  sanitizeStrokeList,
  renderStrokesToCanvas,
  attachInteractiveAnnotator
} from "./annotation-canvas.js";

const STORAGE_KEY_GEMINI = "np_resident_exam_teacher_gemini_key";
const STORAGE_KEY_FULL_BANK = "np_resident_exam_teacher_full_bank_v1";
const DEFAULT_SYSTEM_TITLE = "住院醫師／專科護理師教案測驗";
const DEFAULT_EXAM_TITLE = "臨床教案線上測驗";

const state = {
  db: null,
  auth: null,
  user: null,
  exam: null,
  questions: [], // 完整題庫（含已勾選與未勾選題目、images、explanation）
  publicPaperQuestions: [], // exam_public/paper 已發佈題池
  answerKey: null, // exam_secret/answer_key
  mediaStore: {}, // { [mediaId]: { mediaId, dataUrl, label, tag } }
  mediaFetching: new Set(),
  extractedMediaPool: [], // 最近一次匯入抽出的臨床影像庫
  pendingImageUploadQIdx: null,
  submissions: {},
  grades: {},
  selectedFiles: [],
  activeDetailStudentId: null,
  compactMode: false,
  expandedQuestionIds: new Set(),
  filterMode: "all",
  searchQuery: "",
  clockOffsetMs: 0,
  timerInterval: null,
  reviewUI: {
    active: false,
    mode: "single",
    currentIndex: 0,
    revealAnswer: true,
    showStats: true
  },
  annotationsByMedia: {},
  brush: {
    enabled: true,
    tool: "pen",
    color: "#ef4444",
    width: 0.006
  },
  lightboxMediaKey: "",
  lightboxAnnotatorCleanup: null,
  stageAnnotatorCleanups: [],
  lecturerGate: null,
  archives: [],
  activeArchiveId: null,
  unsubscribes: []
};

// DOM 元素
const views = {
  setupError: document.getElementById("view-setup-error"),
  login: document.getElementById("view-login"),
  dashboard: document.getElementById("view-dashboard")
};

const els = {
  adminTopbar: document.getElementById("admin-topbar"),
  adminTopbarTitle: document.getElementById("admin-topbar-title"),
  adminUserLabel: document.getElementById("admin-user-label"),
  adminInstructorPill: document.getElementById("admin-instructor-pill"),
  adminLiveReviewPill: document.getElementById("admin-live-review-pill"),
  adminHeroBanner: document.getElementById("admin-hero-banner"),
  adminHeroSystemTag: document.getElementById("admin-hero-system-tag"),
  adminHeroExamTitle: document.getElementById("admin-hero-exam-title"),
  adminHeroInstructorWrap: document.getElementById("admin-hero-instructor-wrap"),
  adminHeroInstructorText: document.getElementById("admin-hero-instructor-text"),
  adminTimerPill: document.getElementById("admin-timer-pill"),
  adminTimerDisplay: document.getElementById("admin-timer-display"),
  btnLogout: document.getElementById("btn-logout"),
  loginError: document.getElementById("login-error"),
  btnGoogleLogin: document.getElementById("btn-google-login"),
  toastBanner: document.getElementById("toast-banner"),

  // Tab 1: 標題設定、控制與監考
  systemTitleInput: document.getElementById("system-title-input"),
  examTitleInput: document.getElementById("exam-title-input"),
  instructorNameInput: document.getElementById("instructor-name-input"),
  titleAlignSelect: document.getElementById("title-align-select"),
  btnSaveBranding: document.getElementById("btn-save-branding"),
  examStatusBadge: document.getElementById("exam-status-badge"),
  examDurationInput: document.getElementById("exam-duration-input"),
  optShuffleQuestions: document.getElementById("opt-shuffle-questions"),
  optShuffleOptions: document.getElementById("opt-shuffle-options"),
  optSingleMode: document.getElementById("opt-single-mode"),
  optAllowViewScore: document.getElementById("opt-allow-view-score"),
  optAllowViewWrong: document.getElementById("opt-allow-view-wrong"),
  btnOpenWaiting: document.getElementById("btn-open-waiting"),
  btnStartExam: document.getElementById("btn-start-exam"),
  btnExtend5: document.getElementById("btn-extend-5"),
  btnExtend10: document.getElementById("btn-extend-10"),
  btnEndExam: document.getElementById("btn-end-exam"),
  btnResetExam: document.getElementById("btn-reset-exam"),
  btnQuickGoLiveReview: document.getElementById("btn-quick-go-live-review"),
  btnArchiveCurrentExam: document.getElementById("btn-archive-current-exam"),
  qrcodeCanvas: document.getElementById("qrcode-canvas"),
  studentUrlInput: document.getElementById("student-url-input"),
  btnCopyUrl: document.getElementById("btn-copy-url"),
  btnQrFullscreen: document.getElementById("btn-qr-fullscreen"),
  lecturerGateBadge: document.getElementById("lecturer-gate-badge"),
  lecturerUrlInput: document.getElementById("lecturer-url-input"),
  btnCopyLecturerUrl: document.getElementById("btn-copy-lecturer-url"),
  btnRegenLecturerUrl: document.getElementById("btn-regen-lecturer-url"),
  btnToggleLecturerGate: document.getElementById("btn-toggle-lecturer-gate"),
  btnOpenLecturerUrl: document.getElementById("btn-open-lecturer-url"),
  statTotalStudents: document.getElementById("stat-total-students"),
  statActiveStudents: document.getElementById("stat-active-students"),
  statSubmittedStudents: document.getElementById("stat-submitted-students"),
  statAlertStudents: document.getElementById("stat-alert-students"),
  proctorTableBody: document.getElementById("proctor-table-body"),

  // Tab 2: 題庫、臨床影像與 AI 匯入
  geminiApiKey: document.getElementById("gemini-api-key"),
  geminiModelSelect: document.getElementById("gemini-model-select"),
  defaultMcqPoints: document.getElementById("default-mcq-points"),
  defaultEssayPoints: document.getElementById("default-essay-points"),
  fileDropzone: document.getElementById("file-dropzone"),
  fileInput: document.getElementById("file-input"),
  fileChipList: document.getElementById("file-chip-list"),
  extraImportText: document.getElementById("extra-import-text"),
  aiImportStatus: document.getElementById("ai-import-status"),
  optAiExplanation: document.getElementById("opt-ai-explanation"),
  optAppendImport: document.getElementById("opt-append-import"),
  btnRunAiImport: document.getElementById("btn-run-ai-import"),
  btnLoadSample: document.getElementById("btn-load-sample"),
  btnApplyDefaultPoints: document.getElementById("btn-apply-default-points"),
  extractedMediaTray: document.getElementById("extracted-media-tray"),
  extractedMediaCount: document.getElementById("extracted-media-count"),
  extractedMediaList: document.getElementById("extracted-media-list"),
  questionSummaryText: document.getElementById("question-summary-text"),
  mcqDrawCountInput: document.getElementById("mcq-draw-count"),
  essayDrawCountInput: document.getElementById("essay-draw-count"),
  drawModeStatus: document.getElementById("draw-mode-status"),
  qFilterSelect: document.getElementById("q-filter-select"),
  qSearchInput: document.getElementById("q-search-input"),
  btnSelectAllQ: document.getElementById("btn-select-all-q"),
  btnUnselectAllQ: document.getElementById("btn-unselect-all-q"),
  randomPickCountInput: document.getElementById("random-pick-count"),
  btnRandomPickMcq: document.getElementById("btn-random-pick-mcq"),
  btnToggleCompact: document.getElementById("btn-toggle-compact"),
  questionsEditorList: document.getElementById("questions-editor-list"),
  btnAddMcq: document.getElementById("btn-add-mcq"),
  btnAddEssay: document.getElementById("btn-add-essay"),
  btnExportJson: document.getElementById("btn-export-json"),
  btnImportJson: document.getElementById("btn-import-json"),
  jsonFileInput: document.getElementById("json-file-input"),
  btnSaveQuestionsTop: document.getElementById("btn-save-questions-top"),
  btnSaveQuestionsBottom: document.getElementById("btn-save-questions-bottom"),
  singleQImageInput: document.getElementById("single-q-image-input"),

  // Tab 3: 測驗後同步解答系統
  reviewLiveStatusBadge: document.getElementById("review-live-status-badge"),
  btnStartLiveReview: document.getElementById("btn-start-live-review"),
  btnStopLiveReview: document.getElementById("btn-stop-live-review"),
  reviewModeSelect: document.getElementById("review-mode-select"),
  optReviewReveal: document.getElementById("opt-review-reveal"),
  optReviewStats: document.getElementById("opt-review-stats"),
  reviewQStrip: document.getElementById("review-q-strip"),
  btnReviewPrev: document.getElementById("btn-review-prev"),
  btnReviewToggleReveal: document.getElementById("btn-review-toggle-reveal"),
  btnReviewNext: document.getElementById("btn-review-next"),
  reviewStageContainer: document.getElementById("review-stage-container"),

  // Tab 4: 名單
  rosterAddForm: document.getElementById("roster-add-form"),
  rosterAddId: document.getElementById("roster-add-id"),
  rosterAddName: document.getElementById("roster-add-name"),
  btnAddSingleStudent: document.getElementById("btn-add-single-student"),
  rosterListCountBadge: document.getElementById("roster-list-count-badge"),
  rosterListBody: document.getElementById("roster-list-body"),
  rosterTextarea: document.getElementById("roster-textarea"),
  rosterCountHint: document.getElementById("roster-count-hint"),
  btnFillSampleRoster: document.getElementById("btn-fill-sample-roster"),
  btnSaveRoster: document.getElementById("btn-save-roster"),

  // Tab 5: 成績
  gradeStatCount: document.getElementById("grade-stat-count"),
  gradeStatAvg: document.getElementById("grade-stat-avg"),
  gradeStatMinmax: document.getElementById("grade-stat-minmax"),
  gradeStatPass: document.getElementById("grade-stat-pass"),
  gradesSortSelect: document.getElementById("grades-sort-select"),
  btnRegradeAll: document.getElementById("btn-regrade-all"),
  btnExportExcel: document.getElementById("btn-export-excel"),
  gradesTableBody: document.getElementById("grades-table-body"),

  // Tab 6: 題目統計分析
  analyticsSubmittedCount: document.getElementById("analytics-submitted-count"),
  analyticsAvgRate: document.getElementById("analytics-avg-rate"),
  analyticsHardest: document.getElementById("analytics-hardest"),
  analyticsEasiest: document.getElementById("analytics-easiest"),
  analyticsSortSelect: document.getElementById("analytics-sort-select"),
  analyticsViewSelect: document.getElementById("analytics-view-select"),
  analyticsSingleQSelect: document.getElementById("analytics-single-q-select"),
  btnExportAnalyticsExcel: document.getElementById("btn-export-analytics-excel"),
  btnPrintAnalytics: document.getElementById("btn-print-analytics"),
  analyticsBarOverview: document.getElementById("analytics-bar-overview"),
  analyticsDetailSection: document.getElementById("analytics-detail-section"),
  analyticsDetailCards: document.getElementById("analytics-detail-cards"),

  // Tab 7: 歷史月份封存庫
  btnArchiveFromTab: document.getElementById("btn-archive-from-tab"),
  archiveMonthFilter: document.getElementById("archive-month-filter"),
  archiveSearchInput: document.getElementById("archive-search-input"),
  archiveCountBadge: document.getElementById("archive-count-badge"),
  archivesListContainer: document.getElementById("archives-list-container"),
  archiveDetailPanel: document.getElementById("archive-detail-panel"),

  // Lightbox 與 Modals
  modalImageLightbox: document.getElementById("modal-image-lightbox"),
  lightboxTag: document.getElementById("lightbox-tag"),
  lightboxTitle: document.getElementById("lightbox-title"),
  lightboxViewport: document.getElementById("lightbox-viewport"),
  lightboxImg: document.getElementById("lightbox-img"),
  lightboxAnnoCanvas: document.getElementById("lightbox-anno-canvas"),
  lbAnnoTools: document.getElementById("lb-anno-tools"),
  lbToggleDraw: document.getElementById("lb-toggle-draw"),
  lbUndoBtn: document.getElementById("lb-undo-btn"),
  lbClearBtn: document.getElementById("lb-clear-btn"),
  btnCloseLightbox: document.getElementById("btn-close-lightbox"),
  modalQrFullscreen: document.getElementById("modal-qr-fullscreen"),
  qrModalTitle: document.getElementById("qr-modal-title"),
  qrModalInstructor: document.getElementById("qr-modal-instructor"),
  qrModalUrl: document.getElementById("qr-modal-url"),
  qrcodeFullscreenCanvas: document.getElementById("qrcode-fullscreen-canvas"),
  btnCloseQrModal: document.getElementById("btn-close-qr-modal"),
  modalStudentDetail: document.getElementById("modal-student-detail"),
  detailModalTitle: document.getElementById("detail-modal-title"),
  detailModalSubtitle: document.getElementById("detail-modal-subtitle"),
  detailModalBody: document.getElementById("detail-modal-body"),
  btnCloseDetailModal: document.getElementById("btn-close-detail-modal"),
  btnCloseDetailModal2: document.getElementById("btn-close-detail-modal-2"),
  btnSaveManualOverrides: document.getElementById("btn-save-manual-overrides")
};

function showView(key) {
  Object.entries(views).forEach(([k, el]) => {
    if (el) el.classList.toggle("hidden", k !== key);
  });
}

let toastTimer = null;
function showToast(msg, type = "success") {
  els.toastBanner.textContent = msg;
  els.toastBanner.className = `alert alert-${type}`;
  els.toastBanner.classList.remove("hidden");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toastBanner.classList.add("hidden");
  }, 4800);
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatDateTime(ts) {
  if (!ts) return "--";
  const d = typeof ts.toDate === "function" ? ts.toDate() : new Date(ts);
  return d.toLocaleString("zh-TW", { hour12: false });
}

function switchTab(targetTabName) {
  document.querySelectorAll(".tab-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === targetTabName);
  });
  document.querySelectorAll(".tab-panel").forEach((panel) => {
    panel.classList.toggle("hidden", panel.id !== `tab-${targetTabName}`);
  });
  if (targetTabName === "review") {
    renderLiveReviewAdminUI();
  } else if (targetTabName === "archives") {
    renderArchivesListUI();
  }
}

document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});

// =========================================================
// 每月授課老師、系統大標題與標題排版位置管理
// =========================================================
function getBrandingFormValues() {
  const systemTitle = (els.systemTitleInput?.value || "").trim() || DEFAULT_SYSTEM_TITLE;
  const title = (els.examTitleInput?.value || "").trim() || DEFAULT_EXAM_TITLE;
  const instructorName = (els.instructorNameInput?.value || "").trim().slice(0, 120);
  const rawAlign = els.titleAlignSelect?.value || "left";
  const titleAlign = ["left", "center", "hero"].includes(rawAlign) ? rawAlign : "left";
  return { systemTitle, title, instructorName, titleAlign };
}

function applyAdminHeaderBranding(branding) {
  const systemTitle = branding?.systemTitle || DEFAULT_SYSTEM_TITLE;
  const examTitle = branding?.title || DEFAULT_EXAM_TITLE;
  const instructor = branding?.instructorName || "";
  const align = ["left", "center", "hero"].includes(branding?.titleAlign) ? branding.titleAlign : "left";

  document.title = `${systemTitle}｜老師後台控制台`;
  els.adminTopbar?.classList.toggle("title-align-center", align === "center");

  if (align === "hero") {
    els.adminTopbarTitle.textContent = `${systemTitle}｜老師控制台`;
    els.adminHeroBanner?.classList.remove("hidden");
    if (els.adminHeroSystemTag) els.adminHeroSystemTag.textContent = systemTitle;
    if (els.adminHeroExamTitle) els.adminHeroExamTitle.textContent = examTitle;
    if (instructor) {
      els.adminHeroInstructorWrap?.classList.remove("hidden");
      if (els.adminHeroInstructorText) els.adminHeroInstructorText.textContent = `👨‍⚕️ 本月授課／出題老師：${instructor}`;
    } else {
      els.adminHeroInstructorWrap?.classList.add("hidden");
    }
  } else {
    els.adminHeroBanner?.classList.add("hidden");
    els.adminTopbarTitle.textContent =
      examTitle && examTitle !== systemTitle
        ? `${systemTitle}｜${examTitle}`
        : `${systemTitle}｜老師控制台`;
  }

  if (instructor) {
    els.adminInstructorPill.textContent = `👨‍⚕️ ${instructor}`;
    els.adminInstructorPill.classList.remove("hidden");
  } else {
    els.adminInstructorPill.classList.add("hidden");
  }
}

// =========================================================
// 臨床影像快取、雲端載入、即時畫筆標註與 300% Lightbox 檢視器
// =========================================================
function redrawAdminAnnotationCanvases() {
  els.reviewStageContainer?.querySelectorAll("canvas.annotation-overlay[data-anno-key]").forEach((canvas) => {
    if (canvas.dataset.isDrawing === "1") return;
    const key = canvas.dataset.annoKey;
    renderStrokesToCanvas(canvas, state.annotationsByMedia[key] || []);
  });
  if (
    state.lightboxMediaKey &&
    els.lightboxAnnoCanvas &&
    els.lightboxAnnoCanvas.dataset.isDrawing !== "1" &&
    els.modalImageLightbox &&
    !els.modalImageLightbox.classList.contains("hidden")
  ) {
    renderStrokesToCanvas(els.lightboxAnnoCanvas, state.annotationsByMedia[state.lightboxMediaKey] || []);
  }
}

async function pushAnnotationsToCloud() {
  if (state.exam?.status !== "ended") {
    return;
  }
  try {
    await setDoc(doc(state.db, ...COLLECTIONS.LIVE_ANNOTATIONS_DOC), {
      byMedia: state.annotationsByMedia || {},
      updatedAt: serverTimestamp()
    });
  } catch (err) {
    console.warn("同步臨床影像畫筆筆跡失敗：", err);
    showToast(`畫筆同步雲端失敗：${err.message}`, "danger");
  }
}

function openImageLightbox(src, tag = "臨床影像", title = "", annoKey = "") {
  if (!src || !els.modalImageLightbox || !els.lightboxImg) return;
  state.lightboxMediaKey = annoKey || "";
  els.lightboxImg.src = src;
  els.lightboxTag.textContent = tag;
  els.lightboxTitle.textContent = title || `${tag} 高解析放大判讀`;
  setLightboxZoom(1);

  if (state.lightboxAnnotatorCleanup) {
    state.lightboxAnnotatorCleanup();
    state.lightboxAnnotatorCleanup = null;
  }

  const canAnnotate = Boolean(annoKey);
  els.lbAnnoTools?.classList.toggle("hidden", !canAnnotate);
  if (els.lightboxAnnoCanvas) {
    els.lightboxAnnoCanvas.classList.toggle("drawing-enabled", canAnnotate && state.brush.enabled);
  }

  els.modalImageLightbox.classList.remove("hidden");

  if (canAnnotate && els.lightboxAnnoCanvas) {
    const syncLb = () => renderStrokesToCanvas(els.lightboxAnnoCanvas, state.annotationsByMedia[annoKey] || []);
    if (els.lightboxImg.complete) setTimeout(syncLb, 40);
    else els.lightboxImg.addEventListener("load", syncLb, { once: true });

    state.lightboxAnnotatorCleanup = attachInteractiveAnnotator(els.lightboxAnnoCanvas, {
      getStrokes: () => state.annotationsByMedia[annoKey] || [],
      getBrush: () => state.brush,
      onChange: (nextStrokes) => {
        state.annotationsByMedia[annoKey] = sanitizeStrokeList(nextStrokes);
        redrawAdminAnnotationCanvases();
        pushAnnotationsToCloud();
      }
    });
  } else if (els.lightboxAnnoCanvas) {
    const ctx = els.lightboxAnnoCanvas.getContext("2d");
    ctx?.clearRect(0, 0, els.lightboxAnnoCanvas.width, els.lightboxAnnoCanvas.height);
  }
}

function setLightboxZoom(zoomFactor) {
  if (!els.lightboxImg) return;
  const z = Number(zoomFactor) || 1;
  if (z <= 1) {
    els.lightboxImg.style.width = "92vw";
    els.lightboxImg.style.maxWidth = "1100px";
  } else {
    els.lightboxImg.style.maxWidth = "none";
    els.lightboxImg.style.width = `${Math.round(z * 92)}vw`;
  }
  document.querySelectorAll(".btn-zoom-level").forEach((btn) => {
    const active = Number(btn.dataset.zoom) === z;
    btn.classList.toggle("btn-primary", active);
    btn.classList.toggle("btn-secondary", !active);
  });
  setTimeout(redrawAdminAnnotationCanvases, 180);
}

function initLightboxUI() {
  els.btnCloseLightbox?.addEventListener("click", () => {
    els.modalImageLightbox.classList.add("hidden");
    state.lightboxMediaKey = "";
    redrawAdminAnnotationCanvases();
  });
  els.modalImageLightbox?.addEventListener("click", (e) => {
    if (e.target === els.modalImageLightbox || e.target === els.lightboxViewport) {
      els.modalImageLightbox.classList.add("hidden");
      state.lightboxMediaKey = "";
      redrawAdminAnnotationCanvases();
    }
  });
  document.querySelectorAll(".btn-zoom-level").forEach((btn) => {
    btn.addEventListener("click", () => setLightboxZoom(Number(btn.dataset.zoom)));
  });

  const syncLbBrushUI = () => {
    if (els.lbToggleDraw) {
      els.lbToggleDraw.classList.toggle("active", state.brush.enabled);
      els.lbToggleDraw.textContent = state.brush.enabled ? "✏️ 畫筆標註：開" : "✏️ 畫筆標註：關";
    }
    if (els.lightboxAnnoCanvas) {
      els.lightboxAnnoCanvas.classList.toggle("drawing-enabled", Boolean(state.lightboxMediaKey) && state.brush.enabled);
    }
    document.querySelectorAll(".lb-tool-btn").forEach((b) => b.classList.toggle("active", b.dataset.tool === state.brush.tool));
    document.querySelectorAll(".lb-color-btn").forEach((b) => b.classList.toggle("active", b.dataset.color === state.brush.color));
  };

  els.lbToggleDraw?.addEventListener("click", () => {
    state.brush.enabled = !state.brush.enabled;
    syncLbBrushUI();
  });
  document.querySelectorAll(".lb-tool-btn").forEach((b) => {
    b.addEventListener("click", () => {
      state.brush.tool = b.dataset.tool;
      state.brush.enabled = true;
      syncLbBrushUI();
    });
  });
  document.querySelectorAll(".lb-color-btn").forEach((b) => {
    b.addEventListener("click", () => {
      state.brush.color = b.dataset.color;
      state.brush.enabled = true;
      syncLbBrushUI();
    });
  });
  els.lbUndoBtn?.addEventListener("click", async () => {
    const key = state.lightboxMediaKey;
    if (!key) return;
    const list = [...(state.annotationsByMedia[key] || [])];
    if (list.length === 0) return;
    list.pop();
    state.annotationsByMedia[key] = list;
    redrawAdminAnnotationCanvases();
    await pushAnnotationsToCloud();
  });
  els.lbClearBtn?.addEventListener("click", async () => {
    const key = state.lightboxMediaKey;
    if (!key) return;
    state.annotationsByMedia[key] = [];
    redrawAdminAnnotationCanvases();
    await pushAnnotationsToCloud();
  });

  window.addEventListener("resize", redrawAdminAnnotationCanvases);
}

function getMediaDataUrl(imgRef) {
  if (!imgRef) return "";
  if (imgRef.dataUrl) return imgRef.dataUrl;
  const mid = imgRef.mediaId || imgRef.id;
  return (mid && state.mediaStore[mid]?.dataUrl) || "";
}

async function ensureQuestionImagesHydrated(questionsList = []) {
  if (!state.db) return;
  const missingIds = [];
  for (const q of questionsList) {
    for (const img of q.images || []) {
      const mid = img.mediaId || img.id;
      if (!mid) continue;
      if (img.dataUrl) {
        state.mediaStore[mid] = { mediaId: mid, dataUrl: img.dataUrl, label: img.label || "", tag: img.tag || "臨床影像" };
      } else if (!state.mediaStore[mid] && !state.mediaFetching.has(mid)) {
        missingIds.push(mid);
      }
    }
  }
  if (missingIds.length === 0) return;

  const uniqueIds = Array.from(new Set(missingIds));
  uniqueIds.forEach((id) => state.mediaFetching.add(id));

  await Promise.all(
    uniqueIds.map(async (mid) => {
      try {
        const snap = await getDoc(doc(state.db, COLLECTIONS.EXAM_MEDIA, mid));
        if (snap.exists() && snap.data()?.dataUrl) {
          const d = snap.data();
          state.mediaStore[mid] = {
            mediaId: mid,
            dataUrl: d.dataUrl,
            label: d.label || "",
            tag: d.tag || "臨床影像"
          };
        }
      } catch (err) {
        console.warn(`載入雲端臨床影像 ${mid} 失敗：`, err);
      } finally {
        state.mediaFetching.delete(mid);
      }
    })
  );

  // 回填至 state.questions 方便後續編輯與預覽
  let updated = false;
  state.questions.forEach((q) => {
    (q.images || []).forEach((img) => {
      const mid = img.mediaId || img.id;
      if (mid && !img.dataUrl && state.mediaStore[mid]?.dataUrl) {
        img.dataUrl = state.mediaStore[mid].dataUrl;
        updated = true;
      }
    });
  });

  if (updated) {
    renderQuestionsEditor();
    renderLiveReviewAdminUI();
  }
}

// =========================================================
// QR Code 產生與投影
// =========================================================
function getDefaultStudentUrl() {
  const url = new URL(window.location.href);
  url.hash = "";
  url.search = "";
  if (url.pathname.endsWith("admin.html")) {
    url.pathname = url.pathname.replace(/admin\.html$/, "index.html");
  } else if (!url.pathname.endsWith("/")) {
    url.pathname = url.pathname.replace(/[^/]+$/, "index.html");
  }
  return url.toString();
}

function renderQRCode(containerEl, urlText, size = 180) {
  containerEl.innerHTML = "";
  if (!urlText) return;
  if (window.QRCode) {
    new window.QRCode(containerEl, {
      text: urlText,
      width: size,
      height: size,
      colorDark: "#0f172a",
      colorLight: "#ffffff",
      correctLevel: window.QRCode.CorrectLevel.M
    });
  } else {
    containerEl.innerHTML = `<p class="card-subtitle">QR Code 套件載入中，請稍候...</p>`;
  }
}

function initQrCodeUI() {
  const defaultUrl = getDefaultStudentUrl();
  els.studentUrlInput.value = defaultUrl;
  renderQRCode(els.qrcodeCanvas, defaultUrl, 176);

  els.studentUrlInput.addEventListener("input", () => {
    renderQRCode(els.qrcodeCanvas, els.studentUrlInput.value.trim(), 176);
  });

  els.btnCopyUrl.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(els.studentUrlInput.value.trim());
      showToast("已複製考生測驗網址！");
    } catch {
      els.studentUrlInput.select();
      document.execCommand("copy");
      showToast("已複製考生測驗網址！");
    }
  });

  els.btnQrFullscreen.addEventListener("click", () => {
    const url = els.studentUrlInput.value.trim();
    const b = getBrandingFormValues();
    els.qrModalTitle.textContent = `${b.systemTitle}｜${b.title}`;
    if (els.qrModalInstructor) {
      els.qrModalInstructor.textContent = b.instructorName
        ? `👨‍⚕️ 本月授課／出題老師：${b.instructorName} ｜ 請掃碼選擇員編／學號報到`
        : "掃描後請先選擇自己的「員編／學號與姓名」報到，等待老師按開始";
    }
    els.qrModalUrl.textContent = url;
    renderQRCode(els.qrcodeFullscreenCanvas, url, 320);
    els.modalQrFullscreen.classList.remove("hidden");
  });

  els.btnCloseQrModal.addEventListener("click", () => {
    els.modalQrFullscreen.classList.add("hidden");
  });
}

// =========================================================
// 倒數計時器
// =========================================================
function updateAdminTimer() {
  if (state.timerInterval) {
    clearInterval(state.timerInterval);
    state.timerInterval = null;
  }

  if (state.exam?.status !== "active" || !state.exam?.endsAt) {
    els.adminTimerPill.classList.add("hidden");
    return;
  }

  els.adminTimerPill.classList.remove("hidden");
  const tick = () => {
    const endsMs =
      typeof state.exam.endsAt.toMillis === "function"
        ? state.exam.endsAt.toMillis()
        : Number(state.exam.endsAt);
    const diff = endsMs - (Date.now() + state.clockOffsetMs);
    if (diff <= 0) {
      els.adminTimerDisplay.textContent = "00:00 (已截止)";
      els.adminTimerPill.classList.add("timer-urgent");
      return;
    }
    const sec = Math.ceil(diff / 1000);
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    els.adminTimerDisplay.textContent = `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    els.adminTimerPill.classList.toggle("timer-urgent", sec <= 300);
  };
  tick();
  state.timerInterval = setInterval(tick, 1000);
}

// =========================================================
// 雲端資料即時同步與自動批改引擎
// =========================================================
function startRealtimeListeners() {
  stopRealtimeListeners();

  // 1. 監聽考試設定 exams/current
  const unsubExam = onSnapshot(doc(state.db, ...COLLECTIONS.EXAM_DOC), (snap) => {
    state.exam = snap.exists() ? snap.data() : null;
    syncExamControlsUI();
    renderProctoringTable();
    renderGradesTable();
    renderQuestionAnalytics();
    renderLiveReviewAdminUI();
    updateAdminTimer();
  });

  // 2. 監聽測驗後同步解答狀態 exam_public/live_review
  const unsubReview = onSnapshot(doc(state.db, ...COLLECTIONS.LIVE_REVIEW_DOC), (snap) => {
    if (snap.exists()) {
      const d = snap.data();
      state.reviewUI.active = Boolean(d.active);
      state.reviewUI.mode = d.mode === "all" ? "all" : "single";
      if (Number.isFinite(Number(d.currentIndex))) {
        state.reviewUI.currentIndex = Math.trunc(Number(d.currentIndex));
      }
      if (typeof d.revealAnswer === "boolean") state.reviewUI.revealAnswer = d.revealAnswer;
      if (typeof d.showStats === "boolean") state.reviewUI.showStats = d.showStats;
    } else {
      state.reviewUI.active = false;
    }
    els.adminLiveReviewPill?.classList.toggle("hidden", !state.reviewUI.active);
    renderLiveReviewAdminUI();
  });

  // 3. 載入題目、答案與臨床影像
  loadQuestionsAndKeyFromCloud();

  // 4. 監聽學生作答 submissions
  const unsubSubs = onSnapshot(collection(state.db, COLLECTIONS.SUBMISSIONS), (snap) => {
    const nextSubs = {};
    snap.forEach((d) => {
      nextSubs[d.id] = d.data();
    });
    state.submissions = nextSubs;
    renderProctoringTable();
    renderGradesTable();
    renderQuestionAnalytics();
    renderLiveReviewAdminUI();
    autoGradePendingSubmissions();
  });

  // 5. 監聽成績表 grades
  const unsubGrades = onSnapshot(collection(state.db, COLLECTIONS.GRADES), (snap) => {
    const nextGrades = {};
    snap.forEach((d) => {
      nextGrades[d.id] = d.data();
    });
    state.grades = nextGrades;
    renderProctoringTable();
    renderGradesTable();
    renderQuestionAnalytics();
    renderLiveReviewAdminUI();
  });

  // 6. 監聽出題老師獨立連結設定 exam_secret/lecturer_gate
  const unsubLecturerGate = onSnapshot(doc(state.db, ...COLLECTIONS.LECTURER_GATE_DOC), (snap) => {
    state.lecturerGate = snap.exists() ? snap.data() : null;
    renderLecturerLinkUI();
  });

  // 7. 監聽臨床影像即時畫筆標註 exam_public/live_annotations
  const unsubAnnotations = onSnapshot(doc(state.db, ...COLLECTIONS.LIVE_ANNOTATIONS_DOC), (snap) => {
    state.annotationsByMedia = snap.exists() && snap.data()?.byMedia ? snap.data().byMedia : {};
    redrawAdminAnnotationCanvases();
  });

  // 8. 監聽歷史月份封存庫 exam_archives
  const unsubArchives = onSnapshot(collection(state.db, COLLECTIONS.ARCHIVES), (snap) => {
    const list = [];
    snap.forEach((d) => list.push(d.data()));
    list.sort((a, b) => {
      const ta = a.archivedAt?.toMillis ? a.archivedAt.toMillis() : 0;
      const tb = b.archivedAt?.toMillis ? b.archivedAt.toMillis() : 0;
      return tb - ta || String(b.monthKey || "").localeCompare(String(a.monthKey || ""));
    });
    state.archives = list;
    renderArchivesListUI();
    if (state.activeArchiveId) {
      const found = state.archives.find((x) => x.archiveId === state.activeArchiveId);
      if (found) renderArchiveDetailPanel(found);
    }
  });

  state.unsubscribes.push(unsubExam, unsubReview, unsubSubs, unsubGrades, unsubLecturerGate, unsubAnnotations, unsubArchives);
}

function stopRealtimeListeners() {
  state.unsubscribes.forEach((u) => {
    try { u(); } catch { /* ignore */ }
  });
  state.unsubscribes = [];
}

function getAssignedQuestionsForStudent(studentId) {
  const pool =
    state.publicPaperQuestions.length > 0
      ? state.publicPaperQuestions
      : state.questions.filter((q) => q.selected !== false);
  const seedKey = String(state.exam?.startedAt?.seconds || "1");
  return selectQuestionsForStudent(pool, studentId, seedKey, {
    mcqDrawCount: state.exam?.mcqCount,
    essayDrawCount: state.exam?.essayCount,
    shuffleQuestions: state.exam?.shuffleQuestions !== false,
    shuffleOptions: state.exam?.shuffleOptions !== false
  });
}

function getAssignedQuestionIdsForStudent(studentId) {
  const assigned = getAssignedQuestionsForStudent(studentId);
  return assigned.length > 0 ? assigned.map((q) => q.id) : null;
}

function saveFullBankToLocalCache() {
  try {
    // 僅儲存輕量欄位至 localStorage，避免大型影像塞爆 5MB localStorage
    const lightQuestions = state.questions.map((q) => ({
      ...q,
      images: sanitizeQuestionImagesMeta(q.images)
    }));
    localStorage.setItem(
      STORAGE_KEY_FULL_BANK,
      JSON.stringify({
        questions: lightQuestions,
        mcqDrawCount: Number(els.mcqDrawCountInput?.value || 20),
        essayDrawCount: Number(els.essayDrawCountInput?.value || 2),
        savedAt: Date.now()
      })
    );
  } catch {
    // ignore
  }
}

async function loadQuestionsAndKeyFromCloud() {
  try {
    const [paperSnap, keySnap] = await Promise.all([
      getDoc(doc(state.db, ...COLLECTIONS.PUBLIC_PAPER_DOC)),
      getDoc(doc(state.db, ...COLLECTIONS.SECRET_KEY_DOC))
    ]);

    const publicQs = paperSnap.exists() ? paperSnap.data().questions || [] : [];
    const secretItems = keySnap.exists() ? keySnap.data().items || {} : {};
    state.publicPaperQuestions = publicQs;
    state.answerKey = keySnap.exists() ? keySnap.data() : { items: {} };

    let fullBankLoaded = false;
    try {
      const bankSnap = await getDoc(doc(state.db, ...COLLECTIONS.QUESTION_BANK_DOC));
      if (bankSnap.exists() && Array.isArray(bankSnap.data().questions) && bankSnap.data().questions.length > 0) {
        const bankData = bankSnap.data();
        state.questions = bankData.questions.map((q) => {
          const sec = secretItems[q.id] || {};
          return {
            ...q,
            selected: q.selected !== false,
            explanation: q.explanation || sec.explanation || "",
            referenceAnswer: q.referenceAnswer || sec.referenceAnswer || "",
            images: Array.isArray(q.images) ? q.images : []
          };
        });
        if (els.mcqDrawCountInput && Number.isFinite(Number(bankData.mcqDrawCount))) {
          els.mcqDrawCountInput.value = Number(bankData.mcqDrawCount);
        }
        if (els.essayDrawCountInput && Number.isFinite(Number(bankData.essayDrawCount))) {
          els.essayDrawCountInput.value = Number(bankData.essayDrawCount);
        }
        fullBankLoaded = true;
      }
    } catch {
      // fallback
    }

    if (!fullBankLoaded) {
      state.questions = publicQs.map((q) => {
        const secret = secretItems[q.id] || {};
        if (q.type === "mcq") {
          return {
            ...q,
            selected: true,
            correctKey: secret.correctKey || "",
            explanation: secret.explanation || "",
            images: Array.isArray(q.images) ? q.images : []
          };
        }
        return {
          ...q,
          selected: true,
          keywords: Array.isArray(secret.keywords) ? secret.keywords : [],
          referenceAnswer: secret.referenceAnswer || "",
          explanation: secret.explanation || "",
          rounding: secret.rounding || "round1",
          images: Array.isArray(q.images) ? q.images : []
        };
      });
      if (els.mcqDrawCountInput && Number(state.exam?.mcqCount) > 0) {
        els.mcqDrawCountInput.value = Number(state.exam.mcqCount);
      }
      if (els.essayDrawCountInput && Number(state.exam?.essayCount) > 0) {
        els.essayDrawCountInput.value = Number(state.exam.essayCount);
      }
    }

    if (state.questions.length > 30) {
      state.compactMode = true;
    }

    renderQuestionsEditor();
    renderProctoringTable();
    renderGradesTable();
    renderQuestionAnalytics();
    renderLiveReviewAdminUI();
    autoGradePendingSubmissions();
    ensureQuestionImagesHydrated(state.questions);
  } catch (err) {
    console.error("讀取題庫與答案失敗：", err);
    showToast(`讀取題庫失敗：${err.message}`, "danger");
  }
}

const gradingInFlight = new Set();
async function autoGradePendingSubmissions() {
  if (!state.answerKey || !state.answerKey.items || Object.keys(state.answerKey.items).length === 0) {
    return;
  }

  for (const [studentId, sub] of Object.entries(state.submissions)) {
    if (sub.status !== "submitted") continue;
    if (gradingInFlight.has(studentId)) continue;

    const existingGrade = state.grades[studentId];
    const subTimeMs = sub.submittedAt?.toMillis ? sub.submittedAt.toMillis() : 0;
    const gradedSubTimeMs = existingGrade?.gradedSubmissionMs || 0;

    if (!existingGrade || (subTimeMs > 0 && subTimeMs > gradedSubTimeMs)) {
      gradingInFlight.add(studentId);
      try {
        await computeAndSaveGrade(studentId, sub, existingGrade?.manualOverrides || {});
      } catch (err) {
        console.error(`自動批改 ${studentId} 失敗：`, err);
      } finally {
        gradingInFlight.delete(studentId);
      }
    }
  }
}

function isAllowStudentViewScore() {
  return els.optAllowViewScore ? els.optAllowViewScore.checked : true;
}

function isAllowStudentViewWrongAnswers() {
  return els.optAllowViewWrong ? els.optAllowViewWrong.checked : true;
}

async function computeAndSaveGrade(studentId, submission, manualOverrides = {}) {
  const assignedQuestions = getAssignedQuestionsForStudent(studentId);
  const assignedIds = assignedQuestions.length > 0 ? assignedQuestions.map((q) => q.id) : null;
  const result = gradeFullSubmission(submission, state.answerKey, manualOverrides, assignedIds);
  const subTimeMs = submission.submittedAt?.toMillis ? submission.submittedAt.toMillis() : Date.now();

  await setDoc(doc(state.db, COLLECTIONS.GRADES, studentId), {
    studentId,
    studentName: submission.studentName || "",
    mcqScore: result.mcqScore,
    mcqMax: result.mcqMax,
    mcqCorrectCount: result.mcqCorrectCount,
    mcqTotalCount: result.mcqTotalCount,
    essayAutoScore: result.essayAutoScore,
    essayScore: result.essayScore,
    essayMax: result.essayMax,
    totalScore: result.totalScore,
    totalMax: result.totalMax,
    breakdown: result.breakdown,
    manualOverrides,
    gradedSubmissionMs: subTimeMs,
    gradedAt: serverTimestamp()
  });

  if (submission?.status === "submitted" && submission?.ownerUid) {
    try {
      const studentPayload = buildStudentResultPayload(
        submission,
        result,
        assignedQuestions,
        state.answerKey,
        { includeWrongAnswers: isAllowStudentViewWrongAnswers() }
      );
      await setDoc(doc(state.db, COLLECTIONS.STUDENT_RESULTS, studentId), {
        ...studentPayload,
        updatedAt: serverTimestamp()
      });
    } catch (resErr) {
      console.warn(`同步考生 ${studentId} 個人成績卡略過：`, resErr?.code || resErr?.message);
    }
  }
}

async function syncAllSubmittedStudentResults() {
  if (!state.answerKey || Object.keys(state.answerKey.items || {}).length === 0) return;
  for (const [sid, sub] of Object.entries(state.submissions)) {
    if (sub?.status !== "submitted") continue;
    try {
      await computeAndSaveGrade(sid, sub, state.grades[sid]?.manualOverrides || {});
    } catch (err) {
      console.warn(`同步 ${sid} 成績卡失敗：`, err);
    }
  }
}

// =========================================================
// TAB 1 UI：標題設定、考場狀態與即時監考
// =========================================================
function syncExamControlsUI() {
  const exam = state.exam;
  const statusMap = {
    draft: { label: "草稿（未開放）", cls: "badge-neutral" },
    waiting: { label: "開放報到中（等待開考）", cls: "badge-info" },
    active: { label: "🟢 測驗進行中", cls: "badge-success" },
    ended: { label: "⏹ 測驗已結束", cls: "badge-danger" }
  };

  const info = statusMap[exam?.status || "draft"] || statusMap.draft;
  els.examStatusBadge.textContent = info.label;
  els.examStatusBadge.className = `badge ${info.cls}`;

  if (exam) {
    if (els.systemTitleInput && document.activeElement !== els.systemTitleInput && exam.systemTitle) {
      els.systemTitleInput.value = exam.systemTitle;
    }
    if (els.examTitleInput && document.activeElement !== els.examTitleInput && exam.title) {
      els.examTitleInput.value = exam.title;
    }
    if (els.instructorNameInput && document.activeElement !== els.instructorNameInput && exam.instructorName !== undefined) {
      els.instructorNameInput.value = exam.instructorName || "";
    }
    if (els.titleAlignSelect && document.activeElement !== els.titleAlignSelect && exam.titleAlign) {
      els.titleAlignSelect.value = exam.titleAlign;
    }
    if (document.activeElement !== els.examDurationInput && exam.durationMinutes) {
      els.examDurationInput.value = exam.durationMinutes;
    }
    els.optShuffleQuestions.checked = exam.shuffleQuestions !== false;
    els.optShuffleOptions.checked = exam.shuffleOptions !== false;
    els.optSingleMode.checked = Boolean(exam.singleQuestionMode);
    if (els.optAllowViewScore) {
      els.optAllowViewScore.checked = exam.allowStudentViewScore !== false;
    }
    if (els.optAllowViewWrong) {
      els.optAllowViewWrong.checked = exam.allowStudentViewWrongAnswers !== false;
      els.optAllowViewWrong.disabled = !els.optAllowViewScore?.checked;
    }

    if (document.activeElement !== els.rosterTextarea && Array.isArray(exam.roster)) {
      els.rosterTextarea.value = exam.roster.map((s) => `${s.id} ${s.name}`).join("\n");
      els.rosterCountHint.textContent = `已辨識 ${exam.roster.length} 位學員`;
    }
    renderRosterTableUI(Array.isArray(exam.roster) ? exam.roster : []);

    applyAdminHeaderBranding({
      systemTitle: exam.systemTitle || DEFAULT_SYSTEM_TITLE,
      title: exam.title || DEFAULT_EXAM_TITLE,
      instructorName: exam.instructorName || "",
      titleAlign: exam.titleAlign || "left"
    });
  } else {
    applyAdminHeaderBranding(getBrandingFormValues());
  }
}

function renderProctoringTable() {
  const roster = state.exam?.roster || [];
  const totalQ = state.exam?.questionCount || state.questions.filter((q) => q.selected !== false).length || 0;

  let activeCount = 0;
  let submittedCount = 0;
  let alertCount = 0;

  if (roster.length === 0) {
    els.proctorTableBody.innerHTML = `<tr><td colspan="7" style="text-align:center; color:var(--text-muted);">請先至「👥 學員名單」分頁匯入應考住院醫師／專科護理師名單</td></tr>`;
    els.statTotalStudents.textContent = "0";
    els.statActiveStudents.textContent = "0";
    els.statSubmittedStudents.textContent = "0";
    els.statAlertStudents.textContent = "0";
    return;
  }

  const rowsHtml = roster
    .map((student) => {
      const sub = state.submissions[student.id];
      const grade = state.grades[student.id];

      let statusBadge = `<span class="badge badge-neutral">尚未入場</span>`;
      if (sub?.status === "waiting") {
        activeCount += 1;
        statusBadge = `<span class="badge badge-info">等待開考</span>`;
      } else if (sub?.status === "in_progress") {
        activeCount += 1;
        statusBadge = `<span class="badge badge-warning">作答中</span>`;
      } else if (sub?.status === "submitted") {
        submittedCount += 1;
        statusBadge = `<span class="badge badge-success">已交卷</span>`;
      }

      const answeredCount = sub?.answers
        ? Object.values(sub.answers).filter((v) => typeof v === "string" && v.trim().length > 0).length
        : 0;

      const blurCount = Number(sub?.blurCount || 0);
      const blurSecs = Number(sub?.blurTotalSeconds || 0);
      const blurEvents = Array.isArray(sub?.blurEvents) ? sub.blurEvents : [];
      const isCurrentlyAway =
        sub?.status !== "submitted" &&
        blurEvents.length > 0 &&
        Boolean(blurEvents[blurEvents.length - 1]?.ongoing);
      const hasAlert = blurCount > 0 || isCurrentlyAway;
      if (hasAlert) alertCount += 1;

      const blurHtml = isCurrentlyAway
        ? `<span class="badge badge-away-live">🚨 正在離開畫面中！（第 ${blurCount} 次）</span>`
        : hasAlert
          ? `<span class="badge badge-danger">🚨 離頁 ${blurCount} 次（共 ${blurSecs} 秒）</span>`
          : sub
            ? `<span class="badge badge-success">正常</span>`
            : `<span style="color:var(--text-muted);">--</span>`;

      let scoreHtml = `<span style="color:var(--text-muted);">--</span>`;
      if (sub?.status === "submitted" && grade) {
        scoreHtml = `<strong>${grade.totalScore}</strong> / ${grade.totalMax}`;
      } else if (sub && state.answerKey && Object.keys(state.answerKey.items || {}).length > 0) {
        const assignedIds = getAssignedQuestionIdsForStudent(student.id);
        const live = gradeFullSubmission(sub, state.answerKey, grade?.manualOverrides || {}, assignedIds);
        scoreHtml =
          sub.status === "submitted"
            ? `<strong>${live.totalScore}</strong> / ${live.totalMax}`
            : `<span class="badge badge-info">暫計 ${live.totalScore} / ${live.totalMax}</span>`;
      } else if (sub?.status === "submitted") {
        scoreHtml = `<span class="badge badge-warning">計分中...</span>`;
      }

      return `
        <tr class="${hasAlert ? "row-alert" : ""}">
          <td><strong>${escapeHtml(student.id)}</strong></td>
          <td>${escapeHtml(student.name)}</td>
          <td>${statusBadge}</td>
          <td>${sub ? `${answeredCount} / ${totalQ}` : "--"}</td>
          <td>${blurHtml}</td>
          <td>${scoreHtml}</td>
          <td>
            <div style="display:flex; gap:6px; flex-wrap:wrap;">
              ${sub ? `<button type="button" class="btn btn-secondary btn-sm btn-view-detail" data-sid="${escapeHtml(student.id)}">檢視明細</button>` : ""}
              ${sub ? `<button type="button" class="btn btn-danger btn-sm btn-unlock-device" data-sid="${escapeHtml(student.id)}" data-sname="${escapeHtml(student.name)}" title="強制登出該員目前裝置連線並解除鎖定，讓真人學員於考試期間可立即重新登入">🔄 強制登出／重登</button>` : ""}
            </div>
          </td>
        </tr>
      `;
    })
    .join("");

  els.proctorTableBody.innerHTML = rowsHtml;
  els.statTotalStudents.textContent = String(roster.length);
  els.statActiveStudents.textContent = String(activeCount);
  els.statSubmittedStudents.textContent = String(submittedCount);
  els.statAlertStudents.textContent = String(alertCount);

  els.proctorTableBody.querySelectorAll(".btn-view-detail").forEach((btn) => {
    btn.addEventListener("click", () => openStudentDetailModal(btn.dataset.sid));
  });

  els.proctorTableBody.querySelectorAll(".btn-unlock-device").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const sid = btn.dataset.sid;
      const sname = btn.dataset.sname || "";
      const label = sname ? `${sid} ${sname}` : sid;
      const ok = confirm(
        `確定要強制登出「${label}」目前的裝置連線嗎？\n\n執行後：\n1. 原先登入的手機／瀏覽器會立即被踢回報到畫面。\n2. 該學員的裝置鎖定與作答暫存將重設，真人學員可於考試期間立即重新輸入員工編號登入作答。`
      );
      if (!ok) return;
      try {
        await deleteDoc(doc(state.db, COLLECTIONS.SUBMISSIONS, sid));
        await deleteDoc(doc(state.db, COLLECTIONS.GRADES, sid));
        try {
          await deleteDoc(doc(state.db, COLLECTIONS.STUDENT_RESULTS, sid));
        } catch {
          // ignore
        }
        showToast(`已強制登出「${label}」，原裝置已踢出，該員現在可立即重新登入！`, "warning");
      } catch (err) {
        showToast(`強制登出失敗：${err.message}`, "danger");
      }
    });
  });
}

async function saveExamMetaPatch(patch) {
  const durationMinutes = Math.max(1, Math.min(300, Number(els.examDurationInput.value) || 50));
  const branding = getBrandingFormValues();
  const baseData = {
    systemTitle: branding.systemTitle,
    title: branding.title,
    instructorName: branding.instructorName,
    titleAlign: branding.titleAlign,
    durationMinutes,
    status: state.exam?.status || "draft",
    shuffleQuestions: els.optShuffleQuestions.checked,
    shuffleOptions: els.optShuffleOptions.checked,
    singleQuestionMode: els.optSingleMode.checked,
    allowStudentViewScore: isAllowStudentViewScore(),
    allowStudentViewWrongAnswers: isAllowStudentViewScore() && isAllowStudentViewWrongAnswers(),
    updatedAt: serverTimestamp(),
    ...patch
  };
  await setDoc(doc(state.db, ...COLLECTIONS.EXAM_DOC), baseData, { merge: true });
}

async function turnOffLiveReviewSilently() {
  try {
    const offPayload = buildLiveReviewPayload({ active: false });
    await setDoc(doc(state.db, ...COLLECTIONS.LIVE_REVIEW_DOC), {
      ...offPayload,
      updatedAt: serverTimestamp()
    });
    await setDoc(doc(state.db, ...COLLECTIONS.LIVE_ANNOTATIONS_DOC), {
      byMedia: {},
      updatedAt: serverTimestamp()
    });
    state.reviewUI.active = false;
  } catch {
    // ignore if doc doesn't exist yet
  }
}

function generateSecureLecturerToken() {
  const bytes = new Uint8Array(16);
  if (window.crypto?.getRandomValues) {
    window.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `lec_${hex}`;
}

function getLecturerBaseUrl() {
  const url = new URL(window.location.href);
  url.hash = "";
  url.search = "";
  if (url.pathname.endsWith("admin.html")) {
    url.pathname = url.pathname.replace(/admin\.html$/, "lecturer.html");
  } else if (!url.pathname.endsWith("/")) {
    url.pathname = url.pathname.replace(/[^/]+$/, "lecturer.html");
  } else {
    url.pathname += "lecturer.html";
  }
  return url.toString();
}

function renderLecturerLinkUI() {
  if (!els.lecturerUrlInput || !els.lecturerGateBadge) return;
  const gate = state.lecturerGate;
  if (!gate || !gate.token) {
    els.lecturerGateBadge.textContent = "尚未產生";
    els.lecturerGateBadge.className = "badge badge-neutral";
    els.lecturerUrlInput.value = "";
    els.btnToggleLecturerGate?.classList.add("hidden");
    els.btnOpenLecturerUrl?.classList.add("hidden");
    return;
  }

  const fullUrl = `${getLecturerBaseUrl()}?token=${encodeURIComponent(gate.token)}`;
  els.lecturerUrlInput.value = fullUrl;
  const enabled = Boolean(gate.enabled);
  els.lecturerGateBadge.textContent = enabled ? "🟢 已啟用" : "⏸️ 已停用";
  els.lecturerGateBadge.className = `badge ${enabled ? "badge-success" : "badge-warning"}`;

  if (els.btnToggleLecturerGate) {
    els.btnToggleLecturerGate.classList.remove("hidden");
    els.btnToggleLecturerGate.textContent = enabled ? "⏸️ 停用連結" : "▶️ 重新啟用";
  }
  if (els.btnOpenLecturerUrl) {
    els.btnOpenLecturerUrl.href = fullUrl;
    els.btnOpenLecturerUrl.classList.toggle("hidden", !enabled);
  }
}

function initLecturerLinkUI() {
  els.btnRegenLecturerUrl?.addEventListener("click", async () => {
    if (state.lecturerGate?.token) {
      const ok = confirm("確定要重新產生「出題老師專屬連結」嗎？\n\n原本發出去的舊連結將會立即失效，確保下個月更換老師時權限隔離。");
      if (!ok) return;
    }
    try {
      const token = generateSecureLecturerToken();
      await setDoc(doc(state.db, ...COLLECTIONS.LECTURER_GATE_DOC), {
        token,
        enabled: true,
        updatedAt: serverTimestamp()
      });
      showToast("🔗 已產生全新的出題老師專屬獨立連結！可直接點「複製」傳給本月出題老師。");
    } catch (err) {
      showToast(`產生出題老師連結失敗：${err.message}`, "danger");
    }
  });

  els.btnToggleLecturerGate?.addEventListener("click", async () => {
    if (!state.lecturerGate?.token) return;
    const nextEnabled = !state.lecturerGate.enabled;
    try {
      await setDoc(doc(state.db, ...COLLECTIONS.LECTURER_GATE_DOC), {
        token: state.lecturerGate.token,
        enabled: nextEnabled,
        updatedAt: serverTimestamp()
      });
      showToast(nextEnabled ? "▶️ 已重新啟用出題老師獨立連結" : "⏸️ 已暫時停用出題老師獨立連結", nextEnabled ? "success" : "warning");
    } catch (err) {
      showToast(`切換連結狀態失敗：${err.message}`, "danger");
    }
  });

  els.btnCopyLecturerUrl?.addEventListener("click", async () => {
    const url = els.lecturerUrlInput?.value.trim();
    if (!url) {
      alert("請先點擊「🔗 產生／重新產生連結」！");
      return;
    }
    try {
      await navigator.clipboard.writeText(url);
      showToast("📋 已複製出題老師專屬獨立連結！");
    } catch {
      els.lecturerUrlInput.select();
      document.execCommand("copy");
      showToast("📋 已複製出題老師專屬獨立連結！");
    }
  });
}

els.btnSaveBranding?.addEventListener("click", async () => {
  try {
    const branding = getBrandingFormValues();
    applyAdminHeaderBranding(branding);
    await saveExamMetaPatch({});
    showToast("✅ 已套用標題、本月授課老師與版面位置設定！考生端畫面已同步更新。");
  } catch (err) {
    showToast(`儲存標題設定失敗：${err.message}`, "danger");
  }
});

els.titleAlignSelect?.addEventListener("change", () => {
  applyAdminHeaderBranding(getBrandingFormValues());
});

els.btnOpenWaiting.addEventListener("click", async () => {
  if ((state.exam?.roster || []).length === 0) {
    alert("請先至「👥 學員名單」分頁設定並儲存應考名單！");
    return;
  }
  if (state.questions.length === 0) {
    alert("請先至「📝 題庫匯入與臨床影像」建立並儲存考卷題目！");
    return;
  }
  try {
    await turnOffLiveReviewSilently();
    await saveExamMetaPatch({ status: "waiting", startedAt: null, endsAt: null });
    showToast("已開放報到！請投影 QR Code 讓學員掃碼選姓名進入等待室。");
  } catch (err) {
    showToast(`操作失敗：${err.message}`, "danger");
  }
});

els.btnStartExam.addEventListener("click", async () => {
  if (state.questions.length === 0) {
    alert("目前雲端尚無考卷題目，請先儲存題庫！");
    return;
  }
  const durationMinutes = Math.max(1, Math.min(300, Number(els.examDurationInput.value) || 50));
  const ok = confirm(`確定要立即「開始考試」嗎？\n限時 ${durationMinutes} 分鐘，全部已報到學員的手機將立刻顯示考題並開始倒數。`);
  if (!ok) return;

  try {
    await turnOffLiveReviewSilently();
    const writeStartMs = Date.now();
    const initialEndsAt = Timestamp.fromMillis(writeStartMs + state.clockOffsetMs + durationMinutes * 60 * 1000);
    await saveExamMetaPatch({
      status: "active",
      startedAt: serverTimestamp(),
      endsAt: initialEndsAt
    });
    const writeEndMs = Date.now();

    try {
      const freshSnap = await getDoc(doc(state.db, ...COLLECTIONS.EXAM_DOC));
      const serverStartTs = freshSnap.exists() ? freshSnap.data()?.startedAt : null;
      if (serverStartTs && typeof serverStartTs.toMillis === "function") {
        const localMidMs = Math.round((writeStartMs + writeEndMs) / 2);
        const offset = serverStartTs.toMillis() - localMidMs;
        if (Math.abs(offset) < 86400000) {
          state.clockOffsetMs = Math.abs(offset) > 2000 ? offset : 0;
        }
        const exactEndsMs = serverStartTs.toMillis() + durationMinutes * 60 * 1000;
        if (Math.abs(exactEndsMs - initialEndsAt.toMillis()) > 2000) {
          await updateDoc(doc(state.db, ...COLLECTIONS.EXAM_DOC), {
            endsAt: Timestamp.fromMillis(exactEndsMs),
            updatedAt: serverTimestamp()
          });
        }
      }
    } catch (syncErr) {
      console.warn("伺服器時間微調略過：", syncErr);
    }

    showToast(`🟢 測驗已正式開始！限時 ${durationMinutes} 分鐘（已與雲端時間同步）。`);
  } catch (err) {
    showToast(`開始測驗失敗：${err.message}`, "danger");
  }
});

async function extendExamTime(extraMinutes) {
  if (state.exam?.status !== "active" || !state.exam?.endsAt) {
    alert("僅能在「測驗進行中」延長時間。");
    return;
  }
  try {
    const currentEndsMs = state.exam.endsAt.toMillis();
    const baseMs = Math.max(currentEndsMs, Date.now() + state.clockOffsetMs);
    const newEndsAt = Timestamp.fromMillis(baseMs + extraMinutes * 60 * 1000);
    await updateDoc(doc(state.db, ...COLLECTIONS.EXAM_DOC), {
      endsAt: newEndsAt,
      updatedAt: serverTimestamp()
    });
    showToast(`已延長測驗時間 +${extraMinutes} 分鐘，考生端倒數已同步更新。`);
  } catch (err) {
    showToast(`延長時間失敗：${err.message}`, "danger");
  }
}

els.btnExtend5.addEventListener("click", () => extendExamTime(5));
els.btnExtend10.addEventListener("click", () => extendExamTime(10));

els.btnEndExam.addEventListener("click", async () => {
  const ok = confirm("確定要立即「結束考試」嗎？\n尚未交卷的學員畫面將自動強制交卷。");
  if (!ok) return;
  try {
    await saveExamMetaPatch({ status: "ended" });
    showToast("⏹ 已結束測驗，所有考生端已鎖定交卷。您可點「📖 測驗後同步解答」開始逐題講解！", "warning");
  } catch (err) {
    showToast(`結束測驗失敗：${err.message}`, "danger");
  }
});

els.btnQuickGoLiveReview?.addEventListener("click", () => {
  switchTab("review");
});

els.btnResetExam.addEventListener("click", async () => {
  const ok = confirm(
    "⚠️ 警告：這將清空所有學員的作答紀錄與成績、關閉同步解答，並把考場重設為「草稿」狀態（題庫、臨床影像與學員名單皆會保留）。\n\n通常用於「考前測試完畢」或「下個月新教案開考前」。確定要清空嗎？"
  );
  if (!ok) return;

  try {
    await turnOffLiveReviewSilently();
    const batch = writeBatch(state.db);
    Object.keys(state.submissions).forEach((sid) => {
      batch.delete(doc(state.db, COLLECTIONS.SUBMISSIONS, sid));
      batch.delete(doc(state.db, COLLECTIONS.STUDENT_RESULTS, sid));
    });
    Object.keys(state.grades).forEach((sid) => {
      batch.delete(doc(state.db, COLLECTIONS.GRADES, sid));
      batch.delete(doc(state.db, COLLECTIONS.STUDENT_RESULTS, sid));
    });
    batch.set(
      doc(state.db, ...COLLECTIONS.EXAM_DOC),
      { status: "draft", startedAt: null, endsAt: null, updatedAt: serverTimestamp() },
      { merge: true }
    );
    await batch.commit();
    showToast("已清空所有作答紀錄與成績，題庫與學員名單已安全保留。");
  } catch (err) {
    showToast(`清空失敗：${err.message}`, "danger");
  }
});

// =========================================================
// TAB 2 UI：Gemini AI 多格式匯入、臨床影像掛載與題庫編輯器
// =========================================================
function renderExtractedMediaTray() {
  if (!els.extractedMediaTray || !els.extractedMediaList) return;
  if (!state.extractedMediaPool || state.extractedMediaPool.length === 0) {
    els.extractedMediaTray.classList.add("hidden");
    return;
  }
  els.extractedMediaTray.classList.remove("hidden");
  els.extractedMediaCount.textContent = `${state.extractedMediaPool.length} 張`;
  els.extractedMediaList.innerHTML = state.extractedMediaPool
    .map(
      (m, idx) => `
      <div class="q-media-thumb-item" style="width:170px;">
        <div class="q-media-thumb-preview" data-pool-idx="${idx}" title="點擊放大檢視">
          <img src="${m.dataUrl}" alt="${escapeHtml(m.label)}" />
        </div>
        <div class="q-media-thumb-controls">
          <span class="badge badge-info" style="justify-content:center;">#${idx + 1} ${escapeHtml(m.tag)}</span>
          <div style="font-size:0.76rem; color:var(--text-muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(m.label)}">${escapeHtml(m.label)}</div>
        </div>
      </div>
    `
    )
    .join("");

  els.extractedMediaList.querySelectorAll(".q-media-thumb-preview").forEach((el) => {
    el.addEventListener("click", () => {
      const m = state.extractedMediaPool[Number(el.dataset.poolIdx)];
      if (m) openImageLightbox(m.dataUrl, m.tag, m.label);
    });
  });
}

async function attachFilesToQuestion(qIdx, fileList) {
  const q = state.questions[qIdx];
  if (!q || !fileList || fileList.length === 0) return;
  if (!Array.isArray(q.images)) q.images = [];

  for (const file of Array.from(fileList)) {
    try {
      showToast(`⏳ 正在處理臨床影像：${file.name}...`, "info");
      const media = await processClinicalImageFile(file);
      state.mediaStore[media.mediaId] = {
        mediaId: media.mediaId,
        dataUrl: media.dataUrl,
        label: media.label,
        tag: media.tag
      };
      q.images.push({
        mediaId: media.mediaId,
        label: media.label,
        tag: media.tag,
        dataUrl: media.dataUrl
      });
      showToast(`✅ 已附加臨床影像「${media.label}」（${media.tag}）至第 ${qIdx + 1} 題！記得按「儲存考卷與影像至雲端」。`);
    } catch (err) {
      showToast(`影像處理失敗（${file.name}）：${err.message}`, "danger");
    }
  }
  saveFullBankToLocalCache();
  renderQuestionsEditor();
}

function initAiImporterUI() {
  const savedKey = localStorage.getItem(STORAGE_KEY_GEMINI) || "";
  els.geminiApiKey.value = savedKey;
  els.geminiApiKey.addEventListener("change", () => {
    localStorage.setItem(STORAGE_KEY_GEMINI, els.geminiApiKey.value.trim());
  });

  const addFiles = (fileList) => {
    for (const f of Array.from(fileList || [])) {
      if (!state.selectedFiles.some((existing) => existing.name === f.name && existing.size === f.size)) {
        state.selectedFiles.push(f);
      }
    }
    renderFileChips();
  };

  els.fileDropzone.addEventListener("click", () => els.fileInput.click());
  els.fileInput.addEventListener("change", (e) => {
    addFiles(e.target.files);
    els.fileInput.value = "";
  });

  els.fileDropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    els.fileDropzone.classList.add("dragover");
  });
  els.fileDropzone.addEventListener("dragleave", () => {
    els.fileDropzone.classList.remove("dragover");
  });
  els.fileDropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    els.fileDropzone.classList.remove("dragover");
    addFiles(e.dataTransfer.files);
  });

  // 單題附加影像選擇器
  els.singleQImageInput?.addEventListener("change", async (e) => {
    const qIdx = state.pendingImageUploadQIdx;
    const files = e.target.files;
    if (qIdx !== null && qIdx >= 0 && files && files.length > 0) {
      await attachFilesToQuestion(qIdx, files);
    }
    state.pendingImageUploadQIdx = null;
    els.singleQImageInput.value = "";
  });

  els.btnRunAiImport.addEventListener("click", async () => {
    const apiKey = els.geminiApiKey.value.trim();
    localStorage.setItem(STORAGE_KEY_GEMINI, apiKey);

    els.aiImportStatus.className = "alert alert-info";
    els.aiImportStatus.classList.remove("hidden");
    els.aiImportStatus.textContent = "準備開始解析教案檔案與臨床影像...";
    els.btnRunAiImport.disabled = true;

    try {
      const result = await parseExamFilesWithGemini({
        apiKey,
        model: els.geminiModelSelect ? els.geminiModelSelect.value : "auto",
        files: state.selectedFiles,
        extraText: els.extraImportText.value,
        defaultMcqPoints: Number(els.defaultMcqPoints.value) || 4,
        defaultEssayPoints: Number(els.defaultEssayPoints.value) || 6,
        autoGenerateExplanations: els.optAiExplanation ? els.optAiExplanation.checked : true,
        onProgress: (msg) => {
          els.aiImportStatus.textContent = msg;
        }
      });

      if (result.examTitle && !els.optAppendImport?.checked) {
        els.examTitleInput.value = result.examTitle;
      }
      if (result.instructorName && els.instructorNameInput && !els.instructorNameInput.value.trim()) {
        els.instructorNameInput.value = result.instructorName;
      }

      if (Array.isArray(result.extractedMediaPool) && result.extractedMediaPool.length > 0) {
        result.extractedMediaPool.forEach((m) => {
          state.mediaStore[m.mediaId] = {
            mediaId: m.mediaId,
            dataUrl: m.dataUrl,
            label: m.label,
            tag: m.tag
          };
        });
        state.extractedMediaPool = els.optAppendImport?.checked
          ? [...state.extractedMediaPool, ...result.extractedMediaPool]
          : result.extractedMediaPool;
        renderExtractedMediaTray();
      }

      const incoming = result.questions.map((q, idx) => ({
        ...q,
        id: `q_${Date.now()}_${idx + 1}`,
        selected: true
      }));

      if (els.optAppendImport?.checked && state.questions.length > 0) {
        state.questions = [...state.questions, ...incoming];
      } else {
        state.questions = incoming;
      }

      if (state.questions.length > 30) {
        state.compactMode = true;
      }
      saveFullBankToLocalCache();
      renderQuestionsEditor();

      const mcqCnt = incoming.filter((q) => q.type === "mcq").length;
      const essayCnt = incoming.filter((q) => q.type === "essay").length;
      const imgBoundCnt = incoming.filter((q) => Array.isArray(q.images) && q.images.length > 0).length;
      els.aiImportStatus.className = "alert alert-success";
      els.aiImportStatus.textContent =
        `✅ AI 解析完成（模型：${result.usedModel}）！萃取 ${mcqCnt} 題選擇題、${essayCnt} 題問答題` +
        (imgBoundCnt > 0 ? `，並自動配對 ${imgBoundCnt} 題臨床影像` : "") +
        `（目前題庫總計 ${state.questions.length} 題）。` +
        (result.notes ? ` 備註：${result.notes}` : "") +
        ` 請檢查題目、影像與詳解後，按下「💾 儲存考卷與影像至雲端」。`;
    } catch (err) {
      els.aiImportStatus.className = "alert alert-danger";
      els.aiImportStatus.textContent = `❌ ${err.message}`;
    } finally {
      els.btnRunAiImport.disabled = false;
    }
  });

  // 載入住院醫師／專科護理師臨床教案範例（含 EKG / CXR 影像與詳解！）
  els.btnLoadSample.addEventListener("click", () => {
    if (state.questions.length > 0 && !confirm("載入範例將覆蓋目前畫面上尚未儲存的題目，確定繼續嗎？")) {
      return;
    }
    const mcqPts = Number(els.defaultMcqPoints.value) || 4;
    const essayPts = Number(els.defaultEssayPoints.value) || 6;

    const ekgMediaId = generateMediaId();
    const ekgUrl = createSampleEkgDataUrl();
    state.mediaStore[ekgMediaId] = {
      mediaId: ekgMediaId,
      dataUrl: ekgUrl,
      label: "Case 1 — 12-Lead ECG (Inferior Lead Strip)",
      tag: "EKG 心電圖"
    };

    const cxrMediaId = generateMediaId();
    const cxrUrl = createSampleCxrDataUrl();
    state.mediaStore[cxrMediaId] = {
      mediaId: cxrMediaId,
      dataUrl: cxrUrl,
      label: "Case 2 — Portable Supine Chest X-Ray",
      tag: "CXR 胸部X光"
    };

    state.questions = [
      {
        id: "q_sample_1",
        order: 1,
        type: "mcq",
        selected: true,
        stem: "62 歲男性因突發胸悶、冒冷汗 40 分鐘至急診就醫，血壓 86/54 mmHg、心跳 76 bpm，12 導程心電圖（EKG）如下圖所示（Lead II/III/aVF 顯著 ST 段上升伴隨 V1–V3 鏡像 ST 段下降）。下列初期臨床處置何者最為適當且應避免致命風險？",
        images: [
          {
            mediaId: ekgMediaId,
            label: "Case 1 — 12-Lead ECG (Inferior STEMI Strip)",
            tag: "EKG 心電圖",
            dataUrl: ekgUrl
          }
        ],
        options: [
          { key: "A", text: "立即舌下給予 Nitroglycerin (NTG) 0.6 mg 緩解胸痛，每 5 分鐘重複給藥" },
          { key: "B", text: "優先加做右側心電圖（V3R、V4R）評估是否合併右心室梗塞，給予雙重抗血小板藥物並啟動緊急 Primary PCI" },
          { key: "C", text: "因心跳正常，應立即靜脈推注 Metoprolol 5 mg 降低心肌耗氧量" },
          { key: "D", text: "等待第二次 Troponin-I 追蹤上升後再會診心臟內科啟動心導管" }
        ],
        correctKey: "B",
        explanation:
          "【臨床解析】心電圖呈現 Lead II、III、aVF 典型凸向上 ST 段上升（Inferior STEMI）且合併低血壓（86/54 mmHg），高度懷疑合併右心室梗塞（RV infarction，約佔下壁心肌梗塞 30~50%）。此時右心極度依賴前負荷（Preload），嚴禁給予硝酸鹽類（NTG）或利尿劑，否則會導致嚴重低血壓休克！應立即加做 V4R 確認、適當輸液維持前負荷、給予 DAPT 並即刻啟動 Primary PCI（Door-to-Balloon < 90 分鐘）。",
        points: mcqPts
      },
      {
        id: "q_sample_2",
        order: 2,
        type: "mcq",
        selected: true,
        stem: "45 歲車禍外傷病人插管使用正壓呼吸器後，突然出現 SpO2 掉至 82%、血壓 72/44 mmHg、頸靜脈怒張，右側呼吸音消失。床邊胸部 X 光（CXR）表現如下示意圖（右側肺野無肺紋透亮黑區、氣管與縱膈腔明顯向左偏移）。最優先之救命處置為何？",
        images: [
          {
            mediaId: cxrMediaId,
            label: "Case 2 — Portable CXR (Right Hyperlucent Hemithorax & Mediastinal Shift)",
            tag: "CXR 胸部X光",
            dataUrl: cxrUrl
          }
        ],
        options: [
          { key: "A", text: "立即於右側實施針刺減壓（Needle decompression）或手指胸廓造口術，隨後置入胸管（Chest tube）" },
          { key: "B", text: "立即調高呼吸器 PEEP 至 15 cmH2O 以撐開塌陷肺葉" },
          { key: "C", text: "先安排胸部電腦斷層（Chest CT）確認氣胸體積百分比再決定是否引流" },
          { key: "D", text: "將氣管內管再往深處推進 4 公分並給予高劑量升壓劑" }
        ],
        correctKey: "A",
        explanation:
          "【臨床解析】正壓通氣病人突發低血氧、阻塞性休克（低血壓＋頸靜脈怒張）、單側呼吸音消失及氣管向對側偏移，為典型「張力性氣胸（Tension Pneumothorax）」。其實張力性氣胸屬於臨床診斷，不應為等影像延誤治療；一旦確認或影像顯示縱膈偏移，須立即執行針刺減壓（成人建議第 4~5 肋間腋前線至腋中線，或第 2 肋間鎖骨中線）接續胸管置放。調高 PEEP 會使張力性氣胸急速惡化致死！",
        points: mcqPts
      },
      {
        id: "q_sample_3",
        order: 3,
        type: "essay",
        selected: true,
        stem: "70 歲膽道感染病人出現意識改變、體溫 38.9°C、MAP 56 mmHg、血中 Lactate 4.8 mmol/L。請依 Surviving Sepsis Campaign 指引，列出敗血性休克（Septic shock）Hour-1 Bundle 的核心處置項目與首選升壓藥物。",
        images: [],
        keywords: [
          "乳酸/Lactate",
          "血液培養/Blood culture",
          "廣效性抗生素/抗生素/Antibiotics",
          "晶體液/輸液復甦/30mL/kg/Crystalloid",
          "Norepinephrine/Levophed/正腎上腺素"
        ],
        referenceAnswer:
          "1. 測量並追蹤血中乳酸（Lactate）濃度；\n2. 給予抗生素前先留取至少兩套血液培養（Blood cultures）；\n3. 1 小時內盡速給予廣效性靜脈抗生素（Broad-spectrum antibiotics）；\n4. 低血壓或 Lactate >= 4 mmol/L 時，快速給予 30 mL/kg 平衡晶體液（Balanced crystalloids）輸液復甦；\n5. 若輸液期間或之後仍低血壓，立即使用首選升壓劑 Norepinephrine（正腎上腺素）維持目標 MAP >= 65 mmHg。",
        explanation:
          "【教案重點解析】Surviving Sepsis Campaign Hour-1 Bundle 五大核心步驟：(1) 測 Lactate；(2) 打抗生素前抽 Blood cultures（勿因抽血延誤抗生素超過 45 分鐘）；(3) 給予廣效性抗生素；(4) 低血壓或 Lactate >= 4 mmol/L 給予 30 mL/kg Crystalloid；(5) 首選升壓劑為 Norepinephrine，目標維持 MAP >= 65 mmHg（若仍不足可加上 Vasopressin，而非調高 Dopamine）。",
        rounding: "round1",
        points: essayPts
      }
    ];

    state.compactMode = false;
    renderQuestionsEditor();
    showToast("🧪 已載入住院醫師／專師臨床教案範例（含 EKG、CXR 影像與詳解）！可點圖片測試 300% 放大，並按「儲存考卷與影像至雲端」。");
  });

  els.btnApplyDefaultPoints.addEventListener("click", () => {
    const mcqPts = Number(els.defaultMcqPoints.value) || 4;
    const essayPts = Number(els.defaultEssayPoints.value) || 6;
    state.questions = state.questions.map((q) => ({
      ...q,
      points: q.type === "mcq" ? mcqPts : essayPts
    }));
    renderQuestionsEditor();
    showToast(`已套用預設配分（選擇題 ${mcqPts} 分、問答題 ${essayPts} 分）至所有題目！`);
  });

  els.btnAddMcq.addEventListener("click", () => {
    const seq = state.questions.length + 1;
    const newId = `q_${Date.now()}_${seq}`;
    state.questions.push({
      id: newId,
      order: seq,
      type: "mcq",
      selected: true,
      stem: "",
      images: [],
      options: [
        { key: "A", text: "" },
        { key: "B", text: "" },
        { key: "C", text: "" },
        { key: "D", text: "" }
      ],
      correctKey: "A",
      explanation: "",
      points: Number(els.defaultMcqPoints.value) || 4
    });
    state.expandedQuestionIds.add(newId);
    renderQuestionsEditor();
  });

  els.btnAddEssay.addEventListener("click", () => {
    const seq = state.questions.length + 1;
    const newId = `q_${Date.now()}_${seq}`;
    state.questions.push({
      id: newId,
      order: seq,
      type: "essay",
      selected: true,
      stem: "",
      images: [],
      keywords: [],
      referenceAnswer: "",
      explanation: "",
      rounding: "round1",
      points: Number(els.defaultEssayPoints.value) || 6
    });
    state.expandedQuestionIds.add(newId);
    renderQuestionsEditor();
  });

  els.mcqDrawCountInput?.addEventListener("input", () => {
    updateQuestionSummary();
    saveFullBankToLocalCache();
  });
  els.essayDrawCountInput?.addEventListener("input", () => {
    updateQuestionSummary();
    saveFullBankToLocalCache();
  });
  els.qFilterSelect?.addEventListener("change", () => {
    state.filterMode = els.qFilterSelect.value;
    renderQuestionsEditor();
  });
  els.qSearchInput?.addEventListener("input", () => {
    state.searchQuery = els.qSearchInput.value.trim().toLowerCase();
    renderQuestionsEditor();
  });
  els.btnSelectAllQ?.addEventListener("click", () => {
    getFilteredQuestionIndices().forEach((idx) => {
      state.questions[idx].selected = true;
    });
    saveFullBankToLocalCache();
    renderQuestionsEditor();
  });
  els.btnUnselectAllQ?.addEventListener("click", () => {
    getFilteredQuestionIndices().forEach((idx) => {
      state.questions[idx].selected = false;
    });
    saveFullBankToLocalCache();
    renderQuestionsEditor();
  });
  els.btnRandomPickMcq?.addEventListener("click", () => {
    const count = Math.max(1, Math.trunc(Number(els.randomPickCountInput?.value) || 20));
    const mcqIndices = [];
    state.questions.forEach((q, idx) => {
      if (q.type === "mcq") {
        q.selected = false;
        mcqIndices.push(idx);
      }
    });
    if (mcqIndices.length === 0) {
      alert("目前題庫中沒有選擇題可供勾選。");
      return;
    }
    for (let i = mcqIndices.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [mcqIndices[i], mcqIndices[j]] = [mcqIndices[j], mcqIndices[i]];
    }
    const pickCount = Math.min(count, mcqIndices.length);
    for (let i = 0; i < pickCount; i++) {
      state.questions[mcqIndices[i]].selected = true;
    }
    saveFullBankToLocalCache();
    renderQuestionsEditor();
    showToast(`🎲 已從 ${mcqIndices.length} 題選擇題中隨機勾選 ${pickCount} 題！`);
  });
  els.btnToggleCompact?.addEventListener("click", () => {
    state.compactMode = !state.compactMode;
    renderQuestionsEditor();
  });

  // 匯出完整 JSON 備份（內含臨床影像 base64 與詳解）
  els.btnExportJson.addEventListener("click", () => {
    const branding = getBrandingFormValues();
    const enrichedQuestions = state.questions.map((q) => ({
      ...q,
      images: (q.images || []).map((img) => ({
        ...img,
        dataUrl: getMediaDataUrl(img)
      }))
    }));
    const blob = new Blob(
      [
        JSON.stringify(
          {
            ...branding,
            mcqDrawCount: Number(els.mcqDrawCountInput?.value || 20),
            essayDrawCount: Number(els.essayDrawCountInput?.value || 2),
            questions: enrichedQuestions
          },
          null,
          2
        )
      ],
      { type: "application/json" }
    );
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `np_resident_exam_backup_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
  });

  els.btnImportJson.addEventListener("click", () => els.jsonFileInput.click());
  els.jsonFileInput.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (!Array.isArray(parsed.questions)) throw new Error("JSON 缺少 questions 陣列");
      if (parsed.systemTitle && els.systemTitleInput) els.systemTitleInput.value = parsed.systemTitle;
      if (parsed.title) els.examTitleInput.value = parsed.title;
      if (parsed.instructorName !== undefined && els.instructorNameInput) {
        els.instructorNameInput.value = parsed.instructorName;
      }
      if (parsed.titleAlign && els.titleAlignSelect) els.titleAlignSelect.value = parsed.titleAlign;
      if (els.mcqDrawCountInput && Number.isFinite(Number(parsed.mcqDrawCount))) {
        els.mcqDrawCountInput.value = Number(parsed.mcqDrawCount);
      }
      if (els.essayDrawCountInput && Number.isFinite(Number(parsed.essayDrawCount))) {
        els.essayDrawCountInput.value = Number(parsed.essayDrawCount);
      }
      state.questions = parsed.questions.map((q) => {
        const imgs = Array.isArray(q.images) ? q.images : [];
        imgs.forEach((img) => {
          const mid = img.mediaId || img.id || generateMediaId();
          img.mediaId = mid;
          if (img.dataUrl) {
            state.mediaStore[mid] = {
              mediaId: mid,
              dataUrl: img.dataUrl,
              label: img.label || "",
              tag: img.tag || "臨床影像"
            };
          }
        });
        return {
          ...q,
          selected: q.selected !== false,
          images: imgs
        };
      });
      if (state.questions.length > 30) state.compactMode = true;
      saveFullBankToLocalCache();
      renderQuestionsEditor();
      showToast(`已匯入 ${state.questions.length} 題備份題庫（含臨床影像與詳解）！請按「儲存考卷與影像至雲端」同步。`);
    } catch (err) {
      showToast(`匯入 JSON 失敗：${err.message}`, "danger");
    } finally {
      els.jsonFileInput.value = "";
    }
  });

  els.btnSaveQuestionsTop.addEventListener("click", saveQuestionsToCloud);
  els.btnSaveQuestionsBottom.addEventListener("click", saveQuestionsToCloud);
}

function renderFileChips() {
  els.fileChipList.innerHTML = state.selectedFiles
    .map(
      (f, idx) =>
        `<span class="file-chip">📄 ${escapeHtml(f.name)} <button type="button" data-idx="${idx}" aria-label="移除檔案">×</button></span>`
    )
    .join("");
  els.fileChipList.querySelectorAll("button").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.selectedFiles.splice(Number(btn.dataset.idx), 1);
      renderFileChips();
    });
  });
}

function getFilteredQuestionIndices() {
  const indices = [];
  state.questions.forEach((q, idx) => {
    const isChecked = q.selected !== false;
    if (state.filterMode === "checked" && !isChecked) return;
    if (state.filterMode === "unchecked" && isChecked) return;
    if (state.filterMode === "mcq" && q.type !== "mcq") return;
    if (state.filterMode === "essay" && q.type !== "essay") return;
    if (state.filterMode === "has_image" && (!Array.isArray(q.images) || q.images.length === 0)) return;
    if (state.searchQuery) {
      const hay = `${q.stem || ""} ${q.explanation || ""} ${(q.options || []).map((o) => o.text || "").join(" ")} ${(q.keywords || []).join(" ")}`.toLowerCase();
      if (!hay.includes(state.searchQuery)) return;
    }
    indices.push(idx);
  });
  return indices;
}

function computeExpectedDrawnStats() {
  const checkedMcqs = state.questions.filter((q) => q.type === "mcq" && q.selected !== false);
  const checkedEssays = state.questions.filter((q) => q.type === "essay" && q.selected !== false);

  const reqMcq = Math.max(0, Math.trunc(Number(els.mcqDrawCountInput?.value ?? checkedMcqs.length)));
  const reqEssay = Math.max(0, Math.trunc(Number(els.essayDrawCountInput?.value ?? checkedEssays.length)));

  const actualMcqDraw = reqMcq > 0 ? Math.min(reqMcq, checkedMcqs.length) : checkedMcqs.length;
  const actualEssayDraw = reqEssay > 0 ? Math.min(reqEssay, checkedEssays.length) : checkedEssays.length;

  const avgMcqPts =
    checkedMcqs.length > 0
      ? checkedMcqs.reduce((acc, q) => acc + Number(q.points || 0), 0) / checkedMcqs.length
      : 0;
  const avgEssayPts =
    checkedEssays.length > 0
      ? checkedEssays.reduce((acc, q) => acc + Number(q.points || 0), 0) / checkedEssays.length
      : 0;

  const mcqTotalPts = Math.round(actualMcqDraw * avgMcqPts * 100) / 100;
  const essayTotalPts = Math.round(actualEssayDraw * avgEssayPts * 100) / 100;
  const totalPts = Math.round((mcqTotalPts + essayTotalPts) * 100) / 100;

  return {
    checkedMcqs,
    checkedEssays,
    reqMcq,
    reqEssay,
    actualMcqDraw,
    actualEssayDraw,
    mcqTotalPts,
    essayTotalPts,
    totalPts
  };
}

function updateQuestionSummary() {
  const totalMcq = state.questions.filter((q) => q.type === "mcq").length;
  const totalEssay = state.questions.filter((q) => q.type === "essay").length;
  const withImgCount = state.questions.filter((q) => Array.isArray(q.images) && q.images.length > 0).length;
  const stats = computeExpectedDrawnStats();

  const missingMcqAns = stats.checkedMcqs.filter((q) => !q.correctKey).length;
  const missingEssayKw = stats.checkedEssays.filter((q) => !q.keywords || q.keywords.length === 0).length;

  let summary =
    `總題庫 ${state.questions.length} 題（選 ${totalMcq} / 問 ${totalEssay} / 附影像 ${withImgCount} 題）｜ ` +
    `已勾選池：選 ${stats.checkedMcqs.length} 題、問 ${stats.checkedEssays.length} 題 ｜ ` +
    `每人實考：選 ${stats.actualMcqDraw} 題（${stats.mcqTotalPts} 分）＋ 問 ${stats.actualEssayDraw} 題（${stats.essayTotalPts} 分）＝ 總分 ${stats.totalPts} 分`;
  if (missingMcqAns > 0) summary += ` ｜ ⚠️ 已勾選中有 ${missingMcqAns} 題選擇題未設答案`;
  if (missingEssayKw > 0) summary += ` ｜ ⚠️ 已勾選中有 ${missingEssayKw} 題問答題未設關鍵字`;
  els.questionSummaryText.textContent = summary;

  if (els.drawModeStatus) {
    if (stats.checkedMcqs.length === 0 && stats.checkedEssays.length === 0) {
      els.drawModeStatus.className = "alert alert-warning";
      els.drawModeStatus.textContent = "⚠️ 尚未勾選任何題目！請勾選要考的題目再儲存。";
    } else if (
      stats.checkedMcqs.length > stats.actualMcqDraw ||
      stats.checkedEssays.length > stats.actualEssayDraw
    ) {
      els.drawModeStatus.className = "alert alert-success";
      const parts = [];
      if (stats.checkedMcqs.length > stats.actualMcqDraw) {
        parts.push(`選擇題從 ${stats.checkedMcqs.length} 題中隨機抽 ${stats.actualMcqDraw} 題`);
      } else if (stats.actualMcqDraw > 0) {
        parts.push(`選擇題考全部已勾選 ${stats.actualMcqDraw} 題`);
      }
      if (stats.checkedEssays.length > stats.actualEssayDraw) {
        parts.push(`問答題從 ${stats.checkedEssays.length} 題中隨機抽 ${stats.actualEssayDraw} 題`);
      } else if (stats.actualEssayDraw > 0) {
        parts.push(`問答題考全部已勾選 ${stats.actualEssayDraw} 題`);
      }
      els.drawModeStatus.textContent = `🎲 已啟用「每人隨機不同題目」：${parts.join("；")}（每人共 ${stats.actualMcqDraw + stats.actualEssayDraw} 題，滿分 ${stats.totalPts} 分）`;
    } else {
      els.drawModeStatus.className = "alert alert-info";
      els.drawModeStatus.textContent = `📋 固定題組模式：全體皆考這 ${stats.actualMcqDraw} 題選擇題 ＋ ${stats.actualEssayDraw} 題問答題（滿分 ${stats.totalPts} 分）。`;
    }
  }

  if (els.btnToggleCompact) {
    els.btnToggleCompact.textContent = state.compactMode ? "📝 切換完整展開編輯" : "📋 精簡勾選清單";
  }
}

function renderQuestionMediaEditorHtml(q, idx) {
  const images = Array.isArray(q.images) ? q.images : [];
  const poolOptions =
    state.extractedMediaPool.length > 0
      ? `<select class="select q-pick-pool-media" data-qidx="${idx}" style="width:220px; padding:5px 8px; font-size:0.84rem;">
           <option value="">＋ 從匯入影像庫掛載圖片...</option>
           ${state.extractedMediaPool
             .map((m, pIdx) => `<option value="${pIdx}">#${pIdx + 1} [${escapeHtml(m.tag)}] ${escapeHtml(m.label)}</option>`)
             .join("")}
         </select>`
      : "";

  const thumbsHtml = images
    .map((img, mIdx) => {
      const src = getMediaDataUrl(img);
      const tagOptions = CLINICAL_IMAGE_TAGS.map(
        (t) => `<option value="${escapeHtml(t.value)}" ${img.tag === t.value ? "selected" : ""}>${escapeHtml(t.label)}</option>`
      ).join("");

      return `
        <div class="q-media-thumb-item">
          <div class="q-media-thumb-preview btn-zoom-q-media" data-qidx="${idx}" data-midx="${mIdx}" title="點擊放大至 300% 檢視">
            ${
              src
                ? `<img src="${src}" alt="${escapeHtml(img.tag || "臨床影像")}" />`
                : `<span style="color:#94a3b8; font-size:0.8rem;">載入影像中...</span>`
            }
          </div>
          <div class="q-media-thumb-controls">
            <select class="select q-media-tag-select" data-qidx="${idx}" data-midx="${mIdx}" style="padding:4px 6px; font-size:0.8rem;">
              ${tagOptions}
            </select>
            <input class="input q-media-label-input" type="text" data-qidx="${idx}" data-midx="${mIdx}" value="${escapeHtml(img.label || "")}" placeholder="圖說（選填，如 Lead II EKG）" style="padding:4px 6px; font-size:0.8rem;" />
            <button type="button" class="btn btn-danger btn-sm btn-remove-q-media" data-qidx="${idx}" data-midx="${mIdx}" style="padding:4px 8px; font-size:0.78rem;">移除圖片</button>
          </div>
        </div>
      `;
    })
    .join("");

  return `
    <div class="q-media-editor-box">
      <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap;">
        <span style="font-size:0.86rem; font-weight:700; color:var(--text-muted);">
          🖼️ 臨床影像附件（EKG 心電圖 / CXR 胸部X光 / 臨床照片；亦可點此卡片後按 <code>Ctrl+V</code> 直接貼上截圖）
        </span>
        <div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap;">
          ${poolOptions}
          <button type="button" class="btn btn-secondary btn-sm btn-upload-q-media" data-qidx="${idx}">
            📎 上傳臨床影像 (EKG/CXR/照片)
          </button>
        </div>
      </div>
      ${images.length > 0 ? `<div class="q-media-thumb-list">${thumbsHtml}</div>` : ""}
    </div>
  `;
}

function renderSingleFullQuestionCard(q, idx) {
  const isMcq = q.type === "mcq";
  const isChecked = q.selected !== false;
  const missingAns = isChecked && (isMcq ? !q.correctKey : !q.keywords || q.keywords.length === 0);

  let specificHtml = "";
  if (isMcq) {
    const optsHtml = (q.options || [])
      .map(
        (opt, oIdx) => `
        <div style="display:flex; gap:8px; align-items:center; margin-bottom:6px;">
          <strong style="width:28px; color:var(--primary);">(${escapeHtml(opt.key)})</strong>
          <input class="input q-opt-text" type="text" data-qidx="${idx}" data-oidx="${oIdx}" value="${escapeHtml(opt.text)}" placeholder="選項 ${escapeHtml(opt.key)} 內容" />
        </div>
      `
      )
      .join("");

    const answerOptions = (q.options || [])
      .map(
        (opt) =>
          `<option value="${escapeHtml(opt.key)}" ${q.correctKey === opt.key ? "selected" : ""}>(${escapeHtml(opt.key)})</option>`
      )
      .join("");

    specificHtml = `
      <div style="margin:10px 0;">${optsHtml}</div>
      <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap; margin-bottom:10px;">
        <label class="form-label" style="margin:0;">正確答案：</label>
        <select class="select q-correct-key" data-qidx="${idx}" style="width:130px;">
          <option value="">-- 請選擇 --</option>
          ${answerOptions}
        </select>
        ${!q.correctKey ? `<span class="badge badge-danger">請設定正確答案</span>` : ""}
      </div>
    `;
  } else {
    const kwText = (q.keywords || []).join("\n");
    specificHtml = `
      <div class="row" style="margin-top:10px;">
        <div class="form-group col">
          <label class="form-label">評分關鍵字（每行一組；中英文同義詞可用 <code>/</code> 分隔，如 <code>ST段上升/STEMI</code>）</label>
          <textarea class="textarea q-keywords" rows="4" data-qidx="${idx}" placeholder="關鍵字 1&#10;關鍵字 2/同義詞">${escapeHtml(kwText)}</textarea>
        </div>
        <div class="form-group col">
          <label class="form-label">問答題標準參考答案（選填，考後同步解答時顯示）</label>
          <textarea class="textarea q-ref-answer" rows="4" data-qidx="${idx}" placeholder="完整參考標準答案...">${escapeHtml(q.referenceAnswer || "")}</textarea>
        </div>
      </div>
      <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap; margin-bottom:10px;">
        <label class="form-label" style="margin:0;">小數進位：</label>
        <select class="select q-rounding" data-qidx="${idx}" style="width:210px;">
          <option value="round1" ${(q.rounding || "round1") === "round1" ? "selected" : ""}>四捨五入至小數第 1 位（預設）</option>
          <option value="round0" ${q.rounding === "round0" ? "selected" : ""}>四捨五入至整數</option>
          <option value="round2" ${q.rounding === "round2" ? "selected" : ""}>四捨五入至小數第 2 位</option>
        </select>
      </div>
    `;
  }

  return `
    <div class="q-editor-card ${missingAns ? "missing-answer" : ""} ${!isChecked ? "is-unchecked" : ""}" data-card-qidx="${idx}">
      <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap; margin-bottom:10px;">
        <label style="display:inline-flex; align-items:center; gap:8px; cursor:pointer;">
          <input type="checkbox" class="q-select-checkbox" data-qidx="${idx}" ${isChecked ? "checked" : ""} />
          <strong>第 ${idx + 1} 題</strong>
          <span class="badge ${isMcq ? "badge-info" : "badge-warning"}">${isMcq ? "選擇題" : "問答題"}</span>
          ${Array.isArray(q.images) && q.images.length > 0 ? `<span class="badge badge-info">🖼️ 影像 ×${q.images.length}</span>` : ""}
          ${isChecked ? `<span class="badge badge-success">已納入考題池</span>` : `<span class="badge badge-neutral">未勾選</span>`}
        </label>
        <div style="display:flex; align-items:center; gap:8px;">
          <label style="font-size:0.85rem; font-weight:600;">配分：</label>
          <input class="input q-points" type="number" step="0.5" min="0" style="width:84px; padding:5px 8px;" data-qidx="${idx}" value="${q.points}" />
          ${state.compactMode ? `<button type="button" class="btn btn-secondary btn-sm btn-toggle-expand" data-qid="${escapeHtml(q.id)}">收合</button>` : ""}
          <button type="button" class="btn btn-danger btn-sm btn-del-q" data-qidx="${idx}">刪除</button>
        </div>
      </div>
      <div class="form-group" style="margin-bottom:8px;">
        <textarea class="textarea q-stem" rows="2" style="min-height:68px;" data-qidx="${idx}" placeholder="請輸入題幹...">${escapeHtml(q.stem)}</textarea>
      </div>
      ${renderQuestionMediaEditorHtml(q, idx)}
      ${specificHtml}
      <div class="form-group" style="margin-bottom:0;">
        <label class="form-label" style="color:#15803d;">💡 解答內容／臨床詳解（測驗後解答系統開啟時，將與考生畫面同步顯示）</label>
        <textarea class="textarea q-explanation" rows="2" style="min-height:64px; background:#f0fdf4; border-color:#bbf7d0;" data-qidx="${idx}" placeholder="輸入本題臨床解析、EKG/CXR 判讀重點或選項鑑別...">${escapeHtml(q.explanation || "")}</textarea>
      </div>
    </div>
  `;
}

function renderQuestionsEditor() {
  updateQuestionSummary();

  if (state.questions.length === 0) {
    els.questionsEditorList.innerHTML = `
      <div class="alert alert-info">
        目前尚無題目。您可以直接拖拉 Word / PowerPoint / PDF / Excel 與 EKG、CXR 圖片至上方讓 Gemini AI 自動解析出題，或點「🧪 載入臨床教案範例」。
      </div>
    `;
    return;
  }

  const visibleIndices = getFilteredQuestionIndices();
  if (visibleIndices.length === 0) {
    els.questionsEditorList.innerHTML = `
      <div class="alert alert-warning">
        目前的篩選條件或搜尋關鍵字沒有符合的題目，請切換回「顯示：全部題目」。
      </div>
    `;
    return;
  }

  els.questionsEditorList.innerHTML = visibleIndices
    .map((idx) => {
      const q = state.questions[idx];
      const isMcq = q.type === "mcq";
      const isChecked = q.selected !== false;
      const missingAns = isChecked && (isMcq ? !q.correctKey : !q.keywords || q.keywords.length === 0);

      if (state.compactMode && !state.expandedQuestionIds.has(q.id)) {
        const ansLabel = isMcq
          ? q.correctKey
            ? `<span class="badge badge-success">答:${escapeHtml(q.correctKey)}</span>`
            : `<span class="badge badge-danger">未設答案</span>`
          : `<span class="badge badge-neutral">關鍵字 ${(q.keywords || []).length} 組</span>`;
        const imgBadge =
          Array.isArray(q.images) && q.images.length > 0
            ? `<span class="badge badge-info">🖼️×${q.images.length}</span>`
            : "";

        return `
          <div class="q-compact-row ${isChecked ? "is-checked" : ""} ${missingAns ? "missing-answer" : ""}">
            <input type="checkbox" class="q-select-checkbox" data-qidx="${idx}" ${isChecked ? "checked" : ""} title="勾選納入考題池" />
            <strong style="min-width:52px; font-size:0.86rem;">#${idx + 1}</strong>
            <span class="badge ${isMcq ? "badge-info" : "badge-warning"}">${isMcq ? "選" : "問"} ${q.points}分</span>
            ${imgBadge}
            <div class="q-compact-stem" title="${escapeHtml(q.stem)}">${escapeHtml(q.stem || "（尚未輸入題幹）")}</div>
            ${ansLabel}
            <button type="button" class="btn btn-secondary btn-sm btn-toggle-expand" data-qid="${escapeHtml(q.id)}">編輯</button>
          </div>
        `;
      }

      return renderSingleFullQuestionCard(q, idx);
    })
    .join("");

  els.questionsEditorList.querySelectorAll(".q-select-checkbox").forEach((cb) => {
    cb.addEventListener("change", (e) => {
      const qIdx = Number(e.target.dataset.qidx);
      state.questions[qIdx].selected = e.target.checked;
      saveFullBankToLocalCache();
      renderQuestionsEditor();
    });
  });

  els.questionsEditorList.querySelectorAll(".btn-toggle-expand").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      const qId = e.target.dataset.qid;
      if (state.expandedQuestionIds.has(qId)) state.expandedQuestionIds.delete(qId);
      else state.expandedQuestionIds.add(qId);
      renderQuestionsEditor();
    });
  });

  els.questionsEditorList.querySelectorAll(".q-stem").forEach((el) => {
    el.addEventListener("input", (e) => {
      state.questions[Number(e.target.dataset.qidx)].stem = e.target.value;
    });
  });

  els.questionsEditorList.querySelectorAll(".q-explanation").forEach((el) => {
    el.addEventListener("input", (e) => {
      state.questions[Number(e.target.dataset.qidx)].explanation = e.target.value;
    });
  });

  els.questionsEditorList.querySelectorAll(".q-ref-answer").forEach((el) => {
    el.addEventListener("input", (e) => {
      state.questions[Number(e.target.dataset.qidx)].referenceAnswer = e.target.value;
    });
  });

  els.questionsEditorList.querySelectorAll(".q-points").forEach((el) => {
    el.addEventListener("input", (e) => {
      state.questions[Number(e.target.dataset.qidx)].points = Number(e.target.value) || 0;
      updateQuestionSummary();
    });
  });

  els.questionsEditorList.querySelectorAll(".q-opt-text").forEach((el) => {
    el.addEventListener("input", (e) => {
      const qIdx = Number(e.target.dataset.qidx);
      const oIdx = Number(e.target.dataset.oidx);
      state.questions[qIdx].options[oIdx].text = e.target.value;
    });
  });

  els.questionsEditorList.querySelectorAll(".q-correct-key").forEach((el) => {
    el.addEventListener("change", (e) => {
      const qIdx = Number(e.target.dataset.qidx);
      state.questions[qIdx].correctKey = e.target.value;
      renderQuestionsEditor();
    });
  });

  els.questionsEditorList.querySelectorAll(".q-keywords").forEach((el) => {
    el.addEventListener("input", (e) => {
      const qIdx = Number(e.target.dataset.qidx);
      state.questions[qIdx].keywords = e.target.value
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      updateQuestionSummary();
    });
  });

  els.questionsEditorList.querySelectorAll(".q-rounding").forEach((el) => {
    el.addEventListener("change", (e) => {
      state.questions[Number(e.target.dataset.qidx)].rounding = e.target.value;
    });
  });

  // 臨床影像事件綁定（上傳、從影像庫挑選、改標籤、改圖說、放大、移除、Ctrl+V 貼圖）
  els.questionsEditorList.querySelectorAll(".btn-upload-q-media").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.pendingImageUploadQIdx = Number(btn.dataset.qidx);
      els.singleQImageInput?.click();
    });
  });

  els.questionsEditorList.querySelectorAll(".q-pick-pool-media").forEach((sel) => {
    sel.addEventListener("change", () => {
      if (sel.value === "") return;
      const qIdx = Number(sel.dataset.qidx);
      const poolItem = state.extractedMediaPool[Number(sel.value)];
      if (poolItem && state.questions[qIdx]) {
        if (!Array.isArray(state.questions[qIdx].images)) state.questions[qIdx].images = [];
        state.questions[qIdx].images.push({
          mediaId: poolItem.mediaId,
          label: poolItem.label,
          tag: poolItem.tag,
          dataUrl: poolItem.dataUrl
        });
        renderQuestionsEditor();
      }
    });
  });

  els.questionsEditorList.querySelectorAll(".q-media-tag-select").forEach((sel) => {
    sel.addEventListener("change", () => {
      const qIdx = Number(sel.dataset.qidx);
      const mIdx = Number(sel.dataset.midx);
      const target = state.questions[qIdx]?.images?.[mIdx];
      if (target) {
        target.tag = sel.value;
        if (target.mediaId && state.mediaStore[target.mediaId]) {
          state.mediaStore[target.mediaId].tag = sel.value;
        }
      }
    });
  });

  els.questionsEditorList.querySelectorAll(".q-media-label-input").forEach((inp) => {
    inp.addEventListener("input", () => {
      const qIdx = Number(inp.dataset.qidx);
      const mIdx = Number(inp.dataset.midx);
      const target = state.questions[qIdx]?.images?.[mIdx];
      if (target) {
        target.label = inp.value;
        if (target.mediaId && state.mediaStore[target.mediaId]) {
          state.mediaStore[target.mediaId].label = inp.value;
        }
      }
    });
  });

  els.questionsEditorList.querySelectorAll(".btn-zoom-q-media").forEach((el) => {
    el.addEventListener("click", () => {
      const qIdx = Number(el.dataset.qidx);
      const mIdx = Number(el.dataset.midx);
      const img = state.questions[qIdx]?.images?.[mIdx];
      const src = getMediaDataUrl(img);
      if (src) openImageLightbox(src, img.tag || "臨床影像", img.label);
    });
  });

  els.questionsEditorList.querySelectorAll(".btn-remove-q-media").forEach((btn) => {
    btn.addEventListener("click", () => {
      const qIdx = Number(btn.dataset.qidx);
      const mIdx = Number(btn.dataset.midx);
      state.questions[qIdx]?.images?.splice(mIdx, 1);
      saveFullBankToLocalCache();
      renderQuestionsEditor();
    });
  });

  els.questionsEditorList.querySelectorAll(".q-editor-card").forEach((card) => {
    card.addEventListener("paste", async (e) => {
      const items = Array.from(e.clipboardData?.items || []);
      const imgFiles = items
        .filter((it) => it.type && it.type.startsWith("image/"))
        .map((it) => it.getAsFile())
        .filter(Boolean);
      if (imgFiles.length > 0) {
        e.preventDefault();
        const qIdx = Number(card.dataset.cardQidx);
        await attachFilesToQuestion(qIdx, imgFiles);
      }
    });
  });

  els.questionsEditorList.querySelectorAll(".btn-del-q").forEach((el) => {
    el.addEventListener("click", (e) => {
      const qIdx = Number(e.target.dataset.qidx);
      state.questions.splice(qIdx, 1);
      saveFullBankToLocalCache();
      renderQuestionsEditor();
    });
  });
}

async function uploadPendingMediaToCloud() {
  const toUpload = [];
  const seen = new Set();

  for (const q of state.questions) {
    for (const img of q.images || []) {
      const mid = img.mediaId || img.id || generateMediaId();
      img.mediaId = mid;
      const dataUrl = getMediaDataUrl(img);
      if (dataUrl && !seen.has(mid)) {
        seen.add(mid);
        toUpload.push({
          mediaId: mid,
          dataUrl,
          label: String(img.label || "").trim().slice(0, 120),
          tag: String(img.tag || "臨床影像").trim().slice(0, 40)
        });
      }
    }
  }

  // 分批寫入 exam_media/{mediaId}（每筆獨立 document，避開單一文件 1MB 限制）
  const chunkSize = 4;
  for (let i = 0; i < toUpload.length; i += chunkSize) {
    const slice = toUpload.slice(i, i + chunkSize);
    await Promise.all(
      slice.map((m) =>
        setDoc(doc(state.db, COLLECTIONS.EXAM_MEDIA, m.mediaId), {
          mediaId: m.mediaId,
          dataUrl: m.dataUrl,
          label: m.label,
          tag: m.tag,
          updatedAt: serverTimestamp()
        })
      )
    );
  }
  return toUpload.length;
}

async function saveQuestionsToCloud() {
  if (state.questions.length === 0) {
    alert("請至少建立 1 題再儲存。");
    return;
  }

  const selectedQuestions = state.questions.filter((q) => q.selected !== false);
  if (selectedQuestions.length === 0) {
    alert("您目前沒有勾選任何要考的題目！請至少勾選 1 題再儲存。");
    return;
  }

  const missingMcq = selectedQuestions.findIndex((q) => q.type === "mcq" && !q.correctKey);
  if (missingMcq >= 0) {
    if (!confirm("已勾選題目中有一題選擇題尚未選擇正確答案，確定仍要儲存嗎？")) {
      return;
    }
  }

  els.btnSaveQuestionsTop.disabled = true;
  els.btnSaveQuestionsBottom.disabled = true;

  try {
    // 1. 先將所有臨床影像（EKG / CXR / 照片）安全上傳至 exam_media/{mediaId}
    const uploadedMediaCount = await uploadPendingMediaToCloud();

    const stats = computeExpectedDrawnStats();
    const branding = getBrandingFormValues();
    const publicQuestions = [];
    const secretItems = {};

    selectedQuestions.forEach((q, idx) => {
      const qId = q.id || `q_${idx + 1}`;
      q.id = qId;
      const pts = Number(q.points || 0);
      const cleanImages = sanitizeQuestionImagesMeta(q.images);

      if (q.type === "mcq") {
        publicQuestions.push({
          id: qId,
          order: idx + 1,
          type: "mcq",
          stem: q.stem || "",
          options: (q.options || []).map((o) => ({ key: o.key, text: o.text || "" })),
          images: cleanImages,
          points: pts
        });
        secretItems[qId] = {
          type: "mcq",
          correctKey: q.correctKey || "",
          explanation: q.explanation || "",
          points: pts
        };
      } else {
        publicQuestions.push({
          id: qId,
          order: idx + 1,
          type: "essay",
          stem: q.stem || "",
          images: cleanImages,
          points: pts
        });
        secretItems[qId] = {
          type: "essay",
          keywords: q.keywords || [],
          referenceAnswer: q.referenceAnswer || "",
          explanation: q.explanation || "",
          rounding: q.rounding || "round1",
          points: pts
        };
      }
    });

    saveFullBankToLocalCache();

    const batch = writeBatch(state.db);
    // 2. 考生可見考卷（嚴格不含答案、關鍵字與詳解）
    batch.set(doc(state.db, ...COLLECTIONS.PUBLIC_PAPER_DOC), {
      questions: publicQuestions,
      updatedAt: serverTimestamp()
    });
    // 3. 老師專屬秘密答案、關鍵字與詳解表
    batch.set(doc(state.db, ...COLLECTIONS.SECRET_KEY_DOC), {
      items: secretItems,
      updatedAt: serverTimestamp()
    });
    // 4. 更新考試設定與標題資訊
    batch.set(
      doc(state.db, ...COLLECTIONS.EXAM_DOC),
      {
        systemTitle: branding.systemTitle,
        title: branding.title,
        instructorName: branding.instructorName,
        titleAlign: branding.titleAlign,
        durationMinutes: Number(els.examDurationInput.value) || 50,
        status: state.exam?.status || "draft",
        shuffleQuestions: els.optShuffleQuestions.checked,
        shuffleOptions: els.optShuffleOptions.checked,
        singleQuestionMode: els.optSingleMode.checked,
        allowStudentViewScore: isAllowStudentViewScore(),
        allowStudentViewWrongAnswers: isAllowStudentViewScore() && isAllowStudentViewWrongAnswers(),
        questionCount: stats.actualMcqDraw + stats.actualEssayDraw,
        mcqCount: stats.actualMcqDraw,
        essayCount: stats.actualEssayDraw,
        totalPoints: stats.totalPts,
        updatedAt: serverTimestamp()
      },
      { merge: true }
    );

    await batch.commit();
    state.publicPaperQuestions = publicQuestions;
    state.answerKey = { items: secretItems };

    // 5. 同步老師完整題庫（含未勾選題目與詳解，影像存輕量 mediaId 參考）
    let cloudBankSynced = false;
    try {
      await setDoc(doc(state.db, ...COLLECTIONS.QUESTION_BANK_DOC), {
        questions: state.questions.slice(0, 500).map((q, idx) => ({
          id: q.id || `q_${idx + 1}`,
          order: idx + 1,
          type: q.type,
          selected: q.selected !== false,
          stem: q.stem || "",
          images: sanitizeQuestionImagesMeta(q.images),
          explanation: q.explanation || "",
          points: Number(q.points || 0),
          ...(q.type === "mcq"
            ? {
                options: (q.options || []).map((o) => ({ key: o.key, text: o.text || "" })),
                correctKey: q.correctKey || ""
              }
            : {
                keywords: q.keywords || [],
                referenceAnswer: q.referenceAnswer || "",
                rounding: q.rounding || "round1"
              })
        })),
        mcqDrawCount: stats.actualMcqDraw,
        essayDrawCount: stats.actualEssayDraw,
        updatedAt: serverTimestamp()
      });
      cloudBankSynced = true;
    } catch (bankErr) {
      console.warn("完整題庫雲端備份略過：", bankErr);
    }

    // 若目前同步解答正在開啟中，一併刷新同步解答內容
    if (isLiveBroadcastActive()) {
      await pushLiveReviewToCloud();
    }

    const mediaMsg = uploadedMediaCount > 0 ? `、臨床影像 ${uploadedMediaCount} 張` : "";
    const bankMsg = cloudBankSynced ? `（完整題庫已跨裝置雲端備份）` : "";
    showToast(
      `💾 考卷已安全儲存至雲端！共勾選 ${stats.actualMcqDraw} 題選擇＋${stats.actualEssayDraw} 題問答${mediaMsg}，總分 ${stats.totalPts} 分${bankMsg}`
    );
  } catch (err) {
    console.error("儲存考卷失敗：", err);
    showToast(`儲存失敗：${err.message}`, "danger");
  } finally {
    els.btnSaveQuestionsTop.disabled = false;
    els.btnSaveQuestionsBottom.disabled = false;
  }
}

// =========================================================
// TAB 3 UI：測驗後同步解答系統（老師後台講台 ⇄ 考生畫面即時連動）
// =========================================================
function getReviewPoolQuestions() {
  const basePool =
    state.publicPaperQuestions.length > 0
      ? state.publicPaperQuestions
      : state.questions.filter((q) => q.selected !== false);
  const fullMap = {};
  state.questions.forEach((q) => {
    if (q.id) fullMap[q.id] = q;
  });
  const keyItems = state.answerKey?.items || {};

  return basePool.map((pq) => {
    const fq = fullMap[pq.id] || {};
    const sec = keyItems[pq.id] || {};
    return {
      ...pq,
      images: fq.images && fq.images.length > 0 ? fq.images : pq.images || [],
      correctKey: sec.correctKey || fq.correctKey || "",
      keywords: sec.keywords || fq.keywords || [],
      referenceAnswer: sec.referenceAnswer || fq.referenceAnswer || "",
      explanation: sec.explanation || fq.explanation || ""
    };
  });
}

function isLiveBroadcastActive() {
  return Boolean(state.reviewUI.active && state.exam?.status === "ended");
}

async function pushLiveReviewToCloud() {
  const pool = getReviewPoolQuestions();
  const analytics = getCurrentAnalyticsData();
  const payload = buildLiveReviewPayload({
    active: state.reviewUI.active,
    mode: state.reviewUI.mode,
    currentIndex: state.reviewUI.currentIndex,
    revealAnswer: state.reviewUI.revealAnswer,
    showStats: state.reviewUI.showStats,
    poolQuestions: pool,
    answerKey: state.answerKey || { items: {} },
    questionStats: analytics.questions
  });

  await setDoc(doc(state.db, ...COLLECTIONS.LIVE_REVIEW_DOC), {
    ...payload,
    updatedAt: serverTimestamp()
  });
}

function renderLiveReviewAdminUI() {
  if (!els.reviewStageContainer) return;

  const pool = getReviewPoolQuestions();
  const total = pool.length;
  const isLive = Boolean(state.reviewUI.active && state.exam?.status === "ended");

  if (els.reviewLiveStatusBadge) {
    els.reviewLiveStatusBadge.textContent = isLive
      ? state.reviewUI.mode === "all"
        ? "📡 同步解答廣播中（開放全卷瀏覽）"
        : `📡 同步解答廣播中（考生畫面正顯示第 ${state.reviewUI.currentIndex + 1} 題）`
      : "尚未開啟同步解答";
    els.reviewLiveStatusBadge.className = `badge ${isLive ? "badge-live" : "badge-neutral"}`;
  }

  els.btnStartLiveReview?.classList.toggle("hidden", isLive);
  els.btnStopLiveReview?.classList.toggle("hidden", !isLive);

  if (els.reviewModeSelect) els.reviewModeSelect.value = state.reviewUI.mode;
  if (els.optReviewReveal) els.optReviewReveal.checked = state.reviewUI.revealAnswer;
  if (els.optReviewStats) els.optReviewStats.checked = state.reviewUI.showStats;

  if (total === 0) {
    els.reviewQStrip.innerHTML = "";
    els.reviewStageContainer.innerHTML = `
      <div class="card center-card">
        <p class="card-subtitle">目前尚未儲存考卷題目，請先至「📝 題庫匯入與臨床影像」建立並儲存題庫。</p>
      </div>
    `;
    return;
  }

  if (state.reviewUI.currentIndex >= total) state.reviewUI.currentIndex = total - 1;
  if (state.reviewUI.currentIndex < 0) state.reviewUI.currentIndex = 0;

  const analytics = getCurrentAnalyticsData();
  const statsMap = {};
  (analytics.questions || []).forEach((s) => {
    statsMap[s.id] = s;
  });

  // 題號切換列（答錯率 >= 50% 自動標紅提示）
  els.reviewQStrip.innerHTML = pool
    .map((q, idx) => {
      const st = statsMap[q.id];
      const highError = st && st.assignedCount > 0 && st.wrongRate >= 50;
      const active = idx === state.reviewUI.currentIndex;
      const rateHint = st && st.assignedCount > 0 ? `（答對 ${st.correctRate}%）` : "";
      return `
        <button
          type="button"
          class="review-q-pill ${active ? "active" : ""} ${highError ? "high-error" : ""}"
          data-ridx="${idx}"
          title="第 ${idx + 1} 題 ${rateHint}"
        >
          Q${idx + 1}${highError ? " ⚠️" : ""}
        </button>
      `;
    })
    .join("");

  els.reviewQStrip.querySelectorAll(".review-q-pill").forEach((btn) => {
    btn.addEventListener("click", async () => {
      state.reviewUI.currentIndex = Number(btn.dataset.ridx);
      renderLiveReviewAdminUI();
      if (isLiveBroadcastActive()) {
        try {
          await pushLiveReviewToCloud();
        } catch (err) {
          showToast(`同步切換題號失敗：${err.message}`, "danger");
        }
      }
    });
  });

  els.btnReviewPrev.disabled = state.reviewUI.currentIndex <= 0;
  els.btnReviewNext.disabled = state.reviewUI.currentIndex >= total - 1;
  els.btnReviewToggleReveal.textContent = state.reviewUI.revealAnswer
    ? "🙈 暫時隱藏答案與詳解（讓學員先看題搶答）"
    : "✅ 公佈本題標準答案與詳解（同步至考生畫面）";

  // 渲染當前講解題目講台卡片（含即時畫筆標註功能）
  state.stageAnnotatorCleanups.forEach((fn) => {
    try { fn(); } catch { /* ignore */ }
  });
  state.stageAnnotatorCleanups = [];

  const q = pool[state.reviewUI.currentIndex];
  const st = statsMap[q.id];
  const isMcq = q.type === "mcq";
  const reveal = state.reviewUI.revealAnswer;

  const imagesHtml = (q.images || [])
    .map((img, mIdx) => {
      const mid = img.mediaId || img.id || `m_${mIdx}`;
      const src = getMediaDataUrl(img);
      const annoKey = makeAnnotationKey(q.id, mid);
      const strokeCount = (state.annotationsByMedia[annoKey] || []).length;

      const toolBtns = ANNOTATION_TOOLS.map(
        (t) => `<button type="button" class="anno-btn stage-tool-btn ${state.brush.tool === t.value ? "active" : ""}" data-tool="${t.value}">${t.label}</button>`
      ).join("");
      const colorDots = ANNOTATION_COLORS.map(
        (c) => `<button type="button" class="anno-color-dot stage-color-btn ${state.brush.color === c.value ? "active" : ""}" data-color="${c.value}" style="background:${c.value};" title="${c.label}"></button>`
      ).join("");
      const widthBtns = ANNOTATION_WIDTHS.map(
        (w) => `<button type="button" class="anno-btn stage-width-btn ${state.brush.width === w.value ? "active" : ""}" data-width="${w.value}">${w.label}</button>`
      ).join("");

      return `
        <div class="clinical-media-figure" style="cursor:default; margin-bottom:14px;">
          <div class="clinical-media-topbar">
            <div>
              <span class="clinical-media-tag">${escapeHtml(img.tag || "臨床影像")}</span>
              ${img.label ? `<span style="margin-left:8px; font-weight:600;">${escapeHtml(img.label)}</span>` : ""}
              ${strokeCount > 0 ? `<span class="badge badge-live" style="margin-left:8px;">✏️ 已標註 ${strokeCount} 筆（考生同步可見）</span>` : ""}
            </div>
            <button type="button" class="anno-btn btn-open-admin-anno-lightbox" data-midx="${mIdx}" data-anno-key="${escapeHtml(annoKey)}">
              🔍 全螢幕放大標註
            </button>
          </div>
          <div style="background:#0f172a; text-align:center; padding:8px;">
            ${
              src
                ? `<div class="annotatable-img-stage">
                     <img src="${src}" alt="${escapeHtml(img.tag || "臨床影像")}" />
                     <canvas class="annotation-overlay ${state.brush.enabled ? "drawing-enabled" : ""}" data-anno-key="${escapeHtml(annoKey)}"></canvas>
                   </div>`
                : `<div style="color:#94a3b8; padding:24px;">載入臨床影像中...</div>`
            }
          </div>
          <div class="annotation-toolbar">
            <div class="annotation-tool-group">
              <button type="button" class="anno-btn stage-toggle-draw ${state.brush.enabled ? "active" : ""}">
                ${state.brush.enabled ? "✏️ 畫筆標註：開" : "✏️ 畫筆標註：關"}
              </button>
              ${toolBtns}
            </div>
            <div class="annotation-tool-group">
              ${colorDots}
              ${widthBtns}
              <button type="button" class="anno-btn stage-undo-btn" data-anno-key="${escapeHtml(annoKey)}">↩️ 復原</button>
              <button type="button" class="anno-btn stage-clear-btn" data-anno-key="${escapeHtml(annoKey)}" style="border-color:#f87171; color:#fca5a5;">🗑️ 清除筆跡</button>
            </div>
          </div>
        </div>
      `;
    })
    .join("");

  let bodyHtml = "";
  if (isMcq) {
    const optStatMap = {};
    (st?.optionBreakdown || []).forEach((o) => {
      optStatMap[String(o.key).toUpperCase()] = o;
    });

    bodyHtml = `
      <div class="option-list">
        ${(q.options || [])
          .map((opt) => {
            const key = String(opt.key).toUpperCase();
            const isCorrect = reveal && key === String(q.correctKey || "").toUpperCase();
            const oStat = optStatMap[key];
            return `
              <div class="option-item ${isCorrect ? "review-correct" : ""}" style="cursor:default; flex-direction:column; gap:6px;">
                <div style="display:flex; justify-content:space-between; width:100%; gap:10px; flex-wrap:wrap;">
                  <div style="display:flex; gap:10px;">
                    <span class="option-key" style="color:${isCorrect ? "var(--success)" : "var(--primary)"};">(${escapeHtml(key)})</span>
                    <span style="font-size:1.02rem; font-weight:${isCorrect ? "700" : "500"};">${escapeHtml(opt.text)}</span>
                  </div>
                  <div style="display:flex; gap:6px; align-items:center;">
                    ${isCorrect ? `<span class="badge badge-success">✓ 正確答案</span>` : ""}
                    ${st && st.assignedCount > 0 && oStat ? `<span class="badge badge-neutral">${oStat.pct}% (${oStat.count}人)</span>` : ""}
                  </div>
                </div>
                ${
                  st && st.assignedCount > 0 && oStat
                    ? `<div class="opt-bar-track" style="width:100%; height:8px;"><div class="opt-bar-fill ${isCorrect ? "is-correct" : ""}" style="width:${oStat.pct}%;"></div></div>`
                    : ""
                }
              </div>
            `;
          })
          .join("")}
      </div>
    `;
  } else {
    const kws = (q.keywords || []).map((k) => `<span class="kw-tag kw-hit">${escapeHtml(k)}</span>`).join("");
    bodyHtml = `
      ${
        reveal
          ? `
            ${q.referenceAnswer ? `<div class="wrong-answer-box wrong-choice-good"><strong>✓ 標準參考答案：</strong><div style="white-space:pre-wrap; margin-top:4px;">${escapeHtml(q.referenceAnswer)}</div></div>` : ""}
            <div style="margin-top:8px;"><small style="font-weight:700; color:var(--text-muted);">評分關鍵字：</small><div style="margin-top:4px;">${kws || "（未設定關鍵字）"}</div></div>
          `
          : `<div class="alert alert-warning">答案與關鍵字目前已設定為「暫時隱藏」</div>`
      }
    `;
  }

  els.reviewStageContainer.innerHTML = `
    <article class="question-card" style="border-width:2px; border-color:${isLive ? "var(--accent)" : "var(--border)"};">
      <div class="question-meta">
        <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
          <span class="question-num" style="font-size:1.15rem;">第 ${state.reviewUI.currentIndex + 1} / ${total} 題</span>
          <span class="badge ${isMcq ? "badge-info" : "badge-warning"}">${isMcq ? "選擇題" : "問答題"} ${q.points} 分</span>
          ${
            st && st.assignedCount > 0
              ? `<span class="badge ${st.correctRate >= 60 ? "badge-success" : "badge-danger"}">全班答對率 ${st.correctRate}%（對 ${st.correctCount}/${st.assignedCount} 人）</span>`
              : ""
          }
        </div>
        <span class="badge ${isLive ? "badge-live" : "badge-neutral"}">
          ${isLive ? "📡 考生畫面同步顯示此題中" : "本機預覽（按上方綠色按鈕即可同步至考生手機）"}
        </span>
      </div>

      <p class="question-stem" style="font-size:1.14rem;">${escapeHtml(q.stem)}</p>
      ${imagesHtml}
      ${bodyHtml}

      ${
        reveal
          ? `
            <div class="explanation-box">
              ${isMcq ? `<div style="margin-bottom:6px; font-size:1.05rem;"><strong>🎯 標準答案：<span style="color:var(--success);">(${escapeHtml(q.correctKey || "--")})</span></strong></div>` : ""}
              <div class="explanation-box-title">💡 解答內容與臨床解析（考生畫面同步顯示）</div>
              <div class="explanation-box-body">${escapeHtml(q.explanation || "（本題尚無文字詳解，可於下方直接輸入補充並同步推播）")}</div>
            </div>
          `
          : ""
      }

      <div style="margin-top:16px; padding-top:14px; border-top:1px dashed var(--border);">
        <label class="form-label" for="inline-review-explanation-input">✏️ 即時編輯／補充本題「解答內容」並同步推播給全體考生：</label>
        <textarea id="inline-review-explanation-input" class="textarea" rows="3" placeholder="在此輸入或補充臨床詳解，按下儲存後考生手機上的詳解將立即更新...">${escapeHtml(q.explanation || "")}</textarea>
        <div style="text-align:right; margin-top:8px;">
          <button type="button" id="btn-save-inline-explanation" class="btn btn-success btn-sm" data-qid="${escapeHtml(q.id)}">
            💾 更新本題詳解並同步至雲端與考生畫面
          </button>
        </div>
      </div>
    </article>
  `;

  // 綁定管理後台解答區的臨床影像畫筆工具列與互動式 Canvas
  const syncAdminStageToolsUI = () => {
    els.reviewStageContainer.querySelectorAll(".stage-toggle-draw").forEach((b) => {
      b.classList.toggle("active", state.brush.enabled);
      b.textContent = state.brush.enabled ? "✏️ 畫筆標註：開" : "✏️ 畫筆標註：關";
    });
    els.reviewStageContainer.querySelectorAll(".stage-tool-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.tool === state.brush.tool);
    });
    els.reviewStageContainer.querySelectorAll(".stage-color-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.color === state.brush.color);
    });
    els.reviewStageContainer.querySelectorAll(".stage-width-btn").forEach((b) => {
      b.classList.toggle("active", Number(b.dataset.width) === state.brush.width);
    });
    els.reviewStageContainer.querySelectorAll("canvas.annotation-overlay").forEach((c) => {
      c.classList.toggle("drawing-enabled", state.brush.enabled);
    });
  };

  els.reviewStageContainer.querySelectorAll(".stage-toggle-draw").forEach((b) => {
    b.addEventListener("click", () => {
      state.brush.enabled = !state.brush.enabled;
      syncAdminStageToolsUI();
    });
  });
  els.reviewStageContainer.querySelectorAll(".stage-tool-btn").forEach((b) => {
    b.addEventListener("click", () => {
      state.brush.tool = b.dataset.tool;
      state.brush.enabled = true;
      syncAdminStageToolsUI();
    });
  });
  els.reviewStageContainer.querySelectorAll(".stage-color-btn").forEach((b) => {
    b.addEventListener("click", () => {
      state.brush.color = b.dataset.color;
      state.brush.enabled = true;
      syncAdminStageToolsUI();
    });
  });
  els.reviewStageContainer.querySelectorAll(".stage-width-btn").forEach((b) => {
    b.addEventListener("click", () => {
      state.brush.width = Number(b.dataset.width);
      syncAdminStageToolsUI();
    });
  });
  els.reviewStageContainer.querySelectorAll(".stage-undo-btn").forEach((b) => {
    b.addEventListener("click", async () => {
      const key = b.dataset.annoKey;
      const list = [...(state.annotationsByMedia[key] || [])];
      if (list.length === 0) return;
      list.pop();
      state.annotationsByMedia[key] = list;
      redrawAdminAnnotationCanvases();
      await pushAnnotationsToCloud();
    });
  });
  els.reviewStageContainer.querySelectorAll(".stage-clear-btn").forEach((b) => {
    b.addEventListener("click", async () => {
      const key = b.dataset.annoKey;
      state.annotationsByMedia[key] = [];
      redrawAdminAnnotationCanvases();
      await pushAnnotationsToCloud();
      showToast("已清除此張影像的畫筆標註（考生端已同步清除）", "info");
    });
  });
  els.reviewStageContainer.querySelectorAll(".btn-open-admin-anno-lightbox").forEach((btn) => {
    btn.addEventListener("click", () => {
      const img = q.images?.[Number(btn.dataset.midx)];
      const src = getMediaDataUrl(img);
      if (src) openImageLightbox(src, img.tag || "臨床影像", img.label, btn.dataset.annoKey);
    });
  });
  els.reviewStageContainer.querySelectorAll("canvas.annotation-overlay[data-anno-key]").forEach((canvas) => {
    const key = canvas.dataset.annoKey;
    const imgEl = canvas.parentElement?.querySelector("img");
    const doRedraw = () => renderStrokesToCanvas(canvas, state.annotationsByMedia[key] || []);
    if (imgEl) {
      if (imgEl.complete) setTimeout(doRedraw, 30);
      else imgEl.addEventListener("load", doRedraw, { once: true });
    }
    const cleanup = attachInteractiveAnnotator(canvas, {
      getStrokes: () => state.annotationsByMedia[key] || [],
      getBrush: () => state.brush,
      onChange: (nextStrokes) => {
        state.annotationsByMedia[key] = sanitizeStrokeList(nextStrokes);
        pushAnnotationsToCloud();
      }
    });
    state.stageAnnotatorCleanups.push(cleanup);
  });

  document.getElementById("btn-save-inline-explanation")?.addEventListener("click", async (e) => {
    const qid = e.target.dataset.qid;
    const newExp = document.getElementById("inline-review-explanation-input")?.value.trim() || "";
    const targetQ = state.questions.find((item) => item.id === qid);
    if (targetQ) targetQ.explanation = newExp;
    if (state.answerKey?.items?.[qid]) {
      state.answerKey.items[qid].explanation = newExp;
    }

    try {
      if (state.answerKey?.items) {
        await setDoc(doc(state.db, ...COLLECTIONS.SECRET_KEY_DOC), {
          items: state.answerKey.items,
          updatedAt: serverTimestamp()
        });
      }
      if (isLiveBroadcastActive()) {
        await pushLiveReviewToCloud();
      }
      renderLiveReviewAdminUI();
      showToast("✅ 已更新本題解答詳解並即時同步至所有考生畫面！");
    } catch (err) {
      showToast(`更新詳解失敗：${err.message}`, "danger");
    }
  });
}

function initLiveReviewUI() {
  els.btnStartLiveReview?.addEventListener("click", async () => {
    const pool = getReviewPoolQuestions();
    if (pool.length === 0) {
      alert("目前雲端尚無已儲存的考卷題目，請先至「📝 題庫匯入與臨床影像」儲存題庫！");
      return;
    }

    if (state.exam?.status !== "ended") {
      const ok = confirm(
        "目前測驗尚未處於「已結束」狀態。\n\n為確保標準答案絕不在測驗作答中外洩，開啟「測驗後同步解答」將先自動結束本場測驗（鎖定所有考生交卷），再將解答畫面同步至考生手機。\n\n確定要結束測驗並開啟同步解答嗎？"
      );
      if (!ok) return;
      await saveExamMetaPatch({ status: "ended" });
    }

    try {
      state.reviewUI.active = true;
      state.reviewUI.mode = els.reviewModeSelect?.value || "single";
      state.reviewUI.revealAnswer = els.optReviewReveal ? els.optReviewReveal.checked : true;
      state.reviewUI.showStats = els.optReviewStats ? els.optReviewStats.checked : true;
      await pushLiveReviewToCloud();
      await pushAnnotationsToCloud();
      renderLiveReviewAdminUI();
      showToast("📡 已開啟「測驗後同步解答」！現在您切換題目或公佈詳解時，所有考生的手機畫面將即時同步顯示。");
    } catch (err) {
      showToast(`開啟同步解答失敗：${err.message}`, "danger");
    }
  });

  els.btnStopLiveReview?.addEventListener("click", async () => {
    try {
      state.reviewUI.active = false;
      await pushLiveReviewToCloud();
      await pushAnnotationsToCloud();
      renderLiveReviewAdminUI();
      showToast("🔴 已關閉同步解答廣播。", "warning");
    } catch (err) {
      showToast(`關閉失敗：${err.message}`, "danger");
    }
  });

  els.reviewModeSelect?.addEventListener("change", async () => {
    state.reviewUI.mode = els.reviewModeSelect.value;
    renderLiveReviewAdminUI();
    if (state.reviewUI.active) {
      await pushLiveReviewToCloud();
      showToast(
        state.reviewUI.mode === "all"
          ? "📚 已切換為「開放全卷解答」模式，考生可在手機自由瀏覽全卷詳解！"
          : "🎯 已切換為「單題同步講解」模式，考生畫面將跟隨您選取的題號！"
      );
    }
  });

  els.optReviewReveal?.addEventListener("change", async () => {
    state.reviewUI.revealAnswer = els.optReviewReveal.checked;
    renderLiveReviewAdminUI();
    if (isLiveBroadcastActive()) {
      await pushLiveReviewToCloud();
    }
  });

  els.optReviewStats?.addEventListener("change", async () => {
    state.reviewUI.showStats = els.optReviewStats.checked;
    renderLiveReviewAdminUI();
    if (isLiveBroadcastActive()) {
      await pushLiveReviewToCloud();
    }
  });

  els.btnReviewPrev?.addEventListener("click", async () => {
    if (state.reviewUI.currentIndex > 0) {
      state.reviewUI.currentIndex -= 1;
      renderLiveReviewAdminUI();
      if (isLiveBroadcastActive()) await pushLiveReviewToCloud();
    }
  });

  els.btnReviewNext?.addEventListener("click", async () => {
    const pool = getReviewPoolQuestions();
    if (state.reviewUI.currentIndex < pool.length - 1) {
      state.reviewUI.currentIndex += 1;
      renderLiveReviewAdminUI();
      if (isLiveBroadcastActive()) await pushLiveReviewToCloud();
    }
  });

  els.btnReviewToggleReveal?.addEventListener("click", async () => {
    state.reviewUI.revealAnswer = !state.reviewUI.revealAnswer;
    if (els.optReviewReveal) els.optReviewReveal.checked = state.reviewUI.revealAnswer;
    renderLiveReviewAdminUI();
    if (isLiveBroadcastActive()) await pushLiveReviewToCloud();
  });
}

// =========================================================
// TAB 4 UI：學員名單管理（手動單筆新增／移除 ＋ Excel 批次貼上）
// =========================================================
function renderRosterTableUI(roster = []) {
  if (!els.rosterListBody) return;
  const list = Array.isArray(roster) ? roster : [];
  if (els.rosterListCountBadge) {
    els.rosterListCountBadge.textContent = `目前 ${list.length} 位學員`;
  }
  if (list.length === 0) {
    els.rosterListBody.innerHTML = `<tr><td colspan="4" style="text-align:center; color:var(--text-muted);">目前尚無學員，請由上方手動新增或下方批次貼入</td></tr>`;
    return;
  }

  els.rosterListBody.innerHTML = list
    .map(
      (s, idx) => `
      <tr>
        <td>${idx + 1}</td>
        <td><strong>${escapeHtml(s.id)}</strong></td>
        <td>${escapeHtml(s.name)}</td>
        <td>
          <button type="button" class="btn btn-danger btn-sm btn-remove-roster-item" data-sid="${escapeHtml(s.id)}">🗑️ 移除</button>
        </td>
      </tr>`
    )
    .join("");

  els.rosterListBody.querySelectorAll(".btn-remove-roster-item").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const sid = btn.dataset.sid;
      const current = Array.isArray(state.exam?.roster) ? state.exam.roster : parseRosterText(els.rosterTextarea.value);
      const target = current.find((x) => x.id === sid);
      if (!target) return;
      if (!confirm(`確定要從應考名單中移除「${target.id} ${target.name}」嗎？`)) return;
      const nextRoster = current.filter((x) => x.id !== sid);
      try {
        await saveExamMetaPatch({ roster: nextRoster });
        els.rosterTextarea.value = nextRoster.map((s) => `${s.id} ${s.name}`).join("\n");
        els.rosterCountHint.textContent = `已辨識 ${nextRoster.length} 位學員`;
        renderRosterTableUI(nextRoster);
        showToast(`已移除學員「${target.id} ${target.name}」並同步雲端。`, "warning");
      } catch (err) {
        showToast(`移除失敗：${err.message}`, "danger");
      }
    });
  });
}

function initRosterUI() {
  els.rosterAddForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const rawId = (els.rosterAddId?.value || "").trim();
    const cleanId = rawId.replace(/[^A-Za-z0-9_\-]/g, "");
    const name = (els.rosterAddName?.value || "").trim();

    if (!cleanId) {
      alert("員編／學號請輸入英文字母或數字（例如 R101、NP205、113001）。");
      els.rosterAddId?.focus();
      return;
    }
    if (!name) {
      alert("請輸入學員姓名。");
      els.rosterAddName?.focus();
      return;
    }

    const current = Array.isArray(state.exam?.roster) ? [...state.exam.roster] : parseRosterText(els.rosterTextarea.value);
    const existingIdx = current.findIndex((x) => x.id === cleanId);
    if (existingIdx >= 0) {
      const overwrite = confirm(`員編／學號「${cleanId}」已存在（原姓名：${current[existingIdx].name}），是否更新為「${name}」？`);
      if (!overwrite) return;
      current[existingIdx] = { id: cleanId, name };
    } else {
      current.push({ id: cleanId, name });
    }

    els.btnAddSingleStudent.disabled = true;
    try {
      await saveExamMetaPatch({ roster: current });
      els.rosterTextarea.value = current.map((s) => `${s.id} ${s.name}`).join("\n");
      els.rosterCountHint.textContent = `已辨識 ${current.length} 位學員`;
      renderRosterTableUI(current);
      els.rosterAddId.value = "";
      els.rosterAddName.value = "";
      els.rosterAddId.focus();
      showToast(`✅ 已新增學員「${cleanId} ${name}」並立即同步雲端（目前共 ${current.length} 位）！`);
    } catch (err) {
      showToast(`新增學員失敗：${err.message}`, "danger");
    } finally {
      els.btnAddSingleStudent.disabled = false;
    }
  });

  els.rosterTextarea.addEventListener("input", () => {
    const parsed = parseRosterText(els.rosterTextarea.value);
    els.rosterCountHint.textContent = `已辨識 ${parsed.length} 位學員`;
  });

  els.btnFillSampleRoster.addEventListener("click", () => {
    const sample = [
      "R101 王冠宇（R1住院醫師）",
      "R102 林柏翰（R1住院醫師）",
      "R201 陳品妤（R2住院醫師）",
      "R202 張哲維（R2住院醫師）",
      "R301 李佳穎（R3總醫師）",
      "NP101 吳婉婷（專科護理師）",
      "NP102 黃郁雯（專科護理師）",
      "NP103 劉心怡（專科護理師）",
      "NP104 蔡佳蓉（專科護理師）",
      "NP105 楊雅惠（專科護理師）",
      "NP106 許靜宜（專科護理師）",
      "NP107 鄭惠文（專科護理師）"
    ].join("\n");
    els.rosterTextarea.value = sample;
    els.rosterCountHint.textContent = "已辨識 12 位學員";
  });

  els.btnSaveRoster.addEventListener("click", async () => {
    const roster = parseRosterText(els.rosterTextarea.value);
    if (roster.length === 0) {
      alert("請輸入至少一位學員的「員編／學號 姓名」。");
      return;
    }
    try {
      await saveExamMetaPatch({ roster });
      renderRosterTableUI(roster);
      showToast(`已成功儲存 ${roster.length} 位應考學員名單！`);
    } catch (err) {
      showToast(`儲存名單失敗：${err.message}`, "danger");
    }
  });
}

// =========================================================
// TAB 5 UI：成績總表、詳細複核與 Excel 匯出
// =========================================================
function formatRankCellHtml(rank) {
  if (rank === null || rank === undefined) return `<span style="color:var(--text-muted);">--</span>`;
  if (rank === 1) return `<span class="badge badge-warning" style="background:#fef3c7; color:#b45309; border-color:#fcd34d;">🥇 第 1 名</span>`;
  if (rank === 2) return `<span class="badge badge-neutral" style="background:#f1f5f9; color:#334155;">🥈 第 2 名</span>`;
  if (rank === 3) return `<span class="badge badge-warning" style="background:#ffedd5; color:#9a3412; border-color:#fdba74;">🥉 第 3 名</span>`;
  return `<strong>#${rank}</strong>`;
}

function buildRankedGradeRowModels() {
  const roster = state.exam?.roster || [];
  const rawEntries = roster.map((student, rosterIndex) => {
    const sub = state.submissions[student.id];
    const grade = state.grades[student.id];
    const assignedIds = sub ? getAssignedQuestionIdsForStudent(student.id) : null;
    const displayGrade =
      grade ||
      (sub && state.answerKey && Object.keys(state.answerKey.items || {}).length > 0
        ? gradeFullSubmission(sub, state.answerKey, {}, assignedIds)
        : null);
    const hasScore = Boolean(displayGrade);
    return {
      student,
      studentId: student.id,
      sub,
      grade,
      displayGrade,
      hasScore,
      totalScore: hasScore ? Number(displayGrade.totalScore || 0) : null,
      rosterIndex
    };
  });

  const sortMode = els.gradesSortSelect?.value || "score_desc";
  return sortAndRankGradeEntries(rawEntries, sortMode);
}

function renderGradesTable() {
  const roster = state.exam?.roster || [];
  const submittedGrades = [];
  const rankedRows = buildRankedGradeRowModels();

  const rowsHtml = rankedRows
    .map((entry) => {
      const { student, sub, grade, displayGrade, rank } = entry;

      if (sub?.status === "submitted" && grade) {
        submittedGrades.push(grade.totalScore);
      }

      const blurCount = Number(sub?.blurCount || 0);
      const blurSecs = Number(sub?.blurTotalSeconds || 0);
      const blurEvents = Array.isArray(sub?.blurEvents) ? sub.blurEvents : [];
      const isCurrentlyAway =
        sub?.status !== "submitted" &&
        blurEvents.length > 0 &&
        Boolean(blurEvents[blurEvents.length - 1]?.ongoing);

      const blurLabel = isCurrentlyAway
        ? `<span class="badge badge-away-live">🚨 正在離開（第 ${blurCount} 次）</span>`
        : blurCount > 0
          ? `<span class="badge badge-danger">${blurCount} 次 / ${blurSecs} 秒</span>`
          : sub
            ? `<span class="badge badge-success">0 次</span>`
            : "--";

      const isProvisional = Boolean(sub && sub.status !== "submitted" && displayGrade);

      return `
        <tr class="${blurCount > 0 || isCurrentlyAway ? "row-alert" : ""}">
          <td>${formatRankCellHtml(rank)}</td>
          <td><strong>${escapeHtml(student.id)}</strong></td>
          <td>${escapeHtml(student.name)}</td>
          <td>${displayGrade ? `${displayGrade.mcqScore} / ${displayGrade.mcqMax}（對 ${displayGrade.mcqCorrectCount}/${displayGrade.mcqTotalCount} 題）` : "--"}</td>
          <td>${displayGrade ? `${displayGrade.essayScore} / ${displayGrade.essayMax}` : "--"}</td>
          <td>${
            displayGrade
              ? isProvisional
                ? `<span class="badge badge-info">暫計 ${displayGrade.totalScore}</span>`
                : `<strong style="font-size:1.05rem; color:${displayGrade.totalScore >= 60 ? "var(--success)" : "var(--danger)"};">${displayGrade.totalScore}</strong>`
              : "--"
          }</td>
          <td>${blurLabel}</td>
          <td>${sub?.submittedAt ? formatDateTime(sub.submittedAt) : sub ? `<span class="badge badge-warning">作答中</span>` : "--"}</td>
          <td>
            ${sub ? `<button type="button" class="btn btn-primary btn-sm btn-open-grade-detail" data-sid="${escapeHtml(student.id)}">詳細與複核</button>` : `<span style="color:var(--text-muted);">未作答</span>`}
          </td>
        </tr>
      `;
    })
    .join("");

  els.gradesTableBody.innerHTML =
    rowsHtml || `<tr><td colspan="9" style="text-align:center; color:var(--text-muted);">尚無學員名單</td></tr>`;

  els.gradeStatCount.textContent = `${submittedGrades.length} / ${roster.length}`;
  if (submittedGrades.length > 0) {
    const avg = submittedGrades.reduce((a, b) => a + b, 0) / submittedGrades.length;
    const max = Math.max(...submittedGrades);
    const min = Math.min(...submittedGrades);
    const pass = submittedGrades.filter((s) => s >= 60).length;
    els.gradeStatAvg.textContent = avg.toFixed(1);
    els.gradeStatMinmax.textContent = `${max} / ${min}`;
    els.gradeStatPass.textContent = String(pass);
  } else {
    els.gradeStatAvg.textContent = "--";
    els.gradeStatMinmax.textContent = "--";
    els.gradeStatPass.textContent = "0";
  }

  els.gradesTableBody.querySelectorAll(".btn-open-grade-detail").forEach((btn) => {
    btn.addEventListener("click", () => openStudentDetailModal(btn.dataset.sid));
  });
}

function openStudentDetailModal(studentId) {
  state.activeDetailStudentId = studentId;
  const sub = state.submissions[studentId];
  const grade = state.grades[studentId];
  if (!sub) return;

  const assignedQuestions = getAssignedQuestionsForStudent(studentId);
  const assignedIds = assignedQuestions.length > 0 ? assignedQuestions.map((q) => q.id) : null;
  const answerKeyItems = state.answerKey?.items || {};

  const computed =
    grade ||
    (state.answerKey ? gradeFullSubmission(sub, state.answerKey, {}, assignedIds) : { breakdown: {}, totalScore: 0, totalMax: 0 });
  const manualOverrides = grade?.manualOverrides || {};

  els.detailModalTitle.textContent = `${studentId} ${sub.studentName || ""} — 作答明細與批改複核`;
  els.detailModalSubtitle.textContent = `目前總分：${computed.totalScore} / ${computed.totalMax} ｜ 狀態：${sub.status === "submitted" ? "已交卷" : "作答中"} ｜ 實考題數：${assignedQuestions.length} 題`;

  const blurEvents = Array.isArray(sub.blurEvents) ? sub.blurEvents : [];
  let blurSectionHtml = "";
  if (blurEvents.length > 0) {
    const listHtml = blurEvents
      .map((ev, i) =>
        ev.ongoing
          ? `<li>第 ${i + 1} 次：${formatDateTime(ev.at)}（<strong style="color:var(--danger);">目前仍在離開畫面中</strong>）</li>`
          : `<li>第 ${i + 1} 次：${formatDateTime(ev.at)}（離開約 <strong>${ev.seconds} 秒</strong>）</li>`
      )
      .join("");
    blurSectionHtml = `
      <div class="alert alert-danger">
        <strong>🚨 離頁異常紀錄（共 ${sub.blurCount || blurEvents.length} 次，累計 ${sub.blurTotalSeconds || 0} 秒）</strong>
        <ul style="margin:6px 0 0 18px; padding:0; font-size:0.86rem;">${listHtml}</ul>
      </div>
    `;
  } else {
    blurSectionHtml = `<div class="alert alert-success">✅ 無任何離開測驗畫面之異常紀錄。</div>`;
  }

  const detailSource = assignedQuestions.length > 0 ? assignedQuestions : state.questions;
  const essays = detailSource.filter((q) => q.type === "essay");
  const essayHtml = essays
    .map((q, idx) => {
      const b = computed.breakdown?.[q.id] || {};
      const manualVal =
        manualOverrides[q.id] !== undefined && manualOverrides[q.id] !== null ? manualOverrides[q.id] : "";
      const hitTags = (b.matchedKeywords || []).map((k) => `<span class="kw-tag kw-hit">✓ ${escapeHtml(k)}</span>`).join("");
      const missTags = (b.missedKeywords || []).map((k) => `<span class="kw-tag kw-miss">✗ ${escapeHtml(k)}</span>`).join("");

      return `
        <div class="q-editor-card">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:8px;">
            <strong>問答題 ${idx + 1}（滿分 ${q.points} 分）</strong>
            <span class="badge badge-info">系統關鍵字自動得分：${b.autoScore ?? 0} 分（命中 ${b.hitCount ?? 0}/${b.totalKeywords ?? 0}）</span>
          </div>
          <p style="margin:0 0 8px; font-weight:600;">${escapeHtml(q.stem)}</p>
          <div style="background:#f8fafc; border:1px solid var(--border); border-radius:8px; padding:10px; margin-bottom:10px; white-space:pre-wrap;">
            ${escapeHtml(sub.answers?.[q.id] || "（未作答）")}
          </div>
          <div style="margin-bottom:10px;">
            <small style="color:var(--text-muted); font-weight:600;">關鍵字比對結果：</small><br/>
            ${hitTags}${missTags || (!hitTags ? '<span style="color:var(--text-muted);">未設定關鍵字</span>' : "")}
          </div>
          <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
            <label class="form-label" style="margin:0;">老師手動複核分數（留空則採系統自動給分）：</label>
            <input class="input manual-score-input" type="number" step="0.5" min="0" max="${q.points}" style="width:110px; padding:6px 8px;" data-qid="${escapeHtml(q.id)}" value="${escapeHtml(manualVal)}" placeholder="${b.autoScore ?? 0}" />
          </div>
        </div>
      `;
    })
    .join("");

  const mcqs = detailSource.filter((q) => q.type === "mcq");
  const mcqRows = mcqs
    .map((q, idx) => {
      const b = computed.breakdown?.[q.id] || {};
      const chosen = sub.answers?.[q.id] || "未答";
      const correctAns = answerKeyItems[q.id]?.correctKey || q.correctKey || "--";
      const ok = b.isCorrect;
      return `
        <tr>
          <td>第 ${idx + 1} 題</td>
          <td style="max-width:340px;">${escapeHtml((q.stem || "").slice(0, 60))}${(q.stem || "").length > 60 ? "..." : ""}</td>
          <td>${escapeHtml(chosen)}</td>
          <td>${escapeHtml(correctAns)}</td>
          <td>${ok ? `<span class="badge badge-success">+${b.finalScore ?? q.points}</span>` : `<span class="badge badge-danger">0</span>`}</td>
        </tr>
      `;
    })
    .join("");

  els.detailModalBody.innerHTML = `
    ${blurSectionHtml}
    <h4 style="margin:14px 0 8px;">✍️ 問答題作答與關鍵字批改</h4>
    ${essayHtml || `<p class="card-subtitle">本考卷無問答題</p>`}
    <h4 style="margin:18px 0 8px;">☑️ 選擇題作答明細</h4>
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr><th>題號</th><th>題幹摘要</th><th>學員作答</th><th>正確答案</th><th>得分</th></tr>
        </thead>
        <tbody>${mcqRows}</tbody>
      </table>
    </div>
  `;

  els.modalStudentDetail.classList.remove("hidden");
}

els.btnSaveManualOverrides.addEventListener("click", async () => {
  const sid = state.activeDetailStudentId;
  if (!sid || !state.submissions[sid]) return;

  const overrides = {};
  els.detailModalBody.querySelectorAll(".manual-score-input").forEach((inp) => {
    const val = inp.value.trim();
    if (val !== "" && Number.isFinite(Number(val))) {
      overrides[inp.dataset.qid] = Number(val);
    }
  });

  try {
    await computeAndSaveGrade(sid, state.submissions[sid], overrides);
    els.modalStudentDetail.classList.add("hidden");
    showToast(`已儲存 ${sid} 的複核成績！`);
  } catch (err) {
    showToast(`儲存複核成績失敗：${err.message}`, "danger");
  }
});

els.btnCloseDetailModal.addEventListener("click", () => els.modalStudentDetail.classList.add("hidden"));
els.btnCloseDetailModal2.addEventListener("click", () => els.modalStudentDetail.classList.add("hidden"));

els.btnRegradeAll.addEventListener("click", async () => {
  if (!state.answerKey || Object.keys(state.answerKey.items || {}).length === 0) {
    alert("尚無標準答案資料，請先儲存題庫。");
    return;
  }
  let count = 0;
  for (const [sid, sub] of Object.entries(state.submissions)) {
    if (sub.status === "submitted") {
      const existingOverrides = state.grades[sid]?.manualOverrides || {};
      await computeAndSaveGrade(sid, sub, existingOverrides);
      count += 1;
    }
  }
  showToast(`🔄 已完成重新自動批改（共 ${count} 份已交卷考卷，並保留手動複核分數）。`);
});

els.gradesSortSelect?.addEventListener("change", renderGradesTable);

els.btnExportExcel.addEventListener("click", () => {
  const roster = state.exam?.roster || [];
  if (roster.length === 0) {
    alert("尚無學員名單可匯出。");
    return;
  }

  const rankedRows = buildRankedGradeRowModels();
  const rows = rankedRows.map(({ student, sub, displayGrade, rank }) => {
    return {
      排名: rank ?? "",
      員編或學號: student.id,
      姓名: student.name,
      授課老師: state.exam?.instructorName || "",
      交卷狀態: sub?.status === "submitted" ? "已交卷" : sub ? "作答中/未交" : "未到考",
      選擇題得分: displayGrade ? displayGrade.mcqScore : "",
      選擇題答對題數: displayGrade ? `${displayGrade.mcqCorrectCount}/${displayGrade.mcqTotalCount}` : "",
      問答題得分: displayGrade ? displayGrade.essayScore : "",
      總分: displayGrade ? displayGrade.totalScore : "",
      離頁異常次數: sub ? Number(sub.blurCount || 0) : 0,
      離頁累計秒數: sub ? Number(sub.blurTotalSeconds || 0) : 0,
      交卷時間: sub?.submittedAt ? formatDateTime(sub.submittedAt) : ""
    };
  });

  const fileName = `${(state.exam?.title || "教案測驗成績單").replace(/[\\/:*?"<>|]/g, "_")}_${new Date().toISOString().slice(0, 10)}`;

  if (window.XLSX) {
    const wb = window.XLSX.utils.book_new();
    const ws = window.XLSX.utils.json_to_sheet(rows);
    window.XLSX.utils.book_append_sheet(wb, ws, "成績總表");
    window.XLSX.writeFile(wb, `${fileName}.xlsx`);
    showToast("📥 已匯出 Excel 成績單！");
  } else {
    const headers = Object.keys(rows[0]);
    const csvLines = [
      headers.join(","),
      ...rows.map((r) => headers.map((h) => `"${String(r[h] ?? "").replace(/"/g, '""')}"`).join(","))
    ];
    const blob = new Blob(["\uFEFF" + csvLines.join("\r\n")], { type: "text/csv;charset=utf-8;" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${fileName}.csv`;
    a.click();
    showToast("📥 已匯出 CSV 成績單！");
  }
});

// =========================================================
// TAB 6 UI：題目答對／答錯率統計分析
// =========================================================
function getCurrentAnalyticsData() {
  const pool =
    state.publicPaperQuestions.length > 0
      ? state.publicPaperQuestions
      : state.questions.filter((q) => q.selected !== false);
  return computeQuestionStatistics(
    pool,
    state.answerKey || { items: {} },
    state.submissions,
    state.grades,
    (sid) => getAssignedQuestionIdsForStudent(sid)
  );
}

function renderQuestionAnalytics() {
  if (!els.analyticsBarOverview || !els.analyticsDetailCards) return;

  const stats = getCurrentAnalyticsData();
  els.analyticsSubmittedCount.textContent = String(stats.submittedStudentCount);
  els.analyticsAvgRate.textContent = stats.submittedStudentCount > 0 ? `${stats.overallAvgCorrectRate}%` : "--";
  els.analyticsHardest.textContent = stats.hardest
    ? `第 ${stats.hardest.index} 題（錯 ${stats.hardest.wrongRate}%）`
    : "--";
  els.analyticsEasiest.textContent = stats.easiest
    ? `第 ${stats.easiest.index} 題（對 ${stats.easiest.correctRate}%）`
    : "--";

  if (stats.questions.length === 0) {
    els.analyticsBarOverview.innerHTML = `<div class="alert alert-info">目前尚未儲存考卷題目，請先至「📝 題庫匯入與臨床影像」儲存考卷。</div>`;
    els.analyticsDetailCards.innerHTML = "";
    return;
  }

  if (stats.submittedStudentCount === 0) {
    els.analyticsBarOverview.innerHTML = `<div class="alert alert-info">目前尚無已交卷學員，待學員交卷後此處將自動呈現每一題的答對／答錯百分比長條圖（Bar）。</div>`;
    els.analyticsDetailCards.innerHTML = "";
    return;
  }

  const sortMode = els.analyticsSortSelect?.value || "index";
  const sorted = [...stats.questions];
  if (sortMode === "wrong_desc") {
    sorted.sort((a, b) => b.wrongRate - a.wrongRate || a.index - b.index);
  } else if (sortMode === "correct_desc") {
    sorted.sort((a, b) => b.correctRate - a.correctRate || a.index - b.index);
  } else {
    sorted.sort((a, b) => a.index - b.index);
  }

  if (els.analyticsSingleQSelect) {
    const prevSelected = els.analyticsSingleQSelect.value;
    els.analyticsSingleQSelect.innerHTML = sorted
      .map(
        (q) =>
          `<option value="${escapeHtml(q.id)}">第 ${q.index} 題（${q.type === "mcq" ? "選擇" : "問答"}｜對 ${q.correctRate}% / 錯 ${q.wrongRate}%）</option>`
      )
      .join("");
    if (prevSelected && sorted.some((q) => q.id === prevSelected)) {
      els.analyticsSingleQSelect.value = prevSelected;
    }
  }

  const viewMode = els.analyticsViewSelect?.value || "both";
  els.analyticsSingleQSelect?.classList.toggle("hidden", viewMode !== "single");

  const overviewHtml = sorted
    .map((q) => {
      const cPct = q.correctRate;
      const wPct = q.wrongRate;
      const countText =
        q.assignedCount === 0
          ? "無人抽到此題"
          : q.type === "mcq"
            ? `對 ${q.correctCount}/${q.assignedCount} 人（錯 ${q.wrongCount}）`
            : `平均 ${q.avgScore}/${q.points} 分（${q.assignedCount}人）`;

      const barHtml =
        q.assignedCount === 0
          ? `<div class="stacked-bar-track"><div style="width:100%; text-align:center; font-size:0.75rem; color:var(--text-muted); line-height:22px;">無作答資料</div></div>`
          : `
            <div class="stacked-bar-track" title="答對 ${cPct}% / 答錯 ${wPct}%">
              ${cPct > 0 ? `<div class="stacked-bar-correct" style="width:${cPct}%;">${cPct >= 14 ? `對 ${cPct}%` : ""}</div>` : ""}
              ${wPct > 0 ? `<div class="stacked-bar-wrong" style="width:${wPct}%;">${wPct >= 14 ? `錯 ${wPct}%` : ""}</div>` : ""}
            </div>
          `;

      return `
        <div class="bar-overview-row" data-qid="${escapeHtml(q.id)}" style="cursor:pointer;" title="點擊捲動至該題詳細選項分析">
          <div>
            <strong>第 ${q.index} 題</strong>
            <span class="badge ${q.type === "mcq" ? "badge-info" : "badge-warning"}" style="margin-left:2px;">${q.type === "mcq" ? "選" : "問"}</span>
          </div>
          <div style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(q.stem)}">
            ${escapeHtml(q.stem)}
          </div>
          <div>${barHtml}</div>
          <div style="text-align:right; font-size:0.82rem; color:var(--text-muted); font-variant-numeric:tabular-nums;">
            ${countText}
          </div>
        </div>
      `;
    })
    .join("");

  els.analyticsBarOverview.innerHTML = overviewHtml;
  els.analyticsBarOverview.querySelectorAll(".bar-overview-row").forEach((row) => {
    row.addEventListener("click", () => {
      const qid = row.dataset.qid;
      if (els.analyticsViewSelect.value === "overview") {
        els.analyticsViewSelect.value = "both";
        renderQuestionAnalytics();
      } else if (els.analyticsViewSelect.value === "single") {
        els.analyticsSingleQSelect.value = qid;
        renderQuestionAnalytics();
      }
      const target = document.getElementById(`analytics-card-${qid}`);
      if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  });

  if (viewMode === "overview") {
    els.analyticsDetailSection.classList.add("hidden");
    return;
  }
  els.analyticsDetailSection.classList.remove("hidden");

  const detailList =
    viewMode === "single"
      ? sorted.filter((q) => q.id === els.analyticsSingleQSelect?.value)
      : sorted;

  els.analyticsDetailCards.innerHTML = detailList
    .map((q) => {
      const cPct = q.correctRate;
      const wPct = q.wrongRate;

      let innerBreakdownHtml = "";
      if (q.type === "mcq") {
        const maxWrongCount = Math.max(
          0,
          ...q.optionBreakdown.filter((o) => !o.isCorrect).map((o) => o.count)
        );
        const optsHtml = q.optionBreakdown
          .map((opt) => {
            const barClass = opt.isCorrect
              ? "is-correct"
              : opt.count > 0 && opt.count === maxWrongCount
                ? "is-wrong-popular"
                : "";
            return `
              <div class="opt-bar-row">
                <div><strong style="color:${opt.isCorrect ? "var(--success)" : "var(--text)"};">(${escapeHtml(opt.key)})${opt.isCorrect ? "✓" : ""}</strong></div>
                <div style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(opt.text)}">${escapeHtml(opt.text)}</div>
                <div class="opt-bar-track"><div class="opt-bar-fill ${barClass}" style="width:${opt.pct}%;"></div></div>
                <div style="text-align:right; font-variant-numeric:tabular-nums;"><strong>${opt.pct}%</strong> (${opt.count}人)</div>
              </div>
            `;
          })
          .join("");

        const unansNote =
          q.unansweredCount > 0
            ? `<div class="form-hint" style="color:var(--danger);">另有 ${q.unansweredCount} 人未作答</div>`
            : "";

        innerBreakdownHtml = `
          <div style="margin-top:12px;">
            <div style="font-size:0.84rem; font-weight:700; color:var(--text-muted); margin-bottom:6px;">各選項作答比率（正確答案：(${escapeHtml(q.correctKey || "--")})）</div>
            ${optsHtml}
            ${unansNote}
          </div>
        `;
      } else {
        const kwHtml = (q.keywordBreakdown || [])
          .map(
            (kw) => `
            <div class="opt-bar-row" style="grid-template-columns: minmax(140px, 1.4fr) minmax(140px, 1.6fr) 100px;">
              <div><strong>${escapeHtml(kw.keyword)}</strong></div>
              <div class="opt-bar-track"><div class="opt-bar-fill is-correct" style="width:${kw.pct}%;"></div></div>
              <div style="text-align:right; font-variant-numeric:tabular-nums;"><strong>${kw.pct}%</strong> (${kw.count}/${q.assignedCount})</div>
            </div>
          `
          )
          .join("");

        innerBreakdownHtml = `
          <div style="margin-top:12px;">
            <div style="font-size:0.84rem; font-weight:700; color:var(--text-muted); margin-bottom:6px;">
              問答題得分概況：平均 <strong>${q.avgScore} / ${q.points}</strong> 分（滿分 ${q.fullScoreCount} 人、0 分 ${q.zeroCount} 人）｜各關鍵字命中率：
            </div>
            ${kwHtml || `<div class="form-hint">此題未設定關鍵字</div>`}
          </div>
        `;
      }

      return `
        <article class="card" id="analytics-card-${escapeHtml(q.id)}">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:8px;">
            <div>
              <strong style="font-size:1.02rem; color:var(--primary);">第 ${q.index} 題</strong>
              <span class="badge ${q.type === "mcq" ? "badge-info" : "badge-warning"}">${q.type === "mcq" ? "選擇題" : "問答題"} ${q.points} 分</span>
              <span class="badge badge-neutral">抽考人數：${q.assignedCount} 人</span>
            </div>
            <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center;">
              <span class="badge badge-success">${q.type === "mcq" ? `答對 ${cPct}% (${q.correctCount}人)` : `平均得分率 ${cPct}%`}</span>
              <span class="badge badge-danger">${q.type === "mcq" ? `答錯 ${wPct}% (${q.wrongCount}人)` : `失分率 ${wPct}%`}</span>
              <button type="button" class="btn btn-accent btn-sm btn-jump-review-q no-print" data-qindex="${q.index - 1}">
                📖 推播講解此題
              </button>
            </div>
          </div>
          <p style="margin:0 0 10px; font-weight:600; white-space:pre-wrap;">${escapeHtml(q.stem)}</p>
          <div class="stacked-bar-track" style="height:26px;">
            ${cPct > 0 ? `<div class="stacked-bar-correct" style="width:${cPct}%;">${cPct >= 10 ? `對 ${cPct}%` : ""}</div>` : ""}
            ${wPct > 0 ? `<div class="stacked-bar-wrong" style="width:${wPct}%;">${wPct >= 10 ? `錯 ${wPct}%` : ""}</div>` : ""}
          </div>
          ${innerBreakdownHtml}
        </article>
      `;
    })
    .join("");

  els.analyticsDetailCards.querySelectorAll(".btn-jump-review-q").forEach((btn) => {
    btn.addEventListener("click", async () => {
      state.reviewUI.currentIndex = Number(btn.dataset.qindex) || 0;
      switchTab("review");
      if (isLiveBroadcastActive()) {
        await pushLiveReviewToCloud();
        showToast(`📡 已同步將考生畫面切換至第 ${state.reviewUI.currentIndex + 1} 題！`);
      }
    });
  });
}

function initAnalyticsAndScoreSettingsUI() {
  els.analyticsSortSelect?.addEventListener("change", renderQuestionAnalytics);
  els.analyticsViewSelect?.addEventListener("change", renderQuestionAnalytics);
  els.analyticsSingleQSelect?.addEventListener("change", renderQuestionAnalytics);

  els.btnPrintAnalytics?.addEventListener("click", () => {
    window.print();
  });

  els.btnExportAnalyticsExcel?.addEventListener("click", () => {
    const stats = getCurrentAnalyticsData();
    if (stats.questions.length === 0) {
      alert("尚無題目統計資料可匯出。");
      return;
    }

    const rows = stats.questions.map((q) => {
      if (q.type === "mcq") {
        const optDetail = q.optionBreakdown.map((o) => `${o.key}:${o.count}人(${o.pct}%)`).join(" / ");
        return {
          題號: q.index,
          題型: "選擇題",
          配分: q.points,
          題幹: q.stem,
          正確答案: q.correctKey,
          作答人數: q.assignedCount,
          答對人數: q.correctCount,
          答對率: `${q.correctRate}%`,
          答錯人數: q.wrongCount,
          答錯率: `${q.wrongRate}%`,
          選項或關鍵字分佈: optDetail
        };
      }
      const kwDetail = (q.keywordBreakdown || []).map((k) => `${k.keyword}:${k.count}人(${k.pct}%)`).join(" / ");
      return {
        題號: q.index,
        題型: "問答題",
        配分: q.points,
        題幹: q.stem,
        正確答案: "關鍵字計分",
        作答人數: q.assignedCount,
        答對人數: `平均 ${q.avgScore} 分`,
        答對率: `${q.correctRate}%`,
        答錯人數: `未滿分 ${q.wrongCount} 人`,
        答錯率: `${q.wrongRate}%`,
        選項或關鍵字分佈: kwDetail
      };
    });

    const fileName = `${(state.exam?.title || "教案測驗").replace(/[\\/:*?"<>|]/g, "_")}_逐題統計_${new Date().toISOString().slice(0, 10)}`;
    if (window.XLSX) {
      const wb = window.XLSX.utils.book_new();
      const ws = window.XLSX.utils.json_to_sheet(rows);
      window.XLSX.utils.book_append_sheet(wb, ws, "逐題答對率統計");
      window.XLSX.writeFile(wb, `${fileName}.xlsx`);
      showToast("📥 已匯出逐題統計 Excel 報表！");
    } else {
      const headers = Object.keys(rows[0]);
      const csvLines = [
        headers.join(","),
        ...rows.map((r) => headers.map((h) => `"${String(r[h] ?? "").replace(/"/g, '""')}"`).join(","))
      ];
      const blob = new Blob(["\uFEFF" + csvLines.join("\r\n")], { type: "text/csv;charset=utf-8;" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `${fileName}.csv`;
      a.click();
      showToast("📥 已匯出逐題統計 CSV 報表！");
    }
  });

  const handlePostExamToggle = async () => {
    if (els.optAllowViewWrong && els.optAllowViewScore) {
      els.optAllowViewWrong.disabled = !els.optAllowViewScore.checked;
    }
    try {
      await saveExamMetaPatch({
        allowStudentViewScore: isAllowStudentViewScore(),
        allowStudentViewWrongAnswers: isAllowStudentViewScore() && isAllowStudentViewWrongAnswers()
      });
      await syncAllSubmittedStudentResults();
      showToast(
        isAllowStudentViewScore()
          ? isAllowStudentViewWrongAnswers()
            ? "✅ 已開放考生交卷後自由選擇查看分數與錯題詳解"
            : "✅ 已開放考生查看分數（不公開錯題正解）"
          : "🔒 已關閉考生交卷後自行查看分數功能"
      );
    } catch (err) {
      showToast(`更新考後顯示設定失敗：${err.message}`, "danger");
    }
  };

  els.optAllowViewScore?.addEventListener("change", handlePostExamToggle);
  els.optAllowViewWrong?.addEventListener("change", handlePostExamToggle);
}

// =========================================================
// TAB 7 UI：歷史月份考題、影像詳解、成績與對錯率封存庫（含 Excel / PDF 下載）
// =========================================================
async function archiveCurrentExamToHistory() {
  const pool = getReviewPoolQuestions();
  if (pool.length === 0) {
    alert("目前雲端尚無考卷題目可供封存，請先建立並儲存考卷！");
    return;
  }

  if (state.exam?.status === "active") {
    const endFirst = confirm("目前測驗仍在進行中！是否要先「結束考試」鎖定交卷後，再封存至歷史月份？\n\n（按確定＝先結束考試並封存；按取消＝中止封存）");
    if (!endFirst) return;
    await saveExamMetaPatch({ status: "ended" });
  }

  const now = new Date();
  const defaultMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const inputMonth = prompt(
    "請輸入或確認本次測驗要歸檔的月份標籤（格式 YYYY-MM，例如 2026-12）：",
    defaultMonth
  );
  if (inputMonth === null) return;
  const monthKey = inputMonth.trim() || defaultMonth;

  try {
    const branding = getBrandingFormValues();
    const examSnapshot = {
      ...(state.exam || {}),
      systemTitle: branding.systemTitle,
      title: branding.title,
      instructorName: branding.instructorName
    };

    const payload = buildMonthlyArchivePayload({
      monthKey,
      exam: examSnapshot,
      poolQuestions: pool,
      answerKey: state.answerKey || { items: {} },
      submissions: state.submissions,
      grades: state.grades,
      getAssignedIdsFn: (sid) => getAssignedQuestionIdsForStudent(sid),
      formatTimeFn: formatDateTime
    });

    await setDoc(doc(state.db, COLLECTIONS.ARCHIVES, payload.archiveId), {
      ...payload,
      archivedAt: serverTimestamp()
    });

    state.activeArchiveId = payload.archiveId;
    switchTab("archives");
    showToast(`📦 已將「${monthKey}｜${payload.title}」完整封存至歷史月份（含 ${payload.questions.length} 題詳解、${payload.summary.submittedCount} 份成績與對錯率）！`);
  } catch (err) {
    console.error("封存歷史月份失敗：", err);
    showToast(`封存失敗：${err.message}`, "danger");
  }
}

function exportArchiveToExcel(arc) {
  if (!arc) return;
  const rankedArchiveGrades = sortAndRankGradeEntries(
    (arc.grades || []).map((g, idx) => ({
      ...g,
      hasScore: g.status !== "absent",
      rosterIndex: idx
    })),
    "score_desc"
  );
  const gradeRows = rankedArchiveGrades.map((g) => ({
    排名: g.rank ?? "",
    月份: arc.monthKey,
    教案名稱: arc.title,
    授課老師: arc.instructorName || "",
    員編或學號: g.studentId,
    姓名: g.studentName,
    狀態: g.status === "submitted" ? "已交卷" : g.status === "in_progress" ? "作答中" : "未到考",
    選擇題得分: g.status === "absent" ? "" : g.mcqScore,
    選擇題答對數: g.status === "absent" ? "" : `${g.mcqCorrectCount}/${g.mcqTotalCount}`,
    問答題得分: g.status === "absent" ? "" : g.essayScore,
    總分: g.status === "absent" ? "" : g.totalScore,
    滿分: g.totalMax || arc.summary?.totalPoints || "",
    離頁次數: g.blurCount || 0,
    離頁秒數: g.blurTotalSeconds || 0,
    交卷時間: g.submittedAtText || ""
  }));

  const statsRows = (arc.questionStats || []).map((s) => {
    const detail =
      s.type === "mcq"
        ? (s.optionBreakdown || []).map((o) => `${o.key}:${o.count}人(${o.pct}%)`).join(" / ")
        : (s.keywordBreakdown || []).map((k) => `${k.keyword}:${k.count}人(${k.pct}%)`).join(" / ");
    return {
      題號: s.index,
      題型: s.type === "mcq" ? "選擇題" : "問答題",
      配分: s.points,
      題幹: s.stem,
      正確答案: s.type === "mcq" ? s.correctKey : "關鍵字計分",
      作答人數: s.assignedCount,
      答對率: `${s.correctRate}%`,
      答錯率: `${s.wrongRate}%`,
      選項或關鍵字分佈: detail
    };
  });

  const questionRows = (arc.questions || []).map((q) => ({
    題號: q.index,
    題型: q.type === "mcq" ? "選擇題" : "問答題",
    配分: q.points,
    題幹: q.stem,
    選項內容: q.type === "mcq" ? (q.options || []).map((o) => `(${o.key}) ${o.text}`).join(" | ") : "",
    標準答案或關鍵字: q.type === "mcq" ? q.correctKey : (q.keywords || []).join("；"),
    問答參考答案: q.referenceAnswer || "",
    解答內容與臨床解析: q.explanation || "",
    附臨床影像: (q.images || []).map((im) => `[${im.tag}] ${im.label}`).join("；")
  }));

  const safeFile = `${arc.monthKey}_${(arc.title || "教案測驗").replace(/[\\/:*?"<>|]/g, "_")}_完整封存報表`;

  if (window.XLSX) {
    const wb = window.XLSX.utils.book_new();
    window.XLSX.utils.book_append_sheet(wb, window.XLSX.utils.json_to_sheet(gradeRows.length ? gradeRows : [{ 提示: "無成績資料" }]), "成績總表");
    window.XLSX.utils.book_append_sheet(wb, window.XLSX.utils.json_to_sheet(statsRows.length ? statsRows : [{ 提示: "無統計資料" }]), "逐題對錯率統計");
    window.XLSX.utils.book_append_sheet(wb, window.XLSX.utils.json_to_sheet(questionRows.length ? questionRows : [{ 提示: "無題目資料" }]), "考題與解答詳解");
    window.XLSX.writeFile(wb, `${safeFile}.xlsx`);
    showToast(`📥 已下載「${arc.monthKey}」完整 Excel 報表（含成績、對錯率統計、題庫詳解 3 個工作表）！`);
  } else {
    alert("Excel 匯出套件尚在載入中，請稍候再試。");
  }
}

async function exportArchiveToPdf(arc) {
  if (!arc) return;
  showToast("⏳ 正在載入本月臨床影像並產生 PDF 完整報告...", "info");
  await ensureQuestionImagesHydrated(arc.questions || []);

  const s = arc.summary || {};
  const rankedPdfGrades = sortAndRankGradeEntries(
    (arc.grades || []).map((g, idx) => ({ ...g, hasScore: g.status !== "absent", rosterIndex: idx })),
    "score_desc"
  );
  const gradesRowsHtml = rankedPdfGrades
    .map(
      (g) => `
      <tr>
        <td><strong>${g.rank ?? "--"}</strong></td>
        <td><strong>${escapeHtml(g.studentId)}</strong></td>
        <td>${escapeHtml(g.studentName)}</td>
        <td>${g.status === "submitted" ? "已交卷" : g.status === "in_progress" ? "作答中" : "未到考"}</td>
        <td>${g.status === "absent" ? "--" : `${g.mcqScore} / ${g.mcqMax}`}</td>
        <td>${g.status === "absent" ? "--" : `${g.essayScore} / ${g.essayMax}`}</td>
        <td><strong>${g.status === "absent" ? "--" : g.totalScore}</strong></td>
        <td>${escapeHtml(g.submittedAtText || "--")}</td>
      </tr>`
    )
    .join("");

  const statsBarsHtml = (arc.questionStats || [])
    .map(
      (st) => `
      <div class="pdf-bar-row">
        <div style="width:68px; font-weight:700;">第 ${st.index} 題</div>
        <div style="flex:1; min-width:140px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(st.stem)}</div>
        <div class="pdf-bar-track">
          ${st.correctRate > 0 ? `<div class="pdf-bar-ok" style="width:${st.correctRate}%;">${st.correctRate >= 15 ? `對 ${st.correctRate}%` : ""}</div>` : ""}
          ${st.wrongRate > 0 ? `<div class="pdf-bar-err" style="width:${st.wrongRate}%;">${st.wrongRate >= 15 ? `錯 ${st.wrongRate}%` : ""}</div>` : ""}
        </div>
        <div style="width:110px; text-align:right; font-size:12px;">對 ${st.correctRate}% / 錯 ${st.wrongRate}%</div>
      </div>`
    )
    .join("");

  const questionsHtml = (arc.questions || [])
    .map((q) => {
      const imgsHtml = (q.images || [])
        .map((im) => {
          const src = state.mediaStore[im.mediaId]?.dataUrl || "";
          if (!src) return "";
          return `<div class="pdf-img-box"><div class="pdf-img-tag">${escapeHtml(im.tag || "臨床影像")} ${im.label ? `— ${escapeHtml(im.label)}` : ""}</div><img src="${src}" /></div>`;
        })
        .join("");

      const optsHtml =
        q.type === "mcq"
          ? `<ul class="pdf-opts">${(q.options || [])
              .map(
                (o) =>
                  `<li class="${o.key === q.correctKey ? "is-ans" : ""}"><strong>(${escapeHtml(o.key)})</strong> ${escapeHtml(o.text)} ${o.key === q.correctKey ? "✓ 正確答案" : ""}</li>`
              )
              .join("")}</ul>`
          : `<div class="pdf-essay-ans"><strong>評分關鍵字：</strong>${escapeHtml((q.keywords || []).join("、") || "無")}${
              q.referenceAnswer ? `<br/><strong>參考標準答案：</strong>${escapeHtml(q.referenceAnswer)}` : ""
            }</div>`;

      return `
        <div class="pdf-q-card">
          <div class="pdf-q-head"><strong>第 ${q.index} 題（${q.type === "mcq" ? "選擇題" : "問答題"}・${q.points} 分）</strong></div>
          <div class="pdf-q-stem">${escapeHtml(q.stem)}</div>
          ${imgsHtml}
          ${optsHtml}
          <div class="pdf-exp"><strong>💡 解答內容與臨床解析：</strong><br/>${escapeHtml(q.explanation || "（無文字詳解）")}</div>
        </div>
      `;
    })
    .join("");

  const html = `<!DOCTYPE html>
  <html lang="zh-Hant">
  <head>
    <meta charset="UTF-8" />
    <title>${escapeHtml(arc.monthKey)}_${escapeHtml(arc.title)}_完整封存報告</title>
    <style>
      * { box-sizing: border-box; }
      body { font-family: "Microsoft JhengHei", "PingFang TC", "Noto Sans TC", sans-serif; color: #0f172a; margin: 0; padding: 20px; background: #ffffff; line-height: 1.55; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
      .no-print-bar { display: flex; justify-content: space-between; align-items: center; background: #0f766e; color: #fff; padding: 12px 18px; border-radius: 10px; margin-bottom: 18px; }
      .no-print-bar button { background: #fff; color: #0f766e; border: none; padding: 8px 16px; border-radius: 8px; font-weight: 700; cursor: pointer; font-size: 14px; }
      .header-box { border-bottom: 3px solid #0f766e; padding-bottom: 12px; margin-bottom: 16px; }
      .header-box h1 { margin: 0 0 6px; font-size: 22px; color: #0f172a; }
      .meta-row { font-size: 13px; color: #475569; }
      .stats-row { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin: 14px 0 20px; }
      .stat-card { border: 1px solid #cbd5e1; border-radius: 8px; padding: 10px 12px; background: #f8fafc; }
      .stat-card small { color: #475569; display: block; font-size: 12px; }
      .stat-card strong { font-size: 18px; color: #0f766e; }
      h2 { font-size: 17px; border-left: 4px solid #0f766e; padding-left: 10px; margin: 22px 0 10px; }
      table { width: 100%; border-collapse: collapse; font-size: 13px; margin-bottom: 16px; }
      th, td { border: 1px solid #cbd5e1; padding: 7px 9px; text-align: left; }
      th { background: #f1f5f9; }
      .pdf-bar-row { display: flex; align-items: center; gap: 10px; padding: 5px 0; border-bottom: 1px solid #e2e8f0; font-size: 13px; }
      .pdf-bar-track { width: 180px; height: 18px; background: #e2e8f0; border-radius: 999px; overflow: hidden; display: flex; flex-shrink: 0; }
      .pdf-bar-ok { background: #16a34a; color: #fff; font-size: 10px; font-weight: 700; text-align: center; line-height: 18px; }
      .pdf-bar-err { background: #dc2626; color: #fff; font-size: 10px; font-weight: 700; text-align: center; line-height: 18px; }
      .pdf-q-card { border: 1px solid #cbd5e1; border-radius: 10px; padding: 14px; margin-bottom: 14px; break-inside: avoid; }
      .pdf-q-head { color: #0f766e; margin-bottom: 6px; font-size: 14px; }
      .pdf-q-stem { font-weight: 600; white-space: pre-wrap; margin-bottom: 10px; font-size: 14px; }
      .pdf-img-box { margin: 8px 0 10px; text-align: center; border: 1px solid #e2e8f0; border-radius: 8px; padding: 8px; background: #0f172a; }
      .pdf-img-tag { color: #7dd3fc; font-size: 12px; font-weight: 700; margin-bottom: 6px; text-align: left; }
      .pdf-img-box img { max-width: 100%; max-height: 300px; object-fit: contain; }
      .pdf-opts { list-style: none; padding: 0; margin: 8px 0; }
      .pdf-opts li { padding: 5px 8px; border-radius: 6px; margin-bottom: 4px; font-size: 13px; }
      .pdf-opts li.is-ans { background: #dcfce7; color: #166534; font-weight: 700; }
      .pdf-essay-ans { background: #f8fafc; padding: 8px 10px; border-radius: 6px; font-size: 13px; margin: 8px 0; white-space: pre-wrap; }
      .pdf-exp { background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 8px; padding: 9px 12px; margin-top: 8px; font-size: 13px; white-space: pre-wrap; }
      @media print {
        .no-print-bar { display: none !important; }
        body { padding: 0; }
        .page-break { page-break-before: always; }
      }
    </style>
  </head>
  <body>
    <div class="no-print-bar">
      <div><strong>📄 歷史月份完整報告已備妥</strong>（在列印視窗將目的地選為「另存為 PDF」即可下載 PDF 檔）</div>
      <button onclick="window.print()">🖨️ 列印 / 另存為 PDF</button>
    </div>
    <div class="header-box">
      <h1>${escapeHtml(arc.systemTitle || DEFAULT_SYSTEM_TITLE)} — ${escapeHtml(arc.title)}</h1>
      <div class="meta-row">
        📅 封存月份：<strong>${escapeHtml(arc.monthKey)}</strong> ｜
        👨‍⚕️ 授課／出題老師：<strong>${escapeHtml(arc.instructorName || "未填寫")}</strong> ｜
        🕒 封存時間：${escapeHtml(formatDateTime(arc.archivedAt))}
      </div>
    </div>
    <div class="stats-row">
      <div class="stat-card"><small>已交卷／總人數</small><strong>${s.submittedCount || 0} / ${s.rosterCount || 0}</strong></div>
      <div class="stat-card"><small>全體平均分（最高/最低）</small><strong>${s.avgScore ?? 0}（${s.maxScore ?? 0}/${s.minScore ?? 0}）</strong></div>
      <div class="stat-card"><small>及格人數 (≥60)</small><strong>${s.passCount || 0} 人</strong></div>
      <div class="stat-card"><small>全卷平均答對率</small><strong>${s.overallAvgCorrectRate ?? 0}%（共 ${s.questionCount || 0} 題）</strong></div>
    </div>

    <h2>一、全體學員成績總表（依總分排名）</h2>
    <table>
      <thead><tr><th>排名</th><th>員編／學號</th><th>姓名</th><th>狀態</th><th>選擇題</th><th>問答題</th><th>總分</th><th>交卷時間</th></tr></thead>
      <tbody>${gradesRowsHtml || '<tr><td colspan="8" style="text-align:center;">無成績紀錄</td></tr>'}</tbody>
    </table>

    <h2>二、每題答對／答錯率統計總覽</h2>
    <div>${statsBarsHtml || "<p>無逐題統計資料</p>"}</div>

    <div class="page-break"></div>
    <h2>三、完整考題、臨床影像與詳解</h2>
    ${questionsHtml || "<p>無題目資料</p>"}
    <script>window.onload = function () { setTimeout(function () { window.print(); }, 450); };</script>
  </body>
  </html>`;

  const win = window.open("", "_blank");
  if (!win) {
    alert("瀏覽器封鎖了彈出視窗，請允許此網站開啟新視窗後再點「下載 PDF」。");
    return;
  }
  win.document.open();
  win.document.write(html);
  win.document.close();
}

function renderArchivesListUI() {
  if (!els.archivesListContainer) return;

  // 更新月份下拉篩選
  if (els.archiveMonthFilter) {
    const prevVal = els.archiveMonthFilter.value || "all";
    const uniqueMonths = Array.from(new Set(state.archives.map((a) => a.monthKey).filter(Boolean))).sort().reverse();
    els.archiveMonthFilter.innerHTML =
      `<option value="all">顯示：全部月份</option>` +
      uniqueMonths.map((m) => `<option value="${escapeHtml(m)}">📅 ${escapeHtml(m)}</option>`).join("");
    if (prevVal === "all" || uniqueMonths.includes(prevVal)) {
      els.archiveMonthFilter.value = prevVal;
    }
  }

  const filterMonth = els.archiveMonthFilter?.value || "all";
  const search = (els.archiveSearchInput?.value || "").trim().toLowerCase();

  const filtered = state.archives.filter((arc) => {
    if (filterMonth !== "all" && arc.monthKey !== filterMonth) return false;
    if (search) {
      const hay = `${arc.monthKey || ""} ${arc.title || ""} ${arc.instructorName || ""} ${arc.systemTitle || ""}`.toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });

  if (els.archiveCountBadge) {
    els.archiveCountBadge.textContent = `共 ${filtered.length} 筆封存`;
  }

  if (filtered.length === 0) {
    els.archivesListContainer.innerHTML = `
      <div class="alert alert-info">
        目前尚無符合條件的歷史月份封存紀錄。每次考試結束後，只需點擊 <strong>「📦 封存本次測驗至歷史月份」</strong> 即可永久留存當月題目、臨床影像詳解、成績與對錯率！
      </div>
    `;
    return;
  }

  els.archivesListContainer.innerHTML = filtered
    .map((arc) => {
      const s = arc.summary || {};
      const isSelected = state.activeArchiveId === arc.archiveId;
      return `
        <div class="q-editor-card" style="border-color:${isSelected ? "var(--primary)" : "var(--border)"}; background:${isSelected ? "var(--primary-light)" : "#ffffff"};">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:12px; flex-wrap:wrap;">
            <div>
              <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:6px;">
                <span class="badge badge-info">📅 ${escapeHtml(arc.monthKey)}</span>
                <strong style="font-size:1.06rem;">${escapeHtml(arc.title)}</strong>
                ${arc.instructorName ? `<span class="badge badge-neutral">👨‍⚕️ ${escapeHtml(arc.instructorName)}</span>` : ""}
              </div>
              <div class="form-hint" style="margin:0;">
                已交卷 <strong>${s.submittedCount || 0}/${s.rosterCount || 0}</strong> 人 ｜
                平均 <strong>${s.avgScore ?? 0}</strong> 分（及格 ${s.passCount || 0} 人）｜
                共 <strong>${s.questionCount || 0}</strong> 題（全卷平均答對率 <strong>${s.overallAvgCorrectRate ?? 0}%</strong>）｜
                封存時間：${escapeHtml(formatDateTime(arc.archivedAt))}
              </div>
            </div>
            <div style="display:flex; gap:6px; flex-wrap:wrap;">
              <button type="button" class="btn btn-primary btn-sm btn-view-archive" data-aid="${escapeHtml(arc.archiveId)}">👁️ 展開完整檢視</button>
              <button type="button" class="btn btn-success btn-sm btn-dl-archive-excel" data-aid="${escapeHtml(arc.archiveId)}">📥 下載 Excel</button>
              <button type="button" class="btn btn-accent btn-sm btn-dl-archive-pdf" data-aid="${escapeHtml(arc.archiveId)}">🖨️ 下載 PDF</button>
              <button type="button" class="btn btn-danger btn-sm btn-del-archive" data-aid="${escapeHtml(arc.archiveId)}">🗑️</button>
            </div>
          </div>
        </div>
      `;
    })
    .join("");

  els.archivesListContainer.querySelectorAll(".btn-view-archive").forEach((btn) => {
    btn.addEventListener("click", () => {
      const arc = state.archives.find((x) => x.archiveId === btn.dataset.aid);
      if (arc) {
        state.activeArchiveId = arc.archiveId;
        renderArchivesListUI();
        renderArchiveDetailPanel(arc);
        els.archiveDetailPanel?.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    });
  });

  els.archivesListContainer.querySelectorAll(".btn-dl-archive-excel").forEach((btn) => {
    btn.addEventListener("click", () => {
      const arc = state.archives.find((x) => x.archiveId === btn.dataset.aid);
      if (arc) exportArchiveToExcel(arc);
    });
  });

  els.archivesListContainer.querySelectorAll(".btn-dl-archive-pdf").forEach((btn) => {
    btn.addEventListener("click", () => {
      const arc = state.archives.find((x) => x.archiveId === btn.dataset.aid);
      if (arc) exportArchiveToPdf(arc);
    });
  });

  els.archivesListContainer.querySelectorAll(".btn-del-archive").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const arc = state.archives.find((x) => x.archiveId === btn.dataset.aid);
      if (!arc) return;
      if (!confirm(`確定要刪除「${arc.monthKey}｜${arc.title}」的歷史封存紀錄嗎？此動作無法復原。`)) return;
      try {
        await deleteDoc(doc(state.db, COLLECTIONS.ARCHIVES, arc.archiveId));
        if (state.activeArchiveId === arc.archiveId) {
          state.activeArchiveId = null;
          els.archiveDetailPanel?.classList.add("hidden");
        }
        showToast("已刪除該筆歷史封存紀錄。", "warning");
      } catch (err) {
        showToast(`刪除失敗：${err.message}`, "danger");
      }
    });
  });
}

async function renderArchiveDetailPanel(arc) {
  if (!els.archiveDetailPanel || !arc) return;
  els.archiveDetailPanel.classList.remove("hidden");

  await ensureQuestionImagesHydrated(arc.questions || []);

  const s = arc.summary || {};
  const rankedDetailGrades = sortAndRankGradeEntries(
    (arc.grades || []).map((g, idx) => ({ ...g, hasScore: g.status !== "absent", rosterIndex: idx })),
    "score_desc"
  );
  const gradeRows = rankedDetailGrades
    .map(
      (g) => `
      <tr>
        <td>${formatRankCellHtml(g.rank)}</td>
        <td><strong>${escapeHtml(g.studentId)}</strong></td>
        <td>${escapeHtml(g.studentName)}</td>
        <td>${g.status === "submitted" ? `<span class="badge badge-success">已交卷</span>` : `<span class="badge badge-neutral">未交卷</span>`}</td>
        <td>${g.status === "absent" ? "--" : `${g.mcqScore} / ${g.mcqMax}`}</td>
        <td>${g.status === "absent" ? "--" : `${g.essayScore} / ${g.essayMax}`}</td>
        <td><strong>${g.status === "absent" ? "--" : g.totalScore}</strong></td>
        <td>${escapeHtml(g.submittedAtText || "--")}</td>
      </tr>`
    )
    .join("");

  const barsHtml = (arc.questionStats || [])
    .map(
      (st) => `
      <div class="bar-overview-row">
        <div><strong>第 ${st.index} 題</strong> <span class="badge ${st.type === "mcq" ? "badge-info" : "badge-warning"}">${st.type === "mcq" ? "選" : "問"}</span></div>
        <div style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(st.stem)}">${escapeHtml(st.stem)}</div>
        <div>
          <div class="stacked-bar-track">
            ${st.correctRate > 0 ? `<div class="stacked-bar-correct" style="width:${st.correctRate}%;">${st.correctRate >= 14 ? `對 ${st.correctRate}%` : ""}</div>` : ""}
            ${st.wrongRate > 0 ? `<div class="stacked-bar-wrong" style="width:${st.wrongRate}%;">${st.wrongRate >= 14 ? `錯 ${st.wrongRate}%` : ""}</div>` : ""}
          </div>
        </div>
        <div style="text-align:right; font-size:0.82rem; color:var(--text-muted);">對 ${st.correctRate}% / 錯 ${st.wrongRate}%</div>
      </div>`
    )
    .join("");

  const questionsHtml = (arc.questions || [])
    .map((q) => {
      const imgsHtml = (q.images || [])
        .map((im) => {
          const src = state.mediaStore[im.mediaId]?.dataUrl || "";
          return `
            <figure class="clinical-media-figure archive-media-zoom" data-src="${escapeHtml(src)}" data-tag="${escapeHtml(im.tag || "臨床影像")}" data-label="${escapeHtml(im.label || "")}">
              <div class="clinical-media-topbar">
                <span class="clinical-media-tag">${escapeHtml(im.tag || "臨床影像")}</span>
                <span class="clinical-media-zoom-hint">🔍 點擊放大檢視</span>
              </div>
              <div class="clinical-media-img-wrap">
                ${src ? `<img src="${src}" alt="${escapeHtml(im.tag || "臨床影像")}" />` : `<div style="color:#94a3b8; padding:20px;">（影像載入中或已移除）</div>`}
              </div>
              ${im.label ? `<figcaption class="clinical-media-caption">${escapeHtml(im.label)}</figcaption>` : ""}
            </figure>`;
        })
        .join("");

      const ansHtml =
        q.type === "mcq"
          ? `<div class="option-list">${(q.options || [])
              .map(
                (o) =>
                  `<div class="option-item ${o.key === q.correctKey ? "review-correct" : ""}" style="cursor:default; padding:8px 12px;">
                     <span class="option-key">(${escapeHtml(o.key)})</span>
                     <span>${escapeHtml(o.text)}</span>
                     ${o.key === q.correctKey ? `<span class="badge badge-success" style="margin-left:auto;">✓ 正解</span>` : ""}
                   </div>`
              )
              .join("")}</div>`
          : `<div class="wrong-answer-box wrong-choice-good">
               <strong>評分關鍵字：</strong>${escapeHtml((q.keywords || []).join("、") || "無")}
               ${q.referenceAnswer ? `<div style="margin-top:6px; white-space:pre-wrap;"><strong>參考答案：</strong>${escapeHtml(q.referenceAnswer)}</div>` : ""}
             </div>`;

      return `
        <div class="q-editor-card" style="background:#ffffff;">
          <div style="margin-bottom:8px;">
            <strong style="color:var(--primary);">第 ${q.index} 題</strong>
            <span class="badge ${q.type === "mcq" ? "badge-info" : "badge-warning"}">${q.type === "mcq" ? "選擇題" : "問答題"} ${q.points} 分</span>
          </div>
          <p style="margin:0 0 10px; font-weight:600; white-space:pre-wrap;">${escapeHtml(q.stem)}</p>
          ${imgsHtml ? `<div class="clinical-media-grid">${imgsHtml}</div>` : ""}
          ${ansHtml}
          <div class="explanation-box" style="margin-top:10px; padding:12px 14px;">
            <div class="explanation-box-title" style="font-size:0.9rem;">💡 解答內容與臨床解析</div>
            <div class="explanation-box-body" style="font-size:0.92rem;">${escapeHtml(q.explanation || "（無文字詳解）")}</div>
          </div>
        </div>
      `;
    })
    .join("");

  els.archiveDetailPanel.innerHTML = `
    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">📅 ${escapeHtml(arc.monthKey)} ｜ ${escapeHtml(arc.title)}</h2>
          <p class="card-subtitle">
            授課老師：${escapeHtml(arc.instructorName || "未填寫")} ｜
            已交卷 ${s.submittedCount || 0}/${s.rosterCount || 0} 人 ｜
            平均 ${s.avgScore ?? 0} 分 ｜ 全卷答對率 ${s.overallAvgCorrectRate ?? 0}%
          </p>
        </div>
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <button type="button" id="btn-detail-dl-excel" class="btn btn-success btn-sm">📥 下載 Excel</button>
          <button type="button" id="btn-detail-dl-pdf" class="btn btn-accent btn-sm">🖨️ 下載 PDF 完整報告</button>
          <button type="button" id="btn-close-archive-detail" class="btn btn-secondary btn-sm">收合詳情</button>
        </div>
      </div>

      <h3 style="margin:8px 0 10px;">📊 一、學員成績總表（依總分排名）</h3>
      <div class="table-wrap" style="margin-bottom:22px;">
        <table class="data-table">
          <thead><tr><th>排名</th><th>員編／學號</th><th>姓名</th><th>狀態</th><th>選擇題</th><th>問答題</th><th>總分</th><th>交卷時間</th></tr></thead>
          <tbody>${gradeRows || '<tr><td colspan="8" style="text-align:center;">無成績紀錄</td></tr>'}</tbody>
        </table>
      </div>

      <h3 style="margin:18px 0 10px;">📈 二、每題答對／答錯率 Bar</h3>
      <div style="margin-bottom:22px;">${barsHtml || '<p class="card-subtitle">無統計資料</p>'}</div>

      <h3 style="margin:18px 0 10px;">📝 三、完整考題、臨床影像與詳解</h3>
      <div>${questionsHtml || '<p class="card-subtitle">無題目資料</p>'}</div>
    </div>
  `;

  document.getElementById("btn-detail-dl-excel")?.addEventListener("click", () => exportArchiveToExcel(arc));
  document.getElementById("btn-detail-dl-pdf")?.addEventListener("click", () => exportArchiveToPdf(arc));
  document.getElementById("btn-close-archive-detail")?.addEventListener("click", () => {
    state.activeArchiveId = null;
    els.archiveDetailPanel.classList.add("hidden");
    renderArchivesListUI();
  });
  els.archiveDetailPanel.querySelectorAll(".archive-media-zoom").forEach((fig) => {
    fig.addEventListener("click", () => {
      if (fig.dataset.src) openImageLightbox(fig.dataset.src, fig.dataset.tag, fig.dataset.label);
    });
  });
}

function initArchivesUI() {
  els.btnArchiveCurrentExam?.addEventListener("click", archiveCurrentExamToHistory);
  els.btnArchiveFromTab?.addEventListener("click", archiveCurrentExamToHistory);
  els.archiveMonthFilter?.addEventListener("change", renderArchivesListUI);
  els.archiveSearchInput?.addEventListener("input", renderArchivesListUI);
}

// =========================================================
// 登入與啟動
// =========================================================
els.btnGoogleLogin.addEventListener("click", async () => {
  els.loginError.classList.add("hidden");
  try {
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: "select_account" });
    await signInWithPopup(state.auth, provider);
  } catch (err) {
    els.loginError.textContent = `登入失敗：${err.message}`;
    els.loginError.classList.remove("hidden");
  }
});

els.btnLogout.addEventListener("click", async () => {
  stopRealtimeListeners();
  await signOut(state.auth);
});

function bootstrap() {
  initLightboxUI();

  if (!isFirebaseConfigured()) {
    showView("setupError");
    return;
  }

  const { auth, db } = getFirebaseServices();
  state.auth = auth;
  state.db = db;

  initQrCodeUI();
  initLecturerLinkUI();
  initAiImporterUI();
  initLiveReviewUI();
  initRosterUI();
  initAnalyticsAndScoreSettingsUI();
  initArchivesUI();

  onAuthStateChanged(auth, async (user) => {
    if (!user || user.isAnonymous) {
      stopRealtimeListeners();
      state.user = null;
      els.adminUserLabel.textContent = "請先登入老師帳號";
      els.btnLogout.classList.add("hidden");
      els.adminTimerPill.classList.add("hidden");
      els.adminLiveReviewPill?.classList.add("hidden");
      showView("login");
      return;
    }

    if (!isAllowedTeacherEmail(user.email)) {
      await signOut(auth);
      els.loginError.innerHTML =
        `帳號 <strong>${escapeHtml(user.email)}</strong> 不在授權老師清單內。<br/>` +
        `請使用授權老師帳號（<code>nancy349877@gmail.com</code>）登入後台。`;
      els.loginError.classList.remove("hidden");
      showView("login");
      return;
    }

    state.user = user;
    els.adminUserLabel.textContent = `後台管理：${user.displayName || user.email}`;
    els.btnLogout.classList.remove("hidden");
    showView("dashboard");
    startRealtimeListeners();
  });
}

bootstrap();
