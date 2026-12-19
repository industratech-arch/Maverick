# Maverick Desktop App

Run Maverick as a standalone fullscreen desktop application with a bundled backend server, automatic updates, and local voice control over allowlisted 3rd-party software.

No Node.js installation, terminal commands, or `node_modules` are needed on the computer where you install the finished `.exe` / `.dmg` / `.AppImage`.

## Build the Standalone Installer (Recommended: GitHub Actions)

1. Sync or push this project to GitHub.
2. Push a version tag:
   ```bash
   git tag v1.0.0
   git push --tags
   ```
3. Wait for **Actions → Build Maverick Desktop Installers** to finish.
4. Download your installer from **Releases** (`Maverick Setup 1.0.0.exe` for Windows, `.dmg` for macOS, or `.AppImage` for Linux).
5. Install and launch Maverick. On first launch, if `GEMINI_API_KEY` is not already set as a system environment variable, Maverick creates a config file at:
   - **Windows:** `%APPDATA%\Maverick\.env`
   - **macOS:** `~/Library/Application Support/Maverick/.env`
   - **Linux:** `~/.config/Maverick/.env`
   Paste your key after `GEMINI_API_KEY=` and restart Maverick. This file is preserved automatically across every future auto-update.

## Build the Standalone Installer Locally

From the project root:

```bash
npm install
npm run build
npm run build:desktop-server
cd desktop
npm install
npm run dist:win   # or dist:mac / dist:linux
```

The installer appears in `desktop/release/`.

## Run Locally (Development)

```bash
npm install
npm run build
npm run build:desktop-server
cd desktop
npm install
npm start
```

## Automatic Updates

Once installed from a GitHub Release, Maverick checks for newer versions automatically on launch and lets you click **Check for updates** in the **Desktop** panel (or from the system tray icon). Future releases only need a version bump in `desktop/package.json` and a matching git tag (`git tag v1.0.1 && git push --tags`).

## Hotkeys

- **Space** (inside Maverick): Start talking, interrupt speech, or mute/unmute
- **Esc** (inside Maverick): Close open panel or end the conversation
- **Cmd/Ctrl + Shift + M** (system-wide): Summon or hide Maverick over any app

## Customizing Allowed Apps

Edit `desktop/apps.config.json` to add or remove applications Maverick is allowed to launch.
