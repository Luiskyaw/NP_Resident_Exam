/**
 * 考試核心邏輯（純函數，供前端與單元測試共用）
 * - 選擇題自動批改
 * - 問答題關鍵字比例計分（支援同義詞 "/"、不分大小寫、全半形正規化）
 * - 依學號固定種子的隨機洗牌（確保每人順序不同，且重新整理頁面不跳題）
 * - 測驗後同步解答系統 Payload 組裝（嚴格控管未公開前絕不外洩答案）
 */

/**
 * 將文字做比對前正規化：
 * - 全形英數轉半形
 * - 轉小寫
 * - 移除空白與常見標點符號，避免「高血壓」因空白或標點無法命中
 */
export function normalizeForMatch(text) {
  if (typeof text !== "string") return "";
  return text
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, " ")
    .toLowerCase()
    .replace(/[\s\-_,.;:!?，。、；：！？（）()「」『』【】\[\]"'／]/g, "");
}

/**
 * 解析關鍵字項目（支援同義詞用 "/" 或 "|" 分隔，例如 "高血壓/血壓升高/HTN"）
 */
export function parseKeywordGroup(rawKeyword) {
  if (typeof rawKeyword !== "string") return [];
  return rawKeyword
    .split(/[\/|｜]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * 依設定做分數進位
 * @param {number} value
 * @param {"round1"|"round0"|"round2"|"exact"} mode
 */
export function roundScore(value, mode = "round1") {
  if (!Number.isFinite(value)) return 0;
  switch (mode) {
    case "round0":
      return Math.round(value);
    case "round2":
      return Math.round(value * 100) / 100;
    case "exact":
      return value;
    case "round1":
    default:
      return Math.round(value * 10) / 10;
  }
}

/**
 * 批改單一問答題（依命中關鍵字比例計分）
 * @param {string} studentAnswer 學生作答文字
 * @param {string[]} keywords 老師提供的關鍵字清單（每項可用 "/" 寫同義詞）
 * @param {number} maxPoints 該題滿分（預設 6）
 * @param {"round1"|"round0"|"round2"|"exact"} roundingMode 進位方式
 */
export function gradeEssayQuestion(studentAnswer, keywords = [], maxPoints = 6, roundingMode = "round1") {
  const cleanKeywords = (Array.isArray(keywords) ? keywords : [])
    .map((k) => String(k || "").trim())
    .filter(Boolean);

  const normalizedAnswer = normalizeForMatch(studentAnswer || "");
  const matched = [];
  const missed = [];

  for (const kw of cleanKeywords) {
    const synonyms = parseKeywordGroup(kw);
    const isHit = synonyms.some((syn) => {
      const normSyn = normalizeForMatch(syn);
      return normSyn.length > 0 && normalizedAnswer.includes(normSyn);
    });
    if (isHit) {
      matched.push(kw);
    } else {
      missed.push(kw);
    }
  }

  const totalKeywords = cleanKeywords.length;
  let autoScore = 0;
  if (totalKeywords > 0 && normalizedAnswer.length > 0) {
    autoScore = roundScore((matched.length / totalKeywords) * Number(maxPoints || 0), roundingMode);
  }

  return {
    autoScore,
    maxPoints: Number(maxPoints || 0),
    matchedKeywords: matched,
    missedKeywords: missed,
    hitCount: matched.length,
    totalKeywords
  };
}

/**
 * 批改單一選擇題
 */
export function gradeMcqQuestion(studentChoice, correctKey, maxPoints = 4) {
  const chosen = String(studentChoice || "").trim().toUpperCase();
  const correct = String(correctKey || "").trim().toUpperCase();
  const isCorrect = Boolean(chosen) && chosen === correct;
  return {
    chosen,
    correct,
    isCorrect,
    autoScore: isCorrect ? Number(maxPoints || 0) : 0,
    maxPoints: Number(maxPoints || 0)
  };
}

/**
 * 批改整份考卷（支援保留老師人工覆核分數 manualOverrides，並支援每位學生隨機抽題子集合）
 */
export function gradeFullSubmission(submission, answerKey, manualOverrides = {}, assignedQuestionIds = null) {
  const answers = submission?.answers || {};
  const items = answerKey?.items || {};
  const assignedSet =
    assignedQuestionIds && (assignedQuestionIds instanceof Set ? assignedQuestionIds.size > 0 : assignedQuestionIds.length > 0)
      ? new Set(assignedQuestionIds)
      : null;

  let mcqScore = 0;
  let mcqMax = 0;
  let mcqCorrectCount = 0;
  let mcqTotalCount = 0;

  let essayAutoScore = 0;
  let essayFinalScore = 0;
  let essayMax = 0;

  const breakdown = {};

  for (const [qId, spec] of Object.entries(items)) {
    if (assignedSet && !assignedSet.has(qId)) continue;
    const pts = Number(spec.points || 0);
    if (spec.type === "mcq") {
      mcqTotalCount += 1;
      mcqMax += pts;
      const res = gradeMcqQuestion(answers[qId], spec.correctKey, pts);
      const hasManual =
        manualOverrides &&
        Object.prototype.hasOwnProperty.call(manualOverrides, qId) &&
        manualOverrides[qId] !== null &&
        manualOverrides[qId] !== "" &&
        Number.isFinite(Number(manualOverrides[qId]));
      const finalScore = hasManual ? Number(manualOverrides[qId]) : res.autoScore;
      if (res.isCorrect) mcqCorrectCount += 1;
      mcqScore += finalScore;
      breakdown[qId] = {
        type: "mcq",
        ...res,
        manualScore: hasManual ? finalScore : null,
        finalScore
      };
    } else if (spec.type === "essay") {
      essayMax += pts;
      const res = gradeEssayQuestion(
        answers[qId] || "",
        spec.keywords || [],
        pts,
        spec.rounding || "round1"
      );
      const hasManual =
        manualOverrides &&
        Object.prototype.hasOwnProperty.call(manualOverrides, qId) &&
        manualOverrides[qId] !== null &&
        manualOverrides[qId] !== "" &&
        Number.isFinite(Number(manualOverrides[qId]));
      const finalScore = hasManual ? Number(manualOverrides[qId]) : res.autoScore;
      essayAutoScore += res.autoScore;
      essayFinalScore += finalScore;
      breakdown[qId] = {
        type: "essay",
        studentAnswer: answers[qId] || "",
        ...res,
        manualScore: hasManual ? finalScore : null,
        finalScore
      };
    }
  }

  mcqScore = roundScore(mcqScore, "round2");
  essayAutoScore = roundScore(essayAutoScore, "round2");
  essayFinalScore = roundScore(essayFinalScore, "round2");
  const totalScore = roundScore(mcqScore + essayFinalScore, "round2");
  const totalMax = roundScore(mcqMax + essayMax, "round2");

  return {
    mcqScore,
    mcqMax,
    mcqCorrectCount,
    mcqTotalCount,
    essayAutoScore,
    essayScore: essayFinalScore,
    essayMax,
    totalScore,
    totalMax,
    breakdown
  };
}

/**
 * 以字串產生確定性雜湊值，用於 seeded shuffle
 */
function hashString(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Mulberry32 確定性亂數產生器
 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 依種子做確定性 Fisher-Yates 洗牌（不修改原陣列）
 */
export function seededShuffle(list, seedText) {
  const arr = [...list];
  const rand = mulberry32(hashString(String(seedText || "default")));
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * 正規化臨床影像附件參考（僅保留輕量欄位，避免超過 Firestore 文件上限）
 */
export function sanitizeQuestionImagesMeta(images = []) {
  if (!Array.isArray(images)) return [];
  return images
    .filter((img) => img && (img.mediaId || img.id))
    .slice(0, 8)
    .map((img) => ({
      mediaId: String(img.mediaId || img.id || "").trim(),
      label: String(img.label || "").trim().slice(0, 120),
      tag: String(img.tag || "臨床影像").trim().slice(0, 40)
    }));
}

/**
 * 依學號與開考種子，從已勾選題池中為單一學生抽出指定題數並亂序
 */
export function selectQuestionsForStudent(
  poolQuestions = [],
  studentId = "",
  seedKey = "1",
  {
    mcqDrawCount = null,
    essayDrawCount = null,
    shuffleQuestions = true,
    shuffleOptions = true
  } = {}
) {
  const list = Array.isArray(poolQuestions) ? poolQuestions : [];
  const mcqs = list.filter((q) => q.type === "mcq");
  const essays = list.filter((q) => q.type === "essay");

  const targetMcq =
    Number(mcqDrawCount) > 0 ? Math.min(Math.trunc(Number(mcqDrawCount)), mcqs.length) : mcqs.length;
  const targetEssay =
    Number(essayDrawCount) > 0 ? Math.min(Math.trunc(Number(essayDrawCount)), essays.length) : essays.length;

  const baseSeed = `${studentId}_${seedKey || "1"}`;
  const needShuffleMcq = Boolean(shuffleQuestions) || targetMcq < mcqs.length;
  const needShuffleEssay = Boolean(shuffleQuestions) || targetEssay < essays.length;

  const pickedMcqs = (needShuffleMcq ? seededShuffle(mcqs, `${baseSeed}_mcq`) : mcqs).slice(0, targetMcq);
  const pickedEssays = (needShuffleEssay ? seededShuffle(essays, `${baseSeed}_essay`) : essays).slice(0, targetEssay);

  return [...pickedMcqs, ...pickedEssays].map((q, idx) => {
    if (q.type === "mcq" && shuffleOptions && Array.isArray(q.options)) {
      return {
        ...q,
        displayNumber: idx + 1,
        displayOptions: seededShuffle(q.options, `${baseSeed}_opt_${q.id}`)
      };
    }
    return {
      ...q,
      displayNumber: idx + 1,
      displayOptions: q.options || []
    };
  });
}

/**
 * 解析老師貼上的學員名單（支援空白、逗號、Tab、破折號分隔）
 */
export function parseRosterText(rawText) {
  const lines = String(rawText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const seen = new Set();
  const result = [];

  for (const line of lines) {
    const parts = line.split(/[\t,，\-]+|\s+/).map((p) => p.trim()).filter(Boolean);
    if (parts.length < 2) continue;
    const id = parts[0].replace(/[^A-Za-z0-9_\-]/g, "");
    const name = parts.slice(1).join(" ");
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    result.push({ id, name });
  }
  return result;
}

/**
 * 產生給單一考生交卷後查看的專屬成績與錯題解答物件（絕不含未作答或全體題庫解答）
 */
export function buildStudentResultPayload(
  submission,
  gradeResult,
  assignedQuestions = [],
  answerKey = { items: {} },
  { includeWrongAnswers = true } = {}
) {
  const answers = submission?.answers || {};
  const breakdown = gradeResult?.breakdown || {};
  const keyItems = answerKey?.items || {};
  const wrongItems = [];

  if (includeWrongAnswers) {
    assignedQuestions.forEach((q, idx) => {
      const b = breakdown[q.id];
      if (!b) return;
      const spec = keyItems[q.id] || {};
      const explanation = String(spec.explanation || q.explanation || "").trim();
      const images = sanitizeQuestionImagesMeta(q.images);

      if (q.type === "mcq") {
        if (!b.isCorrect) {
          const opts = Array.isArray(q.options) ? q.options : [];
          const chosenKey = String(answers[q.id] || "").trim().toUpperCase();
          const correctKey = String(spec.correctKey || b.correct || "").trim().toUpperCase();
          const chosenOpt = opts.find((o) => String(o.key).toUpperCase() === chosenKey);
          const correctOpt = opts.find((o) => String(o.key).toUpperCase() === correctKey);

          wrongItems.push({
            qId: q.id,
            displayNumber: q.displayNumber || idx + 1,
            type: "mcq",
            stem: String(q.stem || ""),
            points: Number(q.points || b.maxPoints || 0),
            finalScore: Number(b.finalScore || 0),
            chosenKey: chosenKey || "",
            chosenText: chosenOpt ? String(chosenOpt.text || "") : "",
            correctKey,
            correctText: correctOpt ? String(correctOpt.text || "") : "",
            explanation,
            images
          });
        }
      } else if (q.type === "essay") {
        const maxPts = Number(q.points || b.maxPoints || 0);
        const finalPts = Number(b.finalScore ?? b.autoScore ?? 0);
        if (finalPts < maxPts) {
          wrongItems.push({
            qId: q.id,
            displayNumber: q.displayNumber || idx + 1,
            type: "essay",
            stem: String(q.stem || ""),
            points: maxPts,
            finalScore: finalPts,
            studentAnswer: String(answers[q.id] || ""),
            matchedKeywords: Array.isArray(b.matchedKeywords) ? b.matchedKeywords : [],
            missedKeywords: Array.isArray(b.missedKeywords) ? b.missedKeywords : [],
            referenceAnswer: String(spec.referenceAnswer || q.referenceAnswer || "").trim(),
            explanation,
            images
          });
        }
      }
    });
  }

  return {
    ownerUid: String(submission?.ownerUid || ""),
    studentId: String(submission?.studentId || ""),
    studentName: String(submission?.studentName || ""),
    mcqScore: Number(gradeResult?.mcqScore || 0),
    mcqMax: Number(gradeResult?.mcqMax || 0),
    mcqCorrectCount: Math.trunc(Number(gradeResult?.mcqCorrectCount || 0)),
    mcqTotalCount: Math.trunc(Number(gradeResult?.mcqTotalCount || 0)),
    essayScore: Number(gradeResult?.essayScore || 0),
    essayMax: Number(gradeResult?.essayMax || 0),
    totalScore: Number(gradeResult?.totalScore || 0),
    totalMax: Number(gradeResult?.totalMax || 0),
    includeWrongAnswers: Boolean(includeWrongAnswers),
    wrongItems
  };
}

/**
 * 計算每一題的全班答對率、答錯率與各選項作答分佈
 */
export function computeQuestionStatistics(
  poolQuestions = [],
  answerKey = { items: {} },
  submissions = {},
  grades = {},
  getAssignedIdsFn = null
) {
  const keyItems = answerKey?.items || {};
  const submittedEntries = Object.entries(submissions || {}).filter(([, sub]) => sub?.status === "submitted");

  const studentRecords = submittedEntries.map(([sid, sub]) => {
    const assignedIds = typeof getAssignedIdsFn === "function" ? getAssignedIdsFn(sid) : null;
    const assignedSet = Array.isArray(assignedIds) && assignedIds.length > 0 ? new Set(assignedIds) : null;
    const grade = grades?.[sid] || gradeFullSubmission(sub, answerKey, {}, assignedIds);
    return { sid, sub, assignedSet, grade };
  });

  const questionStats = (Array.isArray(poolQuestions) ? poolQuestions : []).map((q, idx) => {
    const spec = keyItems[q.id] || {};
    const maxPoints = Number(q.points ?? spec.points ?? 0);

    if (q.type === "mcq") {
      const correctKey = String(spec.correctKey || q.correctKey || "").trim().toUpperCase();
      const opts = Array.isArray(q.options) ? q.options : [];
      const optionCounts = {};
      opts.forEach((o) => {
        optionCounts[String(o.key).toUpperCase()] = 0;
      });

      let assignedCount = 0;
      let correctCount = 0;
      let wrongCount = 0;
      let unansweredCount = 0;

      for (const rec of studentRecords) {
        if (rec.assignedSet && !rec.assignedSet.has(q.id)) continue;
        assignedCount += 1;
        const chosen = String(rec.sub?.answers?.[q.id] || "").trim().toUpperCase();
        if (!chosen) {
          unansweredCount += 1;
          wrongCount += 1;
        } else {
          optionCounts[chosen] = (optionCounts[chosen] || 0) + 1;
          if (chosen === correctKey) {
            correctCount += 1;
          } else {
            wrongCount += 1;
          }
        }
      }

      const correctRate = assignedCount > 0 ? Math.round((correctCount / assignedCount) * 1000) / 10 : 0;
      const wrongRate = assignedCount > 0 ? Math.round((wrongCount / assignedCount) * 1000) / 10 : 0;

      const optionBreakdown = opts.map((o) => {
        const key = String(o.key).toUpperCase();
        const count = optionCounts[key] || 0;
        const pct = assignedCount > 0 ? Math.round((count / assignedCount) * 1000) / 10 : 0;
        return {
          key,
          text: String(o.text || ""),
          count,
          pct,
          isCorrect: key === correctKey
        };
      });

      return {
        id: q.id,
        index: idx + 1,
        type: "mcq",
        stem: String(q.stem || ""),
        points: maxPoints,
        correctKey,
        assignedCount,
        correctCount,
        wrongCount,
        unansweredCount,
        correctRate,
        wrongRate,
        optionBreakdown
      };
    }

    const keywords = Array.isArray(spec.keywords) ? spec.keywords : Array.isArray(q.keywords) ? q.keywords : [];
    const kwHitCounts = {};
    keywords.forEach((k) => {
      kwHitCounts[k] = 0;
    });

    let assignedCount = 0;
    let totalEarned = 0;
    let fullScoreCount = 0;
    let zeroCount = 0;

    for (const rec of studentRecords) {
      if (rec.assignedSet && !rec.assignedSet.has(q.id)) continue;
      assignedCount += 1;
      const b = rec.grade?.breakdown?.[q.id] || gradeEssayQuestion(rec.sub?.answers?.[q.id] || "", keywords, maxPoints, spec.rounding || "round1");
      const score = Number(b.finalScore ?? b.autoScore ?? 0);
      totalEarned += score;
      if (maxPoints > 0 && score >= maxPoints) fullScoreCount += 1;
      if (score <= 0) zeroCount += 1;
      (b.matchedKeywords || []).forEach((k) => {
        if (Object.prototype.hasOwnProperty.call(kwHitCounts, k)) {
          kwHitCounts[k] += 1;
        }
      });
    }

    const avgScore = assignedCount > 0 ? Math.round((totalEarned / assignedCount) * 100) / 100 : 0;
    const correctRate =
      assignedCount > 0 && maxPoints > 0 ? Math.round((avgScore / maxPoints) * 1000) / 10 : 0;
    const wrongRate = assignedCount > 0 ? Math.round((100 - correctRate) * 10) / 10 : 0;

    const keywordBreakdown = keywords.map((kw) => {
      const count = kwHitCounts[kw] || 0;
      const pct = assignedCount > 0 ? Math.round((count / assignedCount) * 1000) / 10 : 0;
      return { keyword: kw, count, pct };
    });

    return {
      id: q.id,
      index: idx + 1,
      type: "essay",
      stem: String(q.stem || ""),
      points: maxPoints,
      assignedCount,
      avgScore,
      fullScoreCount,
      zeroCount,
      correctCount: fullScoreCount,
      wrongCount: assignedCount - fullScoreCount,
      correctRate,
      wrongRate,
      keywordBreakdown
    };
  });

  const activeStats = questionStats.filter((s) => s.assignedCount > 0);
  const overallAvgCorrectRate =
    activeStats.length > 0
      ? Math.round((activeStats.reduce((sum, s) => sum + s.correctRate, 0) / activeStats.length) * 10) / 10
      : 0;

  let hardest = null;
  let easiest = null;
  if (activeStats.length > 0) {
    hardest = [...activeStats].sort((a, b) => b.wrongRate - a.wrongRate || a.index - b.index)[0];
    easiest = [...activeStats].sort((a, b) => b.correctRate - a.correctRate || a.index - b.index)[0];
  }

  return {
    submittedStudentCount: submittedEntries.length,
    overallAvgCorrectRate,
    hardest,
    easiest,
    questions: questionStats
  };
}

/**
 * 組裝「測驗後同步解答系統」推送至 exam_public/live_review 的資料結構
 * - 當 active == false 時清空所有題目與解答
 * - 當 mode == "single" 且 revealAnswer == false 時，僅同步題目與影像，不送出答案與詳解
 * - 當 mode == "single" 且 revealAnswer == true 時，同步該題正確答案、關鍵字、詳解（與匿名答題統計）
 * - 當 mode == "all" 時，開放全卷所有題目之答案與詳解供考生自由翻閱
 */
export function buildLiveReviewPayload({
  active = false,
  mode = "single",
  currentIndex = 0,
  revealAnswer = true,
  showStats = true,
  poolQuestions = [],
  answerKey = { items: {} },
  questionStats = []
} = {}) {
  const list = Array.isArray(poolQuestions) ? poolQuestions : [];
  const totalQuestions = list.length;

  if (!active || totalQuestions === 0) {
    return {
      active: false,
      mode: mode === "all" ? "all" : "single",
      currentIndex: 0,
      totalQuestions,
      revealAnswer: false,
      showStats: false,
      currentQuestion: null,
      allQuestions: []
    };
  }

  const clampedIndex = Math.max(0, Math.min(totalQuestions - 1, Math.trunc(Number(currentIndex) || 0)));
  const keyItems = answerKey?.items || {};
  const statsMap = {};
  (Array.isArray(questionStats) ? questionStats : []).forEach((st) => {
    if (st && st.id) statsMap[st.id] = st;
  });

  const formatSingleItem = (q, idx, shouldReveal) => {
    const spec = keyItems[q.id] || {};
    const st = statsMap[q.id] || null;
    const isMcq = q.type === "mcq";
    const correctKey = shouldReveal ? String(spec.correctKey || q.correctKey || "").trim().toUpperCase() : "";
    const keywords = shouldReveal
      ? (Array.isArray(spec.keywords) ? spec.keywords : Array.isArray(q.keywords) ? q.keywords : []).map((k) => String(k))
      : [];
    const referenceAnswer = shouldReveal
      ? String(spec.referenceAnswer || q.referenceAnswer || "").trim()
      : "";
    const explanation = shouldReveal
      ? String(spec.explanation || q.explanation || "").trim()
      : "";

    let publicStats = null;
    if (shouldReveal && showStats && st) {
      publicStats = isMcq
        ? {
            assignedCount: Number(st.assignedCount || 0),
            correctCount: Number(st.correctCount || 0),
            wrongCount: Number(st.wrongCount || 0),
            correctRate: Number(st.correctRate || 0),
            wrongRate: Number(st.wrongRate || 0),
            optionBreakdown: (st.optionBreakdown || []).map((o) => ({
              key: String(o.key || ""),
              count: Number(o.count || 0),
              pct: Number(o.pct || 0),
              isCorrect: Boolean(o.isCorrect)
            }))
          }
        : {
            assignedCount: Number(st.assignedCount || 0),
            avgScore: Number(st.avgScore || 0),
            correctRate: Number(st.correctRate || 0),
            wrongRate: Number(st.wrongRate || 0),
            keywordBreakdown: (st.keywordBreakdown || []).map((k) => ({
              keyword: String(k.keyword || ""),
              count: Number(k.count || 0),
              pct: Number(k.pct || 0)
            }))
          };
    }

    return {
      id: String(q.id || `q_${idx + 1}`),
      index: idx + 1,
      type: isMcq ? "mcq" : "essay",
      stem: String(q.stem || ""),
      points: Number(q.points ?? spec.points ?? 0),
      options: isMcq
        ? (Array.isArray(q.options) ? q.options : []).map((o) => ({
            key: String(o.key || ""),
            text: String(o.text || "")
          }))
        : [],
      images: sanitizeQuestionImagesMeta(q.images),
      revealed: Boolean(shouldReveal),
      correctKey,
      keywords,
      referenceAnswer,
      explanation,
      stats: publicStats
    };
  };

  const normalizedMode = mode === "all" ? "all" : "single";
  if (normalizedMode === "all") {
    const allQuestions = list.map((q, idx) => formatSingleItem(q, idx, true));
    return {
      active: true,
      mode: "all",
      currentIndex: clampedIndex,
      totalQuestions,
      revealAnswer: true,
      showStats: Boolean(showStats),
      currentQuestion: allQuestions[clampedIndex] || null,
      allQuestions
    };
  }

  return {
    active: true,
    mode: "single",
    currentIndex: clampedIndex,
    totalQuestions,
    revealAnswer: Boolean(revealAnswer),
    showStats: Boolean(showStats),
    currentQuestion: formatSingleItem(list[clampedIndex], clampedIndex, Boolean(revealAnswer)),
    allQuestions: []
  };
}

/**
 * 組裝「📚 歷史月份考題與成績」封存文件（供存入 /exam_archives/{archiveId}）
 * - 影像僅保留輕量 mediaId 參考（避免超過 Firestore 1MB 單文件上限，回查與匯出 PDF 時自動由 exam_media 載入原圖）
 */
export function buildMonthlyArchivePayload({
  archiveId,
  monthKey,
  exam = {},
  poolQuestions = [],
  answerKey = { items: {} },
  submissions = {},
  grades = {},
  getAssignedIdsFn = null,
  formatTimeFn = (ts) => String(ts || "")
} = {}) {
  const safeMonth = String(monthKey || new Date().toISOString().slice(0, 7)).trim().slice(0, 20);
  const safeId = String(archiveId || `arc_${safeMonth}_${Date.now()}`).replace(/[^A-Za-z0-9_\-]/g, "_").slice(0, 80);
  const keyItems = answerKey?.items || {};
  const roster = Array.isArray(exam?.roster) ? exam.roster : [];

  const archivedQuestions = (Array.isArray(poolQuestions) ? poolQuestions : []).slice(0, 500).map((q, idx) => {
    const spec = keyItems[q.id] || {};
    const isMcq = q.type === "mcq";
    return {
      id: String(q.id || `q_${idx + 1}`),
      index: idx + 1,
      type: isMcq ? "mcq" : "essay",
      stem: String(q.stem || ""),
      points: Number(q.points ?? spec.points ?? 0),
      options: isMcq
        ? (Array.isArray(q.options) ? q.options : []).map((o) => ({
            key: String(o.key || ""),
            text: String(o.text || "")
          }))
        : [],
      images: sanitizeQuestionImagesMeta(q.images),
      correctKey: isMcq ? String(spec.correctKey || q.correctKey || "").trim().toUpperCase() : "",
      keywords: !isMcq
        ? (Array.isArray(spec.keywords) ? spec.keywords : Array.isArray(q.keywords) ? q.keywords : []).map((k) => String(k))
        : [],
      referenceAnswer: !isMcq ? String(spec.referenceAnswer || q.referenceAnswer || "").trim() : "",
      explanation: String(spec.explanation || q.explanation || "").trim()
    };
  });

  const archivedGrades = roster.slice(0, 500).map((student) => {
    const sub = submissions?.[student.id] || null;
    const savedGrade = grades?.[student.id] || null;
    const assignedIds = sub && typeof getAssignedIdsFn === "function" ? getAssignedIdsFn(student.id) : null;
    const computed =
      savedGrade ||
      (sub && Object.keys(keyItems).length > 0 ? gradeFullSubmission(sub, answerKey, {}, assignedIds) : null);

    return {
      studentId: String(student.id || ""),
      studentName: String(student.name || ""),
      status: sub?.status === "submitted" ? "submitted" : sub ? "in_progress" : "absent",
      mcqScore: computed ? Number(computed.mcqScore || 0) : 0,
      mcqMax: computed ? Number(computed.mcqMax || 0) : 0,
      mcqCorrectCount: computed ? Math.trunc(Number(computed.mcqCorrectCount || 0)) : 0,
      mcqTotalCount: computed ? Math.trunc(Number(computed.mcqTotalCount || 0)) : 0,
      essayScore: computed ? Number(computed.essayScore || 0) : 0,
      essayMax: computed ? Number(computed.essayMax || 0) : 0,
      totalScore: computed ? Number(computed.totalScore || 0) : 0,
      totalMax: computed ? Number(computed.totalMax || 0) : 0,
      blurCount: sub ? Math.trunc(Number(sub.blurCount || 0)) : 0,
      blurTotalSeconds: sub ? Math.trunc(Number(sub.blurTotalSeconds || 0)) : 0,
      submittedAtText: sub?.submittedAt ? String(formatTimeFn(sub.submittedAt)) : ""
    };
  });

  const submittedScores = archivedGrades.filter((g) => g.status === "submitted").map((g) => g.totalScore);
  const submittedCount = submittedScores.length;
  const avgScore =
    submittedCount > 0 ? Math.round((submittedScores.reduce((a, b) => a + b, 0) / submittedCount) * 10) / 10 : 0;
  const maxScore = submittedCount > 0 ? Math.max(...submittedScores) : 0;
  const minScore = submittedCount > 0 ? Math.min(...submittedScores) : 0;
  const passCount = submittedScores.filter((s) => s >= 60).length;

  const statsResult = computeQuestionStatistics(poolQuestions, answerKey, submissions, grades, getAssignedIdsFn);
  const archivedStats = (statsResult.questions || []).slice(0, 500).map((s) => ({
    id: String(s.id || ""),
    index: Math.trunc(Number(s.index || 0)),
    type: s.type === "essay" ? "essay" : "mcq",
    stem: String(s.stem || ""),
    points: Number(s.points || 0),
    correctKey: String(s.correctKey || ""),
    assignedCount: Math.trunc(Number(s.assignedCount || 0)),
    correctCount: Math.trunc(Number(s.correctCount || 0)),
    wrongCount: Math.trunc(Number(s.wrongCount || 0)),
    correctRate: Number(s.correctRate || 0),
    wrongRate: Number(s.wrongRate || 0),
    avgScore: Number(s.avgScore || 0),
    optionBreakdown: Array.isArray(s.optionBreakdown) ? s.optionBreakdown : [],
    keywordBreakdown: Array.isArray(s.keywordBreakdown) ? s.keywordBreakdown : []
  }));

  const totalPoints = archivedQuestions.reduce((acc, q) => acc + Number(q.points || 0), 0);

  return {
    archiveId: safeId,
    monthKey: safeMonth,
    systemTitle: String(exam?.systemTitle || "住院醫師／專科護理師教案測驗").slice(0, 200),
    title: String(exam?.title || "臨床教案線上測驗").slice(0, 200),
    instructorName: String(exam?.instructorName || "").slice(0, 120),
    summary: {
      rosterCount: roster.length,
      submittedCount,
      avgScore,
      maxScore,
      minScore,
      passCount,
      questionCount: archivedQuestions.length,
      totalPoints: Number(exam?.totalPoints || totalPoints || 0),
      overallAvgCorrectRate: Number(statsResult.overallAvgCorrectRate || 0)
    },
    questions: archivedQuestions,
    grades: archivedGrades,
    questionStats: archivedStats
  };
}

/**
 * 為成績列表計算標準名次（同分並列，如 1, 2, 2, 4；未交卷或無成績者 rank 為 null）並依指定方式排序
 * @param {Array<Object>} entries 每筆需含 { studentId, totalScore (number|null), hasScore (boolean), rosterIndex? }
 * @param {"score_desc"|"score_asc"|"roster"|"id_asc"} sortMode
 */
export function sortAndRankGradeEntries(entries = [], sortMode = "score_desc") {
  const list = (Array.isArray(entries) ? entries : []).map((item, idx) => ({
    ...item,
    _origIdx: Number.isFinite(Number(item.rosterIndex)) ? Number(item.rosterIndex) : idx
  }));

  // 先依總分由高到低計算每個人真實名次（不論目前檢視怎麼排，名次永遠對應高分→低分！）
  const scored = list
    .filter((item) => item.hasScore && Number.isFinite(Number(item.totalScore)))
    .sort((a, b) => Number(b.totalScore) - Number(a.totalScore) || a._origIdx - b._origIdx);

  const rankByOrigIdx = new Map();
  let lastScore = null;
  let currentRank = 0;
  scored.forEach((item, i) => {
    const sc = Number(item.totalScore);
    if (lastScore === null || sc < lastScore) {
      currentRank = i + 1;
      lastScore = sc;
    }
    rankByOrigIdx.set(item._origIdx, currentRank);
  });

  const ranked = list.map((item) => ({
    ...item,
    rank: rankByOrigIdx.has(item._origIdx) ? rankByOrigIdx.get(item._origIdx) : null
  }));

  if (sortMode === "score_desc") {
    ranked.sort((a, b) => {
      const aHas = a.rank !== null;
      const bHas = b.rank !== null;
      if (aHas && !bHas) return -1;
      if (!aHas && bHas) return 1;
      if (aHas && bHas) {
        const diff = Number(b.totalScore) - Number(a.totalScore);
        if (diff !== 0) return diff;
      }
      return a._origIdx - b._origIdx;
    });
  } else if (sortMode === "score_asc") {
    ranked.sort((a, b) => {
      const aHas = a.rank !== null;
      const bHas = b.rank !== null;
      if (aHas && !bHas) return -1;
      if (!aHas && bHas) return 1;
      if (aHas && bHas) {
        const diff = Number(a.totalScore) - Number(b.totalScore);
        if (diff !== 0) return diff;
      }
      return a._origIdx - b._origIdx;
    });
  } else if (sortMode === "id_asc") {
    ranked.sort((a, b) => String(a.studentId || "").localeCompare(String(b.studentId || ""), "en", { numeric: true }));
  } else {
    // "roster"
    ranked.sort((a, b) => a._origIdx - b._origIdx);
  }

  return ranked;
}

/**
 * 驗證考生報到身分：比對所選名單項目與考生自行輸入的「員工編號／學號」（不分大小寫、忽略空白與符號）
 * @param {Array<{id: string, name: string}>} roster
 * @param {string} selectedId 下拉選單選取的學員 ID
 * @param {string} enteredId 考生手動輸入的員工編號／學號
 */
export function verifyStudentCheckin(roster = [], selectedId = "", enteredId = "") {
  const list = Array.isArray(roster) ? roster : [];
  const target = list.find((s) => s && s.id === selectedId);
  if (!target) {
    return { ok: false, error: "請先從下拉選單選擇您的姓名。", student: null };
  }
  const cleanEntered = String(enteredId || "").trim().replace(/[^A-Za-z0-9_\-]/g, "").toLowerCase();
  const cleanTarget = String(target.id || "").trim().replace(/[^A-Za-z0-9_\-]/g, "").toLowerCase();
  if (!cleanEntered) {
    return { ok: false, error: "請輸入您的員工編號／學號作為登入驗證密碼。", student: null };
  }
  if (cleanEntered !== cleanTarget) {
    return {
      ok: false,
      error: "員工編號／學號與所選姓名不符！請確認您選擇了自己的姓名，並輸入正確的本人員工編號。",
      student: null
    };
  }
  return { ok: true, error: "", student: target };
}
