import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {readFileSync} from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {test} from "node:test";

test("#914 Node-free Linux owner upgrade preserves or recovers service/CLI/receipts",()=>{
  if(process.platform!=="linux")return;
  const testFile=path.join(path.dirname(fileURLToPath(import.meta.url)),"native-handoff-contract.py");
  const result=spawnSync("/usr/bin/python3",["-I","-B",testFile],{
    encoding:"utf8",timeout:12000
  });
  assert.equal(result.status,0,result.stderr||String(result.error));
  assert.match(result.stdout,/ISOLATED_NATIVE_HANDOFF_CONTRACT_PASS/);
});

// Keep independent authorization exceptions reviewable instead of introducing
// a new interactive gate for a command that already expresses its intent.
test("ordinary owner commands have no redundant affirmative prompts",()=>{
  const source = relative => readFileSync(new URL(relative,import.meta.url),"utf8");
  const calls = (relative, pattern, definition) => source(relative).split("\n")
    .filter(line=>pattern.test(line)&&!definition.test(line)).map(line=>line.trim());
  assert.deepEqual(calls("../scripts/bootstrap-v2.py",/\bconfirm_owner\(/,/^\s*def confirm_owner\(/),[
    "if not confirm_owner(\"Allow the Agent's remote Shell and file operations to run with UID 0 privileges on this device?\"):",
    'if not confirm_owner("Irreversibly remove only the listed keys/IDs?"):',
  ]);
  assert.deepEqual(calls("../scripts/manage-v2.py",/\bconfirm_owner\(/,/^\s*def confirm_owner\(/),[]);
  assert.deepEqual(calls("../native-rust/src/bin/rca-standard-darwin-candidate.rs",/\bowner_confirm\(/,/^\s*fn owner_confirm\(/),[
    'owner_confirm("Complete the interrupted uninstall of the reviewed packages? Identity and receipts are retained.")?;',
  ]);
  assert.deepEqual(calls("../native-rust/src/secure_input_cli.rs",/owner_prompt::confirm\(/,/$^/),[
    '&& !crate::owner_prompt::confirm("Authorize this production write?")',
  ]);
});
