# Preparing the first FFA newsletter

Open **Workspace**, choose the brand’s **Sending domain** panel and select **Check delivery setup**. The same brand-specific report is available over the API and through the `sender_deliveryReadiness` MCP tool with the simulator scope. A check reads configuration and never sends a message. A customer can still prepare campaigns while a check is unavailable.

## Configure the staging rehearsal

Keep the existing capture workspace on its current Render plan. The standalone delivery worker or the web worker processes only brands in its explicit delivery bindings. The private Listmonk renderer remains limited to its configured brand. A sleeping free web instance resumes due work when it next wakes.

`FLOCKLETTER_SES_SIMULATOR_BINDING` accepts the existing single binding or an array with up to 20 brand bindings. Each specifies `workspaceId`, `brandId`, `region`, `accountId`, `tenant`, `configurationSet`, `from`, `identityArn` and `topicArn`. Bind one tenant to each workspace, give each brand a distinct configuration set and SNS topic, and keep identities within their owning workspace. Invalid or overlapping assignments stop startup. Setting `paused: true` on a workspace’s binding disables new simulator submissions for all its brands. Keep its original bindings to authenticate late feedback. Resuming a blocked job requires a fresh review.

The report checks current DNS ownership, worker configuration and simulator access. If dedicated staging SES credentials are present, its bounded, cached inspection uses `GetAccount`, `GetTenant`, `GetReputationEntity`, `ListTenantResources`, `GetEmailIdentity`, `GetConfigurationSet` and `GetConfigurationSetEventDestinations`. Unavailable reads appear as unverified. SES production access is shown separately because AWS permits its simulator to operate in the sandbox. A ready inspection establishes configured resources. A signed feedback round trip and a delivered inbox message each need their own test. [SES tenant status and reputation](https://docs.aws.amazon.com/ses/latest/dg/tenants.html) · [SES event destinations](https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_GetConfigurationSetEventDestinations.html)

## Rehearse one-click unsubscribe

The AWS simulator uses the account’s sending rate and incurs normal SES delivery charges. Its messages do not consume the 24-hour customer-mail quota. The report displays that quota as a separate customer-pilot check. [AWS mailbox simulator](https://docs.aws.amazon.com/ses/latest/dg/send-an-email-from-console.html)

Configure the brand’s HTTPS unsubscribe binding and dedicated signer as described in the [unsubscribe guide](MARKETING_UNSUBSCRIBE.md). In **Campaigns**, save the draft, choose confirmed test contacts and a provider rehearsal, then select **Include a personal one-click unsubscribe link**. Review and approve that version. The links are issued in the committed review, and the report identifies the selected option without displaying a recipient capability.

Immediately before provider submission the worker checks consent again and adds the recipient’s saved link to the HTML, plain text and both unsubscribe headers. If the signer or binding changed, prepare a new review. Earlier reviews retain their original message. The Listmonk renderer receives the approved content before the private link is added. Original image bytes follow the approved version. The staging SES port permits only AWS-owned simulator recipients and the expected HTTPS unsubscribe header pair.

## Evidence and next inputs

The [newsletter test](../../tests/first-newsletter.test.ts) takes a fictional storefront signup through captured double opt-in and an approved campaign. It verifies original photo bytes, redeems the personal unsubscribe link and checks both an already-queued and a subsequent campaign. The [provider tests](../../tests/delivery-readiness.test.ts) exercise separate workspace routes, pause and recovery, cross-brand denial, SDK header handling and unavailable AWS reads. The [signed feedback tests](../../tests/ses-notifications.test.ts) check the signature again after selecting a topic. These tests use disposable PostgreSQL and substituted delivery endpoints.

For a hosted AWS test, configure the dedicated SES account, region, tenant(s), verified sender, configuration set, SNS feedback route and restricted credential through the protected staging environment. Use success, bounce and complaint simulator destinations. For the subsequent real FFA test, release the production recipient policy separately, verify sender DNS, signed feedback, DKIM coverage of both unsubscribe headers and query redaction, then confirm receipt and opt-out at one consenting inbox. Actual customer sending and paid signup have separate release gates. [Provider evaluation](../DECISIONS.md) · [Feedback and simulator](CAMPAIGN_FEEDBACK.md)

## One-recipient email release proof

Run `npm exec -- vitest run tests/customer-email-journey.test.ts` against the disposable PostgreSQL fixture. It exercises the real audience and delivery services with a fake Resend transport: one signup, signed confirmation feedback without implied consent, explicit confirmation, one welcome, exact one-recipient review and approval, accepted versus delivered status, duplicate receipt handling, and opt-out blocking a fresh review. The two feedback receivers each acknowledge the other's messages without looking them up. This is a regression check, not an inbox or hosted-provider result.

Use distinct evidence for a hosted acceptance run:

| Check | Record |
| --- | --- |
| Read-only readiness | Exact web/worker build, brand, sender and scope. In Resend check whether the exact customer delivery webhook is enabled and has recent successful responses for its delivery events. Separately check the confirmation stream. Do not copy credentials, signatures or recipient links. |
| Signup and welcome | Use a disposable, owner-controlled contact. Record confirmation inbox receipt, deliberate confirmation (not just a provider receipt), and exactly one welcome if enabled. |
| Reviewed test newsletter | First rehearse with captured staging. For real delivery, obtain separate approval for the exact brand, saved draft and one confirmed contact. Record the Flockletter delivery ID, provider acceptance, signed delivered result in Flockletter, and actual inbox receipt as separate facts. |
| Unsubscribe | Use only the disposable contact. Check its suppression in Audience and verify it cannot start a new reviewed send. Do not erase the completed delivery record. |

Stop on a disabled webhook, non-successful feedback, unknown submission, or any recipient mismatch. Diagnose with the existing delivery ID. Do not resend, replay, widen scope or change a shared provider setting from this checklist alone.
