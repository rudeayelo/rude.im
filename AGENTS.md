# Project Notes

This is Rude Ayelo's personal experiment hub. Keep the homepage small,
visual, and durable; experiments may use any technology that can be linked
from the site.

## Commands

- `npm run dev` starts local development.
- `npm run build` verifies the static build.
- `npm run preview` serves the built output.

## Deployment

- Cloudflare Workers with static assets, configured in `wrangler.jsonc`.
  Pushes to `main` deploy through `.github/workflows/ci.yml`; pull requests
  only build. See `README.md` for secrets, headers and the www redirect.
- `npm run build && npx wrangler dev` serves the production setup locally.
- Never run `wrangler deploy` by hand without `--dry-run`.

## Experiments

- The homepage is the only standardized layer.
- Experiment entries live in `src/data/experiments.ts`.
- Required metadata: `title`, `description`, `href`, `status`, `tags`,
  `size`, and `media`.
- Optional metadata: `source`.
- Experiments can be plain folders under `public/experiments/`, Astro pages,
  or generated framework builds, as long as `href` works in production.
- `title` and `tags` are metadata for future indexing.

## Commits

Use small, frequent conventional commits, for example:

- `chore: scaffold astro site`
- `docs: add project guidance`
- `feat: add experiment grid`
- `fix: improve theme toggle contrast`

## Standing rules from the maintainer

- When the maintainer states a standing rule ("always", "never"), add it to this section in the same change that applies it.
- READMEs describe the stable shape of the project: what each module is, how to set it up, build, test and run it, and its key constraints. Delivery status, test counts, deployment logs and acceptance notes go to release notes, delivery docs or the issue, never to a README. When content leaves a README, current behavior moves to the spec or ADR that defines it; only delivery-specific history may go to a history file, marked as historical at the top.
