/**
 * 擋掉 Enter／Space 按住不放時的自動重複。按住時作業系統一直送 keydown，焦點移到另一個可觸發的元素上
 * （選單打開後的第一項、陷阱還回去的按鈕）就會被一路按下去。
 *
 * 「是不是重複」由這裡自己判斷：同一個鍵還沒放開、而且距上一個 keydown 不超過 HELD_WINDOW_MS，或平台標了 repeat
 * （也受同一個時限）。不只看平台的 repeat：舊版 WebKitGTK 永遠是 false；新版由 WebKit 自己推斷、只有放開會清，
 * 漏收一次 keyup 之後真的按下也帶 repeat。
 *
 * 是重複的 Enter（textarea 以外）、或按鈕類元素上重複的 Space，在 document 的 capture 階段 preventDefault。
 * preventDefault 擋不到 React 的 onKeyDown：自訂的 Enter／Space handler 要自己查 isHeldRepeat(e.nativeEvent) 略過。
 * 純 DOM，不依賴 React。
 */

/** 輸入法處理掉的 keydown，keyCode 是 229（UI Events 規格） */
const IME_PROCESSED_KEYCODE = 229;

/**
 * 輸入法處理中的 keydown。只看 isComposing 不夠：macOS 的 WebKit（含 Tauri 的 WKWebView）把結束組字的那次 keydown
 * 排在 compositionend 之後才送，isComposing 已經是 false，只剩 keyCode 認得出來（WebKit bug 165004）
 */
export function isImeKeydown(e: KeyboardEvent): boolean {
  return e.isComposing || e.keyCode === IME_PROCESSED_KEYCODE;
}

// Space 在 keyup 才觸發的原生控制項（按鈕類、勾選類、取色器、檔案欄位、summary）：重複的 keydown 讓它進入按下狀態，
// 放開時就被按到。自訂的 role=button 上重複的 Space 是捲頁
const SPACE_ACTIVATES =
  'button, input[type="button"], input[type="submit"], input[type="reset"], input[type="checkbox"], ' +
  'input[type="radio"], input[type="color"], input[type="file"], summary, [role="button"]';

/**
 * 按住時相鄰兩個 keydown 最長的間隔：作業系統設定得到的最長重複前延遲（Windows 約 1 秒、GNOME 設定頁 2 秒）再留餘裕。
 * 這也是漏收 keyup 之後再按同一個鍵會被吞掉的時間窗，加大的代價每個人都要付
 */
const HELD_WINDOW_MS = 2500;

/** 上一個 keydown：每個 keydown 都換掉（按住時每一下都更新時間），收到同一個鍵的 keyup 時標成放開 */
let last: { key: string; time: number; released: boolean } | null = null;
/** 判過的 keydown。判斷會改 last：同一個事件判第二次，會把第一次剛記下的自己當成上一下 */
const judged = new WeakMap<Event, boolean>();

function judge(e: KeyboardEvent): boolean {
  const prev = last;
  const ime = isImeKeydown(e);
  // 輸入法的 keydown 記成 "Process"、不照 e.key 記：Safari 結束組字那一下的 key 是 "Enter"，
  // 它的 keyup 被輸入法吞掉時，選字之後馬上按 Enter 送出會被當成重複。timeStamp 是事件發生的時間，主執行緒卡住也不變
  last = { key: ime ? "Process" : e.key, time: e.timeStamp, released: false };
  if (ime || prev === null || e.timeStamp - prev.time > HELD_WINDOW_MS) return false;
  // 按住 Enter 時按下 Shift，記著的那一下換成 Shift：之後的 Enter 只剩平台標的 repeat 認得出來
  return (prev.key === e.key && !prev.released) || e.repeat;
}

function heldOf(e: KeyboardEvent): boolean {
  let held = judged.get(e);
  if (held === undefined) {
    held = judge(e);
    judged.set(e, held);
  }
  return held;
}

/**
 * 這個 keydown 是不是按住不放的重複（React 的 handler 傳 e.nativeEvent）。分派中第一次被問到時判斷並記住，
 * 先問的是擋重複的監聽器還是別人都一樣；不在分派中的事件只查記錄、不判斷，才不會改到上一下的記錄
 */
export function isHeldRepeat(e: Event): boolean {
  if (e.type !== "keydown" || e.eventPhase === Event.NONE) return judged.get(e) ?? false;
  return heldOf(e as KeyboardEvent);
}

/**
 * 在文件上掛擋重複的監聽器（main.tsx 與 src/test/setup.ts 各呼叫一次）。重複呼叫無害：每個 keydown 只判一次。
 * 比它早跑的 keydown／keyup 監聽器（window 的 capture、比它早註冊的 document capture）不能停止事件傳遞：
 * 收不到 keyup 的話，那一下一直算沒放開，時限內再按同一個鍵會被吞掉
 */
export function installRepeatKeyGuard(doc: Document = document): void {
  // capture：對話框在 bubble 擋下框內的 keydown；也要在 React 的 handler 之前擋（dnd-kit 開始拖曳前看 defaultPrevented）
  doc.addEventListener(
    "keydown",
    (e) => {
      if (!heldOf(e)) return;
      const target = e.target;
      if (e.key === "Enter") {
        // textarea 裡按住 Enter 連續換行是使用者要的
        if (!(target instanceof HTMLTextAreaElement)) e.preventDefault();
      } else if (e.key === " ") {
        // 文字欄位裡是連續打空白，連結與頁面上是捲頁
        if (target instanceof Element && target.matches(SPACE_ACTIVATES)) e.preventDefault();
      }
    },
    true
  );
  // keyup 也用 capture：容器在 bubble 擋下 keyup 時，「放開再按」不能被當成重複
  doc.addEventListener(
    "keyup",
    (e) => {
      if (last !== null && last.key === e.key) last.released = true;
    },
    true
  );
  // window 自己失焦（切到別的 app、原生對話框、焦點進 iframe）時 keyup 可能送到別處，記著的那一下不可信。
  // 不用 capture：元素的 blur 不能清，按住期間焦點被移走是常態，清了的話下一個重複就按到新的焦點
  doc.defaultView?.addEventListener("blur", () => {
    last = null;
  });
}

/** src/test/setup.ts 的 afterEach 用：fireEvent 只送 keydown，上一條測試留下的那一下不能帶到下一條 */
export function resetRepeatKeyGuardForTests(): void {
  last = null;
}
