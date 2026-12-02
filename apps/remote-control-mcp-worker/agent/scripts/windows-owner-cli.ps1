[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][ValidateSet('Register','Dispatch','Remove')][string]$Action,
  [string]$PackageRoot,
  [string[]]$Arguments = @(),
  [string]$ModuleSource,
  [string]$StoreVerifierPath
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or -not $env:LOCALAPPDATA) {
  throw 'A local Windows owner profile is required.'
}
Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1') -ErrorAction Stop
$owner = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($owner.IsSystem) { throw 'SYSTEM is not an RCA owner.' }
$sid = $owner.User.Value
$store = [IO.Path]::GetFullPath([IO.Path]::Combine($env:LOCALAPPDATA,'mcp-workers','remote-control'))
$programs = [IO.Path]::Combine($store,'programs')
$bin = [IO.Path]::Combine($store,'bin')
$recordPath = [IO.Path]::Combine($store,'owner-cli-registration.json')
$files = @('rca.cmd','rca-cli.ps1','windows-owner-cli.ps1','windows-private-store.ps1','verify-windows-native.ps1')
$cmdText = "@echo off`r`nsetlocal DisableDelayedExpansion`r`n`"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`" -NoProfile -ExecutionPolicy Bypass -File `"%~dp0rca-cli.ps1`" %*`r`nexit /b %ERRORLEVEL%`r`n"
$dispatcherText = @'
$ErrorActionPreference = 'Stop'
$forwarded = @($args)
& (Join-Path $PSScriptRoot 'windows-owner-cli.ps1') -Action Dispatch -Arguments $forwarded
exit $LASTEXITCODE
'@
$registryPath = 'Environment'

function Assert-PrivateStore {
  $check = if ($StoreVerifierPath) { $StoreVerifierPath } else { Join-Path $PSScriptRoot 'windows-private-store.ps1' }
  if (-not (Test-Path -LiteralPath $check -PathType Leaf)) {
    $check = Join-Path $PackageRoot 'apps/remote-control-agent/scripts/windows-private-store.ps1'
  }
  if (-not (Test-Path -LiteralPath $check -PathType Leaf)) { throw 'RCA private store verifier is missing.' }
  & $check -Action Check -Directory $store | Out-Null
}

function Get-Registration([bool]$allowMissingFiles = $false,[bool]$forRegistration = $false) {
  if (-not (Test-Path -LiteralPath $recordPath -PathType Leaf)) { return $null }
  $item = Get-Item -LiteralPath $recordPath -Force
  if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'RCA CLI registration record is linked.' }
  $raw = Get-Content -LiteralPath $recordPath -Raw -ErrorAction Stop
  $record = $raw | ConvertFrom-Json -ErrorAction Stop
  if ($record.schema -ne 2 -or $record.owner_sid -cne $sid -or
      $record.directory -cne $bin -or $record.file_hashes -isnot [System.Management.Automation.PSCustomObject] -or
      $record.owned_files -isnot [System.Management.Automation.PSCustomObject]) {
    throw 'RCA CLI registration ownership is unconfirmed.'
  }
  if ($record.owned_directory -isnot [bool] -or $record.path_existed_before -isnot [bool] -or
      [string]$record.path_registration -notin @('files_pending','pending','owned','preexisting','user_modified') -or
      [string]$record.path_value_kind -notin @('String','ExpandString')) {
    throw 'RCA CLI registration ownership is unconfirmed.'
  }
  if ($record.owned_path_entry -and [string]$record.owned_path_entry -cne $bin) {
    throw 'RCA CLI PATH ownership record is invalid.'
  }
  $previousHashesProperty = $record.PSObject.Properties['previous_file_hashes']
  if ($previousHashesProperty) {
    if ($previousHashesProperty.Value -isnot [System.Management.Automation.PSCustomObject]) {
      throw 'RCA CLI prior file inventory is invalid.'
    }
    foreach ($name in $files) {
      $previous = $previousHashesProperty.Value.PSObject.Properties[$name]
      if ($null -eq $previous -or [string]$previous.Value -cnotmatch '^[a-f0-9]{64}$') {
        throw 'RCA CLI prior file inventory is incomplete.'
      }
    }
  }
  foreach ($name in $files) {
    $hash = $record.file_hashes.PSObject.Properties[$name]
    $owned = $record.owned_files.PSObject.Properties[$name]
    if ($null -eq $hash -or [string]$hash.Value -cnotmatch '^[a-f0-9]{64}$' -or
        $null -eq $owned -or $owned.Value -isnot [bool]) {
      throw 'RCA CLI registration inventory is incomplete.'
    }
    $ownedFile = Join-Path $bin $name
    if (-not (Test-Path -LiteralPath $ownedFile -PathType Leaf)) {
      if ($allowMissingFiles) { continue }
      throw 'An RCA-owned CLI file is missing; preserving the entry and PATH.'
    }
    if ($forRegistration) { continue }
    if ($allowMissingFiles -and -not [bool]$owned.Value) { continue }
    if ((Get-Sha256 $ownedFile) -cne [string]$hash.Value) {
      throw 'An RCA-owned CLI file changed; preserving the entry and PATH.'
    }
  }
  return $record
}

function Get-PathKey([bool]$write) {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($registryPath,$write)
  if (-not $key -and $write) { $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($registryPath,$true) }
  return $key
}

function Get-PathState {
  $key = Get-PathKey $false
  if (-not $key) { return @{ key=$null; value=''; kind=[Microsoft.Win32.RegistryValueKind]::ExpandString; exists=$false } }
  try {
    $exists = @($key.GetValueNames()) -contains 'Path'
    if (-not $exists) { return @{ key=$key; value=''; kind=[Microsoft.Win32.RegistryValueKind]::ExpandString; exists=$false } }
    $kind = $key.GetValueKind('Path')
    if ($kind -notin @([Microsoft.Win32.RegistryValueKind]::String,[Microsoft.Win32.RegistryValueKind]::ExpandString)) {
      throw 'Current-user PATH has an unsupported registry type; preserving it.'
    }
    return @{ key=$key; value=[string]$key.GetValue('Path',$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); kind=$kind; exists=$true }
  } catch { $key.Dispose(); throw }
}

function Get-FreshEffectivePath {
  $machineKey = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\CurrentControlSet\Control\Session Manager\Environment',$false)
  $userState = Get-PathState
  try {
    $machineValue = ''
    $machineKind = [Microsoft.Win32.RegistryValueKind]::ExpandString
    if ($machineKey -and @($machineKey.GetValueNames()) -contains 'Path') {
      $machineKind = $machineKey.GetValueKind('Path')
      if ($machineKind -notin @([Microsoft.Win32.RegistryValueKind]::String,[Microsoft.Win32.RegistryValueKind]::ExpandString)) {
        throw 'System PATH has an unsupported registry type; command availability cannot be verified.'
      }
      $machineValue = [string]$machineKey.GetValue('Path',$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    }
    $machinePath = if ($machineKind -eq [Microsoft.Win32.RegistryValueKind]::ExpandString) {
      [Environment]::ExpandEnvironmentVariables($machineValue)
    } else { $machineValue }
    $userPath = if ($userState.kind -eq [Microsoft.Win32.RegistryValueKind]::ExpandString) {
      [Environment]::ExpandEnvironmentVariables($userState.value)
    } else { $userState.value }
    if ($machinePath -and $userPath) { return $machinePath + ';' + $userPath }
    if ($machinePath) { return $machinePath }
    return $userPath
  } finally {
    if ($machineKey) { $machineKey.Dispose() }
    if ($userState.key) { $userState.key.Dispose() }
  }
}

function Normalize-PathEntry([string]$entry,[Microsoft.Win32.RegistryValueKind]$kind) {
  if (-not $entry) { return $null }
  $value = $entry
  if ($value.Length -ge 2 -and $value.StartsWith('"') -and $value.EndsWith('"')) { $value = $value.Substring(1,$value.Length-2) }
  elseif ($value.Contains('"')) { return $null }
  try {
    $expanded = if ($kind -eq [Microsoft.Win32.RegistryValueKind]::ExpandString) {
      [Environment]::ExpandEnvironmentVariables($value)
    } else { $value }
    if (-not [IO.Path]::IsPathRooted($expanded)) { return $null }
    return [IO.Path]::GetFullPath($expanded).TrimEnd([char[]]@('\','/')).ToUpperInvariant()
  } catch { return $null }
}

function Get-Entries([string]$value) { return ,@($value.Split([char[]]@(';'),[StringSplitOptions]::None)) }

function Write-Path([string]$value,[Microsoft.Win32.RegistryValueKind]$kind,[bool]$exists) {
  $key = Get-PathKey $true
  if (-not $key) { throw 'Current-user PATH is not writable.' }
  try {
    if ($exists) { $key.SetValue('Path',$value,$kind) }
    else { $key.SetValue('Path',$value,[Microsoft.Win32.RegistryValueKind]::ExpandString) }
  } finally { $key.Dispose() }
}

function Remove-PathValue {
  $key = Get-PathKey $true
  if (-not $key) { throw 'Current-user PATH is not writable.' }
  try { $key.DeleteValue('Path',$false) } finally { $key.Dispose() }
}

function Notify-EnvironmentChanged {
  try {
    if (-not ('RcaOwnerCli.EnvironmentNotify' -as [type])) {
      Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace RcaOwnerCli {
  public static class EnvironmentNotify {
    [DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Auto)]
    public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam,
      string lParam, uint flags, uint timeout, out UIntPtr result);
  }
}
'@ -ErrorAction Stop | Out-Null
    }
    $ignored = [UIntPtr]::Zero
    [void][RcaOwnerCli.EnvironmentNotify]::SendMessageTimeout([IntPtr]0xffff,0x001a,[UIntPtr]::Zero,'Environment',2,5000,[ref]$ignored)
  } catch { }
}

function Write-Record([object]$record) {
  $temporary = $recordPath + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
  $json = $record | ConvertTo-Json -Depth 4 -Compress
  [IO.File]::WriteAllText($temporary,$json + "`n",[Text.UTF8Encoding]::new($false))
  try {
    Set-PrivateFileOwner $temporary
    if (Test-Path -LiteralPath $recordPath) { [IO.File]::Replace($temporary,$recordPath,[NullString]::Value) }
    else { [IO.File]::Move($temporary,$recordPath) }
  } finally { if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force } }
}

function Get-Sha256([string]$path) { return (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() }

function Set-PrivateFileOwner([string]$path) {
  $acl = [IO.File]::GetAccessControl($path)
  $acl.SetOwner($owner.User)
  [IO.File]::SetAccessControl($path,$acl)
}

function Test-CommandCollision {
  $expected = [IO.Path]::GetFullPath((Join-Path $bin 'rca.cmd'))
  $script = '$resolved = Get-Command -Name ''rca'' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1; if ($resolved) { $source = if ($resolved.Path) { [string]$resolved.Path } else { [string]$resolved.Source }; [Console]::Out.WriteLine($source); exit 0 }; exit 2'
  $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($script))
  $start = [Diagnostics.ProcessStartInfo]::new()
  $start.FileName = Join-Path $PSHOME 'powershell.exe'
  $start.Arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ' + $encoded
  $start.UseShellExecute = $false
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  $start.EnvironmentVariables['PATH'] = Get-FreshEffectivePath
  $process = [Diagnostics.Process]::new()
  $process.StartInfo = $start
  try {
    $null = $process.Start()
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    if (-not $process.WaitForExit(5000)) {
      $process.Kill()
      $process.WaitForExit()
      Write-Warning 'Could not verify RCA command resolution in a fresh PowerShell; stable CLI availability remains unconfirmed.'
      return $true
    }
    $source = $stdoutTask.GetAwaiter().GetResult().Trim()
    $stderr = $stderrTask.GetAwaiter().GetResult().Trim()
    if ($process.ExitCode -ne 0 -or -not $source) {
      Write-Warning ('Could not verify RCA command resolution in a fresh PowerShell; stable CLI availability remains unconfirmed.' + $(if ($stderr) { ' ' + $stderr } else { '' }))
      return $true
    }
    if ([IO.Path]::IsPathRooted($source) -and [string]::Equals([IO.Path]::GetFullPath($source),$expected,[StringComparison]::OrdinalIgnoreCase)) { return $false }
    Write-Warning ('An existing rca command takes precedence in a fresh PowerShell: ' + $source)
    Write-Warning ('Use the stable absolute entry directly: ' + $expected)
    return $true
  } catch {
    Write-Warning ('Could not verify RCA command resolution in a fresh PowerShell; stable CLI availability remains unconfirmed. ' + $_.Exception.Message)
    return $true
  } finally { $process.Dispose() }
}

function Ensure-PrivateBin {
  if (Test-Path -LiteralPath $bin) {
    $item = Get-Item -LiteralPath $bin -Force
    if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'RCA CLI directory is not a regular private directory.' }
    $acl = [IO.Directory]::GetAccessControl($bin)
    if (-not $acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -cne $sid) { throw 'RCA CLI directory ownership is unsafe.' }
    return $false
  }
  $null = [IO.Directory]::CreateDirectory($bin)
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetOwner($owner.User)
  $acl.SetAccessRuleProtection($true,$false)
  $inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
  foreach ($identity in @($owner.User,[Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
    $rule = [Security.AccessControl.FileSystemAccessRule]::new($identity,[Security.AccessControl.FileSystemRights]::FullControl,$inherit,[Security.AccessControl.PropagationFlags]::None,[Security.AccessControl.AccessControlType]::Allow)
    $acl.AddAccessRule($rule)
  }
  [IO.Directory]::SetAccessControl($bin,$acl)
  return $true
}

function Register-OwnerCli {
  if (-not $PackageRoot) { throw 'Verified RCA package root required.' }
  $package = [IO.Path]::GetFullPath($PackageRoot)
  if (-not $package.StartsWith($programs + '\',[StringComparison]::OrdinalIgnoreCase)) { throw 'RCA package is outside its private programs directory.' }
  $version = [IO.Path]::GetFileName($package) -replace '-windows-x64$',''
  if ($version -cnotmatch '^v[0-9]+\.[0-9]+\.[0-9]+(?:-rust-candidate\.[1-9][0-9]*)?$' -or
      [IO.Path]::GetFileName($package) -cne ($version + '-windows-x64')) { throw 'RCA package version is not canonical.' }
  $verifier = Join-Path $package 'apps/remote-control-agent/scripts/verify-windows-native.ps1'
  & $verifier -Root $package -Version $version | Out-Null
  Assert-PrivateStore
  $createdBin = Ensure-PrivateBin
  if ($ModuleSource) { $sourceHelperBytes = [Text.UTF8Encoding]::new($false).GetBytes($ModuleSource) }
  elseif ($PSScriptRoot) {
    $sourceHelper = Join-Path $PSScriptRoot 'windows-owner-cli.ps1'
    if (Test-Path -LiteralPath $sourceHelper -PathType Leaf) { $sourceHelperBytes = [IO.File]::ReadAllBytes($sourceHelper) }
    else { throw 'Verified owner CLI module source is missing.' }
  } else { throw 'Verified owner CLI module source is missing.' }
  $sourceStoreVerifier = if ($PSScriptRoot) { Join-Path $PSScriptRoot 'windows-private-store.ps1' } else { $null }
  if (-not $sourceStoreVerifier -or -not (Test-Path -LiteralPath $sourceStoreVerifier -PathType Leaf)) {
    $sourceStoreVerifier = Join-Path $package 'apps/remote-control-agent/scripts/windows-private-store.ps1'
  }
  $expected = @{
    'rca.cmd' = [Text.Encoding]::ASCII.GetBytes($cmdText)
    'rca-cli.ps1' = [Text.Encoding]::UTF8.GetBytes($dispatcherText)
    'windows-owner-cli.ps1' = $sourceHelperBytes
    'windows-private-store.ps1' = [IO.File]::ReadAllBytes($sourceStoreVerifier)
    'verify-windows-native.ps1' = [IO.File]::ReadAllBytes((Join-Path $package 'apps/remote-control-agent/scripts/verify-windows-native.ps1'))
  }
  $old = Get-Registration $true $true
  $ownedDirectory = if ($old) { [bool]$old.owned_directory } else { [bool]$createdBin }
  $ownedFiles = [ordered]@{}
  $expectedHashes = [ordered]@{}
  foreach ($name in $files) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $newHash = [BitConverter]::ToString($sha.ComputeHash($expected[$name])).Replace('-','').ToLowerInvariant() }
    finally { $sha.Dispose() }
    $target = Join-Path $bin $name
    if (Test-Path -LiteralPath $target) {
      $item = Get-Item -LiteralPath $target -Force
      if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'RCA CLI file is not a regular file.' }
      $actual = Get-Sha256 $target
      $previousHashesProperty = if ($old) { $old.PSObject.Properties['previous_file_hashes'] } else { $null }
      $oldHash = if ($previousHashesProperty) { [string]$previousHashesProperty.Value.$name } elseif ($old) { [string]$old.file_hashes.$name } else { $null }
      $wasOwned = if ($old) { [bool]$old.owned_files.$name } else { $false }
      if (($wasOwned -and $actual -cne $oldHash -and $actual -cne $newHash) -or
          (-not $wasOwned -and $actual -cne $newHash)) {
        throw 'An existing RCA CLI file was modified or is not owned; preserving it.'
      }
      $ownedFiles[$name] = $wasOwned
    } else {
      if ($old -and -not [bool]$old.owned_files.$name) {
        throw 'A pre-existing RCA CLI file is missing; preserving the ownership record.'
      }
      $ownedFiles[$name] = $true
    }
    $expectedHashes[$name] = $newHash
  }
  $priorPath = Get-PathState
  try {
    $priorOwnedPath = if ($old) { $old.owned_path_entry } else { $null }
    $priorPathStatus = if ($old) { [string]$old.path_registration } else { 'files_pending' }
    $priorPathExisted = if ($old) { [bool]$old.path_existed_before } else { [bool]$priorPath.exists }
    $priorPathKind = if ($old) { [string]$old.path_value_kind } else { [string]$priorPath.kind }
    # Record file ownership before creating or replacing any support file. A
    # retry can then repair a partial write, and uninstall can identify its files.
    $previousHashes = if ($old) { $old.file_hashes } else { $expectedHashes }
    Write-Record @{schema=2;owner_sid=$sid;directory=$bin;file_hashes=$expectedHashes;previous_file_hashes=$previousHashes;owned_files=$ownedFiles;owned_path_entry=$priorOwnedPath;path_registration=$priorPathStatus;path_existed_before=$priorPathExisted;path_value_kind=$priorPathKind;owned_directory=$ownedDirectory}
  } finally { if ($priorPath.key) { $priorPath.key.Dispose() } }
  $hashes = [ordered]@{}
  foreach ($name in $files) {
    $target = Join-Path $bin $name
    if ($ownedFiles[$name]) {
      $temporary = $target + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
      [IO.File]::WriteAllBytes($temporary,$expected[$name])
      try {
        Set-PrivateFileOwner $temporary
        if (Test-Path -LiteralPath $target) { [IO.File]::Replace($temporary,$target,[NullString]::Value) }
        else { [IO.File]::Move($temporary,$target) }
      }
      finally { if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force } }
    }
    $hashes[$name] = Get-Sha256 $target
  }
  $pathState = Get-PathState
  try {
    $entries = Get-Entries $pathState.value
    $equivalent = @($entries | Where-Object { (Normalize-PathEntry $_ $pathState.kind) -ceq (Normalize-PathEntry $bin $pathState.kind) })
    $owned = if ($old -and $old.owned_path_entry) { [string]$old.owned_path_entry } else { $null }
    $existedBefore = if ($old) { [bool]$old.path_existed_before } else { [bool]$pathState.exists }
    $kindBefore = if ($old) { [string]$old.path_value_kind } else { [string]$pathState.kind }
    $oldPathStatus = if ($old) { [string]$old.path_registration } else { '' }
    if (-not $equivalent.Count -and $oldPathStatus -ceq 'user_modified') {
      Write-Warning 'RCA PATH was removed or changed by the user; preserving that choice during upgrade.'
      return $false
    }
    if (-not $equivalent.Count -and $oldPathStatus -ceq 'preexisting') {
      Write-Record @{schema=2;owner_sid=$sid;directory=$bin;file_hashes=$hashes;owned_files=$ownedFiles;owned_path_entry=$null;path_registration='user_modified';path_existed_before=$old.path_existed_before;path_value_kind=$old.path_value_kind;owned_directory=$ownedDirectory}
      Write-Warning 'The pre-existing RCA PATH entry was removed or changed by the user; preserving that choice during upgrade.'
      return $false
    }
    $oldStillOwned = $owned -and @($entries | Where-Object { $_ -ceq $owned }).Count -eq 1 -and @($entries | Where-Object { (Normalize-PathEntry $_ $pathState.kind) -ceq (Normalize-PathEntry $bin $pathState.kind) }).Count -eq 1
    $recoverablePending = $old -and $owned -ceq $bin -and $oldPathStatus -ceq 'pending'
    if (-not $equivalent.Count -and $old -and $owned -and -not $oldStillOwned -and -not $recoverablePending) {
      Write-Record @{schema=2;owner_sid=$sid;directory=$bin;file_hashes=$hashes;owned_files=$ownedFiles;owned_path_entry=$null;path_registration='user_modified';path_existed_before=$old.path_existed_before;path_value_kind=$old.path_value_kind;owned_directory=$ownedDirectory}
      Write-Warning 'RCA files are installed, but the previously registered PATH entry changed; preserving the user PATH.'
      return $false
    }
    if (-not $equivalent.Count) {
      $owned = $bin
      $next = if ($pathState.exists) { $pathState.value + ';' + $bin } else { $bin }
      Write-Record @{schema=2;owner_sid=$sid;directory=$bin;file_hashes=$hashes;owned_files=$ownedFiles;owned_path_entry=$owned;path_registration='pending';path_existed_before=$existedBefore;path_value_kind=$kindBefore;owned_directory=$ownedDirectory}
      Write-Path $next $pathState.kind $pathState.exists
      Notify-EnvironmentChanged
    } else {
      $retained = if ($oldStillOwned) { $owned } else { $null }
      Write-Record @{schema=2;owner_sid=$sid;directory=$bin;file_hashes=$hashes;owned_files=$ownedFiles;owned_path_entry=$retained;path_registration=$(if ($retained) {'owned'} else {'preexisting'});path_existed_before=$(if ($old) {$old.path_existed_before} else {$true});path_value_kind=$(if ($old) {$old.path_value_kind} else {[string]$pathState.kind});owned_directory=$ownedDirectory}
    }
    $check = Get-PathState
    try {
      if (-not (@((Get-Entries $check.value) | Where-Object { (Normalize-PathEntry $_ $check.kind) -ceq (Normalize-PathEntry $bin $check.kind) }).Count)) { throw 'RCA user PATH registration could not be confirmed.' }
    } finally { if ($check.key) { $check.key.Dispose() } }
    # The registry write and read-back are complete at this point. Record the
    # ownership transition before checking current-process command precedence;
    # a collision makes short-command availability false, not the PATH write
    # pending or unowned.
    if ($owned -and $oldPathStatus -cne 'owned') {
      Write-Record @{schema=2;owner_sid=$sid;directory=$bin;file_hashes=$hashes;owned_files=$ownedFiles;owned_path_entry=$owned;path_registration='owned';path_existed_before=$existedBefore;path_value_kind=$kindBefore;owned_directory=$ownedDirectory}
    }
    if (Test-CommandCollision) { return $false }
    Write-Output ('RCA command: ' + (Join-Path $bin 'rca.cmd'))
    Write-Output 'Open a new terminal to refresh PATH. Existing terminals and an already-running Agent keep their current environment.'
    return $true
  } finally { if ($pathState.key) { $pathState.key.Dispose() } }
}

function Get-CurrentManager {
  $name = 'RCA-Remote-Control-v2-' + $sid.Replace('-','_')
  $tasks = @(Get-ScheduledTask -TaskPath '\' -ErrorAction Stop | Where-Object { $_.TaskName -ieq $name })
  if ($tasks.Count -ne 1) { throw 'The RCA owner Task is missing or ambiguous; use the versioned recovery entry if available.' }
  $task = $tasks[0]
  try {
    $principal = [string]$task.Principal.UserId
    $taskSid = if ($principal -match '^S-1-[0-9]+(?:-[0-9]+)+$') {
      ([Security.Principal.SecurityIdentifier]::new($principal)).Value
    } else {
      ([Security.Principal.NTAccount]::new($principal)).Translate([Security.Principal.SecurityIdentifier]).Value
    }
  } catch { throw 'RCA owner Task identity cannot be verified.' }
  if ($taskSid -cne $sid -or [string]$task.Principal.RunLevel -ne 'Limited' -or
      [string]$task.Principal.LogonType -notin @('Interactive','InteractiveToken') -or $task.Actions.Count -ne 1 -or $task.Triggers.Count -ne 1) {
    throw 'RCA owner Task identity or permissions are untrusted.'
  }
  if ([string]$task.Triggers[0].CimClass.CimClassName -notlike '*LogonTrigger') {
    throw 'RCA owner Task trigger is untrusted.'
  }
  $action = $task.Actions[0]
  $arguments = [string]$action.Arguments
  if ($arguments -cnotmatch '^"([^"]+)" --service --endpoint "(https://[A-Za-z0-9.-]+(?::[0-9]+)?/)" --generation "([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12})"$') {
    throw 'RCA owner Task command is untrusted.'
  }
  $entry = [IO.Path]::GetFullPath($Matches[1])
  $base = [IO.Path]::GetFullPath($programs).TrimEnd('\') + '\'
  $execute = [IO.Path]::GetFullPath([string]$action.Execute)
  if (-not $execute.StartsWith($base,[StringComparison]::OrdinalIgnoreCase) -or
      -not $entry.StartsWith($base,[StringComparison]::OrdinalIgnoreCase)) { throw 'RCA Task target is outside its private programs directory.' }
  $relative = $execute.Substring($base.Length)
  $version = ($relative -split '\\')[0] -replace '-windows-x64$',''
  $expectedExecute = [IO.Path]::Combine($programs,$version+'-windows-x64','bin','rca-background.exe')
  $expectedEntry = [IO.Path]::Combine($programs,$version+'-windows-x64','apps','remote-control-agent','.build','rca-standard-windows-candidate.exe')
  if ($version -cnotmatch '^v[0-9]+\.[0-9]+\.[0-9]+(?:-rust-candidate\.[1-9][0-9]*)?$' -or
      -not [string]::Equals($execute,$expectedExecute,[StringComparison]::OrdinalIgnoreCase) -or
      -not [string]::Equals($entry,$expectedEntry,[StringComparison]::OrdinalIgnoreCase)) { throw 'RCA Task version target is missing or ambiguous.' }
  $directory = [IO.Path]::Combine($programs,$version+'-windows-x64')
  $directoryItem = Get-Item -LiteralPath $directory -Force -ErrorAction Stop
  if (($directoryItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or -not $directoryItem.PSIsContainer) {
    throw 'RCA Task version directory is linked or invalid.'
  }
  foreach ($path in @($expectedExecute,$entry)) {
    $item = Get-Item -LiteralPath $path -Force -ErrorAction Stop
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or $item.PSIsContainer) { throw 'RCA Task file target is linked or invalid.' }
  }
  $storeVerifier = Join-Path $bin 'windows-private-store.ps1'
  if (-not (Test-Path -LiteralPath $storeVerifier -PathType Leaf)) { throw 'RCA version ACL verifier is missing.' }
  & $storeVerifier -Action CheckVersion -Directory $store -VersionDirectory $directory | Out-Null
  $verify = Join-Path $PSScriptRoot 'verify-windows-native.ps1'
  & $verify -Root $directory -Version $version | Out-Null
  $storeVerifier = [IO.Path]::Combine($directory,'apps','remote-control-agent','scripts','windows-private-store.ps1')
  & $storeVerifier -Action Check -Directory $store | Out-Null
  $manager = [IO.Path]::Combine($directory,'rca.cmd')
  if (-not (Test-Path -LiteralPath $manager -PathType Leaf)) { throw 'RCA installed manager is missing.' }
  $again = @(Get-ScheduledTask -TaskPath '\' -ErrorAction Stop | Where-Object { $_.TaskName -ieq $name })
  if ($again.Count -ne 1 -or [string]$again[0].Actions[0].Execute -cne [string]$action.Execute -or
      [string]$again[0].Actions[0].Arguments -cne $arguments -or
      [string]$again[0].Principal.UserId -cne $principal -or
      [string]$again[0].Principal.RunLevel -cne [string]$task.Principal.RunLevel -or
      [string]$again[0].Principal.LogonType -cne [string]$task.Principal.LogonType -or
      [string]$again[0].Triggers[0].CimClass.CimClassName -cne [string]$task.Triggers[0].CimClass.CimClassName) {
    throw 'RCA owner Task changed while resolving its manager.'
  }
  return $manager
}

function Remove-OwnerCli {
  Assert-PrivateStore
  # Missing files are safe to treat as already removed: this makes cleanup
  # restartable if a prior uninstall was interrupted after deleting some files.
  $record = Get-Registration $true
  if (-not $record) {
    $current = Get-PathState
    try {
      $hasEntry = @((Get-Entries $current.value) | Where-Object { (Normalize-PathEntry $_ $current.kind) -ceq (Normalize-PathEntry $bin $current.kind) }).Count -gt 0
    } finally { if ($current.key) { $current.key.Dispose() } }
    $hasFiles = @($files | Where-Object { Test-Path -LiteralPath (Join-Path $bin $_) }).Count -gt 0
    if ($hasEntry -or $hasFiles) { throw 'RCA CLI ownership record is absent while stable CLI files or PATH remain; verified versioned files are retained for recovery.' }
    Write-Output 'cli_registration_absent'
    return
  }
  $pathRetainsBin = $false
  $pathState = Get-PathState
  try {
    $entries = Get-Entries $pathState.value
    $owned = [string]$record.owned_path_entry
    if ($owned) {
      $exact = @($entries | Where-Object { $_ -ceq $owned })
      $equivalent = @($entries | Where-Object { (Normalize-PathEntry $_ $pathState.kind) -ceq (Normalize-PathEntry $bin $pathState.kind) })
      if ($exact.Count -eq 1 -and $equivalent.Count -eq 1) {
        $kept = @($entries | Where-Object { $_ -cne $owned })
        $next = $kept -join ';'
        if ($next -cne $pathState.value) {
          if (-not [bool]$record.path_existed_before -and $kept.Count -eq 0) { Remove-PathValue }
          else { Write-Path $next $pathState.kind $pathState.exists }
          Notify-EnvironmentChanged
        }
      } elseif ($exact.Count -gt 0 -or $equivalent.Count -gt 0) {
        Write-Warning 'RCA PATH ownership became ambiguous; preserving the user PATH entry.'
        throw 'RCA PATH cleanup is ambiguous; verified versioned files are retained for recovery.'
      }
    }
  } finally { if ($pathState.key) { $pathState.key.Dispose() } }
  if (-not $record.owned_path_entry -and $record.path_registration -in @('preexisting','user_modified')) {
    $current = Get-PathState
    try {
      if (@((Get-Entries $current.value) | Where-Object { (Normalize-PathEntry $_ $current.kind) -ceq (Normalize-PathEntry $bin $current.kind) }).Count) {
        $pathRetainsBin = $true
        Write-Warning 'The RCA directory PATH entry is not RCA-owned; preserving it and the directory.'
      }
    } finally { if ($current.key) { $current.key.Dispose() } }
  }
  foreach ($name in $files) {
    $path = Join-Path $bin $name
    if ([bool]$record.owned_files.$name -and (Test-Path -LiteralPath $path)) {
      if ((Get-Sha256 $path) -cne [string]$record.file_hashes.$name) {
        Write-Warning ('RCA-owned CLI file was modified; preserving it: ' + $path)
        throw 'RCA CLI cleanup is incomplete; verified versioned files are retained for recovery.'
      }
      if ([bool]$record.owned_files.$name) { Remove-Item -LiteralPath $path -Force -ErrorAction Stop }
    }
  }
  Remove-Item -LiteralPath $recordPath -Force -ErrorAction Stop
  if ([bool]$record.owned_directory -and -not $pathRetainsBin -and
      (Test-Path -LiteralPath $bin -PathType Container) -and @(Get-ChildItem -LiteralPath $bin -Force).Count -eq 0) {
    Remove-Item -LiteralPath $bin -Force
  }
  Write-Output 'cli_registration_removed'
}

switch ($Action) {
  Register {
    if (Register-OwnerCli) { Write-Output 'RCA_OWNER_CLI_REGISTERED' }
    else { Write-Output 'RCA_OWNER_CLI_UNCONFIRMED' }
  }
  Dispatch {
    Assert-PrivateStore
    $null = Get-Registration
    if (Test-Path -LiteralPath ([IO.Path]::Combine($store,'windows-native-upgrade.json'))) {
      throw ('RCA upgrade transaction is unresolved. Use a verified versioned recovery entry from ' + $programs)
    }
    $manager = Get-CurrentManager
    & $manager @Arguments
    exit $LASTEXITCODE
  }
  Remove { Remove-OwnerCli }
}
