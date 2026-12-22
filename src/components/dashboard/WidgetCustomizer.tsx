/**
 * Dashboard 小工具自訂。
 * 允許使用者顯示/隱藏各個 Dashboard 區塊，設定持久化至 localStorage。
 */

import { memo, useState, useCallback, useRef } from "react";
import { useI18n } from "../../i18n";
import { useClickOutside } from "../../hooks/useClickOutside";
import { useEscapeKey } from "../../hooks/useEscapeKey";

export type WidgetId =
  | "statsGrid"
  | "signalSpotlight"
  | "weeklySummary"
  // 這個區塊畫的是「每日新增星數」長條圖，id 卻叫 portfolioHistory：它是 localStorage 的識別字，
  // 改名會讓已存的顯示偏好對不上，使用者打開著的區塊會無聲消失
  | "portfolioHistory"
  | "velocityChart"
  | "languageDistribution"
  | "categorySummary"
  | "recentActivity";

export type WidgetVisibility = Record<WidgetId, boolean>;

// key 帶版本號（v2）：loadWidgetVisibility 裡已存的值會蓋過預設值，
// 所以只改 DEFAULT_VISIBILITY 對「曾經打開過這個選單的人」完全沒有作用——widget 的組成大改時
// 要換一把新 key，新的預設值才會生效；這時的重置是正確結果而不是損失。
const STORAGE_KEY = "starscope-dashboard-widgets-v2";

const DEFAULT_VISIBILITY: WidgetVisibility = {
  // 這一排預設關閉，四個數字有三個別處看得到：追蹤數量在 DigestPanel 的狀態列；近 7 天的星數增量在 MoversPanel 的標題
  // （窗口是 7 天時）與每週摘要的標題列；活躍警報數算的是沒確認的警報，鈴鐺的未讀數也是。
  // 只有星星總數儀表板上別處沒有，要看的人自己打開
  statsGrid: false,
  signalSpotlight: true,
  weeklySummary: true,
  portfolioHistory: false,
  velocityChart: false,
  languageDistribution: false,
  categorySummary: false,
  recentActivity: false,
};

export function loadWidgetVisibility(): WidgetVisibility {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_VISIBILITY;
    const saved = JSON.parse(raw) as Partial<Record<WidgetId, unknown>>;
    const visibility = { ...DEFAULT_VISIBILITY };
    // 只收認得的小工具、而且存的是開或關的，其餘用預設值
    for (const id of Object.keys(visibility) as WidgetId[]) {
      const stored = saved[id];
      if (typeof stored === "boolean") visibility[id] = stored;
    }
    return visibility;
  } catch {
    return DEFAULT_VISIBILITY;
  }
}

export function saveWidgetVisibility(visibility: WidgetVisibility): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(visibility));
  } catch {
    // localStorage 不可用時靜默失敗
  }
}

interface Props {
  visibility: WidgetVisibility;
  onChange: (visibility: WidgetVisibility) => void;
}

export const WidgetCustomizer = memo(function WidgetCustomizer({ visibility, onChange }: Props) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  // 在外面按下滑鼠、或 Tab 出去時只收起來：焦點已經往別處去了，不拉回按鈕（同 DropdownMenu）
  useClickOutside(ref, () => setOpen(false), open);
  // 按 Esc 時焦點多半在選單裡的勾選框上，選單一收起來焦點就會掉到 body：交回打開它的按鈕
  const closeAndRefocus = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus();
  }, []);
  useEscapeKey(closeAndRefocus, open);

  const toggle = useCallback(
    (id: WidgetId) => {
      const next = { ...visibility, [id]: !visibility[id] };
      onChange(next);
      saveWidgetVisibility(next);
    },
    [visibility, onChange]
  );

  const widgets: { id: WidgetId; label: string }[] = [
    { id: "signalSpotlight", label: t.dashboard.signals.title },
    { id: "weeklySummary", label: t.dashboard.weekly.title },
    { id: "portfolioHistory", label: t.dashboard.dailyStars.title },
    { id: "velocityChart", label: t.dashboard.velocityDistribution },
    { id: "languageDistribution", label: t.dashboard.languageDistribution.title },
    { id: "categorySummary", label: t.dashboard.categorySummary.title },
    { id: "recentActivity", label: t.dashboard.recentActivity },
    // 放在最後：不打亂其他小工具的順序
    { id: "statsGrid", label: t.dashboard.stats.title },
  ];

  return (
    <div className="widget-customizer" ref={ref}>
      <button
        ref={triggerRef}
        className="widget-customizer-btn"
        onClick={() => setOpen((o) => !o)}
        title={t.dashboard.widgetCustomizer.customize}
        aria-label={t.dashboard.widgetCustomizer.customize}
        aria-expanded={open}
      >
        ⚙
      </button>
      {open && (
        <div
          className="widget-customizer-dropdown"
          role="group"
          aria-label={t.dashboard.widgetCustomizer.title}
        >
          <div className="widget-customizer-title">{t.dashboard.widgetCustomizer.title}</div>
          {widgets.map(({ id, label }) => (
            <label key={id} className="widget-customizer-item">
              <input
                type="checkbox"
                checked={visibility[id]}
                onChange={() => toggle(id)}
                aria-label={label}
              />
              <span>{label}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  );
});
