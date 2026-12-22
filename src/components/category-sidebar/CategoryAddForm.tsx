/**
 * 新增分類的表單。
 */

import { useLayoutEffect, useState } from "react";
import type { SyntheticEvent } from "react";
import { interpolate, useI18n } from "../../i18n";
import type { CategoryTreeNode } from "../../api/types";
import type { CategoryWriteResult } from "../../hooks/useCategoryTree";
import { describeWriteFailure, failureTone, isRequestTimeout } from "../../utils/writeFailure";
import type { FailureNotice } from "../../utils/writeFailure";
import { focusRescueRef } from "../../lib/focusRescue";

// 表單關掉（建立成功、取消、稍後查到已建立而自己關）時，焦點若在表單裡，移到標題列的「新增分類」鈕，接著可以再開一次。
// 那顆鈕這時一定拿得到焦點：它只在建立送出中停用，而表單不會在送出中關掉（成功要等送出結束、「取消」送出中停用、
// 再送出時先清掉「稍後查到」的等待）
const addFormRescueRef = focusRescueRef({ to: ["@category-add-toggle"] });

interface CategoryAddFormProps {
  onSubmit: (name: string) => Promise<CategoryWriteResult>;
  onCancel: () => void;
  /** 讀到的分類樹（側欄讀到了才掛上表單）：逾時之後拿來確認伺服器後來建好了 */
  tree: CategoryTreeNode[];
}

/** 等不到回應的那次新增：送出的名稱與按下去時樹裡所有分類的 id（含子分類） */
interface UnclearCreate {
  name: string;
  idsBefore: Set<number>;
}

function allIds(nodes: CategoryTreeNode[], into = new Set<number>()): Set<number> {
  for (const node of nodes) {
    into.add(node.id);
    allIds(node.children, into);
  }
  return into;
}

/** 樹裡有沒有這個名稱、而且 id 不在 idsBefore 的分類（新建的；改名成同名的舊分類不算） */
function hasNewNamed(nodes: CategoryTreeNode[], { name, idsBefore }: UnclearCreate): boolean {
  return nodes.some(
    (node) =>
      (node.name === name && !idsBefore.has(node.id)) ||
      hasNewNamed(node.children, { name, idsBefore })
  );
}

export function CategoryAddForm({ onSubmit, onCancel, tree }: CategoryAddFormProps) {
  const { t } = useI18n();
  const [name, setName] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [failure, setFailure] = useState<FailureNotice | null>(null);
  const [unclear, setUnclear] = useState<UnclearCreate | null>(null);

  // 逾時之後重讀的樹裡出現了按下去時沒有的同名分類＝建好了：說明清掉，在畫上去之前清；清掉之後樹再變也不會又冒出來。
  // 輸入框還是送出的名稱就照成功處理（清空、關表單）：分類名稱可以重複，留著再按會多一個同名的。
  // 已經改成別的名稱就只清說明，不丟掉使用者打的字
  const created = unclear !== null && hasNewNamed(tree, unclear);
  useLayoutEffect(() => {
    if (!created) return;
    setFailure(null);
    setUnclear(null);
    if (name.trim() === unclear.name) {
      setName("");
      onCancel();
    }
  }, [created, name, unclear, onCancel]);

  const handleSubmit = async (e: SyntheticEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (isSubmitting || !trimmed) return;

    setIsSubmitting(true);
    setFailure(null);
    setUnclear(null);
    const idsBefore = allIds(tree);
    // 說沒加入、為什麼；逾時只是不確定（伺服器可能已經建好了，再按會多一個同名的），用警告
    const describe = (error: unknown) => {
      if (isRequestTimeout(error)) setUnclear({ name: trimmed, idsBefore });
      const copy = t.categories.createFailed;
      setFailure({
        message: describeWriteFailure(error, t, {
          notDone: interpolate(copy.notDone, { name: trimmed }),
          timedOut: interpolate(copy.timedOut, { name: trimmed }),
        }),
        tone: failureTone(error),
      });
    };
    try {
      const result = await onSubmit(trimmed);
      if (result.ok) {
        setName("");
        onCancel();
      } else {
        describe(result.error);
      }
    } catch (err) {
      describe(err);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCancel = () => {
    setName("");
    onCancel();
  };

  const warning = failure?.tone === "warning";

  return (
    <form className="category-add-form" onSubmit={handleSubmit} ref={addFormRescueRef}>
      {/* 送出中輸入框用 readOnly＋aria-disabled、送出鈕用 aria-disabled，不用 disabled：按 Enter 或送出鈕之後焦點在它們上面，
          停用的話焦點會掉到 body；送出中再送由 handleSubmit 擋。只標 aria-disabled 擋不住打字 */}
      <input
        type="text"
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder={t.categories.namePlaceholder}
        autoFocus
        readOnly={isSubmitting}
        aria-disabled={isSubmitting}
      />
      {/* 沒填時可以用原生 disabled：字只會被使用者在輸入框裡刪掉、或由程式在關掉表單的同時清空，
          焦點在這顆按鈕上的時候它不會變成停用 */}
      <button
        type="submit"
        className="btn btn-sm btn-primary"
        aria-disabled={isSubmitting}
        disabled={!name.trim()}
      >
        {isSubmitting ? t.common.loading : t.categories.add}
      </button>
      <button type="button" className="btn btn-sm" onClick={handleCancel} disabled={isSubmitting}>
        {t.categories.cancel}
      </button>
      {failure && (
        <span
          className={warning ? "category-add-error warning" : "category-add-error"}
          role={warning ? "status" : "alert"}
        >
          {failure.message}
        </span>
      )}
    </form>
  );
}
