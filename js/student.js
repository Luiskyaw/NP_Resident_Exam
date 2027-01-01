/**
 * 考生端主程式 — 住院醫師／專科護理師教案測驗系統
 * - 匿名登入並綁定單一員編／學號裝置（防冒名與雙開）
 * - 即時同步每月授課老師、系統大標題、教案名稱與標題排版位置（置左／置中／橫幅）
 * - 支援臨床醫學影像（EKG / CXR / CT / 臨床照片）載入與 100%~300% 放大判讀檢視器
 * - 切窗 / 切分頁防作弊偵測（跳警告並即時回報後台記錄次數與秒數）
 * - 測驗後同步解答系統：老師後台秀出任一題答案與詳解時，考生畫面即時連動顯示
 */
import {
  COLLECTIONS,
  getFirebaseServices,
  isFirebaseConfigured,
  signInAnonymously,
  onAuthStateChanged,
  doc,
  getDoc,
  setDoc,
  updateDoc,
  onSnapshot,
  serverTimestamp
} from "./firebase-client.js";
import { selectQuestionsForStudent, gradeEssayQuestion, verifyStudentCheckin } from "./scoring.js";
import { makeAnnotationKey, renderStrokesToCanvas } from "./annotation-canvas.js";

const STORAGE_KEY_STUDENT_ID = "np_resident_exam_student_id";
const STORAGE_KEY_ANSWERS_PREFIX = "np_resident_exam_answers_";
const DEFAULT_SYSTEM_TITLE = "住院醫師／專科護理師教案測驗";

// DOM 元素參考
const views = {
  setupError: document.getElementById("view-setup-error"),
  loading: document.getElementById("view-loading"),
  notOpen: document.getElementById("view-not-open"),
  checkin: document.getElementById("view-checkin"),
  waiting: document.getElementById("view-waiting"),
  exam: document.getElementById("view-exam"),
  liveReview: document.getElementById("view-live-review"),
  finished: document.getElementById("view-finished")
};

const els = {
  studentTopbar: document.getElementById("student-topbar"),
  topbarTitle: document.getElementById("topbar-title"),
  topbarStudentInfo: document.getElementById("topbar-student-info"),
  topbarInstructorPill: document.getElementById("topbar-instructor-pill"),
  topbarLiveReviewBadge: document.getElementById("topbar-live-review-badge"),
  heroTitleBanner: document.getElementById("hero-title-banner"),
  heroSystemTag: document.getElementById("hero-system-tag"),
  heroExamTitle: document.getElementById("hero-exam-title"),
  heroInstructorWrap: document.getElementById("hero-instructor-wrap"),
  heroInstructorText: document.getElementById("hero-instructor-text"),
  timerContainer: document.getElementById("timer-container"),
  timerPill: document.getElementById("timer-pill"),
  timerDisplay: document.getElementById("timer-display"),
  inlineTimerPill: document.getElementById("inline-timer-pill"),
  inlineTimerDisplay: document.getElementById("inline-timer-display"),
  submitError: document.getElementById("submit-error"),
  loadingStatus: document.getElementById("loading-status"),
  notOpenTitle: document.getElementById("not-open-title"),
  notOpenDesc: document.getElementById("not-open-desc"),
  checkinExamTitle: document.getElementById("checkin-exam-title"),
  checkinInstructorSubtitle: document.getElementById("checkin-instructor-subtitle"),
  checkinDurationBadge: document.getElementById("checkin-duration-badge"),
  checkinError: document.getElementById("checkin-error"),
  checkinForm: document.getElementById("checkin-form"),
  studentSelect: document.getElementById("student-select"),
  studentIdVerify: document.getElementById("student-id-verify"),
  btnCheckin: document.getElementById("btn-checkin"),
  waitingStudentLabel: document.getElementById("waiting-student-label"),
  waitingExamMeta: document.getElementById("waiting-exam-meta"),
  examBlurBanner: document.getElementById("exam-blur-banner"),
  bannerBlurCount: document.getElementById("banner-blur-count"),
  bannerBlurSecs: document.getElementById("banner-blur-secs"),
  progressText: document.getElementById("progress-text"),
  autosaveStatus: document.getElementById("autosave-status"),
  questionNav: document.getElementById("question-nav"),
  questionsContainer: document.getElementById("questions-container"),
  singleNavControls: document.getElementById("single-nav-controls"),
  btnPrevQ: document.getElementById("btn-prev-q"),
  btnNextQ: document.getElementById("btn-next-q"),
  btnSubmitExam: document.getElementById("btn-submit-exam"),

  // 測驗後同步解答區
  liveReviewModeTitle: document.getElementById("live-review-mode-title"),
  liveReviewSubtitle: document.getElementById("live-review-subtitle"),
  btnSwitchToMyScore: document.getElementById("btn-switch-to-my-score"),
  liveReviewQuestionsWrap: document.getElementById("live-review-questions-wrap"),

  // 交卷結束區
  finishedStudentLabel: document.getElementById("finished-student-label"),
  finishedTimeLabel: document.getElementById("finished-time-label"),
  finishedReturnLiveReviewBox: document.getElementById("finished-return-live-review-box"),
  btnReturnLiveReview: document.getElementById("btn-return-live-review"),
  finishedHiddenScoreNotice: document.getElementById("finished-hidden-score-notice"),
  finishedScoreChoice: document.getElementById("finished-score-choice"),
  btnViewMyScore: document.getElementById("btn-view-my-score"),
  btnSkipMyScore: document.getElementById("btn-skip-my-score"),
  finishedSkippedNotice: document.getElementById("finished-skipped-notice"),
  btnReopenScoreChoice: document.getElementById("btn-reopen-score-choice"),
  finishedScorePanel: document.getElementById("finished-score-panel"),
  finishedScoreLoading: document.getElementById("finished-score-loading"),
  finishedScoreContent: document.getElementById("finished-score-content"),
  myTotalScore: document.getElementById("my-total-score"),
  myTotalMax: document.getElementById("my-total-max"),
  myScoreBreakdown: document.getElementById("my-score-breakdown"),
  btnToggleWrongList: document.getElementById("btn-toggle-wrong-list"),
  finishedPerfectBanner: document.getElementById("finished-perfect-banner"),
  finishedWrongList: document.getElementById("finished-wrong-list"),

  // Lightbox 與 Modals
  modalImageLightbox: document.getElementById("modal-image-lightbox"),
  lightboxTag: document.getElementById("lightbox-tag"),
  lightboxTitle: document.getElementById("lightbox-title"),
  lightboxViewport: document.getElementById("lightbox-viewport"),
  lightboxImg: document.getElementById("lightbox-img"),
  lightboxAnnoCanvas: document.getElementById("lightbox-anno-canvas"),
  btnCloseLightbox: document.getElementById("btn-close-lightbox"),
  modalBlurWarning: document.getElementById("modal-blur-warning"),
  blurWarningMessage: document.getElementById("blur-warning-message"),
  btnCloseBlurModal: document.getElementById("btn-close-blur-modal"),
  modalSubmitConfirm: document.getElementById("modal-submit-confirm"),
  submitConfirmMessage: document.getElementById("submit-confirm-message"),
  btnCancelSubmit: document.getElementById("btn-cancel-submit"),
  btnConfirmSubmit: document.getElementById("btn-confirm-submit")
};

// 應用程式狀態
const state = {
  db: null,
  auth: null,
  uid: null,
  exam: null,
  liveReview: null,
  lastLiveReviewSig: "",
  preferScoreOverLiveReview: false,
  annotationsByMedia: {},
  lightboxAnnoKey: "",
  liveAnnotationsUnsubscribe: null,
  mediaCache: {}, // { [mediaId]: dataUrl }
  mediaFetching: new Set(),
  studentId: null,
  studentName: null,
  submission: null,
  questions: [],
  answers: {},
  currentQuestionIndex: 0,
  paperLoaded: false,
  isLoadingPaper: false,
  isSubmitting: false,
  timerInterval: null,
  saveTimeout: null,
  antiCheatAttached: false,
  awayStartedAt: null,
  leaveDebounceTimer: null,
  hasLoggedCurrentLeave: false,
  lastUserInteractionAt: 0,
  clockOffsetMs: 0,
  clockCalibrated: false,
  blurCount: 0,
  blurTotalSeconds: 0,
  blurEvents: [],
  subUnsubscribe: null,
  resultUnsubscribe: null,
  liveReviewUnsubscribe: null,
  studentResult: null,
  scoreViewChoice: "none",
  showWrongList: false
};

function showView(key) {
  Object.entries(views).forEach(([k, el]) => {
    if (el) el.classList.toggle("hidden", k !== key);
  });
  const isExamActive = key === "exam";
  els.timerContainer.classList.toggle("hidden", !isExamActive);
  document.body.classList.toggle("exam-protected", isExamActive);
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
  if (!ts) return new Date().toLocaleString("zh-TW");
  const d = typeof ts.toDate === "function" ? ts.toDate() : new Date(ts);
  return d.toLocaleString("zh-TW", { hour12: false });
}

function showCheckinError(msg) {
  els.checkinError.textContent = msg;
  els.checkinError.classList.remove("hidden");
}

function hideCheckinError() {
  els.checkinError.classList.add("hidden");
}

// =========================================================
// 每月授課老師、系統大標題與標題排版位置同步
// =========================================================
function applyExamHeaderBranding(exam) {
  const systemTitle = String(exam?.systemTitle || DEFAULT_SYSTEM_TITLE).trim() || DEFAULT_SYSTEM_TITLE;
  const examTitle = String(exam?.title || systemTitle).trim();
  const instructor = String(exam?.instructorName || "").trim();
  const align = ["left", "center", "hero"].includes(exam?.titleAlign) ? exam.titleAlign : "left";

  document.title = `${examTitle}｜${systemTitle}`;
  els.studentTopbar?.classList.toggle("title-align-center", align === "center");

  // 若為 hero 橫幅模式，頂部列顯示系統主標題，橫幅大字顯示當月教案與授課老師
  if (align === "hero") {
    els.topbarTitle.textContent = systemTitle;
    els.heroTitleBanner?.classList.remove("hidden");
    if (els.heroSystemTag) els.heroSystemTag.textContent = systemTitle;
    if (els.heroExamTitle) els.heroExamTitle.textContent = examTitle;
    if (instructor) {
      els.heroInstructorWrap?.classList.remove("hidden");
      if (els.heroInstructorText) els.heroInstructorText.textContent = `👨‍⚕️ 本月授課／出題老師：${instructor}`;
    } else {
      els.heroInstructorWrap?.classList.add("hidden");
    }
  } else {
    els.heroTitleBanner?.classList.add("hidden");
    els.topbarTitle.textContent =
      examTitle && examTitle !== systemTitle ? `${systemTitle}｜${examTitle}` : systemTitle;
  }

  if (instructor) {
    els.topbarInstructorPill.textContent = `👨‍⚕️ ${instructor}`;
    els.topbarInstructorPill.classList.remove("hidden");
  } else {
    els.topbarInstructorPill.classList.add("hidden");
  }

  if (els.checkinExamTitle) {
    els.checkinExamTitle.textContent = examTitle || systemTitle;
  }
  if (els.checkinInstructorSubtitle) {
    els.checkinInstructorSubtitle.textContent = instructor
      ? `👨‍⚕️ 授課／出題老師：${instructor} ｜ 請選擇您的姓名並輸入員工編號／學號完成報到`
      : "請選擇您的姓名並輸入個人員工編號／學號完成報到";
  }
}

// =========================================================
// 臨床醫學影像載入、即時老師畫筆疊加與高倍率放大判讀 Lightbox
// =========================================================
function redrawStudentAnnotationCanvases() {
  document.querySelectorAll("canvas.annotation-overlay[data-anno-key]").forEach((canvas) => {
    const key = canvas.dataset.annoKey;
    const strokes = state.annotationsByMedia[key] || [];
    renderStrokesToCanvas(canvas, strokes);
    const fig = canvas.closest(".clinical-media-figure");
    const badge = fig?.querySelector(".student-anno-live-badge");
    if (badge) {
      badge.classList.toggle("hidden", strokes.length === 0);
    }
  });
  if (els.lightboxAnnoCanvas && els.modalImageLightbox && !els.modalImageLightbox.classList.contains("hidden")) {
    const strokes = state.lightboxAnnoKey ? state.annotationsByMedia[state.lightboxAnnoKey] || [] : [];
    renderStrokesToCanvas(els.lightboxAnnoCanvas, strokes);
  }
}

function renderClinicalImagesPlaceholderHtml(images = [], questionIdForAnno = "") {
  if (!Array.isArray(images) || images.length === 0) return "";
  const cards = images
    .filter((img) => img && img.mediaId)
    .map((img) => {
      const cachedUrl = state.mediaCache[img.mediaId] || "";
      const tag = img.tag || "臨床影像";
      const label = img.label || "";
      const annoKey = questionIdForAnno ? makeAnnotationKey(questionIdForAnno, img.mediaId) : "";
      const hasStrokes = annoKey && (state.annotationsByMedia[annoKey] || []).length > 0;
      const imgInner = cachedUrl
        ? annoKey
          ? `<div class="annotatable-img-stage">
               <img src="${cachedUrl}" alt="${escapeHtml(tag)}" />
               <canvas class="annotation-overlay" data-anno-key="${escapeHtml(annoKey)}"></canvas>
             </div>`
          : `<img src="${cachedUrl}" alt="${escapeHtml(tag)}" />`
        : `<div style="color:#94a3b8; font-size:0.86rem; padding:26px;">⏳ 正在載入臨床影像（${escapeHtml(tag)}）...</div>`;

      return `
        <figure class="clinical-media-figure" data-media-id="${escapeHtml(img.mediaId)}" data-media-tag="${escapeHtml(tag)}" data-media-label="${escapeHtml(label)}" data-anno-key="${escapeHtml(annoKey)}">
          <div class="clinical-media-topbar">
            <div>
              <span class="clinical-media-tag">${escapeHtml(tag)}</span>
              ${annoKey ? `<span class="badge badge-live student-anno-live-badge ${hasStrokes ? "" : "hidden"}" style="margin-left:6px;">✏️ 老師標註同步中</span>` : ""}
            </div>
            <span class="clinical-media-zoom-hint">🔍 點擊放大至 300% 判讀</span>
          </div>
          <div class="clinical-media-img-wrap">
            ${imgInner}
          </div>
          ${label ? `<figcaption class="clinical-media-caption">${escapeHtml(label)}</figcaption>` : ""}
        </figure>
      `;
    })
    .join("");

  return cards ? `<div class="clinical-media-grid">${cards}</div>` : "";
}

async function hydrateClinicalMediaInContainer(containerEl) {
  if (!containerEl || !state.db) return;
  const figures = Array.from(containerEl.querySelectorAll(".clinical-media-figure"));
  for (const fig of figures) {
    const mediaId = fig.dataset.mediaId;
    const annoKey = fig.dataset.annoKey || "";
    if (!mediaId) continue;

    if (!fig.dataset.zoomBound) {
      fig.dataset.zoomBound = "1";
      fig.addEventListener("click", () => {
        const src = state.mediaCache[mediaId];
        if (!src) return;
        openImageLightbox(src, fig.dataset.mediaTag || "臨床影像", fig.dataset.mediaLabel || "臨床影像放大檢視", annoKey);
      });
    }

    const injectImageIntoFig = (targetFig, dataUrl) => {
      const wrap = targetFig.querySelector(".clinical-media-img-wrap");
      const targetAnnoKey = targetFig.dataset.annoKey || "";
      if (!wrap) return;
      if (targetAnnoKey) {
        if (!wrap.querySelector("img")) {
          wrap.innerHTML = `<div class="annotatable-img-stage">
            <img src="${dataUrl}" alt="${escapeHtml(targetFig.dataset.mediaTag || "臨床影像")}" />
            <canvas class="annotation-overlay" data-anno-key="${escapeHtml(targetAnnoKey)}"></canvas>
          </div>`;
        }
        const imgEl = wrap.querySelector("img");
        const canvasEl = wrap.querySelector("canvas.annotation-overlay");
        const draw = () => {
          renderStrokesToCanvas(canvasEl, state.annotationsByMedia[targetAnnoKey] || []);
        };
        if (imgEl && canvasEl) {
          if (imgEl.complete && imgEl.naturalWidth > 0) {
            requestAnimationFrame(draw);
            setTimeout(draw, 90);
          } else {
            imgEl.addEventListener("load", () => {
              requestAnimationFrame(draw);
              setTimeout(draw, 90);
            }, { once: true });
          }
        }
      } else if (!wrap.querySelector("img")) {
        wrap.innerHTML = `<img src="${dataUrl}" alt="${escapeHtml(targetFig.dataset.mediaTag || "臨床影像")}" />`;
      }
    };

    if (state.mediaCache[mediaId]) {
      injectImageIntoFig(fig, state.mediaCache[mediaId]);
      continue;
    }

    if (state.mediaFetching.has(mediaId)) continue;
    state.mediaFetching.add(mediaId);

    getDoc(doc(state.db, COLLECTIONS.EXAM_MEDIA, mediaId))
      .then((snap) => {
        if (snap.exists() && snap.data()?.dataUrl) {
          state.mediaCache[mediaId] = snap.data().dataUrl;
          document.querySelectorAll(`.clinical-media-figure[data-media-id="${CSS.escape(mediaId)}"]`).forEach((el) => {
            injectImageIntoFig(el, state.mediaCache[mediaId]);
          });
        }
      })
      .catch((err) => {
        console.warn(`讀取臨床影像 ${mediaId} 失敗：`, err);
      })
      .finally(() => {
        state.mediaFetching.delete(mediaId);
      });
  }
}

function openImageLightbox(src, tag = "臨床影像", title = "", annoKey = "") {
  if (!els.modalImageLightbox || !els.lightboxImg) return;
  state.lightboxAnnoKey = annoKey || "";
  els.lightboxImg.src = src;
  els.lightboxTag.textContent = tag;
  els.lightboxTitle.textContent = title || `${tag} 高解析放大判讀`;
  setLightboxZoom(1);
  els.modalImageLightbox.classList.remove("hidden");
  const drawLb = () => {
    if (els.lightboxAnnoCanvas) {
      renderStrokesToCanvas(
        els.lightboxAnnoCanvas,
        state.lightboxAnnoKey ? state.annotationsByMedia[state.lightboxAnnoKey] || [] : []
      );
    }
  };
  if (els.lightboxImg.complete) setTimeout(drawLb, 40);
  else els.lightboxImg.addEventListener("load", drawLb, { once: true });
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
  setTimeout(redrawStudentAnnotationCanvases, 180);
}

function initLightboxEvents() {
  els.btnCloseLightbox?.addEventListener("click", () => {
    els.modalImageLightbox.classList.add("hidden");
    state.lightboxAnnoKey = "";
  });
  els.modalImageLightbox?.addEventListener("click", (e) => {
    if (e.target === els.modalImageLightbox || e.target === els.lightboxViewport) {
      els.modalImageLightbox.classList.add("hidden");
      state.lightboxAnnoKey = "";
    }
  });
  document.querySelectorAll(".btn-zoom-level").forEach((btn) => {
    btn.addEventListener("click", () => setLightboxZoom(Number(btn.dataset.zoom)));
  });
  window.addEventListener("resize", redrawStudentAnnotationCanvases);
}

function isTouchOrIOSDevice() {
  const ua = navigator.userAgent || "";
  const isIOS =
    /iPad|iPhone|iPod/i.test(ua) ||
    (navigator.platform === "MacIntel" && Number(navigator.maxTouchPoints || 0) > 1);
  const isMobileUA = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua);
  const isCoarsePointer =
    typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
  return isIOS || isMobileUA || isCoarsePointer;
}

// =========================================================
// 防作弊偵測（切窗 / 切分頁 / 禁用複製右鍵）
// =========================================================
function attachAntiCheatListeners() {
  if (state.antiCheatAttached) return;
  state.antiCheatAttached = true;

  const isMobileOrTouch = isTouchOrIOSDevice();

  // 記錄頁內互動時間；若在頁內點擊選項或跳題，取消尚未落盤的暫態 blur 計時器，避免誤判離頁
  const markInPageInteraction = () => {
    state.lastUserInteractionAt = Date.now();
    if (!document.hidden && !state.hasLoggedCurrentLeave && state.leaveDebounceTimer) {
      clearTimeout(state.leaveDebounceTimer);
      state.leaveDebounceTimer = null;
      state.awayStartedAt = null;
    }
  };
  document.addEventListener("pointerdown", markInPageInteraction, { capture: true, passive: true });
  document.addEventListener("touchstart", markInPageInteraction, { capture: true, passive: true });
  document.addEventListener("keydown", markInPageInteraction, { capture: true, passive: true });

  document.addEventListener("contextmenu", (e) => {
    if (isActivelyTakingExam()) e.preventDefault();
  });

  document.addEventListener("copy", (e) => {
    if (isActivelyTakingExam()) e.preventDefault();
  });

  document.addEventListener("cut", (e) => {
    if (isActivelyTakingExam()) e.preventDefault();
  });

  document.addEventListener("keydown", (e) => {
    if (!isActivelyTakingExam()) return;
    const key = e.key.toLowerCase();
    const isInputTarget = e.target && (e.target.tagName === "TEXTAREA" || e.target.tagName === "INPUT");
    if (e.key === "F12") {
      e.preventDefault();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && ["u", "s", "p"].includes(key)) {
      e.preventDefault();
      return;
    }
    if (!isInputTarget && (e.ctrlKey || e.metaKey) && ["c", "a", "x"].includes(key)) {
      e.preventDefault();
    }
  });

  const commitLeaveToCloud = async () => {
    if (!isActivelyTakingExam() || state.hasLoggedCurrentLeave) return;
    state.hasLoggedCurrentLeave = true;
    state.blurCount = Math.trunc(state.blurCount) + 1;
    const eventEntry = {
      at: new Date().toISOString(),
      seconds: 0,
      ongoing: true
    };
    state.blurEvents = [...state.blurEvents, eventEntry].slice(-50);
    updateBlurBannerUI();

    if (state.studentId && state.db) {
      try {
        const subRef = doc(state.db, COLLECTIONS.SUBMISSIONS, state.studentId);
        await updateDoc(subRef, {
          blurCount: Math.trunc(state.blurCount),
          blurTotalSeconds: Math.trunc(state.blurTotalSeconds),
          blurEvents: state.blurEvents,
          lastBlurAt: serverTimestamp()
        });
      } catch (err) {
        console.warn("無法即時寫入離頁事件：", err);
      }
    }
  };

  const handleLeave = (immediate = false) => {
    if (!isActivelyTakingExam()) return;
    if (state.awayStartedAt === null) {
      state.awayStartedAt = Date.now();
    }
    if (state.hasLoggedCurrentLeave) return;

    if (immediate) {
      if (state.leaveDebounceTimer) {
        clearTimeout(state.leaveDebounceTimer);
        state.leaveDebounceTimer = null;
      }
      commitLeaveToCloud();
    } else if (!state.leaveDebounceTimer) {
      state.leaveDebounceTimer = setTimeout(() => {
        state.leaveDebounceTimer = null;
        if (state.awayStartedAt === null || !isActivelyTakingExam()) return;
        // 僅在真的失去焦點或分頁隱藏時才計為離頁，避免頁內點擊 radio/button 造成誤判
        if (!document.hidden && typeof document.hasFocus === "function" && document.hasFocus()) {
          state.awayStartedAt = null;
          return;
        }
        commitLeaveToCloud();
      }, 800);
    }
  };

  const handleReturn = () => {
    if (state.leaveDebounceTimer) {
      clearTimeout(state.leaveDebounceTimer);
      state.leaveDebounceTimer = null;
    }
    if (!isActivelyTakingExam()) {
      state.awayStartedAt = null;
      state.hasLoggedCurrentLeave = false;
      return;
    }
    if (state.awayStartedAt === null) return;

    const elapsedMs = Date.now() - state.awayStartedAt;
    const alreadyLogged = state.hasLoggedCurrentLeave;
    state.awayStartedAt = null;
    state.hasLoggedCurrentLeave = false;

    if (!alreadyLogged && elapsedMs < 800) return;

    const seconds = Math.trunc(Math.max(1, Math.round(elapsedMs / 1000)));
    finalizeBlurReturn(seconds, alreadyLogged);
  };

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      handleLeave(true);
    } else {
      updateCountdownNow();
      handleReturn();
    }
  });

  window.addEventListener("pagehide", () => {
    handleLeave(true);
  });

  window.addEventListener("blur", () => {
    // iPhone / iPad Safari 與手機瀏覽器點擊題號、選項 radio 或鍵盤收合時會誤觸 window.blur
    // 手機切 App、切分頁或回主畫面皆會確實觸發 visibilitychange / pagehide，因此手機端略過純 blur 事件
    if (isMobileOrTouch || document.hidden) return;
    if (Date.now() - state.lastUserInteractionAt < 400) return;
    handleLeave(false);
  });

  window.addEventListener("focus", () => {
    updateCountdownNow();
    handleReturn();
  });
}

function isActivelyTakingExam() {
  return (
    state.exam?.status === "active" &&
    state.submission &&
    state.submission.status !== "submitted" &&
    !state.isSubmitting &&
    !views.exam.classList.contains("hidden")
  );
}

async function finalizeBlurReturn(seconds, alreadyCounted) {
  if (!alreadyCounted) {
    state.blurCount = Math.trunc(state.blurCount) + 1;
    state.blurEvents = [
      ...state.blurEvents,
      { at: new Date().toISOString(), seconds, ongoing: false }
    ].slice(-50);
  } else if (state.blurEvents.length > 0) {
    const updated = [...state.blurEvents];
    const lastIdx = updated.length - 1;
    updated[lastIdx] = {
      ...updated[lastIdx],
      seconds,
      ongoing: false
    };
    state.blurEvents = updated;
  }

  state.blurTotalSeconds = Math.trunc(state.blurTotalSeconds) + Math.trunc(seconds);
  updateBlurBannerUI();

  els.blurWarningMessage.innerHTML =
    `本次離開畫面約 <strong>${seconds} 秒</strong>，` +
    `已累計離開 <strong>${state.blurCount} 次</strong>（共 ${state.blurTotalSeconds} 秒）。<br/><br/>` +
    `紀錄已即時同步通報監考老師控制台，請留在測驗頁面專心作答。`;
  els.modalBlurWarning.classList.remove("hidden");

  if (state.studentId && state.db) {
    try {
      const subRef = doc(state.db, COLLECTIONS.SUBMISSIONS, state.studentId);
      await updateDoc(subRef, {
        blurCount: Math.trunc(state.blurCount),
        blurTotalSeconds: Math.trunc(state.blurTotalSeconds),
        blurEvents: state.blurEvents,
        lastBlurAt: serverTimestamp()
      });
    } catch (err) {
      console.warn("無法更新離頁秒數紀錄：", err);
    }
  }
}

function updateBlurBannerUI() {
  if (state.blurCount > 0) {
    els.bannerBlurCount.textContent = String(state.blurCount);
    els.bannerBlurSecs.textContent = String(state.blurTotalSeconds);
    els.examBlurBanner.classList.remove("hidden");
  } else {
    els.examBlurBanner.classList.add("hidden");
  }
}

// =========================================================
// 倒數計時器
// =========================================================
function getExamEndTimeMs() {
  const exam = state.exam;
  if (!exam) return null;
  if (exam.endsAt) {
    return typeof exam.endsAt.toMillis === "function" ? exam.endsAt.toMillis() : Number(exam.endsAt);
  }
  const startRef = exam.startedAt || exam.updatedAt;
  if (startRef) {
    const startMs = typeof startRef.toMillis === "function" ? startRef.toMillis() : Number(startRef);
    const durMin = Number(exam.durationMinutes || 50);
    return startMs + durMin * 60 * 1000;
  }
  return null;
}

function updateTimerDisplays(text, isUrgent) {
  els.timerDisplay.textContent = text;
  els.timerPill.classList.toggle("timer-urgent", isUrgent);
  if (els.inlineTimerDisplay) els.inlineTimerDisplay.textContent = text;
  if (els.inlineTimerPill) els.inlineTimerPill.classList.toggle("timer-urgent", isUrgent);
}

function updateCountdownNow() {
  if (!isActivelyTakingExam()) return;
  const endsAtMs = getExamEndTimeMs();
  if (!endsAtMs || !Number.isFinite(endsAtMs)) {
    updateTimerDisplays("計時同步中", false);
    return;
  }

  const estimatedServerNow = Date.now() + state.clockOffsetMs;
  const remainingMs = endsAtMs - estimatedServerNow;

  if (remainingMs <= 0) {
    updateTimerDisplays("00:00", true);
    stopCountdownTimer();
    submitExam(true, "測驗時間已到，系統自動為您交卷。");
    return;
  }

  const totalSec = Math.ceil(remainingMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  const formatted = `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  updateTimerDisplays(formatted, totalSec <= 300);
}

function startCountdownTimer() {
  updateCountdownNow();
  if (!state.timerInterval) {
    state.timerInterval = window.setInterval(updateCountdownNow, 1000);
  }
}

async function calibrateClockFromFreshWrite(subRef, fieldName, writeStartMs, writeEndMs) {
  if (state.clockCalibrated) return;
  const rttMs = writeEndMs - writeStartMs;
  if (rttMs < 0 || rttMs > 5000) return;
  try {
    const snap = await getDoc(subRef);
    const ts = snap.exists() ? snap.data()?.[fieldName] : null;
    if (ts && typeof ts.toMillis === "function") {
      const localMidMs = Math.round((writeStartMs + writeEndMs) / 2);
      const offset = ts.toMillis() - localMidMs;
      state.clockOffsetMs = Math.abs(offset) > 3000 && Math.abs(offset) < 86400000 ? offset : 0;
      state.clockCalibrated = true;
      updateCountdownNow();
    }
  } catch {
    // ignore
  }
}

function stopCountdownTimer() {
  if (state.timerInterval) {
    clearInterval(state.timerInterval);
    state.timerInterval = null;
  }
}

// =========================================================
// 載入考卷與渲染題目（含 EKG / CXR 臨床影像）
// =========================================================
async function loadExamPaperAndStart() {
  if (state.paperLoaded && state.questions.length > 0) {
    if (views.exam.classList.contains("hidden")) {
      showView("exam");
    }
    startCountdownTimer();
    return;
  }
  if (state.isLoadingPaper) return;
  state.isLoadingPaper = true;

  try {
    const paperSnap = await getDoc(doc(state.db, ...COLLECTIONS.PUBLIC_PAPER_DOC));
    if (!paperSnap.exists()) {
      els.loadingStatus.textContent = "尚無考卷資料，請通知老師檢查考題設定。";
      showView("loading");
      return;
    }

    const rawQuestions = Array.isArray(paperSnap.data().questions) ? paperSnap.data().questions : [];
    const seedKey = String(state.exam?.startedAt?.seconds || "1");
    state.questions = selectQuestionsForStudent(rawQuestions, state.studentId, seedKey, {
      mcqDrawCount: state.exam?.mcqCount,
      essayDrawCount: state.exam?.essayCount,
      shuffleQuestions: state.exam?.shuffleQuestions !== false,
      shuffleOptions: state.exam?.shuffleOptions !== false
    });

    try {
      const localRaw = localStorage.getItem(STORAGE_KEY_ANSWERS_PREFIX + state.studentId);
      if (localRaw) {
        const localAnswers = JSON.parse(localRaw);
        state.answers = { ...localAnswers, ...(state.submission?.answers || {}) };
      } else {
        state.answers = { ...(state.submission?.answers || {}) };
      }
    } catch {
      state.answers = { ...(state.submission?.answers || {}) };
    }

    if (state.submission?.status === "waiting") {
      try {
        await updateDoc(doc(state.db, COLLECTIONS.SUBMISSIONS, state.studentId), {
          status: "in_progress",
          startedExamAt: serverTimestamp()
        });
      } catch (e) {
        console.warn("更新作答狀態失敗：", e);
      }
    }

    state.paperLoaded = true;
    state.isLoadingPaper = false;
    state.isSubmitting = false;
    els.btnSubmitExam.disabled = false;
    els.btnSubmitExam.textContent = "確認交卷";
    els.btnConfirmSubmit.disabled = false;
    els.btnConfirmSubmit.textContent = "確定交卷";
    hideSubmitError();
    renderExamUI();
    updateBlurBannerUI();
    attachAntiCheatListeners();
    showView("exam");
    startCountdownTimer();
  } catch (err) {
    state.isLoadingPaper = false;
    console.error("讀取考卷失敗：", err);
    els.loadingStatus.textContent = `載入考卷失敗：${err.message}`;
    showView("loading");
  }
}

function renderExamUI() {
  renderQuestionNav();
  renderQuestions();
  updateProgressText();
}

function renderQuestionNav() {
  const singleMode = Boolean(state.exam?.singleQuestionMode);
  els.questionNav.innerHTML = state.questions
    .map((q, idx) => {
      const val = state.answers[q.id];
      const answered = typeof val === "string" && val.trim().length > 0;
      const isCurrent = singleMode && idx === state.currentQuestionIndex;
      return `<button type="button" class="q-nav-btn ${answered ? "answered" : ""} ${isCurrent ? "current" : ""}" data-idx="${idx}" title="第 ${q.displayNumber} 題">${q.displayNumber}</button>`;
    })
    .join("");

  els.questionNav.querySelectorAll(".q-nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.idx);
      if (state.exam?.singleQuestionMode) {
        state.currentQuestionIndex = idx;
        renderExamUI();
        window.scrollTo({ top: 0, behavior: "smooth" });
      } else {
        const target = document.getElementById(`q-card-${idx}`);
        if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    });
  });
}

function renderQuestions() {
  const singleMode = Boolean(state.exam?.singleQuestionMode);
  els.singleNavControls.classList.toggle("hidden", !singleMode);

  const listToRender = singleMode
    ? [{ q: state.questions[state.currentQuestionIndex], idx: state.currentQuestionIndex }]
    : state.questions.map((q, idx) => ({ q, idx }));

  const html = listToRender
    .filter((item) => Boolean(item.q))
    .map(({ q, idx }) => {
      const savedVal = state.answers[q.id] || "";
      const typeLabel = q.type === "mcq" ? "選擇題" : "問答題";
      const badgeClass = q.type === "mcq" ? "badge-info" : "badge-warning";
      const mediaHtml = renderClinicalImagesPlaceholderHtml(q.images);

      let bodyHtml = "";
      if (q.type === "mcq") {
        const letters = ["A", "B", "C", "D", "E", "F"];
        bodyHtml = `<div class="option-list">
          ${q.displayOptions
            .map((opt, optIdx) => {
              const displayLetter = letters[optIdx] || opt.key;
              const isSelected = savedVal === opt.key;
              return `
                <label class="option-item ${isSelected ? "selected" : ""}">
                  <input type="radio" name="q_${escapeHtml(q.id)}" value="${escapeHtml(opt.key)}" ${isSelected ? "checked" : ""} data-qid="${escapeHtml(q.id)}" />
                  <span class="option-key">(${displayLetter})</span>
                  <span>${escapeHtml(opt.text)}</span>
                </label>
              `;
            })
            .join("")}
        </div>`;
      } else {
        bodyHtml = `
          <div class="form-group" style="margin-bottom:0;">
            <textarea
              class="textarea essay-input"
              rows="5"
              placeholder="請在此輸入您的臨床評估與處置重點..."
              data-qid="${escapeHtml(q.id)}"
            >${escapeHtml(savedVal)}</textarea>
          </div>
        `;
      }

      return `
        <article class="question-card" id="q-card-${idx}">
          <div class="question-meta">
            <span class="question-num">第 ${q.displayNumber} 題</span>
            <div>
              <span class="badge ${badgeClass}">${typeLabel}</span>
              <span class="badge badge-neutral">${q.points} 分</span>
            </div>
          </div>
          <p class="question-stem">${escapeHtml(q.stem)}</p>
          ${mediaHtml}
          ${bodyHtml}
        </article>
      `;
    })
    .join("");

  els.questionsContainer.innerHTML = html;
  hydrateClinicalMediaInContainer(els.questionsContainer);

  els.questionsContainer.querySelectorAll('input[type="radio"]').forEach((radio) => {
    radio.addEventListener("change", (e) => {
      const qid = e.target.dataset.qid;
      state.answers[qid] = e.target.value;
      const parentList = e.target.closest(".option-list");
      parentList.querySelectorAll(".option-item").forEach((lbl) => lbl.classList.remove("selected"));
      e.target.closest(".option-item").classList.add("selected");
      scheduleAutoSave();
    });
  });

  els.questionsContainer.querySelectorAll(".essay-input").forEach((ta) => {
    ta.addEventListener("input", (e) => {
      const qid = e.target.dataset.qid;
      state.answers[qid] = e.target.value;
      scheduleAutoSave();
    });
  });

  if (singleMode) {
    els.btnPrevQ.disabled = state.currentQuestionIndex <= 0;
    els.btnNextQ.disabled = state.currentQuestionIndex >= state.questions.length - 1;
  }
}

function updateProgressText() {
  const total = state.questions.length;
  const answered = state.questions.filter((q) => {
    const val = state.answers[q.id];
    return typeof val === "string" && val.trim().length > 0;
  }).length;
  els.progressText.textContent = `${answered} / ${total} 題已填答`;
}

function scheduleAutoSave() {
  renderQuestionNav();
  updateProgressText();

  if (state.studentId) {
    try {
      localStorage.setItem(STORAGE_KEY_ANSWERS_PREFIX + state.studentId, JSON.stringify(state.answers));
    } catch {
      // ignore
    }
  }

  els.autosaveStatus.textContent = "儲存中...";
  els.autosaveStatus.className = "badge badge-warning";

  if (state.saveTimeout) clearTimeout(state.saveTimeout);
  state.saveTimeout = setTimeout(flushSaveToFirestore, 400);
}

async function flushSaveToFirestore() {
  if (!state.studentId || !state.db || state.isSubmitting || state.submission?.status === "submitted") {
    return;
  }
  try {
    const subRef = doc(state.db, COLLECTIONS.SUBMISSIONS, state.studentId);
    const writeStartMs = Date.now();
    await updateDoc(subRef, {
      answers: state.answers,
      status: "in_progress",
      lastSavedAt: serverTimestamp()
    });
    const writeEndMs = Date.now();
    if (!state.clockCalibrated) {
      calibrateClockFromFreshWrite(subRef, "lastSavedAt", writeStartMs, writeEndMs);
    }
    els.autosaveStatus.textContent = `已自動暫存 (${new Date().toLocaleTimeString("zh-TW", { hour12: false })})`;
    els.autosaveStatus.className = "badge badge-success";
  } catch (err) {
    console.warn("自動暫存失敗：", err);
    els.autosaveStatus.textContent = "暫存重試中（已本機備份）";
    els.autosaveStatus.className = "badge badge-danger";
  }
}

// =========================================================
// 交卷流程
// =========================================================
function showSubmitError(msg) {
  if (els.submitError) {
    els.submitError.textContent = msg;
    els.submitError.classList.remove("hidden");
    els.submitError.scrollIntoView({ behavior: "smooth", block: "center" });
  }
}

function hideSubmitError() {
  if (els.submitError) {
    els.submitError.classList.add("hidden");
  }
}

async function submitExam(isAuto = false, autoReason = "") {
  if (state.isSubmitting || state.submission?.status === "submitted") return;
  state.isSubmitting = true;
  hideSubmitError();
  if (state.saveTimeout) clearTimeout(state.saveTimeout);
  if (state.leaveDebounceTimer) clearTimeout(state.leaveDebounceTimer);
  stopCountdownTimer();

  els.btnSubmitExam.disabled = true;
  els.btnSubmitExam.textContent = "⏳ 正在送出考卷中...";
  els.btnConfirmSubmit.disabled = true;
  els.btnConfirmSubmit.textContent = "送出中...";
  els.modalSubmitConfirm.classList.add("hidden");
  els.modalBlurWarning.classList.add("hidden");

  const cleanBlurEvents = state.blurEvents.map((ev) => ({
    at: String(ev.at || new Date().toISOString()),
    seconds: Math.trunc(Number(ev.seconds || 0)),
    ongoing: false
  }));

  const payload = {
    answers: state.answers || {},
    status: "submitted",
    submittedAt: serverTimestamp(),
    autoSubmitted: Boolean(isAuto),
    autoSubmitReason: String(autoReason || "").slice(0, 200),
    blurCount: Math.trunc(Number(state.blurCount || 0)),
    blurTotalSeconds: Math.trunc(Number(state.blurTotalSeconds || 0)),
    blurEvents: cleanBlurEvents.slice(-50)
  };

  try {
    const subRef = doc(state.db, COLLECTIONS.SUBMISSIONS, state.studentId);
    try {
      await updateDoc(subRef, payload);
    } catch (firstErr) {
      console.warn("第一次交卷失敗，重試中：", firstErr);
      await new Promise((r) => setTimeout(r, 800));
      await updateDoc(subRef, payload);
    }

    state.submission = {
      ...(state.submission || {}),
      answers: state.answers || {},
      status: "submitted",
      submittedAt: new Date()
    };

    try {
      localStorage.removeItem(STORAGE_KEY_ANSWERS_PREFIX + state.studentId);
    } catch {
      // ignore
    }

    evaluateCurrentScreen();
  } catch (err) {
    console.error("交卷失敗：", err);
    state.isSubmitting = false;
    els.btnSubmitExam.disabled = false;
    els.btnSubmitExam.textContent = "確認交卷";
    els.btnConfirmSubmit.disabled = false;
    els.btnConfirmSubmit.textContent = "確定交卷";
    startCountdownTimer();
    showSubmitError(`交卷失敗（${err.code || err.message}），請確認網路連線後再點一次「確認交卷」，或舉手通知監考老師。`);
  }
}

// =========================================================
// 測驗後同步解答系統（老師後台控題 ⇄ 考生畫面即時顯示答案與詳解）
// =========================================================
function isLiveReviewCurrentlyOpen() {
  return Boolean(state.exam?.status === "ended" && state.liveReview?.active === true);
}

function subscribeLiveReview() {
  if (!state.db) return;
  if (!state.liveReviewUnsubscribe) {
    state.liveReviewUnsubscribe = onSnapshot(
      doc(state.db, ...COLLECTIONS.LIVE_REVIEW_DOC),
      (snap) => {
        const data = snap.exists() ? snap.data() : null;
        const newSig = data
          ? `${data.active}_${data.mode}_${data.currentIndex}_${data.revealAnswer}_${data.showStats}`
          : "none";
        // 當老師在後台或獨立講解室切換題號或公佈新答案時，自動將考生畫面切回同步講解！
        if (data?.active && newSig !== state.lastLiveReviewSig) {
          state.preferScoreOverLiveReview = false;
        }
        state.lastLiveReviewSig = newSig;
        state.liveReview = data;
        evaluateCurrentScreen();
      },
      (err) => {
        console.warn("監聽同步解答狀態略過：", err?.code || err?.message);
      }
    );
  }
  if (!state.liveAnnotationsUnsubscribe) {
    state.liveAnnotationsUnsubscribe = onSnapshot(
      doc(state.db, ...COLLECTIONS.LIVE_ANNOTATIONS_DOC),
      (snap) => {
        state.annotationsByMedia = snap.exists() && snap.data()?.byMedia ? snap.data().byMedia : {};
        redrawStudentAnnotationCanvases();
      },
      (err) => {
        console.warn("監聽即時畫筆標註略過：", err?.code || err?.message);
      }
    );
  }
}

function renderSingleLiveReviewCard(q, totalQuestions) {
  if (!q) return "";
  const isMcq = q.type === "mcq";
  const myRawAns = state.submission?.answers?.[q.id];
  const hasSubmittedExam = state.submission?.status === "submitted";
  const mediaHtml = renderClinicalImagesPlaceholderHtml(q.images, q.id);

  let myStatusBadge = "";
  if (hasSubmittedExam && q.revealed) {
    if (isMcq) {
      const chosen = String(myRawAns || "").trim().toUpperCase();
      if (!chosen) {
        myStatusBadge = `<span class="badge badge-neutral">您未作答／未抽到此題</span>`;
      } else if (chosen === q.correctKey) {
        myStatusBadge = `<span class="badge badge-success">✓ 您答對了（選 ${escapeHtml(chosen)}）</span>`;
      } else {
        myStatusBadge = `<span class="badge badge-danger">✗ 您的作答：(${escapeHtml(chosen)})</span>`;
      }
    } else if (myRawAns && String(myRawAns).trim()) {
      myStatusBadge = `<span class="badge badge-info">您已作答此問答題</span>`;
    }
  }

  let contentHtml = "";
  if (isMcq) {
    const chosenKey = String(myRawAns || "").trim().toUpperCase();
    const statOptMap = {};
    if (q.stats && Array.isArray(q.stats.optionBreakdown)) {
      q.stats.optionBreakdown.forEach((o) => {
        statOptMap[String(o.key).toUpperCase()] = o;
      });
    }

    contentHtml = `
      <div class="option-list">
        ${(q.options || [])
          .map((opt) => {
            const key = String(opt.key || "").toUpperCase();
            const isCorrect = q.revealed && key === q.correctKey;
            const isMyChoice = Boolean(chosenKey) && key === chosenKey;
            const optStat = statOptMap[key];

            let cls = "";
            if (isCorrect) cls = "review-correct";
            else if (q.revealed && isMyChoice && !isCorrect) cls = "review-wrong-chosen";
            else if (!q.revealed && isMyChoice) cls = "selected";

            return `
              <div class="option-item ${cls}" style="cursor:default; flex-direction:column; gap:6px;">
                <div style="display:flex; align-items:flex-start; justify-content:space-between; width:100%; gap:10px; flex-wrap:wrap;">
                  <div style="display:flex; align-items:flex-start; gap:10px;">
                    <span class="option-key" style="color:${isCorrect ? "var(--success)" : "var(--primary)"};">(${escapeHtml(key)})</span>
                    <span style="font-weight:${isCorrect ? "700" : "500"};">${escapeHtml(opt.text)}</span>
                  </div>
                  <div style="display:flex; gap:6px; align-items:center;">
                    ${isMyChoice ? `<span class="badge ${isCorrect ? "badge-success" : q.revealed ? "badge-danger" : "badge-info"}">您的選擇</span>` : ""}
                    ${isCorrect ? `<span class="badge badge-success">✓ 正確答案</span>` : ""}
                    ${q.revealed && optStat ? `<span class="badge badge-neutral">${optStat.pct}% (${optStat.count}人)</span>` : ""}
                  </div>
                </div>
                ${
                  q.revealed && optStat
                    ? `<div class="opt-bar-track" style="width:100%; height:8px;"><div class="opt-bar-fill ${isCorrect ? "is-correct" : ""}" style="width:${optStat.pct}%;"></div></div>`
                    : ""
                }
              </div>
            `;
          })
          .join("")}
      </div>
    `;
  } else {
    // 問答題顯示
    const myEssayText = String(myRawAns || "").trim();
    let keywordCompareHtml = "";
    if (q.revealed && Array.isArray(q.keywords) && q.keywords.length > 0) {
      if (myEssayText) {
        const evalRes = gradeEssayQuestion(myEssayText, q.keywords, q.points || 6);
        const hits = evalRes.matchedKeywords.map((k) => `<span class="kw-tag kw-hit">✓ ${escapeHtml(k)}</span>`).join("");
        const misses = evalRes.missedKeywords.map((k) => `<span class="kw-tag kw-miss">✗ ${escapeHtml(k)}</span>`).join("");
        keywordCompareHtml = `<div style="margin-top:10px;"><small style="font-weight:700; color:var(--text-muted);">得分關鍵字對照：</small><div style="margin-top:4px;">${hits}${misses}</div></div>`;
      } else {
        const allKws = q.keywords.map((k) => `<span class="kw-tag kw-hit">${escapeHtml(k)}</span>`).join("");
        keywordCompareHtml = `<div style="margin-top:10px;"><small style="font-weight:700; color:var(--text-muted);">核心得分關鍵字：</small><div style="margin-top:4px;">${allKws}</div></div>`;
      }
    }

    contentHtml = `
      ${
        hasSubmittedExam
          ? `<div class="wrong-answer-box" style="background:#f8fafc; border-color:var(--border);">
              <strong>✍️ 您的作答內容：</strong>
              <div style="white-space:pre-wrap; margin-top:4px;">${escapeHtml(myEssayText || "（未作答／未抽到此題）")}</div>
            </div>`
          : ""
      }
      ${
        q.revealed && q.referenceAnswer
          ? `<div class="wrong-answer-box wrong-choice-good" style="margin-top:8px;">
              <strong>✓ 標準參考答案：</strong>
              <div style="white-space:pre-wrap; margin-top:4px;">${escapeHtml(q.referenceAnswer)}</div>
            </div>`
          : ""
      }
      ${keywordCompareHtml}
    `;
  }

  let answerBannerHtml = "";
  if (!q.revealed) {
    answerBannerHtml = `
      <div class="alert alert-warning" style="margin-top:14px; margin-bottom:0;">
        👀 老師正在引導討論本題題幹與臨床影像，請先思考答案，稍後老師按下「公佈答案與詳解」將立即顯示！
      </div>
    `;
  } else {
    const ansHeader = isMcq
      ? `<div style="margin-bottom:8px; font-size:1.04rem;"><strong>🎯 標準答案：<span style="color:var(--success);">(${escapeHtml(q.correctKey || "--")})</span></strong>${
          q.stats && q.stats.assignedCount > 0
            ? ` <span class="badge badge-info" style="margin-left:8px;">全班答對率 ${q.stats.correctRate}%（${q.stats.correctCount}/${q.stats.assignedCount} 人）</span>`
            : ""
        }</div>`
      : "";

    answerBannerHtml = `
      <div class="explanation-box">
        ${ansHeader}
        <div class="explanation-box-title">💡 解答內容與臨床解析</div>
        <div class="explanation-box-body">${escapeHtml(q.explanation || "（本題無額外文字詳解，請聽取授課老師現場講解）")}</div>
      </div>
    `;
  }

  return `
    <article class="question-card">
      <div class="question-meta">
        <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
          <span class="question-num">第 ${q.index} / ${totalQuestions} 題</span>
          <span class="badge ${isMcq ? "badge-info" : "badge-warning"}">${isMcq ? "選擇題" : "問答題"}</span>
          <span class="badge badge-neutral">${q.points} 分</span>
        </div>
        <div>${myStatusBadge}</div>
      </div>
      <p class="question-stem">${escapeHtml(q.stem)}</p>
      ${mediaHtml}
      ${contentHtml}
      ${answerBannerHtml}
    </article>
  `;
}

function renderLiveReviewView() {
  const lr = state.liveReview;
  if (!lr || !lr.active) return;

  const canViewMyScore =
    state.submission?.status === "submitted" && Boolean(state.exam?.allowStudentViewScore);
  els.btnSwitchToMyScore?.classList.toggle("hidden", !canViewMyScore);

  if (lr.mode === "all" && Array.isArray(lr.allQuestions) && lr.allQuestions.length > 0) {
    els.liveReviewModeTitle.textContent = `📚 全卷解答與臨床詳解（共 ${lr.totalQuestions} 題開放自由翻閱）`;
    els.liveReviewSubtitle.textContent = "老師已開放全卷標準答案與詳解，您可上下滑動檢視每一題與放大臨床影像";
    els.liveReviewQuestionsWrap.innerHTML = lr.allQuestions
      .map((q) => renderSingleLiveReviewCard(q, lr.totalQuestions))
      .join("");
  } else {
    const q = lr.currentQuestion;
    els.liveReviewModeTitle.textContent = q
      ? `📡 老師正在同步講解：第 ${q.index} / ${lr.totalQuestions} 題`
      : "📡 老師正在準備同步講解題目...";
    els.liveReviewSubtitle.textContent = "畫面已與老師講台即時同步，老師切換下一題或公佈詳解時將自動更新";
    els.liveReviewQuestionsWrap.innerHTML = q
      ? renderSingleLiveReviewCard(q, lr.totalQuestions)
      : `<div class="card center-card"><p class="card-subtitle">等待老師選擇要講解的題目...</p></div>`;
  }

  hydrateClinicalMediaInContainer(els.liveReviewQuestionsWrap);
  requestAnimationFrame(redrawStudentAnnotationCanvases);
  setTimeout(redrawStudentAnnotationCanvases, 120);
}

// =========================================================
// 個人成績與錯題查詢面板
// =========================================================
function stopResultListener() {
  if (state.resultUnsubscribe) {
    try { state.resultUnsubscribe(); } catch { /* ignore */ }
    state.resultUnsubscribe = null;
  }
}

function subscribeOwnResult(studentId) {
  if (!studentId || !state.db || state.resultUnsubscribe) return;
  const resRef = doc(state.db, COLLECTIONS.STUDENT_RESULTS, studentId);
  state.resultUnsubscribe = onSnapshot(
    resRef,
    (snap) => {
      state.studentResult = snap.exists() ? snap.data() : null;
      renderFinishedScoreUI();
    },
    (err) => {
      console.warn("尚無法讀取成績結果：", err?.code || err?.message);
      state.studentResult = null;
      renderFinishedScoreUI();
    }
  );
}

function renderFinishedScoreUI() {
  const allowScore = Boolean(state.exam?.allowStudentViewScore);
  els.finishedReturnLiveReviewBox?.classList.toggle("hidden", !isLiveReviewCurrentlyOpen());

  if (!allowScore) {
    stopResultListener();
    els.finishedHiddenScoreNotice?.classList.remove("hidden");
    els.finishedScoreChoice?.classList.add("hidden");
    els.finishedSkippedNotice?.classList.add("hidden");
    els.finishedScorePanel?.classList.add("hidden");
    return;
  }

  els.finishedHiddenScoreNotice?.classList.add("hidden");

  if (state.scoreViewChoice === "skip") {
    els.finishedScoreChoice?.classList.add("hidden");
    els.finishedSkippedNotice?.classList.remove("hidden");
    els.finishedScorePanel?.classList.add("hidden");
    return;
  }

  if (state.scoreViewChoice === "none") {
    els.finishedScoreChoice?.classList.remove("hidden");
    els.finishedSkippedNotice?.classList.add("hidden");
    els.finishedScorePanel?.classList.add("hidden");
    return;
  }

  els.finishedScoreChoice?.classList.add("hidden");
  els.finishedSkippedNotice?.classList.add("hidden");
  els.finishedScorePanel?.classList.remove("hidden");

  if (!state.resultUnsubscribe && state.studentId) {
    subscribeOwnResult(state.studentId);
  }

  const res = state.studentResult;
  if (!res) {
    els.finishedScoreLoading?.classList.remove("hidden");
    els.finishedScoreContent?.classList.add("hidden");
    return;
  }

  els.finishedScoreLoading?.classList.add("hidden");
  els.finishedScoreContent?.classList.remove("hidden");

  els.myTotalScore.textContent = String(res.totalScore ?? 0);
  els.myTotalMax.textContent = String(res.totalMax ?? 100);
  els.myScoreBreakdown.textContent =
    `選擇題 ${res.mcqScore ?? 0} / ${res.mcqMax ?? 0} 分（答對 ${res.mcqCorrectCount ?? 0} / ${res.mcqTotalCount ?? 0} 題）` +
    (Number(res.essayMax || 0) > 0 ? ` ｜ 問答題 ${res.essayScore ?? 0} / ${res.essayMax ?? 0} 分` : "");

  const allowWrong = Boolean(state.exam?.allowStudentViewWrongAnswers) && Boolean(res.includeWrongAnswers);
  const wrongItems = Array.isArray(res.wrongItems) ? res.wrongItems : [];

  if (!allowWrong) {
    els.btnToggleWrongList?.classList.add("hidden");
    els.finishedPerfectBanner?.classList.add("hidden");
    els.finishedWrongList?.classList.add("hidden");
    return;
  }

  if (wrongItems.length === 0) {
    els.btnToggleWrongList?.classList.add("hidden");
    els.finishedPerfectBanner?.classList.remove("hidden");
    els.finishedWrongList?.classList.add("hidden");
    return;
  }

  els.finishedPerfectBanner?.classList.add("hidden");
  els.btnToggleWrongList?.classList.remove("hidden");
  els.btnToggleWrongList.textContent = state.showWrongList
    ? `▲ 收合錯題與詳解（共 ${wrongItems.length} 題）`
    : `🔍 查詢錯題、正確答案與臨床詳解（共 ${wrongItems.length} 題）`;

  els.finishedWrongList?.classList.toggle("hidden", !state.showWrongList);

  if (state.showWrongList) {
    els.finishedWrongList.innerHTML = wrongItems
      .map((item, idx) => {
        const mediaHtml = renderClinicalImagesPlaceholderHtml(item.images);
        const explanationHtml = item.explanation
          ? `<div class="explanation-box" style="margin-top:10px; padding:12px 14px;">
               <div class="explanation-box-title" style="font-size:0.9rem;">💡 解答內容與臨床解析</div>
               <div class="explanation-box-body" style="font-size:0.9rem;">${escapeHtml(item.explanation)}</div>
             </div>`
          : "";

        if (item.type === "mcq") {
          const chosenLabel = item.chosenKey
            ? `(${escapeHtml(item.chosenKey)}) ${escapeHtml(item.chosenText || "")}`
            : "（未作答）";
          const correctLabel = `(${escapeHtml(item.correctKey || "")}) ${escapeHtml(item.correctText || "")}`;
          return `
            <div class="wrong-review-card">
              <div class="wrong-review-header">
                <strong>錯題 ${idx + 1}（原第 ${item.displayNumber || idx + 1} 題・選擇題）</strong>
                <span class="badge badge-danger">0 / ${item.points} 分</span>
              </div>
              <p class="wrong-review-stem">${escapeHtml(item.stem)}</p>
              ${mediaHtml}
              <div class="wrong-answer-box wrong-choice-bad">
                <strong>✗ 您的作答：</strong>${chosenLabel}
              </div>
              <div class="wrong-answer-box wrong-choice-good">
                <strong>✓ 正確答案：</strong>${correctLabel}
              </div>
              ${explanationHtml}
            </div>
          `;
        }

        const hitTags = (item.matchedKeywords || [])
          .map((k) => `<span class="kw-tag kw-hit">✓ ${escapeHtml(k)}</span>`)
          .join("");
        const missTags = (item.missedKeywords || [])
          .map((k) => `<span class="kw-tag kw-miss">✗ ${escapeHtml(k)}</span>`)
          .join("");

        return `
          <div class="wrong-review-card">
            <div class="wrong-review-header">
              <strong>問答題檢討（原第 ${item.displayNumber || idx + 1} 題・問答題）</strong>
              <span class="badge badge-warning">${item.finalScore} / ${item.points} 分</span>
            </div>
            <p class="wrong-review-stem">${escapeHtml(item.stem)}</p>
            ${mediaHtml}
            <div class="wrong-answer-box" style="background:#f8fafc; border-color:var(--border);">
              <strong>您的回答：</strong><div style="white-space:pre-wrap; margin-top:4px;">${escapeHtml(item.studentAnswer || "（未作答）")}</div>
            </div>
            ${
              item.referenceAnswer
                ? `<div class="wrong-answer-box wrong-choice-good"><strong>✓ 參考標準答案：</strong><div style="white-space:pre-wrap; margin-top:4px;">${escapeHtml(item.referenceAnswer)}</div></div>`
                : ""
            }
            <div style="margin-top:8px;">
              <small style="color:var(--text-muted); font-weight:700;">參考評分關鍵字：</small><br />
              ${hitTags}${missTags || (!hitTags ? '<span style="color:var(--text-muted);">（無關鍵字資料）</span>' : "")}
            </div>
            ${explanationHtml}
          </div>
        `;
      })
      .join("");
    hydrateClinicalMediaInContainer(els.finishedWrongList);
  }
}

function showFinishedView() {
  stopCountdownTimer();
  els.finishedStudentLabel.textContent = `${state.studentId || ""} ${state.studentName || ""}`.trim() || "應考學員";
  els.finishedTimeLabel.textContent = `交卷時間：${formatDateTime(state.submission?.submittedAt)}`;
  showView("finished");
  renderFinishedScoreUI();
}

// =========================================================
// 考生報到與畫面路由評估
// =========================================================
function populateRosterDropdown(roster = []) {
  const prevValue = els.studentSelect.value;
  // 僅顯示學員姓名，隱藏員工編號／學號，防止他人直接偷看並誤登
  els.studentSelect.innerHTML =
    '<option value="">-- 請點此選擇您的姓名 --</option>' +
    roster
      .map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`)
      .join("");
  if (prevValue) els.studentSelect.value = prevValue;
}

function resetLocalStudentSession(noticeMsg = "") {
  stopCountdownTimer();
  stopResultListener();
  if (state.saveTimeout) clearTimeout(state.saveTimeout);
  if (state.leaveDebounceTimer) clearTimeout(state.leaveDebounceTimer);
  state.submission = null;
  state.studentResult = null;
  state.scoreViewChoice = "none";
  state.showWrongList = false;
  state.preferScoreOverLiveReview = false;
  state.studentId = null;
  state.studentName = null;
  state.paperLoaded = false;
  state.isLoadingPaper = false;
  state.isSubmitting = false;
  state.answers = {};
  state.blurCount = 0;
  state.blurTotalSeconds = 0;
  state.blurEvents = [];
  state.awayStartedAt = null;
  state.hasLoggedCurrentLeave = false;
  els.btnSubmitExam.disabled = false;
  els.btnSubmitExam.textContent = "確認交卷";
  els.btnConfirmSubmit.disabled = false;
  els.btnConfirmSubmit.textContent = "確定交卷";
  els.modalSubmitConfirm.classList.add("hidden");
  els.modalBlurWarning.classList.add("hidden");
  if (els.studentIdVerify) els.studentIdVerify.value = "";
  if (els.topbarStudentInfo) els.topbarStudentInfo.textContent = "臨床教案線上測驗系統";
  hideSubmitError();
  localStorage.removeItem(STORAGE_KEY_STUDENT_ID);
  if (noticeMsg) {
    showCheckinError(noticeMsg);
  }
}

function subscribeOwnSubmission(studentId) {
  if (state.subUnsubscribe) state.subUnsubscribe();
  const subRef = doc(state.db, COLLECTIONS.SUBMISSIONS, studentId);
  state.subUnsubscribe = onSnapshot(
    subRef,
    (snap) => {
      if (!snap.exists()) {
        const wasLoggedIn = Boolean(state.submission || state.studentId);
        resetLocalStudentSession(
          wasLoggedIn ? "您的登入狀態已被老師強制登出／重設，請重新驗證員工編號並入場。" : ""
        );
        evaluateCurrentScreen();
        return;
      }

      const data = snap.data();
      state.submission = data;
      state.studentId = data.studentId;
      state.studentName = data.studentName;

      if (Number(data.blurCount || 0) > state.blurCount) {
        state.blurCount = Math.trunc(Number(data.blurCount || 0));
      }
      if (Number(data.blurTotalSeconds || 0) > state.blurTotalSeconds) {
        state.blurTotalSeconds = Math.trunc(Number(data.blurTotalSeconds || 0));
      }
      if (
        Array.isArray(data.blurEvents) &&
        (data.blurEvents.length > state.blurEvents.length ||
          (data.blurEvents.length === state.blurEvents.length && Number(data.blurTotalSeconds || 0) >= state.blurTotalSeconds))
      ) {
        state.blurEvents = data.blurEvents;
      }

      els.topbarStudentInfo.textContent = `${state.studentId} ${state.studentName}`;
      evaluateCurrentScreen();
    },
    (err) => {
      console.warn("無法監聽個人作答狀態：", err);
      if (err?.code === "permission-denied" && state.submission) {
        resetLocalStudentSession("您的登入狀態已被老師強制登出／重設，請重新驗證員工編號並入場。");
        evaluateCurrentScreen();
      }
    }
  );
}

async function tryResumePreviousSession() {
  const savedId = localStorage.getItem(STORAGE_KEY_STUDENT_ID);
  if (!savedId) return false;

  try {
    const snap = await getDoc(doc(state.db, COLLECTIONS.SUBMISSIONS, savedId));
    if (snap.exists() && snap.data().ownerUid === state.uid) {
      state.submission = snap.data();
      state.studentId = snap.data().studentId;
      state.studentName = snap.data().studentName;
      state.blurCount = Number(snap.data().blurCount || 0);
      state.blurTotalSeconds = Number(snap.data().blurTotalSeconds || 0);
      state.blurEvents = Array.isArray(snap.data().blurEvents) ? snap.data().blurEvents : [];
      els.topbarStudentInfo.textContent = `${state.studentId} ${state.studentName}`;
      subscribeOwnSubmission(savedId);
      return true;
    }
  } catch {
    localStorage.removeItem(STORAGE_KEY_STUDENT_ID);
  }
  return false;
}

function evaluateCurrentScreen() {
  const exam = state.exam;
  const liveOpen = isLiveReviewCurrentlyOpen();
  els.topbarLiveReviewBadge?.classList.toggle("hidden", !liveOpen);

  if (!exam) {
    applyExamHeaderBranding(null);
    els.notOpenTitle.textContent = "考場尚未建立";
    els.notOpenDesc.textContent = "授課老師尚未發布教案考卷，請稍候。";
    showView("notOpen");
    return;
  }

  applyExamHeaderBranding(exam);
  els.checkinDurationBadge.textContent = `限時 ${exam.durationMinutes || 50} 分鐘`;
  populateRosterDropdown(exam.roster || []);

  // 若老師已結束考試並開啟「測驗後同步解答系統」：
  // 1) 尚未交卷但有報到的學員先完成自動交卷
  if (exam.status === "ended" && state.submission && state.submission.status !== "submitted" && !state.isSubmitting) {
    submitExam(true, "老師已結束測驗並啟動講解，系統自動交卷。");
    return;
  }

  // 2) 若同步解答進行中，且考生未主動切去看個人分數，直接同步顯示老師講解畫面！
  if (liveOpen && !state.preferScoreOverLiveReview) {
    stopCountdownTimer();
    showView("liveReview");
    renderLiveReviewView();
    return;
  }

  // 已交卷 -> 顯示結束／成績畫面
  if (state.submission?.status === "submitted") {
    showFinishedView();
    return;
  }

  if (exam.status === "ended") {
    els.notOpenTitle.textContent = "本場教案測驗已結束";
    els.notOpenDesc.textContent = "測驗時間已截止。若老師稍後開啟「測驗後同步解答」，本畫面將自動顯示講解內容。";
    showView("notOpen");
    return;
  }

  if (exam.status === "draft") {
    els.notOpenTitle.textContent = "測驗尚未開放報到";
    els.notOpenDesc.textContent = "授課老師正在設定教案考卷中，開放報到後本畫面將自動更新。";
    showView("notOpen");
    return;
  }

  if (!state.submission) {
    showView("checkin");
    return;
  }

  if (exam.status === "waiting") {
    els.waitingStudentLabel.textContent = `${state.studentId} ${state.studentName}`;
    els.waitingExamMeta.textContent = `本場測驗共 ${exam.questionCount || 0} 題，限時 ${exam.durationMinutes || 50} 分鐘`;
    showView("waiting");
    return;
  }

  if (exam.status === "active") {
    loadExamPaperAndStart();
  }
}

// =========================================================
// 事件綁定與啟動
// =========================================================
els.checkinForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  hideCheckinError();
  const chosenId = els.studentSelect.value;
  const enteredId = els.studentIdVerify ? els.studentIdVerify.value : "";
  const roster = state.exam?.roster || [];
  const check = verifyStudentCheckin(roster, chosenId, enteredId);

  if (!check.ok) {
    showCheckinError(check.error);
    if (chosenId && els.studentIdVerify) {
      els.studentIdVerify.focus();
      els.studentIdVerify.select();
    }
    return;
  }

  const matched = check.student;

  els.btnCheckin.disabled = true;
  els.btnCheckin.textContent = "正在驗證報到中...";

  try {
    const subRef = doc(state.db, COLLECTIONS.SUBMISSIONS, matched.id);
    let existingSnap = null;
    try {
      existingSnap = await getDoc(subRef);
    } catch {
      existingSnap = null;
    }

    if (existingSnap && existingSnap.exists() && existingSnap.data().ownerUid === state.uid) {
      localStorage.setItem(STORAGE_KEY_STUDENT_ID, matched.id);
      subscribeOwnSubmission(matched.id);
      return;
    }

    const initialStatus = state.exam?.status === "active" ? "in_progress" : "waiting";
    const writeStartMs = Date.now();
    await setDoc(subRef, {
      ownerUid: state.uid,
      studentId: matched.id,
      studentName: matched.name,
      status: initialStatus,
      joinedAt: serverTimestamp(),
      lastSavedAt: serverTimestamp(),
      answers: {},
      blurCount: 0,
      blurTotalSeconds: 0,
      blurEvents: [],
      submittedAt: null,
      autoSubmitted: false,
      autoSubmitReason: ""
    });
    const writeEndMs = Date.now();

    localStorage.setItem(STORAGE_KEY_STUDENT_ID, matched.id);
    calibrateClockFromFreshWrite(subRef, "joinedAt", writeStartMs, writeEndMs);
    subscribeOwnSubmission(matched.id);
  } catch (err) {
    console.error("報到失敗：", err);
    if (err?.code === "permission-denied") {
      showCheckinError("此員工編號／學號已由其他裝置登入作答（或測驗已結束）。若遭他人誤登或需更換手機，請通知老師於後台點擊「🔄 強制登出／重登」即可立即重新登入。");
    } else {
      showCheckinError(`報到失敗：${err.message}`);
    }
  } finally {
    els.btnCheckin.disabled = false;
    els.btnCheckin.textContent = "驗證身分並進入考場";
  }
});

els.btnPrevQ.addEventListener("click", () => {
  if (state.currentQuestionIndex > 0) {
    state.currentQuestionIndex -= 1;
    renderExamUI();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
});

els.btnNextQ.addEventListener("click", () => {
  if (state.currentQuestionIndex < state.questions.length - 1) {
    state.currentQuestionIndex += 1;
    renderExamUI();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
});

els.btnSubmitExam.addEventListener("click", () => {
  hideSubmitError();
  if (document.activeElement && typeof document.activeElement.blur === "function") {
    document.activeElement.blur();
  }

  const unanswered = state.questions.filter((q) => {
    const val = state.answers[q.id];
    return !val || !String(val).trim();
  });

  if (unanswered.length > 0) {
    const nums = unanswered.map((q) => `第${q.displayNumber}題`).join("、");
    els.submitConfirmMessage.innerHTML =
      `<strong style="color:var(--danger);">您還有 ${unanswered.length} 題尚未作答</strong>（${escapeHtml(nums)}）。<br/><br/>確定要現在交卷嗎？交卷後將無法修改。`;
  } else {
    els.submitConfirmMessage.textContent = "全部題目皆已作答完成！確定要交卷嗎？交卷後將無法修改。";
  }
  els.modalSubmitConfirm.classList.remove("hidden");
});

els.btnCancelSubmit.addEventListener("click", () => {
  els.modalSubmitConfirm.classList.add("hidden");
});

els.btnConfirmSubmit.addEventListener("click", () => {
  submitExam(false, "");
});

els.btnCloseBlurModal.addEventListener("click", () => {
  els.modalBlurWarning.classList.add("hidden");
});

els.btnSwitchToMyScore?.addEventListener("click", () => {
  state.preferScoreOverLiveReview = true;
  state.scoreViewChoice = "view";
  evaluateCurrentScreen();
});

els.btnReturnLiveReview?.addEventListener("click", () => {
  state.preferScoreOverLiveReview = false;
  evaluateCurrentScreen();
});

els.btnViewMyScore?.addEventListener("click", () => {
  state.scoreViewChoice = "view";
  state.showWrongList = false;
  renderFinishedScoreUI();
});

els.btnSkipMyScore?.addEventListener("click", () => {
  state.scoreViewChoice = "skip";
  state.showWrongList = false;
  renderFinishedScoreUI();
});

els.btnReopenScoreChoice?.addEventListener("click", () => {
  state.scoreViewChoice = "view";
  state.showWrongList = false;
  renderFinishedScoreUI();
});

els.btnToggleWrongList?.addEventListener("click", () => {
  state.showWrongList = !state.showWrongList;
  renderFinishedScoreUI();
});

// 啟動入口
async function bootstrap() {
  initLightboxEvents();

  if (!isFirebaseConfigured()) {
    showView("setupError");
    return;
  }

  try {
    const { auth, db } = getFirebaseServices();
    state.auth = auth;
    state.db = db;

    onAuthStateChanged(auth, async (user) => {
      if (!user) {
        els.loadingStatus.textContent = "正在建立安全考場連線...";
        try {
          await signInAnonymously(auth);
        } catch (err) {
          els.loadingStatus.textContent = `無法登入考場：${err.message}（請老師確認 Firebase Authentication 已啟用「匿名登入」）`;
        }
        return;
      }

      if (state.uid === user.uid) return;
      state.uid = user.uid;

      els.loadingStatus.textContent = "正在同步考場資訊...";
      await tryResumePreviousSession();
      subscribeLiveReview();

      onSnapshot(
        doc(db, ...COLLECTIONS.EXAM_DOC),
        (snap) => {
          state.exam = snap.exists() ? snap.data() : null;
          evaluateCurrentScreen();
        },
        (err) => {
          console.error("無法讀取考場狀態：", err);
          els.loadingStatus.textContent = `讀取考場失敗：${err.message}`;
          showView("loading");
        }
      );
    });
  } catch (err) {
    console.error(err);
    showView("setupError");
  }
}

bootstrap();
