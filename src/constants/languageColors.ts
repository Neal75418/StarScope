/**
 * GitHub 語言顏色 — 唯一事實來源。
 */

const LANGUAGE_COLORS: Record<string, string> = {
  TypeScript: "#3178c6",
  JavaScript: "#f1e05a",
  Python: "#3572A5",
  Rust: "#dea584",
  Go: "#00ADD8",
  Java: "#b07219",
  "C++": "#f34b7d",
  C: "#555555",
  "C#": "#178600",
  Ruby: "#701516",
  PHP: "#4F5D95",
  Swift: "#F05138",
  Kotlin: "#A97BFF",
  Shell: "#89e051",
  HTML: "#e34c26",
  CSS: "#563d7c",
  SCSS: "#c6538c",
  Vue: "#41b883",
  Svelte: "#ff3e00",
  Dart: "#00B4AB",
  Scala: "#c22d40",
  Elixir: "#6e4a7e",
  Haskell: "#5e5086",
  Lua: "#000080",
  R: "#198CE7",
  Julia: "#a270ba",
  Zig: "#ec915c",
  Perl: "#0298c3",
  "Objective-C": "#438eff",
  Clojure: "#db5855",
  Dockerfile: "#384d54",
  Makefile: "#427819",
  Jupyter: "#DA5B0B",
};

const DEFAULT_COLOR = "#6b7280";

export function getLanguageColor(language: string): string {
  return LANGUAGE_COLORS[language] ?? DEFAULT_COLOR;
}

/** 查表版：未知語言回傳 undefined，讓呼叫端自行決定 fallback（如圓餅圖的分片配色）。 */
export function lookupLanguageColor(language: string): string | undefined {
  return LANGUAGE_COLORS[language];
}
