# [WhoopTag.co](https://whooptag.co)
The website for my drone laser tag PCB project.

## Interest-list signup

The static site's form posts to the `whooptag-signup-api` Worker at
`/signup/resend`. The Worker writes contacts directly to Resend and adds them to
**General**. It has no database bindings, database reads/writes, or fallback to
the old Cloudflare database. `/signup` is also supported by the replacement
Worker so cached copies of the old page use the same Resend flow after deployment.

Existing Resend custom properties are used without creating new ones:

| Property | Value |
| --- | --- |
| `name` | Trimmed full name |
| `testing_interest` | String `"1"` when checked, `"0"` otherwise |
| `buy_interest` | String `"1"` when checked, `"0"` otherwise |
| `note` | Trimmed optional note |
| `created_at` | Server-generated ISO timestamp for new contacts only |

Repeat signups update these form properties and add the contact to General,
while preserving existing signup dates and global/topic unsubscribe settings.
The handler sends no emails.

### Deploy the Worker before publishing index.html

1. Sign into the Cloudflare account that owns
   `whooptag-signup-api.ben-24a.workers.dev` using `npx wrangler login`.
2. Create a dedicated Resend API key named `WhoopTag signup` with **Full access**
   (a sending-only key cannot manage contacts). Store it only as the Worker's
   `RESEND_API_KEY` secret: `npx wrangler secret put RESEND_API_KEY`.
   Enter it at the hidden prompt; do not paste it in chat, HTML, or Git.
3. Run `npx wrangler deploy` from this directory to replace the existing signup
   Worker with `server/signup.mjs`. The config deliberately has no D1 bindings.
   Remove any old database binding if it remains in the dashboard; do not delete
   the database or historical records as part of this migration.
4. Publish the updated static site after the Worker is ready. The new URL prevents
   the updated form from silently reaching the old database handler. Until the
   Worker has been deployed, the updated form will not successfully submit.
5. Submit a signup you control and check its five properties and General membership
   in Resend. Repeat it and confirm that `created_at` stays unchanged.

The exact endpoint and origin configuration are in `index.html` and
`wrangler.jsonc`. This account's General segment ID is already configured.
No Resend credential is sent to the browser.

### Local verification

Use Node.js 20 or newer:

```sh
node --test tests/signup.test.mjs
```

Tests stub the Resend API and never create real contacts or send emails. To run
the Worker locally, put a development key in the ignored `.dev.vars` file and
start `npx wrangler dev`. Override `ALLOWED_ORIGINS` for your local static server
and temporarily point the form at the local Worker's `/signup/resend` route.

Origin checks and a honeypot reduce casual form abuse, but are not authentication
or rate limiting. Retain any existing Cloudflare abuse controls when deploying.
