# Connecting Meta (Facebook and Instagram ads)

AD Network Social Studio uses the official Meta Marketing API (Graph API v26.0 by default). Meta has to approve your app before it can be used with ad accounts you don't own. Meta charges nothing for the app or the API; you pay only for the ads you run.

## 1. Create the Meta app (about 15 minutes)

1. Go to <https://developers.facebook.com/apps> with the Facebook account that manages your agency's Business Portfolio (Business Manager), and create an app of type **Business**. Link it to your Business Portfolio.
2. Add the products **Facebook Login for Business** and **Marketing API**.
3. In **Facebook Login for Business → Settings**:
   - Valid OAuth Redirect URIs: `https://YOUR-DOMAIN/api/meta/callback`
   - Turn on *Enforce HTTPS* and *Strict mode for redirect URIs*.
   - Optional: create a **Configuration** with the permissions below and the "User access token" type; put its id in `META_CONFIG_ID`. Without it, the app asks for the permission list directly.
4. In **App settings → Basic**:
   - Note the **App ID** and **App secret**.
   - Add a Privacy Policy URL and Terms URL. Your own site's pages are needed for App Review.
   - **Data deletion callback URL:** `https://YOUR-DOMAIN/api/meta/data-deletion`
   - **Deauthorize callback URL** (under Facebook Login for Business → Settings): `https://YOUR-DOMAIN/api/meta/deauthorize`
5. Set on the server, never in the browser:

   ```
   META_APP_ID=…
   META_APP_SECRET=…
   PUBLIC_URL=https://YOUR-DOMAIN
   TOKEN_ENCRYPTION_KEY=$(openssl rand -base64 32)
   ```

   Restart the server. The Integrations page then shows "Meta app configured". `PUBLIC_URL` must be HTTPS and reachable by Meta. Keep `TOKEN_ENCRYPTION_KEY` safe: if it is lost or changed, every business must reconnect.

## 2. Permissions the app asks for

| Permission | Why | Stage |
|---|---|---|
| `ads_read` | Read ad accounts, campaigns, ad sets, ads, budgets and insights (spend, reach, clicks, conversions, ROAS) | 11 (required), 13 (analytics sync) |
| `business_management` | See ad accounts owned through a Business Portfolio | 11 |
| `pages_show_list`, `pages_read_engagement` | List the Facebook Pages ads run from | 11 |
| `instagram_basic` | List the Instagram professional accounts linked to those Pages | 11 |
| `ads_management` | Create campaigns, change budgets, targeting and status, delete — each only after an admin approves that exact change | 12 |
| `pages_manage_posts` | Publish ordinary posts to the Facebook Pages you choose, after approval | Posts |
| `instagram_content_publish` | Publish ordinary posts to the Instagram accounts you choose, after approval | Posts |

**Add all of these to your Meta app** (App Dashboard → Use cases → Permissions, and your Login configuration if you use `META_CONFIG_ID`) before connecting. Facebook shows "Invalid Scopes" and refuses to connect when an app asks for a permission it does not have.

## 3. Access levels, App Review and business verification

- **Development mode / Standard access.** The app works straight away for people with a role on the app (admins, developers, testers) and for ad accounts they manage. Use this to test with your own ad account.
- **Advanced access** is needed to use the permissions with other people's accounts, which means your clients. To get it you need:
  1. **Business verification** of your agency's Business Portfolio (company documents; Meta usually takes a few days).
  2. **App Review** for each permission above. You submit a screencast of the connect flow and of where the data is shown, and explain the use. The consent page this app shows lists exactly what is read and why, which helps.
  3. For the Marketing API, the **Ads Management Standard Access** feature. Meta grants it after enough successful API calls from your app with no errors, or on request.
- Until then, connecting a client's ad account fails at Meta's consent screen, and the app will not show the client as connected.

Meta changes these programmes from time to time. Check the current requirements in the App Dashboard → **App Review** and **Use cases**.

## 4. How connections work here

- **One connection per business.** A business is connected by whoever controls its ad accounts:
  - **Staff:** an admin clicks *Connect with Facebook* on the Meta Ads Manager page.
  - **Client:** the admin sends the client a single-use **invite link**, valid for 7 days. The client signs in to Facebook and chooses what to share; they need no AD Network Social Studio account.
- **Isolation.** A connection is only ever used for the business it was made for. Connecting Easy Buy gives no access to any other business, even when the same Facebook person controls several.
- **Verification.** The app stores the connection only after Meta confirms it:
  - `debug_token` must report the token as valid for this app;
  - `ads_read` must be granted;
  - `/me` must answer.
- **Tokens:**
  - Long-lived user tokens (about 60 days) are kept encrypted with AES-256-GCM.
  - Every call carries `appsecret_proof`.
  - Tokens never reach the browser.
  - When Meta rejects a token, the connection turns to "Expired — reconnect".
- **Choosing accounts.** After connecting, tick which of the shared ad accounts, Pages and Instagram accounts this business uses. Only ticked accounts are read.
- **Disconnecting:**
  - Revokes the app's access at Meta (`DELETE /{user}/permissions`) and deletes the token and the account list.
  - If someone removes the app in their Facebook settings, Meta calls the deauthorize URL and the token is deleted.
  - A data-deletion request deletes everything stored for that Facebook user and returns a status link.

Long-lived user tokens expire. For agencies running many clients, a **System User** token from the client's own Business Portfolio does not expire. This app does not support it yet. Reconnecting every ~60 days is the current approach, and the page shows the expiry date.

## 5. Publishing and changes (Stage 12)

- **Reconnect once.** Connections made before Stage 12 were read-only. Reconnect (or send the client a new invite) and allow managing ads; until then the Meta page says "Read-only" and publishing is blocked.
- **Approvals.** Nothing is written to Meta from a button press. A request stores the exact Graph API calls and their SHA-256 fingerprint; a workspace admin or owner (`campaigns:approve`) approves that fingerprint; the worker sends exactly those calls once. Live changes (budget, status, targeting, delete) also re-read the object first and stop if Meta no longer shows what was approved.
- **What publishing creates** (Graph API, in this order): ad images (`/act_{id}/adimages`) and videos (`/act_{id}/advideos`, waits for processing), the campaign **paused** with a campaign daily budget, the ad set (exact audience: `advantage_audience` off), creatives (`object_story_spec` with the Page and optional Instagram account), and the ads. The campaign is switched on only at the end, and only when the request said so; a failure part-way leaves a paused campaign that spends nothing.
- **Objectives:** awareness (reach), traffic (link clicks), engagement, and website leads or sales (need your pixel / dataset ID). App promotion is not supported.
- **Placements:** Advantage+ (default) or manual Facebook/Instagram feed, Stories and Reels. Messenger Stories is not offered (removed in v26).
- **App Review** for `ads_management` needs a screencast of preparing a campaign, the approval screen and the result in Ads Manager.

## 6. Posting to Facebook and Instagram (no ad spend)

Posting is free: Meta charges nothing for the API and no advertising account is used.

- **Reconnect once.** Connections made before this feature lack the two posting permissions. Reconnect each business, then tick its Page and Instagram account.
- **Instagram account type.** It must be a Business or Creator account linked to a Facebook Page.
- **Public address.** Facebook Pages receive the picture directly, so they also work from a computer at home. Instagram downloads the picture from this server, so `PUBLIC_URL` must be an https address that the internet can reach. The link it gets is encrypted, names one picture and stops working after an hour.
- **How a post goes out.** Calendar → New post stores the picture, caption, account and time and asks for approval, one request per account. An admin approves exactly that. At the chosen time the server sends it once and never retries, so a post cannot appear twice.
- **The server must be running at the scheduled time.** A post that is more than an hour late is not sent; the calendar shows it as failed so you can schedule it again.
- **Instagram limits:** 4:5 to 1.91:1 pictures up to 8 MB, 2,200 characters, 30 hashtags, 20 mentions, and 100 posts per account in 24 hours. Stories, reels, videos and carousels are not supported here yet.
- **Clients' accounts** need Advanced access (App Review) for both posting permissions. Until then posting works for people with a role on your app.
