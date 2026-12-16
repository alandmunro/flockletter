# Reviewed CSV updates and delivery insights

## Scope and compatibility

This change extends FL-AUD-020, IMP-1–6, WA-03-R01–03 and the review stage of FL-CAM. It leaves final delivery eligibility, routing, billing, and approval authority in their existing paths. It also implements WA-04-R03 for mock texting. No automatic merge by phone, CRM synchronization, campaign rescheduling or provider activation is included.

### Repeat imports

1. Open the brand's **Audience** page and select **Import contacts**. Map the email and optional fields. Saving a mapping is optional. This browser remembers one mapping per brand, using ordered header fingerprints and column positions. Reuse requires matching headers. Duplicate or blank headers prevent saving. Changing the file clears the approval choices. Use **Forget saved mapping** on shared devices.
2. Preview the file. Review proposed changes by spreadsheet row number. Select individual updates or all eligible updates. New records still count toward the contact limit. Nonblank fields on selected rows may change. A missing anniversary year preserves a recorded year. A birthday uses month and day only. Resolve ambiguous phones separately in the contact editor.
3. Reaffirm the permission source. Immediate email subscription remains a separate explicit action requiring the current brand policy and confirmation authority. A profile update alone cannot grant email or SMS consent. A row protected by suppression, removal or text opt-out is excluded from the reviewed write.

For a current owner, `audience.previewImport` accepts `reviewChanges: true`. Its additive `review` result carries a token and an ordered list of row numbers, actions, field names and reasons. Never log tokens, files or recipient data. Use the same file, brand and mapping with `reviewToken` and an explicit `updateRows` array on `audienceOnboarding.import` or `audienceOnboarding.queueImport`. Rows are numbered from 2. Older callers without review data keep the existing add-only profile behavior. Only an eligible row can be selected. Stale reviews require a fresh preview. Retry the identical submission with the original operation key after an uncertain response. For a queued import, inspect `audienceOnboarding.importJob`.

### Delivery review

A normal newsletter review freezes three advisory results with the approved inputs. The comparison measures membership against the last approved, noncancelled, comparable audience of the same brand and group. It separates capture from external sending. Historical rows without reliable group metadata cannot serve as baselines. The change list compares the previous review of that campaign, including rendered link positions. It shows destination hostnames or a generic label and excludes rendered HTML, paths, queries and fragments.

Overlap counts include other queued newsletter recipients and enabled planned or queued greetings linked to the same subscriber on the local day. A person in both counts contributes once to the total. The campaign check follows recipient time zone, unambiguous area code, and workspace fallback. A greeting uses its planned zone. Counts reflect the time of review and may change before dispatch. No overlap automatically skips, cancels or delays delivery. Existing version and route checks still apply.

### Practice texting

A workspace owner may submit `ownerLimits` with `sms.configure` in mock mode. The three integer fields are `start`, `end` (exclusive local hour) and `monthly` (marketing texts per contact). A null value returns to the current operator defaults. Omission leaves saved restrictions alone. A wider setting is refused. Later operator changes can only tighten the effective result within saved restrictions. Missing limits or an empty intersection hold sending. The enrollment disclosure retains the operator maximum. Both the worker and annual scheduler re-read policy. The existing direct-confirmation exception and accounting boundaries remain in place.

### Migration and rollback

Apply migrations 058 and 059 through the repository migration runner before starting the new app. Existing rows start without comparison metadata or owner limits. The older code ignores these columns. Pause affected practice queues before a downgrade, drain or reconcile reviewed imports, and retain review data while needed. Reverting to older workers stops enforcement of owner restrictions. Do not run destructive down scripts against active data. Test in disposable PostgreSQL before any hosted change.
