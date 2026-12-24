---
title: PLM webhooks
summary: Post every release of the project to your PLM system, such as Arena, Windchill or Teamcenter, signed with a secret.
section: collab
order: 23
new: true
where: File > PLM Webhooks...
keywords: [plm, webhook, arena, windchill, teamcenter, propel, release, integration, erp]
---

A PLM webhook sends each [release](/docs/collaboration/releases) to another system. When a release is created, or its state changes to released or obsolete, Junction posts it there as JSON.

## Add a webhook

1. Choose **File > PLM Webhooks...**.
2. Type a name and the endpoint's `https://` address. Point it at your PLM's webhook, or at middleware that turns the post into the PLM's API calls.
3. Pick the events: **Release created** and **Release state changed**.
4. Optional: name a [project secret](/docs/design/database-libraries#project-secrets) to sign the posts.
5. Click **Add Webhook**, then **Send Test** to post a `ping` event.

![File → PLM Webhooks](collab-plm-webhooks.webp)

The list shows each webhook's last answer. **Turn Off** pauses one without deleting it.

## What is posted

```json
{
  "event": "release",
  "project": { "id": "…", "name": "sensor-board", "url": "https://junctioneda.com/p/…" },
  "release": { "revision": "B", "state": "released", "notes": "…", "checks": { "erc": { "errors": 0 } }, "fabLink": "…" },
  "sentAt": "2026-11-30T09:00:00Z"
}
```

With a signing secret, the post has the header `x-junction-signature: sha256=<hex>`, the HMAC-SHA256 of the body with the secret. Check it on your side before you trust the post. A failed post is tried once more after 20 seconds.

## From the AI and Python

The `releases` MCP tool has `webhooks`, `add_webhook`, `update_webhook`, `test_webhook` and `remove_webhook`. In [Python](/docs/ai/python): `project.webhooks()`.
