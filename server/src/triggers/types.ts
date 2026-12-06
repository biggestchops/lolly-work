// SPDX-License-Identifier: MPL-2.0

export const TRIGGER_ACTION_KINDS = ['render', 'render-batch', 'campaign-edition'] as const;
export type TriggerActionKind = (typeof TRIGGER_ACTION_KINDS)[number];

export interface InboundTriggerRecord {
  id: string;
  label: string;
  principal: string;
  actionKind: TriggerActionKind;
  actionSpec: Record<string, unknown>;
  secretCiphertext: Uint8Array;
  secretFingerprint: string;
  replayWindowSec: number;
  enabled: boolean;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  lastFiredAt?: string;
}

export interface InboundTriggerReplayRecord {
  triggerId: string;
  nonce: string;
  receivedAt: string;
  expiresAt: string;
}
