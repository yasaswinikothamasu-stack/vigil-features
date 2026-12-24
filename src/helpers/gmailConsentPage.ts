import type { Request, Response } from "express";
import { google } from "googleapis";
import mongoose from "mongoose";

/**
 * Google's consent screen cannot carry our own text, so users first see this page, which says what
 * Vigil reads and why. Google requires that explanation right before its consent screen.
 * vigil-mcp shows the same text (vigil-mcp/src/consentPage.ts): keep the two in step.
 */
export const CONSENT_PAGE_PATH = "/auth/google/start";

const escapeHtml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The page is served by this API, so its address is the one Google already redirects back to. */
export const gmailConsentPageUrl = (userId: string): string => {
  const url = new URL(CONSENT_PAGE_PATH, process.env.REDIRECT_URI);
  url.searchParams.set("state", userId);
  return url.href;
};

const googleConsentUrl = (userId: string): string =>
  new google.auth.OAuth2(
    process.env.CLIENT_ID,
    process.env.CLIENT_SECRET,
    process.env.REDIRECT_URI
  ).generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: [
      "https://www.googleapis.com/auth/gmail.metadata",
      "https://www.googleapis.com/auth/userinfo.email",
      "openid",
      "email",
      "profile",
    ],
    state: userId, // VERY IMPORTANT
  });

export function gmailConsentPageHandler(req: Request, res: Response) {
  const userId = String(req.query.state ?? "");
  if (!mongoose.isValidObjectId(userId)) {
    return res.status(400).send("Invalid link. Please start again from Vigil.");
  }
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
.go{display:inline-block;margin-top:1rem;padding:.7rem 1.2rem;border-radius:.4rem;background:#1a56db;color:#fff;text-decoration:none}</style></head>
<body><h1>Connect Gmail to Vigil</h1>
<p>Vigil reads a few details about each email to work out which ones are important and which are not.</p>
<h2>What Vigil reads and stores</h2>
<ul><li>Sender name and email address</li><li>Subject</li><li>Date and time</li><li>Whether it is read or unread</li></ul>
<p>This covers the last 6 months of mail and new mail. Anything older than 6 months is deleted automatically. Vigil also keeps Gmail's message IDs so that no email is counted twice.</p>
<h2>What Vigil does not access</h2>
<ul><li>The content (body) of your emails</li><li>Attachments</li></ul>
<p>Vigil cannot send, change or delete your mail.</p>
<h2>On the next screen</h2>
<p>Google asks you to let Vigil view email details such as labels and headers, but not the email body. With this permission, Google itself blocks access to the content of your emails.</p>
<p>You can remove access at any time in your <a href="https://myaccount.google.com/connections">Google Account</a>.</p>
<a class="go" href="${escapeHtml(googleConsentUrl(userId))}">Continue to Google</a>
</body></html>`);
}
