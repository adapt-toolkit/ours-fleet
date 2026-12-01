import { it, expect, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import {
  mintWorkspaceLink,
  workspaceLinkTarget,
} from "../../src/web/workspace-link.js";
import { WorkspaceDeviceStore } from "../../src/web/workspace-devices.js";
import { startWebControlServer } from "../../src/web/control.js";
const origin = "https://fixture.ours-tunnel.com";
const home = () => mkdtempSync(join(tmpdir(), "link-"));
function tunnel(root: string, value: unknown) {
  mkdirSync(join(root, "workspace"), { recursive: true });
  writeFileSync(join(root, "workspace", "tunnel.json"), JSON.stringify(value));
}
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
it.each(["address", "malformed", "http", "expected"])(
  "refuses %s before minting any enrollment",
  (kind) => {
    const root = home(),
      store = new WorkspaceDeviceStore(join(root, "web"));
    const mint = vi.fn(() => store.mint());
    let running = origin,
      expected: string | undefined;
    if (kind === "address") tunnel(root, { origin: "https://other.invalid" });
    if (kind === "malformed") tunnel(root, {});
    if (kind === "http") {
      running = "http://127.0.0.1:49271";
      tunnel(root, { origin: running });
    }
    if (kind === "expected") expected = "https://other.invalid";
    expect(() => mintWorkspaceLink(running, mint, expected, root)).toThrow(
      /no connection code was created/,
    );
    expect(mint).not.toHaveBeenCalled();
    const db = new DatabaseSync(join(root, "web", "workspace-devices.db"), {
      readOnly: true,
    });
    expect(db.prepare("SELECT count(*) as n FROM enrollments").get().n).toBe(0);
    db.close();
    store.close();
  },
);
it("preserves matching tunnel codes and custom HTTPS proxies without a managed tunnel", () => {
  for (const managed of [true, false]) {
    const root = home();
    if (managed) tunnel(root, { origin });
    const code = mintWorkspaceLink(
      origin,
      () => ({ enrollment: "fixture", workspaceId: "fixture", expiresAt: 123 }),
      origin,
      root,
    );
    expect(code).toEqual({
      version: 1,
      origin,
      enrollment: "fixture",
      workspaceId: "fixture",
      expiresAt: 123,
    });
  }
});
it("preserves standalone loopback linking but rejects HTTP for an account binding", () => {
  const root = home(),
    local = "http://127.0.0.1:49271";
  expect(workspaceLinkTarget(local, root).origin).toBe(local);
  mkdirSync(join(root, "workspace"));
  writeFileSync(join(root, "workspace", "binding.json"), "{}");
  expect(() => workspaceLinkTarget(local, root)).toThrow(/HTTPS/);
});
it("the real CLI selects one home, checks without minting, and refuses a different expected workspace", async () => {
  const roots = [home(), home()];
  const calls = [0, 0];
  const controls = await Promise.all(
    roots.map((root, i) =>
      startWebControlServer({
        dir: join(root, ".ours-fleet", "web"),
        onRevokeAll() {},
        onLinkDeviceTarget: () =>
          workspaceLinkTarget(origin, join(root, ".ours-fleet")),
        onLinkDevice: (expected) =>
          mintWorkspaceLink(
            origin,
            () => {
              calls[i]++;
              return {
                enrollment: "e".repeat(43),
                workspaceId: "g".repeat(43),
                expiresAt: Date.now() + 300000,
              };
            },
            expected,
            join(root, ".ours-fleet"),
          ),
      }),
    ),
  );
  const run = async (i: number, args: string[]) =>
    promisify(execFile)(
      process.execPath,
      [resolve("dist/cli.js"), "link-device", ...args],
      { env: { ...process.env, OURS_FLEET_HOME: roots[i] }, timeout: 15000 },
    );
  try {
    const checked = await run(1, ["--check"]);
    expect(checked.stdout).toContain(origin);
    expect(checked.stdout).toContain(roots[1]);
    expect(checked.stdout).not.toContain(roots[0]);
    expect(checked.stdout).not.toContain("Private connection code");
    expect(calls).toEqual([0, 0]);
    await expect(
      run(1, ["--workspace-origin", "https://other.invalid"]),
    ).rejects.toMatchObject({ code: 1 });
    expect(calls).toEqual([0, 0]);
    const minted = await run(1, ["--workspace-origin", origin]);
    expect(minted.stdout).toContain("Workspace address:");
    expect(calls).toEqual([0, 1]);
  } finally {
    await Promise.all(controls.map((c) => c.close()));
  }
});

it("new CLI refuses expected-origin linking against a real 2.4.0 control server without minting, while plain linking works", async () => {
  const { startWebControlServer: legacy } =
    await import("../fixtures/web-control-2.4.0.js");
  const root = home();
  let minted = 0;
  const control = await legacy({
    dir: join(root, ".ours-fleet", "web"),
    onRevokeAll() {},
    onLinkDevice() {
      minted++;
      return {
        version: 1,
        origin,
        enrollment: "e".repeat(43),
        workspaceId: "g".repeat(43),
        expiresAt: Date.now() + 300000,
      };
    },
  });
  const run = (args: string[]) =>
    promisify(execFile)(
      process.execPath,
      [resolve("dist/cli.js"), "link-device", ...args],
      { env: { ...process.env, OURS_FLEET_HOME: root }, timeout: 15000 },
    );
  try {
    await expect(run(["--workspace-origin", origin])).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("updated running Fleet web service"),
    });
    expect(minted).toBe(0);
    await expect(run(["--check"])).rejects.toMatchObject({ code: 1 });
    expect(minted).toBe(0);
    const result = await run([]);
    expect(result.stdout).toContain(origin);
    expect(result.stdout).toContain(root);
    expect(minted).toBe(1);
  } finally {
    await control.close();
  }
});
it.each([
  "https://fixture.ours-tunnel.com/path",
  "https://user@fixture.ours-tunnel.com",
  "https://fixture.ours-tunnel.com?x=1",
  "https://fixture.ours-tunnel.com#x",
  "https://fixture.ours-tunnel.com:444",
])(
  "rejects non-matching or non-origin expectation %s before mint",
  (expected) => {
    const mint = vi.fn(() => ({}));
    expect(() => mintWorkspaceLink(origin, mint, expected, home())).toThrow();
    expect(mint).not.toHaveBeenCalled();
  },
);
it("normalizes host case without changing the exact origin contract", () => {
  expect(
    mintWorkspaceLink(
      origin,
      () => ({}),
      "https://FIXTURE.ours-tunnel.com",
      home(),
    ).origin,
  ).toBe(origin);
});

it("never prints a code from a backend that returns a different bound origin", async () => {
  const root = home(),
    code = {
      version: 1,
      origin: "https://other.invalid",
      enrollment: "e".repeat(43),
      workspaceId: "g".repeat(43),
      expiresAt: Date.now() + 300000,
    };
  const control = await startWebControlServer({
    dir: join(root, ".ours-fleet", "web"),
    onRevokeAll() {},
    onLinkDevice: () => code,
  });
  try {
    await expect(
      promisify(execFile)(
        process.execPath,
        [resolve("dist/cli.js"), "link-device", "--workspace-origin", origin],
        { env: { ...process.env, OURS_FLEET_HOME: root }, timeout: 15000 },
      ),
    ).rejects.toMatchObject({
      code: 1,
      stdout: "",
      stderr: expect.not.stringContaining(
        Buffer.from(JSON.stringify(code)).toString("base64url"),
      ),
    });
  } finally {
    await control.close();
  }
});

it("check preserves configuration errors and unavailable-socket advice instead of suggesting a restart", async () => {
  const root = home();
  const run = (r: string) =>
    promisify(execFile)(
      process.execPath,
      [resolve("dist/cli.js"), "link-device", "--check"],
      { env: { ...process.env, OURS_FLEET_HOME: r }, timeout: 15000 },
    );
  const control = await startWebControlServer({
    dir: join(root, ".ours-fleet", "web"),
    onRevokeAll() {},
    onLinkDeviceTarget() {
      throw Error(
        "Running Fleet address differs from its workspace tunnel configuration",
      );
    },
  });
  try {
    await expect(run(root)).rejects.toMatchObject({
      stderr: expect.stringContaining(
        "differs from its workspace tunnel configuration",
      ),
    });
    await expect(run(home())).rejects.toMatchObject({
      stderr: expect.stringContaining("unavailable"),
    });
  } finally {
    await control.close();
  }
});
