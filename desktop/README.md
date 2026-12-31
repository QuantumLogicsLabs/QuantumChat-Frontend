# QuantumChat for Windows and Linux

Electron shell that loads https://chat.quantumlogicslimited.com. Web releases reach
desktop users automatically; new installers are needed only when this folder changes.

```bash
npm install
npm start            # run it (QUANTUMCHAT_URL=http://localhost:5173 for local dev)
npm run dist:win     # dist/QuantumChat-Setup.exe
npm run dist:linux   # dist/QuantumChat-Linux.AppImage and .deb (run on Linux or WSL)
```

## Release

The home page links to assets on the latest release of `QuantumLogicsLabs/QuantumChat-Frontend`.
Bump `version` in `package.json`, then push a matching tag to that repo (`desktop-v1.0.0`);
the Desktop Release workflow builds every platform and publishes one release.

The Windows installer is not code-signed, so SmartScreen warns on first run.
