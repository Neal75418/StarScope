#!/usr/bin/env bash
# commit 前檢查 staged 內容裡「新增」的祕密（由 .husky/pre-commit 與 .husky/pre-merge-commit 呼叫）。
# merge 被擋之後加 --merged-commits 跑，列出是哪幾個 commit 帶進 token（見下面那一段）。
#
# - GitHub token 直接擋：ghp_（classic PAT）、gho_（OAuth：app 的 Device Flow 產生的就是這種）、ghu_、ghs_、ghr_，
#   以及 fine-grained 的 github_pat_。
# - 寫死的 password／api_key／secret 只警告：測試資料與文件範例常長這樣，擋下來誤判太多。
# - 只看新增的行：修補外洩就是刪掉那行，連刪除的行也比對的話，修補本身會被擋。純改名沒有新增的行，不擋。
# - 只印檔名、不印內容：命中的那行就是祕密本身，印出來等於再外洩一次（終端機記錄、IDE 的 commit 視窗）。
# - 已知限制：只認 ASCII 相容的編碼（UTF-8、Big5、Latin-1…），UTF-16／UTF-32 的檔（例如 Windows PowerShell 5.1
#   用 > 重導向寫出來的）裡的 token 看不到。
set -euo pipefail

# 檔名一律當字面路徑：以 : 開頭的是 pathspec magic、含 [ ] * 的是萬用字元，逐檔查的時候會對到別的檔或什麼都對不到
export GIT_LITERAL_PATHSPECS=1

token_pattern='gh[opusr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59}'
credential_pattern="(password|api[_-]?key|secret)[[:space:]]*=[[:space:]]*['\"][^'\"]+['\"]"

# 暫存檔裡就是 staged 的祕密：放在只有自己讀得到的暫存目錄，結束（含 Ctrl-C）時整個刪掉。
# 明確給樣板：macOS 的 mktemp -d 沒給樣板時不看 TMPDIR
work_dir="$(mktemp -d "${TMPDIR:-/tmp}/check-staged-secrets.XXXXXX")"
trap 'rm -rf "$work_dir"' EXIT
diff_file="$work_dir/diff"

# diff 先寫進暫存檔，不接管線：git 自己出錯時 set -e 會中止，不會被當成「沒找到」而放行。
# 一律要 unified diff 的文字：外部 diff 工具、textconv、binary 屬性、含 NUL 的檔案、強制上色，
# 都會讓 git diff 不給以 + 開頭的新增行。-M：純改名不算新增，不受使用者的 diff.renames 設定影響
staged_diff() {
  git diff --cached --no-color --no-ext-diff --no-textconv --text -M --unified=0 "$@" > "$diff_file"
}

# 新增的行在 unified diff 裡以 + 開頭。
# - LC_ALL=C：逐位元組比對。UTF-8 locale 下 . 不會跨過無效的位元組，token 前面同一行有 Big5、Latin-1 之類的字元就會漏掉。
# - -a：GNU grep（Linux、Git for Windows）判定是 binary 後會把 NUL 當換行，NUL 後面同一行的 token 就沒有行首的 +。
# - 結束碼 2 是 grep 自己出錯，不能當成「沒找到」而放行。
added_lines_match() {
  local rc=0
  LC_ALL=C grep -aq "$1" "^\+.*($2)" "$diff_file" || rc=$?
  if [ "$rc" -gt 1 ]; then
    exit "$rc"
  fi
  return "$rc"
}

# --merged-commits：merge 被 .husky/pre-merge-commit 擋下之後，列出被合併那邊（目前分支還沒有的）哪幾個 commit 新增了 token。
# 逐一用跟擋的時候同一個比對（added_lines_match）、同樣讓 git 一律給出新增行的參數看每個 commit：另外寫一份 git log -G 的話，
# 改名、binary 檔、textconv、跟 token 同一行的非 UTF-8 位元組（macOS 的 git 在 UTF-8 locale 下比不到）都要各補一次，漏一種就列不出來。
# MERGE_HEAD 每一行是一個被合併的分支（octopus 有好幾行），全部都查。
# - --remerge-diff（git 2.36 起）：merge commit 只看它自己多做的改動（跟 git 自動 merge 的結果比）。預設的 dense-combined
#   在解衝突時把兩邊都留下的話，被合併那邊原有的 token 行也是 + 開頭，會把沒加 token 的 merge commit 列進來。
#   例外是 binary 檔衝突時改用對方含 token 的版本：git 自動 merge 留的是目前分支的版本，這個 merge commit 也會被列出來
#   （多列一個，加 token 的那個 commit 照樣列得出來）
# - octopus merge（parent 超過兩個）git 不做 remerge-diff，只印一行警告、沒有 diff。--cc 也不行：它不吃 --text（binary、
#   含 NUL 的檔只印 Binary files differ），octopus 在同一段也改了東西時，parent 帶進來的 token 行也印成 + 開頭。
#   改成跟每個 parent 各比一次，每個都比得到新增的 token 才列：token 從某個 parent 帶進來的話，跟那個 parent 比就沒有。
#   至少兩個 parent 各帶進別的 parent 沒有的 token 行（同一個 token 放在不同檔也算），或 octopus 改名又大改、
#   改名偵測認不出來時，會多列這個 merge commit（帶進 token 的 commit 照樣列得出來）
# - --root：使用者設了 log.showRoot=false 時，git show 不給 root commit 的 diff（合併沒有共同歷史的分支時會有）
# - --no-show-signature：使用者設了 log.showSignature、commit 有簽章時，git show／git log 會多印簽章檢查的結果
#   （沒設 gpg.ssh.allowedSignersFile 時每個 commit 還在 stderr 多一行 error:，看起來像檢查本身壞了）
if [ "${1:-}" = "--merged-commits" ]; then
  merge_head_file="$(git rev-parse --git-path MERGE_HEAD)"
  if [ ! -f "$merge_head_file" ]; then
    echo "沒有進行中的 merge（找不到 MERGE_HEAD）：這個選項是 merge 被擋下之後用的" >&2
    exit 2
  fi
  # 先寫進檔案、不接 process substitution：rev-list 出錯時 set -e 才接得到。
  # --parents：每行是 commit 跟它的 parent，不另外問 git show（簽章檢查的結果會混進 parent 清單）
  git rev-list --parents $(cat "$merge_head_file") --not HEAD > "$work_dir/commits"
  found=false
  while read -r commit parents; do
    case "$parents" in
      *" "*" "*)
        added=true
        for parent in $parents; do
          git diff --no-color --no-ext-diff --no-textconv --text -M --unified=0 "$parent" "$commit" > "$diff_file"
          if ! added_lines_match -E "$token_pattern"; then
            added=false
            break
          fi
        done
        ;;
      *)
        git show --no-show-signature --format= --no-color --no-ext-diff --no-textconv --text -M --unified=0 --remerge-diff --root \
          "$commit" > "$diff_file"
        added=false
        if added_lines_match -E "$token_pattern"; then added=true; fi
        ;;
    esac
    if $added; then
      # --no-pager：一個 commit 一行，不必每行都開一次 pager、按 q 才往下
      git --no-pager log -1 --no-show-signature --format='%h %s' "$commit"
      found=true
    fi
  done < "$work_dir/commits"
  if ! $found; then
    echo "被合併那邊沒有找到新增 token 的 commit，請用 git log -p --remerge-diff HEAD..MERGE_HEAD 自己檢查（會印出內容）" >&2
  fi
  exit 0
fi

staged_diff
has_token=false
has_credential=false
if added_lines_match -E "$token_pattern"; then has_token=true; fi
if added_lines_match -iE "$credential_pattern"; then has_credential=true; fi

# 有命中才逐檔找出是哪些檔：沒命中時整個檢查只呼叫一次 git，大的 commit 不會被逐檔呼叫拖慢。
# 改名的檔要把新舊路徑一起給 git 才配得成對；只給新路徑的話整份算新增，原本就在的 token 也會被算進去。
# 列檔名這次 git 在 process substitution 裡，失敗時 set -e 接不到：要不要擋、要不要警告只看上面整份掃描的結果，
# 逐檔只決定列哪些檔名，列不出來就印「找不出是哪個檔」
tokens=""
credentials=""
if $has_token || $has_credential; then
  while IFS= read -r -d '' status; do
    IFS= read -r -d '' file
    case "$status" in
      R* | C*)
        old="$file"
        IFS= read -r -d '' file
        staged_diff -- "$old" "$file"
        ;;
      *) staged_diff -- "$file" ;;
    esac
    if $has_token && added_lines_match -E "$token_pattern"; then
      tokens="${tokens}   ${file}"$'\n'
    fi
    if $has_credential && added_lines_match -iE "$credential_pattern"; then
      credentials="${credentials}   ${file}"$'\n'
    fi
  done < <(git diff --cached --name-status -M -z)
fi

unknown_files="   （找不出是哪個檔，請檢查 git diff --cached）"$'\n'

if $has_credential; then
  echo "⚠️  警告：下列檔案新增的內容裡有寫死的 password／api_key／secret，請確認不是真實的憑證（只警告、不擋）："
  [ -n "$credentials" ] || credentials="$unknown_files"
  printf '%s' "$credentials"
fi

if $has_token; then
  echo "❌ 錯誤：下列檔案新增的內容裡有疑似 GitHub token（不印出內容，免得再外洩一次）："
  # 整份 diff 有 token、逐檔卻一個都對不到時照樣擋：列不出是哪個檔不代表沒有
  [ -n "$tokens" ] || tokens="$unknown_files"
  printf '%s' "$tokens"
  echo "   請勿提交真實的 token：移除後重新 git add"
  exit 1
fi
