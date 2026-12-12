import type { Interaction } from '../../core/interaction/types.js';

export const approvalRiskLabels = new Map([
  ['low', '低风险'], ['medium', '中等风险'], ['high', '高风险'], ['critical', '极高风险'],
]);

type ReviewAction = { name: string; args: Record<string, unknown> };

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isReviewAction(value: unknown): value is ReviewAction {
  return record(value) && Object.keys(value).length === 2
    && typeof value.name === 'string' && Boolean(value.name.trim()) && record(value.args);
}

/**
 * The SDK's bounded multi-action preview shares its wire shape with an
 * ordinary tool argument called "actions". Only specialize the exact public
 * heading and complete list. Unknown disclosures stay in the original view.
 * This affects presentation only; the host still owns the single decision.
 */
export function batchApproval(interaction: Interaction) {
  if (interaction.kind !== 'approval' || interaction.presentation?.a2ui) return null;
  const match = /^(?:审批：)?确认 ([1-9]\d?) 项工具操作$/.exec(interaction.title);
  if (!match) return null;
  const count = Number(match[1]);
  if (count < 2 || count > 32) return null;
  let preview: unknown;
  try { preview = JSON.parse(interaction.message); } catch { return null; }
  if (!record(preview) || Object.keys(preview).some(key => !['arguments', 'risk', 'previewTruncated'].includes(key))
    || ('previewTruncated' in preview && preview.previewTruncated !== false)
    || !record(preview.arguments) || Object.keys(preview.arguments).length !== 1) return null;
  const actions = preview.arguments.actions;
  if (!Array.isArray(actions) || actions.length !== count || !actions.every(isReviewAction)) return null;
  const risk = typeof preview.risk === 'string' ? approvalRiskLabels.get(preview.risk) : undefined;
  if ('risk' in preview && !risk) return null;
  return { actions, risk };
}
