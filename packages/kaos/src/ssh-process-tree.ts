import { randomBytes } from 'node:crypto';
import { quotePosixShellArg as shellQuote } from '@kiki/shell-quoting';

const TOKEN_RE = /^[0-9a-f]{16,64}$/;
const SIGNAL_RE = /^[A-Z0-9]+$/;
const TREE_LINE_RE = /^KIKI_TREE w=(\d*) g=(\d*) d=([0-9,]*)$/m;

export interface PosixRememberedTree {
  readonly wrapperPid?: number;
  readonly pgid?: number;
  readonly descendants: readonly number[];
}

/** Generate an opaque, shell-safe per-command identifier for remote process-tree tracking. */
export function createProcessTreeToken(): string {
  return randomBytes(12).toString('hex');
}

function parsePositivePid(raw: string | undefined): number | undefined {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 1 ? parsed : undefined;
}

/** Parse the structured `KIKI_TREE` line emitted by a remote POSIX kill helper. */
export function parsePosixRememberedTree(output: string): PosixRememberedTree | undefined {
  const match = TREE_LINE_RE.exec(output);
  if (match === null) return undefined;
  const wrapperPid = parsePositivePid(match[1]);
  const pgid = parsePositivePid(match[2]);
  const descendants = (match[3] ?? '')
    .split(',')
    .map((entry) => parsePositivePid(entry))
    .filter((pid): pid is number => pid !== undefined);
  if (wrapperPid === undefined && pgid === undefined && descendants.length === 0) {
    return undefined;
  }
  return { wrapperPid, pgid, descendants };
}

/** Merge previously cached POSIX process-tree identities with newly observed ones. */
export function mergePosixRememberedTree(
  previous: PosixRememberedTree | undefined,
  next: PosixRememberedTree | undefined,
): PosixRememberedTree | undefined {
  if (previous === undefined) return next;
  if (next === undefined) return previous;
  const seen = new Set<number>();
  const descendants: number[] = [];
  for (const pid of [...next.descendants, ...previous.descendants]) {
    if (!seen.has(pid)) {
      seen.add(pid);
      descendants.push(pid);
    }
  }
  return {
    wrapperPid: next.wrapperPid ?? previous.wrapperPid,
    pgid: next.pgid ?? previous.pgid,
    descendants,
  };
}

/**
 * Wrap a POSIX shell command so its wrapper PID (and dedicated `setsid` PGID
 * leader when available) are recorded inside an atomic `0700` per-command temp
 * directory without touching stdin, stdout, stderr, or the command's exit code.
 *
 * The tracking directory is retained only while any member of the dedicated
 * process group is still alive, so a subsequent `SIGKILL` escalation can always
 * reap surviving descendants without leaking directories on normal `exit 128+`
 * statuses such as `git` fatal errors.
 */
export function wrapPosixTrackedCommand(innerCommand: string, token: string): string {
  if (!TOKEN_RE.test(token)) {
    throw new Error(`Invalid SSH process tree token: ${JSON.stringify(token)}`);
  }
  const dirName = `.kiki-ssh-${token}`;
  const setsidInner =
    'if [ -n "$1" ] && [ -d "$1" ] && [ ! -L "$1" ] && [ -O "$1" ]; then ' +
    'ou=$(umask); umask 077; { printf "g:%s\\n" "$$" >> "$1/pid"; } 2>/dev/null; umask "$ou"; ' +
    'fi; eval "$2"';
  const launcher = [
    'd="${TMPDIR:-/tmp}"',
    '[ -d "$d" ] && [ -w "$d" ] || d=/tmp',
    `kdir="\${d%/}/${dirName}"`,
    'f="$kdir/pid"',
    'ou=$(umask)',
    'umask 077',
    'if mkdir -m 0700 "$kdir" 2>/dev/null; then { printf "w:%s\\n" "$$" > "$f"; } 2>/dev/null; else kdir=""; fi',
    'umask "$ou"',
    `if command -v setsid >/dev/null 2>&1; then setsid sh -c ${shellQuote(setsidInner)} _ "$kdir" "$1"; else eval "$1"; fi`,
    'rc=$?',
    'if [ -n "$kdir" ] && [ -d "$kdir" ] && [ ! -L "$kdir" ] && [ -O "$kdir" ]; then ' +
      'keep=0; ' +
      'if [ -f "$f" ] && [ ! -L "$f" ] && [ -O "$f" ]; then ' +
        'g=""; ' +
        'while IFS= read -r l || [ -n "$l" ]; do case "$l" in g:*) g=${l#g:} ;; esac; done < "$f"; ' +
        'case "$g" in ""|*[!0-9]*) g="" ;; esac; ' +
        'if [ -n "$g" ] && [ "$g" -gt 1 ] && kill -0 -"$g" 2>/dev/null; then keep=1; fi; ' +
      'fi; ' +
      '[ "$keep" -eq 0 ] && rm -rf "$kdir" 2>/dev/null; ' +
    'fi',
    'exit "$rc"',
  ].join('; ');
  return `sh -c ${shellQuote(launcher)} _ ${shellQuote(innerCommand)}`;
}

/**
 * Build a POSIX shell command that verifies ownership and signals only the
 * process tree/group recorded for `token` (plus any remembered targets from an
 * earlier `TERM` pass), leaving unrelated processes and sibling SSH channels
 * untouched.
 */
export function buildPosixKillCommand(
  token: string,
  sshSignal: string,
  remembered?: PosixRememberedTree,
): string {
  if (!TOKEN_RE.test(token)) {
    throw new Error(`Invalid SSH process tree token: ${JSON.stringify(token)}`);
  }
  if (!SIGNAL_RE.test(sshSignal)) {
    throw new Error(`Invalid SSH signal: ${JSON.stringify(sshSignal)}`);
  }
  const dirName = `.kiki-ssh-${token}`;
  const isHardKill = sshSignal === 'KILL';
  const remW = remembered?.wrapperPid !== undefined && remembered.wrapperPid > 1 ? String(remembered.wrapperPid) : '';
  const remG = remembered?.pgid !== undefined && remembered.pgid > 1 ? String(remembered.pgid) : '';
  const remD = (remembered?.descendants ?? [])
    .filter((pid) => Number.isSafeInteger(pid) && pid > 1)
    .join(' ');

  const script = [
    'set -f',
    "nl=$(printf '\\n_'); nl=${nl%_}",
    "tab=$(printf '\\t')",
    'me_uid=""',
    'if [ ! -d "/proc/$$" ]; then me_uid=$(id -u 2>/dev/null); fi',
    'case "$me_uid" in ""|*[!0-9]*) me_uid="" ;; esac',
    'my_pgid=""',
    'if [ -r "/proc/$$/stat" ]; then { IFS= read -r _sl < "/proc/$$/stat"; } 2>/dev/null && { _sr=${_sl##*\')\'}; set -- $_sr; my_pgid=$3; }; fi',
    'case "$my_pgid" in ""|*[!0-9]*) my_pgid="" ;; esac',
    'if [ -z "$my_pgid" ]; then my_pgid=$(ps -o pgid= -p "$$" 2>/dev/null | tr -d " \\t\\r\\n"); fi',
    'case "$my_pgid" in ""|*[!0-9]*) my_pgid="" ;; esac',
    'd="${TMPDIR:-/tmp}"',
    '[ -d "$d" ] && [ -w "$d" ] || d=/tmp',
    `kdir="\${d%/}/${dirName}"`,
    `if [ ! -d "$kdir" ] && [ -d "/tmp/${dirName}" ]; then kdir="/tmp/${dirName}"; fi`,
    'f="$kdir/pid"',
    `w=${shellQuote(remW)}; g=${shellQuote(remG)}; rem_d=${shellQuote(remD)}`,
    'i=0',
    'while [ ! -f "$f" ] && [ -z "$w$g$rem_d" ] && [ "$i" -lt 4 ]; do sleep 0.05 2>/dev/null || break; i=$((i + 1)); done',
    'if [ -d "$kdir" ] && [ ! -L "$kdir" ] && [ -O "$kdir" ] && [ -f "$f" ] && [ ! -L "$f" ] && [ -O "$f" ]; then ' +
      'while IFS= read -r l || [ -n "$l" ]; do ' +
        'case "$l" in w:*) w=${l#w:} ;; g:*) g=${l#g:} ;; esac; ' +
      'done < "$f"; ' +
    'fi',
    'case "$w" in ""|*[!0-9]*) w="" ;; esac',
    'case "$g" in ""|*[!0-9]*) g="" ;; esac',
    '[ -n "$w" ] && { [ "$w" -le 1 ] || [ "$w" = "$$" ]; } && w=""',
    '[ -n "$g" ] && { [ "$g" -le 1 ] || [ "$g" = "$$" ] || [ "$g" = "$my_pgid" ]; } && g=""',
    'if [ -z "$w" ] && [ -z "$g" ] && [ -z "$rem_d" ]; then printf "KIKI_TREE_MISSING\\n" >&2; exit 3; fi',
    'is_owned() { ' +
      '[ -n "$1" ] || return 1; ' +
      'case "$1" in ""|*[!0-9]*) return 1 ;; esac; ' +
      '[ "$1" -gt 1 ] && [ "$1" != "$$" ] || return 1; ' +
      'if [ -d "/proc/$$" ]; then [ -d "/proc/$1" ] && [ -O "/proc/$1" ]; return $?; fi; ' +
      'if [ -n "$me_uid" ]; then _u=$(ps -o uid= -p "$1" 2>/dev/null | tr -d " \\t\\r\\n"); [ -z "$_u" ] || [ "$_u" = "$me_uid" ]; return $?; fi; ' +
      'return 0; ' +
    '}',
    'is_live_pid() { ' +
      'is_owned "$1" || return 1; ' +
      'kill -0 "$1" 2>/dev/null || return 1; ' +
      'if [ -r "/proc/$1/stat" ]; then { IFS= read -r _st < "/proc/$1/stat"; } 2>/dev/null || return 1; _st=${_st##*\')\'}; set -- $_st; [ "$1" = "Z" ] && return 1; fi; ' +
      'return 0; ' +
    '}',
    'filter_pairs() { ' +
      'while IFS=" $tab" read -r _c _p _extra; do ' +
        '[ -n "$_extra" ] && continue; ' +
        'case "$_c" in ""|*[!0-9]*) continue ;; esac; ' +
        'case "$_p" in ""|*[!0-9]*) continue ;; esac; ' +
        'printf "%s %s\\n" "$_c" "$_p"; ' +
      'done; ' +
    '}',
    'filter_ps_ef() { ' +
      'IFS=" $tab" read -r _h1 _h2 _h3 _hr || return 0; ' +
      '[ "$_h1" = "UID" ] && [ "$_h2" = "PID" ] && [ "$_h3" = "PPID" ] || return 0; ' +
      'while IFS=" $tab" read -r _u _c _p _rest; do ' +
        'case "$_c" in ""|*[!0-9]*) continue ;; esac; ' +
        'case "$_p" in ""|*[!0-9]*) continue ;; esac; ' +
        'printf "%s %s\\n" "$_c" "$_p"; ' +
      'done; ' +
    '}',
    'valid_pairs() { [ -n "$1" ] || return 1; case "$nl$1$nl" in *"$nl$$ "*) return 0 ;; *) return 1 ;; esac; }',
    'read_proc_pairs() { ' +
      'set +f; ' +
      'for _s in /proc/[0-9]*/stat; do ' +
        'set -f; ' +
        '[ -r "$_s" ] || continue; ' +
        '{ IFS= read -r _l < "$_s"; } 2>/dev/null || continue; ' +
        '_pid=${_l%% *}; ' +
        '_r=${_l##*\')\'}; ' +
        'set -- $_r; ' +
        'case "$_pid" in ""|*[!0-9]*) continue ;; esac; ' +
        'case "$2" in ""|*[!0-9]*) continue ;; esac; ' +
        'printf "%s %s\\n" "$_pid" "$2"; ' +
      'done; ' +
      'set -f; ' +
    '}',
    'pairs=$(ps -eo pid=,ppid= 2>/dev/null | filter_pairs)',
    'valid_pairs "$pairs" || pairs=$(ps -o pid,ppid 2>/dev/null | filter_pairs)',
    'valid_pairs "$pairs" || pairs=$(ps -ef 2>/dev/null | filter_ps_ef)',
    'valid_pairs "$pairs" || pairs=$(read_proc_pairs)',
    'valid_pairs "$pairs" || pairs=""',
    'roots=""',
    '[ -n "$w" ] && roots="$w"',
    '[ -n "$g" ] && [ "$g" != "$w" ] && roots="$roots $g"',
    'for r in $rem_d; do case "$r" in ""|*[!0-9]*) continue ;; esac; [ "$r" -gt 1 ] && [ "$r" != "$$" ] || continue; case " $roots " in *" $r "*) : ;; *) roots="$roots $r" ;; esac; done',
    'q="$roots"; desc=""',
    'while [ -n "$q" ] && [ -n "$pairs" ]; do ' +
      'next=""; ' +
      'for par in $q; do ' +
        'old_ifs=$IFS; IFS=$nl; ' +
        'for row in $pairs; do ' +
          'IFS=" "; set -- $row; IFS=$nl; ' +
          '[ $# -eq 2 ] || continue; ' +
          'c=$1; p=$2; ' +
          'if [ "$p" = "$par" ] && [ "$c" != "$$" ]; then ' +
            'case " $roots $desc $next " in *" $c "*) : ;; *) next="$next $c" ;; esac; ' +
          'fi; ' +
        'done; ' +
        'IFS=$old_ifs; ' +
      'done; ' +
      '[ -n "$next" ] && desc="$next $desc"; ' +
      'q="$next"; ' +
    'done',
    'for r in $rem_d; do case "$r" in ""|*[!0-9]*) continue ;; esac; if [ "$r" -gt 1 ] && [ "$r" != "$$" ]; then case " $desc " in *" $r "*) : ;; *) desc="$desc $r" ;; esac; fi; done',
    'dcsv=""',
    'for c in $desc; do if [ -z "$dcsv" ]; then dcsv="$c"; else dcsv="$dcsv,$c"; fi; done',
    'printf "KIKI_TREE w=%s g=%s d=%s\\n" "$w" "$g" "$dcsv"',
    ...(isHardKill
      ? [
          '[ -n "$g" ] && kill -KILL -"$g" 2>/dev/null || true',
          'for c in $desc; do is_owned "$c" && kill -KILL "$c" 2>/dev/null || true; done',
          'is_owned "$w" && kill -KILL "$w" 2>/dev/null || true',
          '[ -n "$g" ] && kill -KILL -"$g" 2>/dev/null || true',
          'alive=0; chk=0',
          'while [ "$chk" -lt 6 ]; do ' +
            'alive=0; ' +
            'if [ -n "$g" ] && kill -0 -"$g" 2>/dev/null; then ' +
              'pg_live=1; ' +
              'if [ -d "/proc/$$" ]; then ' +
                'pg_live=0; ' +
                'set +f; ' +
                'for s in /proc/[0-9]*/stat; do ' +
                  'set -f; [ -r "$s" ] || continue; ' +
                  '{ IFS= read -r l < "$s"; } 2>/dev/null || continue; ' +
                  'r=${l##*\')\'}; set -- $r; ' +
                  'if [ "$3" = "$g" ] && [ "$1" != "Z" ]; then pg_live=1; break; fi; ' +
                'done; set -f; ' +
              'fi; ' +
              'if [ "$pg_live" -ne 0 ]; then alive=1; kill -KILL -"$g" 2>/dev/null || true; fi; ' +
            'fi; ' +
            'for c in $desc; do if is_live_pid "$c"; then alive=1; kill -KILL "$c" 2>/dev/null || true; fi; done; ' +
            'if is_live_pid "$w"; then alive=1; kill -KILL "$w" 2>/dev/null || true; fi; ' +
            '[ "$alive" -eq 0 ] && break; ' +
            'sleep 0.05 2>/dev/null || break; ' +
            'chk=$((chk + 1)); ' +
          'done',
          'if [ "$alive" -ne 0 ]; then printf "KIKI_KILL_REMAINING w=%s g=%s\\n" "$w" "$g" >&2; exit 2; fi',
          'if [ -n "$kdir" ] && [ -d "$kdir" ] && [ ! -L "$kdir" ] && [ -O "$kdir" ]; then rm -rf "$kdir" 2>/dev/null || true; fi',
        ]
      : [
          `[ -n "$g" ] && kill -${sshSignal} -"$g" 2>/dev/null || true`,
          `for c in $desc; do is_owned "$c" && kill -${sshSignal} "$c" 2>/dev/null || true; done`,
          `if [ -z "$g" ] && [ -z "$desc" ] && is_owned "$w"; then kill -${sshSignal} "$w" 2>/dev/null || true; fi`,
        ]),
    'exit 0',
  ].join('; ');
  return `sh -c ${shellQuote(script)}`;
}

/**
 * Wrap a PowerShell script so the hosting PowerShell PID and start timestamp
 * are written inside a non-reparse-point per-command temp directory and removed
 * in `finally` without altering stdout, stderr, or exit status.
 */
export function wrapWindowsTrackedScript(script: string, token: string): string {
  if (!TOKEN_RE.test(token)) {
    throw new Error(`Invalid SSH process tree token: ${JSON.stringify(token)}`);
  }
  const dirName = `.kiki-ssh-${token}`;
  return [
    `$__kikiDir=[IO.Path]::Combine([IO.Path]::GetTempPath(),'${dirName}')`,
    "$__kikiPidFile=[IO.Path]::Combine($__kikiDir,'pid')",
    'try { if (-not [IO.File]::Exists($__kikiDir) -and -not [IO.Directory]::Exists($__kikiDir)) { $__kikiDi=[IO.Directory]::CreateDirectory($__kikiDir); if (($__kikiDi.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0) { $__kikiStart=(Get-Process -Id $PID).StartTime.ToFileTimeUtc(); [IO.File]::WriteAllText($__kikiPidFile,"$PID|$__kikiStart") } } } catch {}',
    `try { ${script} } finally { try { if ([IO.Directory]::Exists($__kikiDir) -and (([IO.File]::GetAttributes($__kikiDir) -band [IO.FileAttributes]::ReparsePoint) -eq 0)) { Remove-Item -LiteralPath $__kikiDir -Recurse -Force -ErrorAction SilentlyContinue } } catch {} }`,
  ].join('; ');
}

/**
 * Build a PowerShell script that validates symlink/reparse-point safety and
 * process start-time identity, forcefully terminates the process tree rooted at
 * the recorded PID, verifies termination, and removes its tracking directory.
 */
export function buildWindowsKillScript(token: string): string {
  if (!TOKEN_RE.test(token)) {
    throw new Error(`Invalid SSH process tree token: ${JSON.stringify(token)}`);
  }
  const dirName = `.kiki-ssh-${token}`;
  return [
    `$dir=[IO.Path]::Combine([IO.Path]::GetTempPath(),'${dirName}')`,
    "$f=[IO.Path]::Combine($dir,'pid')",
    'for ($i=0; $i -lt 4 -and -not [IO.File]::Exists($f); $i++) { Start-Sleep -Milliseconds 50 }',
    "if (-not ([IO.Directory]::Exists($dir) -and (([IO.File]::GetAttributes($dir) -band [IO.FileAttributes]::ReparsePoint) -eq 0) -and [IO.File]::Exists($f) -and (([IO.File]::GetAttributes($f) -band [IO.FileAttributes]::ReparsePoint) -eq 0))) { [Console]::Error.WriteLine('KIKI_TREE_MISSING'); exit 3 }",
    "$parts=[IO.File]::ReadAllText($f).Trim().Split('|')",
    '$target=0',
    '$expectedStart=[long]0',
    '$validId=$parts.Length -eq 2 -and [int]::TryParse($parts[0],[ref]$target) -and $target -gt 0 -and $target -ne $PID -and [long]::TryParse($parts[1],[ref]$expectedStart) -and $expectedStart -gt 0',
    "if (-not $validId) { [Console]::Error.WriteLine('KIKI_IDENTITY_INVALID'); exit 4 }",
    '$proc=Get-Process -Id $target -ErrorAction SilentlyContinue',
    '$matched=$false',
    'if ($null -ne $proc) { try { if ($proc.StartTime.ToFileTimeUtc() -eq $expectedStart) { $matched=$true } } catch { $matched=$false } }',
    'if ($matched) {',
    '& taskkill.exe /T /F /PID $target 2>$null | Out-Null',
    'if ($LASTEXITCODE -ne 0) { try { Stop-Process -Id $target -Force -ErrorAction SilentlyContinue } catch {} }',
    '$still=$null',
    'for ($j=0; $j -lt 6; $j++) { $still=Get-Process -Id $target -ErrorAction SilentlyContinue; if ($null -eq $still) { break }; try { if ($still.StartTime.ToFileTimeUtc() -ne $expectedStart) { $still=$null; break } } catch { $still=$null; break }; Start-Sleep -Milliseconds 50 }',
    'if ($null -ne $still) { [Console]::Error.WriteLine("KIKI_KILL_REMAINING pid=$target"); exit 2 }',
    '}',
    'Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue',
    'exit 0',
  ].join('; ');
}
