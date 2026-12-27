/**
 * 出題老師專屬講解室主程式（獨立連結 lecturer.html?token=...）
 * - 免登入管理員 Gmail，透過專屬通行碼安全驗證進入
 * - 即時查看測驗中所有學員作答進度與即時分數（Realtime Score）
 * - 即時與考後逐題答對／答錯率長條圖（Bar）與選項分佈
 * - 測驗後成績總表與 Excel 匯出
 * - 測驗後同步解答講台：切題／公佈解答／在 EKG、CXR、CT、MRI、臨床照片上畫筆標註，所有考生手機畫面即時同步顯示
 */
import {
  COLLECTIONS,
  getFirebaseServices,
  isFirebaseConfigured,
  signInAnonymously,
  onAuthStateChanged,
  doc,
  collection,
  getDoc,
  setDoc,
  onSnapshot,
  serverTimestamp
} from "./firebase-client.js";
import {
  gradeFullSubmission,
  selectQuestionsForStudent,
  computeQuestionStatistics,
  buildLiveReviewPayload,
  sortAndRankGradeEntries
} from "./scoring.js";
import {
  ANNOTATION_COLORS,
  ANNOTATION_TOOLS,
  ANNOTATION_WIDTHS,
  makeAnnotationKey,
  sanitizeStrokeList,
  renderStrokesToCanvas,
  attachInteractiveAnnotator
} from "./annotation-canvas.js";

const DEFAULT_SYSTEM_TITLE = "住院醫師／專科護理師教案測驗";

const views = {
  loading: document.getElementById("view-loading"),
  authError: document.getElementById("view-auth-error"),
  dashboard: document.getElementById("view-dashboard")
};

const els = {
  topbar: document.getElementById("lecturer-topbar"),
  topbarTitle: document.getElementById("lecturer-topbar-title"),
  instructorPill: document.getElementById("lecturer-instructor-pill"),
  examStatusBadge: document.getElementById("lecturer-exam-status-badge"),
  liveReviewPill: document.getElementById("lecturer-live-review-pill"),
  timerPill: document.getElementById("lecturer-timer-pill"),
  timerDisplay: document.getElementById("lecturer-timer-display"),
  heroBanner: document.getElementById("lecturer-hero-banner"),
  heroSystemTag: document.getElementById("lecturer-hero-system-tag"),
  heroExamTitle: document.getElementById("lecturer-hero-exam-title"),
  heroInstructorWrap: document.getElementById("lecturer-hero-instructor-wrap"),
  heroInstructorText: document.getElementById("lecturer-hero-instructor-text"),
  loadingStatus: document.getElementById("loading-status"),
  authErrorMessage: document.getElementById("auth-error-message"),
  manualTokenForm: document.getElementById("manual-token-form"),
  manualTokenInput: document.getElementById("manual-token-input"),
  toastBanner: document.getElementById("toast-banner"),

  // Tab 1: Realtime
  rtStatTotal: document.getElementById("rt-stat-total"),
  rtStatActive: document.getElementById("rt-stat-active"),
  rtStatSubmitted: document.getElementById("rt-stat-submitted"),
  rtStatAvg: document.getElementById("rt-stat-avg"),
  rtTableBody: document.getElementById("rt-table-body"),
  btnGoReviewTab: document.getElementById("btn-go-review-tab"),

  // Tab 2: Analytics
  anStatCount: document.getElementById("an-stat-count"),
  anStatAvg: document.getElementById("an-stat-avg"),
  anStatHardest: document.getElementById("an-stat-hardest"),
  anStatEasiest: document.getElementById("an-stat-easiest"),
  optAnIncludeLive: document.getElementById("opt-an-include-live"),
  anSortSelect: document.getElementById("an-sort-select"),
  btnAnExport: document.getElementById("btn-an-export"),
  anBarOverview: document.getElementById("an-bar-overview"),
  anDetailCards: document.getElementById("an-detail-cards"),

  // Tab 3: Grades
  grStatCount: document.getElementById("gr-stat-count"),
  grStatAvg: document.getElementById("gr-stat-avg"),
  grStatMinmax: document.getElementById("gr-stat-minmax"),
  grStatPass: document.getElementById("gr-stat-pass"),
  grSortSelect: document.getElementById("gr-sort-select"),
  btnGrExport: document.getElementById("btn-gr-export"),
  grTableBody: document.getElementById("gr-table-body"),

  // Tab 4: Live Review + Pen Annotation
  reviewNotEndedAlert: document.getElementById("review-not-ended-alert"),
  reviewStatusBadge: document.getElementById("review-status-badge"),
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

  // Lightbox + Annotation
  modalLightbox: document.getElementById("modal-image-lightbox"),
  lightboxTag: document.getElementById("lightbox-tag"),
  lightboxTitle: document.getElementById("lightbox-title"),
  lightboxViewport: document.getElementById("lightbox-viewport"),
  lightboxImg: document.getElementById("lightbox-img"),
  lightboxAnnoCanvas: document.getElementById("lightbox-anno-canvas"),
  lbToggleDraw: document.getElementById("lb-toggle-draw"),
  lbUndoBtn: document.getElementById("lb-undo-btn"),
  lbClearBtn: document.getElementById("lb-clear-btn"),
  btnCloseLightbox: document.getElementById("btn-close-lightbox")
};

const state = {
  db: null,
  auth: null,
  uid: null,
  token: "",
  exam: null,
  paperQuestions: [],
  answerKey: { items: {} },
  submissions: {},
  grades: {},
  mediaCache: {},
  mediaFetching: new Set(),
  annotationsByMedia: {}, // { [`${qId}__${mediaId}`]: Stroke[] }
  brush: {
    enabled: true,
    tool: "pen",
    color: "#ef4444",
    width: 0.006
  },
  reviewUI: {
    active: false,
    mode: "single",
    currentIndex: 0,
    revealAnswer: true,
    showStats: true
  },
  lightboxMediaKey: "",
  lightboxAnnotatorCleanup: null,
  stageAnnotatorCleanups: [],
  timerInterval: null,
  unsubscribes: []
};

function showView(key) {
  Object.entries(views).forEach(([k, el]) => {
    if (el) el.classList.toggle("hidden", k !== key);
  });
}

let toastTimer = null;
function showToast(msg, type = "success") {
  if (!els.toastBanner) return;
  els.toastBanner.textContent = msg;
  els.toastBanner.className = `alert alert-${type}`;
  els.toastBanner.classList.remove("hidden");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toastBanner.classList.add("hidden"), 4200);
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

function switchTab(target) {
  document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === target));
  document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("hidden", p.id !== `tab-${target}`));
  if (target === "review") {
    renderLiveReviewStage();
  }
}

document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});

els.btnGoReviewTab?.addEventListener("click", () => switchTab("review"));

// =========================================================
// 標題與計時器同步
// =========================================================
function applyHeaderBranding(exam) {
  const systemTitle = String(exam?.systemTitle || DEFAULT_SYSTEM_TITLE).trim() || DEFAULT_SYSTEM_TITLE;
  const examTitle = String(exam?.title || systemTitle).trim();
  const instructor = String(exam?.instructorName || "").trim();
  const align = ["left", "center", "hero"].includes(exam?.titleAlign) ? exam.titleAlign : "left";

  document.title = `${examTitle}｜出題老師講解室`;
  els.topbar?.classList.toggle("title-align-center", align === "center");

  if (align === "hero") {
    els.topbarTitle.textContent = `${systemTitle}｜出題老師講解室`;
    els.heroBanner?.classList.remove("hidden");
    els.heroSystemTag.textContent = systemTitle;
    els.heroExamTitle.textContent = examTitle;
    if (instructor) {
      els.heroInstructorWrap?.classList.remove("hidden");
      els.heroInstructorText.textContent = `👨‍⚕️ 本月授課／出題老師：${instructor}`;
    } else {
      els.heroInstructorWrap?.classList.add("hidden");
    }
  } else {
    els.heroBanner?.classList.add("hidden");
    els.topbarTitle.textContent = `${systemTitle}｜${examTitle}`;
  }

  if (instructor) {
    els.instructorPill.textContent = `👨‍⚕️ ${instructor}`;
    els.instructorPill.classList.remove("hidden");
  } else {
    els.instructorPill.classList.add("hidden");
  }

  const statusMap = {
    draft: { label: "草稿（尚未開考）", cls: "badge-neutral" },
    waiting: { label: "開放報到中", cls: "badge-info" },
    active: { label: "🟢 測驗進行中", cls: "badge-success" },
    ended: { label: "⏹ 測驗已結束", cls: "badge-danger" }
  };
  const info = statusMap[exam?.status || "draft"] || statusMap.draft;
  els.examStatusBadge.textContent = info.label;
  els.examStatusBadge.className = `badge ${info.cls}`;
}

function updateTimer() {
  if (state.timerInterval) {
    clearInterval(state.timerInterval);
    state.timerInterval = null;
  }
  if (state.exam?.status !== "active" || !state.exam?.endsAt) {
    els.timerPill?.classList.add("hidden");
    return;
  }
  els.timerPill?.classList.remove("hidden");
  const tick = () => {
    const endsMs =
      typeof state.exam.endsAt.toMillis === "function"
        ? state.exam.endsAt.toMillis()
        : Number(state.exam.endsAt);
    const diff = endsMs - Date.now();
    if (diff <= 0) {
      els.timerDisplay.textContent = "00:00 (已截止)";
      els.timerPill.classList.add("timer-urgent");
      return;
    }
    const sec = Math.ceil(diff / 1000);
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    els.timerDisplay.textContent = `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    els.timerPill.classList.toggle("timer-urgent", sec <= 300);
  };
  tick();
  state.timerInterval = setInterval(tick, 1000);
}

// =========================================================
// 共用計分與統計輔助
// =========================================================
function getAssignedQuestionIdsForStudent(studentId) {
  const pool = state.paperQuestions || [];
  if (pool.length === 0) return null;
  const seedKey = String(state.exam?.startedAt?.seconds || "1");
  const assigned = selectQuestionsForStudent(pool, studentId, seedKey, {
    mcqDrawCount: state.exam?.mcqCount,
    essayDrawCount: state.exam?.essayCount,
    shuffleQuestions: state.exam?.shuffleQuestions !== false,
    shuffleOptions: state.exam?.shuffleOptions !== false
  });
  return assigned.length > 0 ? assigned.map((q) => q.id) : null;
}

function getAnalyticsData(includeInProgress = false) {
  const subsForStats = {};
  for (const [sid, sub] of Object.entries(state.submissions || {})) {
    if (sub?.status === "submitted" || (includeInProgress && sub?.status === "in_progress")) {
      // computeQuestionStatistics 僅統計 status === "submitted"，故即時模式傳入虛擬 submitted 副本
      subsForStats[sid] = includeInProgress ? { ...sub, status: "submitted" } : sub;
    }
  }
  return computeQuestionStatistics(
    state.paperQuestions,
    state.answerKey || { items: {} },
    subsForStats,
    state.grades,
    (sid) => getAssignedQuestionIdsForStudent(sid)
  );
}

// =========================================================
// TAB 1: 即時分數監看
// =========================================================
function renderRealtimeScoresTab() {
  const roster = state.exam?.roster || [];
  const totalQ = state.exam?.questionCount || state.paperQuestions.length || 0;

  let activeCount = 0;
  let submittedCount = 0;
  const liveScoreList = [];

  if (roster.length === 0) {
    els.rtTableBody.innerHTML = `<tr><td colspan="7" style="text-align:center; color:var(--text-muted);">目前尚未設定應考學員名單</td></tr>`;
    els.rtStatTotal.textContent = "0";
    els.rtStatActive.textContent = "0";
    els.rtStatSubmitted.textContent = "0";
    els.rtStatAvg.textContent = "--";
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

      let computed = null;
      if (sub?.status === "submitted" && grade) {
        computed = grade;
      } else if (sub && state.answerKey && Object.keys(state.answerKey.items || {}).length > 0) {
        const assignedIds = getAssignedQuestionIdsForStudent(student.id);
        computed = gradeFullSubmission(sub, state.answerKey, grade?.manualOverrides || {}, assignedIds);
      }

      if (computed && (sub?.status === "submitted" || answeredCount > 0)) {
        liveScoreList.push(Number(computed.totalScore || 0));
      }

      const isFinal = sub?.status === "submitted";
      return `
        <tr>
          <td><strong>${escapeHtml(student.id)}</strong></td>
          <td>${escapeHtml(student.name)}</td>
          <td>${statusBadge}</td>
          <td>${sub ? `${answeredCount} / ${totalQ}` : "--"}</td>
          <td>${computed ? `${computed.mcqScore} / ${computed.mcqMax}（對 ${computed.mcqCorrectCount}/${computed.mcqTotalCount}）` : "--"}</td>
          <td>${computed ? `${computed.essayScore} / ${computed.essayMax}` : "--"}</td>
          <td>${
            computed
              ? isFinal
                ? `<strong style="font-size:1.05rem; color:${computed.totalScore >= 60 ? "var(--success)" : "var(--danger)"};">${computed.totalScore}</strong> / ${computed.totalMax}`
                : `<span class="badge badge-info">即時 ${computed.totalScore} / ${computed.totalMax}</span>`
              : "--"
          }</td>
        </tr>
      `;
    })
    .join("");

  els.rtTableBody.innerHTML = rowsHtml;
  els.rtStatTotal.textContent = String(roster.length);
  els.rtStatActive.textContent = String(activeCount);
  els.rtStatSubmitted.textContent = String(submittedCount);
  els.rtStatAvg.textContent =
    liveScoreList.length > 0
      ? (liveScoreList.reduce((a, b) => a + b, 0) / liveScoreList.length).toFixed(1)
      : "--";
}

// =========================================================
// TAB 2: 每題答對／答錯率長條圖 (Bar)
// =========================================================
function renderAnalyticsTab() {
  const includeLive = Boolean(els.optAnIncludeLive?.checked);
  const stats = getAnalyticsData(includeLive);

  els.anStatCount.textContent = String(stats.submittedStudentCount);
  els.anStatAvg.textContent = stats.submittedStudentCount > 0 ? `${stats.overallAvgCorrectRate}%` : "--";
  els.anStatHardest.textContent = stats.hardest
    ? `第 ${stats.hardest.index} 題（錯 ${stats.hardest.wrongRate}%）`
    : "--";
  els.anStatEasiest.textContent = stats.easiest
    ? `第 ${stats.easiest.index} 題（對 ${stats.easiest.correctRate}%）`
    : "--";

  if (stats.questions.length === 0) {
    els.anBarOverview.innerHTML = `<div class="alert alert-info">目前尚無考卷題目。</div>`;
    els.anDetailCards.innerHTML = "";
    return;
  }
  if (stats.submittedStudentCount === 0) {
    els.anBarOverview.innerHTML = `<div class="alert alert-info">尚無學員作答紀錄，學員開始作答或交卷後此處將即時顯示每題答對／答錯比率長條圖（Bar）。</div>`;
    els.anDetailCards.innerHTML = "";
    return;
  }

  const sortMode = els.anSortSelect?.value || "index";
  const sorted = [...stats.questions];
  if (sortMode === "wrong_desc") sorted.sort((a, b) => b.wrongRate - a.wrongRate || a.index - b.index);
  else if (sortMode === "correct_desc") sorted.sort((a, b) => b.correctRate - a.correctRate || a.index - b.index);
  else sorted.sort((a, b) => a.index - b.index);

  els.anBarOverview.innerHTML = sorted
    .map((q) => {
      const cPct = q.correctRate;
      const wPct = q.wrongRate;
      const countText =
        q.assignedCount === 0
          ? "無人抽到此題"
          : q.type === "mcq"
            ? `對 ${q.correctCount}/${q.assignedCount} 人（錯 ${q.wrongCount}）`
            : `平均 ${q.avgScore}/${q.points} 分`;
      const barHtml =
        q.assignedCount === 0
          ? `<div class="stacked-bar-track"><div style="width:100%; text-align:center; font-size:0.75rem; color:var(--text-muted); line-height:22px;">無作答資料</div></div>`
          : `<div class="stacked-bar-track">
               ${cPct > 0 ? `<div class="stacked-bar-correct" style="width:${cPct}%;">${cPct >= 14 ? `對 ${cPct}%` : ""}</div>` : ""}
               ${wPct > 0 ? `<div class="stacked-bar-wrong" style="width:${wPct}%;">${wPct >= 14 ? `錯 ${wPct}%` : ""}</div>` : ""}
             </div>`;
      return `
        <div class="bar-overview-row" data-qid="${escapeHtml(q.id)}" style="cursor:pointer;">
          <div>
            <strong>第 ${q.index} 題</strong>
            <span class="badge ${q.type === "mcq" ? "badge-info" : "badge-warning"}">${q.type === "mcq" ? "選" : "問"}</span>
          </div>
          <div style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(q.stem)}">${escapeHtml(q.stem)}</div>
          <div>${barHtml}</div>
          <div style="text-align:right; font-size:0.82rem; color:var(--text-muted);">${countText}</div>
        </div>
      `;
    })
    .join("");

  els.anBarOverview.querySelectorAll(".bar-overview-row").forEach((row) => {
    row.addEventListener("click", () => {
      const target = document.getElementById(`lec-an-card-${row.dataset.qid}`);
      if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  });

  els.anDetailCards.innerHTML = sorted
    .map((q) => {
      let innerHtml = "";
      if (q.type === "mcq") {
        const maxWrong = Math.max(0, ...q.optionBreakdown.filter((o) => !o.isCorrect).map((o) => o.count));
        const opts = q.optionBreakdown
          .map((opt) => {
            const cls = opt.isCorrect ? "is-correct" : opt.count > 0 && opt.count === maxWrong ? "is-wrong-popular" : "";
            return `
              <div class="opt-bar-row">
                <div><strong style="color:${opt.isCorrect ? "var(--success)" : "var(--text)"};">(${escapeHtml(opt.key)})${opt.isCorrect ? "✓" : ""}</strong></div>
                <div style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(opt.text)}">${escapeHtml(opt.text)}</div>
                <div class="opt-bar-track"><div class="opt-bar-fill ${cls}" style="width:${opt.pct}%;"></div></div>
                <div style="text-align:right;"><strong>${opt.pct}%</strong> (${opt.count}人)</div>
              </div>
            `;
          })
          .join("");
        innerHtml = `<div style="margin-top:10px;">${opts}</div>`;
      } else {
        const kws = (q.keywordBreakdown || [])
          .map(
            (kw) => `
            <div class="opt-bar-row" style="grid-template-columns: minmax(140px, 1.4fr) minmax(140px, 1.6fr) 100px;">
              <div><strong>${escapeHtml(kw.keyword)}</strong></div>
              <div class="opt-bar-track"><div class="opt-bar-fill is-correct" style="width:${kw.pct}%;"></div></div>
              <div style="text-align:right;"><strong>${kw.pct}%</strong> (${kw.count}/${q.assignedCount})</div>
            </div>`
          )
          .join("");
        innerHtml = `<div style="margin-top:10px;">${kws || `<div class="form-hint">此題未設定關鍵字</div>`}</div>`;
      }

      return `
        <article class="card" id="lec-an-card-${escapeHtml(q.id)}">
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:8px;">
            <div>
              <strong style="font-size:1.02rem; color:var(--primary);">第 ${q.index} 題</strong>
              <span class="badge ${q.type === "mcq" ? "badge-info" : "badge-warning"}">${q.type === "mcq" ? "選擇題" : "問答題"} ${q.points} 分</span>
            </div>
            <div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap;">
              <span class="badge badge-success">對 ${q.correctRate}%</span>
              <span class="badge badge-danger">錯 ${q.wrongRate}%</span>
              <button type="button" class="btn btn-accent btn-sm btn-lec-jump-review" data-qindex="${q.index - 1}">
                📖 推播講解此題
              </button>
            </div>
          </div>
          <p style="margin:0 0 10px; font-weight:600; white-space:pre-wrap;">${escapeHtml(q.stem)}</p>
          <div class="stacked-bar-track" style="height:24px;">
            ${q.correctRate > 0 ? `<div class="stacked-bar-correct" style="width:${q.correctRate}%;">${q.correctRate >= 10 ? `對 ${q.correctRate}%` : ""}</div>` : ""}
            ${q.wrongRate > 0 ? `<div class="stacked-bar-wrong" style="width:${q.wrongRate}%;">${q.wrongRate >= 10 ? `錯 ${q.wrongRate}%` : ""}</div>` : ""}
          </div>
          ${innerHtml}
        </article>
      `;
    })
    .join("");

  els.anDetailCards.querySelectorAll(".btn-lec-jump-review").forEach((btn) => {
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

// =========================================================
// TAB 3: 測驗後成績總表
// =========================================================
function formatRankCellHtml(rank) {
  if (rank === null || rank === undefined) return `<span style="color:var(--text-muted);">--</span>`;
  if (rank === 1) return `<span class="badge badge-warning" style="background:#fef3c7; color:#b45309; border-color:#fcd34d;">🥇 第 1 名</span>`;
  if (rank === 2) return `<span class="badge badge-neutral" style="background:#f1f5f9; color:#334155;">🥈 第 2 名</span>`;
  if (rank === 3) return `<span class="badge badge-warning" style="background:#ffedd5; color:#9a3412; border-color:#fdba74;">🥉 第 3 名</span>`;
  return `<strong>#${rank}</strong>`;
}

function buildLecturerRankedGrades() {
  const roster = state.exam?.roster || [];
  const raw = roster.map((student, rosterIndex) => {
    const sub = state.submissions[student.id];
    const grade = state.grades[student.id];
    const isSubmitted = sub?.status === "submitted";
    const assignedIds = isSubmitted ? getAssignedQuestionIdsForStudent(student.id) : null;
    const finalGrade = isSubmitted
      ? grade ||
        (state.answerKey && Object.keys(state.answerKey.items || {}).length > 0
          ? gradeFullSubmission(sub, state.answerKey, {}, assignedIds)
          : null)
      : null;

    return {
      student,
      studentId: student.id,
      sub,
      isSubmitted,
      finalGrade,
      hasScore: Boolean(finalGrade),
      totalScore: finalGrade ? Number(finalGrade.totalScore || 0) : null,
      rosterIndex
    };
  });
  return sortAndRankGradeEntries(raw, els.grSortSelect?.value || "score_desc");
}

function renderGradesTab() {
  const roster = state.exam?.roster || [];
  const submittedScores = [];
  const ranked = buildLecturerRankedGrades();

  const rowsHtml = ranked
    .map(({ student, sub, isSubmitted, finalGrade, rank }) => {
      if (finalGrade) submittedScores.push(Number(finalGrade.totalScore || 0));

      return `
        <tr>
          <td>${formatRankCellHtml(rank)}</td>
          <td><strong>${escapeHtml(student.id)}</strong></td>
          <td>${escapeHtml(student.name)}</td>
          <td>${finalGrade ? `${finalGrade.mcqScore} / ${finalGrade.mcqMax}（對 ${finalGrade.mcqCorrectCount}/${finalGrade.mcqTotalCount}）` : "--"}</td>
          <td>${finalGrade ? `${finalGrade.essayScore} / ${finalGrade.essayMax}` : "--"}</td>
          <td>${
            finalGrade
              ? `<strong style="font-size:1.05rem; color:${finalGrade.totalScore >= 60 ? "var(--success)" : "var(--danger)"};">${finalGrade.totalScore}</strong>`
              : isSubmitted
                ? `<span class="badge badge-warning">計分中</span>`
                : `<span style="color:var(--text-muted);">未交卷</span>`
          }</td>
          <td>${sub?.submittedAt ? formatDateTime(sub.submittedAt) : "--"}</td>
        </tr>
      `;
    })
    .join("");

  els.grTableBody.innerHTML =
    rowsHtml || `<tr><td colspan="7" style="text-align:center; color:var(--text-muted);">尚無學員名單</td></tr>`;

  els.grStatCount.textContent = `${submittedScores.length} / ${roster.length}`;
  if (submittedScores.length > 0) {
    const avg = submittedScores.reduce((a, b) => a + b, 0) / submittedScores.length;
    els.grStatAvg.textContent = avg.toFixed(1);
    els.grStatMinmax.textContent = `${Math.max(...submittedScores)} / ${Math.min(...submittedScores)}`;
    els.grStatPass.textContent = String(submittedScores.filter((s) => s >= 60).length);
  } else {
    els.grStatAvg.textContent = "--";
    els.grStatMinmax.textContent = "--";
    els.grStatPass.textContent = "0";
  }
}

function exportExcelRows(rows, sheetName, filePrefix) {
  if (!rows || rows.length === 0) {
    alert("尚無資料可匯出。");
    return;
  }
  const safeName = `${filePrefix.replace(/[\\/:*?"<>|]/g, "_")}_${new Date().toISOString().slice(0, 10)}`;
  if (window.XLSX) {
    const wb = window.XLSX.utils.book_new();
    const ws = window.XLSX.utils.json_to_sheet(rows);
    window.XLSX.utils.book_append_sheet(wb, ws, sheetName);
    window.XLSX.writeFile(wb, `${safeName}.xlsx`);
    showToast(`📥 已匯出 ${sheetName} Excel！`);
  }
}

els.grSortSelect?.addEventListener("change", renderGradesTab);

els.btnGrExport?.addEventListener("click", () => {
  const ranked = buildLecturerRankedGrades();
  const rows = ranked.map(({ student, sub, finalGrade, rank }) => {
    return {
      排名: rank ?? "",
      員編或學號: student.id,
      姓名: student.name,
      交卷狀態: sub?.status === "submitted" ? "已交卷" : sub ? "作答中" : "未到考",
      選擇題得分: finalGrade ? finalGrade.mcqScore : "",
      問答題得分: finalGrade ? finalGrade.essayScore : "",
      總分: finalGrade ? finalGrade.totalScore : "",
      交卷時間: sub?.submittedAt ? formatDateTime(sub.submittedAt) : ""
    };
  });
  exportExcelRows(rows, "測驗成績總表", `${state.exam?.title || "教案測驗"}_成績`);
});

els.btnAnExport?.addEventListener("click", () => {
  const stats = getAnalyticsData(Boolean(els.optAnIncludeLive?.checked));
  const rows = stats.questions.map((q) => ({
    題號: q.index,
    題型: q.type === "mcq" ? "選擇題" : "問答題",
    題幹: q.stem,
    作答人數: q.assignedCount,
    答對率: `${q.correctRate}%`,
    答錯率: `${q.wrongRate}%`
  }));
  exportExcelRows(rows, "逐題對錯率統計", `${state.exam?.title || "教案測驗"}_逐題統計`);
});

// =========================================================
// TAB 4: 測驗後同步解答與臨床影像即時畫筆標註
// =========================================================
function isLiveBroadcastActive() {
  return Boolean(state.reviewUI.active && state.exam?.status === "ended");
}

function getReviewPoolQuestions() {
  const keyItems = state.answerKey?.items || {};
  return (state.paperQuestions || []).map((pq) => {
    const sec = keyItems[pq.id] || {};
    return {
      ...pq,
      correctKey: sec.correctKey || "",
      keywords: Array.isArray(sec.keywords) ? sec.keywords : [],
      referenceAnswer: sec.referenceAnswer || "",
      explanation: sec.explanation || ""
    };
  });
}

async function pushLiveReviewToCloud() {
  const pool = getReviewPoolQuestions();
  const analytics = getAnalyticsData(false);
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

async function pushAnnotationsToCloud() {
  if (state.exam?.status !== "ended") return;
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

async function hydrateMediaId(mediaId) {
  if (!mediaId || state.mediaCache[mediaId] || state.mediaFetching.has(mediaId)) return;
  state.mediaFetching.add(mediaId);
  try {
    const snap = await getDoc(doc(state.db, COLLECTIONS.EXAM_MEDIA, mediaId));
    if (snap.exists() && snap.data()?.dataUrl) {
      state.mediaCache[mediaId] = snap.data().dataUrl;
      renderLiveReviewStage();
    }
  } catch (err) {
    console.warn(`載入影像 ${mediaId} 失敗：`, err);
  } finally {
    state.mediaFetching.delete(mediaId);
  }
}

function redrawAllVisibleAnnotationCanvases() {
  els.reviewStageContainer?.querySelectorAll("canvas.annotation-overlay[data-anno-key]").forEach((canvas) => {
    if (canvas.dataset.isDrawing === "1") return;
    const key = canvas.dataset.annoKey;
    renderStrokesToCanvas(canvas, state.annotationsByMedia[key] || []);
  });
  if (
    state.lightboxMediaKey &&
    els.lightboxAnnoCanvas &&
    els.lightboxAnnoCanvas.dataset.isDrawing !== "1" &&
    els.modalLightbox &&
    !els.modalLightbox.classList.contains("hidden")
  ) {
    renderStrokesToCanvas(els.lightboxAnnoCanvas, state.annotationsByMedia[state.lightboxMediaKey] || []);
  }
}

function clearStageAnnotators() {
  state.stageAnnotatorCleanups.forEach((fn) => {
    try { fn(); } catch { /* ignore */ }
  });
  state.stageAnnotatorCleanups = [];
}

function renderLiveReviewStage() {
  if (!els.reviewStageContainer) return;
  clearStageAnnotators();

  const pool = getReviewPoolQuestions();
  const total = pool.length;
  const isEnded = state.exam?.status === "ended";
  const isLive = isLiveBroadcastActive();

  els.reviewNotEndedAlert?.classList.toggle("hidden", isEnded);
  els.btnStartLiveReview.disabled = !isEnded;
  els.btnStartLiveReview.classList.toggle("hidden", isLive);
  els.btnStopLiveReview.classList.toggle("hidden", !isLive);
  els.liveReviewPill?.classList.toggle("hidden", !isLive);

  els.reviewStatusBadge.textContent = isLive
    ? state.reviewUI.mode === "all"
      ? "📡 同步解答廣播中（開放全卷）"
      : `📡 同步解答廣播中（考生畫面顯示第 ${state.reviewUI.currentIndex + 1} 題）`
    : isEnded
      ? "已就緒（尚未開啟同步）"
      : "測驗進行中（預覽模式）";
  els.reviewStatusBadge.className = `badge ${isLive ? "badge-live" : "badge-neutral"}`;

  if (els.reviewModeSelect) els.reviewModeSelect.value = state.reviewUI.mode;
  if (els.optReviewReveal) els.optReviewReveal.checked = state.reviewUI.revealAnswer;
  if (els.optReviewStats) els.optReviewStats.checked = state.reviewUI.showStats;

  if (total === 0) {
    els.reviewQStrip.innerHTML = "";
    els.reviewStageContainer.innerHTML = `<div class="card center-card"><p class="card-subtitle">尚無已發布的考卷題目。</p></div>`;
    return;
  }

  if (state.reviewUI.currentIndex >= total) state.reviewUI.currentIndex = total - 1;
  if (state.reviewUI.currentIndex < 0) state.reviewUI.currentIndex = 0;

  const analytics = getAnalyticsData(false);
  const statsMap = {};
  (analytics.questions || []).forEach((s) => { statsMap[s.id] = s; });

  els.reviewQStrip.innerHTML = pool
    .map((q, idx) => {
      const st = statsMap[q.id];
      const highError = st && st.assignedCount > 0 && st.wrongRate >= 50;
      const active = idx === state.reviewUI.currentIndex;
      return `<button type="button" class="review-q-pill ${active ? "active" : ""} ${highError ? "high-error" : ""}" data-ridx="${idx}">Q${idx + 1}${highError ? " ⚠️" : ""}</button>`;
    })
    .join("");

  els.reviewQStrip.querySelectorAll(".review-q-pill").forEach((btn) => {
    btn.addEventListener("click", async () => {
      state.reviewUI.currentIndex = Number(btn.dataset.ridx);
      renderLiveReviewStage();
      if (isLiveBroadcastActive()) await pushLiveReviewToCloud();
    });
  });

  els.btnReviewPrev.disabled = state.reviewUI.currentIndex <= 0;
  els.btnReviewNext.disabled = state.reviewUI.currentIndex >= total - 1;
  els.btnReviewToggleReveal.textContent = state.reviewUI.revealAnswer
    ? "🙈 暫時隱藏答案與詳解"
    : "✅ 公佈本題答案與詳解（同步考生畫面）";

  const q = pool[state.reviewUI.currentIndex];
  const st = statsMap[q.id];
  const isMcq = q.type === "mcq";
  const reveal = state.reviewUI.revealAnswer;

  // 臨床影像＋即時畫筆標註區塊
  const imagesHtml = (q.images || [])
    .map((img, mIdx) => {
      const mid = img.mediaId || img.id;
      const src = state.mediaCache[mid] || "";
      if (!src && mid) hydrateMediaId(mid);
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
            <button type="button" class="anno-btn btn-open-anno-lightbox" data-mid="${escapeHtml(mid)}" data-anno-key="${escapeHtml(annoKey)}" data-tag="${escapeHtml(img.tag || "臨床影像")}" data-label="${escapeHtml(img.label || "")}">
              🔍 全螢幕放大標註
            </button>
          </div>
          <div style="background:#0f172a; text-align:center; padding:8px;">
            ${
              src
                ? `<div class="annotatable-img-stage">
                     <img src="${src}" class="stage-anno-img" data-anno-key="${escapeHtml(annoKey)}" alt="${escapeHtml(img.tag || "臨床影像")}" />
                     <canvas class="annotation-overlay ${state.brush.enabled ? "drawing-enabled" : ""}" data-anno-key="${escapeHtml(annoKey)}"></canvas>
                   </div>`
                : `<div style="color:#94a3b8; padding:32px;">⏳ 載入臨床影像中...</div>`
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
    (st?.optionBreakdown || []).forEach((o) => { optStatMap[String(o.key).toUpperCase()] = o; });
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
                ${st && st.assignedCount > 0 && oStat ? `<div class="opt-bar-track" style="width:100%; height:8px;"><div class="opt-bar-fill ${isCorrect ? "is-correct" : ""}" style="width:${oStat.pct}%;"></div></div>` : ""}
              </div>
            `;
          })
          .join("")}
      </div>
    `;
  } else {
    const kws = (q.keywords || []).map((k) => `<span class="kw-tag kw-hit">${escapeHtml(k)}</span>`).join("");
    bodyHtml = reveal
      ? `
        ${q.referenceAnswer ? `<div class="wrong-answer-box wrong-choice-good"><strong>✓ 標準參考答案：</strong><div style="white-space:pre-wrap; margin-top:4px;">${escapeHtml(q.referenceAnswer)}</div></div>` : ""}
        <div style="margin-top:8px;"><small style="font-weight:700; color:var(--text-muted);">評分關鍵字：</small><div style="margin-top:4px;">${kws || "（未設定關鍵字）"}</div></div>
      `
      : `<div class="alert alert-warning">答案與關鍵字目前已設定為「暫時隱藏」</div>`;
  }

  els.reviewStageContainer.innerHTML = `
    <article class="question-card" style="border-width:2px; border-color:${isLive ? "var(--accent)" : "var(--border)"};">
      <div class="question-meta">
        <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
          <span class="question-num" style="font-size:1.15rem;">第 ${state.reviewUI.currentIndex + 1} / ${total} 題</span>
          <span class="badge ${isMcq ? "badge-info" : "badge-warning"}">${isMcq ? "選擇題" : "問答題"} ${q.points} 分</span>
          ${st && st.assignedCount > 0 ? `<span class="badge ${st.correctRate >= 60 ? "badge-success" : "badge-danger"}">全班答對率 ${st.correctRate}%（對 ${st.correctCount}/${st.assignedCount} 人）</span>` : ""}
        </div>
        <span class="badge ${isLive ? "badge-live" : "badge-neutral"}">
          ${isLive ? "📡 考生畫面即時同步中（畫筆筆跡同步推播）" : "本機預覽模式"}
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
              <div class="explanation-box-title">💡 解答內容與臨床解析</div>
              <div class="explanation-box-body">${escapeHtml(q.explanation || "（本題無額外文字詳解，請配合上方影像畫筆口頭講解）")}</div>
            </div>
          `
          : ""
      }
    </article>
  `;

  // 綁定所有畫筆工具列與互動式 Canvas
  bindStageAnnotationEvents();
}

function bindStageAnnotationEvents() {
  const container = els.reviewStageContainer;
  if (!container) return;

  const syncToolButtonsUI = () => {
    container.querySelectorAll(".stage-toggle-draw").forEach((b) => {
      b.classList.toggle("active", state.brush.enabled);
      b.textContent = state.brush.enabled ? "✏️ 畫筆標註：開" : "✏️ 畫筆標註：關";
    });
    container.querySelectorAll(".stage-tool-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.tool === state.brush.tool);
    });
    container.querySelectorAll(".stage-color-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.color === state.brush.color);
    });
    container.querySelectorAll(".stage-width-btn").forEach((b) => {
      b.classList.toggle("active", Number(b.dataset.width) === state.brush.width);
    });
    container.querySelectorAll("canvas.annotation-overlay").forEach((c) => {
      c.classList.toggle("drawing-enabled", state.brush.enabled);
    });
  };

  container.querySelectorAll(".stage-toggle-draw").forEach((b) => {
    b.addEventListener("click", () => {
      state.brush.enabled = !state.brush.enabled;
      syncToolButtonsUI();
    });
  });
  container.querySelectorAll(".stage-tool-btn").forEach((b) => {
    b.addEventListener("click", () => {
      state.brush.tool = b.dataset.tool;
      state.brush.enabled = true;
      syncToolButtonsUI();
    });
  });
  container.querySelectorAll(".stage-color-btn").forEach((b) => {
    b.addEventListener("click", () => {
      state.brush.color = b.dataset.color;
      state.brush.enabled = true;
      syncToolButtonsUI();
    });
  });
  container.querySelectorAll(".stage-width-btn").forEach((b) => {
    b.addEventListener("click", () => {
      state.brush.width = Number(b.dataset.width);
      syncToolButtonsUI();
    });
  });

  container.querySelectorAll(".stage-undo-btn").forEach((b) => {
    b.addEventListener("click", async () => {
      const key = b.dataset.annoKey;
      const list = [...(state.annotationsByMedia[key] || [])];
      if (list.length === 0) return;
      list.pop();
      state.annotationsByMedia[key] = list;
      redrawAllVisibleAnnotationCanvases();
      await pushAnnotationsToCloud();
    });
  });

  container.querySelectorAll(".stage-clear-btn").forEach((b) => {
    b.addEventListener("click", async () => {
      const key = b.dataset.annoKey;
      state.annotationsByMedia[key] = [];
      redrawAllVisibleAnnotationCanvases();
      await pushAnnotationsToCloud();
      showToast("已清除此張影像的所有畫筆標註（考生端已同步清除）", "info");
    });
  });

  container.querySelectorAll(".btn-open-anno-lightbox").forEach((b) => {
    b.addEventListener("click", () => {
      const mid = b.dataset.mid;
      const src = state.mediaCache[mid];
      if (!src) return;
      openAnnotatableLightbox(src, b.dataset.annoKey, b.dataset.tag, b.dataset.label);
    });
  });

  // 綁定每張影像上的互動式畫筆 Canvas
  container.querySelectorAll("canvas.annotation-overlay[data-anno-key]").forEach((canvas) => {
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
}

// =========================================================
// 全螢幕放大＋畫筆標註 Lightbox
// =========================================================
function openAnnotatableLightbox(src, annoKey, tag, label) {
  state.lightboxMediaKey = annoKey;
  els.lightboxImg.src = src;
  els.lightboxTag.textContent = tag || "臨床影像";
  els.lightboxTitle.textContent = label || "全螢幕放大與畫筆標註（考生即時同步）";
  setLightboxZoom(1);
  els.modalLightbox.classList.remove("hidden");

  if (state.lightboxAnnotatorCleanup) {
    state.lightboxAnnotatorCleanup();
    state.lightboxAnnotatorCleanup = null;
  }

  const syncLbCanvas = () => {
    renderStrokesToCanvas(els.lightboxAnnoCanvas, state.annotationsByMedia[annoKey] || []);
  };
  if (els.lightboxImg.complete) setTimeout(syncLbCanvas, 40);
  else els.lightboxImg.addEventListener("load", syncLbCanvas, { once: true });

  state.lightboxAnnotatorCleanup = attachInteractiveAnnotator(els.lightboxAnnoCanvas, {
    getStrokes: () => state.annotationsByMedia[annoKey] || [],
    getBrush: () => state.brush,
    onChange: (nextStrokes) => {
      state.annotationsByMedia[annoKey] = sanitizeStrokeList(nextStrokes);
      redrawAllVisibleAnnotationCanvases();
      pushAnnotationsToCloud();
    }
  });
}

function setLightboxZoom(z) {
  const factor = Number(z) || 1;
  if (factor <= 1) {
    els.lightboxImg.style.width = "92vw";
    els.lightboxImg.style.maxWidth = "1100px";
  } else {
    els.lightboxImg.style.maxWidth = "none";
    els.lightboxImg.style.width = `${Math.round(factor * 92)}vw`;
  }
  document.querySelectorAll(".btn-zoom-level").forEach((b) => {
    const active = Number(b.dataset.zoom) === factor;
    b.classList.toggle("btn-primary", active);
    b.classList.toggle("btn-secondary", !active);
  });
  setTimeout(redrawAllVisibleAnnotationCanvases, 180);
}

function initLightboxControls() {
  els.btnCloseLightbox?.addEventListener("click", () => {
    els.modalLightbox.classList.add("hidden");
    state.lightboxMediaKey = "";
    redrawAllVisibleAnnotationCanvases();
  });
  document.querySelectorAll(".btn-zoom-level").forEach((b) => {
    b.addEventListener("click", () => setLightboxZoom(Number(b.dataset.zoom)));
  });

  const syncLbBrushUI = () => {
    els.lbToggleDraw.classList.toggle("active", state.brush.enabled);
    els.lbToggleDraw.textContent = state.brush.enabled ? "✏️ 畫筆標註：開" : "✏️ 畫筆標註：關";
    els.lightboxAnnoCanvas.classList.toggle("drawing-enabled", state.brush.enabled);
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
    redrawAllVisibleAnnotationCanvases();
    await pushAnnotationsToCloud();
  });
  els.lbClearBtn?.addEventListener("click", async () => {
    const key = state.lightboxMediaKey;
    if (!key) return;
    state.annotationsByMedia[key] = [];
    redrawAllVisibleAnnotationCanvases();
    await pushAnnotationsToCloud();
  });

  window.addEventListener("resize", () => redrawAllVisibleAnnotationCanvases());
}

// =========================================================
// 控制事件與雲端即時監聽
// =========================================================
function initReviewControls() {
  els.btnStartLiveReview?.addEventListener("click", async () => {
    if (state.exam?.status !== "ended") {
      alert("目前測驗尚未結束，請待管理老師按下「結束考試」後，即可開啟測驗後同步解答！");
      return;
    }
    try {
      state.reviewUI.active = true;
      state.reviewUI.mode = els.reviewModeSelect?.value || "single";
      state.reviewUI.revealAnswer = els.optReviewReveal ? els.optReviewReveal.checked : true;
      state.reviewUI.showStats = els.optReviewStats ? els.optReviewStats.checked : true;
      await pushLiveReviewToCloud();
      await pushAnnotationsToCloud();
      renderLiveReviewStage();
      showToast("📡 已開啟「測驗後同步解答」！您切換題目或在影像上畫筆標註，全體考生畫面將即時同步顯示。");
    } catch (err) {
      showToast(`開啟同步解答失敗：${err.message}`, "danger");
    }
  });

  els.btnStopLiveReview?.addEventListener("click", async () => {
    try {
      state.reviewUI.active = false;
      await pushLiveReviewToCloud();
      await pushAnnotationsToCloud();
      renderLiveReviewStage();
      showToast("🔴 已關閉同步解答廣播。", "warning");
    } catch (err) {
      showToast(`關閉失敗：${err.message}`, "danger");
    }
  });

  els.reviewModeSelect?.addEventListener("change", async () => {
    state.reviewUI.mode = els.reviewModeSelect.value;
    renderLiveReviewStage();
    if (isLiveBroadcastActive()) await pushLiveReviewToCloud();
  });

  els.optReviewReveal?.addEventListener("change", async () => {
    state.reviewUI.revealAnswer = els.optReviewReveal.checked;
    renderLiveReviewStage();
    if (isLiveBroadcastActive()) await pushLiveReviewToCloud();
  });

  els.optReviewStats?.addEventListener("change", async () => {
    state.reviewUI.showStats = els.optReviewStats.checked;
    renderLiveReviewStage();
    if (isLiveBroadcastActive()) await pushLiveReviewToCloud();
  });

  els.btnReviewPrev?.addEventListener("click", async () => {
    if (state.reviewUI.currentIndex > 0) {
      state.reviewUI.currentIndex -= 1;
      renderLiveReviewStage();
      if (isLiveBroadcastActive()) await pushLiveReviewToCloud();
    }
  });

  els.btnReviewNext?.addEventListener("click", async () => {
    const pool = getReviewPoolQuestions();
    if (state.reviewUI.currentIndex < pool.length - 1) {
      state.reviewUI.currentIndex += 1;
      renderLiveReviewStage();
      if (isLiveBroadcastActive()) await pushLiveReviewToCloud();
    }
  });

  els.btnReviewToggleReveal?.addEventListener("click", async () => {
    state.reviewUI.revealAnswer = !state.reviewUI.revealAnswer;
    if (els.optReviewReveal) els.optReviewReveal.checked = state.reviewUI.revealAnswer;
    renderLiveReviewStage();
    if (isLiveBroadcastActive()) await pushLiveReviewToCloud();
  });

  els.optAnIncludeLive?.addEventListener("change", renderAnalyticsTab);
  els.anSortSelect?.addEventListener("change", renderAnalyticsTab);
}

function startLecturerListeners() {
  state.unsubscribes.forEach((u) => {
    try { u(); } catch { /* ignore */ }
  });
  state.unsubscribes = [];

  const handlePermissionLost = (err) => {
    if (err?.code === "permission-denied") {
      els.authErrorMessage.textContent = "🔒 此出題老師專屬連結已失效或已被管理老師作廢重新產生，請向管理老師索取最新連結。";
      showView("authError");
    }
  };

  state.unsubscribes.push(
    onSnapshot(doc(state.db, ...COLLECTIONS.EXAM_DOC), (snap) => {
      state.exam = snap.exists() ? snap.data() : null;
      applyHeaderBranding(state.exam);
      updateTimer();
      renderRealtimeScoresTab();
      renderAnalyticsTab();
      renderGradesTab();
      renderLiveReviewStage();
    }, handlePermissionLost)
  );

  state.unsubscribes.push(
    onSnapshot(doc(state.db, ...COLLECTIONS.PUBLIC_PAPER_DOC), (snap) => {
      state.paperQuestions = snap.exists() && Array.isArray(snap.data().questions) ? snap.data().questions : [];
      renderRealtimeScoresTab();
      renderAnalyticsTab();
      renderLiveReviewStage();
    }, handlePermissionLost)
  );

  state.unsubscribes.push(
    onSnapshot(doc(state.db, ...COLLECTIONS.SECRET_KEY_DOC), (snap) => {
      state.answerKey = snap.exists() ? snap.data() : { items: {} };
      renderRealtimeScoresTab();
      renderAnalyticsTab();
      renderGradesTab();
      renderLiveReviewStage();
    }, handlePermissionLost)
  );

  state.unsubscribes.push(
    onSnapshot(collection(state.db, COLLECTIONS.SUBMISSIONS), (snap) => {
      const next = {};
      snap.forEach((d) => { next[d.id] = d.data(); });
      state.submissions = next;
      renderRealtimeScoresTab();
      renderAnalyticsTab();
      renderGradesTab();
    }, handlePermissionLost)
  );

  state.unsubscribes.push(
    onSnapshot(collection(state.db, COLLECTIONS.GRADES), (snap) => {
      const next = {};
      snap.forEach((d) => { next[d.id] = d.data(); });
      state.grades = next;
      renderRealtimeScoresTab();
      renderAnalyticsTab();
      renderGradesTab();
    }, handlePermissionLost)
  );

  state.unsubscribes.push(
    onSnapshot(doc(state.db, ...COLLECTIONS.LIVE_REVIEW_DOC), (snap) => {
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
      renderLiveReviewStage();
    })
  );

  state.unsubscribes.push(
    onSnapshot(doc(state.db, ...COLLECTIONS.LIVE_ANNOTATIONS_DOC), (snap) => {
      state.annotationsByMedia = snap.exists() && snap.data()?.byMedia ? snap.data().byMedia : {};
      redrawAllVisibleAnnotationCanvases();
    })
  );
}

async function authenticateLecturerWithToken(token) {
  const cleanToken = String(token || "").trim();
  if (cleanToken.length < 16) {
    els.authErrorMessage.textContent = "請透過管理老師提供的完整「出題老師專屬連結」進入本系統（缺少有效通行碼）。";
    showView("authError");
    return;
  }

  els.loadingStatus.textContent = "正在驗證出題老師通行權限...";
  showView("loading");

  try {
    await setDoc(doc(state.db, COLLECTIONS.LECTURER_AUTH, state.uid), {
      token: cleanToken,
      updatedAt: serverTimestamp()
    });
    state.token = cleanToken;
    showView("dashboard");
    startLecturerListeners();
  } catch (err) {
    console.warn("出題老師通行碼驗證失敗：", err);
    els.authErrorMessage.textContent =
      "🔒 此出題老師專屬連結已失效、尚未啟用或通行碼錯誤。請向管理老師索取最新的出題老師專屬連結。";
    showView("authError");
  }
}

els.manualTokenForm?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const tok = els.manualTokenInput.value.trim();
  if (tok && state.uid) {
    await authenticateLecturerWithToken(tok);
  }
});

function bootstrap() {
  initLightboxControls();
  initReviewControls();

  if (!isFirebaseConfigured()) {
    els.loadingStatus.textContent = "尚未完成 Firebase 連線設定。";
    return;
  }

  const { auth, db } = getFirebaseServices();
  state.auth = auth;
  state.db = db;

  const urlToken = new URLSearchParams(window.location.search).get("token") || "";
  if (urlToken && els.manualTokenInput) {
    els.manualTokenInput.value = urlToken;
  }

  onAuthStateChanged(auth, async (user) => {
    if (!user) {
      els.loadingStatus.textContent = "正在建立匿名安全通道...";
      try {
        await signInAnonymously(auth);
      } catch (err) {
        els.authErrorMessage.textContent = `連線失敗：${err.message}`;
        showView("authError");
      }
      return;
    }

    if (state.uid === user.uid) return;
    state.uid = user.uid;
    await authenticateLecturerWithToken(urlToken);
  });
}

bootstrap();
