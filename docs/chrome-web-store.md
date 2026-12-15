# Chrome Web Store releases

Stable release tags publish the extension to the Chrome Web Store on their
own: the Release workflow builds a store package (the regular build without
the manifest `key`, which pins the unpacked extension's ID) and the
**Chrome Web Store** workflow uploads it and submits it for review through
the Chrome Web Store API v2. Google reviews it (usually a few days for this
extension's permissions) and publishes it to users when approved.

The listing is **public**: it shows up in store search, and the installer, the
READMEs and the MCP server's "no extension connected" error link straight to
it,
https://chromewebstore.google.com/detail/chromanche/bgpheimgaccicccalceommkncnhagmmd
(item `bgpheimgaccicccalceommkncnhagmmd`). It went from unlisted to public
with v0.16.1.

```
git tag v0.16.0 → Release: E2E gate → GitHub release (+ …-chrome-web-store.zip)
                                    → Chrome Web Store: upload + submit for review
```

Prerelease tags (`v0.16.0-rc.1`) stop at the GitHub release.

## How a release reaches the store

1. Bump the version as usual (`packages/extension/manifest.json` and the
   packages) and push a `vX.Y.Z` tag. The store only accepts versions higher
   than the last one it has.
2. The `chrome-web-store` job reads the item's status first:
   - the version is already submitted or published → nothing to do (re-running
     a release is harmless);
   - another version is still waiting for review → it uploads nothing and
     ends with a warning ("wasn't submitted: … still reviewing an earlier
     version"); the release itself is fine. Re-run the job once that review
     is over (or cancel the review in the dashboard first);
   - the store has a newer version, or took the item down → it fails and says so;
   - otherwise it uploads the package and submits it for review.

   The status API doesn't report every pending review (a submission made in
   the dashboard never shows up), so a review in progress can also surface
   at upload time, with the same warning.
3. Watch the review in the [developer dashboard](https://chrome.google.com/webstore/devconsole).
   A rejection email names the policy; fix it, bump the version, tag again.

An approved version goes live right away. To choose the moment yourself, set
the repository variable `CWS_PUBLISH_TYPE` to `STAGED_PUBLISH`: approved
versions then wait in the dashboard until you publish them there.

### Checking or re-running by hand

Actions → **Chrome Web Store** → Run workflow → *Use workflow from:* the
release tag (the `chrome-web-store` environment only deploys `v*` tags).
"dry-run" (on by default) only checks access and prints what the store has
and what would be uploaded.

Locally, with the gcloud account that owns the Google Cloud project (being
project owner isn't enough to mint the service account's tokens; grant
yourself that once with
`gcloud iam service-accounts add-iam-policy-binding "$(gh variable get GCP_SERVICE_ACCOUNT)" --project chromanche-publishing --role roles/iam.serviceAccountTokenCreator --member user:YOU@gmail.com`):

```sh
export CWS_ACCESS_TOKEN=$(gcloud auth print-access-token \
  --impersonate-service-account="$(gh variable get GCP_SERVICE_ACCOUNT)" \
  --scopes=https://www.googleapis.com/auth/chromewebstore)
export CWS_PUBLISHER_ID=$(gh variable get CWS_PUBLISHER_ID) CWS_EXTENSION_ID=$(gh variable get CWS_EXTENSION_ID)
node scripts/chrome-web-store.mjs status
node scripts/chrome-web-store.mjs publish chromanche-extension-vX.Y.Z-chrome-web-store.zip --dry-run
```

`node scripts/chrome-web-store.mjs package packages/extension/dist out.zip`
builds a store package from a local build.

## Authentication: keyless

There is no stored secret. GitHub's OIDC token for the workflow run is
exchanged through Google Cloud **Workload Identity Federation** for a
short-lived access token of a service account, and that service account is
the one the publisher registered for the Chrome Web Store API.

The trust is narrow: the federation provider only accepts tokens for this
repository (by its immutable id), for the `chrome-web-store` environment, on
`refs/tags/v*`; the service account has no Google Cloud roles at all — its
only power is publishing this publisher's items.

Repository variables (Settings → Secrets and variables → Actions →
Variables; none of them is secret):

| Variable | What |
|---|---|
| `CWS_PUBLISHER_ID` | Developer dashboard → Account → publisher ID |
| `CWS_EXTENSION_ID` | The item's ID (32 letters a–p) |
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | `projects/<number>/locations/global/workloadIdentityPools/github/providers/chromanche-release` |
| `GCP_SERVICE_ACCOUNT` | `chrome-web-store@<project>.iam.gserviceaccount.com` |
| `CWS_PUBLISH_TYPE` | optional: `STAGED_PUBLISH` to publish approved versions by hand |

The `chrome-web-store` job is skipped while `CWS_EXTENSION_ID` is unset.

## One-time setup (already done; to recreate)

1. **Store item.** The API can't create items: the first version (0.15.0)
   was uploaded in the developer dashboard ("New item"), with the store
   listing, privacy, distribution (first unlisted, public since v0.16.1) and test-instructions tabs
   filled from `packages/extension/store/listing.md`, and submitted for
   review there. The publisher's contact email must be set and verified
   (publisher settings) before anything can be submitted.
2. **Google Cloud** (any project; ours is dedicated to this):

   ```sh
   P=chromanche-publishing; REPO_ID=$(gh api repos/marcobazzani/Chromanche --jq .id)
   gcloud projects create $P
   gcloud services enable chromewebstore.googleapis.com iamcredentials.googleapis.com sts.googleapis.com iam.googleapis.com --project $P
   gcloud iam service-accounts create chrome-web-store --project $P --display-name "Chromanche Chrome Web Store publisher"
   gcloud iam workload-identity-pools create github --project $P --location global --display-name "GitHub Actions"
   gcloud iam workload-identity-pools providers create-oidc chromanche-release --project $P --location global \
     --workload-identity-pool github --issuer-uri https://token.actions.githubusercontent.com \
     --attribute-mapping "google.subject=assertion.sub,attribute.repository_id=assertion.repository_id,attribute.environment=assertion.environment,attribute.ref=assertion.ref" \
     --attribute-condition "assertion.repository_id == '$REPO_ID' && assertion.environment == 'chrome-web-store' && assertion.ref.startsWith('refs/tags/v')"
   N=$(gcloud projects describe $P --format 'value(projectNumber)')
   gcloud iam service-accounts add-iam-policy-binding chrome-web-store@$P.iam.gserviceaccount.com --project $P \
     --role roles/iam.workloadIdentityUser \
     --member "principalSet://iam.googleapis.com/projects/$N/locations/global/workloadIdentityPools/github/attribute.repository_id/$REPO_ID"
   ```
3. **Developer dashboard → Account → Service account:** add
   `chrome-web-store@<project>.iam.gserviceaccount.com` (one per publisher).
4. **GitHub:** the four variables above, and the `chrome-web-store`
   environment limited to `v*` tags (Settings → Environments).

## Things to know

- **The listing isn't in the package.** The API only uploads packages. The
  store icon (a separate upload from the package's `icons/`), screenshots,
  promo tiles, description, permission justifications and visibility live
  in the dashboard: when `icons/icon-128.png`, `store/*.png` or the texts in
  `store/listing.md` change, update the Store listing and Privacy tabs and
  submit for review. Extensions can't script the dashboard (Chrome blocks
  them on store pages); on a Mac, Chrome's *View → Developer → Allow
  JavaScript from Apple Events* lets `osascript` drive it.
- **Different extension ID.** The store assigns the item its own ID; the
  unpacked build (installer, dev channel) keeps the ID pinned by the
  manifest `key`. Install one or the other in a Chrome profile, not both —
  two copies connect as two profiles, and tools then need a `profile`.
- **Visibility changes** made in the dashboard need one manual publish
  before the API can publish again.
- **Permissions** are reviewed against the justifications in `listing.md`;
  adding one means updating them (and `PRIVACY.md`) in the dashboard before
  the release that needs it.
