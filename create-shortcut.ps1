$ProjectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$ElectronExe = Join-Path $ProjectRoot "node_modules\electron\dist\electron.exe"
$IconPath = Join-Path $ProjectRoot "assets\swarm-icon-v2.ico"
$Desktop = [Environment]::GetFolderPath("Desktop")
$OldShortcut = Join-Path $Desktop "Codex Bridge.lnk"
$ShortcutPath = Join-Path $Desktop "Agents Swarm.lnk"

if (-not (Test-Path $ElectronExe)) {
  throw "electron.exe not found at $ElectronExe. Run npm install first."
}

if (Test-Path $OldShortcut) {
  Remove-Item $OldShortcut -Force -ErrorAction SilentlyContinue
}

$WshShell = New-Object -ComObject WScript.Shell
$Shortcut = $WshShell.CreateShortcut($ShortcutPath)
$Shortcut.TargetPath = $ElectronExe
$Shortcut.Arguments = "`"$ProjectRoot`""
$Shortcut.WorkingDirectory = $ProjectRoot
$Shortcut.Description = "Agents Swarm · 多智能体协作指挥台 (Antigravity + Codex)"
if (Test-Path $IconPath) {
  $Shortcut.IconLocation = $IconPath
}
$Shortcut.Save()
Write-Output "SHORTCUT_CREATED: $ShortcutPath"
