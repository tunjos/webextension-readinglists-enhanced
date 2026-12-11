# Browser store uploads

Use this tool to upload and validate tagged updates to the existing Chrome Web Store, Firefox Add-ons, and Microsoft Edge Add-ons listings. The upload workflow does not submit packages for review. Firefox has a separate, manual submission workflow.

## Build and upload locally

Install Node.js 22, Git, Bash, Perl with JSON::PP, tar, zip, unzip, and `web-ext@10.6.0`. Fetch the trusted release branch and tags before building. This example uses an existing tag; choose the tag for the release you actually intend to upload.

```sh
git fetch origin master --tags
mkdir -p dist
node scripts/store-release.mjs build 1.4.0 ./dist/store-packages-1.4.0
```

Run these commands from the repository root. Create the parent `dist/` folder if needed, but leave `./dist/store-packages-1.4.0` for the build command to create. The build takes source from the tag, checks that the tag points to a commit on `origin/master`, compares the two version fields, runs the tagged tests, and verifies each ZIP. Firefox lint errors stop the build. Review any lint warnings before uploading. The build step does not contact a store or need store credentials.

To upload to Firefox or Edge, load the settings below into the process environment using a password manager or OS secret store. Do not put secret values in the command, shell history, project files, or output directory.

```sh
node scripts/store-release.mjs upload 1.4.0 ./dist/store-packages-1.4.0 firefox
```

Select `chrome`, `firefox`, `edge`, or `all`. To retry one store, use that store's name and the same verified output directory. The tool checks the ZIP hash against the receipt before sending it. Avoid local uploads while Actions is uploading to the same store.

## GitHub Actions

The workflow runs from `master` and builds the version you select by tag. Protect `master` because it contains the workflow that can access store credentials. Protect release tags so the same version always points to the same commit.

### 1. Protect master

1. Open the GitHub repository and go to **Settings > Rules > Rulesets**. Click **New ruleset > New branch ruleset**.
2. Name it `Protect master`, set enforcement to **Active**, and leave the bypass list empty.
3. Under **Target branches**, click **Add target** and use the include-by-pattern option with `master`.
4. Enable **Block force pushes** and **Restrict deletions**, then click **Create**. Leave **Require a pull request before merging** off to keep the current workflow of fast-forwarding `master` from `staging` locally and pushing normally.

These rules still allow normal pushes from people with write access. Keep that access limited to trusted maintainers. If you already use classic branch protection for `master`, you can keep it instead: leave **Allow force pushes** and **Allow deletions** off, and enable **Do not allow bypassing the above settings**. [GitHub's branch protection guide](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)

### 2. Protect release tags

1. Go to **Settings > Rules > Rulesets > New ruleset > New tag ruleset**.
2. Name it `Protect release tags`, set enforcement to **Active**, and leave the bypass list empty.
3. Under **Target tags**, add an include pattern of `[0-9]*.[0-9]*.[0-9]*` to cover version tags such as `1.4.0`. Select all tags instead if you want the same protection for every tag.
4. Enable **Restrict updates** and **Restrict deletions**, then click **Create**. Leave **Restrict creations** off if only trusted maintainers have write access and should be able to push new tags normally. **Block force pushes** can stay enabled, but it does not replace the deletion rule.

This allows you to create `1.4.1` while preventing GitHub from accepting a replacement or deletion of an existing covered tag. If you later need to restrict who can create tags, use a separate creation rule so its bypass cannot also bypass the update and deletion rules. [GitHub's ruleset setup guide](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/creating-rulesets-for-a-repository)

### 3. Set up the store environments

1. In the repository, open **Settings > Environments > New environment**. Create `store-chrome`, `store-firefox`, and `store-edge` one at a time.
2. Open each environment. Under **Deployment branches and tags**, select **Selected branches and tags** and add a deployment rule. Choose **Branch** as the ref type, enter `master`, and save the rule. Do not add a tag rule here: the workflow runs on `master` and takes the release tag as a separate input.
3. In each store environment, uncheck **Allow administrators to bypass configured protection rules** and save. Leave **Required reviewers** off so the maintainer can still start the workflow without a second reviewer.
4. Under **Environment variables**, use **Add variable** for the IDs and other non-secret settings. Under **Environment secrets**, use **Add secret** for the Firefox and Edge credentials. Use the exact names in [Store settings](#store-settings). Do not add these credentials as repository-wide secrets.
5. For Chrome, follow [Chrome service account](#chrome-service-account) to configure Workload Identity Federation. The `store-chrome` environment needs variables, but does not need a client secret, refresh token, or JSON key.

See [GitHub's environment setup guide](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments) for the environment controls.

### 4. Run a dry run, then upload

1. Merge the workflow into `master` and push that branch to GitHub. The workflow must be present on the default branch for manual dispatch. [GitHub's manual workflow guide](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow)
2. Open **Actions > Upload browser store packages > Run workflow**. Select `master` in the branch picker, enter a pushed release tag such as `1.4.0`, select `all`, and leave **dry_run** enabled. The tagged commit must be on `master` and its version must match the tag.
3. Open the completed run and download the `store-packages-<version>` artifact, such as `store-packages-1.4.1.zip`. Inspect the three ZIPs and `release.json` inside. The browser ZIPs keep the names generated by `zip-extension.sh`, such as `Wikipedia-Reading-Lists-Enhanced_chrome_1.4.1.zip`. A dry run checks the build without contacting the stores, so it does not verify credentials.
4. For a live upload, run the workflow again with the tag you intend to release and turn **dry_run** off. Select one store for the first live test. Check its job result for the package hash and operation ID, if available. If you need to retry, check the store first and rerun only the affected store. Submit Chrome and Edge updates from their dashboards. For Firefox, use the separate workflow below or the AMO dashboard.

### Submit a reviewed Firefox upload

#### Find the Firefox upload ID

1. In GitHub, open **Actions > Upload browser store packages** and choose the successful Firefox upload run whose ZIP and version you reviewed.
2. Open **Upload (firefox)** and expand the step that runs `node scripts/store-release.mjs upload`.
3. In the job log, find the JSON result with `"store":"firefox"`, `"status":"validated"`, and the version you intend to submit. Copy the value of `uploadId` without quotes. If an older log only has `operation`, use that instead. Do not use the GitHub run ID or `AMO_ADDON`.

#### Run the submission workflow

1. Go to **Actions > Submit Firefox version > Run workflow**. Select `master`, enter the same release tag in `tag`, and paste the Mozilla upload ID into `upload_id`. Enable **I reviewed the package and want to submit it to Mozilla** only when you are ready to submit.
2. Check the submission result. The workflow uses the existing ZIP on Mozilla's servers and does not upload it again. A successful result gives you a `versionId`. Check **Manage Versions** in AMO for signing, review, and publication status.

This creates a listed version and sends it to Mozilla. It does not save a draft for later approval or force immediate publication. The workflow checks the upload against the configured add-on and refuses an already submitted upload, an invalid upload, or a version that does not match the tag. If the result is uncertain, check AMO before retrying. If Mozilla requires source or extra submission information, use the dashboard flow with the same reviewed ZIP instead. [Mozilla's version submission API](https://mozilla.github.io/addons-server/topics/api/addons.html#version-create)

For local submission, fetch the trusted refs, load the same AMO credentials as for a local upload, and run the following only after reviewing the package:

```sh
node scripts/store-release.mjs submit-firefox 1.4.1 YOUR_UPLOAD_ID
```

## Store settings

| Environment | Variables | Secrets | Setup |
| --- | --- | --- | --- |
| `store-chrome` | `CHROME_PUBLISHER_ID`, `CHROME_ITEM_ID`, `CHROME_WORKLOAD_IDENTITY_PROVIDER`, `CHROME_SERVICE_ACCOUNT` | None | [Find the publisher and item IDs](https://developer.chrome.com/docs/webstore/using-api#obtain-your-publisher-id), then follow the [keyless Chrome service account setup](#chrome-service-account). GitHub Actions exchanges its OIDC token for a short-lived access token. |
| `store-firefox` | `AMO_ADDON` (numeric ID or slug) | `AMO_API_KEY`, `AMO_API_SECRET` | Generate AMO credentials as an author of the existing add-on. The tool creates a fresh short-lived JWT for each request. [AMO authentication](https://mozilla.github.io/addons-server/topics/api/auth.html) |
| `store-edge` | `EDGE_PRODUCT_ID` (Partner Center product GUID) | `EDGE_CLIENT_ID`, `EDGE_API_KEY` | Generate v1.1 API credentials in Partner Center and track key expiry. The product GUID is distinct from the public Edge extension ID. [Edge API setup](https://learn.microsoft.com/en-us/microsoft-edge/extensions/update/api/using-addons-api) |

## Chrome service account

1. Enable the **Chrome Web Store API** in Google Cloud and create a dedicated service account. Do not create a JSON key.
2. In the **Chrome Web Store Developer Dashboard**, select the publisher that owns the extension and open **Settings**. Add the full service account email in the service account section and save. Google allows one linked service account per publisher.

Link the account in the Web Store dashboard before trying a live upload. The Google Cloud IAM grant lets GitHub mint a token, but it does not grant access to the publisher's listings. [Chrome service account setup](https://developer.chrome.com/docs/webstore/service-accounts)

### GitHub Actions

#### 1. Create the pool and GitHub provider in Google Cloud Console

1. Select your Chrome publishing project in the Google Cloud Console. Go to **APIs & Services > Library** and enable **IAM Service Account Credentials API**. Also enable IAM, Security Token Service, and Cloud Resource Manager if they are not already enabled.
2. Open [Workload Identity Federation](https://console.cloud.google.com/iam-admin/workload-identity-pools) and click **Create pool**. Enter `GitHub Chrome Store Uploads` as the name and confirm the pool ID is `github-chrome-store-uploads`. Click **Continue**. If you already have a pool for this purpose, open it and add a provider instead.
3. Select **OpenID Connect (OIDC)**. Use `github` as the provider name and ID. Enter `https://token.actions.githubusercontent.com` as the **Issuer URL**, leave the audience at its default, and click **Continue**.
4. Under **Configure provider attributes**, enter the following mappings exactly as written. Do not replace `repository_id` in either column.

| Google attribute | OIDC expression |
| --- | --- |
| `google.subject` | `assertion.sub` |
| `attribute.repository_id` | `assertion.repository_id` |
| `attribute.ref` | `assertion.ref` |
| `attribute.event_name` | `assertion.event_name` |
| `attribute.environment` | `assertion.environment` |
| `attribute.workflow_ref` | `assertion.workflow_ref` |

5. Under **Attribute conditions**, paste the expression below and click **Save**. Replace only `REPOSITORY_ID` with the numeric `id` from the [GitHub repository API](https://api.github.com/repos/tunjos/webextension-readinglists-enhanced). Keep the surrounding single quotes. You can also find the ID with `gh api repos/tunjos/webextension-readinglists-enhanced --jq .id`.

```text
assertion.repository_id == 'REPOSITORY_ID' &&
assertion.ref == 'refs/heads/master' &&
assertion.event_name == 'workflow_dispatch' &&
assertion.environment == 'store-chrome' &&
assertion.workflow_ref == 'tunjos/webextension-readinglists-enhanced/.github/workflows/store-upload.yml@refs/heads/master'
```

The condition limits trust to manual runs of this repository's upload workflow on `master` in `store-chrome`. GitHub uses the same issuer for all repositories, so do not leave the condition blank. See [Google's provider setup guide](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-other-providers).

#### 2. Grant Workload Identity User on the Chrome service account

Creating the provider does not grant GitHub permission to impersonate the service account. If the pool and the linked Chrome service account are in the same project:

1. In **Workload Identity Federation**, open `github-chrome-store-uploads` and click **Grant access**.
2. Choose the service account impersonation option and select the service account linked in the Chrome Web Store Developer Dashboard.
3. Choose **Only identities matching the filter**. Set **Attribute name** to `repository_id` and **Attribute value** to the numeric repository ID, without quotes.
4. Click **Save**. This grants **Workload Identity User** (`roles/iam.workloadIdentityUser`) on that service account. Do not grant the role at the project level or allow all identities in the pool.

If the service account is in a different project, open [Service Accounts](https://console.cloud.google.com/iam-admin/serviceaccounts) in that project. Select the account, open **Manage access**, and click **Add principal**. Paste this identifier in **New principals**, select **Workload Identity User**, and save:

```text
principalSet://iam.googleapis.com/projects/PROJECT_NUMBER/locations/global/workloadIdentityPools/github-chrome-store-uploads/attribute.repository_id/REPOSITORY_ID
```

Use the numeric **project number of the pool**, not its project ID or the service account's project number. Replace `REPOSITORY_ID` with the same numeric GitHub ID used in the provider condition. If you used a different pool ID, replace `github-chrome-store-uploads` too. See [Google's service account impersonation instructions](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines#service-account-impersonation).

#### 3. Add the provider and service account to GitHub

In **Settings > Environments > store-chrome**, add these as environment variables:

| Variable | Value |
| --- | --- |
| `CHROME_WORKLOAD_IDENTITY_PROVIDER` | `projects/PROJECT_NUMBER/locations/global/workloadIdentityPools/github-chrome-store-uploads/providers/github`, using the pool project's number and your actual pool and provider IDs |
| `CHROME_SERVICE_ACCOUNT` | The email of the linked Chrome service account |

Only the Chrome upload job requests an OIDC token. It requests the `chromewebstore` scope and does not write a credentials file. See [Google's federation setup](https://github.com/google-github-actions/auth#indirect-wif) and [GitHub's OIDC claims](https://docs.github.com/en/actions/reference/security/oidc#custom-claims-provided-by-github).

### Authenticate Chrome uploads with `gcloud`

Install the Google Cloud CLI. Grant your Google user `roles/iam.serviceAccountTokenCreator` on the dedicated service account and sign in with `gcloud auth login`. Set `CHROME_PUBLISHER_ID`, `CHROME_ITEM_ID`, and `CHROME_SERVICE_ACCOUNT` in your environment. Mint a token immediately before uploading:

```sh
(
  set +x
  CHROME_ACCESS_TOKEN="$(gcloud auth print-access-token \
    --impersonate-service-account="$CHROME_SERVICE_ACCOUNT" \
    --scopes=https://www.googleapis.com/auth/chromewebstore)" || exit
  export CHROME_ACCESS_TOKEN
  node scripts/store-release.mjs upload 1.4.0 ./dist/store-packages-1.4.0 chrome
)
```

The subshell keeps the token out of your parent shell. If you set up the old user OAuth flow, remove its GitHub secrets and revoke the old refresh token if nothing else uses it.

## Review and retry

- **Chrome HTTP 403 before upload:** If the Google authentication step succeeded, check that the Chrome Web Store API is enabled in the service account's Google Cloud project. In the Chrome Web Store dashboard, confirm the linked service account email and the publisher and item IDs are for the same publisher. A minted access token does not itself grant access to the listing.
- **Firefox HTTP 401 on package upload:** In `store-firefox`, check that `AMO_API_KEY` and `AMO_API_SECRET` are a current matching pair from the [AMO API Credentials page](https://addons.mozilla.org/en-US/developers/addon/api/key/). Enter the raw values without quotes or whitespace. Use credentials from an author of the listing. `AMO_ADDON` is only used in the validation request after upload and cannot fix a 401 during package upload.
- **Chrome:** Confirm the uploaded package and version in the developer dashboard, then submit for review there.
- **Firefox:** Validation yields an upload ID but creates no listed version. Use [Submit a reviewed Firefox upload](#submit-a-reviewed-firefox-upload) or submit the exact validated ZIP in AMO. Include source and build instructions if required. [Mozilla source submission guidance](https://extensionworkshop.com/documentation/publish/source-code-submission/)
- **Edge:** Verify the draft package in Partner Center, complete any required listing fields, then submit for certification there.
- **Uncertain status:** Check the store before retrying an upload or submission with an uncertain result. A request may have succeeded even if the tool received no response. The tool never automatically repeats a write request. It does not automate a first publication or listing metadata changes.
