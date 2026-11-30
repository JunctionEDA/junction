---
title: Releases
summary: Release the project under a revision name, with the files kept for good and the ERC and DRC results stored with them.
section: collab
order: 20
new: true
where: File > Releases... (schematic and board editor)
keywords: [release, revision, project releaser, lifecycle, obsolete, version, rev a]
---

A release is a named, permanent version of the project that you send to be built. File > Releases... lists the project's releases, newest first.

## Release the project

1. Choose **File > Releases...**, then **Release...**.
2. Type a revision name (A, 1.0). Each name can be used once.
3. Add notes, such as what changed or the build quantity.

![File → Releases](collab-releases.webp)

Junction runs ERC on the root sheet and DRC on the board first. With errors, it asks before releasing, and the counts stay with the release either way. The files are kept as the named version "Release A", which you can open in [history](/docs/collaboration/history) and compare with later work.

A release can carry the [Share with Manufacturer](/docs/fab/fab-package) link of the package that went out.

## Obsolete releases

Select an old release and click **Mark Obsolete** when it should no longer be built. **Export as CSV...** saves the list.

## Tell a PLM

[PLM webhooks](/docs/collaboration/plm-webhooks) post each new release, and each state change, to your PLM system.

## From the AI and Python

The `releases` MCP tool lists, creates and obsoletes releases. In [Python](/docs/ai/python): `project.release("A", notes)` and `project.releases()`.

> [!note]
> Releases are kept for online projects only.
