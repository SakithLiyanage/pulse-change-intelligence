# Publishing the extension

The extension needs a PULSE server that other people can reach. Host that first: see [Deployment](DEPLOYMENT.md).

## 1. Prepare the server

1. Set `OPERATOR_NAME` and `CONTACT_EMAIL`, then open `https://YOUR-SERVER/privacy`. Read the policy and check that it is true for
   you, especially who hosts the server and how long you keep backups. It describes the software; it is not legal advice.
2. Create an account for Google's reviewers, such as `reviewer@YOUR-DOMAIN`, with two or three monitors that already have
   a change. Create a connection key for it under **Developers**.

## 2. Build the upload

```bash
PULSE_SERVER_URL=https://YOUR-SERVER npm run package -w @pulse/extension
```

In PowerShell: `$env:PULSE_SERVER_URL = 'https://YOUR-SERVER'; npm run package -w @pulse/extension`

This writes `apps/extension/build/pulse-extension-0.1.0.zip`. The extension can then contact that server only, and users are
not asked for an address. Without `PULSE_SERVER_URL`, users enter the address of their own server instead.

Before uploading, unpack the ZIP, load it at `chrome://extensions` with **Load unpacked**, and create one monitor.

Raise `version` in `apps/extension/static/manifest.json` for every later upload.

## 3. Create the listing

Register at the [developer dashboard](https://chrome.google.com/webstore/devconsole), pay the one-time fee, choose **New item** and upload
the ZIP. Then copy the text below.

### Store listing

**Title and summary** come from the manifest.

**Description**

> Stop refreshing pages to see if something changed.
>
> Click the part of a page you care about: a price, a deadline, a stock status, a paragraph. PULSE reads the page again on
> your schedule and alerts you when its meaning changes, not when an advert or a timestamp does.
>
> • Pick one element, or watch the whole page
> • See what it said before, what it says now and why that may matter
> • Get browser notifications for the changes you find important
> • Pause, edit or delete monitors from the toolbar
>
> You need a free PULSE account. Create one on the PULSE website, then connect the extension with a key from your dashboard.
>
> PULSE reads pages from its server without your cookies, so pages that need a sign-in cannot be watched.

Remove "free" if you charge for accounts.

**Category:** Tools. **Language:** English.

**Images**, in `apps/extension/store/`: `screenshot-1-pick.png` to `screenshot-4-popup.png`, and `promo-440x280.png` as the small
promo tile. The store icon is `icons/128.png` in the ZIP.

### Privacy

**Single purpose**

> Lets the user choose a web page, or one part of it, to be monitored by their PULSE account, and notifies them when it changes.

**Permission justifications**

| Permission | Text |
|---|---|
| `activeTab` | Lets the user pick an element on the page they are viewing, only after they click the toolbar button or press the shortcut. |
| `scripting` | Shows the element picker on that page. The script is part of the package. |
| `storage` | Keeps the user's connection to PULSE: server address, key and email address. |
| `alarms` | Checks for new alerts once a minute. |
| `notifications` | Shows an alert when a monitored page changes. |
| Host permission | Contacts the PULSE server to create monitors and fetch alerts. No other site is accessed through it. |

**Remote code:** No, I am not using remote code.

**Data usage:** tick these, and nothing else:

- **Personally identifiable information:** the email address of the connected account.
- **Authentication information:** the connection key.
- **Web history:** the address of a page the user chooses to monitor.
- **Website content:** the text of the element the user picks.

Then confirm all three statements: data is not sold, not used for anything unrelated to the single purpose, and not used for
credit decisions.

**Privacy policy URL:** `https://YOUR-SERVER/privacy`

### Test instructions

> PULSE needs an account. You can use this one:
> Website: https://YOUR-SERVER/login
> Email: REVIEWER EMAIL, password: REVIEWER PASSWORD
> Connection key: REVIEWER KEY
>
> 1. Click the PULSE toolbar button, paste the connection key and choose Connect.
> 2. Open https://example.com, click the toolbar button and choose "Pick something on this page".
> 3. Click the paragraph, then choose Start monitoring.
> 4. Click the toolbar button again. The new monitor is listed, and "Recent changes" shows earlier changes of this account.
> 5. Choose a change to open its details on the website.

Enter the key and password only in the dashboard. Do not commit them.

### Distribution

Start with **Unlisted**: only people with the link can install it, and it goes through the same review. Switch to **Public** when it
has run well for a while.

## After publishing

- **Keep the policy, these answers and the code in step.** If the extension starts to send something new, update all three.
- **Keep the server running.** Without it, the extension can do nothing.
- **Delete the reviewer's key** only when no review is in progress, and create a new one before each update.
