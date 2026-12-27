import { isSessionBackend } from '../session/backends.js';
import type { FastifyInstance } from "fastify";
import type { WebServices } from "./server.js";
import type { WebAuth } from "./auth.js";
import { FleetError } from "../application/errors.js";
import type { FileReferenceRequest } from "../file-delivery/reference.js";

/** Owner-initiated read through this selected role's live control; no server filesystem fallback. */
export function registerFileReferenceRoutes(
  app: FastifyInstance,
  services: WebServices,
  auth: WebAuth,
): void {
  app.post<{ Params: { id: string }; Body: FileReferenceRequest }>(
    "/api/v1/roles/:id/files/read",
    async (request, reply) => {
      auth.authenticate(request, true);
      const body = request.body;
      if (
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
        const file = await control.readFileReference(body, owner.signal);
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
