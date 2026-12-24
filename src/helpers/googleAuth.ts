import { google } from "googleapis";
import { loadGoogleTokens } from "./gmailTokens";
export const buildGmailOAuthClient = async (userId: string) => {
  const tokens = await loadGoogleTokens(userId);
  if (!tokens) {
    return null;
  }
  const oauth2Client = new google.auth.OAuth2(
    process.env.CLIENT_ID,
    process.env.CLIENT_SECRET,
    process.env.REDIRECT_URI
  );

  oauth2Client.setCredentials({
    refresh_token: tokens.refreshToken
  });
  return oauth2Client;
};
