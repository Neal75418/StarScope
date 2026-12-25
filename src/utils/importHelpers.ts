/**
 * 匯入儲存庫的解析與驗證工具。
 */

export interface ParsedRepo {
  owner: string;
  name: string;
  fullName: string;
  /** uncertain：等不到回應，不確定有沒有加入（伺服器可能晚一點才做完），不算失敗 */
  status: "pending" | "importing" | "success" | "error" | "skipped" | "uncertain";
  /** 那一列的說明（error 與 uncertain 才有），app 自己的句子，不是後端原字 */
  error?: string;
}

export interface ImportResult {
  total: number;
  success: number;
  skipped: number;
  failed: number;
  uncertain: number;
}

/**
 * GitHub 帳號（使用者或組織）：英數字開頭、39 字以內。跟後端的 GITHUB_USERNAME_PATTERN 差兩處：開頭一定要是英數字
 * （貼上的路徑如 _site/index 不算），中間可以有點（送出後由後端擋）。
 */
export function isValidGitHubOwner(owner: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,38}$/.test(owner);
}

/**
 * Repo 名稱：比帳號寬，可以用點、底線、連字號開頭，長度到 100。字元與長度跟後端的 GITHUB_REPO_NAME_PATTERN、
 * MAX_REPO_NAME_LENGTH 一致。`.` 與 `..` 後端收，這裡不收：放進 GitHub 的網址會被當成路徑的一部分，問的不是任何 repo；
 * 貼上的相對路徑（src/..）也是這個形狀。
 */
export function isValidGitHubRepoName(name: string): boolean {
  return /^[a-zA-Z0-9._-]{1,100}$/.test(name) && name !== "." && name !== "..";
}

/**
 * 解析 GitHub repo URL 或 owner/name 格式。
 */
export function parseRepoString(input: string): { owner: string; name: string } | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  // 嘗試 URL 格式：https://github.com/owner/repo，後面可以接 /…、?…、#…
  const urlMatch = trimmed.match(/github\.com\/([^/]+)\/([^/\s?#]+)/i);
  if (urlMatch) {
    const owner = urlMatch[1];
    const name = urlMatch[2].replace(/\.git$/, "");
    if (isValidGitHubOwner(owner) && isValidGitHubRepoName(name)) {
      return { owner, name };
    }
    return null;
  }

  // 嘗試 owner/repo 格式
  const slashMatch = trimmed.match(/^([^/\s]+)\/([^/\s]+)$/);
  if (slashMatch) {
    const owner = slashMatch[1];
    const name = slashMatch[2];
    if (isValidGitHubOwner(owner) && isValidGitHubRepoName(name)) {
      return { owner, name };
    }
  }

  return null;
}

/**
 * 從列表中移除重複的儲存庫（不分大小寫）。
 */
export function removeDuplicates(repos: ParsedRepo[]): ParsedRepo[] {
  const seen = new Set<string>();
  return repos.filter((r) => {
    const key = r.fullName.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * 把 CSV 切成列與欄：雙引號包住的欄位裡可以有逗號與換行，欄位裡的雙引號寫成兩個（RFC 4180）。
 * 只有欄位開頭的雙引號會包住欄位，欄位中間的照字面；引號到檔尾都沒關上時，後面的內容都算在那一欄。
 * 只用 \n 換列，CRLF 的 \r 留在欄位結尾，由呼叫端 trim 掉。
 */
function splitCSVRecords(content: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;
  let atFieldStart = true;

  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (quoted) {
      if (ch !== '"') {
        field += ch;
      } else if (content[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        quoted = false;
      }
    } else if (ch === '"' && atFieldStart) {
      quoted = true;
      atFieldStart = false;
    } else if (ch === "," || ch === "\n") {
      record.push(field);
      field = "";
      atFieldStart = true;
      if (ch === "\n") {
        records.push(record);
        record = [];
      }
    } else {
      field += ch;
      atFieldStart = false;
    }
  }
  record.push(field);
  records.push(record);
  return records;
}

/**
 * 標題列：趨勢匯出的 rank,full_name，或第一欄是 owner、repo、full_name 而且有一欄含 name 或 repo。
 * 第一欄不符就不是，不能只憑後面的欄判斷：沒有標題列的檔第一列就是資料，後面的欄有 repo 擁有者寫的說明，什麼字都可能出現。
 * 第一欄是 owner、repo、full_name 的資料列被認成標題時，只會略過那一列、之後不再照趨勢匯出讀，不會多加儲存庫。
 */
function isHeaderRow(lowerCells: string[]): boolean {
  if (lowerCells[0] === "rank") return lowerCells[1] === "full_name";
  return (
    ["owner", "repo", "full_name"].includes(lowerCells[0]) &&
    lowerCells.some((cell) => cell.includes("name") || cell.includes("repo"))
  );
}

/** 一列的前兩欄：owner、repo 兩欄，或第一欄是 owner/repo、URL。 */
function parseFirstTwoCells(cells: string[]): { owner: string; name: string } | null {
  if (cells.length >= 2 && isValidGitHubOwner(cells[0]) && isValidGitHubRepoName(cells[1])) {
    return { owner: cells[0], name: cells[1] };
  }
  return parseRepoString(cells[0]);
}

/**
 * 將 CSV 內容解析為儲存庫列表。
 *
 * 照 CSV 的引號切欄：StarScope 匯出的 description 是 repo 擁有者在 GitHub 上填的，裡面的換行
 * 若被當成換列，換行後面的 owner/repo 就會被加入（連結 GitHub 時還會加星）。
 *
 * 每一列只讀前兩欄，標題列略過：讀到後面的欄就可能讀到說明，說明裡的 owner/repo 或 GitHub 網址
 * 會被當成要加入的儲存庫。追蹤清單匯出的第一欄就是 full_name；趨勢匯出的第一欄是排名，
 * 在它的標題列之後、下一個標題列之前，前兩欄讀不出來而第一欄是數字的列改讀第二欄的 full_name。
 */
export function parseCSV(content: string): ParsedRepo[] {
  const repos: ParsedRepo[] = [];
  let inTrendsExport = false;

  for (const record of splitCSVRecords(content)) {
    const cells = record.map((cell) => cell.trim().replace(/^["']|["']$/g, ""));
    const lowerCells = cells.map((cell) => cell.toLowerCase());
    if (isHeaderRow(lowerCells)) {
      inTrendsExport = lowerCells[0] === "rank";
      continue;
    }

    const parsed =
      parseFirstTwoCells(cells) ??
      (inTrendsExport && /^\d+$/.test(cells[0]) ? parseRepoString(cells[1] ?? "") : null);
    if (parsed) {
      repos.push({
        owner: parsed.owner,
        name: parsed.name,
        fullName: `${parsed.owner}/${parsed.name}`,
        status: "pending",
      });
    }
  }

  return repos;
}

/**
 * 從一個 JSON 項目取出 owner 與 name；取不出來回 null。
 */
function parseRepoItem(item: unknown): { owner: string; name: string } | null {
  if (typeof item === "string") {
    return parseRepoString(item);
  } else if (typeof item === "object" && item !== null) {
    const obj = item as Record<string, unknown>;

    if (typeof obj.owner === "string" && typeof obj.name === "string") {
      const owner = obj.owner;
      const name = obj.name;
      if (isValidGitHubOwner(owner) && isValidGitHubRepoName(name)) {
        return { owner, name };
      }
    } else if (typeof obj.full_name === "string") {
      return parseRepoString(obj.full_name);
    } else if (typeof obj.fullName === "string") {
      return parseRepoString(obj.fullName);
    } else if (typeof obj.url === "string") {
      return parseRepoString(obj.url);
    }
  }
  return null;
}

/**
 * 將 JSON 內容解析為儲存庫列表。
 */
export function parseJSON(content: string): ParsedRepo[] {
  try {
    const data: unknown = JSON.parse(content);
    const repos: ParsedRepo[] = [];

    // StarScope 匯出格式外層包裝：{ repos: [...] }
    const unwrapped =
      !Array.isArray(data) &&
      typeof data === "object" &&
      data !== null &&
      Array.isArray((data as Record<string, unknown>).repos)
        ? (data as Record<string, unknown>).repos
        : data;

    // 處理字串陣列或物件陣列
    const items = Array.isArray(unwrapped) ? unwrapped : [unwrapped];

    for (const item of items) {
      const parsed = parseRepoItem(item);

      if (parsed) {
        repos.push({
          owner: parsed.owner,
          name: parsed.name,
          fullName: `${parsed.owner}/${parsed.name}`,
          status: "pending",
        });
      }
    }

    return repos;
  } catch {
    return [];
  }
}

/**
 * 依副檔名或自動偵測格式來解析儲存庫內容。
 */
export function parseRepositories(content: string, filename?: string): ParsedRepo[] {
  const trimmed = content.trim();
  if (!trimmed) return [];

  if (filename) {
    if (filename.endsWith(".json")) {
      return parseJSON(content);
    } else if (filename.endsWith(".csv") || filename.endsWith(".txt")) {
      return parseCSV(content);
    }
  }

  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    return parseJSON(content);
  } else {
    return parseCSV(content);
  }
}
