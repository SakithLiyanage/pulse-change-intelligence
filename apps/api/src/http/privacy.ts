/**
 * The privacy policy at /privacy. Plain HTML from the server, so it can be read without JavaScript, by app store
 * reviewers included. It describes what this code does: change it together with the code.
 */
import type { AppConfig } from '../config.js';
import { ACTIVITY_LOG_DAYS, KEEP_DAYS } from '../pipeline/housekeeping.js';

export const PRIVACY_UPDATED = '2 January 2027';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function privacyPage(c: Pick<AppConfig, 'OPERATOR_NAME' | 'CONTACT_EMAIL' | 'AI_BASE_URL' | 'AI_MODEL' | 'WEB_ORIGIN'>): string {
  const host = esc(new URL(c.WEB_ORIGIN).host);
  const operator = c.OPERATOR_NAME ? esc(c.OPERATOR_NAME) : 'the person or organisation that runs this server';
  const contact = c.CONTACT_EMAIL ? `write to <a href="mailto:${esc(c.CONTACT_EMAIL)}">${esc(c.CONTACT_EMAIL)}</a>` : 'contact the person who gave you access to this server';
  const ai = c.AI_BASE_URL && c.AI_MODEL
    ? `<li><strong>An AI service</strong> at ${esc(new URL(c.AI_BASE_URL).host)}, which helps to compare, explain and summarize changes. It receives text from the watched page (up to about 8,000 characters), the name of the monitor and the instructions you wrote for it. It does not receive your name, email address or password.</li>`
    : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Privacy policy | PULSE</title><link rel="icon" href="/icon.svg">
<style>:root{color-scheme:light dark;--bg:#f5f6f9;--ink:#171b27;--muted:#596277;--link:#4e3dc4}@media(prefers-color-scheme:dark){:root{--bg:#0a0d13;--ink:#eceef4;--muted:#9ba4b7;--link:#b9b0ff}}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.65 system-ui,"Segoe UI",sans-serif}main{max-width:680px;margin:auto;padding:48px 20px 80px}h1{font-size:32px;line-height:1.2;margin:24px 0 4px}h2{font-size:19px;margin:34px 0 6px}li{margin:6px 0}a{color:var(--link)}.muted{color:var(--muted)}</style></head>
<body><main>
<a href="/">PULSE</a>
<h1>Privacy policy</h1>
<p class="muted">Last updated ${PRIVACY_UPDATED}</p>
<p>PULSE watches web pages you choose and tells you when they change. This policy covers the PULSE website at ${host} and the PULSE browser extension connected to it. Both are run by ${operator}.</p>

<h2>What the browser extension handles</h2>
<ul>
<li>It reads a page only after you open the extension or press its shortcut on that page. It does not record your browsing history.</li>
<li>When you create a monitor, it sends this server the address of the page, the name and options you choose and, if you picked one part of the page, that part's text, the heading above it and its position on the page.</li>
<li>It does not send cookies, passwords or anything typed into forms. Form fields cannot be picked.</li>
<li>It keeps your connection key, your email address and the address of this server in your browser until you disconnect or remove it.</li>
<li>About once a minute it asks this server whether there are new alerts.</li>
</ul>

<h2>What this server stores</h2>
<ul>
<li><strong>Your account:</strong> name, email address and a one-way hash of your password.</li>
<li><strong>Your monitors:</strong> what you chose to watch, copies of those pages as the server read them, the changes found, and your reviews, collections, alerts and settings.</li>
<li><strong>Integrations you add:</strong> the addresses alerts are sent to.</li>
<li><strong>Security records:</strong> the time, IP address and browser type of sign-ins, and the time and IP address of other important account actions.</li>
</ul>
<p>The server reads watched pages by itself, without your cookies or accounts. Avoid watching addresses that contain private links or tokens.</p>

<h2>How it is used</h2>
<p>Only to run PULSE for you: to check pages, explain changes, send the alerts you asked for and keep accounts safe. Your data is not sold, not used for advertising or credit decisions, and not used to build a profile of you. People do not read it, unless you ask for help with it, it is needed to investigate abuse or a security problem, or the law requires it.</p>
<p>The use of information received from Google APIs will adhere to the <a href="https://developer.chrome.com/docs/webstore/program-policies/user-data-faq">Chrome Web Store User Data Policy</a>, including the Limited Use requirements.</p>

<h2>Who else receives data</h2>
<ul>
<li><strong>The websites you watch</strong> see a visit from this server, not from you.</li>
<li><strong>Services you connect,</strong> such as Slack, Discord or your own webhook, receive the alerts you send them.</li>
<li><strong>Hosting and email providers</strong> process data to run this server and deliver its email.</li>
${ai}</ul>

<h2>Cookies</h2>
<p>One cookie keeps you signed in. Your browser also remembers whether you chose the light or dark theme. There is no tracking or analytics.</p>

<h2>How long it is kept</h2>
<ul>
<li>Your account and its history are kept until you delete the account.</li>
<li>A deleted monitor, its page copies and its changes are erased about ${KEEP_DAYS} days after you delete it. Page copies that no change refers to are erased after about ${KEEP_DAYS} days.</li>
<li>Security records are erased after about ${ACTIVITY_LOG_DAYS} days.</li>
<li>Deleting your account erases its data from the running system at once, and removes the IP addresses from its security records. Backups may hold a copy until they are replaced.</li>
</ul>

<h2>Your choices</h2>
<p>In PULSE, under Settings, you can download your data or delete your account. Under Developers you can revoke the extension's key. To ask a question, or to see, correct or erase your data, ${contact}.</p>

<h2>Security</h2>
<p>Outside local testing, PULSE is used over an encrypted connection. Passwords, sign-in sessions and connection keys are stored on the server only as hashes.</p>

<h2>Changes to this policy</h2>
<p>A new version is published on this page with a new date.</p>
</main></body></html>`;
}
