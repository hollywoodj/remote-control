$ErrorActionPreference = 'Stop'

$projectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$electronPath = Join-Path $projectRoot 'node_modules\electron\dist\electron.exe'
$iconPath = Join-Path $projectRoot 'assets\pi-control.ico'

foreach ($requiredPath in @($electronPath, $iconPath)) {
    if (-not (Test-Path -LiteralPath $requiredPath)) {
        throw "Required Pi Control path was not found: $requiredPath"
    }
}

$shortcutFolder = Join-Path ([Environment]::GetFolderPath('Programs')) 'Pi Control'
$shortcutPath = Join-Path $shortcutFolder 'Pi Control (Live).lnk'
New-Item -ItemType Directory -Force -Path $shortcutFolder | Out-Null

$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = $electronPath
$shortcut.Arguments = '"' + $projectRoot + '"'
$shortcut.WorkingDirectory = $projectRoot
$shortcut.IconLocation = $iconPath + ',0'
$shortcut.Description = 'Launch the current Pi Control source in Electron'
$shortcut.WindowStyle = 1
$shortcut.Save()

Write-Output $shortcutPath

