/**
 * PNG 下載按鈕：將圖表 SVG 轉為 PNG，交給 saveFile 存檔（Tauri 裡是原生另存新檔）。
 */

import { useState, useCallback } from "react";
import type { RefObject } from "react";
import { useI18n } from "../../i18n";
import { saveFile } from "../../utils/saveFile";

// 用 FileReader 而不是 blob.arrayBuffer()：兩者在 WebView 裡都有，但測試用的 jsdom 只有前者
function blobToBytes(blob: Blob): Promise<Uint8Array<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

interface ChartDownloadButtonProps {
  chartRef: RefObject<HTMLDivElement | null>;
  /**
   * 畫在畫面上的那張圖：內容換了（換指標、圖表類型、範圍、資料）就給另一個物件，「下載失敗」只留在當時那張圖旁邊。
   * null＝沒有圖（骨架、讀不到、沒有資料），沒有東西可存
   */
  chart: object | null;
}

export function ChartDownloadButton({ chartRef, chart }: ChartDownloadButtonProps) {
  const { t } = useI18n();
  // 下載失敗的是哪一張圖
  const [failedChart, setFailedChart] = useState<object | null>(null);
  // 圖不在畫面上時（例如換範圍後新的圖還在讀）收掉上次的失敗
  if (chart === null && failedChart !== null) setFailedChart(null);

  const handleDownload = useCallback(() => {
    setFailedChart(null);
    // 失敗可能在存檔對話框關掉之後才知道，那時畫面上可能已經是別張圖：記按下去時的那張
    const setError = () => setFailedChart(chart);

    const container = chartRef.current;
    if (!container) {
      setError();
      return;
    }

    // 主圖表是 .recharts-wrapper 的直接子元素。圖例的色點也是 svg.recharts-surface，
    // 而且排在前面：直接取第一個 svg 會下載到 14×14 的色點
    const svg =
      container.querySelector<SVGSVGElement>(".recharts-wrapper > svg.recharts-surface") ??
      container.querySelector("svg");
    if (!svg) {
      setError();
      return;
    }

    const svgData = new XMLSerializer().serializeToString(svg);

    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      const w = svg.clientWidth || svg.getBoundingClientRect().width;
      const h = svg.clientHeight || svg.getBoundingClientRect().height;
      canvas.width = w * 2;
      canvas.height = h * 2;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        setError();
        return;
      }

      ctx.scale(2, 2);
      ctx.drawImage(img, 0, 0);

      canvas.toBlob((blob) => {
        if (!blob) {
          setError();
          return;
        }
        // 取消對話框不是錯誤；只有存檔真的失敗才顯示
        void blobToBytes(blob)
          .then((bytes) => saveFile("comparison-chart.png", bytes))
          .catch(() => setError());
      }, "image/png");
    };
    img.onerror = () => setError();
    // data: 而不是 blob:：tauri.conf.json 的 CSP img-src 允許 data:、不允許 blob:，
    // 用 blob: 的話正式版的圖片載入會被擋，只會走到 onerror
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgData)}`;
  }, [chartRef, chart]);

  return (
    <span className="compare-download-wrapper">
      {/* 沒有圖時不接受點擊：aria-disabled 而不是 disabled，換範圍重讀時焦點留在按鈕上 */}
      <button
        className="btn btn-sm compare-download-btn"
        onClick={chart !== null ? handleDownload : undefined}
        aria-disabled={chart === null}
        data-testid="compare-download-btn"
      >
        {t.compare.download}
      </button>
      {failedChart !== null && failedChart === chart && (
        <span className="compare-download-error" role="alert">
          {t.compare.downloadFailed}
        </span>
      )}
    </span>
  );
}
