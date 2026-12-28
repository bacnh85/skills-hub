## Agent skills

### Issue tracker

Issues and specs are tracked as local markdown files under `.scratch/<feature>/`. See `docs/agents/issue-tracker.md`.

### Triage labels

Uses the five default triage role labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout (`GLOSSARY.md` and `docs/adr/` at the repo root). See `docs/agents/domain.md`.

### Coding standards

Review and design conventions live in `CODING_STANDARDS.md`.

### Deployment

Pushing `main` builds `ghcr.io/bacnh85/skills-hub:latest` (`.github/workflows/docker.yml`). Prod deploys on `cloud` (`172.30.55.26:8790`) via `/Volumes/Dev/homelab/homelab-playbook/playbooks/services/__all/skills-hub/playbook.yml`.
