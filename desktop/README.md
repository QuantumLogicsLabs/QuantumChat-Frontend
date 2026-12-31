# QuantumChat for Windows

Electron shell that loads https://chat.quantumlogicslimited.com. Web releases reach
desktop users automatically; a new installer is needed only when this folder changes.

```bash
npm install
npm start        # run it (QUANTUMCHAT_URL=http://localhost:5173 for local dev)
npm run dist     # dist/QuantumChat-Setup.exe
```

## Release

The home page links to the `QuantumChat-Setup.exe` asset on the latest release of
`QuantumLogicsLabs/QuantumChat-Frontend`. Bump `version` in `package.json`, then push
a matching tag to that repo (`desktop-v1.0.0`); the Desktop Release workflow builds and publishes it.

The installer is not code-signed, so Windows SmartScreen warns on first run.
