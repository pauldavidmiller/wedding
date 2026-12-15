import type { Config } from "@netlify/functions";
import nodemailer from "nodemailer";
import allowList from "../../src/data/rsvpAllowList.json";

// POST /api/notify { rsvps, confirmationEmailAddress, otherComments }
//
// Emails an RSVP to us and, if given, a copy to the guest. Because it sends from our own
// Gmail, it is locked down so nobody can use it to send mail of their own:
//  - RSVPs close at the wedding; after that it answers 410 and sends nothing.
//  - Every name must be on the guest list (src/data/rsvpAllowList.json).
//  - Everything the guest typed is length-capped and HTML-escaped.
//  - Netlify rate-limits it per IP (config below).

const RSVPS_CLOSE = new Date("2025-09-01T00:00:00-04:00"); // the day after the wedding
const MAX_PARTY = 12;
const ATTENDING = ["Yes", "No"];
const DINNERS = ["Beef", "Chicken", "Fish", "Vegan", "None"];
const EMAIL = /^[^\s@<>"]{1,64}@[^\s@<>"]{1,190}\.[A-Za-z]{2,24}$/;

type Member = { firstName: string; lastName: string };
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
const GUESTS = new Set((allowList as Member[]).map((m) => norm(`${m.firstName} ${m.lastName}`)));

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const choice = (v: unknown, allowed: string[]) => (typeof v === "string" && allowed.includes(v) ? v : null);

type Rsvp = { name: string; attendingChoice: string | null; dinnerChoice: string | null; dietaryRestrictions: string; attendingRehearsal: string | null };

const reply = (status: number, body: object) => Response.json(body, { status });

export default async (req: Request): Promise<Response> => {
  if (req.method !== "POST") return reply(405, { success: false });
  if (new Date() >= RSVPS_CLOSE) return reply(410, { success: false, error: "RSVPs are closed." });

  const body = (await req.json().catch((): null => null)) as { rsvps?: unknown; confirmationEmailAddress?: unknown; otherComments?: unknown } | null;
  if (!body || !Array.isArray(body.rsvps) || body.rsvps.length === 0 || body.rsvps.length > MAX_PARTY) {
    return reply(400, { success: false });
  }

  const rsvps: Rsvp[] = body.rsvps.map((r: any) => ({
    name: text(r?.name, 100),
    attendingChoice: choice(r?.attendingChoice, ATTENDING),
    dinnerChoice: choice(r?.dinnerChoice, DINNERS),
    dietaryRestrictions: text(r?.dietaryRestrictions, 300),
    attendingRehearsal: choice(r?.attendingRehearsal, ATTENDING),
  }));
  if (rsvps.some((r) => !GUESTS.has(norm(r.name)))) return reply(400, { success: false });

  const confirmTo = text(body.confirmationEmailAddress, 254);
  if (confirmTo && !EMAIL.test(confirmTo)) return reply(400, { success: false });
  const otherComments = text(body.otherComments, 2000);

  const anyInvitedRehearsal = rsvps.some((r) => r.attendingRehearsal != null);
  const anyAttending = rsvps.some((r) => r.dinnerChoice != null && r.attendingChoice === "Yes");
  const anyDietaryRestrictions = rsvps.some((r) => r.dietaryRestrictions !== "");
  const cell = (v: string | null) => `<td>${escapeHtml(v || "--")}</td>`;

  const rows = rsvps
    .map(
      (r) =>
        "<tr>" +
        cell(r.name) +
        (anyInvitedRehearsal ? cell(r.attendingRehearsal) : "") +
        cell(r.attendingChoice) +
        (anyAttending ? cell(r.dinnerChoice) : "") +
        (anyAttending && anyDietaryRestrictions ? cell(r.dietaryRestrictions) : "") +
        "</tr>"
    )
    .join("");

  const html = `<!DOCTYPE html>
<html>
<head>
  <style>
    body { font-family: 'Georgia', serif; background-color: #f8f8f8; padding: 20px; color: #333; }
    .container { max-width: 600px; margin: auto; background: white; padding: 20px; border-radius: 8px; box-shadow: 0 2px 10px rgba(0, 0, 0, 0.1); }
    h2 { text-align: center; color: #A45D5D; }
    table { width: 100%; border-collapse: collapse; margin-top: 20px; }
    th, td { border: 1px solid #ddd; padding: 8px; text-align: left; }
    th { background-color: #A45D5D; color: white; }
    .custom-message { margin-top: 20px; padding: 0 15px; background-color: #f2f2f2; border-radius: 6px; color: #333; white-space: pre-wrap; }
    .custom-message strong { display: block; margin-left: 0; }
    .footer { text-align: center; font-size: 14px; margin-top: 20px; color: #666; }
  </style>
</head>
<body>
  <div class="container">
    <h2>Wedding RSVP Confirmation</h2>
    <p>${anyAttending ? "We’re thrilled to have you celebrating with us!" : "We're sorry you won't be able to join!"} Below are the RSVP details provided:</p>
    <table>
      <thead>
        <tr><th>Name</th>${anyInvitedRehearsal ? "<th>Attending Rehearsal</th>" : ""}<th>Attending Wedding</th>${
          anyAttending ? "<th>Dinner Choice</th>" : ""
        }${anyAttending && anyDietaryRestrictions ? "<th>Dietary Restrictions</th>" : ""}</tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
    <div class="custom-message"><strong>Custom Message:</strong><br>${escapeHtml(otherComments)}</div>
    <div class="footer">With love,<br>Margot &amp; Paul</div>
  </div>
</body>
</html>`;

  const user = Netlify.env.get("EMAIL_USER");
  const pass = Netlify.env.get("EMAIL_PASS");
  if (!user || !pass) {
    console.error("notify: EMAIL_USER / EMAIL_PASS are not set");
    return reply(500, { success: false });
  }
  const transporter = nodemailer.createTransport({ service: "gmail", auth: { user, pass } });
  const subject = "Margot & Paul's Wedding RSVP";

  const sends = [transporter.sendMail({ from: user, to: user, subject, html })];
  if (confirmTo) sends.push(transporter.sendMail({ from: user, to: confirmTo, subject, html }));
  const results = await Promise.allSettled(sends);
  results.filter((r) => r.status === "rejected").forEach((r) => console.error("notify: send failed", (r as PromiseRejectedResult).reason));

  // Nothing from the mail server goes back to the browser.
  return reply(results[0].status === "fulfilled" ? 200 : 500, { success: results[0].status === "fulfilled" });
};

export const config: Config = {
  path: "/api/notify",
  method: "POST",
  rateLimit: { windowLimit: 5, windowSize: 60, aggregateBy: ["ip", "domain"] },
};
