import { test } from "node:test";
import assert from "node:assert/strict";
import { app, request, createUser } from "./helpers/testApp.js";

const times = async (count, run) => {
  let last;
  for (let i = 0; i < count; i++) last = await run(i);
  return last;
};

const login = (identifier, ip, password = "wrong") =>
  request("POST", "/auth/login", { ip, body: { identifier, password } });

// no file attached: returns 400, but still counts towards the limit
const tryUpload = (user, ip) => request("POST", "/documents/upload", { user, ip });

test("logged-in users are limited by account, not by IP", async () => {
  const [first, second] = [await createUser(), await createUser()];

  assert.equal((await times(10, () => tryUpload(first, "1.1.1.1"))).status, 400);
  assert.equal((await tryUpload(first, "1.1.1.1")).status, 429);
  assert.equal((await tryUpload(first, "2.2.2.2")).status, 429, "a new IP does not help");
  assert.equal((await tryUpload(second, "1.1.1.1")).status, 400, "another user on the same IP is fine");
});

test("failed logins are limited per IP, without affecting other IPs", async () => {
  await times(10, (i) => login(`nobody${i}`, "3.3.3.3"));

  assert.equal((await login("nobody-else", "3.3.3.3")).status, 429);
  assert.equal((await login("nobody-else", "4.4.4.4")).status, 401);
});

test("failed logins are limited per account, from any IP", async () => {
  await times(10, (i) => login("victim@test.com", `5.5.5.${i}`));

  assert.equal((await login(" VICTIM@test.com ", "5.5.6.1")).status, 429);
  assert.equal((await login("someone@test.com", "5.5.6.1")).status, 401);
});

test("successful logins are never limited", async () => {
  const user = await createUser();
  const response = await times(12, () => login(user.email, "6.6.6.6", "right-password"));

  assert.equal(response.status, 200);
});

test("production's 4 proxies: the real IP is used and an added fake one is ignored", async (t) => {
  app.set("trust proxy", 4);
  t.after(() => app.set("trust proxy", 1));
  const chain = (user) => `${user}, 3.6.0.1, 172.68.0.1, 10.194.0.1`;

  await times(10, (i) => login(`ghost${i}`, `9.9.9.${i}, ${chain("7.7.7.7")}`));

  assert.equal((await login("ghost-x", chain("7.7.7.7"))).status, 429);
  assert.equal((await login("ghost-x", chain("8.8.8.8"))).status, 401);
});

test("document routes need a login", async () => {
  assert.equal((await request("GET", "/documents")).status, 401);
});
