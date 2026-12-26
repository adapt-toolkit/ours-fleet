export interface EditableFleetModel {
  manifest: Record<string, unknown>;
  agents: Record<string, Record<string, unknown>>;
  agent_templates: Record<string, Record<string, unknown>>;
  roles?: Record<string, Record<string, unknown>>;
  brains?: Record<string, Record<string, unknown>>;
  room_templates?: Record<string, Record<string, unknown>>;
}

export interface ProfileConfiguration {
  readonly path: string;
  read(includeDefinitions?: boolean): { revision: string; model: EditableFleetModel };
  write(
    baseRevision: string,
    input: unknown,
    beforePublish?: () => void,
    afterPublish?: () => void,
  ): Promise<{ newRevision: string }>;
}
