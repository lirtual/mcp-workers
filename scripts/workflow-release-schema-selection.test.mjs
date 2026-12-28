import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync, readdirSync} from "node:fs";
import {selectWorkflowSchemaRelease} from "./workflow-release-schema-selection.mjs";

const files = readdirSync(new URL("../apps/workflow-mcp-worker/migrations/", import.meta.url))
  .filter(name => name.endsWith(".sql")).sort();
const response = names => [{success:true,results:names.map(name=>({name}))}];

test("source migrations cannot bypass the production D1 migration fence", () => {
  assert.equal(files.length,30);
  assert.equal(files.at(-6),"0025_trigger_context.sql");
  assert.equal(files.at(-5),"0026_source_poll_state.sql");
  assert.equal(files.at(-4),"0027_source_poll_lease_token.sql");
  assert.equal(files.at(-3),"0028_source_poll_etag.sql");
  assert.equal(files.at(-2),"0029_failure_notifications.sql");
  assert.equal(files.at(-1),"0030_workflow_read_indexes.sql");
  assert.deepEqual(selectWorkflowSchemaRelease(response(files.slice(0,-1)),files),
    {apply_required:true,applied:29,source:30});
  assert.deepEqual(selectWorkflowSchemaRelease(response(files),files),
    {apply_required:false,applied:30,source:30});
});
test("pending migration keeps original strict schema migration gate", () => {
  assert.deepEqual(selectWorkflowSchemaRelease(response(files.slice(0,20)),files),
    {apply_required:true,applied:20,source:30});
  assert.deepEqual(selectWorkflowSchemaRelease(response([]),files),
    {apply_required:true,applied:0,source:30});
  assert.deepEqual(selectWorkflowSchemaRelease(response(files),[...files,"0031_new.sql"]),
    {apply_required:true,applied:30,source:31});
});
test("unknown, out of order, duplicate and malformed inventories fail closed", () => {
  for (const data of [
    response(["0022_unknown.sql"]),
    response([files[0],files[2]]),
    response([files[0],files[0]]),
    [{success:false,results:[]}],
    [{success:true,results:[{name:42}]}],
    [{success:true,results:null}],
    [],
  ]) assert.throws(()=>selectWorkflowSchemaRelease(data,files));
  assert.throws(()=>selectWorkflowSchemaRelease(response([]),[]));
  assert.throws(()=>selectWorkflowSchemaRelease(response([]),["INVALID.sql"]));
});
test("protected release verifies existing schema without a retired migration path", () => {
 const yaml=readFileSync(new URL("../.github/workflows/release.yml",import.meta.url),"utf8");
 const publish=yaml.indexOf("      - name: Publish exactly selected Worker");
 assert.ok(publish>0);
 const deploy=yaml.slice(publish);
 assert.match(deploy,/candidate-upload workflow-mcp-worker[\s\S]*candidate-activate workflow-mcp-worker/);
 const release=readFileSync(new URL("./manual-worker-release.mjs",import.meta.url),"utf8");
 const candidate=release.slice(release.indexOf("if(['candidate-upload','candidate-activate'].includes(mode)){"));
 assert.match(candidate,/await workflowPublicationProof\(workflowReleaseIO\(\)\);/);
 assert.match(candidate,/await publicationProof\(\);\n\s+const created=await workflowVersionAPI\(/);
 assert.match(candidate,/await publicationProof\(\);\n\s+await workflowVersionAPI\(account,token,'scripts\/'\+worker\+'\/deployments'/);
 assert.match(release,/const selected=selectWorkflowSchemaRelease\([\s\S]*selected\.source===30&&selected\.applied===30/);
 assert.doesNotMatch(yaml,/workflow-prepare|workflow-backfill|workflow-cutover-recheck|wrangler d1 migrations apply workflow-mcp-db/);
 assert.doesNotMatch(yaml,/WORKFLOW_(?:[A-Z_]+_)?TERMINAL_RUN_ID|TERMINAL_PROOF_KIND|steps\.terminal/);
 const ci=readFileSync(new URL("../.github/workflows/ci.yml",import.meta.url),"utf8");
 assert.match(ci,/node --test [^\n]*scripts\/workflow-release-schema-selection\.test\.mjs/);
});
