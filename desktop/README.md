# QuantumChat for Windows, macOS and Linux

Electron shell that loads https://chat.quantumlogicslimited.com. Web releases reach
desktop users automatically; new installers are needed only when this folder changes.

```bash
npm install
npm start            # run it (QUANTUMCHAT_URL=http://localhost:5173 for local dev)
npm run dist:win     # dist/QuantumChat-Setup.exe
npm run dist:linux   # dist/QuantumChat-Linux.AppImage and .deb (run on Linux or WSL)
npm run dist:mac     # dist/QuantumChat-Mac.dmg, Intel + Apple Silicon (run on macOS)
```

## Release

The home page links to assets on the latest release of `QuantumLogicsLabs/QuantumChat-Frontend`.
Bump `version` in `package.json`, then push a matching tag to that repo (`desktop-v1.0.0`);
the Desktop Release workflow builds every platform and publishes one release.

Nothing is signed with a paid certificate yet:

- Windows: SmartScreen warns on first run.
- macOS: the app is only ad-hoc signed, so Gatekeeper blocks the first launch. Users allow it in
  System Settings > Privacy & Security > Open Anyway. Removing that step needs an Apple Developer
  ID certificate plus notarization (set `mac.identity`, `hardenedRuntime` and `notarize`).
