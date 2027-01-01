import { isSessionBackend } from '../session/backends.js';
import type { FastifyInstance } from "fastify";
import type { WebServices } from "./server.js";
import type { WebAuth } from "./auth.js";
import { FleetError, normalizeError } from "../application/errors.js";
import type { RoleSessionControl } from "../application/session-control.js";
import type {
  FileReferenceBytes,
  FileReferenceRequest,
} from "../file-delivery/reference.js";
import { livePersonalScope } from "./agent-chat-privacy.js";

/** A personal chat proves its conversation scope. It never learns the session behind it. */
interface PersonalFileRequest {
  path: string;
  scopeToken: string;
  maxBytes?: number;
}

/** Personal messages outlive session restarts, so the host reads through the session that runs now. */
async function readPersonalFile(
  control: RoleSessionControl,
  { path, maxBytes }: PersonalFileRequest,
  signal: AbortSignal,
): Promise<FileReferenceBytes> {
  const offline = () =>
    new FleetError(
      "capability_unavailable",
      "This agent is not running. Open the file again when it is online.",
    );
  try {
    const session = (await control.describe()).snapshot;
    if (!session?.alive || ["starting", "failed"].includes(session.readiness))
      throw offline();
    if (!session.sessionId || !session.generation)
      throw new FleetError(
        "capability_unavailable",
        "File preview is unavailable on this host.",
      );
    return await control.readFileReference!(
      {
        path,
        sourceBackend: session.backend,
        sourceSessionId: session.sessionId,
        expectedSessionGeneration: session.generation,
        maxBytes,
      },
      signal,
    );
  } catch (error) {
    signal.throwIfAborted();
    const { code } = normalizeError(error);
    if (code === "offline" || code === "control_unavailable") throw offline();
    if (code === "stale_state")
      throw new FleetError(
        "stale_state",
        "The agent session changed. Open the file again.",
      );
    throw error;
  }
}

/** Owner-initiated read through this selected role's live control; no server filesystem fallback. */
export function registerFileReferenceRoutes(
  app: FastifyInstance,
  services: WebServices,
  auth: WebAuth,
): void {
  app.post<{ Params: { id: string }; Body: FileReferenceRequest | PersonalFileRequest }>(
    "/api/v1/roles/:id/files/read",
    async (request, reply) => {
      auth.authenticate(request, true);
      const body = request.body;
      const personal =
        !!body && typeof body === "object" && "scopeToken" in body;
      if (personal) {
        if (typeof body.path !== "string" || typeof body.scopeToken !== "string")
          throw new FleetError(
            "invalid_request",
            "A file path and conversation are required.",
          );
        // agent-chat-privacy checks the same scope again before the bytes leave.
        if (livePersonalScope(request.params.id)?.scope !== body.scopeToken)
          throw new FleetError("conflict", "Conversation changed");
      } else if (
        !body ||
        !isSessionBackend(body.sourceBackend) ||
        typeof body.path !== "string" ||
        typeof body.sourceSessionId !== "string" ||
        !body.sourceSessionId ||
        typeof body.expectedSessionGeneration !== "string" ||
        !body.expectedSessionGeneration
      )
        throw new FleetError(
          "invalid_request",
          "A file path and source session are required.",
        );
      if (!(await services.repository.get(request.params.id)))
        throw new FleetError("role_not_found", "Agent not found.");
      const control = await services.session(request.params.id);
      if (!control.readFileReference)
        throw new FleetError(
          "capability_unavailable",
          "File preview is unavailable on this host.",
        );
      const owner = new AbortController();
      const abort = () => owner.abort();
      request.raw.once("aborted", abort);
      reply.raw.once("close", abort);
      if (request.raw.aborted || reply.raw.destroyed) abort();
      try {
        const file = personal
          ? await readPersonalFile(control, body, owner.signal)
          : await control.readFileReference(body, owner.signal);
        owner.signal.throwIfAborted();
        const bytes = Buffer.from(file.data, "base64");
        if (bytes.length !== file.size)
          throw new FleetError("backend_failure", "Incomplete file response.");
        reply.header("Cache-Control", "private, no-store");
        reply.header("X-Content-Type-Options", "nosniff");
        reply.header("Content-Security-Policy", "default-src 'none'; sandbox");
        reply.header(
          "Content-Disposition",
          `attachment; filename*=UTF-8''${encodeURIComponent(file.name).replace(/'/g, "%27")}`,
        );
        return reply.type(file.mime).send(bytes);
      } finally {
        request.raw.off("aborted", abort);
        reply.raw.off("close", abort);
      }
    },
  );
}
