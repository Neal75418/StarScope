/**
 * 興趣清單設定區塊：興趣 CRUD 與黑名單管理。
 */
import { useId, useState } from "react";
import type { KeyboardEvent } from "react";
import { interpolate, useI18n } from "../../i18n";
import { useInterests } from "../../hooks/useInterests";
import { useInFlight } from "../../hooks/useInFlight";
import { isHeldRepeat, isImeKeydown } from "../../lib/repeatKeyGuard";
import { focusRescueRef } from "../../lib/focusRescue";
import type { InterestKind } from "../../api/types";
import { LoadError } from "../LoadError";
import { Skeleton } from "../Skeleton";
import { ApiError } from "../../api/types";
import { ERROR_CODES } from "../../constants/errorCodes";
import type { ToastMessage } from "../Toast";
import { describeWriteFailure, failureTone } from "../../utils/writeFailure";
import { TrendingTopics } from "./TrendingTopics";

interface InterestsSectionProps {
  onToast: (message: string, type?: ToastMessage["type"]) => void;
}

// 興趣與黑名單的端點：409＝已經在、刪除時 404＝已經不在，結果都是使用者要的（例如在別處做過）
function hasStatus(err: unknown, status: number): boolean {
  return err instanceof ApiError && err.status === status;
}

// 後端擋下黑名單詞的只有一條：去掉標點後至少要 2 個字母或數字（輸入框的 maxLength 擋掉太長的）
function isExcludeTermRejected(err: unknown): boolean {
  return err instanceof ApiError && err.status === 422 && err.code === ERROR_CODES.VALIDATION_ERROR;
}

// 移除之後那一列消失：鍵盤焦點移到下一列（沒有就上一列）本身，不移到它的移除鈕（接著按 Enter 會再移除一個）。
// 清單空了移到所在區塊的標題
const termItemRef = focusRescueRef();

/** 後端接受的長度上限（InterestCreate／ExcludeTermCreate 的 max_length） */
const TERM_MAX_LENGTH = 100;

// 送出的詞做成之後清空輸入框：送出中輸入框還能打，打成別的就是還沒送出的，留著
function clearIfStill(sent: string) {
  return (current: string) => (current.trim() === sent ? "" : current);
}

// 輸入框裡算送出的 Enter。按住的重複不算：沒做成時輸入留著，useInFlight 只擋得到送出中的那一段；
// 輸入法選字、結束組字的那一下也不算
function isSubmitEnter(e: KeyboardEvent): boolean {
  return e.key === "Enter" && !isImeKeydown(e.nativeEvent) && !isHeldRepeat(e.nativeEvent);
}

export function InterestsSection({ onToast }: InterestsSectionProps) {
  const { t } = useI18n();
  const {
    interests,
    exclusions,
    interestsLoad,
    exclusionsLoad,
    create,
    remove,
    addExclude,
    removeExclude,
  } = useInterests();
  // 兩份清單都有結果（讀到或讀不到）才換掉骨架：還不知道的時候不能畫出「尚無興趣項目」
  const stillLoading = [interestsLoad, exclusionsLoad].some((load) => !load.ready && !load.failed);
  const [term, setTerm] = useState("");
  const [kind, setKind] = useState<InterestKind>("topic");
  const [weight, setWeight] = useState(2);
  const [excludeTerm, setExcludeTerm] = useState("");
  // 送出中再按不重送。重送的話，第二次後端會回 409（移除是 404），畫面說了「已新增興趣」又跳一則說已經在清單裡
  const { run, isBusy } = useInFlight();
  const termIdPrefix = useId();

  const copy = t.settings.interests;
  const weightLabel = (value: number) =>
    value === 3 ? copy.weight3 : value === 1 ? copy.weight1 : copy.weight2;
  const kindLabels: Record<InterestKind, string> = {
    topic: copy.kindTopic,
    language: copy.kindLanguage,
    keyword: copy.kindKeyword,
  };
  // 寫入失敗的說明：後端的原字不上畫面；逾時只是不確定有沒有做完，用 warning（清單由 useInterests 重讀）
  const reportFailure = (err: unknown, failureCopy: Parameters<typeof describeWriteFailure>[2]) =>
    onToast(describeWriteFailure(err, t, failureCopy), failureTone(err));

  const handleAdd = async () => {
    const trimmed = term.trim();
    if (!trimmed) return;
    try {
      await create({ term: trimmed, kind, weight });
      setTerm(clearIfStill(trimmed));
      onToast(copy.toast.added, "success");
    } catch (err) {
      if (hasStatus(err, 409)) {
        // 後端只比詞與種類、不看權重：選了不同的權重再加一次，多半是想改權重。照讀到的清單說現在的權重、
        // 要怎麼改，輸入留著；權重一樣才是單純的已經在（後端存的是 strip()＋lower()；少數字元兩邊對不上時找不到，退回已經在）
        const existing = interests.find((i) => i.term === trimmed.toLowerCase() && i.kind === kind);
        if (existing && existing.weight !== weight) {
          onToast(
            interpolate(copy.alreadyAddedOtherWeight, { weight: weightLabel(existing.weight) }),
            "info"
          );
          return;
        }
        setTerm(clearIfStill(trimmed));
        onToast(copy.alreadyAdded, "info");
        return;
      }
      reportFailure(err, copy.addFailed);
    }
  };

  const handleRemove = async (id: number) => {
    try {
      await remove(id);
      onToast(copy.toast.removed, "success");
    } catch (err) {
      if (hasStatus(err, 404)) {
        onToast(copy.alreadyRemoved, "info");
        return;
      }
      reportFailure(err, copy.removeFailed);
    }
  };

  // 與 handleAdd 一致：成功（或已經在）才清空輸入；沒做成時留著，讓使用者改了再試
  const handleAddExclude = async () => {
    const trimmed = excludeTerm.trim();
    if (!trimmed) return;
    try {
      await addExclude(trimmed);
      setExcludeTerm(clearIfStill(trimmed));
      onToast(copy.toast.added, "success");
    } catch (err) {
      if (hasStatus(err, 409)) {
        setExcludeTerm(clearIfStill(trimmed));
        onToast(copy.excludeAlreadyAdded, "info");
        return;
      }
      if (isExcludeTermRejected(err)) {
        onToast(copy.excludeTooShort, "error");
        return;
      }
      reportFailure(err, copy.excludeAddFailed);
    }
  };

  const handleRemoveExclude = async (id: number) => {
    try {
      await removeExclude(id);
      onToast(copy.toast.removed, "success");
    } catch (err) {
      if (hasStatus(err, 404)) {
        onToast(copy.excludeAlreadyRemoved, "info");
        return;
      }
      reportFailure(err, copy.excludeRemoveFailed);
    }
  };

  return (
    <section className="settings-section" data-testid="interests-section" data-focus-region>
      <h2 tabIndex={-1} data-focus-landing>
        {t.settings.interests.title}
      </h2>
      <p className="settings-description">{t.settings.interests.subtitle}</p>

      {stillLoading ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {[1, 2, 3].map((i) => (
            <Skeleton key={i} width="100%" height={40} variant="rounded" />
          ))}
        </div>
      ) : (
        <>
          <div className="interest-form-row">
            <input
              data-testid="interest-term-input"
              className="settings-text-input"
              maxLength={TERM_MAX_LENGTH}
              value={term}
              placeholder={t.settings.interests.addPlaceholder}
              onChange={(e) => setTerm(e.target.value)}
              onKeyDown={(e) => isSubmitEnter(e) && void run("interest-add", handleAdd)}
            />
            <select
              className="settings-select"
              aria-label={t.settings.interests.kindLabel}
              value={kind}
              onChange={(e) => setKind(e.target.value as InterestKind)}
            >
              <option value="topic">{t.settings.interests.kindTopic}</option>
              <option value="language">{t.settings.interests.kindLanguage}</option>
              <option value="keyword">{t.settings.interests.kindKeyword}</option>
            </select>
            <select
              className="settings-select"
              aria-label={t.settings.interests.weightLabel}
              value={weight}
              onChange={(e) => setWeight(Number(e.target.value))}
            >
              <option value={1}>{t.settings.interests.weight1}</option>
              <option value={2}>{t.settings.interests.weight2}</option>
              <option value={3}>{t.settings.interests.weight3}</option>
            </select>
            <button
              className="btn btn-primary"
              data-testid="interest-add-btn"
              aria-disabled={isBusy("interest-add")}
              onClick={() => void run("interest-add", handleAdd)}
            >
              {t.settings.interests.add}
            </button>
          </div>

          <p className="settings-description interest-weight-hint">
            {t.settings.interests.weightHint}
          </p>

          {interestsLoad.failed && (
            <LoadError
              testId="interests-load-error"
              // 清單不是空的（只可能是讀到的）才說沒有更新成功；上次是空的話空的說明也收起來了，照樣說讀不到
              message={
                interests.length > 0
                  ? t.settings.interests.refreshFailed
                  : t.settings.interests.loadError
              }
              isRetrying={interestsLoad.inProgress}
              onRetry={interestsLoad.retry}
            />
          )}

          {interests.length === 0 ? (
            // 讀到了、而且是空的才請使用者新增：讀不到時說「尚無興趣項目」，他會以為清單不見了而重加一遍
            interestsLoad.ready &&
            !interestsLoad.failed && <p className="interest-empty">{t.settings.interests.empty}</p>
          ) : (
            <div className="interest-list">
              {interests.map((i) => (
                // 落點：div 要有 role 才能有名稱。同一個詞可以用不同類型各加一次，名稱只念詞的話兩列一樣，
                // 連類型與權重一起念
                <div
                  key={i.id}
                  className="interest-item"
                  ref={termItemRef}
                  data-focus-row="interest"
                  role="group"
                  tabIndex={-1}
                  aria-labelledby={`${termIdPrefix}-interest-${i.id} ${termIdPrefix}-interest-meta-${i.id}`}
                >
                  <div className="interest-item-info">
                    <span className="interest-term" id={`${termIdPrefix}-interest-${i.id}`}>
                      {i.term}
                    </span>
                    <span className="interest-meta" id={`${termIdPrefix}-interest-meta-${i.id}`}>
                      {kindLabels[i.kind]} · {weightLabel(i.weight)}
                    </span>
                  </div>
                  <button
                    className="btn btn-sm btn-danger"
                    data-testid={`interest-remove-${i.id}`}
                    aria-label={interpolate(copy.removeTerm, {
                      term: i.term,
                      kind: kindLabels[i.kind],
                    })}
                    aria-disabled={isBusy(`interest-remove:${i.id}`)}
                    onClick={() => void run(`interest-remove:${i.id}`, () => handleRemove(i.id))}
                  >
                    {t.settings.interests.remove}
                  </button>
                </div>
              ))}
            </div>
          )}

          <TrendingTopics
            onAdd={async (topic) => {
              try {
                await create({ term: topic, kind: "topic", weight: 2 });
                onToast(copy.toast.added, "success");
              } catch (err) {
                // 已經在興趣清單裡＝使用者要的結果（這裡沒有讓使用者選權重，不用比權重）。
                // 按鈕變成「已加入」靠的是興趣清單失效時連帶重讀的 already_added
                if (hasStatus(err, 409)) {
                  onToast(copy.alreadyAdded, "info");
                  return;
                }
                reportFailure(err, copy.addFailed);
              }
            }}
          />

          {/* 區塊裡的區塊：排除詞清單空了，焦點移到這裡的標題，不是整個設定區塊的 */}
          <div className="interest-exclusions" data-focus-region>
            <h3 tabIndex={-1} data-focus-landing>
              {t.settings.interests.exclusionsTitle}
            </h3>
            <p className="settings-description">{t.settings.interests.exclusionsSubtitle}</p>

            <div className="interest-form-row">
              <input
                data-testid="exclude-term-input"
                className="settings-text-input"
                maxLength={TERM_MAX_LENGTH}
                value={excludeTerm}
                placeholder={t.settings.interests.addPlaceholder}
                onChange={(e) => setExcludeTerm(e.target.value)}
                onKeyDown={(e) => isSubmitEnter(e) && void run("exclusion-add", handleAddExclude)}
              />
              <button
                className="btn"
                data-testid="exclude-add-btn"
                aria-disabled={isBusy("exclusion-add")}
                onClick={() => void run("exclusion-add", handleAddExclude)}
              >
                {t.settings.interests.add}
              </button>
            </div>

            {/* 讀不到時整塊不見的話，看起來就是「沒有排除任何詞」 */}
            {exclusionsLoad.failed && (
              <LoadError
                testId="exclusions-load-error"
                message={
                  exclusions.length > 0
                    ? t.settings.interests.exclusionsRefreshFailed
                    : t.settings.interests.exclusionsLoadError
                }
                isRetrying={exclusionsLoad.inProgress}
                onRetry={exclusionsLoad.retry}
              />
            )}

            {exclusions.length > 0 && (
              <div className="interest-list">
                {exclusions.map((e) => (
                  <div
                    key={e.id}
                    className="interest-item"
                    ref={termItemRef}
                    data-focus-row="exclusion"
                    role="group"
                    tabIndex={-1}
                    aria-labelledby={`${termIdPrefix}-exclusion-${e.id}`}
                  >
                    <div className="interest-item-info">
                      <span className="interest-term" id={`${termIdPrefix}-exclusion-${e.id}`}>
                        {e.term}
                      </span>
                    </div>
                    <button
                      className="btn btn-sm btn-danger"
                      data-testid={`exclude-remove-${e.id}`}
                      aria-label={`${t.settings.interests.remove} ${e.term}`}
                      aria-disabled={isBusy(`exclusion-remove:${e.id}`)}
                      onClick={() =>
                        void run(`exclusion-remove:${e.id}`, () => handleRemoveExclude(e.id))
                      }
                    >
                      {t.settings.interests.remove}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
