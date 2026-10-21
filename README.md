# AL Amine Confirmation (flat version: 17 loose files, no folders)

Upload all files to the root of the GitHub repository. Netlify runs `build.cjs`, which creates the `public` and
`netlify/functions` folders and packs the server code into one module.

Netlify: Site configuration > Environment variables > `DATABASE_URL` = Neon connection string, then Deploys > Trigger deploy > Clear cache and deploy site.

Checks: `/api/health` should say `{"ok":true,"users":4}`; `/app` shows the login box.
Logins: owner, confirmer1, confirmer2, confirmer3 (temporary passwords; each must choose a new one at first sign-in).
Keep the repository private (seed-users.json holds password hashes).
