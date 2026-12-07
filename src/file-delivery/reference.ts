import { basename, extname, isAbsolute, resolve } from "node:path";
import { chatFilePath, MAX_FILE_BYTES } from "./reader.js";

export interface FileReferenceRequest {
  path: string;
  sourceSessionId: string;
  sourceBackend: "acp" | "codex-app-server";
  expectedSessionGeneration: string;
  maxBytes?: number;
}
export interface FileReferenceBytes {
  name: string;
  mime: string;
  size: number;
  data: string;
}
export const MAX_FILE_REFERENCE_RESPONSE_BYTES =
  Math.ceil(MAX_FILE_BYTES / 3) * 4 + 16 * 1024;
export type FileReferenceHandler = (
  request: FileReferenceRequest,
  signal: AbortSignal,
  checkCurrent: () => void,
) => Promise<FileReferenceBytes>;

export interface AgentFileSource {
  filename: string;
  path: string;
  size: number;
  body: ReadableStream<Uint8Array>;
  close(): Promise<void>;
}
export interface FileReferenceReader {
  read(path: string, signal: AbortSignal): Promise<AgentFileSource>;
  /** Captures the selected role's current runner generation and original backend session. */
  checkCurrent(): void;
  privateState: readonly string[];
}

export function fileReferenceMime(name: string): string {
  const ext = extname(name).toLowerCase();
  const types: Record<string, string> = {
    ".md": "text/markdown",
    ".markdown": "text/markdown",
    ".txt": "text/plain",
    ".json": "application/json",
    ".csv": "text/csv",
    ".diff": "text/x-diff",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".html": "text/html",
    ".htm": "text/html",
    ".pdf": "application/pdf",
  };
  return (
    types[ext] ??
    (/^\.(?:[cm]?[jt]sx?|py|go|rs|sh|bash|yaml|yml|toml|css|scss|sql|xml|log)$/.test(
      ext,
    )
      ? "text/plain"
      : "application/octet-stream")
  );
}

/** On-demand owner read through the selected agent's bridge; never opens supervisor files. */
export async function readFileReference(
  request: Pick<FileReferenceRequest, "path" | "maxBytes">,
  reader: FileReferenceReader,
  signal: AbortSignal,
): Promise<FileReferenceBytes> {
  const check = () => {
    signal.throwIfAborted();
    reader.checkCurrent();
  };
  check();
  if (typeof request.path !== "string" || !isAbsolute(request.path))
    throw Error("INVALID_FILE_REFERENCE_PATH");
  const path = chatFilePath("/", request.path);
  const limit = request.maxBytes ?? MAX_FILE_BYTES;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_FILE_BYTES)
    throw Error("INVALID_FILE_READ_LIMIT");
  const privatePaths = reader.privateState.map((p) => resolve(p));
  const isPrivate = (candidate: string) =>
    privatePaths.some((p) => candidate === p || candidate.startsWith(p + "/"));
  if (isPrivate(path)) throw Error("PRIVATE_STATE_CANNOT_BE_SENT");
  const source = await reader.read(path, signal);
  let body: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    check();
    if (!isAbsolute(source.path) || isPrivate(resolve(source.path)))
      throw Error("PRIVATE_STATE_CANNOT_BE_SENT");
    if (!Number.isSafeInteger(source.size) || source.size < 0)
      throw Error("INVALID_FILE_METADATA");
    if (source.size > limit) throw Error("FILE_EXCEEDS_READ_LIMIT");
    const chunks: Buffer[] = [];
    let size = 0;
    body = source.body.getReader();
    for (;;) {
      const part = await body.read();
      check();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > limit || size > source.size)
        throw Error("SOURCE_SIZE_CHANGED");
      chunks.push(Buffer.from(part.value));
    }
    if (size !== source.size) throw Error("SOURCE_SIZE_CHANGED");
    check();
    const name = basename(source.path);
    return {
      name,
      mime: fileReferenceMime(name),
      size,
      data: Buffer.concat(chunks).toString("base64"),
    };
  } finally {
    await body?.cancel().catch(() => {});
    await source.close();
  }
}
