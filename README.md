# Seldra Receipt (`@seldra-app/seldra-receipt`)

Source-available (`FSL-1.1-ALv2`) GitHub Action and CI/CD CLI for **Seldra: Change Evidence for Jira Cloud**.

Runs 100% inside your own CI runner with **zero runtime dependencies** (Node 20+ built-in `fetch` and `node:crypto`). Seldra keeps zero external egress from Jira (**Runs on Atlassian**).

## Supported Production Topologies

1. **Auto-deploy on merge to `main`** (single commit / PR inside your deploy job)
2. **Batch / Tag / Weekly releases** (`release-range: auto` walks `prevTag...HEAD` and attributes each ticket's originating PR)
3. **Promotion branches (`staging` -> `prod` / GitFlow)** (`release-range: auto` walks `before...after` and attributes feature PR approvals & bypasses)
4. **Vercel, Render, Heroku, Netlify** (`on: deployment_status:` — ignores preview/staging environments automatically)
5. **Monorepos & GitLab / Bitbucket / ArgoCD / Jenkins** (`project-keys`, `paths`, and `npx -y @seldra-app/seldra-receipt@1`)

## Quick Start (GitHub Actions)

```yaml
- name: Send Seldra deploy receipt
  if: success()
  continue-on-error: true
  uses: seldra-app/seldra-receipt@v1
  with:
    webhook-url: ${{ secrets.SELDRA_WEBHOOK_URL }}
    hmac-secret: ${{ secrets.SELDRA_HMAC_SECRET }}
    event-type: DEPLOY
    environment: production
    ci-tests-passed: true
```

## Quick Start (GitLab / Bitbucket / ArgoCD CLI)

```bash
npx -y @seldra-app/seldra-receipt@1 \
  --provider gitlab \
  --event-type DEPLOY \
  --environment production \
  --release-range auto
```

### How Seldra Links Deploys to Jira Tickets

You do **not** have to rely only on PR titles or commit headers. Seldra automatically extracts every unique **uppercase** Jira issue key (e.g. `PAY-42`, not `pay-42`) from all 5 sources:

1. **PR / MR title** (e.g. `PAY-42: Increase webhook timeout`)
2. **Branch name** (e.g. `feat/PAY-42-webhook-timeout`)
3. **PR / MR description / body** (e.g. `Closes PAY-42`)
4. **Any commit message** in the PR or release range (subject or body)
5. **Explicit override** via `issue-key: PAY-42` (GitHub Action) or `--issue-key PAY-42` (CLI)

False positives like `SHA-256`, `UTF-8`, and `ISO-27001` are ignored automatically.

### Read-Only Token (GitLab & Bitbucket)

GitHub gives Seldra read access automatically via its built-in `GITHUB_TOKEN`, while GitLab and Bitbucket restrict their default pipeline tokens. Your token **never leaves your CI runner**—it is never sent to Seldra or Jira.

* **GitLab:** Add `GITLAB_READ_TOKEN` with `read_api` scope. **Important:** If creating a **Project Access Token**, change the Role from GitLab's default **Guest** to **Reporter** (Guest returns HTTP `403` on private repos). In **Settings → CI/CD → Variables**, keep **Type = Variable** and check **Masked** (uncheck **Protect variable** if deploying from non-protected branches).
* **Bitbucket:** Add `BITBUCKET_READ_TOKEN` (read-only Repositories: Read & Pull requests: Read).
* **If skipped:** `PING` works and deploys never fail, but Seldra only reads the latest commit (no MR/PR approvals, CI results, bypasses, or batch ranges).

## Zero-Ledger Connection Test (`PING`)

```bash
npx -y @seldra-app/seldra-receipt@1 --event-type PING --environment production
```

## Development

```bash
npm install
npm run check   # typecheck + vitest + esbuild dist/action.cjs & dist/cli.cjs
```

## License

Licensed under the Functional Source License, Version 1.1, ALv2 Future License (`FSL-1.1-ALv2`). See [LICENSE](./LICENSE) for full terms.
