/**
 * 段二下層：相對成長排行。
 *
 * 列出相對成長最多的前 5 名（只算有上漲的）。相對成長的中位數（算得出來的專案都算，含持平與下跌的）大於 0 時，
 * 前 5 名裡沒到它 10 倍的排在分隔線下面，算雜訊；下跌的收在最下面的折疊區。
 * 標題一定要帶窗口：窗口會隨資料在 1 天與 7 天之間切換（見 utils/movers.ts 的 pickWindow），
 * 而同一頁的週摘要也有「近 7 天新增星數」。不寫窗口的話，兩個窗口可能不同的星數增量看起來像同一個。
 */
import { memo } from "react";
import { useI18n, interpolate } from "../../i18n";
import { formatDelta } from "../../utils/format";
import type { Mover, MoversResult } from "../../utils/movers";

function formatPercent(relative: number): string {
  return `${relative > 0 ? "+" : ""}${(relative * 100).toFixed(2)}%`;
}

const MoverRow = memo(function MoverRow({ mover }: { mover: Mover }) {
  return (
    <div className="mover-row" data-testid="mover-row">
      <span className="mover-name">{mover.repo.full_name}</span>
      <span
        className={`mover-relative ${mover.relative > 0 ? "mover-relative--up" : "mover-relative--down"}`}
      >
        {formatPercent(mover.relative)}
      </span>
      <span className="mover-delta">{formatDelta(mover.delta)}</span>
    </div>
  );
});

export const MoversPanel = memo(function MoversPanel({ result }: { result: MoversResult }) {
  const { t } = useI18n();
  const copy = t.dashboard.movers;

  if (result.window === null) {
    return (
      <section className="dashboard-section movers-panel">
        <h3>{copy.title}</h3>
        <div className="weekly-empty" data-testid="movers-empty">
          {copy.empty}
        </div>
      </section>
    );
  }

  const windowLabel = result.window === 7 ? copy.window7 : copy.window1;
  // 拆成區域變數而不是直接在 filter 裡用 result.threshold!：
  // narrowing 不會穿過閉包作用在物件屬性上，拆出來的區域變數才會被 TS 記住非 null
  const { threshold } = result;
  const above =
    threshold === null ? result.risers : result.risers.filter((m) => m.relative >= threshold);
  const below = threshold === null ? [] : result.risers.filter((m) => m.relative < threshold);

  return (
    <section className="dashboard-section movers-panel">
      <h3 data-testid="movers-title">
        {copy.title}（{windowLabel}）
        {result.totalDelta !== null && (
          <span className="movers-total">
            {" · "}
            {interpolate(copy.total, { delta: formatDelta(result.totalDelta) })}
          </span>
        )}
      </h3>

      {above.map((m) => (
        <MoverRow key={m.repo.full_name} mover={m} />
      ))}

      {below.length > 0 && (
        <div className="movers-divider" data-testid="movers-divider">
          {copy.noise}
        </div>
      )}
      {below.map((m) => (
        <MoverRow key={m.repo.full_name} mover={m} />
      ))}

      {result.fallers.length > 0 && (
        <details className="movers-fallers" data-testid="movers-fallers">
          <summary>{interpolate(copy.fallers, { count: result.fallers.length })}</summary>
          {result.fallers.map((m) => (
            <MoverRow key={m.repo.full_name} mover={m} />
          ))}
        </details>
      )}
    </section>
  );
});
