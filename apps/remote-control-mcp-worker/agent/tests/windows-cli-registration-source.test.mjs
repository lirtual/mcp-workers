import assert from "node:assert/strict";
import {test} from "node:test";
import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";

const file=(name)=>readFileSync(fileURLToPath(new URL("../"+name,import.meta.url)),"utf8");
const installer=file("install.ps1");
const registration=file("scripts/windows-owner-cli.ps1");
const packager=file("scripts/build-windows-release.mjs");
const verifier=file("scripts/verify-windows-native.ps1");
const store=file("scripts/windows-private-store.ps1");
const ownerTask=file("scripts/windows-user-task.ps1");

test("the Windows package embeds the resolver in an existing archive member",()=>{
  assert.ok(installer.includes("windows-user-task|windows-stage-install"));
  assert.match(packager,/RCA_OWNER_CLI_MODULE_BASE64/);
  assert.ok(packager.includes('scripts/windows-owner-cli.ps1'));
  assert.doesNotMatch(installer,/windows-owner-cli\.ps1/);
  assert.ok(!verifier.includes('windows-owner-cli.ps1'));
  assert.ok(ownerTask.includes("'VerifyAutomatic','CliRegister'"));
  assert.match(ownerTask,/& \$ownerCliScript -Action Register -PackageRoot \$PackageRoot -ModuleSource \$ownerCliModule -StoreVerifierPath \(Join-Path \$PSScriptRoot 'windows-private-store\.ps1'\)/);
  assert.match(ownerTask,/\$registration = @\(& \$ownerCliScript -Action Register -PackageRoot \$packageRoot -ModuleSource \$ownerCliModule -StoreVerifierPath \(Join-Path \$PSScriptRoot 'windows-private-store\.ps1'\)\)/);
  assert.ok(ownerTask.includes('Invoke-NativeUpgrade $oldVersion $Version $oldLaunch'));
  assert.ok(ownerTask.includes('Native upgrade completed, but stable RCA CLI registration needs recovery.'));
  assert.ok(store.includes("'owner-cli-registration.json'"));
  assert.ok(store.includes("'CheckVersion'"));
  assert.ok(store.includes("Unexpected version ACL"));
  assert.ok(ownerTask.includes("Assert-PrivateVersion $directory"));
  assert.ok(store.includes("$isProgramsRoot -and -not $acl.AreAccessRulesProtected"));
  assert.ok(ownerTask.includes("$isProgramsRoot -and -not $acl.AreAccessRulesProtected"));
  assert.ok(file("tests/windows-owner-cli.integration.ps1").includes("$versionAcl.SetAccessRuleProtection($false,$true)"));
  assert.ok(store.includes("'windows-private-store.ps1'"));
});

test("stable dispatch follows only the verified owner Task target",()=>{
  assert.ok(registration.includes("Get-ScheduledTask -TaskPath '\\'"));
  assert.ok(registration.includes("RCA-Remote-Control-v2-"));
  assert.ok(registration.includes("windows-native-upgrade.json"));
  assert.match(registration,/if \(\$ModuleSource\)[\s\S]*?elseif \(\$PSScriptRoot\)/);
  assert.ok(registration.includes("$sourceStoreVerifier = if ($PSScriptRoot)"));
  assert.ok(registration.includes("[IO.File]::Replace($temporary,$recordPath,[NullString]::Value)"));
  assert.ok(registration.includes("function Set-PrivateFileOwner([string]$path)"));
  assert.match(registration,/WriteAllText\(\$temporary[\s\S]*?Set-PrivateFileOwner \$temporary/);
  assert.match(registration,/WriteAllBytes\(\$temporary,[\s\S]*?Set-PrivateFileOwner \$temporary/);
  assert.doesNotMatch(registration,/\[IO\.File\]::Replace\([^\n]*\$null\)/);
  assert.ok(registration.includes("RCA upgrade transaction is unresolved"));
  assert.ok(registration.includes("Test-CommandCollision"));
  assert.ok(registration.includes("An existing rca command takes precedence in this shell"));
  assert.ok(registration.includes("verify-windows-native.ps1"));
  assert.ok(registration.includes("-Action CheckVersion -Directory $store -VersionDirectory $directory"));
  assert.ok(registration.includes("An RCA-owned CLI file changed; preserving the entry and PATH."));
  assert.ok(registration.includes("RCA owner Task changed while resolving its manager"));
  assert.ok(registration.includes("RCA command: "));
  assert.ok(registration.includes("& $manager @Arguments"));
  assert.doesNotMatch(registration,/Sort-Object|Get-ChildItem.+Sort/);
});

test("user PATH changes preserve original values and cleanup requires recorded ownership",()=>{
  assert.ok(registration.includes("DoNotExpandEnvironmentNames"));
  assert.ok(registration.includes("RegistryValueKind"));
  assert.ok(registration.includes("path_existed_before"));
  assert.ok(registration.includes("owned_path_entry"));
  assert.ok(registration.includes("owned_files"));
  assert.ok(registration.includes("previous_file_hashes"));
  assert.ok(registration.includes("Normalize-PathEntry([string]$entry,[Microsoft.Win32.RegistryValueKind]$kind)"));
  assert.ok(registration.includes("RCA PATH was removed or changed by the user; preserving that choice during upgrade."));
  assert.ok(registration.includes("cli_registration_absent"));
  assert.ok(registration.includes("RCA PATH ownership became ambiguous"));
  assert.ok(registration.includes("RCA-owned CLI file was modified; preserving it"));
  assert.ok(registration.includes("Notify-EnvironmentChanged"));
  assert.ok(registration.includes("Existing terminals and an already-running Agent keep their current environment."));
  const collisionCheck=registration.indexOf("if (Test-CommandCollision) { return $false }");
  const ownedCommit=registration.lastIndexOf("path_registration='owned'",collisionCheck);
  assert.ok(ownedCommit >= 0 && ownedCommit < collisionCheck,
    "a confirmed PATH write must reach owned state before a command collision can return");
  const integration=file("tests/windows-owner-cli.integration.ps1");
  assert.match(integration,/\$ownedBeforeRemoval = Invoke-Registration 'Register'[\s\S]*Set-CurrentUserPath \$baselinePath[\s\S]*\$firstAfterRemoval = Invoke-Registration 'Register'/);
  assert.ok(integration.includes("[ScriptBlock]::Create($moduleSource)"), "each owner CLI action must run with a fresh PowerShell scope");
  assert.ok(integration.includes("function Invoke-PackagedCliRegistration"), "the packaged user-task registration entrypoint must be exercised");
  assert.ok(integration.includes("$packagedRegistration = Invoke-PackagedCliRegistration"), "initial registration must use the packaged user-task entrypoint");
  assert.ok(integration.includes("WaitForExit(30000)"), "synthetic CLI subprocesses must have a bounded wait");
  assert.match(integration,/\$record\.path_registration -cne 'owned'[\s\S]*command collision left PATH ownership pending or unowned/);
  assert.ok(ownerTask.includes("& $ownerCli -Action Remove"));
  assert.ok(ownerTask.includes("$ownerCliModuleBase64 -and $ownerCliModuleBase64.Length -ge 100"));
  assert.ok(ownerTask.includes('Owner Task was removed, but RCA CLI/PATH cleanup needs recovery'));
});
