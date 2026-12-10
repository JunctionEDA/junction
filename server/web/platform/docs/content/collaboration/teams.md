---
title: Teams
summary: Put projects in a team so its members open them with one role, invite people with a link, and see who did what.
section: collab
order: 20
new: true
where: Teams, in the sidebar of the projects page (junctioneda.com/teams)
keywords: [team, teams, organization, workspace, members, roles, invite, admin, guest, audit log, sign in with google, microsoft]
---
A **team** is a group of people who share projects. Put a project in a team and every member opens it with the team's role, without sharing it with each person.

## Make a team

1. Click **Teams** in the sidebar of the projects page, then **New team**.
2. Give it a name. You are its owner.
3. Under **Invite people**, type a GitHub username or an email and pick a role, or leave the box empty for a link anyone can use. Press **Invite**: the link is copied, and it works for 14 days.

The person opens the link and presses **Accept invite**.

## Free or paid

Sharing your own projects is always free. A project that is not in a team can have as many editors, commenters and viewers as you like, all working live together, at no cost. Ten friends on one board is free.

Teams are where plans come in. On junctioneda.com a team on the Free plan has up to 3 editors; viewers and commenters never count. A team that needs more editors, or the team features below, moves to the Team plan. A server you host yourself has no limits at all.

## Roles

| Role | What they can do |
|---|---|
| **Owner** | Everything, including deleting the team. A team always keeps at least one owner. |
| **Admin** | Invites and removes people, changes roles, manages team projects and settings. |
| **Member** | Opens every team project with the team's default role (Editor, Commenter or Viewer, set under **Settings**). |
| **Guest** | Only the projects someone shares with them. |

Owners and admins manage every team project: rename it, share it, change its settings. Only the project's own owner can delete it or give it to someone else.

## Team projects

On the projects page, open a project's menu and choose **Move to team...**. The project keeps its owner, and its card shows the team's name. **Take out of team** on the team page gives it back to its owner alone; people it was shared with directly keep their access.

## Settings

- **Members open team projects as**: the role members get on team projects.
- **Anyone signed in with an email at this domain may join**: people whose verified email is at that domain can join as members without an invite. Public mail domains such as gmail.com are refused.

## Audit log

Admins see the last 30 days of what happened in the team: who joined or left, role changes, invites, projects moved in and out, and settings. Filter it by kind.

## Signing in with Google or Microsoft

Where the server offers them, **Sign in** lets you pick GitHub, Google or Microsoft. A Google account whose email matches an account you already have signs in to that account. GitHub stays what GitHub sync uses; you can connect it later from any account.

> [!tip]
> The assistant can manage teams too: the `teams` MCP tool lists teams, invites people, changes roles and moves projects in and out.

## Jira

Link a project's work to Jira. An editor sets the project secrets `JIRA_URL` (such as `https://acme.atlassian.net`), `JIRA_EMAIL`, `JIRA_API_TOKEN` (an Atlassian API token) and, for new issues, `JIRA_PROJECT`.

- In a comment thread, **Create issue** makes a Jira task from the thread, with a link back to it. **Link...** links an issue that exists (`HW-12`).
- The thread shows each issue's key and status, refreshed from Jira every few minutes.
- The assistant's `jira` tool lists, creates, links and unlinks issues.

## Webhooks

Owners and admins can send the team's events to their own services: open the team page, **Webhooks**, give an HTTPS address and pick the events. Junction shows the webhook's signing secret once.

- Events: `project.created`, `project.moved` (into or out of the team), `project.deleted`, `release.created`, `release.state`, `comment.created`, and every event of the audit log under its own name (`member.join`, `member.role`, `invite.create`, `token.create`, `team.settings`, …). Pick exact names, a family such as `member.*`, or everything (`*`).
- Each delivery is a JSON POST with `event`, `action`, `team`, `actor`, `target`, `data` and `occurredAt`, and the headers `X-Junction-Event`, `X-Junction-Delivery`, `X-Junction-Timestamp` and `X-Junction-Signature: sha256=<hex>`: the HMAC-SHA256, under the secret, of the timestamp, a dot and the body. Check it, and refuse old timestamps.
- An endpoint that does not answer 2xx within 10 seconds is tried again after a minute, then 2, 4, 8, 16 and 32 minutes. A webhook whose last 5 deliveries all failed every try turns itself off; turn it back on from the card.
- **Send test** sends a `ping` now. **Deliveries** shows the last 50, with the answer of each, and **Redeliver** sends one again. **New secret** replaces the signing secret.

## API tokens

A token lets a script, a CI job or another service use the Junction API and the MCP endpoint as a bot of the team. Make one on the team page under **API tokens**; it is shown once, then only its first characters.

- Send it as `Authorization: Bearer jt_…`.
- **Read** views the team's projects; **Write** also edits them and makes new projects, which go into the team; **Admin** manages the team and its projects like a team admin (only owners make admin tokens).
- A token reaches its team's projects and nothing else, not even public projects. It takes no paid seat, cannot make other tokens and cannot join teams.
- Give it an expiry if you like. The list shows when each token was last used. **Revoke** stops it at once.
- The audit log records `token.create`, `token.revoke` and each token's first use (`token.use`).

The assistant's `team_integrations` tool lists, makes, tests and removes them.
