' start_miner.vbs
'
' Silently launches the elevated Mining Rig Dashboard via its Task Scheduler
' task. The task "StartMiningDashboard" is registered with "Run with highest
' privileges" (see scripts\setup-elevated-task.ps1), so `nvidia-smi -pl` works
' without a UAC prompt. Running through wscript.exe (the default when you
' double-click a .vbs) with window style 0 means there is no console flash.
'
' Use this file (or a shortcut to it in the Startup folder) for day-to-day
' launches instead of running `bun run dev` directly.
Option Explicit

Dim shell
Set shell = CreateObject("WScript.Shell")

' Arguments: command, 0 = hidden window, False = do not wait for exit.
shell.Run "schtasks /run /tn ""StartMiningDashboard""", 0, False
