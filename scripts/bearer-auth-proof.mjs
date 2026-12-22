import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const home = await mkdtemp(path.join(os.tmpdir(), "oracle-bearer-proof-"));
const reservation = net.createServer();
await new Promise((resolve) => reservation.listen(0, "127.0.0.1", resolve));
const port = reservation.address().port;
await new Promise((resolve) => reservation.close(resolve));
const token = "synthetic-bearer-proof";
const service = spawn(
  process.execPath,
  [
    "dist/bin/oracle-cli.js",
    "serve",
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--token",
    token,
  ],
  { env: { ...process.env, ORACLE_HOME_DIR: home }, stdio: "ignore" },
);
const exited = once(service, "exit");
const routes = [
  { method: "GET", route: "/health", accepted: 200 },
  { method: "POST", route: "/runs", accepted: 400 },
  { method: "GET", route: "/runs/proof/artifacts/missing", accepted: 404 },
];
const request = async ({ method, route }, authorization) => {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, {
    method,
    headers: authorization === undefined ? {} : { Authorization: authorization },
    ...(method === "POST" ? { body: "{}" } : {}),
    signal: AbortSignal.timeout(2000),
  });
  await response.arrayBuffer();
  return response.status;
};

try {
  const deadline = Date.now() + 20_000;
  while (true) {
    if (service.exitCode !== null)
      throw new Error("The built service exited before becoming ready");
    try {
      if ((await request(routes[0], `Bearer ${token}`)) === 200) break;
    } catch {}
    if (Date.now() >= deadline) throw new Error("The built service did not become ready");
    await sleep(100);
  }
  const results = [];
  for (const route of routes) {
    for (const header of [undefined, "", `Bearer ${token.slice(0, -1)}X`, `Bearer ${token}X`]) {
      assert.equal(await request(route, header), 401, `${route.method} ${route.route}`);
    }
    assert.equal(await request(route, `Bearer ${token}`), route.accepted);
    results.push({ route: route.route, rejected: 4, accepted: route.accepted });
  }
  console.log(JSON.stringify({ builtServiceAuth: "passed", results }));
} finally {
  if (service.exitCode === null) service.kill("SIGTERM");
  const force = setTimeout(() => service.kill("SIGKILL"), 2000);
  force.unref();
  await exited;
  clearTimeout(force);
  await rm(home, { recursive: true, force: true });
}
