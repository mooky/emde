# Launch mdit with CDP enabled and an isolated data dir. Usage: tools\run.ps1 -Exe path [-Data dir] [-Args ...]
param([string]$Exe = "target\debug\mdit.exe", [string]$Data = "$env:TEMP\mdit-test-data", [string[]]$AppArgs = @(), [int]$Port = 9333)
$env:MDIT_DATA_DIR = $Data
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$Port"
Start-Process -FilePath $Exe -ArgumentList $AppArgs -PassThru | Select-Object -ExpandProperty Id
