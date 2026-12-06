// SPDX-License-Identifier: MPL-2.0
/** Agent identity comes from the authenticated invitation, never tool arguments. */
import type { AccountAgentRecord, DocumentAgentRecord, ProjectAgentRecord } from '../store/types.ts';

export const agentActor = (record: { id: string; projectAgentId?: string; accountAgentId?: string }) =>
  `agent:${record.accountAgentId ?? record.projectAgentId ?? record.id}`;
export function agentAttribution(record: AccountAgentRecord | ProjectAgentRecord | DocumentAgentRecord): Record<string, unknown> {
  const rootId = 'accountAgentId' in record && record.accountAgentId
    ? record.accountAgentId
    : 'projectAgentId' in record && record.projectAgentId
      ? record.projectAgentId
      : record.id;
  return {
    agentId: rootId,
    agentLabel: record.label,
    invitedBy: `user:${record.createdBy}`,
    actingFor: record.userId,
    ...('projectId' in record ? { projectId: record.projectId } : { scope: 'account' }),
    ...('sessionId' in record ? { sessionId: record.sessionId } : {}),
    ...('projectAgentId' in record && record.projectAgentId ? { projectAgentId: record.projectAgentId, documentAgentId: record.id } : {}),
    ...('accountAgentId' in record && record.accountAgentId ? { accountAgentId: record.accountAgentId, documentAgentId: record.id } : {}),
  };
}
