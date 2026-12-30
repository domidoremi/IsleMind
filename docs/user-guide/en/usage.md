---
id: "usage"
slug: "usage"
title: "Usage & costs"
updatedAt: "2026-12-30"
reviewedAt: "2026-12-30"
reviewedSourceHash: "8afafebe1c2448ccbe75a2bba6f61b0010bff8b3fb9edf959e13a89ec625d4be"
---
# Usage & costs

<a id="goal"></a>
## Outcome

Distinguish usage records from provider bills.

<a id="steps"></a>
## Steps

![Choose, configure, confirm](../assets/setup-flow.svg)

1. Open Models & answers → Usage and select the available period and scope.

2. Inspect requests and tokens, including failures, cancellations, and missing records.

3. Use provider bills for estimated or unknown costs; unknown is not free.

Check your provider's billing time zone first. Today, Yesterday, This month and Last month use midnight UTC, unlike the rolling 24-hour and 30-day periods. Requests count toward the period when they started, even if a retry crossed midnight. Today and This month stop at the time of selection or refresh. Paging, returning from details and exporting keep the same interval. Refresh to recalculate it.

Archived usage is stored as UTC daily totals. If a period covers only part of an archived day, the overview warns that statistics and exports include the entire day.

<a id="success"></a>
## Success

Metrics show trends, not authoritative billing.

<a id="troubleshooting"></a>
## Common problems

Check time range, pricing, and completeness; deleting local records does not cancel charges.

<a id="pricing-overrides"></a>
## Set an estimated price

1. Find Price overrides on the usage page and add an entry or edit an existing one.
2. Check the provider and model, then enter separate input and output prices per million tokens. The UI uses USD; this affects in-app estimates, not the provider's prices.
3. Choose Save and wait for the form to close. Negative, nonnumeric, and out-of-range values cannot be saved.

Input stays in the current editor. Blur and reading the guide do not save it. Closing or going back lets you keep editing or discard changes; Cancel discards the draft directly. While saving, the form cannot be submitted again or closed.

A failed save shows an error and retains input for correction and retry. If another edit or backup restore changed the price, reload the latest value before deciding what to change. Check unknown costs against the provider's bill; do not enter zero just to remove an unknown-cost indication.
