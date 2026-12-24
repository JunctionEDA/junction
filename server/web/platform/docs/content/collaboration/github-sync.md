---
title: GitHub sync
summary: Keep an online project in step with a KiCad project in a GitHub repository, both ways.
section: collab
order: 6
new: true
where: File → GitHub Sync...
keywords: [github, git, sync, push, pull, commit, repository, repo, pull request, import, version control, merge, conflicts]
---
Link a project to a folder in a GitHub repository and push and pull between them.

## Connect GitHub

The first time, **File → GitHub Sync...** asks you to install the Junction GitHub App on the repositories you choose. Junction only gets access to those repositories, and only to their contents and pull requests.

## Bring a repository online

On the projects page, **New Project → From GitHub**, pick a repository and the folder with the KiCad project. Repositories with several KiCad projects, shared library folders, submodules and Git LFS files work.

## Push and pull

The GitHub Sync page shows, file by file, what changed online and what changed on GitHub:

- **Push** commits the online changes, with your message, to the branch, or to a new branch with a pull request.
- **Pull** brings GitHub's changes in. Junction keeps an automatic version first.
- If the same file changed on both sides, Junction merges them item by item (a moved part on one side and a new wire on the other both survive) and asks only about items changed on both sides.
- **Changes** shows an item-level diff of any file.
- **Push to GitHub every time a checkpoint is saved** commits automatically whenever someone saves a named version.

When GitHub has changes you have not pulled, the editor shows a red dot on the sync entry.

## Compare with a commit

In the [Compare window](/docs/collaboration/comments-review) either side can be any commit of the linked repository.
