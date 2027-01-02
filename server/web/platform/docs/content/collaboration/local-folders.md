---
title: Local folders
summary: Open a KiCad project from a folder on your computer in the browser, save back into it, and commit with git in that folder, with no remote needed.
section: collab
order: 8
new: true
where: Projects → Open Local Folder; in a project, the Version Control panel
keywords: [local, folder, directory, disk, git, commit, branch, version control, offline, no remote, file system]
---
**Open Local Folder** on the Projects page works on a KiCad project that lives in a folder on your computer. Junction reads the folder, opens its project in the editor, and writes your changes back into the same files. The folder's own git repository is used for version control, so what you commit in the browser shows up in `git log`, in the desktop app and in any other git tool.

This needs a browser that can read and write folders: Chrome or Edge on a computer. Firefox and Safari can still upload a project or use the desktop app.

## Open a folder
1. On the Projects page, click **Open Local Folder** and pick the folder that holds the `.kicad_pro` file.
2. Allow the browser to view and edit files in it.
3. The first time, the project is put online as a private project so the editor can open it. It then opens.

The folder is listed under **Local folders** on the Projects page. The browser asks for permission again when you reopen it in a new session. Opening it again first takes in any file you changed in the folder outside Junction. **Forget** removes it from the list and leaves the folder untouched.

## Offline datasheets

When you open or edit a local design, Junction's server fetches public HTTPS links ending in `.pdf` from the parts' **Datasheet** fields. It skips links with a login, query string, port or project variable. The browser saves one copy per link in `datasheets/` in your folder. These PDFs stay out of Junction's project sync. Like other local files, you can include them in a git commit.

Downloads need read and write access to the folder. They pause in read-only and historical views. Junction leaves existing files alone and counts them toward the folder limit of 512 files or 256 MiB, whichever comes first. Each PDF can be up to 40 MiB.

**Show Datasheet** opens the local copy when available. To stop downloads, clear **Download part PDFs to the project's datasheets folder for offline use** in **Preferences → Common → Local folders**. This keeps the PDFs you already have.

## Version control
In the project, open the **Version Control** panel (View → Panels → Version Control). The folder is shown at the top, above the project's history.

- **Start Version Control** creates a git repository in the folder, with the same `.gitignore` the desktop app writes.
- The changed files are listed with a tick box each. Write a summary and click **Commit**. The project is written into the folder first, so the commit records the design as it is now.
- Pick a branch to switch to it, or click **New...** to start a branch from here. Switching is refused while there are uncommitted changes.
- Commits are made with your account's name and a no-reply email. Click the **As ...** line under the summary to change them.

A remote is optional. Without one, commits stay in the folder and **Push** and **Get Changes** are off. To share the history, add a remote with git or the desktop app and push from there: the browser cannot reach a remote for a local folder. For a project kept in step with a hosted repository from the browser, use [GitHub sync](/docs/collaboration/github-sync) or [Git sync](/docs/collaboration/git-sync).

## Saving into the folder
**Save to Folder** writes the project as it is now into the folder. **Take Folder's Changes** sends files changed in the folder, for example by another tool, back to the project. A file changed both in the folder and in the project since they last agreed is left alone on both sides and named, so neither copy is lost. Files are written as the editor keeps them, without changing their file format version.
