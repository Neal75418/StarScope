#!/usr/bin/env bash
# commit 前檢查 staged 內容裡「新增」的祕密（由 .husky/pre-commit 與 .husky/pre-merge-commit 呼叫）。
# merge 被擋之後加 --merged-commits 跑，列出是哪幾個 commit 帶進 token；push 前由 .husky/pre-push 加 --pre-push 跑，
# 看這次要送出的每個 commit 有沒有新增 token（見下面那兩段）。
#
# - GitHub token 直接擋：ghp_（classic PAT）、gho_（OAuth：app 的 Device Flow 產生的就是這種）、ghu_、ghs_、ghr_，
#   以及 fine-grained 的 github_pat_。
# - 寫死的 password／api_key／secret 只警告：測試資料與文件範例常長這樣，擋下來誤判太多。
# - 只看新增的行：修補外洩就是刪掉那行，連刪除的行也比對的話，修補本身會被擋。純改名沒有新增的行，不擋。
# - 只印檔名、不印內容：命中的那行就是祕密本身，印出來等於再外洩一次（終端機記錄、IDE 的 commit 視窗）。
#   檔名、commit 標題、ref 名稱自己疑似 token 時也不印（見 name_to_show）。
# - 已知限制：只認 ASCII 相容的編碼（UTF-8、Big5、Latin-1…），UTF-16／UTF-32 的檔（例如 Windows PowerShell 5.1
#   用 > 重導向寫出來的）裡的 token 看不到。
set -euo pipefail

# 檔名一律當字面路徑：以 : 開頭的是 pathspec magic、含 [ ] * 的是萬用字元，逐檔查的時候會對到別的檔或什麼都對不到
export GIT_LITERAL_PATHSPECS=1

# git replace 換上的物件只有讀的時候看得到：push 送出的、新 commit 接上的 parent，都是原本的物件。
# 檢查跟著看原本的，不然把加 token 的 commit（或 HEAD）換成乾淨的版本，這裡就看不到 token
export GIT_NO_REPLACE_OBJECTS=1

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

# 要印的檔名、commit 標題、ref 名稱（$1）放進 shown；本身疑似 token 時換成 $2 的說明，照印等於印出 token。
# 檔名裡有 token、又有新增內容的檔一定會列到：diff 的 +++ 那行以 + 開頭，這種改動會被擋。標題與 ref 名稱則沒有別的地方會擋。
# grep 自己出錯時分不出是不是，也不印
name_to_show() {
  local rc=0
  shown="$1"
  printf '%s\n' "$1" > "$work_dir/name"
  LC_ALL=C grep -aqE "$token_pattern" "$work_dir/name" || rc=$?
  [ "$rc" -eq 1 ] || shown="$2"
}

# 一個 commit 自己有沒有新增 token，結果放在 added（true／false）。後面接 -- 與路徑的話只看那幾個檔（逐檔列出是哪個檔時用）。
# 用跟擋 staged 內容時同一個比對（added_lines_match）、同樣讓 git 一律給出新增行的參數：另外寫一份 git log -G 的話，
# 改名、binary 檔、textconv、跟 token 同一行的非 UTF-8 位元組（macOS 的 git 在 UTF-8 locale 下比不到）都要各補一次，漏一種就看不到。
# - --remerge-diff（git 2.36 起）：merge commit 只看它自己多做的改動（跟 git 自動 merge 的結果比）。預設的 dense-combined
#   在解衝突時把兩邊都留下的話，被合併那邊原有的 token 行也是 + 開頭，會把沒加 token 的 merge commit 算進來。
#   例外是 binary 檔衝突時改用對方含 token 的版本：git 自動 merge 留的是目前分支的版本，這個 merge commit 也會被算進來
#   （多算一個，加 token 的那個 commit 照樣找得到）
# - octopus merge（parent 超過兩個）git 不做 remerge-diff，只印一行警告、沒有 diff。--cc 也不行：它不吃 --text（binary、
#   含 NUL 的檔只印 Binary files differ），octopus 在同一段也改了東西時，parent 帶進來的 token 行也印成 + 開頭。
#   改成跟每個 parent 各比一次，每個都比得到新增的 token 才算：token 從某個 parent 帶進來的話，跟那個 parent 比就沒有。
#   至少兩個 parent 各帶進別的 parent 沒有的 token 行（同一個 token 放在不同檔也算），或 octopus 改名又大改、
#   改名偵測認不出來時，會多算這個 merge commit（帶進 token 的 commit 照樣找得到）
# - --root：使用者設了 log.showRoot=false 時，git show 不給 root commit 的 diff（合併沒有共同歷史的分支、推新的 orphan 分支時會有）
# - --no-show-signature：使用者設了 log.showSignature、commit 有簽章時，git show／git log 會多印簽章檢查的結果
#   （沒設 gpg.ssh.allowedSignersFile 時每個 commit 還在 stderr 多一行 error:，看起來像檢查本身壞了）
# 只能當一般的指令呼叫，不能放進 if、while、&&、|| 的條件裡：在條件裡跑的函式 set -e 不生效，git 出錯時會拿沒寫完的 diff 比、
# 當成沒找到。下面兩個呼叫它的函式也一樣
commit_adds_token() {
  local commit="$1" parents="$2" parent
  shift 2
  case "$parents" in
    *" "*" "*)
      added=true
      for parent in $parents; do
        git diff --no-color --no-ext-diff --no-textconv --text -M --unified=0 "$parent" "$commit" "$@" > "$diff_file"
        if ! added_lines_match -E "$token_pattern"; then
          added=false
          break
        fi
      done
      ;;
    *)
      git show --no-show-signature --format= --no-color --no-ext-diff --no-textconv --text -M --unified=0 --remerge-diff --root \
        "$commit" "$@" > "$diff_file"
      added=false
      if added_lines_match -E "$token_pattern"; then added=true; fi
      ;;
  esac
}

# rev-list 的參數（給 --stdin 時連同 stdin）選出的 commit 裡，自己新增了 token 的那些寫進 $work_dir/token_commits
# （每行是 commit 跟它的 parent）。
# 先寫進檔案、不接 process substitution：rev-list 出錯時 set -e 才接得到。
# --parents：每行是 commit 跟它的 parent，不另外問 git show（簽章檢查的結果會混進 parent 清單）
find_token_commits() {
  local commit parents
  git rev-list --parents "$@" > "$work_dir/commits"
  : > "$work_dir/token_commits"
  while read -r commit parents; do
    commit_adds_token "$commit" "$parents"
    if $added; then
      echo "$commit $parents" >> "$work_dir/token_commits"
    fi
  done < "$work_dir/commits"
}

# 新增了 token 的 commit 逐檔再判斷一次，一個檔一行印「commit id  檔名」：只看整個 commit 的話說不出是哪個檔。
# 要看哪些檔照 commit_adds_token 的比法挑：一般 commit 與兩個 parent 的 merge commit 照 remerge-diff 列；octopus 列跟
# 第一個 parent 不同的檔（每個 parent 都比得到新增 token 的檔，跟第一個 parent 一定不同）。octopus 的改名配對只跟第一個
# parent 比：把只有部分 parent 有、原本就有 token 的檔改名，而第一個 parent 沒有那個檔時，會多列改名後的檔。
# 只影響列出哪些檔：要不要擋看的是整個 commit，逐檔只在已經判定加了 token 的 commit 上做。
# 清單先寫進檔案：git 出錯時 set -e 才接得到。-z：非 ASCII 的檔名照原樣給，不轉成八進位跳脫。
# -M 不偵測複製（使用者設了 diff.renames=copies 也一樣），帶兩個路徑的只有改名（R）：新舊路徑一起給 git 才配得成對，
# 只給新路徑的話整份算新增，原本就在的 token 也會被算進去
list_files_adding_token() {
  local commit="$1" parents="$2" short status file old listed=""
  short="$(git rev-parse --short "$commit")"
  case "$parents" in
    *" "*" "*) git diff --name-status -z -M "${parents%% *}" "$commit" > "$work_dir/names" ;;
    *) git show --no-show-signature --format= --name-status -z -M --remerge-diff --root "$commit" > "$work_dir/names" ;;
  esac
  while IFS= read -r -d '' status; do
    IFS= read -r -d '' file
    case "$status" in
      R*)
        old="$file"
        IFS= read -r -d '' file
        commit_adds_token "$commit" "$parents" -- "$old" "$file"
        ;;
      *) commit_adds_token "$commit" "$parents" -- "$file" ;;
    esac
    if $added; then
      name_to_show "$file" "（檔名本身疑似 token，不印出）"
      listed="${listed}   ${short}  ${shown}"$'\n'
    fi
  done < "$work_dir/names"
  # 整個 commit 有 token、逐檔卻一個都對不到時照樣擋：列不出是哪個檔不代表沒有
  [ -n "$listed" ] || listed="   ${short}  （找不出是哪個檔，請用 git show ${short} 自己檢查（會印出內容））"$'\n'
  printf '%s' "$listed"
}

# --merged-commits：merge 被 .husky/pre-merge-commit 擋下之後，列出被合併那邊（目前分支還沒有的）哪幾個 commit 新增了 token。
# MERGE_HEAD 每一行是一個被合併的分支（octopus 有好幾行），全部都查；每個 commit 怎麼判斷見 commit_adds_token
if [ "${1:-}" = "--merged-commits" ]; then
  merge_head_file="$(git rev-parse --git-path MERGE_HEAD)"
  if [ ! -f "$merge_head_file" ]; then
    echo "沒有進行中的 merge（找不到 MERGE_HEAD）：這個選項是 merge 被擋下之後用的" >&2
    exit 2
  fi
  find_token_commits $(cat "$merge_head_file") --not HEAD
  while read -r commit _; do
    line="$(git log -1 --no-show-signature --format='%h %s' "$commit")"
    short="${line%% *}"
    name_to_show "$line" "${short} （標題裡有疑似 token，不印出；用 git show -s ${short} 自己看（會印出標題））"
    printf '%s\n' "$shown"
  done < "$work_dir/token_commits"
  if [ ! -s "$work_dir/token_commits" ]; then
    echo "被合併那邊沒有找到新增 token 的 commit，請用 git log -p --remerge-diff HEAD..MERGE_HEAD 自己檢查（會印出內容）" >&2
  fi
  exit 0
fi

# --pre-push <URL>：由 .husky/pre-push 呼叫，<URL> 是 git 給 hook 的第二個參數（這次推送的目的地）；stdin 是 git 給的
# 「<local ref> <local sha> <remote ref> <remote sha>」，一行一個要推的 ref。cherry-pick、rebase、快轉 merge 都不經過
# pre-commit 與 pre-merge-commit；被合併那邊先加 token、之後又刪掉時，pre-merge-commit 比的 merge 結果裡也沒有 token。
# 不管哪一種，加了 token 的 commit 在 push 時都會送出去，所以這裡逐一看這次要送出、目的地還沒有的 commit
# （每個 commit 怎麼判斷見 commit_adds_token），只印 commit id 與檔名。
# - 目的地還沒有的：從要推的 commit 往回走，目的地已經有的 commit 走得到的不看。目的地有什麼從兩處來：
#   - 每一行的 remote sha：git 從推送的那一側拿到的，一定在目的地上（新的 ref 是全 0，跟本機沒有的 sha 一起濾掉）。
#     刪除 ref 的那幾行也算：hook 跑的時候那個 ref 還在目的地上
#   - git ls-remote 問目的地現在有哪些 ref。git 決定送哪些物件時看的也是目的地給的 ref。本機的 remote-tracking ref
#     代替不了：遠端刪了分支之後它還在，set-url 換了 repo、設了 pushurl 時它記的是另一個 repo
# - ls-remote 拿到 URL 會再解析一次：先看是不是某個遠端的名稱，再套 url.<base>.insteadOf（fetch 那一側的改寫，
#   push 那一側用的是 pushInsteadOf）。git 給 hook 的 URL 已經改寫過，再解析一次可能變成別的 repo：例如 fetch 走鏡像、
#   push 回正本的設定，問到的是鏡像，鏡像有、目的地沒有的 commit 就沒看就送出去。所以先用 ls-remote --get-url
#   （只在本機算、不連線）確認 URL 不會變才問；會變的話不問，只用 remote sha 排除：多看、不漏看，只推新分支時整段歷史都看。
#   只比字串：同一個 repo 換一種寫法也算會變（例如 https 抓、ssh 推，兩種寫法的遠端都設了改寫），照樣不問。
#   這種設定下，歷史裡有早就推過的舊 token 時，每推一個新分支都會被擋，要用 git push --no-verify
# - 跟 git 實際送的還是可能不同：ls-remote 拿的是讓人 fetch 的那份 ref，伺服器可以讓 push 時看到的少一些
#   （receive.hideRefs）；只有那些 ref 走得到的 commit，git 會再送一次、這裡不看（它們已經在目的地上）。
#   目的地借用別的 repo 的物件（alternates，例如 fork）時，git 知道那些不用送，這裡照看。
#   不問 ls-remote 的時候，目的地其他 ref 走得到的也照看。目的地是空的時整段歷史都要看
# - 目的地有、本機沒有的 sha（別人推的、自己沒 fetch）先濾掉：拿來排除的話 rev-list 會出錯，
#   rev-list 的 --ignore-missing 又會連要推的那邊一起略過。ref 可能上千個（tag），一律從 stdin 給 rev-list，不放在參數裡。
#   問本機有沒有時設 GIT_NO_LAZY_FETCH（git 2.45 起；更舊的 git 不認得，照樣會抓）：partial clone 裡本機沒有的物件
#   預設會一個個去 promisor 遠端抓，目的地的 ref 多時很慢，promisor 也沒有時還印出 fatal:。只設在那一行：
#   後面比 diff 時，要推的 commit 本機缺的檔案內容還是要抓
# - ls-remote 失敗時（只開 push、不開 fetch 的目的地，或一時連不上）也只用 remote sha 排除，不擋：git 先連上目的地、
#   拿到每一行的 remote sha 才跑 hook（目的地不存在、連不上時 push 在那之前就失敗了），排除它們不會漏看。
#   ls-remote 印到一半的輸出不用
# - 每一行從右邊切：後三欄不會有空白，local ref 是使用者寫的來源，可以有（git push origin ':/fix 0:refs/heads/x'）。
#   兩個 sha 看不懂就擋下
# - local sha 全 0 是刪除遠端的 ref，沒有要送的 commit
# - tag 指向 tree 或 blob 時 rev-list 什麼都不給、也不出錯：看不到裡面的內容，擋下、不當成沒找到
if [ "${1:-}" = "--pre-push" ]; then
  url="${2:-}"
  if [ -z "$url" ]; then
    echo "--pre-push 要接這次推送的 URL（git 給 pre-push hook 的第二個參數）" >&2
    exit 2
  fi
  # git 給的 object id：小寫十六進位，SHA-1 是 40 個字、SHA-256 是 64 個字
  is_object_id() {
    case "$1" in
      *[!0123456789abcdef]*) return 1 ;;
    esac
    [ "${#1}" -eq 40 ] || [ "${#1}" -eq 64 ]
  }
  # git 或 grep 自己出錯時 set -e 中止：結束前說明是檢查出錯，結束碼不是 0，push 照樣擋下
  checked=false
  trap 'rm -rf "$work_dir"
    if ! $checked; then
      echo "❌ 錯誤：檢查要送出的 commit 時出錯（見上面的訊息）：沒檢查完的 commit 不能當成沒有 token，先擋下這次 push" >&2
    fi' EXIT
  : > "$work_dir/revs"
  : > "$work_dir/remote_shas"
  not_commits=""
  unreadable=""
  while IFS= read -r line; do
    remote_sha="${line##* }"
    rest="${line% *}"
    rest="${rest% *}"
    local_sha="${rest##* }"
    local_ref="${rest% *}"
    if ! is_object_id "$local_sha" || ! is_object_id "$remote_sha"; then
      name_to_show "$line" "（這一行裡有疑似 token，不印出）"
      unreadable="${unreadable}   ${shown}"$'\n'
      continue
    fi
    echo "$remote_sha" >> "$work_dir/remote_shas"
    case "$local_sha" in
      *[!0]*) ;;
      *) continue ;;
    esac
    if ! git rev-parse -q --verify "$local_sha^{commit}" > /dev/null; then
      name_to_show "$local_ref" "（ref 名稱疑似 token，不印出；用 git for-each-ref 自己看（會印出名稱））"
      not_commits="${not_commits}   ${shown}"$'\n'
      continue
    fi
    echo "$local_sha" >> "$work_dir/revs"
  done
  ls_remote_url="$(git ls-remote --get-url "$url")"
  # ls-remote 放在條件裡：失敗時 set -e 不中止，改走 else
  if [ "$ls_remote_url" != "$url" ]; then
    echo "ℹ️  這次推送的 URL 交給 git ls-remote 會變成另一個 URL（設了 url.<base>.insteadOf，或 URL 剛好是某個遠端的名稱），問到的可能不是推送的目的地：不問，改成只用 git 給的 remote sha 排除，要看的 commit 比較多（只推新分支時整段歷史都看），會比較久"
  elif git ls-remote "$url" < /dev/null > "$work_dir/remote_refs"; then
    cut -f 1 "$work_dir/remote_refs" >> "$work_dir/remote_shas"
  else
    echo "ℹ️  git ls-remote 問不到目的地現在有哪些 ref（見上面的訊息）：改成只用 git 給的 remote sha 排除，要看的 commit 比較多（只推新分支時整段歷史都看），會比較久"
  fi
  GIT_NO_LAZY_FETCH=1 git cat-file --batch-check < "$work_dir/remote_shas" > "$work_dir/remote_objects"
  awk '$2 != "missing" { print "^" $1 }' "$work_dir/remote_objects" >> "$work_dir/revs"
  # 只刪 ref 的 push 只有要排除的、沒有要推的：rev-list 什麼都不給、也不出錯
  find_token_commits --stdin < "$work_dir/revs"
  if [ -s "$work_dir/token_commits" ]; then
    echo "❌ 錯誤：這次要送出的 commit 裡有疑似 GitHub token（不印出內容，免得再外洩一次），下列是加進 token 的 commit 與檔案："
    while read -r commit parents; do
      list_files_adding_token "$commit" "$parents"
    done < "$work_dir/token_commits"
    echo "   只在後面的 commit 刪掉那一行不夠：加進 token 的 commit 本身也會送出去。改寫還沒推的歷史，把列出的 commit 改掉再 push："
    echo "   git rebase -i <列出的 commit>^（同一個分支上列出好幾個時用最早的那個，不同分支的各自改；它是 root commit 時改用 git rebase -i --root），"
    echo "   要改的範圍裡有 merge commit 時加 --rebase-merges；是最後一個 commit 才用 git commit --amend。"
    echo "   cherry-pick、rebase 或 merge 帶進來的，來源的那個分支也要改。"
    echo "   這些 commit 已經推到別處（別的遠端、別的分支，或別人拉過）的話，token 已經外洩：先到 GitHub 撤銷那個 token；"
    echo "   撤銷之後不改寫歷史也可以，用 git push --no-verify 送出這一次"
  fi
  if [ -n "$not_commits" ]; then
    echo "❌ 錯誤：下列要推的 ref 指向的不是 commit（tag 指向 tree 或 blob），看不到裡面的內容，先擋下："
    printf '%s' "$not_commits"
    echo "   確定裡面沒有 token 的話，用 git push --no-verify 送出"
  fi
  if [ -n "$unreadable" ]; then
    echo "❌ 錯誤：看不懂 git 給的這一行（要推的 ref），先擋下："
    printf '%s' "$unreadable"
    echo "   確定要推的內容裡沒有 token 的話，用 git push --no-verify 送出"
  fi
  checked=true
  if [ -s "$work_dir/token_commits" ] || [ -n "$not_commits" ] || [ -n "$unreadable" ]; then
    exit 1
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
    name_to_show "$file" "（檔名本身疑似 token，不印出；用 git diff --cached --name-only 自己看（會印出檔名））"
    if $has_token && added_lines_match -E "$token_pattern"; then
      tokens="${tokens}   ${shown}"$'\n'
    fi
    if $has_credential && added_lines_match -iE "$credential_pattern"; then
      credentials="${credentials}   ${shown}"$'\n'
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
