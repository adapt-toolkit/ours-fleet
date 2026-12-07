import { it, expect } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { CodexAppServerSession } from "../src/session/codex-app-server.js";
import { ConversationEventStore } from "../src/session/conversation-store.js";
import { FakeAppServer } from "./fixtures/codex-app-server.js";

it("native file-reference source is captured at emission and persists through same-thread resume and fresh thread replacement", async () => {
  mkdirSync(resolve("test-output"), { recursive: true });
  const dir = mkdtempSync(resolve("test-output/native-source-"));
  let session: CodexAppServerSession | undefined;
  const start = (mode: "fresh" | "resume", thread = "thread-native-1") =>
    CodexAppServerSession.start(
      {
        name: "Native",
        argv: ["fixture"],
        cwd: dir,
        env: {},
        stateDir: dir,
        mode,
        permissions: { approval: "allow", filesystem: "workspace" },
        permissionMode: { fleetMode: "allow", nativeMode: "never" },
        approvalPolicy: "never",
        sandbox: "workspace-write",
        log: () => {},
      },
      async (options) => {
        const server = new FakeAppServer({
          ...options,
          onNotification: (method, params) =>
            options.onNotification?.(method, { ...params, threadId: thread }),
        });
        const request = server.request.bind(server);
        server.request = async <T>(
          method: string,
          params: Record<string, unknown> = {},
        ) =>
          method === "thread/start" && thread !== "thread-native-1"
            ? ({ thread: { id: thread } } as T)
            : request<T>(method, params);
        return server;
      },
    );
  try {
    const old = new ConversationEventStore(join(dir, ".conversation"), {
      roleId: "Native",
    });
    old.append({
      kind: "message.chunk",
      source: "agent",
      sessionGeneration: "old",
      messageId: "old-message",
      payload: {
        role: "assistant",
        content: { type: "text", text: "[old](/tmp/old.md)" },
      },
    });
    old.close();
    session = await start("fresh");
    await session.submitPrompt("file reference");
    const first = session
      .conversationPage({})
      .events.find((e) => e.kind === "message.chunk")!;
    expect(first.sourceSessionId).toBe("thread-native-1");
    await session.close();
    session = undefined;
    session = await start("resume");
    await session.submitPrompt("file reference");
    const resumed = session
      .conversationPage({})
      .events.find((e) => e.kind === "message.chunk")!;
    expect(resumed.sourceSessionId).toBe("thread-native-1");
    expect(resumed.sessionGeneration).not.toBe(first.sessionGeneration);
    await session.close();
    session = undefined;
    session = await start("fresh", "thread-native-2");
    await session.submitPrompt("file reference");
    const replaced = session
      .conversationPage({})
      .events.find((e) => e.kind === "message.chunk")!;
    expect(replaced.sourceSessionId).toBe("thread-native-2");
    await session.close();
    session = undefined;
    const store = new ConversationEventStore(join(dir, ".conversation"), {
      roleId: "Native",
    });
    try {
      const events = store
        .page({ limit: 100 })
        .events.filter((e) => e.kind === "message.chunk");
      expect(events.map((e) => e.sourceSessionId)).toEqual([
        undefined,
        "thread-native-1",
        "thread-native-1",
        "thread-native-2",
      ]);
      writeFileSync(
        resolve("..", "phase2b-native-events.json"),
        JSON.stringify(events, null, 2),
      );
    } finally {
      store.close();
    }
  } finally {
    await session?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
