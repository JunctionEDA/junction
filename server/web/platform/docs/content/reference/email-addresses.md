---
title: Email addresses
summary: Give the site addresses such as hello@ and support@ that forward to your own inbox, from the admin page, through Cloudflare Email Routing.
section: reference
order: 9
new: true
where: Admin dashboard > Email addresses (administrators only)
keywords: [email, mail, hello@, support@, forwarding, catch-all, cloudflare, email routing, admin, mx, domain]
---
A server's administrators can give its domain email addresses, such as **hello@** or **support@**, that forward to an inbox they already use. The **Email addresses** card on the admin page (`/admin`) lists them, adds new ones and deletes them.

Cloudflare Email Routing receives the mail and forwards it. Junction stores no mail and sends none. Your domain's DNS must be on Cloudflare.

## Set it up once

1. In Cloudflare, open **My Profile > API Tokens > Create Token > Create Custom Token** and give it these permissions for your domain's zone:
   - Zone > **Email Routing Rules**: Edit
   - Zone > **DNS**: Edit
   - Zone > **Zone Settings**: Edit
   - Zone > **Zone**: Read
   - Account > **Email Routing Addresses**: Edit
2. Set it on the server as `KC_CLOUDFLARE_API_TOKEN`.
3. Open the admin page. If Email Routing is off, press **Turn on Email Routing**. Cloudflare adds its MX and SPF records to your DNS.

The domain is the host of `SITE_URL` unless `KC_EMAIL_DOMAIN` names another. `KC_CLOUDFLARE_ZONE_ID` and `KC_CLOUDFLARE_ACCOUNT_ID` are optional; otherwise they are looked up from the domain.

## Add an address

Type the part before the @ (for example `hello`) and the inbox it should forward to, then press **Add address**.

The first time you use an inbox, Cloudflare emails it a verification link. Mail is forwarded there once the link is clicked. The card shows **not verified** until then.

Each address has a switch to pause it and a **Delete** button, which asks once more before it deletes.

## Catch-all

Turn on the catch-all to forward every other address at your domain to one inbox. When it is off, mail to unknown addresses is dropped.

## Replying as the address

Forwarding only receives mail. To reply *from* hello@, add the address in your mail app with an SMTP service. For example, with a free [Resend](https://resend.com) account, verify the domain in Resend (it gives you DNS records to add in Cloudflare), create an API key, then in Gmail open **Settings > Accounts > Send mail as > Add another email address** and use `smtp.resend.com`, port 465, user `resend` and the API key as password.

> [!note]
> The MCP `email_addresses` tool does everything the card does, for administrators.
