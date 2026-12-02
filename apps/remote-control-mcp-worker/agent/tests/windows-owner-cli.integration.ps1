[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$PackageRoot)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or [Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
  throw 'Owner CLI integration requires an isolated Windows Actions runner.'
}
$package = [IO.Path]::GetFullPath($PackageRoot)
$manifest = Get-Content -LiteralPath (Join-Path $package 'bundle.json') -Raw | ConvertFrom-Json
$version = [string]$manifest.version
if ($version -notmatch '^v[0-9]+\.[0-9]+\.[0-9]+$') { throw 'Reviewed Windows candidate version is invalid.' }
$taskScript = Join-Path $package 'apps/remote-control-agent/scripts/windows-user-task.ps1'
$taskSource = Get-Content -LiteralPath $taskScript -Raw
$moduleMatch = [regex]::Match($taskSource,"\`$ownerCliModuleBase64\s*=\s*'([A-Za-z0-9+/=]+)'")
if (-not $moduleMatch.Success) { throw 'Packaged owner CLI module is missing.' }
$moduleSource = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($moduleMatch.Groups[1].Value))
$tokens = $null
$parseErrors = $null
$null = [Management.Automation.Language.Parser]::ParseInput($moduleSource,[ref]$tokens,[ref]$parseErrors)
if ($parseErrors.Count -ne 0) { throw ('Packaged owner CLI module does not parse: ' + (($parseErrors | ForEach-Object Message) -join '; ')) }
$module = [ScriptBlock]::Create($moduleSource)

$oldLocalAppData = $env:LOCALAPPDATA
$oldProcessPath = $env:PATH
$profile = Join-Path $env:RUNNER_TEMP ('rca-owner-cli-' + [guid]::NewGuid().ToString('N'))
$store = Join-Path $profile 'mcp-workers/remote-control'
$programs = Join-Path $store 'programs'
$versionDirectory = Join-Path $programs ($version + '-windows-x64')
$bin = Join-Path $store 'bin'
$storeVerifierSource = 'apps/remote-control-mcp-worker/agent/scripts/windows-private-store.ps1'
$ownerSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$ownerName = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$taskName = 'RCA-Remote-Control-v2-' + $ownerSid.Value.Replace('-','_')
$oldPathKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$true)
$createdPathKey = $false
if (-not $oldPathKey) {
  $oldPathKey = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment',$true)
  $createdPathKey = $true
}
$hadPath = @($oldPathKey.GetValueNames()) -contains 'Path'
$oldPath = if ($hadPath) { [string]$oldPathKey.GetValue('Path',$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) } else { $null }
$oldPathKind = if ($hadPath) { $oldPathKey.GetValueKind('Path') } else { $null }

function Set-CurrentUserPath([string]$value,[Microsoft.Win32.RegistryValueKind]$kind) {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$true)
  try { $key.SetValue('Path',$value,$kind) } finally { $key.Dispose() }
}

function Get-CurrentUserPath {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$false)
  try {
    if (@($key.GetValueNames()) -notcontains 'Path') { return @{value='';kind=$null;exists=$false} }
    return @{value=[string]$key.GetValue('Path',$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames);kind=$key.GetValueKind('Path');exists=$true}
  } finally { $key.Dispose() }
}

function Set-PrivateDirectory([string]$path) {
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetOwner($ownerSid)
  $acl.SetAccessRuleProtection($true,$false)
  $inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
  foreach ($identity in @($ownerSid,[Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
    $rule = [Security.AccessControl.FileSystemAccessRule]::new($identity,[Security.AccessControl.FileSystemRights]::FullControl,$inherit,[Security.AccessControl.PropagationFlags]::None,[Security.AccessControl.AccessControlType]::Allow)
    $acl.AddAccessRule($rule)
  }
  [IO.Directory]::SetAccessControl($path,$acl)
}

function Set-PrivateFile([string]$path) {
  $acl = [Security.AccessControl.FileSecurity]::new()
  $acl.SetOwner($ownerSid)
  $acl.SetAccessRuleProtection($true,$false)
  foreach ($identity in @($ownerSid,[Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
    $rule = [Security.AccessControl.FileSystemAccessRule]::new($identity,[Security.AccessControl.FileSystemRights]::FullControl,[Security.AccessControl.AccessControlType]::Allow)
    $acl.AddAccessRule($rule)
  }
  [IO.File]::SetAccessControl($path,$acl)
}

function Invoke-Registration([string]$action) {
  try {
    # Each registration is a fresh module invocation, matching a real CLI or
    # installer process instead of reusing one ScriptBlock's function scope.
    $registrationModule = [ScriptBlock]::Create($moduleSource)
    $output = @(& $registrationModule -Action $action -PackageRoot $versionDirectory -ModuleSource $moduleSource -StoreVerifierPath (Join-Path $package 'apps/remote-control-agent/scripts/windows-private-store.ps1'))
    return $output
  } catch { throw ('Embedded owner CLI ' + $action + ' failed: ' + $_.Exception.Message) }
}

function Invoke-PackagedCliRegistration {
  $taskPath = Join-Path $versionDirectory 'apps/remote-control-agent/scripts/windows-user-task.ps1'
  $body = "& '$($taskPath.Replace("'","''"))' -Action CliRegister -PackageRoot '$($versionDirectory.Replace("'","''"))'"
  $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($body))
  $psi = [Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'
  $psi.Arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ' + $encoded
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.EnvironmentVariables['LOCALAPPDATA'] = $profile
  $psi.EnvironmentVariables['PATH'] = $bin + ';' + $oldProcessPath
  $process = [Diagnostics.Process]::Start($psi)
  if (-not $process.WaitForExit(30000)) {
    & (Join-Path $env:SystemRoot 'System32/taskkill.exe') /PID $process.Id /T /F | Out-Null
    throw 'Packaged Windows user-task CLI registration exceeded 30 seconds.'
  }
  return [pscustomobject]@{exit_code=$process.ExitCode;stdout=$process.StandardOutput.ReadToEnd();stderr=$process.StandardError.ReadToEnd()}
}

function Invoke-ChildRca([string[]]$arguments,[string]$pathValue) {
  $script = Join-Path $env:RUNNER_TEMP ('rca-child-' + [guid]::NewGuid().ToString('N') + '.ps1')
  $quotedArguments = ($arguments | ForEach-Object { "'" + $_.Replace("'","''") + "'" }) -join ','
  $body = @"
`$ErrorActionPreference = 'Stop'
`$expected = [IO.Path]::GetFullPath('$($bin.Replace("'","''"))\rca.cmd')
`$resolved = Get-Command -Name rca -CommandType Application -ErrorAction Stop | Select-Object -First 1
if (-not [string]::Equals([IO.Path]::GetFullPath(`$resolved.Path),`$expected,[StringComparison]::OrdinalIgnoreCase)) { throw ('Unexpected command path: ' + `$resolved.Path) }
`$where = @(& where.exe rca | ForEach-Object { ([string]`$_).Trim() } | Where-Object { `$_ })
`$whereExitCode = `$LASTEXITCODE
if (`$whereExitCode -ne 0 -or `$where.Count -eq 0 -or -not [string]::Equals([IO.Path]::GetFullPath([string]`$where[0]),`$expected,[StringComparison]::OrdinalIgnoreCase)) {
  throw ('where.exe did not resolve the stable RCA command first (exit=' + `$whereExitCode + '; output=' + (`$where -join '|') + '; expected=' + `$expected)
}
`$cliArguments = @($quotedArguments)
& rca @cliArguments
exit `$LASTEXITCODE
"@
  [IO.File]::WriteAllText($script,$body,[Text.UTF8Encoding]::new($false))
  try {
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = Join-Path $PSHOME 'powershell.exe'
    $start.Arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $script + '"'
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.EnvironmentVariables['LOCALAPPDATA'] = $profile
    $start.EnvironmentVariables['PATH'] = $pathValue
    $process = [Diagnostics.Process]::new()
    $process.StartInfo = $start
    $null = $process.Start()
    # Drain both redirected pipes while the child runs. Waiting first can
    # deadlock when a failed assertion writes more than a pipe buffer.
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    if (-not $process.WaitForExit(30000)) {
      & (Join-Path $env:SystemRoot 'System32/taskkill.exe') /PID $process.Id /T /F | Out-Null
      $process.WaitForExit()
      $timedOutStdout = $stdoutTask.GetAwaiter().GetResult()
      $timedOutStderr = $stderrTask.GetAwaiter().GetResult()
      throw ('Synthetic RCA subprocess exceeded 30 seconds; process tree was stopped (arguments: ' + ($arguments -join ' ') + '; stdout=' + $timedOutStdout.Substring(0,[Math]::Min(3000,$timedOutStdout.Length)) + '; stderr=' + $timedOutStderr.Substring(0,[Math]::Min(3000,$timedOutStderr.Length)) + ').')
    }
    $stdout = $stdoutTask.GetAwaiter().GetResult()
    $stderr = $stderrTask.GetAwaiter().GetResult()
    return [pscustomobject]@{exit_code=$process.ExitCode;stdout=$stdout;stderr=$stderr}
  } finally { Remove-Item -LiteralPath $script -Force -ErrorAction SilentlyContinue }
}

try {
  if (Test-Path -LiteralPath $profile) { throw 'Temporary owner profile already exists.' }
  if (Get-ScheduledTask -TaskPath '\' -ErrorAction Stop | Where-Object { $_.TaskName -ieq $taskName }) {
    throw 'Synthetic Owner Task name already exists; refusing to replace it.'
  }
  $null = New-Item -ItemType Directory -Path $profile
  $env:LOCALAPPDATA = $profile
  & $storeVerifierSource -Action Init -Directory $store
  $null = New-Item -ItemType Directory -Path $programs
  Set-PrivateDirectory $programs
  Copy-Item -LiteralPath $package -Destination $versionDirectory -Recurse
  Set-PrivateDirectory $versionDirectory
  # A version root may safely inherit its effective Owner/SYSTEM ACL from
  # the protected programs root; it need not carry a duplicate protected DACL.
  $versionAcl = Get-Acl -LiteralPath $versionDirectory
  $versionAcl.SetAccessRuleProtection($false,$true)
  Set-Acl -LiteralPath $versionDirectory -AclObject $versionAcl
  & (Join-Path $package 'apps/remote-control-agent/scripts/verify-windows-native.ps1') -Root $versionDirectory -Version $version | Out-Null

  $trigger = New-ScheduledTaskTrigger -AtLogOn
  $launchEntry = Join-Path $versionDirectory 'apps/remote-control-agent/.build/rca-standard-windows-candidate.exe'
  $launcher = Join-Path $versionDirectory 'bin/rca-background.exe'
  $generation = [guid]::NewGuid().ToString('D')
  $arguments = '"' + $launchEntry + '" --service --endpoint "https://rca.example.test/" --generation "' + $generation + '"'
  $action = New-ScheduledTaskAction -Execute $launcher -Argument $arguments -WorkingDirectory (Split-Path -Parent $launchEntry)
  $principal = New-ScheduledTaskPrincipal -UserId $ownerName -LogonType Interactive -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  $definition = New-ScheduledTask -Action $action -Principal $principal -Settings $settings -Trigger $trigger
  Register-ScheduledTask -TaskName $taskName -InputObject $definition | Out-Null

  $expandedEntry = '%LOCALAPPDATA%\mcp-workers\remote-control\bin'
  Set-CurrentUserPath $expandedEntry ([Microsoft.Win32.RegistryValueKind]::String)
  $env:PATH = $bin + ';' + $oldProcessPath
  $packagedRegistration = Invoke-PackagedCliRegistration
  if ($packagedRegistration.exit_code -ne 0 -or $packagedRegistration.stdout -notmatch 'RCA_OWNER_CLI_REGISTERED') {
    throw ('Packaged Windows user-task CLI registration failed for REG_SZ PATH: ' + $packagedRegistration.stderr + $packagedRegistration.stdout)
  }
  $pathState = Get-CurrentUserPath
  if ($pathState.kind -ne [Microsoft.Win32.RegistryValueKind]::String -or
      $pathState.value -cne ($expandedEntry + ';' + $bin)) {
    throw 'REG_SZ PATH value or type was not preserved when adding the absolute CLI directory.'
  }
  $repeat = Invoke-Registration 'Register'
  $pathState = Get-CurrentUserPath
  if (@($pathState.value.Split(';') | Where-Object { $_ -ceq $bin }).Count -ne 1) { throw 'Repeated registration duplicated the stable PATH entry.' }

  $registrationRecordPath = Join-Path $store 'owner-cli-registration.json'
  $interruptedRecord = Get-Content -LiteralPath $registrationRecordPath -Raw | ConvertFrom-Json
  $interruptedRecord.path_registration = 'pending'
  [IO.File]::WriteAllText($registrationRecordPath,($interruptedRecord | ConvertTo-Json -Depth 4 -Compress),[Text.UTF8Encoding]::new($false))
  Set-CurrentUserPath $expandedEntry ([Microsoft.Win32.RegistryValueKind]::String)
  $recoveredRegistration = Invoke-Registration 'Register'
  if ($recoveredRegistration -notcontains 'RCA_OWNER_CLI_REGISTERED' -or
      (Get-CurrentUserPath).value -cne ($expandedEntry + ';' + $bin)) {
    throw 'An interrupted pending registration did not safely restore its owned PATH entry.'
  }

  $newProcess = Invoke-ChildRca @('--version') ($bin + ';' + $oldProcessPath)
  if ($newProcess.exit_code -ne 0 -or $newProcess.stdout -notmatch [regex]::Escape($version)) {
    throw ('Stable CLI dispatch failed in a new PowerShell process: ' + $newProcess.stderr + $newProcess.stdout)
  }
  $direct = Invoke-ChildRca @('--cli','not-a-real-command') ($bin + ';' + $oldProcessPath)
  $versioned = Start-Process -FilePath (Join-Path $versionDirectory 'rca.cmd') -ArgumentList @('--cli','not-a-real-command') -Wait -PassThru -NoNewWindow
  if ($direct.exit_code -ne $versioned.ExitCode -or $direct.exit_code -eq 0) { throw 'Stable CLI did not preserve command arguments and the manager exit code.' }

  $versionAclPath = $versionDirectory
  $originalAcl = Get-Acl -LiteralPath $versionAclPath
  try {
    $tamperedAcl = Get-Acl -LiteralPath $versionAclPath
    $tamperedAcl.SetAccessRuleProtection($true,$false)
    $users = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
    $tamperedAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($users,[Security.AccessControl.FileSystemRights]::ReadAndExecute,[Security.AccessControl.AccessControlType]::Allow))
    Set-Acl -LiteralPath $versionAclPath -AclObject $tamperedAcl
    $denied = Invoke-ChildRca @('--version') ($bin + ';' + $oldProcessPath)
    if ($denied.exit_code -eq 0) { throw 'Stable CLI dispatched from a version directory with a broad Allow ACL.' }
  } finally { Set-Acl -LiteralPath $versionAclPath -AclObject $originalAcl }
  $allowedAgain = Invoke-ChildRca @('--version') ($bin + ';' + $oldProcessPath)
  if ($allowedAgain.exit_code -ne 0) { throw 'Stable CLI did not recover after restoring the original version ACL.' }

  $cleanup = Invoke-Registration 'Remove'
  if ($cleanup -notcontains 'cli_registration_removed') { throw 'Initial owned PATH cleanup result not confirmed.' }
  $conflictDirectory = Join-Path $env:RUNNER_TEMP ('rca-command-conflict-' + [guid]::NewGuid().ToString('N'))
  $null = New-Item -ItemType Directory -Path $conflictDirectory
  [IO.File]::WriteAllText((Join-Path $conflictDirectory 'rca.cmd'),'@echo off' + [Environment]::NewLine + 'exit /b 0' + [Environment]::NewLine)
  # Keep this installer process's PATH stale while the persisted user PATH
  # puts an external rca first. Collision detection must model a fresh shell.
  $env:PATH = $bin + ';' + $oldProcessPath
  Set-CurrentUserPath ($conflictDirectory + ';' + $expandedEntry) ([Microsoft.Win32.RegistryValueKind]::String)
  $conflicted = Invoke-Registration 'Register'
  if ($conflicted -contains 'RCA_OWNER_CLI_REGISTERED') { throw 'Registration claimed short-command availability despite an external rca conflict.' }
  $pathState = Get-CurrentUserPath
  if ($pathState.value -cne ($conflictDirectory + ';' + $expandedEntry + ';' + $bin)) { throw 'Collision handling changed the existing registry PATH order.' }
  $record = Get-Content -LiteralPath (Join-Path $store 'owner-cli-registration.json') -Raw | ConvertFrom-Json
  if ($record.path_registration -cne 'owned' -or $record.owned_path_entry -cne $bin) {
    throw 'A confirmed PATH write followed by a command collision left PATH ownership pending or unowned.'
  }
  # The registration process is intentionally stale above; model the PATH a
  # newly opened terminal receives for the independent command-order check.
  $env:PATH = $conflictDirectory + ';' + $bin + ';' + $oldProcessPath
  $visible = @(& where.exe rca | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ })
  $visibleExitCode = $LASTEXITCODE
  $expectedConflictCommand = [IO.Path]::GetFullPath((Join-Path $conflictDirectory 'rca.cmd'))
  $visibleFirst = if ($visible.Count -gt 0) { [IO.Path]::GetFullPath([string]$visible[0]) } else { '' }
  if ($visibleExitCode -ne 0 -or -not [string]::Equals($visibleFirst,$expectedConflictCommand,[StringComparison]::OrdinalIgnoreCase)) {
    throw ('External rca precedence check failed (exit=' + $visibleExitCode + '; first=' + $visibleFirst + '; expected=' + $expectedConflictCommand + '; output=' + ($visible -join '|') + '; PATH=' + $env:PATH + ').')
  }
  $cleanup = Invoke-Registration 'Remove'
  if ($cleanup -notcontains 'cli_registration_removed' -or (Get-CurrentUserPath).value -cne ($conflictDirectory + ';' + $expandedEntry)) {
    throw 'Collision cleanup did not remove only the RCA-owned PATH entry.'
  }
  Remove-Item -LiteralPath $conflictDirectory -Recurse -Force
  $env:PATH = $bin + ';' + $oldProcessPath

  # Establish an RCA-owned registration first, then simulate the user's
  # explicit removal while preserving the non-RCA PATH value and registry type.
  $baselinePath = Join-Path $env:RUNNER_TEMP ('rca-user-path-' + [guid]::NewGuid().ToString('N'))
  Set-CurrentUserPath $baselinePath ([Microsoft.Win32.RegistryValueKind]::String)
  $env:PATH = $bin + ';' + $oldProcessPath
  $ownedBeforeRemoval = Invoke-Registration 'Register'
  if ($ownedBeforeRemoval -notcontains 'RCA_OWNER_CLI_REGISTERED' -or
      (Get-CurrentUserPath).value -cne ($baselinePath + ';' + $bin)) {
    throw 'Could not establish an RCA-owned PATH entry before simulating user removal.'
  }
  Set-CurrentUserPath $baselinePath ([Microsoft.Win32.RegistryValueKind]::String)
  $firstAfterRemoval = Invoke-Registration 'Register'
  $secondAfterRemoval = Invoke-Registration 'Register'
  if ($firstAfterRemoval -contains 'RCA_OWNER_CLI_REGISTERED' -or $secondAfterRemoval -contains 'RCA_OWNER_CLI_REGISTERED') {
    throw 'A later registration silently overrode the user-removal of PATH.'
  }
  $record = Get-Content -LiteralPath (Join-Path $store 'owner-cli-registration.json') -Raw | ConvertFrom-Json
  if ($record.path_registration -cne 'user_modified' -or (Get-CurrentUserPath).value -cne $baselinePath) {
    throw 'User-modified PATH state was not retained across repeated registration.'
  }
  $cleanup = Invoke-Registration 'Remove'
  if ($cleanup -notcontains 'cli_registration_removed' -or (Get-CurrentUserPath).value -cne $baselinePath) {
    throw 'Modified-PATH cleanup changed the user value or was not confirmed.'
  }

  Set-CurrentUserPath $expandedEntry ([Microsoft.Win32.RegistryValueKind]::ExpandString)
  $preexisting = Invoke-Registration 'Register'
  if ($preexisting -notcontains 'RCA_OWNER_CLI_REGISTERED') { throw 'REG_EXPAND_SZ equivalent PATH was not recognized.' }
  $record = Get-Content -LiteralPath (Join-Path $store 'owner-cli-registration.json') -Raw | ConvertFrom-Json
  if ($record.path_registration -cne 'preexisting' -or $record.owned_path_entry) { throw 'Pre-existing REG_EXPAND_SZ PATH was incorrectly claimed by RCA.' }
  $cleanup = Invoke-Registration 'Remove'
  if ($cleanup -notcontains 'cli_registration_removed') { throw 'Pre-existing PATH cleanup result not confirmed.' }
  $pathState = Get-CurrentUserPath
  if ($pathState.kind -ne [Microsoft.Win32.RegistryValueKind]::ExpandString -or $pathState.value -cne $expandedEntry) {
    throw 'Cleanup changed the pre-existing REG_EXPAND_SZ PATH value or type.'
  }
  if (Test-Path -LiteralPath (Join-Path $bin 'rca.cmd')) { throw 'Uninstall retained an RCA command behind the user-owned PATH entry.' }

  # Reinstall with a user-owned equivalent entry, then model its explicit
  # removal before a later upgrade. Neither registration may reclaim it.
  $preexistingAgain = Invoke-Registration 'Register'
  if ($preexistingAgain -notcontains 'RCA_OWNER_CLI_REGISTERED') { throw 'Registration did not honor the restored pre-existing PATH entry.' }
  $record = Get-Content -LiteralPath (Join-Path $store 'owner-cli-registration.json') -Raw | ConvertFrom-Json
  if ($record.path_registration -cne 'preexisting' -or $record.owned_path_entry) { throw 'Reinstalled pre-existing PATH ownership was incorrect.' }
  $preexistingBaseline = Join-Path $env:RUNNER_TEMP ('rca-preexisting-path-removed-' + [guid]::NewGuid().ToString('N'))
  Set-CurrentUserPath $preexistingBaseline ([Microsoft.Win32.RegistryValueKind]::String)
  $env:PATH = $bin + ';' + $oldProcessPath
  $afterPreexistingRemoval = Invoke-Registration 'Register'
  $afterPreexistingRemovalAgain = Invoke-Registration 'Register'
  if ($afterPreexistingRemoval -contains 'RCA_OWNER_CLI_REGISTERED' -or $afterPreexistingRemovalAgain -contains 'RCA_OWNER_CLI_REGISTERED') {
    throw 'An upgrade silently restored a pre-existing PATH entry that the user had removed.'
  }
  $record = Get-Content -LiteralPath (Join-Path $store 'owner-cli-registration.json') -Raw | ConvertFrom-Json
  if ($record.path_registration -cne 'user_modified' -or $record.owned_path_entry -or (Get-CurrentUserPath).value -cne $preexistingBaseline) {
    throw 'Pre-existing PATH removal was not preserved across repeated registration.'
  }
  $cleanup = Invoke-Registration 'Remove'
  if ($cleanup -notcontains 'cli_registration_removed' -or (Get-CurrentUserPath).value -cne $preexistingBaseline) {
    throw 'Cleanup changed the baseline PATH after a pre-existing entry was removed.'
  }

  $null = New-Item -ItemType Directory -Path $bin -Force
  Set-PrivateDirectory $bin
  $staleCommand = Join-Path $bin 'rca.cmd'
  [IO.File]::WriteAllText($staleCommand,'@echo off' + [Environment]::NewLine)
  Set-PrivateFile $staleCommand
  Set-CurrentUserPath $bin ([Microsoft.Win32.RegistryValueKind]::String)
  $staleRejected = $false
  $staleRejectionReason = ''
  try { $null = Invoke-Registration 'Remove' } catch {
    $staleRejectionReason = $_.Exception.Message
    $staleRejected = $staleRejectionReason -like '*ownership record is absent*'
  }
  if (-not $staleRejected) { throw ('Expected cleanup to fail specifically for missing ownership evidence; received: ' + $staleRejectionReason) }
  if ((Get-CurrentUserPath).value -cne $bin -or -not (Test-Path -LiteralPath $staleCommand -PathType Leaf)) {
    throw 'Missing ownership evidence did not preserve the unknown PATH entry and stable command file.'
  }
  Write-Output 'WINDOWS_OWNER_CLI_REGISTER_DISPATCH_ACL_PATH_TYPE_USER_REMOVAL_AND_RECOVERY_PASS'
} finally {
  try { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue } catch { }
  if ($oldPathKey) { $oldPathKey.Dispose() }
  $restoreKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$true)
  if (-not $restoreKey) { $restoreKey = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment',$true) }
  try {
    if ($hadPath) { $restoreKey.SetValue('Path',$oldPath,$oldPathKind) }
    else { $restoreKey.DeleteValue('Path',$false) }
  } finally { $restoreKey.Dispose() }
  $env:LOCALAPPDATA = $oldLocalAppData
  $env:PATH = $oldProcessPath
  if (Test-Path -LiteralPath $profile) { Remove-Item -LiteralPath $profile -Recurse -Force -ErrorAction SilentlyContinue }
}
