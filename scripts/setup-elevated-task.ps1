<#
.SYNOPSIS
    Registers the "StartMiningDashboard" scheduled task used by start_miner.vbs.

.DESCRIPTION
    Creates a Task Scheduler task that launches the dashboard with "Run with
    highest privileges" so `nvidia-smi -pl` (the GPU power slider) works without
    a UAC prompt. Run this ONCE from an ELEVATED PowerShell, then use
    start_miner.vbs (or a shortcut to it) for silent day-to-day launches.

    By default the task has no automatic trigger and is started on demand via
    `schtasks /run /tn "StartMiningDashboard"`. Pass -AtLogOn to also start it
    automatically at sign-in (a second launch is ignored, so there is no port
    conflict).

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\scripts\setup-elevated-task.ps1
    powershell -ExecutionPolicy Bypass -File .\scripts\setup-elevated-task.ps1 -Script start -AtLogOn
#>
param(
    [string]$TaskName = "StartMiningDashboard",
    # Project root = parent of this scripts\ directory.
    [string]$ProjectDir = (Split-Path -Parent $PSScriptRoot),
    [ValidateSet("dev", "start")]
    [string]$Script = "dev",
    [switch]$AtLogOn
)

$ErrorActionPreference = "Stop"

# Locate bun.exe (PATH first, then the default per-user install location).
$bun = (Get-Command bun.exe -ErrorAction SilentlyContinue).Source
if (-not $bun) {
    $bun = Join-Path $env:USERPROFILE ".bun\bin\bun.exe"
}
if (-not (Test-Path $bun)) {
    throw "Could not find bun.exe. Install Bun or add it to PATH."
}

if (-not (Test-Path $ProjectDir)) {
    throw "Project directory not found: $ProjectDir"
}

# `bun run dev` runs server.ts directly; `bun run start` runs the built
# dist/server.cjs (run `bun run build` first if you choose "start").
$action = New-ScheduledTaskAction `
    -Execute $bun `
    -Argument "run $Script" `
    -WorkingDirectory $ProjectDir

# Interactive + Highest = elevated token for the logged-in user, with no
# stored password and no UAC prompt when the task is triggered.
$principal = New-ScheduledTaskPrincipal `
    -UserId $env:USERNAME `
    -LogonType Interactive `
    -RunLevel Highest

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -MultipleInstances IgnoreNew

$taskArgs = @{
    TaskName  = $TaskName
    Action    = $action
    Principal = $principal
    Settings  = $settings
    Force     = $true
}
if ($AtLogOn) {
    $taskArgs.Trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
}

Register-ScheduledTask @taskArgs | Out-Null

Write-Host ""
Write-Host "Registered scheduled task '$TaskName'."
Write-Host "  Command : $bun run $Script"
Write-Host "  WorkDir : $ProjectDir"
Write-Host "  RunLevel: Highest (elevated, no UAC prompt)"
if ($AtLogOn) { Write-Host "  Trigger: At log on of $env:USERNAME" }
Write-Host ""
Write-Host "Launch silently with:  wscript.exe start_miner.vbs"
Write-Host "Verify with:          GET http://127.0.0.1:3000/api/gpu/power  (isAdmin: true)"
