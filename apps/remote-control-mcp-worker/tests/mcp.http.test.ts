import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import worker from "../src/worker.ts";

// This suite deliberately exercises the production DO transport. The removed v1
// VPC test used to await a service-binding callback that can no longer fire.
const portalToken = "portal-test-token";
const deviceId = "11111111-1111-4111-8111-111111111111";

function fixture(respond: (url: string, init?: RequestInit) => Promise<Response>) {
  const calls: Array<{ url: string; body: unknown; headers: Headers }> = [];
  let legacyCalls = 0;
  const env = {
    MCP_ACCESS_TOKEN: portalToken,
    DEVICE_COORDINATOR: {
      idFromName(name: string) {
        assert.equal(name, "single-owner-v2");
        return name;
      },
      get() {
        return {
          async fetch(url: string, init?: RequestInit) {
            calls.push({
              url,
              body: init?.body ? JSON.parse(String(init.body)) as unknown : null,
              headers: new Headers(init?.headers),
            });
            return respond(url, init);
          },
        };
      },
    },
    // A stale v1 binding or credential must never become a transport fallback.
    REMOTE_CONTROL_DEVICE_TOKEN: "unused-legacy-token",
    REMOTE_CONTROL_DEVICE: {
      fetch(): never { legacyCalls++; throw new Error("legacy VPC must never be called"); },
    },
  } as unknown as Env;
  return { env, calls, legacyCalls: () => legacyCalls };
}

async function rpc(env: Env, method: string, params: unknown, opts: {
  token?: string; origin?: string;
} = {}) {
  const headers: Record<string, string> = {
    authorization: "Bearer " + (opts.token ?? portalToken),
    "content-type": "application/json",
  };
  if (opts.origin) headers.origin = opts.origin;
  const response = await worker.fetch(new Request("https://production.test/mcp", {
    method: "POST", headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
  }), env);
  return { status: response.status, body: await response.json() as {
    result?: { isError?: boolean; content?: Array<{ text?: string }>; tools?: Array<{
      name: string; description?: string; inputSchema: { required?: string[] };
    }> };
    error?: { message?: string };
  } };
}

test("production Portal authentication fails closed before DO dispatch", async () => {
  const f = fixture(async () => Response.json([]));
  const request = { name: "list_devices", arguments: {} };
  const missing = await rpc({ ...f.env, MCP_ACCESS_TOKEN: undefined } as unknown as Env,
    "tools/call", request);
  assert.equal(missing.status, 503);
  const wrong = await rpc(f.env, "tools/call", request, { token: "wrong" });
  assert.equal(wrong.status, 401);
  const origin = await rpc(f.env, "tools/call", request, { origin: "https://evil.test" });
  assert.equal(origin.status, 403);
  assert.equal(f.calls.length, 0);
  assert.equal(f.legacyCalls(), 0);
});

test("#1018 retired pairing tools are absent and stale calls cannot dispatch", async () => {
  const f = fixture(async () => { throw new Error("retired pairing must never dispatch"); });
  const listed = await rpc(f.env, "tools/list", {});
  for (const [name, args] of [
    ["pairing_lookup", {code:"AAAAAAAAAA"}],
    ["pairing_approve", {pairing_id:deviceId,expected_fingerprint:"a".repeat(24),expected_grant_type:"permanent"}],
  ] as const) {
    assert.equal(listed.body.result?.tools?.some(tool => tool.name === name), false, name);
    const stale = await rpc(f.env, "tools/call", {name,arguments:args});
    assert.equal(stale.body.result?.isError, true, name);
  }
  assert.equal(f.calls.length, 0);
  assert.equal(f.legacyCalls(), 0);
});

test("production tools require explicit device_id and retain owner controls", async () => {
  const f = fixture(async () => Response.json([]));
  const listed = await rpc(f.env, "tools/list", {});
  assert.equal(listed.status, 200);
  const tools = listed.body.result?.tools ?? [];
  for (const name of ["read_file", "write_file", "move_file", "run_command",
    "get_operation_status", "read_session_output"]) {
    const t = tools.find(item => item.name === name);
    assert.ok(t, "missing " + name);
    assert.ok(t.inputSchema.required?.includes("device_id"),
      "device_id is required for " + name);
  }
  for (const name of ["list_devices", "device_rename", "revoke_device"]) {
    assert.ok(tools.some(item => item.name === name), "missing owner tool " + name);
  }
  const file = tools.find(item => item.name === "read_file");
  assert.match(file?.description ?? "", /authorized paired device/);
  assert.match(file?.description ?? "", /native local path/);
  assert.ok(!file?.description?.includes("Linux device"));
  const shell = tools.find(item => item.name === "run_command");
  assert.match(shell?.description ?? "", /Linux\/macOS/);
  assert.match(shell?.description ?? "", /Windows PowerShell/);
  assert.match(shell?.description ?? "", /OS account.*permissions/);
  assert.match(shell?.description ?? "", /not a security sandbox/);
  assert.match(shell?.description ?? "", /stable operation_id/);
  assert.ok(!shell?.description?.includes("that Linux account"));
  assert.equal(f.calls.length, 0);
});

test("retired MCP Agent upgrade and owner-approval URL cannot dispatch",async()=>{
  const f=fixture(async()=>{throw new Error("No upgrade dispatch allowed");});
  const listed=await rpc(f.env,"tools/list",{});
  assert.ok(!(listed.body.result?.tools??[]).some(t=>t.name==="upgrade_agent"));
  const call=await rpc(f.env,"tools/call",{name:"upgrade_agent",arguments:{
    device_id:deviceId,operation_id:"retired",target_version:"v0.1.34"
  }});
  assert.equal(call.body.result?.isError,true);
  const page=await worker.fetch(new Request(
    "https://production.test/upgrade-approve/retired/"+("0".repeat(64))),f.env);
  assert.equal(page.status,404);
  assert.equal(f.calls.length,0);
});

test("unscoped, invalid and obsolete v1 calls reject without dispatch or hanging", async () => {
  const f = fixture(async () => { throw new Error("unexpected DO call"); });
  for (const [name, args] of [
    ["read_file", { path: "/etc/os-release" }],
    ["read_file", { device_id: "bad", path: "/etc/os-release" }],
    ["write_file", { path: "/tmp/a", content: "x", operation_id: "op-test" }],
    ["start_process", { device_id: deviceId, command: "id" }],
  ] as const) {
    const result = await rpc(f.env, "tools/call", { name, arguments: args });
    assert.equal(result.status, 200, name);
    assert.equal(result.body.result?.isError, true, name);
  }
  assert.equal(f.calls.length, 0, "invalid requests must not reach owner DO");
  assert.equal(f.legacyCalls(), 0, "legacy binding is never invoked");
});

test("scoped benign read routes only to isolated DeviceCoordinator", async () => {
  const f = fixture(async (url, init) => {
    assert.equal(new URL(url).pathname, "/read");
    assert.equal(init?.method, "POST");
    return Response.json({ status: "completed", text: "synthetic-fixture" });
  });
  const read = await rpc(f.env, "tools/call", {
    name: "read_file", arguments: { device_id: deviceId, path: "/tmp/synthetic.txt" },
  });
  assert.equal(read.status, 200);
  assert.equal(read.body.result?.isError, false);
  assert.equal(read.body.result?.content?.[0]?.text, "synthetic-fixture");
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0]?.body, {
    device_id: deviceId, tool: "read_file", arguments: { path: "/tmp/synthetic.txt" },
  });
  assert.equal(f.calls[0]?.headers.has("x-device-credential"), false);
  assert.equal(f.legacyCalls(), 0);
});

test("owner list_devices uses production coordinator and cannot be retargeted", async () => {
  const f = fixture(async url => {
    assert.equal(new URL(url).pathname, "/devices");
    return Response.json([{ device_id: deviceId, name: "fixture", status: "offline" }]);
  });
  const result = await rpc(f.env, "tools/call",
    { name: "list_devices", arguments: {} });
  assert.equal(result.body.result?.isError, false);
  assert.equal(f.calls.length, 1);
  const tampered = await rpc(f.env, "tools/call",
    { name: "list_devices", arguments: { host: "203.0.113.1" } });
  assert.equal(tampered.body.result?.isError, true);
  assert.equal(f.calls.length, 1);
  assert.equal(f.legacyCalls(), 0);
});

test("retired RCA GUI tools are absent and rejected before any paired DO dispatch", async () => {
  const f = fixture(async () => { throw Error("retired GUI call reached device"); });
  const tools = (await rpc(f.env, "tools/list", {})).body.result?.tools?.map(tool => tool.name) ?? [];
  for (const retained of ["read_file", "run_command", "list_sessions", "list_devices"]) {
    assert.ok(tools.includes(retained), retained);
  }
  const retired = [
    "browser_start", "browser_status", "browser_navigate", "browser_snapshot",
    "browser_close", "browser_tabs", "browser_click", "browser_fill",
    "browser_press_key", "browser_select_option",
    "computer_status", "computer_observe", "computer_stop",
  ];
  for (const name of retired) {
    assert.ok(!tools.includes(name), name);
    for (const args of [{}, { device_id: deviceId, operation_id: "retired-628" }]) {
      const reply = await rpc(f.env, "tools/call", { name, arguments: args });
      assert.equal(reply.body.result?.isError, true, name);
    }
  }
  assert.equal(f.calls.length, 0);
  assert.equal(f.legacyCalls(), 0);
});


test("Remote Control Skill does not re-advertise retired GUI capabilities", async () => {
  const skill = await readFile(new URL("../skills/remote-control/SKILL.md", import.meta.url), "utf8");
  assert.match(skill, /Spec #628 removed RCA-owned Browser\/Computer MCP tools/);
  assert.match(skill, /Cached ChatGPT tool definitions are not evidence of current support/);
  assert.match(skill, /browser control use the official Chrome DevTools MCP through RCA/);
  for (const retiredTool of [
    "browser_start", "browser_status", "browser_navigate", "browser_snapshot",
    "browser_close", "browser_tabs", "browser_click", "browser_fill",
    "browser_press_key", "browser_select_option",
    "computer_status", "computer_observe", "computer_stop",
  ]) {
    assert.ok(!skill.includes(retiredTool), `Retired tool ${retiredTool} is advertised in the Skill`);
  }
  assert.doesNotMatch(skill, /Operate an Agent-owned browser|Agent-owned browser:/);
});

test("curated MCP public adapters use authenticated exact device routes and native result content",async()=>{
  const operation_id="public-probe", instance_id=deviceId;
  const result={content:[{type:"image",mimeType:"image/png",data:"iVBORw0KGgo="}],structuredContent:{value:1}};
  const data=Buffer.from(JSON.stringify(result));
  const f=fixture(async (url,init)=>{
    const body=JSON.parse(String(init?.body));
    if(url.endsWith("/operation")){
      assert.equal(body.device_id,deviceId);
      assert.equal(body.operation_id,operation_id);
      return Response.json({status:"running",operation_id});
    }
    assert.equal(body.tool,"mcp_result");
    return Response.json({status:"completed",text:JSON.stringify({status:"available",operation_id,offset:0,next_offset:data.length,total_bytes:data.length,eof:true,encoding:"base64",data:data.toString("base64")})});
  });
  const listed=(await rpc(f.env,"tools/list",{})).body.result?.tools??[];
  for(const name of ["builtin_mcp_discover","builtin_mcp_call","builtin_mcp_result"])assert.ok(listed.some(t=>t.name===name&&t.inputSchema.required?.includes("device_id")));
  const call=(name:string,args:unknown,token?:string)=>rpc(f.env,"tools/call",{name,arguments:args},{token});
  const args={device_id:deviceId,operation_id,mcp_id:"chrome_devtools"};
  assert.equal((await call("builtin_mcp_discover",args,"wrong")).status,401);
  assert.equal((await call("builtin_mcp_discover",{...args,command:"no"})).body.result?.isError,true);
  assert.equal(f.calls.length,0);
  assert.equal((await call("builtin_mcp_discover",args)).body.result?.isError,false);
  assert.equal((await call("builtin_mcp_call",{...args,instance_id,name:"take_screenshot",arguments:{pageId:1}})).body.result?.isError,false);
  const recovered=await call("builtin_mcp_result",{device_id:deviceId,operation_id});
  assert.deepEqual(recovered.body.result,result);
  for(const mode of ["default","isolated","existing","existing-system-default"]){
    const rejected=await call("builtin_mcp_discover",{...args,mode});
    assert.equal(rejected.body.result?.isError,true);
  }
  assert.equal(f.calls.length,3);
});

test("shared browser identities are explicit in discovery and preserve exact device, instance and receipt routes", async () => {
  const chrome = "chrome_devtools_shared_chrome";
  const edge = "chrome_devtools_shared_edge";
  const chromeInstance = "22222222-2222-4222-8222-222222222222";
  const edgeInstance = "33333333-3333-4333-8333-333333333333";
  const f = fixture(async (url, init) => {
    assert.ok(url.endsWith("/operation"));
    const body = JSON.parse(String(init?.body));
    if (body.operation_id === "old-agent") {
      return Response.json({error:"unsupported_agent"}, {status:503});
    }
    if (body.operation_id === "unavailable-edge") {
      return Response.json({operation_id:body.operation_id,status:"unavailable",receipt:null,session_id:null});
    }
    if (body.tool === "mcp_start") {
      const session_id = body.arguments.mcp_id === chrome ? chromeInstance : edgeInstance;
      return Response.json({operation_id:body.operation_id,status:"completed",session_id});
    }
    return Response.json({operation_id:body.operation_id,status:"completed"});
  });
  const tools = (await rpc(f.env, "tools/list", {})).body.result?.tools ?? [];
  const discover = tools.find(t => t.name === "builtin_mcp_discover");
  assert.ok(discover);
  assert.match(discover.description ?? "", /chrome_devtools_shared_chrome/);
  assert.match(discover.description ?? "", /chrome_devtools_shared_edge/);
  assert.match(discover.description ?? "", /multiple Profiles/);
  assert.match(discover.description ?? "", /native approval/);
  const invoke = (name:string, operation_id:string, args:Record<string,unknown>) =>
    rpc(f.env,"tools/call",{name,arguments:{device_id:deviceId,operation_id,...args}});
  for (const mcp_id of [chrome,edge]) {
    for (const unwanted of [{mode:"existing"},{user_data_dir:"C:/other"},{endpoint:"ws://localhost:9222/"}]) {
      assert.equal((await invoke("builtin_mcp_discover","bad-input",{mcp_id,...unwanted})).body.result?.isError,true);
    }
  }
  assert.equal(f.calls.length,0);
  for (const [mcp_id, instance_id] of [[chrome,chromeInstance],[edge,edgeInstance]] as const) {
    const started = await invoke("builtin_mcp_discover","start-"+mcp_id,{mcp_id});
    assert.equal(started.body.result?.isError,false);
    assert.equal(JSON.parse(started.body.result?.content?.[0]?.text ?? "{}").session_id,instance_id);
    const called = await invoke("builtin_mcp_call","call-"+mcp_id,{mcp_id,instance_id,name:"list_pages",arguments:{}});
    assert.equal(called.body.result?.isError,false);
    const stopped = await invoke("stop_session","stop-"+mcp_id,{session_id:instance_id});
    assert.equal(stopped.body.result?.isError,false);
  }
  assert.equal((await invoke("builtin_mcp_discover","old-agent",{mcp_id:chrome})).body.result?.isError,true);
  const unavailable = await invoke("builtin_mcp_discover","unavailable-edge",{mcp_id:edge});
  assert.deepEqual(JSON.parse(unavailable.body.result?.content?.[0]?.text ?? "{}"),{
    operation_id:"unavailable-edge",status:"unavailable",receipt:null,session_id:null,
  });
  const expected = [
    {tool:"mcp_start",operation_id:"start-"+chrome,arguments:{mcp_id:chrome}},
    {tool:"mcp_call",operation_id:"call-"+chrome,arguments:{mcp_id:chrome,instance_id:chromeInstance,name:"list_pages",arguments:{}}},
    {tool:"force_terminate",operation_id:"stop-"+chrome,arguments:{session_id:chromeInstance}},
    {tool:"mcp_start",operation_id:"start-"+edge,arguments:{mcp_id:edge}},
    {tool:"mcp_call",operation_id:"call-"+edge,arguments:{mcp_id:edge,instance_id:edgeInstance,name:"list_pages",arguments:{}}},
    {tool:"force_terminate",operation_id:"stop-"+edge,arguments:{session_id:edgeInstance}},
    {tool:"mcp_start",operation_id:"old-agent",arguments:{mcp_id:chrome}},
    {tool:"mcp_start",operation_id:"unavailable-edge",arguments:{mcp_id:edge}},
  ].map(value=>({device_id:deviceId,...value}));
  assert.deepEqual(f.calls.map(call=>call.body),expected);
  assert.equal(f.legacyCalls(),0);
});
