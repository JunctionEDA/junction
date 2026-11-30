---
title: Database libraries
summary: Connect the company parts database with a .kicad_dbl file and pick its parts in Add Symbol and Add Footprint, in the browser.
section: design
order: 44
new: true
where: File > Database Libraries...; Add Symbol and Add Footprint choosers
keywords: [database library, kicad_dbl, dblib, odbc, postgres, mysql, sql server, sqlite, parts database, plm, erp]
---

A database library keeps the company's approved parts in a database: each row is a part with its symbol, footprint and fields such as the manufacturer part number. KiCad reads it through a `.kicad_dbl` file and ODBC on your computer. In Junction the server makes the connection, so the parts work in the web editor too, for everyone in the project.

## Supported databases

- PostgreSQL
- MySQL and MariaDB
- Microsoft SQL Server
- SQLite, as a file in the project
- ODBC, on a server built with ODBC support (self-hosted)

## Set it up

1. Choose **File > Database Libraries...** and click **Copy Template**. It puts a starter `.kicad_dbl` on the clipboard.
2. Add a new file to the project named, for example, `company.kicad_dbl`, and paste it in.
3. Fill in the connection string, and the tables and columns of each library. The format is KiCad's, so an existing `.kicad_dbl` works as it is.
4. Put the password in **Project Secrets...** and write it as `${secret:NAME}` in the connection string.
5. Click **Test Connection**. It connects and reads a few rows of each library.

![File → Database Libraries](design-database-libraries.webp)

```json
"source": {
  "type": "odbc",
  "connection_string": "postgres://kicad:${secret:PARTS_DB_PASSWORD}@db.example.com:5432/parts"
}
```

The connection string can be a URL (`postgres://`, `mysql://`, `mssql://`, `sqlite:parts.sqlite`) or ODBC `key=value` pairs (`Driver={PostgreSQL Unicode};Server=...;Database=...;Uid=...;Pwd=...`). The driver name picks the database.

## Place a part

In **Add Symbol** or **Add Footprint**, type in the search box. Parts from the database show under **Database libraries**, with the columns that have `visible_in_chooser`. Choosing one places its symbol (from the project's libraries or KiCad's) with the row's fields: Value, Footprint, Description and the rest.

## Project secrets

**File > Project Secrets...** keeps passwords and keys encrypted on the server. Nobody can read a value back, not even an editor: you can only replace or delete it. Only the project's editors see the names. Database libraries and [PLM webhooks](/docs/collaboration/plm-webhooks) use them.

> [!note]
> Secrets belong to one project. To use the same database in several projects, add the secret to each.

## Security

- Only members of the project can search the database. Visitors of a public project cannot.
- The server connects only to public addresses. A self-hosted server can allow private ones with `KC_DBLIB_ALLOW_PRIVATE=1`.
- Searches are read-only and use bound parameters, so a search cannot change the database.

## From the AI and Python

The `database_libraries` MCP tool has `list`, `search`, `part`, `test`, and `list_secrets`, `set_secret` and `delete_secret`. In [Python](/docs/ai/python): `project.database_parts("10k 0603")` and `project.database_part("Resistors:R-0001")`.

> [!kicad]
> KiCad needs ODBC drivers and the database on each computer. Here the server connects once, and every collaborator gets the parts in the browser.
