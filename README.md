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

### Read-Only Token (GitLab & Bitbucket)

GitHub gives Seldra read access automatically, while GitLab and Bitbucket restrict their default pipeline tokens. Your token **never leaves your CI runner**—it is never sent to Seldra or Jira.

* **GitLab:** Add `GITLAB_READ_TOKEN` (`read_api` scope).
* **Bitbucket:** Add `BITBUCKET_READ_TOKEN` (read-only repository & PR access).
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
