---
title: BOM to ERP and PLM
summary: Export the BOM in your ERP's or PLM's import format, or push it straight into Arena or Duro.
section: fab
order: 6
new: true
where: The BOM tab of a PCB → ERP / PLM…
keywords: [erp, plm, bom export, csv, template, sap, netsuite, arena, duro, item master, import, part number, ipn, cpn]
---
Purchasing and production work from the BOM in an ERP or PLM system. Junction can write the BOM in the format your system imports, or put it into Arena or Duro for you.

## Internal part numbers

ERPs and PLMs know parts by your company's own number. Put it in a symbol field named **Part Number**, **IPN** or **CPN**. Templates use it as `{ipn}`, and a PLM push finds the part by it.

## Export a file

1. Open the PCB's **BOM** tab and click **ERP / PLM…**.
2. Pick a template and click **Download**.

The built-in templates:

| Template | For |
| --- | --- |
| ERP item list | Any ERP: line, item number, description, manufacturer, MPN, quantity, unit, reference designators |
| SAP BOM upload (CS01) | SAP, tab separated: item number in steps of 10, item category L, component, quantity, unit, item text |
| NetSuite assembly BOM import | NetSuite's CSV import of assembly components |
| Arena BOM import | Arena's Import Wizard (BOM) |
| Duro BOM import | Duro's BOM import, with a category from each part's reference |
| One row per reference | Systems that want each placement on its own row |

Import wizards match columns by header, so you can adjust the mapping on your system's side.

## Your own templates

A project can keep its own templates in the project file, through the MCP's `bom_export save_template`. A column's value is text with tokens in braces:

`{line}`, `{line10}`, `{refs}`, `{refs_space}`, `{qty}` (per board), `{qty_total}` (for the board count), `{value}`, `{footprint}`, `{footprint_lib}`, `{mpn}`, `{manufacturer}`, `{description}`, `{datasheet}`, `{ipn}`, `{category}`, `{vendor}`, `{vendor_part}`, and `{field:NAME}` for any field. Anything else is copied as written, for example `EA`. A project template with a built-in's id replaces that template in the project.

## Push to Arena or Duro

1. Add the credentials as [project secrets](/docs/design/database-libraries#project-secrets):
   - **Arena**: `ARENA_EMAIL`, `ARENA_PASSWORD`, `ARENA_WORKSPACE_ID`, and `ARENA_CATEGORY_GUID` (the category for new parts). Optional: `ARENA_ASSEMBLY_CATEGORY_GUID`, and `ARENA_API_URL` for another region (for example `https://api.europe.arenaplm.com/v1`).
   - **Duro**: `DURO_API_TOKEN`. Optional: `DURO_LIBRARY_ID` (your sandbox library while testing), `DURO_ASSEMBLY_CATEGORY` (default *PCBA*), `DURO_API_URL`.
2. In **ERP / PLM…**, pick the system and type the assembly's number and name.
3. Click **Preview**. Junction signs in and looks every part up, but writes nothing. It lists what it found, what it would create and any problems.
4. Click **Push**.

**Arena**: each part is found by its internal number, and missing ones are created in your category. The assembly is found or created, and its BOM lines are added on the working revision, or updated if the part is already on it, with quantity and reference designators. If the assembly has no working revision, start a change in Arena first.

**Duro**: parts are found by CPN or name in the library, and missing ones are created. The assembly's children are set with quantity and reference designators when your workspace's API takes them. If it does not, the preview says so, and the Duro template is the way to add the parts to the assembly.

Only the project's editors can push. Credentials stay on the server.

## From the AI and Python

The `bom_export` MCP tool has `templates`, `export` (a download link), `save_template`, `delete_template` and `push`. A push is a dry run until `dry_run: false`.
