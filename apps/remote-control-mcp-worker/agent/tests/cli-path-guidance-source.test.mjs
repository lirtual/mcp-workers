import assert from "node:assert/strict";
import {test} from "node:test";
import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";

const source=(relative)=>readFileSync(fileURLToPath(new URL(relative,import.meta.url)),"utf8");
const linux=source("../scripts/bootstrap-v2.py");
const macos=source("../../src/install-macos-latest.ts");

test("Linux permanent install reports the exact manager and non-mutating PATH advice",()=>{
  assert.ok(linux.includes('launcher = pathlib.Path(home) / ".local/bin/rca"'));
  assert.ok(linux.includes('export PATH="$HOME/.local/bin:$PATH"'));
  assert.ok(linux.includes('no file was changed.'));
  assert.ok(linux.includes('str(launcher.parent) not in os.environ.get("PATH", "").split(os.pathsep)'));
  assert.ok(linux.includes("def print_local_manager_hint(home, show_path_advice=True):"));
  const upgrade=linux.slice(linux.indexOf("        if native_upgrade:"),linux.indexOf("\ndef native_render_unit"));
  assert.ok(upgrade.includes("print_local_manager_hint(account_home(), show_path_advice=not detached_upgrade)"));
});

test("macOS permanent install retains its manager and prints PATH advice without editing profiles",()=>{
  assert.ok(macos.includes('launcher="$HOME/.local/bin/rca"'));
  assert.ok(macos.includes('export PATH="$HOME/.local/bin:$PATH"'));
  assert.ok(macos.includes('no file was changed.'));
  assert.ok(!macos.includes('>> "$HOME/.zprofile"'));
});
