# Sub-processors

Outside companies that process personal data or workspace content on Islestone's behalf. Started by sub-phase 2.6c with Resend (owner decisions 87, 120 and 121, `docs/HANDOFF.md`). Hardening H6 and sub-phase 8.6 (`docs/ROADMAP.md`) complete the register and publish it; until then this page lists only the entries recorded so far, and an entry is added in the same pull request as the data flow it records.

Facts marked "(re-check)" were taken from search summaries, not a live page, and are re-checked against the provider's own site before go-live.

## Resend

| | |
|---|---|
| **What it does** | Receives the inbound intake email for `in.islestone.cloud` and posts a signed `email.received` webhook for each email; Islestone fetches the message through its API (sub-phase 2.6c, `docs/intake.md`, "Inbound email (2.6c)"). Sends Islestone's outbound mail over SMTP (`docs/deployment.md`, "Email (Resend)"); from sub-phase 4.5c that mail includes a completed checklist record's PDF as an attachment, to members only (owner decision 475; `docs/notifications.md`, "Checklists (4.5c)"). |
| **Data** | Inbound: whatever a sender emails to an intake address (the sender's name and address, the subject, the text, attachments, the headers). Outbound: the recipient's address and the email's text (invites, password resets, assignment and digest emails, intake confirmations, acknowledgements and notices). From sub-phase 4.5c (owner decision 475, 2026-12-03; ADR 0018 §8), the email announcing a completed checklist record also carries **the checklist record's PDF as an attachment**: its checks and results, remarks (which may name people), the names of the people who recorded and signed, and evidence photos (which may show people), sent to members only (the checklist record's recipient list, starter, the person who completed it and signers), at most 10 MB, and only once the PDF's malware check is clean; never copied to the workspace's BCC mailbox. Built in 4.5c; it flows once an operator points `SMTP_HOST` at Resend. Resend's limit is 40 MB per email after Base64 encoding, read on 2026-12-10 from its SDK's types (`resend` 6.43.1), as its documentation page could not be reached from the build (re-check); 10 MB leaves room for the encoding and for receiving servers that refuse mail above 25 MB. |
| **Since** | Sub-phase 2.6c (inbound), owner decision 120; outbound once an operator points `SMTP_HOST` at it. Neither flows until an operator configures it: inbound email is behind `INTAKE_EMAIL`, closed in production by default. |
| **Region** | Both domains (the sending domain and `in.islestone.cloud`) are created in Resend's eu-west-1 region; the region is fixed when a domain is created (re-check). |
| **Storage** | Received mail and Resend's logs are very likely stored in the US for 30 days, and no API to delete them was found (re-check). Accepted by the owner (decision 121). |
| **Transfer basis** | The Standard Contractual Clauses in Resend's data processing addendum (resend.com/legal/dpa) and the EU–US Data Privacy Framework (re-check Resend's certification). |
| **What Islestone keeps** | A request's title, its sanitised text (encrypted), the sender's name and address (personal data, encrypted, matched by a lookup hash), follow-ups (encrypted) and a delivery record holding the sender's lookup hash only (purged after 30 days). Attachments and the raw message are never stored. |
| **Comment by email (5.4d)** | From sub-phase 5.4d (owner decision 714, 2026-12-17), behind `EMAIL_COMMENTS` (closed in production until an operator opens it): outbound, the `WORK_ITEM_COMMENTED` email and the mention email of a comment carry **the comment's text** (which may name people) and a reply address to the member's own address; inbound, a member's reply to such an address passes through Resend like an intake email (the sender's address, the text, attachments, the headers), and its text above the quoted history becomes their comment. Islestone keeps the comment (encrypted) and a row per reply with ids, codes and counts; never the address, the subject or the raw message. |
| **Open operator step** | Ask Resend whether received mail and logs can be deleted on request or kept for zero days, and record the answer here. |

## Google (Google Calendar API)

| | |
|---|---|
| **What it does** | Holds the "Islestone" calendar a member connects to their own Google account, and the events Islestone pushes into it (roadmap 3.3b, `docs/calendar-sync.md`; ADR 0011; owner decision 240). |
| **Data** | The titles, due dates and links of a member's own open items assigned to them, and the names, due dates and links of the milestones of their projects. Each link carries the workspace's address and the item's key, or the project's key and the milestone's id (decisions 226, 227 and 229). Nothing else of the workspace: no description, comment, assignee, watcher, person, label, field value or cycle. |
| **On whose instruction** | The member's, once an Owner or Admin has turned calendar sync on for the workspace and the operator has opened it (`CALENDAR_SYNC`; decisions 234 and 235). |
| **Since** | Roadmap 3.3b. Nothing flows until an operator sets `CALENDAR_SYNC=1` (closed in production by default), an Owner or Admin turns it on and a member connects. |
| **Where it is stored** | In a calendar in the member's own Google account, under that account's terms, visible to anyone the member shares that calendar with. Events are private and free. |
| **What Islestone reads back** | From the Islestone calendar only, and only of the events Islestone created: whether each was deleted, its version and when it ends, read every quarter hour (roadmap 3.3c, decisions 225 and 231). A day the member moved becomes their item's due date as their own edit; nothing else is read, and nothing else of the member's calendar. |
| **What Islestone keeps** | The OAuth token pair (encrypted under the workspace's key, decision 238), the dedicated calendar's id, and per event its id, Islestone's own client id, the date pushed, a hash of what was pushed and the provider's version, and Google's sync token for the read-back. No address of the connected account is stored. |
| **Removal** | Disconnecting, leaving the workspace, the switch turned off: Islestone deletes its events, then the empty calendar, then the token (decision 239). Islestone never revokes the grant at Google (decision 236): a member removes Islestone from their Google account themselves, which also affects signing in with Google. |
| **Open operator steps** | Google's OAuth verification of the `calendar.app.created` scope on the sign-in app (decision 236); register the redirect URI (`docs/deployment.md`, "Calendar sync"). The scope's verification class and whether a pending verification changes the sign-in consent screen were not verified from here (re-check). |

## Microsoft (Microsoft Graph, Outlook calendar)

| | |
|---|---|
| **What it does** | Holds the "Islestone" calendar a member connects in their Microsoft 365 or Outlook account, and the events Islestone pushes into it (roadmap 3.3b, `docs/calendar-sync.md`; ADR 0011; owner decision 240). |
| **Data** | As for Google: titles, due dates and links of the member's open assigned items and their projects' milestones; nothing else. |
| **On whose instruction** | The member's, once an Owner or Admin has turned calendar sync on, the customer directory's administrator has authorised Microsoft 365 (decision 237) and the operator has opened it. |
| **Since** | Roadmap 3.3b, behind `CALENDAR_SYNC` (closed in production by default). |
| **Where it is stored** | In a calendar in the member's own Microsoft account, under their organisation's terms, visible to anyone the member shares it with. Events are private and shown as free. |
| **What Islestone reads back** | From the Islestone calendar only, and only of the events Islestone created: whether each was deleted, its version and when it ends, read every quarter hour (roadmap 3.3c, decisions 225 and 231). A day the member moved becomes their item's due date as their own edit; nothing else is read, and nothing else of the member's calendar. |
| **What Islestone keeps** | As for Google, plus the customer directory's id and who granted the admin consent. |
| **Removal** | As for Google. Withdrawing the consent in Settings → Calendar sync removes every Outlook connection and its events. Microsoft offers no per-grant revoke for a delegated token; tokens are destroyed locally. |
| **Open operator steps** | Microsoft's publisher verification for the multi-tenant sign-in app; register the two redirect URIs (`docs/deployment.md`, "Calendar sync"); the app registration must accept other directories, as sign-in at `common` does. |

## Atlassian (Jira Cloud, read for an import)

| | |
|---|---|
| **What it does** | Hosts the customer's own Jira Cloud site, which Islestone reads when an Owner or Admin imports one of its projects (sub-phase 5.5b, `docs/imports.md`, "Jira Cloud (5.5b)"; ADR 0021; owner decisions 720, 722 and 742). Islestone only reads: it writes nothing to Jira and stores nothing at Atlassian. |
| **Data** | Sent to Atlassian: the Atlassian account's email and API token the workspace gave (as HTTP Basic authentication), and the requests Islestone makes on the workspace's instruction (the project's catalogue, the issue search with its JQL filter, comments, changelogs, attachment downloads). Received: the workspace's own Jira data of that project (issues with their text, people's names and, where Jira shows them, their addresses, comments, history, links and attached files). |
| **On whose instruction** | The workspace's: an Owner or Admin connects the site and starts each import, once the operator has opened imports (`IMPORTS`, `IMPORT_JIRA`; both closed in production by default). |
| **Since** | Sub-phase 5.5b. Nothing flows until an operator sets `IMPORT_JIRA=1` (with `IMPORTS=1` and a file store) and an Owner or Admin connects a site. |
| **Hosts** | The customer's `<name>.atlassian.net`, `api.atlassian.com` (a scoped token, under `/ex/jira/<cloudId>/` only) and `api.media.atlassian.com` (an attachment's download, sent no credential). No other host is reached. |
| **Where it is stored** | In the customer's own Jira Cloud site, under the customer's agreement with Atlassian. Islestone adds nothing there. |
| **What Islestone keeps** | The site's address and cloud id, the email and token (encrypted under the workspace's key, shown only as the token's last four characters), when the source was last used and whether Jira refused it; the import's staged copy of what it read (encrypted, purged 30 days after the import completes or is undone, at once on cancel); and what the import writes, as the workspace's own items, comments, labels, cycles, milestones, relations, attachments and imported changes. |
| **Removal** | Removing the source, the connecting person leaving the workspace, or 30 days unused with no import in progress destroys the credential in Islestone (decision 722). Islestone never revokes the token at Atlassian: an API token is its person's to revoke in their Atlassian account, and Settings → Import says so. |
| **Open operator step** | None for the register: the customer's own agreement with Atlassian covers the data in their site (re-check whether the customer's DPA with Islestone should name Atlassian as a source rather than a sub-processor). |

## Google Cloud (hosting, storage and backups)

| | |
|---|---|
| **What it does** | Runs the virtual machine Islestone's whole production stack runs on (the database, the app, the worker, the collaboration server, ClamAV), keeps the off-host copies of the database's dumps (`docs/deployment.md`, "Off-host copies"), and, from sub-phase 4.4, stores the files people attach in a Cloud Storage bucket (`docs/deployment.md`, "The file bucket"; owner decision 449). |
| **Data** | Everything Islestone holds: the database (workspace content, encrypted fields as ciphertext, personal data), its dumps, and the bytes of attached files as uploaded (not encrypted by Islestone; Google encrypts data at rest by default). File names, types and hashes stay in the database. |
| **On whose instruction** | Islestone's operator's: Islestone is hosted there. Files are stored on a member's upload and, from sub-phase 4.4d, from an intake email a verified sender sends while the workspace keeps intake email's attachments (decision 455). |
| **Since** | Sub-phase 1.8 (the VM, owner decisions 42 to 46) and owner decision 48 (the backup bucket). Recorded here by sub-phase 4.4a, which adds the file bucket; no file flows until an operator creates the bucket and sets `STORAGE_PROVIDER=s3`. |
| **Region** | `europe-west1` (Belgium) for the VM, the backup bucket and the file bucket. |
| **Access** | The VM's own service account writes the backups; a dedicated service account with an HMAC key, on the file bucket only, reads and writes files. Downloads are five-minute signed links to the bucket, given only to a member allowed to read the file (4.4b). |
| **Retention** | Database dumps: 30 days live and 30 noncurrent (`deploy/gcs/backup-lifecycle.json`). Files: until removed in Islestone and purged (`attachment-purge`, `file-removal`), then the bucket's soft delete keeps them seven days. |
| **Transfer basis** | Google Cloud's Data Processing Addendum (cloud.google.com/terms/data-processing-addendum), with the Standard Contractual Clauses for any access from outside the EEA (re-check). |
| **Open operator step** | Record the accepted Cloud Data Processing Addendum for the project that hosts the VM and the buckets. |

## Slack (Salesforce)

| | |
|---|---|
| **What it does** | Hosts the customer's own Slack workspace, into which an Owner or Admin installs Islestone's Slack app (sub-phase 5.4a, `docs/chat.md`; ADR 0022; owner decisions 700 and 701). Delivers to Islestone the events, interactions and slash commands of that workspace that concern the app, and shows what Islestone answers. |
| **Data** | Sent to Slack: item previews (a work item's key, title, status name, assignee's name, due date, project key and a link; decision 709), the create form's lists (the member's project names and the workspace's type names), the confirmation naming a created item's key and title, the app's help sentences, and (sub-phase 5.4b) automation rules' posts to the channels a manager added: the rule's own words and the same item fields as a preview (decision 710). Received from Slack: the Slack team and user ids, the Slack workspace's name, an added channel's id and name and whether it is shared outside the organisation (decision 712), and the text of a message a member chose "Create work item" on, with the display names of the people it mentions (decision 706). |
| **On whose instruction** | An Owner or Admin's, who connects the Slack workspace (decision 703), and each member's, who links their own Slack account and acts from Slack (decision 704); a channel's posts on the instruction of the manager who added the channel and the rule's builder (decisions 710 and 711). |
| **Since** | Sub-phase 5.4a. Nothing flows until an operator registers the Slack app, sets its values and `CHAT_SLACK=1` (closed in production by default), and an Owner or Admin connects a Slack workspace. |
| **Where it is stored** | In the customer's own Slack workspace, under the customer's contract with Slack. Region and transfer basis: re-check against Slack's current data processing addendum. |
| **What Islestone keeps** | The connection: the Slack team's id, its name (encrypted) and the bot token (encrypted under the workspace's key, decision 701), with the granted scopes; and each member's link: the Slack user id; and (5.4b) each added channel's id and name (the name encrypted). No message, post, message time stamp or Slack profile is stored. An item made from a message holds the text the member submitted, as their own act. |
| **Removal** | "Disconnect" calls Slack's `apps.uninstall` (which revokes the token), then destroys the token, the channels, the links and the connection (rule 25). Removing the app in Slack ends the connection and destroys the token. |
| **Open operator steps** | Register the Slack app from `deploy/slack/app-manifest.yml` (`docs/deployment.md`, "Chat"); re-read Slack's API terms on persistent copies and model use (re-check) before 7.x lets an agent read an item made from a message. |
