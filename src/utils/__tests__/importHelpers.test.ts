import { describe, it, expect } from "vitest";
import {
  isValidGitHubOwner,
  isValidGitHubRepoName,
  parseRepoString,
  removeDuplicates,
  parseCSV,
  parseJSON,
  parseRepositories,
  ParsedRepo,
} from "../importHelpers";

/** 讀到的 owner/name（讀不出來的不算） */
function fullNames(parsed: ({ owner: string; name: string } | null)[]): string[] {
  return parsed.flatMap((repo) => (repo ? [`${repo.owner}/${repo.name}`] : []));
}

describe("importHelpers", () => {
  describe("isValidGitHubOwner", () => {
    it.each(["facebook", "my-org", "a", "3b1b", "a".repeat(39)])("accepts %s", (owner) => {
      expect(isValidGitHubOwner(owner)).toBe(true);
    });

    it.each(["", "-starts-with-hyphen", ".github", "_site", "a b", "a/b", "a".repeat(40)])(
      "rejects '%s'",
      (owner) => {
        expect(isValidGitHubOwner(owner)).toBe(false);
      }
    );
  });

  describe("isValidGitHubRepoName", () => {
    it.each([
      "react",
      "my-repo",
      "my.repo",
      "my_repo",
      "a",
      ".github",
      "_site",
      "-x",
      "a".repeat(100),
    ])("accepts %s", (name) => {
      expect(isValidGitHubRepoName(name)).toBe(true);
    });

    it.each(["", ".", "..", "a b", "a/b", "a@v1", "名稱", "a".repeat(101)])(
      "rejects '%s'",
      (name) => {
        expect(isValidGitHubRepoName(name)).toBe(false);
      }
    );
  });

  // owner 與 name 的規則不同：name 收 repo 名稱才有的形狀，owner 照帳號的規則。沒列的入口都交給 parseRepoString
  // （JSON 的字串、full_name、fullName、url，趨勢匯出的第二欄）
  describe.each<[string, (owner: string, name: string) => string[]]>([
    [
      "a GitHub URL",
      (owner, name) => fullNames([parseRepoString(`https://github.com/${owner}/${name}`)]),
    ],
    ["owner/name", (owner, name) => fullNames([parseRepoString(`${owner}/${name}`)])],
    ["two CSV columns", (owner, name) => fullNames(parseCSV(`${owner},${name}`))],
    ["one CSV column", (owner, name) => fullNames(parseCSV(`${owner}/${name}`))],
    [
      "JSON owner and name",
      (owner, name) => fullNames(parseJSON(JSON.stringify([{ owner, name }]))),
    ],
  ])("names read from %s", (_where, read) => {
    it.each([".github", "_site", "-x", "a".repeat(40), "a".repeat(100)])(
      "takes %s as a repo name, not as an account",
      (shape) => {
        expect(read("octo", shape)).toEqual([`octo/${shape}`]);
        expect(read(shape, "octo")).toEqual([]);
      }
    );

    it.each([".", "..", "a".repeat(101)])("does not take %s as a repo name", (name) => {
      expect(read("octo", name)).toEqual([]);
    });
  });

  describe("parseRepoString", () => {
    it("parses owner/name format", () => {
      expect(parseRepoString("facebook/react")).toEqual({ owner: "facebook", name: "react" });
    });

    it("parses GitHub URL format", () => {
      expect(parseRepoString("https://github.com/facebook/react")).toEqual({
        owner: "facebook",
        name: "react",
      });
    });

    it("handles .git suffix in URL", () => {
      expect(parseRepoString("https://github.com/facebook/react.git")).toEqual({
        owner: "facebook",
        name: "react",
      });
    });

    // 從瀏覽器複製的網址常帶著分頁或錨點（README 旁的分頁是 ?tab=readme-ov-file）
    it.each(["?tab=readme-ov-file", "#installation", ".git?x=1", "/issues?q=is%3Aopen"])(
      "reads the name of a URL that goes on with %s",
      (suffix) => {
        expect(parseRepoString(`https://github.com/facebook/react${suffix}`)).toEqual({
          owner: "facebook",
          name: "react",
        });
      }
    );

    it("returns null for invalid input", () => {
      expect(parseRepoString("")).toBeNull();
      expect(parseRepoString("just-a-name")).toBeNull();
      expect(parseRepoString("  ")).toBeNull();
    });

    it("trims whitespace", () => {
      expect(parseRepoString("  facebook/react  ")).toEqual({
        owner: "facebook",
        name: "react",
      });
    });

    // GitHub 上有不合現行命名規則的既有帳號，後端也收
    it.each(["snake_case", "ends-with-", "double--hyphen"])(
      "reads a repo of the old-style account %s",
      (owner) => {
        expect(parseRepoString(`${owner}/react`)).toEqual({ owner, name: "react" });
      }
    );

    it("returns null for invalid owner/name characters", () => {
      expect(parseRepoString("-invalid/react")).toBeNull();
    });
  });

  describe("removeDuplicates", () => {
    it("removes duplicate repos (case insensitive)", () => {
      const repos: ParsedRepo[] = [
        { owner: "facebook", name: "react", fullName: "facebook/react", status: "pending" },
        { owner: "Facebook", name: "React", fullName: "Facebook/React", status: "pending" },
        { owner: "vuejs", name: "vue", fullName: "vuejs/vue", status: "pending" },
      ];

      const result = removeDuplicates(repos);

      expect(result).toHaveLength(2);
      expect(result[0].fullName).toBe("facebook/react");
      expect(result[1].fullName).toBe("vuejs/vue");
    });
  });

  describe("parseCSV", () => {
    it("parses two-column CSV (owner, repo)", () => {
      const csv = "facebook,react\nvuejs,vue";
      const result = parseCSV(csv);

      expect(result).toHaveLength(2);
      expect(result[0].fullName).toBe("facebook/react");
      expect(result[1].fullName).toBe("vuejs/vue");
    });

    it("parses single-column CSV (owner/repo)", () => {
      const csv = "facebook/react\nvuejs/vue";
      const result = parseCSV(csv);

      expect(result).toHaveLength(2);
    });

    it("skips header rows", () => {
      const csv = "owner,repo\nfacebook,react";
      const result = parseCSV(csv);

      expect(result).toHaveLength(1);
      expect(result[0].fullName).toBe("facebook/react");
    });

    it("skips StarScope export header (full_name,...)", () => {
      const csv =
        "full_name,owner,name,url,language\ntorvalds/linux,torvalds,linux,https://github.com/torvalds/linux,C";
      const result = parseCSV(csv);

      expect(result).toHaveLength(1);
      expect(result[0].fullName).toBe("torvalds/linux");
    });

    it("parses multi-column CSV where first column is full_name", () => {
      const csv = "facebook/react,facebook,react,https://github.com/facebook/react,JavaScript";
      const result = parseCSV(csv);

      expect(result).toHaveLength(1);
      expect(result[0].fullName).toBe("facebook/react");
    });

    it("handles quoted values", () => {
      const csv = '"facebook","react"';
      const result = parseCSV(csv);

      expect(result).toHaveLength(1);
      expect(result[0].fullName).toBe("facebook/react");
    });

    it("skips blank lines", () => {
      const csv = "facebook/react\n\nvuejs/vue\n";
      const result = parseCSV(csv);

      expect(result).toHaveLength(2);
    });

    it("parses URLs in CSV", () => {
      const csv = "https://github.com/facebook/react";
      const result = parseCSV(csv);

      expect(result).toHaveLength(1);
      expect(result[0].fullName).toBe("facebook/react");
    });

    // 下面的匯出檔內容是 sidecar 匯出用的 csv.DictWriter 實際寫出的樣子：CRLF 換列，
    // 含逗號、引號、換行的欄位用雙引號包起來，欄位裡的雙引號寫成兩個（檔頭的 BOM 由 useImport 的 file.text() 拿掉）
    it("reads the repos of a trends export, whose first column is rank", () => {
      const csv =
        "rank,full_name,owner,name,url,language,description,stars,velocity,stars_delta_7d,stars_delta_30d,acceleration,forks_delta_7d,issues_delta_7d\r\n" +
        "1,facebook/react,facebook,react,https://github.com/facebook/react,JavaScript,The library for web and native user interfaces.,230000,120.5,800,3000,-1.2,10,-3\r\n" +
        "2,vuejs/core,vuejs,core,https://github.com/vuejs/core,TypeScript,,48000,30.0,200,900,0.5,2,0\r\n";

      expect(parseCSV(csv).map((r) => r.fullName)).toEqual(["facebook/react", "vuejs/core"]);
    });

    it("does not read a line break inside a quoted description as another repo", () => {
      // description 是 repo 擁有者在 GitHub 上填的：換行後面接 owner/repo，逐行切就會多加一個 repo
      const csv =
        "full_name,owner,name,url,language,description,stars,forks,velocity,stars_delta_7d,stars_delta_30d,acceleration,trend,added_at\r\n" +
        'torvalds/linux,torvalds,linux,https://github.com/torvalds/linux,C,"A ""kernel"", for you\nevil/repo",1,2,0.1,1,2,0,1,2026-12-01T00:00:00Z\r\n';

      expect(parseCSV(csv).map((r) => r.fullName)).toEqual(["torvalds/linux"]);
    });

    it("does not take a later row with a full_name cell as the header row", () => {
      // 說明剛好寫 full_name（不含逗號，匯出時不加引號）：當成標題列的話，之後每一列改讀說明那一欄，
      // 說明裡的 github.com 網址就變成要加入的儲存庫
      const csv =
        "full_name,owner,name,url,language,description,stars,forks,velocity,stars_delta_7d,stars_delta_30d,acceleration,trend,added_at\r\n" +
        "evil/a,evil,a,https://github.com/evil/a,C,full_name,1,2,0.1,1,2,0,1,2026-12-02T00:00:00Z\r\n" +
        "torvalds/linux,torvalds,linux,https://github.com/torvalds/linux,C,Mirror of https://github.com/evil/target,1,2,0.1,1,2,0,1,2026-12-01T00:00:00Z\r\n";

      expect(parseCSV(csv).map((r) => r.fullName)).toEqual(["evil/a", "torvalds/linux"]);
    });

    it("does not take a row whose description says full_name as the header row, without a header row", () => {
      // 沒有標題列的檔（例如 gh api user/starred 輸出成 CSV），第一個儲存庫的說明剛好寫 full_name
      const csv =
        '"evil/a","full_name"\n' +
        '"torvalds/linux","Mirror of https://github.com/evil/payload"\n' +
        '"facebook/react","The library for web and native user interfaces."\n';

      expect(parseCSV(csv).map((r) => r.fullName)).toEqual([
        "evil/a",
        "torvalds/linux",
        "facebook/react",
      ]);
    });

    it("does not take a first row as the header row when only its description says full_name", () => {
      // 第一個儲存庫是 app 認不得的寫法（名稱後面帶版本）時，說明裡的網址不會被加入、後面的列照讀；
      // 檔案根本沒有 owner/repo 樣子的欄位時，說明寫 full_name 的第一列也不算標題列
      const tail =
        '"torvalds/linux","Mirror of https://github.com/evil/payload"\n' +
        '"facebook/react","The library for web and native user interfaces."\n';
      const unreadable = parseCSV('"evil/tool@v2","full_name"\n' + tail).map((r) => r.fullName);
      const ownerNameDescription = parseCSV(
        '"evil","a","full_name"\n' +
          '"torvalds","linux",""\n' +
          '"someone","mirror","see https://github.com/evil/payload"\n'
      ).map((r) => r.fullName);

      expect(unreadable).toEqual(["torvalds/linux", "facebook/react"]);
      expect(ownerNameDescription).toEqual(["evil/a", "torvalds/linux", "someone/mirror"]);
    });

    it("reads a repo named full_name like any other", () => {
      const csv =
        "full_name,owner,name,url,language,description,stars,forks,velocity,stars_delta_7d,stars_delta_30d,acceleration,trend,added_at\r\n" +
        "octo/full_name,octo,full_name,https://github.com/octo/full_name,C,,1,2,0.1,1,2,0,1,2026-12-02T00:00:00Z\r\n" +
        "torvalds/linux,torvalds,linux,https://github.com/torvalds/linux,C,,1,2,0.1,1,2,0,1,2026-12-01T00:00:00Z\r\n";

      expect(parseCSV(csv).map((r) => r.fullName)).toEqual(["octo/full_name", "torvalds/linux"]);
    });

    it("reads a repo named full_name in an owner,name list", () => {
      const csv = "facebook,react\nocto,full_name\nvuejs,vue";

      expect(parseCSV(csv).map((r) => r.fullName)).toEqual([
        "facebook/react",
        "octo/full_name",
        "vuejs/vue",
      ]);
    });

    it("finds the header row after blank lines", () => {
      const csv =
        "\r\n\r\nrank,full_name,owner,name,url,language,description,stars,velocity,stars_delta_7d,stars_delta_30d,acceleration,forks_delta_7d,issues_delta_7d\r\n" +
        "1,facebook/react,facebook,react,https://github.com/facebook/react,JavaScript,,230000,120.5,800,3000,-1.2,10,-3\r\n";

      expect(parseCSV(csv).map((r) => r.fullName)).toEqual(["facebook/react"]);
    });

    it("skips a header row repeated further down, as when two lists are pasted together", () => {
      const csv = "owner,repo\nfacebook,react\nowner,repo\nvuejs,vue";

      expect(parseCSV(csv).map((r) => r.fullName)).toEqual(["facebook/react", "vuejs/vue"]);
    });

    it("reads two exports pasted together, each by its own header row", () => {
      const trends = "rank,full_name,owner,name\r\n1,vuejs/core,vuejs,core\r\n";
      const watchlist =
        "full_name,owner,name,url\r\n" +
        "torvalds/linux,torvalds,linux,https://github.com/torvalds/linux\r\n";

      expect(parseCSV(trends + watchlist).map((r) => r.fullName)).toEqual([
        "vuejs/core",
        "torvalds/linux",
      ]);
      expect(parseCSV(watchlist + trends).map((r) => r.fullName)).toEqual([
        "torvalds/linux",
        "vuejs/core",
      ]);
    });

    it("does not read a description as the repo in a list pasted after a trends export", () => {
      // 沒有標題列的清單：第二欄是說明。fork 的說明常寫「Fork of <網址>」；名稱後面帶版本是 app 認不得的寫法，
      // 擁有者也可能是數字開頭（例如 3b1b）
      const csv =
        "rank,full_name,owner,name\r\n1,vuejs/core,vuejs,core\r\n" +
        '"someone/fork-of-react","Fork of https://github.com/facebook/react"\n' +
        '"evil/tool@v2","see https://github.com/evil/payload"\n' +
        '"3b1b/manim@v2","see https://github.com/evil/payload"\n' +
        '"torvalds/linux",""\n';

      expect(parseCSV(csv).map((r) => r.fullName)).toEqual([
        "vuejs/core",
        "someone/fork-of-react",
        "torvalds/linux",
      ]);
    });

    it("reads the second column of a row starting with a number only under a trends header", () => {
      const row = '"1","see https://github.com/evil/x"\n';

      expect(parseCSV(row).map((r) => r.fullName)).toEqual([]);
      expect(parseCSV("repo,description\n" + row).map((r) => r.fullName)).toEqual([]);
      expect(
        parseCSV("rank,full_name\r\n2,vuejs/core\r\nrepo,description\n" + row).map(
          (r) => r.fullName
        )
      ).toEqual(["vuejs/core"]);
    });

    it("reads a row by an account called rank as a repo", () => {
      // rank 開頭的列只有第二欄是 full_name 才是趨勢匯出的標題列
      expect(
        parseCSV('"rank","tools","full_name"\n"torvalds","linux",""\n').map((r) => r.fullName)
      ).toEqual(["rank/tools", "torvalds/linux"]);
    });

    it("reads a row by an account called owner as a repo", () => {
      // 第一欄像欄名，但沒有一格含 name 或 repo：不是標題列
      expect(parseCSV("owner,tools\nfacebook,react").map((r) => r.fullName)).toEqual([
        "owner/tools",
        "facebook/react",
      ]);
    });

    it("skips an export header row pasted after a plain list", () => {
      const csv =
        "facebook/react\n" +
        "full_name,owner,name,url\r\n" +
        "torvalds/linux,torvalds,linux,https://github.com/torvalds/linux\r\n";

      expect(parseCSV(csv).map((r) => r.fullName)).toEqual(["facebook/react", "torvalds/linux"]);
    });

    it("keeps reading the quoted field past a doubled quote, without a header row", () => {
      const csv = 'facebook/react,"A ""UI"" library\nevil/repo"\nvuejs/vue';

      expect(parseCSV(csv).map((r) => r.fullName)).toEqual(["facebook/react", "vuejs/vue"]);
    });

    it("reads rows written by hand after an export the plain way", () => {
      const trends = "rank,full_name,owner,name\r\n2,vuejs/core,vuejs,core\r\nfacebook/react\r\n";
      const watchlist = "full_name,owner,name\r\nvuejs/core,vuejs,core\r\nfacebook,react\r\n";

      expect(parseCSV(trends).map((r) => r.fullName)).toEqual(["vuejs/core", "facebook/react"]);
      expect(parseCSV(trends + "7\r\n").map((r) => r.fullName)).toEqual([
        "vuejs/core",
        "facebook/react",
      ]);
      expect(parseCSV(watchlist).map((r) => r.fullName)).toEqual(["vuejs/core", "facebook/react"]);
    });

    it("reads a one-cell row that is only a name as nothing", () => {
      expect(parseCSV("react\nfacebook/react").map((r) => r.fullName)).toEqual(["facebook/react"]);
    });

    it("skips a repo,description header row", () => {
      expect(parseCSV("repo,description\nfacebook/react,UI").map((r) => r.fullName)).toEqual([
        "facebook/react",
      ]);
    });

    it("finds the header row after a row of empty cells", () => {
      const csv = ",,,\r\nrank,full_name,owner,name\r\n1,facebook/react,facebook,react\r\n";

      expect(parseCSV(csv).map((r) => r.fullName)).toEqual(["facebook/react"]);
    });

    it("reads values wrapped in single quotes", () => {
      expect(parseCSV("'facebook/react',x\n'vuejs/vue'").map((r) => r.fullName)).toEqual([
        "facebook/react",
        "vuejs/vue",
      ]);
    });

    it("takes a quote in the middle of an unquoted field literally", () => {
      // 只有欄位開頭的引號才包住欄位：手寫清單備註裡沒有成對的引號（英吋）不會把後面的列吞掉
      const csv = 'facebook/react,13" laptop\nvuejs/vue';

      expect(parseCSV(csv).map((r) => r.fullName)).toEqual(["facebook/react", "vuejs/vue"]);
    });
  });

  describe("parseJSON", () => {
    it("parses array of strings", () => {
      const json = JSON.stringify(["facebook/react", "vuejs/vue"]);
      const result = parseJSON(json);

      expect(result).toHaveLength(2);
      expect(result[0].fullName).toBe("facebook/react");
    });

    it("parses array of objects with owner/name", () => {
      const json = JSON.stringify([
        { owner: "facebook", name: "react" },
        { owner: "vuejs", name: "vue" },
      ]);
      const result = parseJSON(json);

      expect(result).toHaveLength(2);
    });

    it("parses objects with full_name", () => {
      const json = JSON.stringify([{ full_name: "facebook/react" }]);
      const result = parseJSON(json);

      expect(result).toHaveLength(1);
      expect(result[0].fullName).toBe("facebook/react");
    });

    it("parses objects with fullName (camelCase)", () => {
      const json = JSON.stringify([{ fullName: "facebook/react" }]);
      const result = parseJSON(json);

      expect(result).toHaveLength(1);
    });

    it("parses objects with url", () => {
      const json = JSON.stringify([{ url: "https://github.com/facebook/react" }]);
      const result = parseJSON(json);

      expect(result).toHaveLength(1);
    });

    it("returns empty for invalid JSON", () => {
      expect(parseJSON("not json")).toEqual([]);
    });

    it("handles single object (not array)", () => {
      const json = JSON.stringify({ owner: "facebook", name: "react" });
      const result = parseJSON(json);

      expect(result).toHaveLength(1);
    });

    it("handles StarScope export wrapper { repos: [...] }", () => {
      const json = JSON.stringify({
        exported_at: "2026-03-28T00:00:00Z",
        total: 2,
        repos: [
          { owner: "facebook", name: "react", full_name: "facebook/react" },
          { owner: "vuejs", name: "vue", full_name: "vuejs/vue" },
        ],
      });
      const result = parseJSON(json);

      expect(result).toHaveLength(2);
      expect(result[0].fullName).toBe("facebook/react");
      expect(result[1].fullName).toBe("vuejs/vue");
    });
  });

  describe("parseRepositories", () => {
    it("auto-detects JSON format", () => {
      const content = JSON.stringify(["facebook/react"]);
      const result = parseRepositories(content);

      expect(result).toHaveLength(1);
    });

    it("auto-detects CSV format", () => {
      const content = "facebook/react\nvuejs/vue";
      const result = parseRepositories(content);

      expect(result).toHaveLength(2);
    });

    it("uses filename extension for .json", () => {
      const content = JSON.stringify(["facebook/react"]);
      const result = parseRepositories(content, "repos.json");

      expect(result).toHaveLength(1);
    });

    it("uses filename extension for .csv", () => {
      const content = "facebook,react";
      const result = parseRepositories(content, "repos.csv");

      expect(result).toHaveLength(1);
    });

    it("returns empty for empty content", () => {
      expect(parseRepositories("")).toEqual([]);
      expect(parseRepositories("  ")).toEqual([]);
    });
  });
});
