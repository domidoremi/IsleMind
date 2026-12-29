---
id: "tools"
slug: "tools"
title: "Tools & automation"
updatedAt: "2026-12-23"
reviewedAt: "2026-12-23"
reviewedSourceHash: "0e713a5818cf2d6df5a75426537aa086ba86dff6237ed6387d4784090ce53c14"
---
# Tools & automation

<a id="unified-work"></a>
## Tools and code in one chat

Home has one input. Ordinary answers need no extra planning or independent review. Tool work uses the same Model + Harness, with existing permissions, budgets and per-operation approval. Reusable Agent definitions are advanced options, not a prerequisite for a first chat.

Code & files under the input’s + button lists app-owned workspace paths only when opened. Choosing a path adds it to the draft without sending or granting permission; after Send, authorized tools may read relevant content. Attachments or pasted code can also be used for advice. Where writing is supported, small-file changes show a complete diff before approval and recheck the revision. An unsafe or incomplete preview cannot be approved. Unsupported execution or tests are never claimed as completed.

The answer comes first. Actual activity is collapsed by default, and unused capabilities do not appear. Expand to inspect real records; pending approval, failures and uncertain effects remain visible. Collapsing does not stop work, and expanding does not retry requests.

<a id="tool-discovery"></a>
## Tool definitions and discovery

Settings → Context → Tool definitions offers full definitions or automatic discovery. Save explicitly to apply the choice to new runs. Full definitions remain the default, including for older backups.

Above 10 tools or 12,000 characters of complete declarations, automatic discovery provides directory descriptions first. The model then discovers complete parameters for the tools it needs. Small catalogs retain full definitions. Discovery may add a model request, and more tools do not always mean less input; use the recorded counts to choose. Schemas are never truncated to meet the character target.

Discovery only searches the frozen, scoped catalog for this run. It does not execute tools or grant permission. Execution still uses each tool's original identity, and writes still need individual confirmation. Discovery cannot enable an undeclared tool in the same output batch. Paused runs and confirmations retain their saved declaration page.

The conversation context record shows tool counts and declaration characters for the run's first request, including directory descriptions. These local character counts are separate from provider tokens and the existing text estimate. Later discovery pages and operation results appear in the recorded activity.

<a id="goal"></a>
## Outcome

Configure Skills, MCP, agents, and execution limits.

<a id="steps"></a>
## Steps

![Choose, configure, confirm](../assets/setup-flow.svg)

1. In Settings → Assistants and knowledge, choose Automated assistants, Assistant templates or MCP. Tools require a model with reliable tool calling. Importing a definition neither grants permissions nor sets up server credentials.

2. Install an MCP template or enter a name and address and save. Check connection and tool permissions. Template installation may contact a remote service.

3. Limit workflow steps, calls per step, and output; validate with a low-risk task first.

Open Settings → Device tools and permissions to see which Android tools are supported and how they can run. Viewing this list does not request or check system permissions. “Handed off to system” and “Request sent” do not mean the action finished. Save the event in Calendar, check the alarm in Clock, or confirm installation and check the result in the system installer.

<a id="success"></a>
## Success

Connection and execution approval are separate. Enabling does not mean every answer calls a tool.

<a id="troubleshooting"></a>
## Common problems

Check endpoint, network, approvals, and global switches. Deletion, paid actions, and external messages remain consequential.

<a id="skill-editor"></a>
## Edit a Skill

In Settings → Assistant templates → Create Skill, choose “Fill in from a personal template”: Meeting action items, Weekly project update, Job and résumé match, Compare document versions or Weekly schedule review. A template fills in the name, description and prompt only. It does not save or enable the Skill or grant permissions.

Enter or edit the name, description, and system prompt. Expand advanced options only for model bindings, tool scope, or variables. Collapsing them keeps your input. Variables must use the JSON array format required by the editor; resolve the error state before saving.

Other pages use changes only after explicit save. Switching Skills or cancelling offers keep editing or discard. Unsaved drafts do not survive process termination. Importing a workflow does not approve execution; review permissions and approval status.

<a id="mcp-permissions"></a>
## MCP connection and authorization

Save a name and server address, then refresh the manifest when needed. Saving an address is not a connection check. Installing a template may immediately contact its remote address; review authentication and tool scope first.

Connected means a manifest is available, not that every tool is authorized. Approve tools individually and check the global MCP switch. Do not enable all write or destructive permissions just to fix an unavailable tool.

<a id="agent-tasks"></a>
## Agent tasks (advanced)

Open Tasks → New task and choose a conversation, or open Tasks from a conversation’s options. Select an assistant and write your request. If none is available, tap “Set up an assistant”. Choose a type under Task options. Chat adds no independent review. The task uses your request and the assistant’s instructions without copying earlier chat messages.

Turning on “Analysis only” in Task options or referencing a document limits the task to one assistant, with no tools or delegation. Your instructions still go to the selected model. If independent review is configured, the task cannot start in this mode. Choose an assistant without a reviewer.

Tap “Reference a saved document”, preview one document and confirm with “Use this revision”. The preview may show only the beginning, but the selected model receives the full text of that revision as a reference when the task starts. The app checks for changes before starting. If the assistant’s settings have changed, refresh and check what it can do. If the document has changed, remove it, then select and confirm it again.

To come back later, open Task reminders and choose a future local time, once, daily or weekly. A reminder stores only the task text, without the document. It appears only while this conversation’s New task page is open in the foreground on this device. When due, keep a copy of any draft you need, clear the input, remove any selected document and tap “Load task text”. Review and start the task yourself. Reminders never trigger system notifications, send messages, run in the background or grant permissions.

Automatic execution plans are separate from text-only Task reminders and the “Analysis only” option for manual tasks. You cannot create an automatic plan with a selected document or manual “Analysis only” enabled. Remove the document or turn off that option, then review the plan’s execution scope separately.

Awaiting approval, Paused, Active, Completed and Cancelled filter the full history by status before paging. “Needs attention” filters the current full history page only, including tasks awaiting approval, paused tasks, failures and tasks whose execution result is not yet confirmed. Search by assistant name or model on the current page only. Open older records to search another page.

Open a task to check its current phase (waiting for the model or processing an operation), shared budget and pending actions. You can open research or review subtasks. Sources reported by the model are not independently verified. For a successful task with text output, choose “Save as document” to save the result and open it from the task.

When a running task accepts further instructions, use Adjust execution → Additional instruction, or choose “Guide this task” when sending plain text in chat. The instruction takes effect on the next model request without interrupting the current operation.

In chat, “Send after reply” queues a separate message until the current reply ends. The queue lasts only for this session. If you leave the chat, sending waits until you return. “Stop and send” stops the current reply before sending the new message. “Stop” on the task page sends nothing new and does not undo completed actions.

A single reply may propose several operations. The item position is a confirmation
queue, not approval for the entire batch. For approvals managed in chat, return to the original conversation. Check each operation, its parameters, source and destination.
Declining or expiry blocks that item and the remaining batch; completed operations
are not rolled back. An expired confirmation can only return a non-execution receipt.
A model's success claim is not proof of a file change: inspect each operation's target
URI, copied byte count and completed steps. For partial writes, missing receipts or
unknown outcomes, inspect the actual target before requesting another operation.

Background execution is optional and must be enabled for each run. Android battery
“Unrestricted” and locking the app in Recents may help, but OEMs can still kill it.
Waiting for you releases execution resources. A notification only opens the task.
After interruption, Continue rechecks admission; an unknown external effect cannot
be automatically replayed. Legacy records are read-only: start a new run with fresh
authorization instead. Agent definitions are included in Settings backups, but approvals
are not restored. Token totals may contain estimates; unknown prices are not zero.

Restarting the app does not resume a task or extend the approval deadline. “Continue task” is available only for resumable paused tasks. Return to the original conversation for chat runs. If an operation’s outcome is unknown, you cannot continue. Check the receipts and actual target, then stop the task. Start a new task if work remains. Stopped tasks cannot resume.

Stopping locally does not guarantee the provider stops billing. Interrupted requests
without complete usage may retain reserved or estimated budget across restarts.
