/** Read-only operations exposed by the identity-owning supervisor. */
export interface AgentHistoryQuery { peer_cid: string; peer_identity?: string; limit?: number; before_seq?: number }
// SDK history matches stored hexadecimal CIDs exactly. Identity names are case-sensitive.
export function sdkHistoryQuery(query: AgentHistoryQuery): AgentHistoryQuery {
  return { ...query, peer_cid: query.peer_cid.toUpperCase() };
}
export interface SupervisorCorrespondence {
  contacts(): Promise<unknown>;
  channelContacts?(): Promise<unknown>;
  history(request: AgentHistoryQuery): Promise<unknown>;
}
