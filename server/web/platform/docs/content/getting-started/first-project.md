---
title: Your first project
summary: Sign in, make a project, open its schematic and board, and invite someone.
section: start
order: 1
keywords: [sign in, new project, upload, blank, github, start, account, tutorial, guided]
---
## Sign in

Go to [junctioneda.com](https://junctioneda.com) and press **Sign in**. You sign in with GitHub, Google or Microsoft (see [Teams](/docs/collaboration/teams)); Junction only reads your name, picture and email from it. Repository access is a separate, optional step (see [GitHub sync](/docs/collaboration/github-sync)).

![The projects page](gs-projects.webp)

You can look at public projects and shared links without an account. Editing needs one.

> [!tip]
> Every new account gets a private **Devboard Demo** project, a finished board you can open, poke at and break without worrying about it.

## Make a project

On the projects page press **New Project**. You get three ways to start:

![New Project: upload, import or start blank](gs-new-project.webp)

| Choice | What it does |
|---|---|
| **Upload** | Drop a KiCad project folder or a `.zip` (the `.kicad_pro`, `.kicad_sch`, `.kicad_pcb` and library files). Non-KiCad files such as EasyEDA projects are converted, see [Importing other tools](/docs/reference/importing). |
| **Blank** | An empty project with a schematic and a board. |
| **From GitHub** | Bring a repository's KiCad project online and keep it in sync. |

New projects are **public** by default: they are listed on Explore and anyone can view them, but only the people you invite can edit. Tick **Private** in the dialog to keep a project to yourself and your collaborators. You can change it later in the Share dialog under **General access**.

## Find your way around

A project opens on its **Home** tab, which lists its documents. Each PCB is one tab with its schematic, board and bill of materials inside it. Open the schematic or the board and you get KiCad's editor: menu bar, toolbars on the top, left and right, the canvas, and panes docked at the sides. See [The editor window](/docs/getting-started/editor-window) for a tour.

## Learn by doing: the LED board tutorial

**Help → Tutorial: Make an LED Board...** makes a fresh project and walks you through a whole board in ten steps: place a resistor, an LED and a connector, wire them, choose footprints, bring them onto the board, draw the outline, place, route, check and make fabrication files. A small panel in the corner watches what you do in the real editor and ticks each step off when it is done.

![Help → Tutorial: Make an LED Board](gs-tutorial-menu.webp)

## Invite someone

Press **Share** in the top bar (or **File → Add Collaborators**). Invite people by email or GitHub username as viewers, commenters or editors, or make a link. When they open the project you will see their cursor. More in [Sharing and roles](/docs/collaboration/sharing).

![The Share dialog](gs-share.webp)

## Where next

- New to KiCad? Continue with [How KiCad thinks](/docs/basics/concepts).
- Know KiCad already? Read [What's new over KiCad](/docs/whats-new).
