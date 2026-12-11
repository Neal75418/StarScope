/**
 * 警示規則建立 / 編輯表單元件。
 */

import { useState } from "react";
import type { SyntheticEvent } from "react";
import type {
  AlertOperator,
  AlertRuleCreate,
  SignalTypeInfo,
  RepoWithSignals,
} from "../../api/client";
import { useI18n } from "../../i18n";
import { useAlertRuleFormValidation } from "../../hooks/useAlertRuleFormValidation";
import { useFocusRescue } from "../../hooks/useFocusRescue";
import { getSignalTypeLabel as getSignalTypeLabelUtil } from "../../utils/signalTypeHelpers";

interface AlertRuleFormProps {
  /** 只在掛上時讀一次。要換成別條規則的內容，父元件換 key 重新掛上 */
  initialData: AlertRuleCreate;
  signalTypes: SignalTypeInfo[];
  repos: RepoWithSignals[];
  isSubmitting: boolean;
  isEditMode?: boolean;
  /** 編輯中的規則：表單關掉（存好或取消）時焦點回到那一列的「編輯」 */
  editingRuleId?: number;
  onSubmit: (rule: AlertRuleCreate) => Promise<boolean>;
  onCancel: () => void;
}

const DEFAULT_ENABLED = true;

const OPERATORS: { value: AlertOperator; label: string }[] = [
  { value: ">", label: ">" },
  { value: "<", label: "<" },
  { value: ">=", label: ">=" },
  { value: "<=", label: "<=" },
  { value: "==", label: "==" },
];

export function AlertRuleForm({
  initialData,
  signalTypes,
  repos,
  isSubmitting,
  isEditMode = false,
  editingRuleId,
  onSubmit,
  onCancel,
}: AlertRuleFormProps) {
  const { t } = useI18n();
  // 表單關掉時焦點若在裡面，回到打開它的按鈕；那一列已經不在（編輯中被別的操作弄不見）就落到警報區塊的標題
  const rescueRef = useFocusRescue<HTMLFormElement>({
    to: [editingRuleId === undefined ? "@alert-create" : `@alert-edit-${editingRuleId}`, "region"],
  });
  const [rule, setRule] = useState<AlertRuleCreate>(initialData);
  const [thresholdInput, setThresholdInput] = useState(String(initialData.threshold));
  const [applyToAll, setApplyToAll] = useState(initialData.repo_id === undefined);
  const { validate } = useAlertRuleFormValidation(rule, applyToAll);
  const [validationError, setValidationError] = useState<string | null>(null);

  const handleSubmit = async (e: SyntheticEvent) => {
    e.preventDefault();
    // 送出中送出鈕只標 aria-disabled（見下方），在欄位裡按 Enter 或再按送出鈕都還會送出表單，在這裡擋
    if (isSubmitting) return;

    const validationResult = validate();
    if (!validationResult.valid) {
      setValidationError(validationResult.error ?? t.common.error);
      return;
    }
    setValidationError(null);

    const parsedThreshold = parseFloat(thresholdInput);
    if (isNaN(parsedThreshold)) {
      setValidationError(t.settings.alerts.form.invalidThreshold);
      return;
    }

    const ruleData: AlertRuleCreate = {
      ...rule,
      name: rule.name.trim(),
      threshold: parsedThreshold,
      repo_id: applyToAll ? undefined : rule.repo_id,
    };

    const success = await onSubmit(ruleData);
    if (success) {
      // 父元件負責關閉表單；重新開啟時表單重新掛上，讀新的 initialData
      onCancel();
    }
  };

  return (
    // 可以給焦點：按「建立警報」之後落在表單本身。有名稱才是 form landmark，報讀念得出是哪一個表單
    <form
      className="alert-rule-form"
      onSubmit={handleSubmit}
      ref={rescueRef}
      tabIndex={-1}
      aria-label={
        isEditMode ? t.settings.alerts.form.editLabel : t.settings.alerts.form.createLabel
      }
      data-focus-name="alert-form"
    >
      <div className="form-row">
        <div className="form-group">
          <label htmlFor="alert-rule-name">{t.settings.alerts.form.name}</label>
          <input
            id="alert-rule-name"
            type="text"
            value={rule.name}
            onChange={(e) => setRule({ ...rule, name: e.target.value })}
            placeholder={t.settings.alerts.form.namePlaceholder}
            required
          />
        </div>
      </div>

      <div className="form-row">
        <div className="form-group">
          <label htmlFor="alert-rule-description">{t.settings.alerts.form.description}</label>
          <textarea
            id="alert-rule-description"
            value={rule.description ?? ""}
            onChange={(e) => setRule({ ...rule, description: e.target.value || undefined })}
            placeholder={t.settings.alerts.form.descriptionPlaceholder}
            rows={2}
            className="alert-rule-description-textarea"
          />
        </div>
      </div>

      <div className="form-row">
        <div className="form-group">
          <label htmlFor="alert-rule-signal">{t.settings.alerts.form.condition}</label>
          <select
            id="alert-rule-signal"
            value={rule.signal_type}
            onChange={(e) => setRule({ ...rule, signal_type: e.target.value })}
          >
            {signalTypes.map((type) => (
              <option key={type.type} value={type.type}>
                {getSignalTypeLabelUtil(type.type, signalTypes, t.settings.alerts.conditions)}
              </option>
            ))}
          </select>
        </div>
        <div className="form-group form-group-small form-group-no-label">
          <select
            aria-label={t.settings.alerts.form.operator}
            value={rule.operator}
            onChange={(e) => setRule({ ...rule, operator: e.target.value as AlertOperator })}
          >
            {OPERATORS.map((op) => (
              <option key={op.value} value={op.value}>
                {op.label}
              </option>
            ))}
          </select>
        </div>
        <div className="form-group form-group-small">
          <label htmlFor="alert-rule-threshold">{t.settings.alerts.form.threshold}</label>
          <input
            id="alert-rule-threshold"
            type="number"
            value={thresholdInput}
            onChange={(e) => {
              setThresholdInput(e.target.value);
              const parsed = parseFloat(e.target.value);
              if (Number.isFinite(parsed)) {
                setRule((r) => ({ ...r, threshold: parsed }));
              }
            }}
            step="any"
            required
          />
        </div>
      </div>

      <div className="form-group">
        <label>{t.settings.alerts.form.repos}</label>
        <div className="repo-select-options">
          <label className="radio-option">
            <input
              type="radio"
              name="repoScope"
              checked={applyToAll}
              onChange={() => {
                setApplyToAll(true);
                setRule({ ...rule, repo_id: undefined });
              }}
            />
            {t.settings.alerts.form.allRepos}
          </label>
          <label className="radio-option">
            <input
              type="radio"
              name="repoScope"
              checked={!applyToAll}
              onChange={() => setApplyToAll(false)}
            />
            {t.settings.alerts.form.selectedRepos}
          </label>
        </div>
        {!applyToAll && (
          <select
            aria-label={t.settings.alerts.form.selectedRepos}
            value={rule.repo_id ?? ""}
            onChange={(e) =>
              setRule({ ...rule, repo_id: e.target.value ? parseInt(e.target.value) : undefined })
            }
            className="repo-select"
          >
            <option value="">--</option>
            {repos.map((repo) => (
              <option key={repo.id} value={repo.id}>
                {repo.full_name}
              </option>
            ))}
          </select>
        )}
      </div>

      <div className="form-group">
        <label className="checkbox-option">
          <input
            type="checkbox"
            checked={rule.enabled ?? DEFAULT_ENABLED}
            onChange={(e) => setRule({ ...rule, enabled: e.target.checked })}
          />
          {t.settings.alerts.form.enabled}
        </label>
      </div>

      {validationError && (
        <div className="form-error" role="alert">
          {validationError}
        </div>
      )}

      <div className="form-actions">
        {/* 送出中用 aria-disabled、不用 disabled：按下送出之後焦點在它上面，停用的話焦點會掉到 body，
            失敗時表單留著，焦點也回不來。取消鈕維持 disabled：送出時焦點不在它上面 */}
        <button type="submit" className="btn btn-primary" aria-disabled={isSubmitting}>
          {isSubmitting ? t.common.loading : isEditMode ? t.common.save : t.settings.alerts.create}
        </button>
        <button type="button" className="btn" onClick={onCancel} disabled={isSubmitting}>
          {t.common.cancel}
        </button>
      </div>
    </form>
  );
}
