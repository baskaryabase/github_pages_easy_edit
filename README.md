# PageKeeper

PageKeeper is a desktop app (Electron) for editing static websites hosted on GitHub Pages and publishing them, with no coding needed.
There is no CMS server, database or build step: **the HTML files are the content**.

- **Sites** (list at the top): one entry per GitHub repository + branch. Each site has its own connection (token or SSH key), its own local copy and its own unpublished changes, so switching never mixes files. Sites with unpublished changes are marked •.
  - **+ Add site…** opens Settings for a new site; Cancel forgets it. Owner, repository and branch are fixed once saved; add another site for a different one.
  - **Settings → Remove site…** deletes the site's settings and key and moves its local copy to the Trash. Nothing changes on GitHub.
  - Data lives in the app's user-data folder: `state.json` (all sites, secrets encrypted) and `sites/<id>/workspace`. A `state.json` from the single-site version is migrated on first start.
- **Explorer**: folder tree of every site file. HTML, CSS and JS open in the editor; images open in a viewer. Other files (CNAME, README) are shown but read-only.
- **+ New file**: creates an HTML page, CSS or JS file in any folder. Names are lowercased, and a name like `css/site.css` creates the folder. New pages get an editable title and paragraphs. They can also copy the header and footer from `index.html`, with links fixed for subfolders.
  Link the new file yourself: add it to the menu, or add a `<link>`/`<script>` tag in the Raw code tab.
- **Rename… / Delete** (above the open file): work on pages, stylesheets, scripts and images. `index.html` is locked.
  - Both dialogs list the pages that link to the file. Those links are not updated automatically.
  - Moving a page or stylesheet to another folder rewrites its own relative links (`src`, `href`, `url()`), so it keeps its styles and images.
  - Delete moves the file to the computer's Trash. On **Publish**, renamed or deleted files are removed from GitHub in the same commit. A file someone changed on GitHub since the last download triggers the usual "Publish anyway?" prompt.
- **Easy edit** tab: forms generated from `data-edit` markers in the page (below).
- **Raw code** tab: CodeMirror editor for any `.html` / `.css` / `.js` file. Edits the same file, so both tabs stay in sync.
- **Preview**: the page as it will look after publishing.
  - Screen size menu, like the device toolbar in Chrome DevTools: **Fit to pane** (default), **Responsive** (type a width × height, or drag the right/bottom edge or corner), or a phone, tablet or computer preset. ⟲ swaps width and height. Sizes bigger than the pane are shrunk to fit; the zoom is shown next to the size.
  - **Full screen** shows only the preview; Esc or **Exit full screen** goes back.
- **Resizing panes**: drag the lines between the sidebar, editor and preview. Double-click a line to reset it. The editor has its own width for Raw code and diffs. Pane widths and the screen size are remembered on this computer.
- **Publish**: pushes all changed files as one commit. Warns if a file was changed on GitHub since the last download.
- **All files** (sidebar): every file in the GitHub branch, including `editor/`, `.github/` and `.claude/`. Files that are not part of the website are shown in grey italics. View only: click a file to see its contents (text or image). Website files have an **Edit in Explorer** button.
- **Changes** (sidebar, next to Explorer): files changed, added or deleted since the last download or publish (only what Publish would send).
  - Click a file to see a diff against the version on GitHub. Photos are shown before and after.
  - Untick files to leave them for later, type a message and click **Commit & push**. Only the ticked files are committed, on top of the current GitHub branch.
  - Files someone else changed on GitHub are kept as they are. If both of you changed the same file, you get the "Publish anyway?" prompt.
- **Releases** (sidebar): earlier versions of the website, one per push to the branch (see [Releases](#releases) below). Newest first, with date, author and commit message; **current** marks the version on GitHub now.
  - Click a release to preview it in the preview pane (a separate read-only copy). **Back to your version** returns to your copy.
  - **Restore this version…** replaces your copy's website files with that release's. Nothing goes live yet: the differences show up under **Changes** with the message "Restore release N", and **Commit & push** publishes them as a new commit. History is never rewritten, and undoing a restore is restoring the release before it.
  - Only allowed when you have no unpublished changes and your copy matches GitHub. `.github/`, `editor/` and other files outside the website are left as they are.
- **Settings → Connect with** (secrets are stored encrypted with the OS keychain):
  - **Access token**: fine-grained token with "Contents: Read and write" on this repo only. Uses the GitHub REST API.
  - **SSH key** (one per site): the app creates an ed25519 key and shows the public key, with steps to add it as a **deploy key** with **Allow write access** (repo Settings → Deploy keys). The key is limited to this one repo and never expires.
    - Uses a git bundled in the app (dugite-native), so nothing needs installing. GitHub's host keys are pinned, and your own git config and `~/.ssh/config` are ignored.
    - Commits are authored as `PageKeeper <pagekeeper@localhost>`.
    - The private key is written to a temporary user-only file during each git operation and deleted afterwards.
    - **Use existing key file…** uses a private key you already have (OpenSSH format, no passphrase), for example a key on your GitHub account, which then works for all your repositories. Older PEM keys need converting a copy first (`ssh-keygen -p -f copy`).
    - **Export keys…** saves the pair as OpenSSH files (`name`, readable only by you, and `name.pub`), for use with `ssh`/`git` elsewhere. **Show private key** displays it after a warning; it is hidden again when Settings closes.
- Photos are shrunk to max 1600px. Only images referenced by a page/stylesheet are published.
- Everything in the repo except `editor/` and dotfiles (`.github/` …) is synced.

## Making a page editable

Any `.html` file in the repo shows up in the editor automatically. Without markers it is
raw-edit only. Add these attributes to give the owner safe form fields:

With Claude Code, ask it to "make this page editable": the project skill in `.claude/skills/easy-edit/` adds the markers. Check any page with `node .claude/skills/easy-edit/check-markers.js page.html`.

| Attribute | Where | Effect |
|---|---|---|
| `data-edit="text"` | any element | Edits its text (plain text, HTML is escaped). |
| `data-edit="multiline"` | `p`, `h2`, … | Text with line breaks (Enter → `<br>`). |
| `data-edit="image"` | `img` | Photo picker + photo description (`alt`). |
| `data-edit="tel"` / `"email"` / `"url"` | inside an `<a>` (or the `<a>` itself) | Edits text and keeps the link's `href` (`tel:`, `mailto:`, `https://`) in sync. |
| `data-edit="attr:NAME"` | any element | Edits one attribute, e.g. `<meta name="description" data-edit="attr:content">`. |
| `data-label="…"` | with `data-edit` / `data-edit-list` | Field label the owner sees. |
| `data-edit-list="Products"` | container | Its **direct children** become a repeatable list: add (copies the last item), remove, reorder. Fields go inside each child. Add `data-item-label="Product"`. |
| `data-edit-section="About page"` | page/region | Groups fields into a sidebar section. Fields outside any section go to "General". |
| `data-edit-route="#/about"` | with `data-edit-section` | Preview jumps to this URL hash when the section is selected. |
| `data-edit-group="Top banner"` | any ancestor | Box heading inside the form. |

Rules of thumb
- Put `data-edit="text"` on an element that holds **only** that text. Wrap mixed content in a `<span>`.
- Lists can't be nested, and the last item can't be removed (it is the template for new ones).
- The editor serializes the page with the browser's HTML serializer. Boolean attributes become
  `attr=""` and `&` in text becomes `&amp;`. Write pages that way to keep diffs clean.

## Releases

Releases are git tags named `release-1`, `release-2`, … on the site's repository. A GitHub Action creates one for every push to `main`, whether it comes from PageKeeper, git or the GitHub website. PageKeeper reads the tags with either connection method (token: Git Data API; SSH: `git ls-remote` + a shallow fetch of the newest 30).

To turn releases on for a site, add this file to its repository as `.github/workflows/release.yml` (once, with git or on github.com; PageKeeper never writes `.github/`):

```yaml
name: Release
on:
  push:
    branches: [main]          # the site's branch
permissions:
  contents: write
concurrency:
  group: release              # one run at a time, so numbers never clash
  cancel-in-progress: false
jobs:
  release:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - name: Create release
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          set -euo pipefail
          if git tag --points-at "$GITHUB_SHA" | grep -qE '^release-[0-9]+$'; then exit 0; fi
          last=$(git tag -l 'release-*' | sed -n 's/^release-\([0-9][0-9]*\)$/\1/p' | sort -n | tail -n 1)
          next=$(( ${last:-0} + 1 ))
          if [ -n "$last" ]; then
            notes=$(git log -n 50 --format='- %s (%h, %an)' "release-$last..$GITHUB_SHA")
          else
            notes=$(git log -n 1 --format='- %s (%h, %an)' "$GITHUB_SHA")
          fi
          gh release create "release-$next" --target "$GITHUB_SHA" --title "Release $next" --notes "$notes"
```

The release notes list every commit since the previous release. Tags created by the workflow's own token don't start the workflow again. Only the newest 30 releases are listed in the app.

## Development

```bash
npm install
npm run dev        # like npm start, but keeps its sites and settings in .dev-data/
npm start          # behave like the owner's install (sites in the app's user-data folder)
npm run dist       # macOS .dmg (arm64 + x64) and Windows .exe into dist/
```

`npm run fetch:git` (also run before dev/start/dist) downloads the portable git builds for darwin-arm64, darwin-x64 and win32-x64 into `vendor-git/`. Downloads are checksum-verified against dugite's manifest. Git Credential Manager and git-lfs are removed. Each installer gets its platform's copy as `resources/git`.

Test hooks, which only work when the app is not packaged:
- `PAGEKEEPER_GITHUB_API=<url>` points the app at a mock GitHub API.
- `PAGEKEEPER_TEST_PICK=<file>` skips the photo picker dialog.
- `PAGEKEEPER_TEST_SAVE=<file>` skips the save dialog when exporting the SSH key.
- `PAGEKEEPER_TEST_KEY=<file>` skips the open dialog in **Use existing key file…**.
- `PAGEKEEPER_GIT_REMOTE=<path or url>` makes SSH mode use another git remote, such as a local bare repo.

macOS builds are unsigned: the owner must right-click > Open the first time.

## App releases

Every push to `main` builds PageKeeper on GitHub Actions (`.github/workflows/release.yml`) and publishes a GitHub release `v<major>.<minor>.<run number>` (e.g. `v1.0.12`) with:
- `PageKeeper-<version>-mac-arm64.dmg` (Apple Silicon) and `PageKeeper-<version>-mac-x64.dmg` (Intel)
- `PageKeeper-<version>-windows-setup.exe`

The release notes list the commits and pull requests since the previous release. Pushes that only change `.md` files don't build. To build without pushing, use **Run workflow** on the repository's Actions tab.

- **Version:** the major and minor numbers come from `package.json`; the last number is the workflow run number. Raise `version` in `package.json` (e.g. to `1.1.0`) to start a new series.
- **Going back to an earlier version:** download its installer from the Releases page and install it over the current one. The Windows installer allows installing an older version; on macOS, replace the app in Applications. Sites and settings are kept, because they live in the user-data folder, not in the app.
- **Not signed:** macOS shows a warning the first time (right-click > Open), and Windows SmartScreen asks to confirm ("More info" > "Run anyway").
