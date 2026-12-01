import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stateRoot } from "../paths.js";
import { FleetError } from "../application/errors.js";
import { validatePublicOrigin } from "./access.js";

/** Read only local, trusted configuration; never choose a different home or registration. */
export function workspaceLinkTarget(
  origin: string,
  root = stateRoot(),
): { origin: string; stateRoot: string } {
  const configured = validatePublicOrigin(origin).origin;
  const tunnel = join(root, "workspace", "tunnel.json");
  if (existsSync(tunnel)) {
    let expected: unknown;
    try {
      expected = JSON.parse(readFileSync(tunnel, "utf8")).origin;
    } catch {
      throw new FleetError(
        "invalid_request",
        "Workspace tunnel configuration is unreadable; no connection code was created",
      );
    }
    if (expected !== configured)
      throw new FleetError(
        "invalid_request",
        "Running Fleet address differs from its workspace tunnel configuration; no connection code was created. Inspect the service and workspace configuration before changing either",
      );
  }
  // Standalone loopback Fleet retains its existing local-only enrollment contract.
  if (
    (existsSync(tunnel) ||
      existsSync(join(root, "workspace", "binding.json"))) &&
    !configured.startsWith("https://")
  )
    throw new FleetError(
      "invalid_request",
      "An account workspace needs an HTTPS public origin; no connection code was created",
    );
  return { origin: configured, stateRoot: root };
}

export function mintWorkspaceLink(
  origin: string,
  mint: () => Record<string, unknown>,
  expectedOrigin?: string,
  root = stateRoot(),
): Record<string, unknown> {
  const target = workspaceLinkTarget(origin, root);
  if (
    expectedOrigin !== undefined &&
    validatePublicOrigin(expectedOrigin).origin !== target.origin
  )
    throw new FleetError(
      "invalid_request",
      "Requested workspace address does not match this running Fleet; no connection code was created. Use the Fleet serving the selected workspace",
    );
  return { version: 1, origin: target.origin, ...mint() };
}
