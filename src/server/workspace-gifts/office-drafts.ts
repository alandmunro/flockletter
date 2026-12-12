import type { Database } from '../db.js';
import { requireCondition } from '../errors.js';
import { lockWorkspace } from '../workspace-lock.js';
import { workspaceGiftCommands as commands, type OfficeDraftCommand } from '../../shared/workspace-gifts.js';
import {
  draftWordingIssue,
  officeDraftIssues,
  type SavedOfficeDraft,
  type DraftSummary,
} from '../../shared/office-gift-draft.js';
import type { GiftGateway } from './provider.js';

export async function executeOfficeDraft(
  db: Database,
  provider: GiftGateway,
  workspace: string,
  name: OfficeDraftCommand,
  raw: unknown,
) {
  if (name === 'gifts.officeDrafts') {
    const { brandId } = commands[name].schema.parse(raw);
    return db.brand(workspace, brandId, async (sql) => ({
      drafts: (
        await sql.query<DraftSummary>(
          "SELECT id, version, content->>'title' AS title FROM office_gift_drafts ORDER BY updated_at DESC, id",
        )
      ).rows,
    }));
  }
  if (name === 'gifts.saveOfficeDraft') {
    const { brandId, id, version, operationKey, content } = commands[name].schema.parse(raw);
    const wording = draftWordingIssue(content);
    requireCondition(!wording, 422, 'office_draft_wording', wording ?? '');
    requireCondition(
      new Set(content.people.map((p) => p.id)).size === content.people.length,
      422,
      'office_roster_ids',
      'Each roster entry must have its own identity.',
    );
    requireCondition(
      content.people.every((p) => p.method !== 'print' || !p.email),
      422,
      'office_print_address',
      'Remove the email address from print-only entries.',
    );
    const document = JSON.stringify(content);
    return db.brand(workspace, brandId, async (sql) => {
      await lockWorkspace(sql, workspace);
      const prior = (
        await sql.query<{
          version: number;
          same_key: boolean;
          same_content: boolean;
          campaign_id: string | null;
        }>(
          'SELECT campaign_id, version, last_operation=$2 AS same_key, content=$3::jsonb AS same_content FROM office_gift_drafts WHERE id=$1',
          [id, operationKey, document],
        )
      ).rows[0];
      requireCondition(!prior?.campaign_id,409,'office_already_launched','This launched campaign is frozen.');
      if (prior?.same_key) {
        requireCondition(
          prior.same_content && prior.version === version + 1,
          409,
          'office_draft_replay',
          'Retry the same saved draft or reload its latest version.',
        );
        return { id, version: prior.version };
      }
      requireCondition(
        (prior?.version ?? 0) === version,
        409,
        'office_draft_conflict',
        'This draft has changed. Reopen it before saving your edits.',
      );
      if (prior) {
        await sql.query(
          'UPDATE office_gift_drafts SET version=version+1, content=$2, last_operation=$3, updated_at=now() WHERE id=$1',
          [id, document, operationKey],
        );
      } else {
        await sql.query(
          'INSERT INTO office_gift_drafts(workspace_id,brand_id,id,content,last_operation) VALUES($1,$2,$3,$4,$5)',
          [workspace, brandId, id, document, operationKey],
        );
      }
      return { id, version: version + 1 };
    });
  }
  const input = commands[name].schema.parse(raw);
  const draft = await db.brand(
    workspace,
    input.brandId,
    async (sql) =>
      (
        await sql.query<SavedOfficeDraft>('SELECT id, version, content, campaign_id AS "campaignId" FROM office_gift_drafts WHERE id=$1', [
          input.id,
        ])
      ).rows[0],
  );
  requireCondition(draft, 404, 'office_draft_unavailable', 'This office draft is unavailable.');
  if (name === 'gifts.officeDraft') return {id:draft.id,version:draft.version,content:draft.content,...(draft.campaignId?{campaignId:draft.campaignId}:{})};
  requireCondition(
    'version' in input && draft.version === input.version,
    409,
    'office_draft_conflict',
    'Reopen the latest version before reviewing.',
  );
  const catalog = await provider.products(draft.content.face, true);
  return {
    version: draft.version,
    products: catalog.filter((p) => draft.content.products.includes(p.id)),
    issues: officeDraftIssues(draft.content, catalog),
  };
}
