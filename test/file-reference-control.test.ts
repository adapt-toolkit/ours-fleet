import { it, expect } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { createServer } from "node:net";
import {
  RoleControlServer,
  controlRequest,
  controlSocketPath,
  controlTokenPath,
} from "../src/session/control.js";

function fixture() {
  const root = mkdtempSync(resolve("..", "fc-"));
  const original = process.env.OURS_FLEET_SOCKET_ROOT;
  process.env.OURS_FLEET_SOCKET_ROOT = root;
  const state = join(root, "state");
  mkdirSync(state);
  const fake = {
    snapshot: () => ({
      backend: "acp",
      alive: true,
      readiness: "idle",
      sessionId: "session-a",
    }),
    conversationPage: () => ({
      events: [],
      hasMore: false,
      snapshot: { sessionGeneration: "generation-a" },
    }),
  };
  return {
    root,
    state,
    fake,
    cleanup: () => {
      rmSync(root, { recursive: true, force: true });
      if (original === undefined) delete process.env.OURS_FLEET_SOCKET_ROOT;
      else process.env.OURS_FLEET_SOCKET_ROOT = original;
    },
  };
}
const request = {
  command: "file_read" as const,
  fileReference: {
    path: "/tmp/report.md",
    sourceBackend: "acp" as const,
    sourceSessionId: "session-a",
    expectedSessionGeneration: "generation-a",
  },
};
it("aborting a held control read aborts its owner and releases concurrency for the next read", async () => {
  const f = fixture();
  const control = new RoleControlServer(f.state, f.fake as never, () => {});
  let began!: () => void, aborted!: () => void;
  const started = new Promise<void>((r) => (began = r)),
    cancelled = new Promise<void>((r) => (aborted = r));
  let calls = 0;
  control.setFileReferenceReader(async (_, signal) => {
    calls++;
    if (calls === 1) {
      began();
      return new Promise((_, reject) =>
        signal.addEventListener(
          "abort",
          () => {
            aborted();
            reject(Error("aborted"));
          },
          { once: true },
        ),
      );
    }
    return { name: "r.md", mime: "text/markdown", size: 3, data: "YWJj" };
  });
  await control.start();
  const owner = new AbortController();
  const first = controlRequest(f.state, request, 1000, owner.signal);
  void first.catch(() => {});
  try {
    await started;
    const busy = await controlRequest(f.state, request);
    expect(busy.ok).toBe(false);
    expect(busy.error).toBe("FILE_READ_BUSY");
    expect(calls).toBe(1);
    owner.abort();
    await expect(first).rejects.toThrow();
    await cancelled;
    const next = await controlRequest(f.state, request);
    expect(next.ok).toBe(true);
    expect(calls).toBe(2);
  } finally {
    owner.abort();
    await control.close();
    f.cleanup();
  }
});
it("file control rejects oversized responses before JSON/base64 decode", async () => {
  const f = fixture();
  writeFileSync(controlTokenPath(f.state), "fixture-token");
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => socket.end(Buffer.alloc(32 * 1024, 120)));
  });
  await new Promise<void>((r) => server.listen(controlSocketPath(f.state), r));
  try {
    await expect(
      controlRequest(
        f.state,
        {
          ...request,
          fileReference: { ...request.fileReference, maxBytes: 128 },
        },
        1000,
      ),
    ).rejects.toThrow("response exceeds limit");
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    f.cleanup();
  }
});

it("a session that goes offline while a read is held cannot return its bytes", async () => {
  const f = fixture();
  let alive = true;
  f.fake.snapshot = () => ({
    backend: "acp",
    alive,
    readiness: "idle",
    sessionId: "session-a",
  });
  const control = new RoleControlServer(f.state, f.fake as never, () => {});
  let began!: () => void, release!: () => void;
  const started = new Promise<void>((r) => (began = r)),
    held = new Promise<void>((r) => (release = r));
  control.setFileReferenceReader(async () => {
    began();
    await held;
    return { name: "r.md", mime: "text/markdown", size: 3, data: "YWJj" };
  });
  await control.start();
  try {
    const pending = controlRequest(f.state, request);
    await started;
    alive = false;
    release();
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.error).toBe("FILE_SESSION_UNAVAILABLE");
    expect(result.result).toBeUndefined();
  } finally {
    release();
    await control.close();
    f.cleanup();
  }
});
