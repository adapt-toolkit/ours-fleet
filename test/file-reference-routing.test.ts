import { it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startMcpEndpoint } from "../src/agent-ours/mcp-endpoint.js";
import { RoleControlServer } from "../src/session/control.js";
import { RoleSessionControlAdapter } from "../src/application/session-control.js";
import { WebAuth } from "../src/web/auth.js";
import { TrustedDeviceStore } from "../src/web/device-store.js";
import { buildWebServer } from "../src/web/server.js";

it.skipIf(process.platform !== "linux")(
  "authenticated idle HTTP reads reach only the live role control and sandbox bridge; stale/disconnected reads never use supervisor files",
  async () => {
    mkdirSync(resolve("test-output"), { recursive: true });
    const root = mkdtempSync(resolve("test-output/reference-http-"));
    const socket = resolve("..", root.split("/").at(-1)! + ".sock");
    const socketRoot = mkdtempSync(resolve("..", "s-"));
    const originalSocketRoot = process.env.OURS_FLEET_SOCKET_ROOT;
    process.env.OURS_FLEET_SOCKET_ROOT = socketRoot;
    const state = join(root, "state");
    mkdirSync(state);
    const bytes = Buffer.from("# Source report\n");
    const path = join(root, "My Report.md");
    writeFileSync(path, bytes);
    let endpoint: Awaited<ReturnType<typeof startMcpEndpoint>> | undefined,
      control: RoleControlServer | undefined,
      web: Awaited<ReturnType<typeof buildWebServer>> | undefined,
      client: Client | undefined;
    let generation = "generation-a",
      sessionId = "session-a",
      backend = "acp",
      admitted = 0;
    try {
      endpoint = await startMcpEndpoint({
        socket: socket,
        capability: "fixture",
        generation: 1,
        runtime: {
          admit: async () => {
            admitted++;
            return () => {};
          },
        } as never,
        client: {} as never,
        identities: { list: async () => ["Agent"] } as never,
        remoteDaemonFiles: true,
        privateState: [],
      });
      const fake = {
        snapshot: () => ({
          backend,
          alive: true,
          readiness: "idle",
          sessionId,
        }),
        conversationPage: () => ({
          events: [],
          hasMore: false,
          snapshot: {
            sessionGeneration: generation,
            readiness: "idle",
            queueDepth: 0,
            pendingPermissionIds: [],
          },
        }),
        subscribeConversation: () => () => {},
      };
      control = new RoleControlServer(state, fake as never, () => {});
      control.setFileReferenceReader((request, signal, check) =>
        endpoint!.readFileReference(request, signal, check),
      );
      await control.start();
      const boundary = {
        origin: "http://127.0.0.1:49272",
        host: "127.0.0.1:49272",
      };
      const auth = new WebAuth(
        boundary.origin,
        boundary.host,
        Date.now,
        new TrustedDeviceStore(root),
      );
      web = await buildWebServer(
        {
          query: {
            async list() {
              return [];
            },
          },
          repository: {
            async get(id: string) {
              return id === "Alpha" ? { id } : undefined;
            },
          },
          session: async (id: string) => {
            expect(id).toBe("Alpha");
            return new RoleSessionControlAdapter(state);
          },
          logs: {
            source: () => ({
              tail: async () => ({ records: [], truncated: false }),
            }),
          },
          commands: {},
          creation: {},
        } as never,
        boundary,
        { auth },
      );
      const url = "/api/v1/roles/Alpha/files/read",
        headers = { host: boundary.host, origin: boundary.origin },
        payload = {
          path,
          sourceBackend: "acp" as const,
          sourceSessionId: sessionId,
          expectedSessionGeneration: generation,
        };
      expect(
        (await web.app.inject({ method: "POST", url, headers, payload }))
          .statusCode,
      ).toBe(401);
      const login = await web.app.inject({
        method: "POST",
        url: "/api/v1/auth/exchange",
        headers: {
          ...headers,
          authorization: "Bootstrap " + auth.bootstrapSecret,
        },
      });
      const cookie = []
        .concat((login.headers["set-cookie"] as never) ?? [])
        .map((value: string) => value.split(";")[0])
        .join("; ");
      const authorized = {
        ...headers,
        cookie,
        "x-csrf-token": login.json().csrfToken,
      };
      expect(
        (
          await web.app.inject({
            method: "POST",
            url,
            headers: authorized,
            payload,
          })
        ).json().error.code,
      ).toBe("capability_unavailable");
      const descriptor = join(root, "descriptor.json");
      writeFileSync(
        descriptor,
        JSON.stringify({
          socket: socket,
          capability: "fixture",
          generation: 1,
        }),
      );
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [resolve("dist/agent-ours/bridge.js")],
        cwd: root,
        env: { FLEET_OURS_BRIDGE_DESCRIPTOR: descriptor },
        stderr: "pipe",
      });
      client = new Client({ name: "reference-read-fixture", version: "1" });
      await client.connect(transport);
      const response = await web.app.inject({
        method: "POST",
        url,
        headers: authorized,
        payload,
      });
      expect(response.statusCode).toBe(200);
      expect(response.rawPayload).toEqual(bytes);
      expect(response.headers["content-disposition"]).toContain("attachment");
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
      expect(admitted).toBe(1);
      generation = "generation-b";
      expect(
        (
          await web.app.inject({
            method: "POST",
            url,
            headers: authorized,
            payload,
          })
        ).json().error.code,
      ).toBe("stale_state");
      expect(admitted).toBe(1);
      generation = "generation-a";
      sessionId = "session-b";
      expect(
        (
          await web.app.inject({
            method: "POST",
            url,
            headers: authorized,
            payload,
          })
        ).json().error.code,
      ).toBe("stale_state");
      expect(admitted).toBe(1);
      sessionId = "session-a";
      backend = "codex-app-server";
      expect(
        (
          await web.app.inject({
            method: "POST",
            url,
            headers: authorized,
            payload,
          })
        ).json().error.code,
      ).toBe("stale_state");
      expect(admitted).toBe(1);
      const native = await web.app.inject({
        method: "POST",
        url,
        headers: authorized,
        payload: { ...payload, sourceBackend: "codex-app-server" },
      });
      expect(native.statusCode).toBe(200);
      expect(native.rawPayload).toEqual(bytes);
      expect(admitted).toBe(2);
      backend = "acp";
      await client.close();
      client = undefined;
      expect(
        (
          await web.app.inject({
            method: "POST",
            url,
            headers: authorized,
            payload,
          })
        ).json().error.code,
      ).toBe("capability_unavailable");
    } finally {
      await client?.close();
      await web?.close();
      await control?.close();
      await endpoint?.close();
      rmSync(root, { recursive: true, force: true });
      rmSync(socketRoot, { recursive: true, force: true });
      if (originalSocketRoot === undefined)
        delete process.env.OURS_FLEET_SOCKET_ROOT;
      else process.env.OURS_FLEET_SOCKET_ROOT = originalSocketRoot;
    }
  },
  20000,
);
