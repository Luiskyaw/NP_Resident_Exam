/**
 * Firebase 專案設定檔 — 住院醫師／專科護理師教案測驗系統
 * ---------------------------------------------------------
 * 注意：firebaseConfig 是公開的專案識別資訊，真正的資料安全由 firestore.rules 保護。
 * 請勿把 Gemini API Key 寫在這個檔案裡（Gemini API Key 請在後台畫面輸入，只存在老師自己的瀏覽器）。
 */

export const firebaseConfig = {
  apiKey: "AIzaSyDAYbTOcH5eTSGqyU74tbrRt3HQh_MkLL8",
  authDomain: "np-resident-exam.firebaseapp.com",
  projectId: "np-resident-exam",
  storageBucket: "np-resident-exam.firebasestorage.app",
  messagingSenderId: "630346964250",
  appId: "1:630346964250:web:5340e582d078e36b9a20a3",
  measurementId: "G-VYNYHY3H9L"
};

/**
 * 允許登入後台的老師 Google 信箱清單（小寫）
 * 必須與 firestore.rules 中的老師信箱一致，才會同時通過前端檢查與資料庫安全規則。
 */
export const ALLOWED_TEACHER_EMAILS = [
  "nancy349877@gmail.com"
];

/**
 * 判斷是否尚未填入真實的 Firebase 設定
 */
export function isFirebaseConfigured() {
  return (
    firebaseConfig.apiKey &&
    !firebaseConfig.apiKey.startsWith("YOUR_") &&
    firebaseConfig.projectId &&
    !firebaseConfig.projectId.startsWith("YOUR_")
  );
}
