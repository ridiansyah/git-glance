<h1 align="center">Git Glance</h1>

<p align="center">
  <strong>Super lightweight, clean, and fun inline Git blame for Visual Studio Code.</strong>
</p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=ridiansyah.git-glance"><img src="https://badgen.net/vs-marketplace/v/ridiansyah.git-glance" alt="VS Code Marketplace"></a>
  <a href="https://open-vsx.org/extension/ridiansyah/git-glance"><img src="https://img.shields.io/open-vsx/v/ridiansyah/git-glance" alt="Open VSX"></a>
  <a href="https://github.com/ridiansyah/git-glance/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/vscode-%5E1.85.0-blue.svg" alt="VS Code Version">
  <img src="https://img.shields.io/badge/bundle%20size-%7E42%20KB-brightgreen.svg" alt="Bundle Size">
  <img src="https://img.shields.io/badge/package%20size-%7E38%20KB-brightgreen.svg" alt="Package Size">
  <a href="https://github.com/ridiansyah/git-glance/blob/main/CONTRIBUTING.md"><img src="https://img.shields.io/badge/PRs-welcome-brightgreen.svg" alt="PRs Welcome"></a>
</p>

---

## 💡 Why Git Glance?

Full-fledged Git extensions are feature-packed, but they can often feel heavy, clutter your editor, or slow down file navigation.

**Git Glance** was crafted for developers who only want the essential information directly in their flow:

- **Who** wrote this line of code?
- **What** was the commit message?
- **When** was it committed?

No bloat, no complex menus, and zero background clutter. Just a clean, modern, and fun glance at your code's history.

### 🏎️ Comparison: Git Glance vs. Heavy Git Suites

| Feature / Metric           | ⚡ Git Glance                                                                                            | Heavy Git Extensions (e.g. GitLens)        |
| :------------------------- | :------------------------------------------------------------------------------------------------------ | :----------------------------------------- |
| **Package Size (VSIX)**    | **~38 KB**                                                                                              | **~25 - 40 MB** (~1000× larger)            |
| **Minified Bundle**        | **~42 KB**                                                                                              | **~5 - 10 MB**                             |
| **Runtime Dependencies**   | **0** (Zero external dependencies)                                                                      | Dozens of npm packages                     |
| **Startup Impact**         | **0 ms** (`onStartupFinished`)                                                                          | Often adds noticeable startup delay        |
| **Blame Execution**        | **Hybrid blame** (0ms in-memory cache per file version + targeted 1-line blame for large files)          | Full-file / repository indexing            |
| **Memory Footprint (RAM)** | **< 15 MB** (bounded LRU cache)                                                                         | Up to 100+ MB                              |
| **Telemetry & Accounts**   | **No telemetry, no accounts/sign-in** (avatars can be local-only, see below)                            | Requires accounts, cloud sync, telemetry   |
| **Focus & Feel**           | **Distraction-free inline annotations**                                                                 | Heavy sidebars, revision trees, git graphs |

---

## ✨ Features

- **⚡ Blazing Fast & Ultra-Lightweight**: Bundled with `esbuild` into a single ~42 KB file with zero runtime dependencies.
- **⚡ Instant 0ms Lookups & Zero-Debounce**: Files are blamed once per edit and cached in memory, resolving cursor movements in 0ms with zero spawned Git subprocesses.
- **🛡️ Process Cancellation & Zero DOM Churn**: Automatically aborts obsolete in-flight Git processes on fast cursor navigation and reuses persistent decoration types to eliminate Monaco stylesheet churn.
- **🔋 Battery-Friendly Typing**: The line you are typing on shows `You, just now: Uncommitted changes` without running Git at all.
- **🧹 Skips Formatting Commits**: Honors `.git-blame-ignore-revs`, so bulk reformatting commits don't hide the real author.
- **👀 Subdued Inline Annotation**: Appears gracefully at the end of the active cursor line with subtle, theme-adaptive coloring.
- **✨ Uncommitted Line Detection**: Detects uncommitted and newly added lines seamlessly (`You, 3 hours ago: Uncommitted changes`).
- **💬 Rich Interactive Hover Card**: Hovering over the annotation displays an elegant card with:
  - Author name, email, and exact commit timestamp.
  - Short commit SHA.
  - Formatted commit subject and multi-line body.
  - Quick action buttons: **Copy Hash**, **View Details**, and **Open on Web** (GitHub, GitLab, Bitbucket Cloud/Server, Azure DevOps, Codeberg, and more).
- **🎨 Theme-Adaptive**: Automatically blends with your favorite VS Code light and dark color themes.
- **🛠️ Configurable**: Change the date style, hover date format, message length, avatar source, and debounce delay.

---

## 📸 Visual Preview

### Inline Annotation (with Profile Picture / Avatar):

```typescript
const authService = new AuthService();  (avatar) You, 3 days ago: Add JWT middleware
const dbService = new DbService();      (avatar) Linus Torvalds, 3 days ago: Add connection pool
const session = authService.init();    You, 3 hours ago: Uncommitted changes
```

> **Smart Author Recognition**: Git Glance automatically detects if you authored the commit using your configured Git email (`git config user.email`) and displays `You` instead of your name, while keeping your avatar badge intact!

### Interactive Hover Card:

```markdown
### Git Glance

👤 Author: Wahyu Ridiansyah <wahyu@example.com>
📅 Date: 3 days ago (25/09/2026 14:10)
🔖 Commit: 7a8f3b2

> Add JWT middleware

---

[📋 Copy Hash] • [🔍 Details] • [🌐 Open in Browser]
```

---

## ⌨️ Available Commands

Access these commands anytime from the VS Code Command Palette (`Cmd + Shift + P` on macOS, `Ctrl + Shift + P` on Windows/Linux):

| Command                             | Description                                                             |
| :---------------------------------- | :---------------------------------------------------------------------- |
| `Git Glance: Toggle Inline Blame`   | Quickly toggle inline annotations on or off.                            |
| `Git Glance: Toggle Avatar`         | Quickly toggle avatar profile pictures / initials badges on or off.     |
| `Git Glance: Copy Commit Hash`      | Copies the commit SHA of the current line to the clipboard.             |
| `Git Glance: Show Commit Details`   | Opens an interactive QuickPick showing full commit details and actions. |
| `Git Glance: Open Commit on Remote` | Opens the current commit page in your default browser.                  |
| `Git Glance: Show Log`              | Opens the Git Glance output channel (git path used, errors).            |

---

## ⚙️ Configuration & Customization

Open VS Code **Settings** (`Cmd + ,` or `Ctrl + ,`) and search for `Git Glance`:

| Setting                       | Default                            | Description                                                                                                                                                                |
| :---------------------------- | :--------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gitGlance.enabled`           | `true`                             | Enable or disable inline annotations globally.                                                                                                                             |
| `gitGlance.showAvatar`        | `true`                             | Display profile picture / avatar next to inline annotation.                                                                                                                |
| `gitGlance.avatarSource`      | `"remote"`                         | `"remote"` downloads photos (see [Privacy](#-privacy)); `"initials"` uses local initials badges only.                                                                       |
| `gitGlance.maxMessageLength`  | `60`                               | Shorten the inline commit message to this many characters (`0` = no limit).                                                                                               |
| `gitGlance.remote`            | `""`                               | Remote used for "Open in Browser" links. Empty = `origin`, or the first remote if there is no `origin`.                                                                    |
| `gitGlance.commitUrlTemplate` | `""`                               | Custom URL template overriding auto-detection for web commit links (e.g. for custom/internal Git servers). Available tokens: `${host}`, `${path}`, `${sha}`, `${shortSha}`, `${project}`, `${repo}`. Use it when the remote host is an SSH alias (for example `git@github-work:org/repo`) or a self-hosted server Git Glance can't recognise. |
| `gitGlance.useIgnoreRevsFile` | `true`                             | Skip commits listed in the repository's `.git-blame-ignore-revs` file.                                                                                                      |
| `gitGlance.dateStyle`         | `"relative"`                       | Style for dates: `"relative"` (e.g. `3 days ago`), `"short"`, or `"absolute"`.                                                                                             |
| `gitGlance.hoverDateFormat`   | `"DD/MM/YYYY HH:mm"`               | Format for the exact commit timestamp shown in hover card tooltip.                                                                                                         |
| `gitGlance.delay`             | `100`                              | Debounce delay in milliseconds before fetching git blame on cursor movement.                                                                                               |
| `gitGlance.showHover`         | `true`                             | Show interactive hover card when moving cursor over the annotation.                                                                                                        |

### Hover Date Format Tokens (`gitGlance.hoverDateFormat`):

Customize the exact timestamp displayed in the hover card tooltip using these tokens:

| Token          | Description                        | Example                   |
| :------------- | :--------------------------------- | :------------------------ |
| `DD` / `D`     | Day of month (2-digit / 1-digit)   | `25`, `5`                 |
| `MM` / `M`     | Month number (2-digit / 1-digit)   | `09`, `9`                 |
| `YYYY` / `YY`  | Year (4-digit / 2-digit)           | `2026`, `26`              |
| `HH` / `H`     | 24-hour format (2-digit / 1-digit) | `14`, `9`                 |
| `hh` / `h`     | 12-hour format (2-digit / 1-digit) | `02`, `2`                 |
| `mm` / `m`     | Minutes (2-digit / 1-digit)        | `10`, `5`                 |
| `ss` / `s`     | Seconds (2-digit / 1-digit)        | `05`, `5`                 |
| `A` / `a`      | AM/PM or am/pm                     | `PM`, `pm`                |
| `MMM` / `MMMM` | Month name (short / full)          | `Sep`, `September`        |
| `ddd` / `dddd` | Weekday name (short / full)        | `Fri`, `Friday`           |
| `[...]`        | Escaped literal text               | `[at] HH:mm` → `at 14:10` |

---

## 🩺 Troubleshooting

Nothing shows on the current line? Run `Git Glance: Show Log`. It lists the git executable in use and any error from git.

- **git not found**: Git Glance uses the same git as VS Code. Install git, or set `git.path` in your settings.
- **"dubious ownership"** in the log: run `git config --global --add safe.directory <repo path>`.
- **Initials instead of a teammate's photo**: the log says why. `no photo found` means the host and Gravatar have no photo for the commit's email; the teammate can add that email to their GitHub account (Settings → Emails) or to Gravatar. Git Glance looks again after a week. `no photo yet` means a server could not be reached or was busy; Git Glance looks again in the next session.

---

## 🔒 Privacy

Git Glance has no telemetry, needs no account, and never reads or sends your git or GitHub tokens. Only the photo lookups below use the network.

With `gitGlance.avatarSource` set to `"remote"` (the default), author photos are looked up in the background, without signing in:

- **GitHub noreply emails** (`123+user@users.noreply.github.com`): the photo is downloaded from `github.com/<user>.png`.
- **GitHub** (`github.com` repositories): the author's email is sent to `avatars.githubusercontent.com`, which answers with the photo of the account that uses it. This also works for private repositories. GitHub does not document this address, so it may change; Git Glance then falls back to Gravatar or initials.
- **GitHub Enterprise**: only Gravatar is asked.
- **GitLab**: the GitLab instance is asked for the photo of the account with the author's email.
- **Bitbucket Cloud, Gitea, Forgejo, Codeberg**: the host's API is asked which account made the commit (repository name and commit SHA are sent; public repositories only).
- **Gravatar**: asked when the sources above have no photo. The MD5 hash of the author's email is sent.

Set `gitGlance.avatarSource` to `"initials"` to make no network requests, or turn avatars off with `gitGlance.showAvatar`.

---

## 🚀 Installation

### Option 1: Install from VS Code Marketplace (Recommended)

Install directly from the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=ridiansyah.git-glance) or from within VS Code:

1. Open the **Extensions** view in VS Code (`Cmd + Shift + X` on macOS, `Ctrl + Shift + X` on Windows/Linux).
2. Search for **`Git Glance`**.
3. Click **Install**.

_Or install directly via CLI:_

```bash
code --install-extension ridiansyah.git-glance
```

### Option 2: Install from Open VSX

For VSCodium and other editors that use the Open VSX registry, install from [Open VSX](https://open-vsx.org/extension/ridiansyah/git-glance), or search for **`Git Glance`** in the editor's Extensions view.

_Or install via CLI (VSCodium):_

```bash
codium --install-extension ridiansyah.git-glance
```

### Option 3: Install from VSIX (Local Release)

Download the latest `git-glance-x.x.x.vsix` from [GitHub Releases](https://github.com/ridiansyah/git-glance/releases) or build it locally, then:

```bash
code --install-extension git-glance-2.0.0.vsix
```

_Or via VS Code UI: Extensions view (`Cmd+Shift+X`) ➔ `...` menu at top right ➔ **Install from VSIX...** ➔ Select the `.vsix` file._

### Option 4: Build & Run from Source

1. Clone the repository:
   ```bash
   git clone https://github.com/ridiansyah/git-glance.git
   cd git-glance
   ```
2. Install dependencies:
   ```bash
   pnpm install
   ```
3. Open in VS Code and press **`F5`** (or run `Launch Git Glance` in the Run & Debug view). A new Extension Development Host window will launch with Git Glance active!

---

## 🛠️ Development & Contributing

Contributions, bug reports, and feature requests are very welcome! Please read our [Contributing Guide](CONTRIBUTING.md) to get started.

### Development Scripts:

```bash
# Compile bundle with esbuild
pnpm run compile

# Watch mode for rapid local iteration
pnpm run watch

# Run TypeScript type check
pnpm run lint

# Run built-in unit tests
pnpm test

# Package into a release .vsix file
pnpm run package:vsix
```

### Community & Standards:

- [Contributing Guide](CONTRIBUTING.md) — How to propose changes and submit PRs.
- [Changelog](CHANGELOG.md) — Full release history.
- [Code of Conduct](CODE_OF_CONDUCT.md) — Our community guidelines.
- [Security Policy](SECURITY.md) — How to report security vulnerabilities.
- [Agent & Architectural Standards](AGENTS.md) — Technical guidelines and conventions.

---

## 📄 License

This project is licensed under the [MIT License](LICENSE). Made with ❤️ for a cleaner, faster coding experience.
