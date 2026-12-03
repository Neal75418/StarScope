/**
 * 新增分類的表單。
 */

import { useState } from "react";
import type { SyntheticEvent } from "react";
import { interpolate, useI18n } from "../../i18n";
import type { CategoryWriteResult } from "../../hooks/useCategoryTree";
import { describeWriteFailure, failureTone } from "../../utils/writeFailure";
import type { FailureNotice } from "../../utils/writeFailure";

interface CategoryAddFormProps {
  onSubmit: (name: string) => Promise<CategoryWriteResult>;
  onCancel: () => void;
}

export function CategoryAddForm({ onSubmit, onCancel }: CategoryAddFormProps) {
  const { t } = useI18n();
  const [name, setName] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [failure, setFailure] = useState<FailureNotice | null>(null);

  const handleSubmit = async (e: SyntheticEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (isSubmitting || !trimmed) return;

    setIsSubmitting(true);
    setFailure(null);
    // 說沒加入、為什麼；逾時只是不確定（伺服器可能已經建好了，再按會多一個同名的），用警告
    const describe = (error: unknown) => {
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
    <form className="category-add-form" onSubmit={handleSubmit}>
      <input
        type="text"
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder={t.categories.namePlaceholder}
        autoFocus
        disabled={isSubmitting}
      />
      <button
        type="submit"
        className="btn btn-sm btn-primary"
        disabled={isSubmitting || !name.trim()}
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
