// Local opt-in fixture only. Never a production Worker entrypoint.
import worker, { DeviceCoordinator } from "../../src/worker.ts";
export { DeviceCoordinator };
export default { async fetch(request: Request, env: Env & { DEVICE_COORDINATOR: DurableObjectNamespace }) {
  const url = new URL(request.url);
  if (["/fixture/lookup", "/fixture/approve", "/fixture/operation", "/fixture/read"].includes(url.pathname)) {
    if (url.hostname !== "127.0.0.1" || request.method !== "POST" ||
        request.headers.get("authorization") !== "Bearer " + env.MCP_ACCESS_TOKEN) {
      return new Response(null, { status: 403 });
    }
    const ns = env.DEVICE_COORDINATOR;
    return ns.get(ns.idFromName("single-owner-v2")).fetch(
      "https://device.internal/" + url.pathname.split("/").at(-1),
      { method: "POST", headers: {"content-type": "application/json"}, body: await request.text() });
  }
  return worker.fetch(request, env);
}};
