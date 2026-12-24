/**
 * Shown before Google's consent screen, which cannot carry our own text: what Vigil reads and why.
 * Google requires that explanation. The Vigil API shows the same text for getGmailConsentUrl
 * (src/helpers/gmailConsentPage.ts): keep the two in step.
 */
import type { Response } from "express";
import { escapeHtml } from "./messagePage.js";

export function sendConsentPage(res: Response, opts: { appName: string; continueUrl: string; cancelUrl: string }) {
  const app = escapeHtml(opts.appName);
  res
    .status(200)
    .set({
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      "Referrer-Policy": "no-referrer",
    })
    .type("html")
    .send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Connect Gmail to Vigil</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font-family:system-ui,sans-serif;max-width:34rem;margin:8vh auto;padding:0 1.5rem;color:#222;line-height:1.5}
h1{font-size:1.5rem}h2{font-size:1.05rem;margin-bottom:.3rem}p,ul{margin-top:.3rem;color:#444}
.go{display:inline-block;margin:1rem 1rem 0 0;padding:.7rem 1.2rem;border-radius:.4rem;background:#1a56db;color:#fff;text-decoration:none}</style></head>
<body><h1>Connect Gmail to Vigil</h1>
<p>Vigil reads a few details about each email to work out which ones are important and which are not.</p>
<h2>What Vigil reads and stores</h2>
<ul><li>Sender name and email address</li><li>Subject</li><li>Date and time</li><li>Whether it is read or unread</li></ul>
<p>This covers the last 6 months of mail and new mail. Anything older than 6 months is deleted automatically. Vigil also keeps Gmail's message IDs so that no email is counted twice.</p>
<h2>What Vigil does not access</h2>
<ul><li>The content (body) of your emails</li><li>Attachments</li></ul>
<p>Vigil cannot send, change or delete your mail.</p>
<h2>Who receives it</h2>
<p>You are connecting Vigil to <strong>${app}</strong>. When you ask it about your mail, Vigil sends it senders, subjects, importance scores and email counts, and its AI model reads them.</p>
<h2>On the next screen</h2>
<p>Google asks you to let Vigil view email details such as labels and headers, but not the email body. With this permission, Google itself blocks access to the content of your emails.</p>
<p>You can remove access at any time in your <a href="https://myaccount.google.com/connections">Google Account</a>.</p>
<a class="go" href="${escapeHtml(opts.continueUrl)}">Continue to Google</a> <a href="${escapeHtml(opts.cancelUrl)}">Cancel</a>
</body></html>`);
}
