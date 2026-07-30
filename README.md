# Scrum Scribe MVP

An approval-first local agent for turning stand-up transcripts into Jira updates. Agent 1 (GenAI) extracts sanitized ticket facts; Agent 2 (GenAI) proposes minimal Jira operations. The approval and execution gates remain deterministic, so a model response cannot write Jira directly.

## Run

Requires Node 18+. From this folder, run:

```powershell
node server.js
```

Then open `http://localhost:3000`.

## Workflow

1. Paste a transcript.
2. The extraction agent identifies ticket-specific updates and routes ambiguous items to the unclear queue.
3. The operations agent converts those updates into a constrained Jira proposal.
4. Use the approval chat to approve, edit, or reject each proposal.
5. Only approved proposals run. Every action is logged.

An approved proposal can add a comment, transition status, update story points, set a team, set a parent ticket, and move an issue to a sprint. Every populated field is shown and can be edited before approval.

The extractor removes speaker labels, coalesces repeat mentions of the same ticket, and creates a Jira comment only when the transcript contains durable context that belongs on the ticket (for example, a stated test requirement or blocker dependency). It does not create comments from routine status updates or conversational promises to update Jira.

By default the application is in **Jira simulation mode**. It records the exact write it would make without contacting Jira.

## Connect a personal Jira Cloud project

The Jira site and account email are preconfigured. Create an Atlassian API token, then either run the secure local starter below (recommended), or set the variables manually. Never paste the token into chat.

```powershell
.\start-jira.ps1
```

The starter prompts securely for both keys and keeps them only for that running process. Manual setup:

```powershell
$env:JIRA_EMAIL = 'nhi58155@gmail.com'
$env:JIRA_API_TOKEN = 'your-api-token'
$env:OPENAI_API_KEY = 'your-openai-api-key'
node server.js
```

Without `OPENAI_API_KEY`, the dashboard shows **Rules fallback**. Add the key to activate the GenAI extraction and Jira-proposal layers.

To use a different Jira tenant, additionally set `$env:JIRA_BASE_URL` before starting the service.

With those variables, approved proposals execute Jira comments, status transitions, story points, team, parent, and sprint changes. Status transitions are resolved from the issue's currently available Jira transitions at execution time. Story point and team fields are discovered by display name; if your Jira site uses a different field name, set `JIRA_STORY_POINTS_FIELD` or `JIRA_TEAM_FIELD` to its custom-field ID. Sprint changes use Jira's Agile sprint API; set `JIRA_BOARD_ID` only when you need to choose a specific board for sprint lookup. For select-based team fields, `JIRA_TEAM_VALUE_MAP` may be a JSON object mapping a team name to its Jira option value.

## Included mock board

Scrum Scribe sends the exact Jira ticket key found in the transcript or approval card. It does not translate or remap ticket keys.

## Next production increment

Add a Microsoft Teams bot adapter for the same approve/edit/reject actions, persistent storage, OpenAI structured extraction, and a Jira transition map verified from the project's available transitions endpoint.
