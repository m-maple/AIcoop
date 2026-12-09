# AIcoop：スレッドごとの作業ツリーの台本（設計書 5.1.9、D-300〜D-306）。
#
# 制御サーバーが、その実行の箱の中で `/bin/sh -c <この台本> aicoop-worktree prepare|finish` として動かす
# （git はホストで動かさない。D-302）。POSIX の sh（dash・busybox の ash・bash）で動く。
#
# 受け取る値（環境変数。台本の文には埋め込まない。形を確かめ直し、合わなければ何もしない）：
#   AICOOP_WT_WORK    作業フォルダ（箱の中から見たパス。vm は /work、srt はホストのパス）
#   AICOOP_WT_MEMBER  社員ID
#   AICOOP_WT_KEY     スレッドの鍵（D-301 の2）
#   AICOOP_WT_RUN     実行の ID（壊れた作業ツリーを移す先の名前・自動のコミットの文）
#   AICOOP_WT_ONESHOT 1 なら毎回新しいスレッド（合わせたら作業ツリーとブランチを消す。D-304 の2）
#   AICOOP_WT_SWEEP   （finish）片付けの候補 `<社員ID>/<スレッドの鍵>` を改行で区切ったもの（D-306 の3）
#
# 出す行（タブ区切り。制御サーバーは形を確かめて読み、合わない行は捨てる。最後に必ず done）：
#   prepare: repo <リポジトリ> <created|reused|updated|ahead|dirty|busy|recreated> <共有のブランチ>
#            skip <リポジトリ> <detached|unborn|badbranch|unsafe_config|error>
#            unsplit <name|limit>
#            present <社員ID>/<スレッドの鍵>（ほかのスレッドの作業ツリー。片付けの候補の元。D-306 の3）
#   finish:  merge <リポジトリ> <結果> <合わせる先のブランチか -> <消したら 1>
#            swept <社員ID>/<スレッドの鍵> <消した数> <残した数>
#   どちらも: nogit（箱に git がない）、invalid <何が>（受け取った値の形が違う）、done

set -u
set +e

PHASE="${1:-}"
W="${AICOOP_WT_WORK:-}"
M="${AICOOP_WT_MEMBER:-}"
K="${AICOOP_WT_KEY:-}"
RUN="${AICOOP_WT_RUN:-}"
ONESHOT="${AICOOP_WT_ONESHOT:-0}"
SWEEP="${AICOOP_WT_SWEEP:-}"
MAX_REPOS=20
MAX_CHANGES=1000
MAX_PRESENT=100
NL='
'

invalid() {
  printf 'invalid\t%s\n' "$1"
  exit 2
}

ok_member() {
  case "$1" in '' | -* | *[!a-z0-9-]*) return 1 ;; esac
  [ "${#1}" -le 40 ]
}

ok_key() {
  case "$1" in '' | [!a-z0-9]* | *[!a-z0-9._-]* | *..* | *. | *.lock) return 1 ;; esac
  [ "${#1}" -le 64 ]
}

# D-301 の4：共有のブランチとして使える名前
ok_branch() {
  case "$1" in
    '' | *[!A-Za-z0-9._/-]* | /* | -* | .* | */ | *. | *.lock | *..* | *//* | */.* | *.lock/* | aicoop/*) return 1 ;;
  esac
  [ "${#1}" -le 200 ]
}

case "$PHASE" in prepare | finish) ;; *) invalid phase ;; esac
case "$W" in /*) ;; *) invalid work ;; esac
case "$W" in *"$NL"*) invalid work ;; esac
ok_member "$M" || invalid member
ok_key "$K" || invalid key
case "$RUN" in '' | *[!A-Za-z0-9_-]*) invalid run ;; esac
case "$ONESHOT" in 0 | 1) ;; *) invalid oneshot ;; esac

cd "$W" 2>/dev/null || invalid work

if ! command -v git >/dev/null 2>&1; then
  printf 'nogit\n'
  printf 'done\n'
  exit 0
fi

export LC_ALL=C GIT_TERMINAL_PROMPT=0 GIT_EDITOR=true GIT_MERGE_AUTOEDIT=no GIT_PAGER=cat PAGER=cat
# D-302 の4：箱の利用者（~/.gitconfig）・システムの git の設定と属性は読まない
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_NAMESPACE \
  GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CEILING_DIRECTORIES GIT_CONFIG GIT_CONFIG_PARAMETERS \
  GIT_CONFIG_COUNT GIT_EXTERNAL_DIFF GIT_ATTR_SOURCE 2>/dev/null

# D-302 の4：フック・fsmonitor・属性のファイル・サブモジュールへの再帰・署名の確かめを止め、vm の箱の中の
# 持ち主の違いで断られないようにする（守りの境界ではない。フィルター・merge ドライバーは D-302 の9）
g() {
  git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c 'safe.directory=*' -c gc.auto=0 \
    -c maintenance.auto=false -c core.pager=cat -c commit.gpgsign=false -c merge.ff=true \
    -c core.attributesFile=/dev/null -c merge.verifySignatures=false -c submodule.recurse=false "$@"
}

# 自動のコミット・合わせの名前（D-304 の1の(b)）
gi() {
  g -c "user.name=AIcoop ($M)" -c "user.email=$M@aicoop.invalid" "$@"
}

BR="aicoop/$M/$K"
BASE="$W/.worktrees/$M/$K"

# ---- リポジトリを見つける（D-301 の3） ----

REPOS=""
NREPOS=0

add_repo() {
  case "$1" in
    *[!A-Za-z0-9._/-]* | .* | -* | */.* | */-*)
      [ "$PHASE" = prepare ] && printf 'unsplit\tname\n'
      return 0
      ;;
  esac
  if [ "$NREPOS" -ge "$MAX_REPOS" ]; then
    [ "$PHASE" = prepare ] && printf 'unsplit\tlimit\n'
    return 0
  fi
  NREPOS=$((NREPOS + 1))
  REPOS="$REPOS$1$NL"
}

is_repo() {
  [ -d "$1/.git" ] && [ ! -L "$1/.git" ]
}

for a in *; do
  [ -d "$a" ] && [ ! -L "$a" ] || continue
  [ "$a" = node_modules ] && continue
  if is_repo "$a"; then
    add_repo "$a"
    continue
  fi
  for b in "$a"/*; do
    [ -d "$b" ] && [ ! -L "$b" ] || continue
    [ "${b##*/}" = node_modules ] && continue
    is_repo "$b" && add_repo "$b"
  done
done

set -f
IFS_ORIG=$IFS

# ---- 共通 ----

main_branch() {
  g -C "$1" symbolic-ref -q --short HEAD 2>/dev/null
}

# ブランチ $2 の上流（このリポジトリのブランチで、使える名前のときだけ）
upstream_of() {
  u_rem=$(g -C "$1" config --get "branch.$2.remote" 2>/dev/null)
  u_mer=$(g -C "$1" config --get "branch.$2.merge" 2>/dev/null)
  [ "$u_rem" = "." ] || return 0
  case "$u_mer" in
    refs/heads/*)
      u_b=${u_mer#refs/heads/}
      ok_branch "$u_b" && printf '%s' "$u_b"
      ;;
  esac
  return 0
}

# $2 が、リポジトリ $1 の作業ツリーとして読めるか
valid_wt() {
  [ -f "$2/.git" ] && [ ! -L "$2" ] && [ ! -L "$2/.git" ] || return 1
  v_top=$(g -C "$2" rev-parse --show-toplevel 2>/dev/null) || return 1
  v_real=$(cd "$2" 2>/dev/null && pwd -P) || return 1
  v_top=$(cd "$v_top" 2>/dev/null && pwd -P) || return 1
  [ "$v_top" = "$v_real" ] || return 1
  v_c1=$(g -C "$2" rev-parse --git-common-dir 2>/dev/null) || return 1
  v_c2=$(g -C "$1" rev-parse --git-common-dir 2>/dev/null) || return 1
  v_c1=$(cd "$2" 2>/dev/null && cd "$v_c1" 2>/dev/null && pwd -P) || return 1
  v_c2=$(cd "$1" 2>/dev/null && cd "$v_c2" 2>/dev/null && pwd -P) || return 1
  [ "$v_c1" = "$v_c2" ]
}

# rebase・cherry-pick・revert・bisect の途中か（git のフォルダ $1）
in_progress() {
  [ -d "$1/rebase-merge" ] || [ -d "$1/rebase-apply" ] || [ -f "$1/CHERRY_PICK_HEAD" ] ||
    [ -f "$1/REVERT_HEAD" ] || [ -f "$1/BISECT_LOG" ]
}

has_unmerged() {
  [ -n "$(g -C "$1" diff --no-ext-diff --no-textconv --ignore-submodules=all --name-only --diff-filter=U 2>/dev/null | head -n 1)" ]
}

count_changes() {
  g -C "$1" status --porcelain -uall --ignore-submodules=all 2>/dev/null | head -n $((MAX_CHANGES + 1)) |
    wc -l | tr -d ' '
}

# D-302 の9：コマンドを動かす git の設定（フィルター・merge ドライバー・diff のコマンド・設定の読み込み）か、
# いちばん上の .gitattributes・info/attributes のフィルターがあるか（$1：リポジトリか作業ツリー）。
# 読めない・形が分からないときも、あるとみなす（そのリポジトリでは status・add・merge を動かさない）
UNSAFE_CONFIG='^(filter\..*\.(clean|smudge|process)|merge\..*\.driver|diff\..*\.(textconv|command)|diff\.external|include\.path|includeif\..*\.path)$'
risky() {
  g -C "$1" config --get-regexp "$UNSAFE_CONFIG" >/dev/null 2>&1
  [ "$?" = 1 ] || return 0
  r_cd=$(g -C "$1" rev-parse --git-common-dir 2>/dev/null) || return 0
  case "$r_cd" in /*) ;; *) r_cd="$1/$r_cd" ;; esac
  for r_f in "$1/.gitattributes" "$r_cd/info/attributes"; do
    [ -L "$r_f" ] && return 0
    [ -e "$r_f" ] || continue
    grep -q 'filter=' "$r_f" 2>/dev/null
    [ "$?" = 1 ] || return 0
  done
  return 1
}

# 空になったフォルダを消す（作業ツリーのフォルダの親。中身があれば消えない）
rmdir_up() {
  set +f
  for d in "$1"/*; do
    [ -d "$d" ] && [ ! -L "$d" ] && rmdir "$d" 2>/dev/null
  done
  set -f
  rmdir "$1" 2>/dev/null
  rmdir "${1%/*}" 2>/dev/null
  return 0
}

# ---- prepare（5.1.9 の3） ----

skip_line() {
  printf 'skip\t%s\t%s\n' "$1" "$2"
}

# 作業ツリー $2 がきれいで、遅れているだけなら、共有のブランチ $3 まで fast-forward で進める。状態を出す
state_of() {
  s_wt=$2
  s_sb=$3
  s_gd=$(g -C "$s_wt" rev-parse --absolute-git-dir 2>/dev/null) || {
    printf 'busy'
    return 0
  }
  if in_progress "$s_gd" || [ -f "$s_gd/MERGE_HEAD" ] || has_unmerged "$s_wt"; then
    printf 'busy'
    return 0
  fi
  if [ "$(g -C "$s_wt" symbolic-ref -q --short HEAD 2>/dev/null)" != "$BR" ]; then
    printf 'busy'
    return 0
  fi
  if [ "$(count_changes "$s_wt")" != 0 ]; then
    printf 'dirty'
    return 0
  fi
  s_ahead=$(g -C "$s_wt" rev-list --count "refs/heads/$s_sb..refs/heads/$BR" 2>/dev/null) || s_ahead=x
  s_behind=$(g -C "$s_wt" rev-list --count "refs/heads/$BR..refs/heads/$s_sb" 2>/dev/null) || s_behind=x
  if [ "$s_ahead" != 0 ]; then
    printf 'ahead'
  elif [ "$s_behind" != 0 ] && g -C "$s_wt" merge -q --ff-only "refs/heads/$s_sb" >/dev/null 2>&1; then
    printf 'updated'
  else
    printf 'reused'
  fi
}

# 作業ツリーを作る（$3：created か recreated）
create_wt() {
  c_r=$1
  c_wt=$2
  c_state=$3
  mkdir -p "${c_wt%/*}" 2>/dev/null || {
    skip_line "$c_r" error
    return 0
  }
  if g -C "$c_r" show-ref --verify --quiet "refs/heads/$BR"; then
    # ブランチは残っている（前の作業ツリーを移した・消した）。上流が合わせる先
    c_sb=$(upstream_of "$c_r" "$BR")
    if [ -z "$c_sb" ]; then
      c_sb=$(main_branch "$c_r") || c_sb=""
      [ -n "$c_sb" ] || {
        skip_line "$c_r" detached
        return 0
      }
      ok_branch "$c_sb" || {
        skip_line "$c_r" badbranch
        return 0
      }
      g -C "$c_r" branch -q --set-upstream-to="$c_sb" "$BR" >/dev/null 2>&1
    fi
    g -C "$c_r" worktree add -q "$c_wt" "$BR" >/dev/null 2>&1 || {
      skip_line "$c_r" error
      return 0
    }
    c_now=$(state_of "$c_r" "$c_wt" "$c_sb")
    # 残っていたブランチに、まだ合わせていない仕事があれば、それを伝える
    case "$c_now" in busy | dirty | ahead) [ "$c_state" = recreated ] || c_state=$c_now ;; esac
    printf 'repo\t%s\t%s\t%s\n' "$c_r" "$c_state" "$c_sb"
    return 0
  fi
  c_sb=$(main_branch "$c_r") || c_sb=""
  [ -n "$c_sb" ] || {
    skip_line "$c_r" detached
    return 0
  }
  ok_branch "$c_sb" || {
    skip_line "$c_r" badbranch
    return 0
  }
  g -C "$c_r" rev-parse -q --verify "refs/heads/$c_sb^{commit}" >/dev/null 2>&1 || {
    skip_line "$c_r" unborn
    return 0
  }
  g -C "$c_r" worktree add -q -b "$BR" "$c_wt" "refs/heads/$c_sb" >/dev/null 2>&1 || {
    skip_line "$c_r" error
    return 0
  }
  g -C "$c_r" branch -q --set-upstream-to="$c_sb" "$BR" >/dev/null 2>&1
  printf 'repo\t%s\t%s\t%s\n' "$c_r" "$c_state" "$c_sb"
}

prep_repo() {
  p_r=$1
  p_wt="$BASE/$p_r"
  if risky "$p_r"; then
    skip_line "$p_r" unsafe_config
    return 0
  fi
  g -C "$p_r" worktree prune >/dev/null 2>&1
  if [ ! -e "$p_wt" ] && [ ! -L "$p_wt" ]; then
    create_wt "$p_r" "$p_wt" created
    return 0
  fi
  if ! valid_wt "$p_r" "$p_wt"; then
    # D-306 の2：直せなければ、消さずに移して作り直す
    g -C "$p_r" worktree repair "$p_wt" >/dev/null 2>&1
    if ! valid_wt "$p_r" "$p_wt"; then
      p_dest="$W/.worktrees/.broken/$RUN/$M/$K/$p_r"
      mkdir -p "${p_dest%/*}" 2>/dev/null && mv "$p_wt" "$p_dest" 2>/dev/null || {
        skip_line "$p_r" error
        return 0
      }
      g -C "$p_r" worktree prune >/dev/null 2>&1
      create_wt "$p_r" "$p_wt" recreated
      return 0
    fi
  fi
  if risky "$p_wt"; then
    skip_line "$p_r" unsafe_config
    return 0
  fi
  p_sb=$(upstream_of "$p_r" "$BR")
  if [ -z "$p_sb" ]; then
    p_sb=$(main_branch "$p_r") || p_sb=""
    [ -n "$p_sb" ] || {
      skip_line "$p_r" detached
      return 0
    }
    ok_branch "$p_sb" || {
      skip_line "$p_r" badbranch
      return 0
    }
  fi
  printf 'repo\t%s\t%s\t%s\n' "$p_r" "$(state_of "$p_r" "$p_wt" "$p_sb")" "$p_sb"
}

# ---- finish（5.1.9 の5・7） ----

# 作業ツリーを共有のブランチに合わせる。F_STATUS・F_TARGET・F_REMOVED に結果を入れる（D-304）
fin_repo() {
  f_r=$1
  f_wt=$2
  F_STATUS=error
  F_TARGET=""
  F_REMOVED=0
  valid_wt "$f_r" "$f_wt" || return 0
  f_gd=$(g -C "$f_wt" rev-parse --absolute-git-dir 2>/dev/null) || return 0
  F_TARGET=$(upstream_of "$f_r" "$BR")
  if [ -z "$F_TARGET" ]; then
    F_TARGET=$(main_branch "$f_r") || F_TARGET=""
    ok_branch "$F_TARGET" || F_TARGET=""
  fi
  # D-302 の9：コマンドを動かす設定があれば、何も動かさない（status・add・merge もフィルターを動かす）
  if risky "$f_r" || risky "$f_wt"; then
    F_STATUS=unsafe_config
    return 0
  fi
  # (a) 作業ツリーの状態
  if has_unmerged "$f_wt"; then
    F_STATUS=unresolved
    return 0
  fi
  if in_progress "$f_gd"; then
    F_STATUS=busy
    return 0
  fi
  if [ "$(g -C "$f_wt" symbolic-ref -q --short HEAD 2>/dev/null)" != "$BR" ]; then
    F_STATUS=off_branch
    return 0
  fi
  # (b) コミットしていない変更をコミットする（解けた merge の途中なら、ここで merge を終える）
  f_n=$(count_changes "$f_wt")
  if [ "$f_n" -gt "$MAX_CHANGES" ]; then
    F_STATUS=too_many_changes
    return 0
  fi
  if [ "$f_n" != 0 ] || [ -f "$f_gd/MERGE_HEAD" ]; then
    g -C "$f_wt" add -A >/dev/null 2>&1 || return 0
    if [ -f "$f_gd/MERGE_HEAD" ] || ! g -C "$f_wt" diff --no-ext-diff --no-textconv --cached --quiet >/dev/null 2>&1; then
      gi -C "$f_wt" commit -q --no-verify \
        -m "AIcoop: 実行 $RUN の終わりに、コミットしていなかった変更をコミット" >/dev/null 2>&1 ||
        return 0
    fi
  fi
  # (c) 合わせる先と、合わせるものがあるか
  if [ -z "$F_TARGET" ]; then
    F_STATUS=main_detached
    return 0
  fi
  f_ahead=$(g -C "$f_r" rev-list --count "refs/heads/$F_TARGET..refs/heads/$BR" 2>/dev/null) || return 0
  if [ "$f_ahead" = 0 ]; then
    F_STATUS=unchanged
    remove_oneshot "$f_r" "$f_wt"
    return 0
  fi
  # (d) 共有のツリーの状態
  f_main=$(main_branch "$f_r") || f_main=""
  if [ -z "$f_main" ]; then
    F_STATUS=main_detached
    return 0
  fi
  if [ "$f_main" != "$F_TARGET" ]; then
    F_STATUS=main_moved
    return 0
  fi
  f_mgd=$(g -C "$f_r" rev-parse --absolute-git-dir 2>/dev/null) || return 0
  if in_progress "$f_mgd" || [ -f "$f_mgd/MERGE_HEAD" ]; then
    F_STATUS=main_busy
    return 0
  fi
  # (e) 共有のブランチを作業ツリーのブランチに合わせる（衝突したら戻す）
  f_behind=$(g -C "$f_r" rev-list --count "refs/heads/$BR..refs/heads/$F_TARGET" 2>/dev/null) || return 0
  if [ "$f_behind" != 0 ]; then
    if ! gi -C "$f_wt" merge -q --no-edit "refs/heads/$F_TARGET" >/dev/null 2>&1; then
      if [ -f "$f_gd/MERGE_HEAD" ]; then
        g -C "$f_wt" merge --abort >/dev/null 2>&1
        F_STATUS=conflict
      fi
      return 0
    fi
  fi
  # (f) 共有のツリーを fast-forward だけで進める（進められなければ、理由を分ける）
  if ! g -C "$f_r" merge -q --ff-only "refs/heads/$BR" >/dev/null 2>&1; then
    F_STATUS=$(ff_failure "$f_r" "$f_mgd")
    return 0
  fi
  F_STATUS=merged
  remove_oneshot "$f_r" "$f_wt"
}

# D-304 の1の(f)：共有のツリーを進められなかった理由（$1：リポジトリ、$2：その git のフォルダ）。
# git のロックのファイルが残っている（main_locked）・合わせているあいだに共有のブランチが先に進んだ
# （main_diverged）・それ以外（共有のツリーの変更と重なるなど。main_dirty）。ロックのファイルは、古くても消さない
# （ホストのオーナーの git・ほかの箱の git が持っているかは、箱の中から見分けられない）
ff_failure() {
  x_cd=$(g -C "$1" rev-parse --git-common-dir 2>/dev/null) || x_cd=$2
  case "$x_cd" in /* | [A-Za-z]:/*) ;; *) x_cd="$1/$x_cd" ;; esac
  for x_l in "$2/index.lock" "$2/HEAD.lock" "$x_cd/refs/heads/$F_TARGET.lock" "$x_cd/packed-refs.lock"; do
    if [ -e "$x_l" ] || [ -L "$x_l" ]; then
      printf 'main_locked'
      return 0
    fi
  done
  g -C "$1" merge-base --is-ancestor "refs/heads/$F_TARGET" "refs/heads/$BR" >/dev/null 2>&1
  case "$?" in
    0) printf 'main_dirty' ;;
    1) printf 'main_diverged' ;;
    *) printf 'error' ;;
  esac
  return 0
}

# D-304 の2：毎回新しいスレッドの作業ツリーとブランチは、合わせたら消す（きれい・合わせ済みのときだけ）
remove_oneshot() {
  [ "$ONESHOT" = 1 ] || return 0
  if g -C "$1" worktree remove "$2" >/dev/null 2>&1; then
    g -C "$1" branch -q -d "$BR" >/dev/null 2>&1
    F_REMOVED=1
  fi
}

# D-306 の3：ほかのスレッドの作業ツリーのうち、スレッドのブランチにいて、きれいで合わせ済みのものを消す
# （detached HEAD なら、そこにしかないコミットがありうるので残す。コマンドを動かす設定があれば残す）
sweep_one() {
  case "$1" in */*/* | /* | */) return 0 ;; */*) ;; *) return 0 ;; esac
  w_m=${1%%/*}
  w_k=${1#*/}
  ok_member "$w_m" || return 0
  ok_key "$w_k" || return 0
  [ "$w_m/$w_k" = "$M/$K" ] && return 0
  w_base="$W/.worktrees/$w_m/$w_k"
  [ -d "$w_base" ] && [ ! -L "$w_base" ] || return 0
  w_br="aicoop/$w_m/$w_k"
  w_removed=0
  w_kept=0
  IFS=$NL
  for w_r in $REPOS; do
    IFS=$IFS_ORIG
    w_wt="$w_base/$w_r"
    [ -e "$w_wt" ] || [ -L "$w_wt" ] || continue
    w_ok=0
    if valid_wt "$w_r" "$w_wt" && ! risky "$w_r" && ! risky "$w_wt"; then
      w_gd=$(g -C "$w_wt" rev-parse --absolute-git-dir 2>/dev/null) || w_gd=""
      w_up=$(upstream_of "$w_r" "$w_br")
      if [ -n "$w_gd" ] && [ -n "$w_up" ] && ! in_progress "$w_gd" && [ ! -f "$w_gd/MERGE_HEAD" ] &&
        [ "$(g -C "$w_wt" symbolic-ref -q --short HEAD 2>/dev/null)" = "$w_br" ] &&
        [ "$(count_changes "$w_wt")" = 0 ] &&
        [ "$(g -C "$w_r" rev-list --count "refs/heads/$w_up..refs/heads/$w_br" 2>/dev/null)" = 0 ]; then
        w_ok=1
      fi
    fi
    if [ "$w_ok" = 1 ] && g -C "$w_r" worktree remove "$w_wt" >/dev/null 2>&1; then
      g -C "$w_r" branch -q -d "$w_br" >/dev/null 2>&1
      w_removed=$((w_removed + 1))
    else
      w_kept=$((w_kept + 1))
    fi
  done
  IFS=$IFS_ORIG
  rmdir_up "$w_base"
  printf 'swept\t%s/%s\t%s\t%s\n' "$w_m" "$w_k" "$w_removed" "$w_kept"
}

# D-306 の3：ほかのスレッドの作業ツリー `<社員ID>/<スレッドの鍵>` を出す（形の合う名前のフォルダだけ。
# リンク・. で始まるもの・自分は出さない。制御サーバーは作業フォルダを読まず、これから片付けの候補を選ぶ）
list_present() {
  l_root="$W/.worktrees"
  [ -d "$l_root" ] && [ ! -L "$l_root" ] || return 0
  l_n=0
  set +f
  for l_m in "$l_root"/*; do
    [ -d "$l_m" ] && [ ! -L "$l_m" ] || continue
    l_mn=${l_m##*/}
    ok_member "$l_mn" || continue
    for l_k in "$l_m"/*; do
      [ -d "$l_k" ] && [ ! -L "$l_k" ] || continue
      l_kn=${l_k##*/}
      ok_key "$l_kn" || continue
      [ "$l_mn/$l_kn" = "$M/$K" ] && continue
      if [ "$l_n" -ge "$MAX_PRESENT" ]; then
        set -f
        return 0
      fi
      l_n=$((l_n + 1))
      printf 'present\t%s/%s\n' "$l_mn" "$l_kn"
    done
  done
  set -f
  return 0
}

# ---- 本体 ----

IFS=$NL
for r in $REPOS; do
  IFS=$IFS_ORIG
  if [ "$PHASE" = prepare ]; then
    prep_repo "$r"
  else
    wt="$BASE/$r"
    [ -e "$wt" ] || [ -L "$wt" ] || continue
    fin_repo "$r" "$wt"
    printf 'merge\t%s\t%s\t%s\t%s\n' "$r" "$F_STATUS" "${F_TARGET:--}" "$F_REMOVED"
  fi
done
IFS=$IFS_ORIG

[ "$PHASE" = prepare ] && list_present

if [ "$PHASE" = finish ]; then
  [ "$ONESHOT" = 1 ] && rmdir_up "$BASE"
  IFS=$NL
  n_sweep=0
  for s in $SWEEP; do
    IFS=$IFS_ORIG
    n_sweep=$((n_sweep + 1))
    [ "$n_sweep" -le 10 ] || break
    sweep_one "$s"
  done
  IFS=$IFS_ORIG
fi

printf 'done\n'
exit 0
