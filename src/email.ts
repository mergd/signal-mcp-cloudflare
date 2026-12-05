import { APP_NAME } from "./config";

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif";
const INK = "#191918";
const SUBTLE = "#76746f";
const CANVAS = "#f6f5f2";
const CARD = "#ffffff";
const HAIRLINE = "#ecebe7";
const BRAND = "#0b5cf5";

export interface MagicLinkEmail {
  subject: string;
  text: string;
  html: string;
}

export function magicLinkEmail(link: string, email: string, origin: string): MagicLinkEmail {
  const host = new URL(origin).host;
  const subject = `Your ${APP_NAME} sign-in link`;
  const text = [
    `Sign in to ${APP_NAME}`,
    "",
    `Open this link to sign in as ${email}. It works once and expires in 15 minutes.`,
    "",
    link,
    "",
    `If you did not ask for this, ignore this email. Nobody can sign in without the link.`,
    "",
    `${APP_NAME} · ${host}`,
  ].join("\n");
  const safeLink = escapeHtml(link);
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background:${CANVAS};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">Your sign-in link works once and expires in 15 minutes.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${CANVAS};">
  <tr>
    <td align="center" style="padding:40px 16px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:480px;">
        <tr>
          <td style="padding:0 4px 20px;font-family:${FONT};font-size:15px;font-weight:600;color:${INK};">
            <span style="display:inline-block;width:22px;height:22px;line-height:22px;border-radius:7px;background:${BRAND};color:#ffffff;font-size:13px;text-align:center;vertical-align:middle;">R</span>
            <span style="vertical-align:middle;padding-left:8px;">${escapeHtml(APP_NAME)}</span>
          </td>
        </tr>
        <tr>
          <td style="background:${CARD};border:1px solid ${HAIRLINE};border-radius:14px;padding:32px 28px;font-family:${FONT};color:${INK};">
            <h1 style="margin:0 0 12px;font-size:22px;line-height:1.3;font-weight:600;letter-spacing:-0.01em;">Sign in to ${escapeHtml(APP_NAME)}</h1>
            <p style="margin:0 0 24px;font-size:15px;line-height:1.55;color:${SUBTLE};">Use this button to sign in as <strong style="color:${INK};font-weight:600;">${escapeHtml(email)}</strong>. It works once and expires in 15 minutes.</p>
            <table role="presentation" cellpadding="0" cellspacing="0" border="0">
              <tr>
                <td style="border-radius:10px;background:${BRAND};">
                  <a href="${safeLink}" style="display:inline-block;padding:12px 22px;font-family:${FONT};font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:10px;">Sign in</a>
                </td>
              </tr>
            </table>
            <p style="margin:28px 0 6px;font-size:13px;line-height:1.5;color:${SUBTLE};">Button not working? Paste this link into your browser:</p>
            <p style="margin:0;font-size:12px;line-height:1.5;word-break:break-all;"><a href="${safeLink}" style="color:${BRAND};text-decoration:none;">${safeLink}</a></p>
          </td>
        </tr>
        <tr>
          <td style="padding:20px 4px 0;font-family:${FONT};font-size:12px;line-height:1.5;color:${SUBTLE};">
            If you did not ask for this, ignore this email. Nobody can sign in without the link.<br>
            ${escapeHtml(APP_NAME)} · <a href="${escapeHtml(origin)}" style="color:${SUBTLE};">${escapeHtml(host)}</a>
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;
  return { subject, text, html };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
