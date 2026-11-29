# AIcoop を動かす WSL のディストリを選ぶ（install.ps1 が読み込む。設計書 5.14 の1）。
# Windows PowerShell 5.1 でも動く書き方にする。テストは packages/cli/src/windows-distro.test.ts（pwsh で動かす）。
#
# Docker Desktop を入れた PC では、WSL の既定のディストリが docker-desktop になっていることが多い。
# docker-desktop には aicoop を入れられないので、-Distro を指定しないときは、ほかの Linux を選ぶ。

function ConvertFrom-WslList([string]$Text) {
  # `wsl --list --verbose` の出力から、ディストリの名前の一覧と既定（* の付いた行）を取り出す。
  # 1行目は見出し（言語によって違う）なので読まない。古い wsl.exe の UTF-16 の NUL は除く
  $names = @()
  $default = ""
  $lines = @(($Text -replace "`0", "") -split "`r?`n" | Where-Object { $_.Trim() -ne "" })
  for ($i = 1; $i -lt $lines.Count; $i++) {
    $line = $lines[$i].Trim()
    $isDefault = $line.StartsWith("*")
    if ($isDefault) { $line = $line.Substring(1).Trim() }
    $name = ($line -split "\s+")[0]
    if ($name -eq "") { continue }
    $names += $name
    if ($isDefault) { $default = $name }
  }
  return @{ Names = $names; Default = $default }
}

function Test-DockerDistro([string]$Name) {
  return $Name -match '^docker-desktop'
}

function Select-AicoopDistro([string]$Requested, [string]$Default, [string[]]$Names) {
  # 戻り値：@{ Distro = 使うディストリ（"" なら既定のまま。-d を付けない）; Note = 知らせること（なければ ""） }
  # 選べないときは throw する（メッセージに、どうすればよいかを書く）
  if ($Requested -ne "") { return @{ Distro = $Requested; Note = "" } }
  if ($Default -ne "" -and -not (Test-DockerDistro $Default)) { return @{ Distro = ""; Note = "" } }

  $candidates = @($Names | Where-Object { $_ -ne "" -and -not (Test-DockerDistro $_) })
  if ($candidates.Count -eq 1) {
    $why = if ($Default -ne "") { "既定のディストリが $Default（Docker Desktop 用）なので" } else { "既定のディストリが分からないので" }
    return @{ Distro = $candidates[0]; Note = "$why、$($candidates[0]) を使います（変えるときは -Distro で指定）" }
  }
  if ($candidates.Count -eq 0) {
    throw "AIcoop を入れる Linux のディストリが見つかりません（docker-desktop は使えません）。管理者の PowerShell で wsl --install -d Ubuntu を実行してから、もう一度実行してください。"
  }
  throw "既定のディストリが $Default（Docker Desktop 用）で、ほかに $($candidates -join '・') があります。AIcoop を入れたものを -Distro で指定してください（例：-Distro $($candidates[0])）。"
}
