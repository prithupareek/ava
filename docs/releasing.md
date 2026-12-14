# Releases

How a change becomes a version. Back to the [README](../README.md).

## Numbers

Versions follow [semantic versioning](https://semver.org), read for a program rather than a
library:

- **Major** (3.0.0): something you have to act on. A setting that changed meaning, a step to
  redo, data that is migrated in a way that cannot be undone by going back.
- **Minor** (2.2.0): new things it can do, or a change in how it behaves that you would
  notice, with nothing for you to do.
- **Patch** (2.1.1): fixes, and changes you would not notice.

While the project is in beta, a minor release may still change behaviour in ways worth
reading about first. The changelog says so at the top of the release when it does.

The Chrome extension has a version of its own (`extension/manifest.json`), raised only when
the extension changes, because Chrome has to reload it. The assistant refuses to work with a
copy older than the one it needs.

## Where the version lives

- `package.json` is the one place the number is written. The assistant says it when it
  starts (`Ava 2.1.1 starting`), so every log shows which code was running.
- `CHANGELOG.md` has a section per release: what was added, changed, fixed and removed, in
  the owner's terms, and what in it has not been tried for real.
- A git tag `vX.Y.Z` marks the commit, and a GitHub release carries the same notes.

## Cutting one

1. Everything for the release is committed on `main`, one commit per piece of work, each
   with a message that says what changed and why. `npm run typecheck` and `npm test` pass.
2. Move the lines under "Unreleased" in `CHANGELOG.md` into a new section with the number
   and the date.
3. Set the number: `npm version <major|minor|patch> --no-git-tag-version`, and commit that
   with the changelog as `Release X.Y.Z`.
4. Tag and publish:

   ```bash
   git tag -a vX.Y.Z -m "X.Y.Z"
   git push origin main --follow-tags
   gh release create vX.Y.Z --title "X.Y.Z" --notes-file <(awk '/^## \[X.Y.Z\]/{f=1;next} /^## \[/{f=0} f' CHANGELOG.md)
   ```

5. `npm run restart` on the Mac it runs on. If the release notes say the supervisor, the
   tunnel or the WhatsApp helper changed, stop `npm start` and start it again instead.

## History before tags

Tags begin at 2.1.2, the first public release. Earlier releases are described in the
changelog; their commits were not published.
