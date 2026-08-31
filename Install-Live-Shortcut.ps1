$ErrorActionPreference = 'Stop'

$projectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$electronPath = Join-Path $projectRoot 'node_modules\electron\dist\electron.exe'
$iconPath = Join-Path $projectRoot 'assets\remote-control.ico'

foreach ($requiredPath in @($electronPath, $iconPath)) {
    if (-not (Test-Path -LiteralPath $requiredPath)) {
        throw "Required Remote Control path was not found: $requiredPath"
    }
}

$shortcutFolder = Join-Path ([Environment]::GetFolderPath('Programs')) 'Remote Control'
$shortcutPath = Join-Path $shortcutFolder 'Remote Control (Live).lnk'
New-Item -ItemType Directory -Force -Path $shortcutFolder | Out-Null

$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = $electronPath
$shortcut.Arguments = '"' + $projectRoot + '"'
$shortcut.WorkingDirectory = $projectRoot
$shortcut.IconLocation = $iconPath + ',0'
$shortcut.Description = 'Launch the current Remote Control source in Electron'
$shortcut.WindowStyle = 1
$shortcut.Save()

Write-Output $shortcutPath

