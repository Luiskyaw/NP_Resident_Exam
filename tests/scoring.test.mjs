/**
 * 自動化單元測試：驗證計分引擎、關鍵字同義詞比例計分、確定性洗牌、臨床影像輕量化與測驗後同步解答 Payload
 * 執行方式：node --test tests/scoring.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeForMatch,
  gradeEssayQuestion,
  gradeMcqQuestion,
  gradeFullSubmission,
  seededShuffle,
  selectQuestionsForStudent,
  parseRosterText,
  buildStudentResultPayload,
  computeQuestionStatistics,
  sanitizeQuestionImagesMeta,
  buildLiveReviewPayload,
  buildMonthlyArchivePayload,
  sortAndRankGradeEntries,
  verifyStudentCheckin
} from "../js/scoring.js";
import {
  makeAnnotationKey,
  simplifyPoints,
  sanitizeStrokeList
} from "../js/annotation-canvas.js";

test("normalizeForMatch 正確處理全半形、大小寫與標點空白", () => {
  assert.equal(normalizeForMatch("ＡＢＣ　123，高血壓！"), "abc123高血壓");
  assert.equal(normalizeForMatch("  Blood-Pressure (BP) "), "bloodpressurebp");
});

test("gradeMcqQuestion 選擇題單題計分", () => {
  const right = gradeMcqQuestion("b", "B", 4);
  assert.equal(right.isCorrect, true);
  assert.equal(right.autoScore, 4);

  const wrong = gradeMcqQuestion("A", "B", 4);
  assert.equal(wrong.isCorrect, false);
  assert.equal(wrong.autoScore, 0);

  const blank = gradeMcqQuestion("", "B", 4);
  assert.equal(blank.isCorrect, false);
  assert.equal(blank.autoScore, 0);
});

test("gradeEssayQuestion 問答題依關鍵字命中比例計分且支援同義詞", () => {
  const keywords = ["液體復甦/輸液治療", "廣效性抗生素/抗生素", "乳酸/Lactate"];

  const res2 = gradeEssayQuestion("應立即給予輸液治療，並檢測血中 lactate 濃度。", keywords, 6, "round1");
  assert.equal(res2.hitCount, 2);
  assert.equal(res2.totalKeywords, 3);
  assert.equal(res2.autoScore, 4);
  assert.deepEqual(res2.missedKeywords, ["廣效性抗生素/抗生素"]);

  const res3 = gradeEssayQuestion("給與液體復甦、早期抗生素與追蹤乳酸數值", keywords, 6, "round1");
  assert.equal(res3.autoScore, 6);

  const res0 = gradeEssayQuestion("", keywords, 6, "round1");
  assert.equal(res0.autoScore, 0);
});

test("gradeEssayQuestion 進位模式 round1 / round0 / round2", () => {
  const keywords = ["K1", "K2", "K3", "K4", "K5", "K6", "K7"];
  assert.equal(gradeEssayQuestion("K1 K2", keywords, 6, "round1").autoScore, 1.7);
  assert.equal(gradeEssayQuestion("K1 K2", keywords, 6, "round0").autoScore, 2);
  assert.equal(gradeEssayQuestion("K1 K2", keywords, 6, "round2").autoScore, 1.71);
});

test("gradeFullSubmission 完整批改與老師手動覆核", () => {
  const items = {};
  const answers = {};
  for (let i = 1; i <= 22; i++) {
    items[`q_${i}`] = { type: "mcq", correctKey: "A", points: 4 };
    answers[`q_${i}`] = i <= 20 ? "A" : "C";
  }
  items.q_23 = { type: "essay", keywords: ["高血壓/HTN", "低血鉀", "心電圖/EKG"], points: 6, rounding: "round1" };
  items.q_24 = { type: "essay", keywords: ["無菌技術", "手部衛生"], points: 6, rounding: "round1" };

  answers.q_23 = "需注意 HTN 與 EKG 變化";
  answers.q_24 = "落實無菌技術與手部衛生";

  const res = gradeFullSubmission({ answers }, { items });
  assert.equal(res.mcqMax, 88);
  assert.equal(res.essayMax, 12);
  assert.equal(res.totalMax, 100);
  assert.equal(res.mcqCorrectCount, 20);
  assert.equal(res.mcqScore, 80);
  assert.equal(res.essayScore, 10);
  assert.equal(res.totalScore, 90);

  const overridden = gradeFullSubmission({ answers }, { items }, { q_23: 5.5 });
  assert.equal(overridden.essayAutoScore, 10);
  assert.equal(overridden.essayScore, 11.5);
  assert.equal(overridden.totalScore, 91.5);
});

test("seededShuffle 同員編順序一致、不同員編順序不同", () => {
  const qs = Array.from({ length: 22 }, (_, i) => `q_${i + 1}`);
  const s1a = seededShuffle(qs, "R101");
  const s1b = seededShuffle(qs, "R101");
  const s2 = seededShuffle(qs, "NP201");

  assert.deepEqual(s1a, s1b);
  assert.notDeepEqual(s1a, s2);
  assert.equal(s1a.length, 22);
});

test("parseRosterText 支援住院醫師 R / 專科護理師 NP 員編姓名格式", () => {
  const raw = `
    R101 王大明
    NP201,陳美華
    R202\t林佳穎
    NP203 - 張雅婷
    R101 重複員編應忽略
  `;
  const list = parseRosterText(raw);
  assert.equal(list.length, 4);
  assert.deepEqual(list[0], { id: "R101", name: "王大明" });
  assert.deepEqual(list[1], { id: "NP201", name: "陳美華" });
});

test("sanitizeQuestionImagesMeta 自動剝除大型 dataUrl 僅保留輕量 mediaId 與 EKG/CXR 標籤", () => {
  const rawImages = [
    {
      mediaId: "media_ekg_1",
      label: "12-Lead ECG Inferior STEMI",
      tag: "EKG 心電圖",
      dataUrl: "data:image/jpeg;base64,VERY_LARGE_BASE64_PAYLOAD_SHOULD_NOT_BE_IN_PAPER_DOC"
    }
  ];
  const clean = sanitizeQuestionImagesMeta(rawImages);
  assert.equal(clean.length, 1);
  assert.deepEqual(clean[0], {
    mediaId: "media_ekg_1",
    label: "12-Lead ECG Inferior STEMI",
    tag: "EKG 心電圖"
  });
  assert.equal("dataUrl" in clean[0], false);
});

test("buildStudentResultPayload 保留錯題詳解 explanation 與臨床影像輕量參考", () => {
  const assigned = [
    {
      id: "q_1",
      displayNumber: 1,
      type: "mcq",
      stem: "下壁心肌梗塞 EKG 處置",
      images: [{ mediaId: "media_ekg_1", label: "Lead II/III/aVF", tag: "EKG 心電圖", dataUrl: "data:..." }],
      options: [
        { key: "A", text: "立即給予 NTG" },
        { key: "B", text: "加做 V4R 並啟動 Primary PCI" }
      ],
      points: 4
    }
  ];
  const answerKey = {
    items: {
      q_1: {
        type: "mcq",
        correctKey: "B",
        explanation: "下壁 STEMI 合併低血壓須排除右心室梗塞，禁用 NTG。",
        points: 4
      }
    }
  };
  const sub = {
    ownerUid: "uid_r101",
    studentId: "R101",
    studentName: "王大明",
    answers: { q_1: "A" }
  };
  const grade = gradeFullSubmission(sub, answerKey, {}, ["q_1"]);
  const result = buildStudentResultPayload(sub, grade, assigned, answerKey, { includeWrongAnswers: true });

  assert.equal(result.wrongItems.length, 1);
  assert.equal(result.wrongItems[0].correctKey, "B");
  assert.equal(result.wrongItems[0].explanation, "下壁 STEMI 合併低血壓須排除右心室梗塞，禁用 NTG。");
  assert.equal(result.wrongItems[0].images.length, 1);
  assert.equal("dataUrl" in result.wrongItems[0].images[0], false);
});

test("buildLiveReviewPayload 測驗後同步解答系統：關閉時零資料、未公佈前不洩題、公佈後同步詳解與全卷模式", () => {
  const pool = [
    {
      id: "q_1",
      type: "mcq",
      stem: "EKG 判讀題",
      points: 4,
      images: [{ mediaId: "m_ekg", label: "EKG 1", tag: "EKG 心電圖", dataUrl: "data:image/png;base64,AAA" }],
      options: [
        { key: "A", text: "Atrial fibrillation" },
        { key: "B", text: "Inferior STEMI" }
      ]
    },
    {
      id: "q_2",
      type: "essay",
      stem: "Septic shock Hour-1 Bundle",
      points: 6,
      images: []
    }
  ];
  const answerKey = {
    items: {
      q_1: {
        type: "mcq",
        correctKey: "B",
        explanation: "II, III, aVF ST 段上升為下壁心肌梗塞。",
        points: 4
      },
      q_2: {
        type: "essay",
        keywords: ["Lactate", "Blood culture", "Norepinephrine"],
        referenceAnswer: "測 Lactate、抽血培、給廣效抗生素、30mL/kg 輸液與 Norepinephrine",
        explanation: "首選升壓劑為 Norepinephrine。",
        points: 6
      }
    }
  };

  // 1. 關閉狀態：嚴格不帶任何題目或答案
  const off = buildLiveReviewPayload({ active: false, poolQuestions: pool, answerKey });
  assert.equal(off.active, false);
  assert.equal(off.currentQuestion, null);
  assert.equal(off.allQuestions.length, 0);

  // 2. 單題同步但老師暫時隱藏答案（revealAnswer = false）：只給題幹與圖片 mediaId，絕不洩漏 correctKey / explanation
  const hiddenAns = buildLiveReviewPayload({
    active: true,
    mode: "single",
    currentIndex: 0,
    revealAnswer: false,
    poolQuestions: pool,
    answerKey
  });
  assert.equal(hiddenAns.active, true);
  assert.equal(hiddenAns.currentQuestion.revealed, false);
  assert.equal(hiddenAns.currentQuestion.correctKey, "");
  assert.equal(hiddenAns.currentQuestion.explanation, "");
  assert.equal(hiddenAns.currentQuestion.images[0].mediaId, "m_ekg");
  assert.equal("dataUrl" in hiddenAns.currentQuestion.images[0], false);

  // 3. 單題同步且公佈答案與詳解（revealAnswer = true）
  const revealed = buildLiveReviewPayload({
    active: true,
    mode: "single",
    currentIndex: 0,
    revealAnswer: true,
    poolQuestions: pool,
    answerKey
  });
  assert.equal(revealed.currentQuestion.revealed, true);
  assert.equal(revealed.currentQuestion.correctKey, "B");
  assert.equal(revealed.currentQuestion.explanation, "II, III, aVF ST 段上升為下壁心肌梗塞。");

  // 4. 開放全卷解答模式（mode = "all"）
  const allOpen = buildLiveReviewPayload({
    active: true,
    mode: "all",
    currentIndex: 1,
    poolQuestions: pool,
    answerKey
  });
  assert.equal(allOpen.mode, "all");
  assert.equal(allOpen.allQuestions.length, 2);
  assert.equal(allOpen.allQuestions[1].referenceAnswer.includes("Norepinephrine"), true);
});

test("annotation-canvas 臨床影像畫筆扁平座標（無巢狀陣列）與同 ID 去重防重複箭頭", () => {
  assert.equal(makeAnnotationKey("q_1", "media_cxr_1"), "q_1__media_cxr_1");

  const simplified = simplifyPoints([
    [0.1, 0.1],
    [0.1001, 0.1001], // 過近微抖動點應被過濾
    [0.5, 0.5],
    [0.8, 0.8]
  ]);
  assert.equal(simplified.length, 3);

  const cleaned = sanitizeStrokeList([
    {
      id: "s_arrow_1",
      tool: "arrow",
      color: "#ef4444",
      width: 0.006,
      points: [[-0.2, 0.5], [0.4, 0.6]]
    },
    {
      id: "s_arrow_1", // 同一筆箭頭拖曳中更新，必須去重只留最新 1 筆！
      tool: "arrow",
      color: "#ef4444",
      width: 0.006,
      points: [[-0.2, 0.5], [1.4, 0.75]]
    },
    { id: "bad", tool: "pen", points: [[0.1, 0.1]] } // 單點無效筆劃應過濾
  ]);
  assert.equal(cleaned.length, 1);
  assert.equal(cleaned[0].tool, "arrow");
  // 確認輸出為一維扁平數字陣列 pts（完全不含 Firestore 禁止的巢狀陣列）
  assert.deepEqual(cleaned[0].pts, [0, 0.5, 1, 0.75]);
  assert.equal(cleaned[0].pts.every((v) => typeof v === "number"), true);
  assert.equal("points" in cleaned[0], false);
});

test("buildMonthlyArchivePayload 正確封存當月題目、輕量影像參考、詳解、成績與對錯率統計", () => {
  const exam = {
    systemTitle: "住院醫師／專科護理師教案測驗",
    title: "12月份急重症教案",
    instructorName: "王大明 醫師",
    totalPoints: 10,
    roster: [
      { id: "R101", name: "林醫師" },
      { id: "NP201", name: "陳專師" }
    ]
  };
  const pool = [
    {
      id: "q_1",
      type: "mcq",
      stem: "下壁心肌梗塞 EKG 判讀",
      points: 4,
      images: [{ mediaId: "m_ekg_1", label: "Lead II", tag: "EKG 心電圖", dataUrl: "data:image/png;base64,HUGE" }],
      options: [
        { key: "A", text: "給予 NTG" },
        { key: "B", text: "加做 V4R 並啟動 PCI" }
      ]
    },
    {
      id: "q_2",
      type: "essay",
      stem: "敗血性休克處置",
      points: 6,
      images: []
    }
  ];
  const answerKey = {
    items: {
      q_1: { type: "mcq", correctKey: "B", explanation: "下壁合併低血壓禁用 NTG", points: 4 },
      q_2: { type: "essay", keywords: ["乳酸", "抗生素"], referenceAnswer: "測乳酸與給抗生素", explanation: "Hour-1 bundle", points: 6 }
    }
  };
  const submissions = {
    R101: { status: "submitted", answers: { q_1: "B", q_2: "測乳酸給抗生素" }, blurCount: 0, blurTotalSeconds: 0, submittedAt: "2026-12-25 14:00" },
    NP201: { status: "submitted", answers: { q_1: "A", q_2: "測乳酸" }, blurCount: 1, blurTotalSeconds: 5, submittedAt: "2026-12-25 14:02" }
  };

  const arc = buildMonthlyArchivePayload({
    archiveId: "arc_2026-12_test",
    monthKey: "2026-12",
    exam,
    poolQuestions: pool,
    answerKey,
    submissions,
    grades: {}
  });

  assert.equal(arc.monthKey, "2026-12");
  assert.equal(arc.instructorName, "王大明 醫師");
  assert.equal(arc.summary.submittedCount, 2);
  assert.equal(arc.summary.avgScore, 6.5); // (10 + 3) / 2
  assert.equal(arc.questions.length, 2);
  assert.equal(arc.questions[0].explanation, "下壁合併低血壓禁用 NTG");
  assert.equal("dataUrl" in arc.questions[0].images[0], false); // 確保已剝除大型 base64
  assert.equal(arc.questionStats[0].correctRate, 50);
  assert.equal(arc.grades.length, 2);
});

test("sortAndRankGradeEntries 正確計算同分並列名次並支援最高→最低／最低→最高／原名單排序", () => {
  const entries = [
    { studentId: "R101", totalScore: 84, hasScore: true },
    { studentId: "R102", totalScore: 96, hasScore: true },
    { studentId: "NP201", totalScore: 84, hasScore: true },
    { studentId: "NP202", totalScore: null, hasScore: false },
    { studentId: "R103", totalScore: 72, hasScore: true }
  ];

  // 最高分到最低分：R102(96, #1), R101(84, #2), NP201(84, #2), R103(72, #4), NP202(未考, null)
  const desc = sortAndRankGradeEntries(entries, "score_desc");
  assert.deepEqual(
    desc.map((e) => [e.studentId, e.rank]),
    [
      ["R102", 1],
      ["R101", 2],
      ["NP201", 2],
      ["R103", 4],
      ["NP202", null]
    ]
  );

  // 最低分到最高分：分數低排前面，但名次仍維持真實名次，未考一樣排最後
  const asc = sortAndRankGradeEntries(entries, "score_asc");
  assert.deepEqual(
    asc.map((e) => [e.studentId, e.rank]),
    [
      ["R103", 4],
      ["R101", 2],
      ["NP201", 2],
      ["R102", 1],
      ["NP202", null]
    ]
  );

  // 原名單順序：維持名單排列，但仍附上正確名次
  const roster = sortAndRankGradeEntries(entries, "roster");
  assert.deepEqual(
    roster.map((e) => [e.studentId, e.rank]),
    [
      ["R101", 2],
      ["R102", 1],
      ["NP201", 2],
      ["NP202", null],
      ["R103", 4]
    ]
  );
});

test("verifyStudentCheckin 驗證員工編號作為登入密碼（不分大小寫、防誤登他人帳號）", () => {
  const roster = [
    { id: "R101", name: "王大明" },
    { id: "NP201", name: "陳怡君" }
  ];

  // 正確（含小寫與前後空白）
  const okRes = verifyStudentCheckin(roster, "R101", " r101 ");
  assert.equal(okRes.ok, true);
  assert.equal(okRes.student.name, "王大明");

  // 選了別人的名字但輸自己的員工編號 -> 必須擋下！
  const wrongRes = verifyStudentCheckin(roster, "NP201", "R101");
  assert.equal(wrongRes.ok, false);
  assert.equal(wrongRes.student, null);

  // 未輸入員工編號 -> 必須擋下
  const emptyRes = verifyStudentCheckin(roster, "R101", "   ");
  assert.equal(emptyRes.ok, false);
});
