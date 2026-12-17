// Throwaway loopback SurrealDB servers with in-memory storage for opt-in tests.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { Surreal } from "surrealdb";

export const surrealBin = process.env.PSM_TEST_SURREAL_BIN;

export async function freePort() {
  const server = createServer();
  await once(server.listen(0, "127.0.0.1"), "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export async function startServer(port, credentials = { username: "psm_test", password: randomBytes(12).toString("hex") }, { tokenDuration = "1h" } = {}) {
  const root = randomBytes(12).toString("hex");
  const child = spawn(surrealBin, ["start", "--bind", `127.0.0.1:${port}`, "--log", "warn", "memory"], {
    stdio: "ignore", env: { ...process.env, SURREAL_USER: "root", SURREAL_PASS: root },
  });
  const url = `ws://127.0.0.1:${port}`;
  for (let attempt = 0; ; attempt++) {
    const db = new Surreal();
    try {
      await db.connect(url, { reconnect: false });
    } catch (error) {
      await db.close().catch(() => {});
      if (attempt > 100) { child.kill(); throw error; }
      await delay(100);
      continue;
    }
    try {
      await db.signin({ username: "root", password: root });
      await db.query(`DEFINE NAMESPACE IF NOT EXISTS smart_mem; USE NS smart_mem;
        DEFINE USER OVERWRITE ${credentials.username} ON NAMESPACE PASSWORD '${credentials.password}' ROLES OWNER DURATION FOR TOKEN ${tokenDuration}, FOR SESSION NONE;`);
      break;
    } finally { await db.close().catch(() => {}); }
  }
  return { url, credentials, stop: async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill();
    await once(child, "exit");
  } };
}
