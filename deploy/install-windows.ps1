# Registers a logon task that runs printer-mcp in HTTP mode (127.0.0.1:8095/mcp)
# hidden, restarting it if it exits. Re-run after moving the repo.
$ErrorActionPreference = 'Stop'
$task = 'printer-mcp'
$run = Join-Path $PSScriptRoot 'run.cmd'

if (Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $task
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
        Where-Object { $_.CommandLine -match 'printer-mcp.*mcp\.ts.*--http' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
}

# conhost --headless keeps the console window hidden.
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" -Argument "--headless `"$run`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $task
Write-Host "printer-mcp task registered and started; log: $env:LOCALAPPDATA\printer-mcp.log"
