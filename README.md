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

### Provider Read-Only Tokens (GitLab & Bitbucket)

Unlike GitHub Actions (where the built-in `GITHUB_TOKEN` already grants `pull-requests: read` and `checks: read`), GitLab's default `CI_JOB_TOKEN` returns `401/403` on MR approvals, commit-compare, and pipeline-job APIs, and Bitbucket Pipelines does not inject a read API token automatically.

* **GitLab:** Set `GITLAB_READ_TOKEN` (Project or Personal Access Token with `read_api` scope).
* **Bitbucket:** Set `BITBUCKET_READ_TOKEN` (read-only Repository Access Token with repository and pull-request read access).
* **Without a read token:** `PING` works normally and `DEPLOY` will not crash your pipeline, but Seldra degrades to single-commit metadata only—it cannot read MR/PR approvals, pipeline test results (unless `--ci-tests-passed true` is passed), `--release-range auto` batch ranges, or direct-push bypasses (`R8`).
* **Zero Seldra egress:** The read token stays 100% inside your CI runner and is never sent to Seldra or Jira.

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
