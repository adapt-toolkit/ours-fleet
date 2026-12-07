import { expect, it, vi } from "vitest";
import { readFileReference } from "../src/file-delivery/reference.js";

const request = { path: "/home/agent/My Report.md", maxBytes: 1024 };
function fixture(text = "hello") {
  const close = vi.fn(async () => {});
  const source = {
    filename: "My Report.md",
    path: request.path,
    size: Buffer.byteLength(text),
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from(text));
        controller.close();
      },
    }),
    close,
  };
  const read = vi.fn(async () => source);
  return {
    source,
    read,
    close,
    checkCurrent: vi.fn(),
    privateState: ["/private/fleet"],
  };
}
it("returns the exact source file bytes/name/type through the injected agent bridge only", async () => {
  const f = fixture("# Report");
  const result = await readFileReference(
    request,
    f,
    new AbortController().signal,
  );
  expect(f.read).toHaveBeenCalledWith(request.path, expect.any(AbortSignal));
  expect(Buffer.from(result.data, "base64").toString()).toBe("# Report");
  expect(result).toMatchObject({
    name: "My Report.md",
    mime: "text/markdown",
    size: 8,
  });
  expect(f.close).toHaveBeenCalledOnce();
});
it("private lexical paths are rejected before contacting the bridge; real-path private files close without reading", async () => {
  const f = fixture();
  await expect(
    readFileReference(
      { ...request, path: "/private/fleet/secret" },
      f,
      new AbortController().signal,
    ),
  ).rejects.toThrow("PRIVATE_STATE_CANNOT_BE_SENT");
  expect(f.read).not.toHaveBeenCalled();
  f.source.path = "/private/fleet/secret";
  await expect(
    readFileReference(request, f, new AbortController().signal),
  ).rejects.toThrow("PRIVATE_STATE_CANNOT_BE_SENT");
  expect(f.close).toHaveBeenCalledOnce();
});
it("oversized sources close without consuming their bytes", async () => {
  const f = fixture();
  f.source.size = 2048;
  await expect(
    readFileReference(request, f, new AbortController().signal),
  ).rejects.toThrow("FILE_EXCEEDS_READ_LIMIT");
  expect(f.close).toHaveBeenCalledOnce();
});
it("truncated/changed size is refused instead of returning another file version", async () => {
  const f = fixture();
  f.source.size = 3;
  await expect(
    readFileReference(request, f, new AbortController().signal),
  ).rejects.toThrow("SOURCE_SIZE_CHANGED");
  expect(f.close).toHaveBeenCalledOnce();
});
it("a cancelled or stale request returns no bytes and closes its source", async () => {
  const controller = new AbortController();
  const f = fixture();
  f.checkCurrent
    .mockImplementationOnce(() => {})
    .mockImplementation(() => {
      throw Error("STALE_FILE_REFERENCE");
    });
  await expect(
    readFileReference(request, f, controller.signal),
  ).rejects.toThrow("STALE_FILE_REFERENCE");
  expect(f.close).toHaveBeenCalledOnce();
  const g = fixture();
  controller.abort();
  await expect(
    readFileReference(request, g, controller.signal),
  ).rejects.toThrow();
  expect(g.read).not.toHaveBeenCalled();
});
