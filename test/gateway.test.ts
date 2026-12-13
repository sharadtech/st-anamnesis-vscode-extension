/**
 * Several IDEs at once: each test starts "IDE" child processes (this same bundle
 * with ANAMNESIS_TEST_ROLE=ide) that share one HOME, like VS Code and Cursor on
 * one machine, and calls their gateways the way agents do.
 */
import { after, afterEach, before, test } from "node:test";
import assert from "node:assert/strict";
import { ChildProcess, spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as readline from "readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { initModeMonitor, getModeState } from "../src/mode";
import {
  checkGatewayHealth,
  setGatewayIdentity,
  startCredentialsMcpServer,
  stopCredentialsMcpServer,
} from "../src/credentialsMcpServer";
import { encryptCredentialSet } from "../src/credentialsCrypto";
import { CLIENT_ID, FakeCloud, SECRET_KEY, USER } from "./fakeCloud";

const PORT_BASE = Number(process.env.ANAMNESIS_GATEWAY_PORT_BASE) || 17840;
const SHARED_PORT = PORT_BASE;

// ------------------------------------------------------------ IDE child role

async function runIde(): Promise<void> {
  Object.assign((globalThis as any).__anamnesisConfig, JSON.parse(process.env.IDE_CFG || "{}"));
  setGatewayIdentity({ app: process.env.IDE_APP!, label: process.env.IDE_LABEL! });
  await initModeMonitor({ subscriptions: [] } as any);
  const info = await startCredentialsMcpServer();
  const emit = (o: object) => process.stdout.write(JSON.stringify(o) + "\n");
  emit({ ready: true, port: info.port, shared: info.shared?.port, mode: getModeState().mode });
  readline.createInterface({ input: process.stdin }).on("line", async (line) => {
    const [cmd, arg] = line.trim().split(" ");
    if (cmd === "busy") {
      const end = Date.now() + Number(arg);
      while (Date.now() < end) {
        // block the event loop like a busy extension host
      }
    } else if (cmd === "health") {
      emit({ health: await checkGatewayHealth() });
    } else if (cmd === "stop") {
      await stopCredentialsMcpServer();
      process.exit(0);
    }
  });
}

// ------------------------------------------------------------------- driver

interface Ide {
  proc: ChildProcess;
  port: number;
  shared?: number;
  next(): Promise<any>;
  send(cmd: string): void;
  exited: Promise<void>;
}

const cloud = new FakeCloud();
const running: ChildProcess[] = [];
let home = "";

function goodCfg() {
  return { serverUrl: cloud.url, clientId: CLIENT_ID, secretKey: SECRET_KEY };
}

function startIde(app: string, label: string, cfg: object): Promise<Ide> {
  const proc = spawn(process.execPath, [process.argv[1]], {
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      ANAMNESIS_TEST_ROLE: "ide",
      IDE_APP: app,
      IDE_LABEL: label,
      IDE_CFG: JSON.stringify(cfg),
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  running.push(proc);
  const queue: any[] = [];
  const waiters: ((v: any) => void)[] = [];
  readline.createInterface({ input: proc.stdout! }).on("line", (l) => {
    let msg: any;
    try {
      msg = JSON.parse(l);
    } catch {
      return;
    }
    const w = waiters.shift();
    if (w) w(msg);
    else queue.push(msg);
  });
  const next = () => (queue.length ? Promise.resolve(queue.shift()) : new Promise((r) => waiters.push(r)));
  const exited = new Promise<void>((r) => proc.once("exit", () => r()));
  return next().then((first) => ({
    proc,
    port: first.port,
    shared: first.shared,
    next,
    send: (cmd: string) => proc.stdin!.write(cmd + "\n"),
    exited,
  }));
}

function sharedState(): any {
  return JSON.parse(fs.readFileSync(path.join(home, ".anamnesis", "credentials-mcp.json"), "utf-8"));
}

async function callTool(port: number, tool: string, args: Record<string, unknown> = {}): Promise<any> {
  const client = new Client({ name: "agent", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${sharedState().token}` } },
    })
  );
  try {
    const res: any = await client.callTool({ name: tool, arguments: args });
    return { isError: res.isError === true, ...JSON.parse(res.content[0].text) };
  } finally {
    await client.close();
  }
}

/** Retry until the call succeeds or `ms` passes; returns the result and the time taken. */
async function callWithin(ms: number, port: number, tool: string): Promise<{ res: any; took: number }> {
  const start = Date.now();
  for (;;) {
    try {
      return { res: await callTool(port, tool), took: Date.now() - start };
    } catch (err) {
      if (Date.now() - start > ms) throw err;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

if (process.env.ANAMNESIS_TEST_ROLE === "ide") {
  void runIde();
} else {
  before(async () => {
    await cloud.start();
    cloud.credentials.push({
      _id: "cred-1",
      name: "STJenkins",
      keyCount: 1,
      locked: true,
      cipher: encryptCredentialSet([{ key: "password", type: "password", value: "s3cret" }], {
        clientId: CLIENT_ID,
        userId: USER.userId,
        secretKey: SECRET_KEY,
        keyId: USER.keyId,
        keyName: USER.keyName,
      }),
    });
  });

  afterEach(async () => {
    for (const p of running.splice(0)) {
      if (p.exitCode === null && p.signalCode === null) {
        p.kill("SIGKILL");
        await new Promise((r) => p.once("exit", r));
      }
    }
  });

  after(async () => {
    await cloud.stop();
  });

  const freshHome = () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-gw-"));
  };

  test("each IDE's agents are answered with that IDE's own settings", async () => {
    freshHome();
    // VS Code starts first without Anamnesis settings; Cursor is configured.
    const vscode = await startIde("vscode", "Visual Studio Code", { serverUrl: cloud.url, clientId: "", secretKey: "" });
    const cursor = await startIde("cursor", "Cursor", goodCfg());
    assert.notEqual(vscode.port, cursor.port);
    assert.deepEqual(sharedState().ports, { vscode: vscode.port, cursor: cursor.port });

    const fromCursor = await callTool(cursor.port, "get_credentials", { name: "STJenkins" });
    // No secret value anywhere in the answer: only the env file path and variable names.
    assert.ok(!JSON.stringify(fromCursor).includes("s3cret"));
    assert.equal(fromCursor.file, path.join(home, ".anamnesis", "credentials", "stjenkins.env"));
    assert.deepEqual(fromCursor.variables, [{ key: "password", variable: "STJENKINS_PASSWORD", type: "password" }]);
    assert.match(fromCursor.usage, /^set -a; \. '.*stjenkins\.env'; set \+a; <command using "\$STJENKINS_PASSWORD">$/);
    assert.equal(fs.statSync(fromCursor.file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(fromCursor.file)).mode & 0o777, 0o700);
    assert.match(fs.readFileSync(fromCursor.file, "utf-8"), /^STJENKINS_PASSWORD='s3cret'$/m);
    assert.deepEqual(fromCursor.servedBy, { ide: "Cursor", mode: "cloud" });

    // Fix 5: VS Code's local-mode answer says why instead of only "not found".
    const fromVsCode = await callTool(vscode.port, "get_credentials", { name: "STJenkins" });
    assert.equal(fromVsCode.isError, true);
    assert.match(fromVsCode.error, /local mode \(Client Id \/ Secret Key not configured\)/);
    assert.equal(fromVsCode.servedBy.ide, "Visual Studio Code");
    assert.equal(fromVsCode.servedBy.mode, "local");
  });

  test("a busy owner is not mistaken for a stranger: no second gateway", async () => {
    freshHome();
    const first = await startIde("vscode", "Visual Studio Code", goodCfg());
    first.send("busy 6000");
    await new Promise((r) => setTimeout(r, 300)); // let it start blocking
    const second = await startIde("vscode", "Visual Studio Code", goodCfg());
    assert.equal(second.port, first.port);
    assert.equal(sharedState().ports.vscode, first.port);
    const res = await callTool(first.port, "list_credential_sets");
    assert.equal(res.count, 1);
  });

  test("closing the owning IDE hands Claude Code's shared port over at once", async () => {
    freshHome();
    const vscode = await startIde("vscode", "Visual Studio Code", goodCfg());
    const cursor = await startIde("cursor", "Cursor", goodCfg());
    assert.equal(vscode.shared, SHARED_PORT);
    assert.equal(cursor.shared, SHARED_PORT);
    assert.equal((await callTool(SHARED_PORT, "list_credential_sets")).servedBy.ide, "Visual Studio Code");

    // What the status bar reads.
    cursor.send("health");
    const { health } = await cursor.next();
    assert.equal(health.app.role, "owner");
    assert.equal(health.app.peer.mode, "cloud");
    assert.equal(health.shared.role, "follower");
    assert.equal(health.shared.peer.ide, "Visual Studio Code");

    vscode.send("stop");
    await vscode.exited;
    const { res, took } = await callWithin(3000, SHARED_PORT, "list_credential_sets");
    assert.equal(res.servedBy.ide, "Cursor");
    assert.ok(took < 3000, `took ${took} ms`);
    // Cursor's own agents were never affected.
    assert.equal((await callTool(cursor.port, "list_credential_sets")).count, 1);
  });

  test("a second window of the same IDE takes over its port when the first closes", async () => {
    freshHome();
    const first = await startIde("cursor", "Cursor", goodCfg());
    const second = await startIde("cursor", "Cursor", goodCfg());
    assert.equal(second.port, first.port);
    first.send("stop");
    await first.exited;
    const { res, took } = await callWithin(3000, first.port, "list_credential_sets");
    assert.equal(res.count, 1);
    assert.ok(took < 3000, `took ${took} ms`);
  });

  test("an owner that crashes is replaced by the next poll", async () => {
    freshHome();
    const vscode = await startIde("vscode", "Visual Studio Code", goodCfg());
    await startIde("cursor", "Cursor", goodCfg());
    vscode.proc.kill("SIGKILL");
    await vscode.exited;
    const { res } = await callWithin(15_000, SHARED_PORT, "list_credential_sets");
    assert.equal(res.servedBy.ide, "Cursor");
  });
}
