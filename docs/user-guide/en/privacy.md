---
id: "privacy"
slug: "privacy"
title: "Data & privacy"
updatedAt: "2026-12-05"
reviewedAt: "2026-12-05"
reviewedSourceHash: "599b87746aedb11a74ffe7b34183d4d922bb68d17e66b026eddf7a25c1fa6f23"
---
# Data & privacy

<a id="goal"></a>
## Outcome

Back up and restore safely with clear data boundaries.

<a id="local-storage"></a>
## Local data and credentials

Conversations, settings, knowledge indexes, personal context, and provider configuration are stored locally by default. Android stores provider credentials through Expo SecureStore. The Web version uses AsyncStorage in browser local storage, with no additional encryption from the storage adapter. Portable JSON exports exclude stored provider API keys.

<a id="public-model-catalog"></a>
## Public model-catalog requests

The app automatically refreshes the public models.dev catalog while in the foreground and online, even before you configure a provider. Cached data stays fresh for 24 hours; after a failure, the earliest retry is one hour later. Requests time out after 20 seconds and send no API keys or chat content. The catalog is reference data and does not automatically enable models or probe providers.

<a id="steps"></a>
## Steps

![Choose, configure, confirm](../assets/setup-flow.svg)

1. Open Backup & restore, choose categories, and read sensitive-data warnings.

2. Check scope, counts, and differences before restore; back up first if unsure.

3. Edit access, proxy, and logs in their own entry; confirm targets before erase or reset.

<a id="success"></a>
## Success

Keep exported files secure; judge restore by its actual result.

<a id="troubleshooting"></a>
## Common problems

Never publish backups or raw logs; deleting device data does not delete provider copies.

<a id="advanced-policy"></a>
## Saving advanced configuration

Text fields such as proxy addresses, log limits, and access lists require explicit save. Blur, collapsing advanced sections, or reading the guide does not submit them. A Not saved entry reveals pending fields. Reload discards that field's input and reads committed values.

Connection targets, access rules, and log export change data boundaries and have no generic Undo. Before enabling external logs, check the destination and redaction scope. Unknown cost does not mean free. A failed save preserves input, but individual storage writes may already have completed; atomic rollback across credentials is not guaranteed.

<a id="content-reporting"></a>
## Reporting an AI reply

Open Report from an AI reply's More menu, edit the excerpt, choose a reason and optional note, then preview and explicitly send. Check the recipient and privacy policy first, and manually remove keys and personal information: automatic redaction cannot find every sensitive detail. The report contains the excerpt, reason, note, report ID, app version, and schema version. It does not automatically attach the full conversation, attachments, provider credentials, or internal traces. The recipient may still process connection information such as your IP address.

Sending is unavailable without a configured operator and privacy policy. A receipt confirms reception, not completed review or action. Leaving the page, backgrounding the app, or stopping the wait cancels local waiting but cannot retract a report the recipient may already have received. Failure or timeout does not prove non-delivery. Check the screen before retrying rather than repeatedly creating the same report.
