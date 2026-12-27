// Run against a locally built image. Only the disposable app is published to loopback.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { load } from "js-yaml";

const image = process.argv[2] || "acl4ssr-local:review";
const name = "acl-test-" + randomUUID().slice(0, 10);
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", timeout: 90000 }).trim();
const containers = [];
function start(alias, ...args) {
  const id = docker("run", "-d", "--network", name, "--network-alias", alias, ...args);
  containers.push(id);
  return id;
}

const config = [
  "[custom]", "enable_rule_generator=true", "overwrite_original_rules=true",
  "ruleset=DIRECT,http://fixture/upstream.list", "ruleset=DIRECT,[]FINAL",
].join("\n");
const subscription = ["Good", "Expired"].map(n =>
  "trojan://sample@proxy.example.org:443#" + n).join("\n");
const fixture = {
  "/structured": "#!MANAGED-CONFIG http://fixture/structured\n# generated\n[Proxy]\nTwo = ss, proxy.example.org, 442, encrypt-method=aes-128-gcm, password=test\nWaitExpired = ss, proxy.example.org, 441, encrypt-method=aes-128-gcm, password=test\n",
  "/base.ini": config,
  "/nodes": Buffer.from(subscription).toString("base64"),
  "/upstream.list": "DOMAIN-SUFFIX,example.org\n",
  "/import.list": "DOMAIN,remote.test\n",
};
const server = `
  const files = ${JSON.stringify(fixture)};
  require("http").createServer((req, res) => {
    if (req.url === "/nodes") res.setHeader("subscription-userinfo", "upload=10; download=20; total=90");
    console.log(req.url);
    res.end(files[req.url] || "");
  }).listen(80);`;
const password = randomUUID();
let base;
async function ready() {
  for (let i = 0; i < 60; i++) {
    const r = await fetch(base + "/health/ready").catch(() => null);
    if (r?.ok) {
      assert.equal((await fetch(base + "/health/live")).status, 200);
      return;
    }
    await delay(500);
  }
  throw new Error("App failed readiness");
}
let session;
async function api(path, method = "GET", data) {
  const res = await fetch(base + "/api/" + path, {
    method, headers: { "Content-Type": "application/json", ...(session && { Cookie: session }) },
    body: data && JSON.stringify(data),
  });
  if (path === "auth/login") session = res.headers.get("set-cookie")?.split(";")[0];
  const body = await res.json();
  assert.ok(res.ok, path + " " + JSON.stringify(body.error));
  return body.data;
}

docker("network", "create", name);
try {
  const vendor = start("fixture", "node:22-alpine", "node", "-e", server);
  const converter = start("converter", "asdlokj1qpi23/subconverter:latest");
  const app = start("app", "-p", "127.0.0.1::3000", "-e", "DATABASE_URL=file:/data/test.db",
    "-e", "ADMIN_PASSWORD=" + password, "-e", "AUTH_SECRET=" + randomUUID(),
    "-e", "SUBCONVERTER_URL=http://converter:25500", "-e", "SUBCONVERTER_CALLBACK_URL=http://app:3000",
    "-e", "ACL4SSR_BASE_CONFIG_URL=http://fixture/base.ini", "-e", "DEFAULT_PROFILE_TOKEN=fixture", image);
  base = "http://" + docker("port", app, "3000/tcp");
  await ready();
  await api("auth/login", "POST", { password });
  const [initial] = await api("profiles");
  await api("profiles/" + initial.id, "PATCH", { name: "Renamed" });
  const profile = await api("profiles", "POST", { name: "Test", nodeExcludeRegex: "Expired" });
  const path = "profiles/" + profile.id;
  const source = await api(path + "/sources", "POST", {
    name: "Test", type: "SUBSCRIPTION", value: "http://fixture/nodes",
  });
  await api(path, "PATCH", { subscriptionInfoSourceId: source.id });
  const add = text => api("rules/import", "POST", { profileId: profile.id, text });
  const imported = await add(["DOMAIN,a.test,DIRECT", "DOMAIN,clientservices.googleapis.com,REJECT",
    "DOMAIN-KEYWORD,google,DIRECT", "IP-CIDR,192.0.2.0/24,DIRECT,no-resolve"].join("\n"));
  assert.equal(imported.at(-1).noResolve, true);
  const configText = await (await fetch(base + "/config/" + profile.token + ".ini")).text();
  const segment = new URL(configText.split("\n").find(l => l.includes("?part=2&")).split(",")[1]);
  const list = await (await fetch(base + segment.pathname + segment.search)).text();
  assert.match(list, /IP-CIDR,192\.0\.2\.0\/24,no-resolve/);
  const url = base + "/sub/" + profile.token + "?target=clash";
  const output = async () => {
    const res = await fetch(url);
    const body = await res.text();
    assert.equal(res.status, 200, body.slice(0, 150));
    assert.match(res.headers.get("subscription-userinfo") || "", /total=90/);
    return { ...load(body), stale: res.headers.get("x-subscription-cache") };
  };
  const result = await output();
  assert.deepEqual(result.proxies.map(p => p.name), ["Good"]);
  assert.deepEqual(result.rules.slice(0, 4), [
    "DOMAIN,a.test,DIRECT", "DOMAIN,clientservices.googleapis.com,REJECT",
    "DOMAIN-KEYWORD,google,DIRECT", "IP-CIDR,192.0.2.0/24,DIRECT,no-resolve",
  ]);
  await add("DOMAIN,added.test,REJECT");
  const remote = await api(path + "/remote-rulesets", "POST", {
    name: "Fixture", url: "http://fixture/import.list", policyGroup: "REJECT", syncIntervalHours: 0,
  });
  for (let i = 0; i < 2; i++) await api(path + "/remote-rulesets/" + remote.id + "/sync", "POST");
  const next = await output();
  assert.ok(next.rules.includes("DOMAIN,added.test,REJECT"));
  assert.equal(next.rules.filter(r => r === "DOMAIN,remote.test,REJECT").length, 1);
  const preview = await api(path + "/preview");
  assert.deepEqual(preview.final.rules, next.rules);
  assert.equal(preview.final.nodeCount, 1);
  assert.equal(preview.final.origins[1], "本地自定义");
  assert.equal(preview.final.origins[next.rules.indexOf("DOMAIN,remote.test,REJECT")], "远程同步");
  assert.equal(preview.final.origins.at(-1), "上游规则");
  assert.equal(docker("logs", vendor).split("\n").filter(l => l === "/nodes").length, 1);
  const manual = await api(path + "/sources", "POST", {
    name: "Manual", type: "SUBSCRIPTION", value: "http://fixture/structured", manualUpdate: true,
  });
  await api(path + "/sources/" + manual.id + "/refresh", "POST");
  const filtered = await output();
  assert.ok(filtered.proxies.some(p => p.name === "Two"));
  assert.ok(!filtered.proxies.some(p => p.name === "WaitExpired"));
  await api(path, "PATCH", { nodeExcludeRegex: "" });
  const relaxed = await output();
  assert.ok(relaxed.proxies.some(p => p.name === "WaitExpired"));
  assert.equal(docker("logs", vendor).split("\n").filter(l => l === "/structured").length, 1);
  docker("stop", "-t", "1", converter);
  assert.equal((await output()).stale, "stale");
  await add("DOMAIN,another.test,DIRECT");
  assert.equal((await fetch(url)).status, 502);
  docker("start", converter);
  await api(path + "/sources/" + source.id, "PATCH", { type: "NODE", value: subscription.split("\n")[0] });
  assert.equal((await api("profiles")).find(p => p.id === profile.id).subscriptionInfoSourceId, null);
  // Recreate the legacy columns and malformed group on this disposable database only.
  docker("exec", app, "node", "--disable-warning=ExperimentalWarning", "-e", `
    const db = new (require("node:sqlite").DatabaseSync)("/data/test.db");
    db.exec("UPDATE Rule SET policyGroup = 'DIRECT,no-resolve' WHERE noResolve = 1; " +
      "ALTER TABLE Rule DROP COLUMN noResolve; ALTER TABLE SubscriptionSnapshot DROP COLUMN generatedAt;");
    db.close();`);
  docker("restart", "-t", "1", app);
  base = "http://" + docker("port", app, "3000/tcp");
  await ready();
  await api("auth/login", "POST", { password });
  assert.equal((await api("profiles")).length, 2);
  const migrated = (await api("rules?profileId=" + profile.id)).find(r => r.value === "192.0.2.0/24");
  assert.equal(migrated.noResolve, true);
  assert.equal(migrated.policyGroup, "DIRECT");
  await api("profiles/" + initial.id, "DELETE");
  docker("restart", "-t", "1", app);
  base = "http://" + docker("port", app, "3000/tcp");
  await ready();
  await api("auth/login", "POST", { password });
  assert.deepEqual((await api("profiles")).map(p => p.id), [profile.id]);
  console.log("Docker integration passed: " + image);
} finally {
  if (containers.length) docker("rm", "-fv", ...containers);
  docker("network", "rm", name);
}
