---
title: Git sync with any host
summary: Push and pull a project to a repository on GitLab, Gitea, Forgejo, Bitbucket or your own server, over SSH or HTTPS.
section: collab
order: 7
new: true
where: File → Git Sync (SSH / Any Host)... (in a project)
keywords: [git, ssh, gitlab, gitea, forgejo, bitbucket, codeberg, self-hosted, deploy key, access token, push, pull, sync, version control]
---
[GitHub sync](/docs/collaboration/github-sync) talks to GitHub. **Git sync** speaks git itself, so it works with any host that gives you a clone URL: GitLab, Gitea, Forgejo and Codeberg, Bitbucket, Azure DevOps, or a server of your own.

## Link the project

1. Open the project and choose **File → Git Sync (SSH / Any Host)...**
2. Paste the repository's clone URL: `git@gitlab.com:team/board.git`, `ssh://git@git.example.org:2222/hw/board.git` or `https://codeberg.org/me/board.git`.
3. Give the branch (`main` by default) and, if the KiCad project lives in a folder of the repository, that folder.
4. Choose how to sign in:
   - **SSH deploy key**: Junction makes a key for this project and shows its public half. Add it to the repository as a deploy key (in GitLab: Settings → Repository → Deploy keys; in Gitea and Forgejo: Settings → Deploy Keys) and tick **write access** if you want to push. The host's own key is pinned the first time it connects, so a host that suddenly answers with another key is refused.
   - **HTTPS user name and access token**: a personal, project or repository access token that can read the repository (and write it, to push).
   - **None**: a public repository you only pull from.
5. Click **Link**.

Keys and tokens are stored encrypted. Only editors of the project can link, pull and push.

## Pull and push

The Git Sync window lists every file that differs, as **to pull** (changed on the host), **to push** (changed online) or **changed on both sides**.

- **Pull** brings the host's changes in. A schematic or board changed on both sides is merged item by item, as with GitHub sync; anything replaced is kept in **History** first.
- **Push** commits the files changed online onto the branch, with your name and the message you write. A push is never forced: if someone pushed to the branch since you last looked, pull first.
- **Check** compares again; **Change...** edits the link; **Unlink** stops syncing without deleting anything on either side.

## In the desktop app

The desktop app's own git integration (in the project tree: right-click → Git) already works with any host over SSH or HTTPS, using your SSH keys or stored credentials.

A remote is optional there. A project with none commits, branches and keeps its history on your computer from the **Version Control** panel, and **Start Version Control** in that panel sets up a project that has no repository yet. Add a remote later on the Remotes page of the Advanced Git window to push.

> [!tip]
> The assistant can do it too: `git_sync` with `action: "status"` lists what differs, `pull` and `push` move the changes, and `link` links a repository (it shows the deploy key to add).
