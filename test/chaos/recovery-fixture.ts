import {
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
  spawn,
} from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CodexSupervisor } from "../../src/codex/supervisor.js";
import { CodexGenerationChangedError } from "../../src/codex/transport.js";
import { startFakeResponsesServer } from "../integration/fake-responses-server.js";

async function until(
  predicate: () => boolean,
  timeoutMs: number,
): Promise<number> {
  const started = Date.now();
  while (!predicate() && Date.now() - started < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (!predicate()) throw new Error("Recovery condition timed out");
  return Date.now() - started;
}

async function availablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function terminateChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise((resolve) => child.once("close", resolve));
  child.kill("SIGTERM");
  await Promise.race([
    closed,
    new Promise((resolve) => setTimeout(resolve, 10_000)),
  ]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await closed;
  }
}

async function startProxyChild(dataDir: string, codexBin: string) {
  const dataPort = await availablePort();
  const adminPort = await availablePort();
  const child = spawn(process.execPath, [resolve("dist/main.js")], {
    env: {
      ...process.env,
      DATA_DIR: dataDir,
      DATA_PORT: String(dataPort),
      ADMIN_PORT: String(adminPort),
      CODEX_BIN: codexBin,
      PROXY_TOKEN: "b".repeat(32),
      METRICS_TOKEN: "m".repeat(32),
      TURN_TIMEOUT_MS: "30000",
      TOOL_TIMEOUT_MS: "30000",
      RESPONSE_TTL_MS: "60000",
      FAKE_CODEX_AUTOCOMPLETE: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let childError = "";
  child.stdout.resume();
  child.stderr.on("data", (chunk: Buffer) => {
    childError += chunk.toString();
  });
  const origin = `http://127.0.0.1:${dataPort}`;
  const metricsHeaders = { authorization: `Bearer ${"m".repeat(32)}` };
  const isReady = async (): Promise<boolean> => {
    try {
      const ready = await fetch(`${origin}/readyz`);
      if (!ready.ok) return false;
      const metrics = await fetch(`${origin}/metrics`, {
        headers: metricsHeaders,
      });
      return metrics.ok && /^proxy_auth_ready 1$/m.test(await metrics.text());
    } catch {
      return false;
    }
  };
  const deadline = Date.now() + 15_000;
  try {
    let ready = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(
          `Proxy child exited during startup (${child.exitCode}): ${childError.slice(-500)}`,
        );
      }
      if (await isReady()) {
        ready = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (!ready && !(await isReady())) {
      throw new Error("Proxy child did not become ready");
    }
    if (child.pid === undefined) throw new Error("Proxy child has no PID");
    return {
      origin,
      pid: child.pid,
      close: () => terminateChild(child),
    };
  } catch (error) {
    await terminateChild(child);
    throw error;
  }
}

async function postResponse(origin: string, body: unknown): Promise<Response> {
  return fetch(`${origin}/v1/responses`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${"b".repeat(32)}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

export async function runRecoveryContract(
  options: { afterFirstProxyStart?(pid: number): void } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "proxy-recovery-"));
  const codexHome = join(directory, "codex-home");
  const cwd = join(directory, "work");
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const fake = await startFakeResponsesServer();
  writeFileSync(
    join(codexHome, "config.toml"),
    `model_provider = "fixture"\napproval_policy = "never"\nsandbox_mode = "danger-full-access"\n\n[model_providers.fixture]\nname = "Fixture"\nbase_url = "${fake.baseURL}"\nwire_api = "responses"\nrequires_openai_auth = false\n`,
    { mode: 0o600 },
  );
  let child: ChildProcessWithoutNullStreams | undefined;
  const supervisor = new CodexSupervisor({
    config: {
      codexBin: resolve("node_modules/.bin/codex"),
      codexHome,
    },
    random: () => 0,
    childFactory(command, args, options) {
      child = spawn(command, args, options);
      return child;
    },
  });
  let firstProxy: Awaited<ReturnType<typeof startProxyChild>> | undefined;
  let secondProxy: Awaited<ReturnType<typeof startProxyChild>> | undefined;
  try {
    const host = await supervisor.start();
    // Simulate a stored thread created by the old read-only proxy baseline.
    const first = await host.threadStart({
      model: "gpt-5.4",
      modelProvider: "fixture",
      cwd,
      approvalPolicy: "never",
      sandbox: "read-only",
    });
    const events = host.events()[Symbol.asyncIterator]();
    await host.turnStart({
      threadId: first.thread.id,
      input: [{ type: "text", text: "ordinary fixture", text_elements: [] }],
    });
    for (;;) {
      const event = await events.next();
      if (event.done) throw new Error("Event stream ended before completion");
      if (event.value.method === "turn/completed") break;
    }

    const active = await host.threadStart({
      model: "gpt-5.4",
      modelProvider: "fixture",
      cwd,
      approvalPolicy: "never",
    });
    await host.turnStart({
      threadId: active.thread.id,
      input: [{ type: "text", text: "pending fixture", text_elements: [] }],
    });
    await fake.waitForRequests(2);
    let streamedDeltaBeforeCrash = false;
    for (;;) {
      const event = await events.next();
      if (event.done) throw new Error("Event stream ended before active delta");
      if (
        event.value.method === "item/agentMessage/delta" &&
        event.value.params.delta === "stream-before-crash"
      ) {
        streamedDeltaBeforeCrash = true;
        break;
      }
    }
    const activeFailure = (async () => {
      try {
        for (;;) await events.next();
      } catch (error) {
        return error instanceof CodexGenerationChangedError;
      }
    })();
    child?.kill("SIGKILL");
    const readinessRemoved = await until(() => !supervisor.ready(), 1_000).then(
      () => true,
    );
    const activeRequestFailed = await activeFailure;
    const recoveredWithinMs = await until(() => supervisor.ready(), 35_000);
    // Match TurnRunner's cold-resume override for older stored threads.
    const resumed = await host.threadResume({
      threadId: first.thread.id,
      sandbox: "danger-full-access",
    });

    const toolThread = await host.threadStart({
      model: "gpt-5.4",
      modelProvider: "fixture",
      cwd,
      approvalPolicy: "never",
      dynamicTools: [
        {
          type: "function",
          name: "fixture_tool",
          description: "Fixture",
          inputSchema: { type: "object" },
        },
      ],
    });
    const pendingTool = host.toolCalls()[Symbol.asyncIterator]().next();
    await host.turnStart({
      threadId: toolThread.thread.id,
      input: [{ type: "text", text: "tool fixture", text_elements: [] }],
    });
    const call = await pendingTool;
    if (call.done) throw new Error("Tool stream ended before fixture call");
    child?.kill("SIGKILL");
    await until(() => !supervisor.ready(), 1_000);
    let toolContinuationCode = "";
    try {
      call.value.respond({
        success: true,
        contentItems: [{ type: "inputText", text: "late output" }],
      });
    } catch (error) {
      if (error instanceof CodexGenerationChangedError) {
        toolContinuationCode = "proxy_continuation_lost";
      }
    }

    const data = join(directory, "data");
    const copied = join(directory, "copied-data");
    mkdirSync(data, { mode: 0o700 });
    const codexData = join(data, "codex");
    mkdirSync(codexData, { mode: 0o700 });
    const authPath = join(codexData, "auth.json");
    writeFileSync(authPath, "opaque credential fixture", { mode: 0o600 });
    const credentialSize = statSync(authPath).size;
    const codexLauncher = join(directory, "fake-codex");
    writeFileSync(
      codexLauncher,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(resolve("test/fixtures/fake-app-server.mjs"))} "$@"\n`,
      { mode: 0o700 },
    );
    chmodSync(codexLauncher, 0o700);
    const tools = [
      {
        type: "function",
        name: "fixture_tool",
        description: "Fixture tool",
        parameters: { type: "object", properties: {} },
      },
    ];
    firstProxy = await startProxyChild(data, codexLauncher);
    options.afterFirstProxyStart?.(firstProxy.pid);
    const storedResponse = await postResponse(firstProxy.origin, {
      model: "gpt-5.2-codex",
      input: "persist this response",
      store: true,
    });
    const storedBody = (await storedResponse.json()) as {
      id?: string;
      output_text?: string;
    };
    if (!storedResponse.ok || !storedBody.id) {
      throw new Error(
        `First proxy stored response failed (${storedResponse.status})`,
      );
    }
    const toolResponse = await postResponse(firstProxy.origin, {
      model: "gpt-5.2-codex",
      input: "call a tool",
      store: true,
      tools,
    });
    const toolBody = (await toolResponse.json()) as {
      id?: string;
      output?: Array<{ type?: string; call_id?: string }>;
    };
    const toolCall = toolBody.output?.find(
      (item) => item.type === "function_call",
    );
    if (!toolResponse.ok || !toolBody.id || !toolCall?.call_id) {
      throw new Error(
        `First proxy tool response failed (${toolResponse.status})`,
      );
    }
    await firstProxy.close();
    firstProxy = undefined;
    cpSync(data, copied, { recursive: true, preserveTimestamps: true });
    secondProxy = await startProxyChild(copied, codexLauncher);
    const resumedResponse = await postResponse(secondProxy.origin, {
      model: "gpt-5.2-codex",
      input: "resume after process restart",
      previous_response_id: storedBody.id,
      store: true,
    });
    const resumedBody = (await resumedResponse.json()) as {
      output?: Array<{ content?: Array<{ text?: string }> }>;
    };
    const lostResponse = await postResponse(secondProxy.origin, {
      model: "gpt-5.2-codex",
      previous_response_id: toolBody.id,
      input: [
        {
          type: "function_call_output",
          call_id: toolCall.call_id,
          output: "late fixture output",
        },
      ],
      tools,
      store: true,
    });
    const lostBody = (await lostResponse.json()) as {
      error?: { code?: string };
    };
    await secondProxy.close();
    secondProxy = undefined;
    const sqlitePreserved = resumedResponse.ok;
    const copiedAuth = join(copied, "codex", "auth.json");
    const credentialFilePreserved =
      statSync(copiedAuth).size === credentialSize;

    return {
      activeRequestFailed,
      streamedDeltaBeforeCrash,
      readinessRemoved,
      recoveredWithinMs,
      storedThreadResumed:
        resumed.thread.id === first.thread.id &&
        resumedBody.output?.[0]?.content?.[0]?.text ===
          "fixture child response",
      resumedSandboxType: resumed.sandbox.type,
      toolContinuationCode:
        toolContinuationCode === "proxy_continuation_lost" &&
        lostResponse.status === 409
          ? lostBody.error?.code
          : "",
      sqlitePreserved,
      credentialFilePreserved,
      credentialContentRead: false,
      proxyStarts: 2,
    };
  } finally {
    await Promise.allSettled([secondProxy?.close(), firstProxy?.close()]);
    await supervisor.stop();
    await fake.close();
    rmSync(directory, { recursive: true, force: true });
  }
}
