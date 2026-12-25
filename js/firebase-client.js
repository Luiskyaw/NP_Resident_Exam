/**
 * Firebase Web SDK (v11 Modular ESM) 初始化與共用參考
 */
import { initializeApp } from "https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js";
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signInAnonymously,
  signOut,
  onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js";
import {
  getFirestore,
  doc,
  collection,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  onSnapshot,
  serverTimestamp,
  Timestamp,
  writeBatch
} from "https://www.gstatic.com/firebasejs/11.6.0/firebase-firestore.js";

import { firebaseConfig, isFirebaseConfigured, ALLOWED_TEACHER_EMAILS } from "./firebase-config.js";

let app = null;
let auth = null;
let db = null;

if (isFirebaseConfigured()) {
  app = initializeApp(firebaseConfig);
  auth = getAuth(app);
  db = getFirestore(app);
}

export const COLLECTIONS = {
  EXAM_DOC: ["exams", "current"],
  PUBLIC_PAPER_DOC: ["exam_public", "paper"],
  LIVE_REVIEW_DOC: ["exam_public", "live_review"],
  LIVE_ANNOTATIONS_DOC: ["exam_public", "live_annotations"],
  SECRET_KEY_DOC: ["exam_secret", "answer_key"],
  QUESTION_BANK_DOC: ["exam_secret", "question_bank"],
  LECTURER_GATE_DOC: ["exam_secret", "lecturer_gate"],
  LECTURER_AUTH: "lecturer_auth",
  EXAM_MEDIA: "exam_media",
  ARCHIVES: "exam_archives",
  SUBMISSIONS: "submissions",
  GRADES: "grades",
  STUDENT_RESULTS: "student_results"
};

export function getFirebaseServices() {
  if (!isFirebaseConfigured()) {
    throw new Error("尚未完成 Firebase 設定，請先編輯 js/firebase-config.js。");
  }
  return { app, auth, db };
}

export function isAllowedTeacherEmail(email) {
  if (!email) return false;
  const normalized = email.trim().toLowerCase();
  return ALLOWED_TEACHER_EMAILS.map((e) => e.trim().toLowerCase()).includes(normalized);
}

export {
  isFirebaseConfigured,
  GoogleAuthProvider,
  signInWithPopup,
  signInAnonymously,
  signOut,
  onAuthStateChanged,
  doc,
  collection,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  onSnapshot,
  serverTimestamp,
  Timestamp,
  writeBatch
};
