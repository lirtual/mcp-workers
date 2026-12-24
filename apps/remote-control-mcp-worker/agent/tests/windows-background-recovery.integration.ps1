# Disposable Task Scheduler + real production GUI launcher; never install an Agent or pair.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$Launcher)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$name = 'rca-background-recovery-' + [guid]::NewGuid().ToString('N')
$root = Join-Path $env:TEMP $name
$bin = Join-Path $root 'bin'
$build = Join-Path $root 'apps/remote-control-agent/.build'
$child = Join-Path $build 'rca-standard-windows-candidate.exe'
$target = Join-Path $bin 'rca-background.exe'
$modes = @('recover','normal','stop','abort','fail')
try {
  New-Item -ItemType Directory -Path $bin,$build | Out-Null
  Copy-Item -LiteralPath $Launcher -Destination $target
  Add-Type -OutputAssembly $child -OutputType ConsoleApplication -TypeDefinition @'
using System;
using System.IO;
using System.Diagnostics;
using System.Threading;
public static class RecoveryFixture {
  public static int Main(string[] args) {
    if (args.Length == 1 && args[0] == "--descendant") { Thread.Sleep(180000); return 0; }
    string mode = new Uri(args[2]).Host.Split('.')[0];
    string file = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, mode + ".log");
    bool first = !File.Exists(file);
    File.AppendAllText(file, Process.GetCurrentProcess().Id + Environment.NewLine);
    if (mode == "recover" && first) {
      Process descendant = Process.Start(new ProcessStartInfo(
        typeof(RecoveryFixture).Assembly.Location, "--descendant") { UseShellExecute = false, CreateNoWindow = true });
      File.WriteAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "descendant.pid"), descendant.Id.ToString());
    }
    if (mode == "stop") Thread.Sleep(180000);
    return mode == "abort" || mode == "fail" || (mode == "recover" && first) ? 1 : 0;
  }
}
'@
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  $principal = New-ScheduledTaskPrincipal -UserId $identity -LogonType Interactive -RunLevel Limited
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity
  $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  function Starts([string]$mode) {
    $file = Join-Path $build "$mode.log"
    if (Test-Path -LiteralPath $file) { Get-Content -LiteralPath $file }
  }
  foreach ($mode in $modes) {
    $arguments = '"' + $child + '" --service --endpoint "https://' + $mode + '.example.test/" --generation "12345678-1234-1234-1234-123456789abc"'
    $action = New-ScheduledTaskAction -Execute $target -Argument $arguments -WorkingDirectory $build
    Register-ScheduledTask -TaskName "$name-$mode" -Action $action -Principal $principal -Trigger $trigger -Settings $settings | Out-Null
    Start-ScheduledTask -TaskName "$name-$mode"
  }
  $deadline = [DateTime]::UtcNow.AddSeconds(20)
  while (@($modes | Where-Object { @(Starts $_).Count -ne 1 }).Count -gt 0) {
    if ([DateTime]::UtcNow -ge $deadline) { throw 'Initial child attempts not observed' }
    Start-Sleep -Milliseconds 500
  }
  $stoppedPid = [int](@(Starts 'stop')[0])
  $abortPid = [int](@(Starts 'abort')[0])
  $deadline = [DateTime]::UtcNow.AddSeconds(10)
  while ((Get-CimInstance Win32_Process -Filter "ProcessId = $abortPid") -or -not (Test-Path -LiteralPath (Join-Path $build 'descendant.pid'))) {
    if ([DateTime]::UtcNow -ge $deadline) { throw 'Could not observe failed child and descendant fixture' }
    Start-Sleep -Milliseconds 200
  }
  if ((Get-ScheduledTask -TaskName "$name-abort").State -ne 'Running') { throw 'Pending retry was not owned by launcher' }
  $descendantPid = [int](Get-Content -LiteralPath (Join-Path $build 'descendant.pid'))
  Stop-ScheduledTask -TaskName "$name-stop"
  Stop-ScheduledTask -TaskName "$name-abort"
  $deadline = [DateTime]::UtcNow.AddSeconds(85)
  do {
    Start-Sleep -Milliseconds 500
    $recovered = (Get-ScheduledTask -TaskName "$name-recover").State -eq 'Ready' -and @(Starts 'recover').Count -eq 2
    $failed = (Get-ScheduledTask -TaskName "$name-fail").State -eq 'Ready' -and @(Starts 'fail').Count -eq 2
  } until (($recovered -and $failed) -or [DateTime]::UtcNow -ge $deadline)
  if (-not $recovered -or (Get-ScheduledTaskInfo -TaskName "$name-recover").LastTaskResult -ne 0) { throw 'Child exit 1 did not recover to exit 0' }
  if (-not $failed -or (Get-ScheduledTaskInfo -TaskName "$name-fail").LastTaskResult -ne 1) { throw 'Exhausted child retry did not propagate its nonzero exit' }
  if (@(Starts 'normal').Count -ne 1 -or (Get-ScheduledTaskInfo -TaskName "$name-normal").LastTaskResult -ne 0) { throw 'Normal exit was retried' }
  if (@(Starts 'abort').Count -ne 1 -or @(Starts 'stop').Count -ne 1) { throw 'Stopped Task retried' }
  foreach ($processId in @($stoppedPid,$descendantPid)) {
    $remaining = Get-CimInstance Win32_Process -Filter "ProcessId = $processId"
    if ($remaining -and $remaining.ExecutablePath -eq $child) { throw 'Old Job retained a child or descendant' }
  }
  'Windows background launcher recovery, exhausted retry, normal exit, active Stop, pending-retry Stop and descendant cleanup passed'
} finally {
  foreach ($mode in $modes) {
    $task = Get-ScheduledTask -TaskName "$name-$mode" -ErrorAction SilentlyContinue
    if ($task) {
      if ($task.State -eq 'Running') { Stop-ScheduledTask -TaskName "$name-$mode" -ErrorAction SilentlyContinue }
      Unregister-ScheduledTask -TaskName "$name-$mode" -Confirm:$false
    }
  }
  # A failed fixture must also clean up its uniquely scoped synthetic executable.
  Get-CimInstance Win32_Process -Filter "Name = 'rca-standard-windows-candidate.exe'" |
    Where-Object { $_.ExecutablePath -eq $child } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
