# ASCII-only PowerShell script for Windows Task Scheduler registration.
# Usage (run in PowerShell, replace time if desired):
#   powershell -ExecutionPolicy Bypass -File scripts/register-windows-task.ps1 -At "08:10"
param(
  [string]$At = "08:10",
  [string]$TaskName = "ModelPulse-Rankings-Refresh"
)

$ErrorActionPreference = "Stop"
$ProjectDir = Split-Path -Parent $PSScriptRoot
$NodeExe = (Get-Command node).Source

# Credentials: set COS_SECRET_ID and COS_SECRET_KEY in System/User environment variables,
# or run once from an environment where tencentcloud-cos-oauth is logged in.
# We use cmd.exe /c to chain updater and data-only COS upload with logs.
$LogFile = Join-Path $ProjectDir "refresh-task.log"
$CmdLine = "/c cd /d `"$ProjectDir`" && `"$NodeExe`" scripts\update-rankings.mjs >> `"$LogFile`" 2>&1 && `"$NodeExe`" scripts\deploy-cos.mjs --data-only >> `"$LogFile`" 2>&1"

$Action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument $CmdLine -WorkingDirectory $ProjectDir
$Trigger = New-ScheduledTaskTrigger -Daily -At $At
$Settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 20)

Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Force
Write-Host "Registered task '$TaskName' to run daily at $At."
Write-Host "Logs will be written to: $LogFile"
