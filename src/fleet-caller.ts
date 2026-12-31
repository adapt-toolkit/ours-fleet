let verifiedCaller: { caller: string; stateDir: string } | undefined;
/** The managed agent the supervisor authenticated for this CLI process (fleet_audit_begin) and its state directory. */
export function setVerifiedFleetCaller(caller: string, stateDir: string): void { verifiedCaller = { caller, stateDir }; }
export function verifiedFleetCaller(): { caller: string; stateDir: string } | undefined { return verifiedCaller; }
