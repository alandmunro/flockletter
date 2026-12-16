# Practice broadcast safeguards

This local extension covers [WA-04-R04](../supplemental-requirements/specs/04-sms-core.md). It uses the existing mock carrier, operator settings and send grant. It adds no carrier requests, paid number lookup, billing changes or activation permissions.

## Owner confirmation

Migration 060 seeds the [WF-5 public default](PROPOSED_TEXTING_AND_GIFTING.md#sending-workflow) through the existing settings ledger. Operators can set `mock_owner_review_threshold` globally or for a workspace. The default requires a current owner session above 500 recipients. Exactly 500 follows normal send authority. If no value is available, only owners can confirm. The count uses eligible recipients before splitting a message into segments or pacing across days.

Save the draft before review or testing. Review and preview surface `practiceReview` with the threshold, owner requirement and category codes. UI, HTTP and MCP use the same command service. Changes to a destination, merged body, operator threshold or sending limits invalidate the reviewed digest. A connection cannot exercise an owner-only confirmation. For queued and scheduled broadcasts the worker checks the original owner requirement and any stricter current limit. A failed identity lookup defers submission. A revoked sender is skipped. Previously uncertain attempts remain on the reconciliation path.

## Content and consent

The English keyword checks cover the business prefix, fallback, merged values and link text in the preview. A match for one recipient blocks confirmation for the entire practice broadcast. The worker also checks rendered marketing, annual greeting and test texts before reserving segments. STOP, HELP and verification stay on their service paths. Read-only reviews leave the draft unchanged. Blocked send attempts retain category codes with idempotent replay. Worker screening records its result without copying content into the screening audit.

For a synthetic contact, the operator can use `platform.textingMock` with `action.kind` set to `line_type`, its `contactId` and a `lineType` of `landline`, `mobile` or `unknown`. The fixture has no effect on consent. At confirmation or re-enrollment, a simulated landline becomes ineligible. A mobile or unknown result never clears a suppression. Existing permanent failure, consecutive temporary failure and successful delivery reset rules still apply.

## Verification and limits

Run `npm test -- tests/texting.test.ts tests/texting-safeguards.test.ts` against disposable fixtures. After building, run `node --import tsx scripts/prove-texting-onboarding.ts` with and without `--hosted-pages`. The rollback companion removes only the unchanged migration seed. Operator overrides and audit history stay in place.

English patterns can miss paraphrases, other languages and some disguised words. They can flag educational material. Alcohol remains blocked in this exercise. No age-gating exception, private CNT-4 escalation policy or live-provider acceptance is inferred. FL-AT-045 still requires verified registration and evidence from the authorized opted-in owner phone.
