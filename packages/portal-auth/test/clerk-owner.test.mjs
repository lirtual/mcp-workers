import assert from "node:assert/strict";
import { test } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { CLERK_ISSUER, CLERK_PUBLISHABLE_KEY } from "../src/clerk-public.ts";
import { clerkOwnerConfigured, verifyClerkOwner, verifyClerkOwnerSubject } from "../src/clerk-owner.ts";

// All signing keys and credentials here are synthetic and confined to the test.
const origin = "https://portal.example.test";
const request = (token) => new Request(origin + "/owner-api", {
  headers: token ? { authorization: "Bearer " + token } : {},
});

test("requires RCA's instance-bound public application configuration, without a User ID", () => {
  assert.equal(clerkOwnerConfigured({ CLERK_PUBLISHABLE_KEY }), true);
  assert.equal(clerkOwnerConfigured({}), false);
  assert.equal(clerkOwnerConfigured({ CLERK_PUBLISHABLE_KEY: "pk_live_" + btoa("another.example.test$") }), false);
});

test("returns the exact verified personnel subject without changing the session contract", async t => {
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  const { privateKey: unrelatedKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  const kid = "archival-session-fixture";
  t.mock.method(globalThis, "fetch", async (input, init) => {
    assert.equal(String(input), CLERK_ISSUER + "/.well-known/jwks.json");
    assert.equal(init.redirect, "manual");
    return Response.json({ keys: [{ ...jwk, kid, alg: "RS256", use: "sig" }] });
  });
  const now = Math.floor(Date.now() / 1000);
  const claims = { azp: origin, v: 2, sid: "sess_fixture", sub: "user_First", iss: CLERK_ISSUER,
    iat: now, nbf: now, exp: now + 30 };
  const sign = (override = {}, key = privateKey, header = {}) => new SignJWT({ ...claims, ...override })
    .setProtectedHeader({ alg: "RS256", typ: "JWT", kid, ...header }).sign(key);

  for (const subject of ["user_First", "user_Second"]) {
    const token = await sign({ sub: subject });
    assert.equal(await verifyClerkOwnerSubject(request(token), origin), subject);
    assert.equal(await verifyClerkOwner(request(token), origin), true);
  }
  for (const override of [
    { sub: "machine_fixture" }, { sub: "" }, { sub: undefined }, { iss: "https://other.example.test" },
    { azp: "https://other.example.test" }, { sid: undefined }, { v: 1 }, { sts: "pending" }, { act: {} },
    { aud: origin }, { scope: "openid" }, { client_id: "synthetic" }, { token_type: "Bearer" },
    { exp: now - 10, iat: now - 40, nbf: now - 40 }, { exp: now + 61 }, { nbf: now + 30 },
  ]) assert.equal(await verifyClerkOwnerSubject(request(await sign(override)), origin), null, JSON.stringify(override));

  assert.equal(await verifyClerkOwnerSubject(request(await sign({}, unrelatedKey)), origin), null);
  assert.equal(await verifyClerkOwnerSubject(request(await sign({}, privateKey, { typ: "at+jwt" })), origin), null);
  assert.equal(await verifyClerkOwner(request(), origin), false);
});
