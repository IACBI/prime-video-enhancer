# Contributing

Thank you for helping improve Prime Video Speed & Subtitle Controller. Small, focused changes with clear validation are easiest to review and safest for users.

Please also follow the repository [Code of Conduct](CODE_OF_CONDUCT.md).

## Before you start

- Search existing issues and releases before reporting a duplicate problem.
- Open an issue first for large features, behaviour changes, or UI redesigns.
- Do not report vulnerabilities, credentials, cookies, or account data in a public issue; follow [SECURITY.md](SECURITY.md) instead.

## Local setup

### Windows desktop app

```powershell
dotnet build -c Release
dotnet run -c Release
```

### Mobile app

```powershell
cd mobile
flutter pub get
flutter analyze
flutter test
```

## Required checks

Run the checks relevant to the files you changed:

```powershell
dotnet run --project .\PrimeVideoSpeedApp.Tests\PrimeVideoSpeedApp.Tests.csproj -c Release
node --check .\speed-control.js
node .\PrimeVideoSpeedApp.Tests\controller-headless.js

cd mobile
flutter analyze
flutter test
flutter build apk --release
```

`controller-headless.js` runs the controller in a real headless Edge on a throwaway profile, so it needs no running app and no account. It needs Node 22 or later; set `PVSC_BROWSER` to use another Chromium-based browser. It takes about a minute and a half; to go faster, run three copies side by side with `PVSC_SHARD` set to `1/3`, `2/3` and `3/3`. The same checks run in CI on every push and pull request.

Two more scripts are for a maintainer to run by hand before a release, because they use the real site and a real device: `PrimeVideoSpeedApp.Tests/helper-e2e.js` starts the built desktop helper on a throwaway data folder (`PVSC_DATA_DIR`) and checks that its browser was started with `--remote-debugging-pipe` and no `--remote-debugging-port`, that no process of that browser listens on a TCP port, that the helper keeps running, and that killing the helper ends the browser (injection is covered by the integration tests over the same pipe transport); `PrimeVideoSpeedApp.Tests/android-e2e.js` installs an inspectable APK (`flutter build apk --release --dart-define=PVSC_WEBVIEW_DEBUG=true`) on an emulator or device and checks injection and the navigation limits.

The optional `PrimeVideoSpeedApp.Tests/browser-smoke.js` test needs a running local desktop session. Do not use a real account or personal data in screenshots, logs, or issue attachments.

## Controller changes

The desktop controller at `speed-control.js` is mirrored at `mobile/assets/speed-control.js`. Changes to one must be applied to the other. Keep these values aligned in the same pull request:

- the version exported by both controller copies;
- `CdpPayloads.ScriptVersion` in `Cdp/CdpPayloads.cs`;
- the version expectations in desktop and browser-smoke tests.

Panel colours live in the `THEMES` list and nowhere else. To add a theme, add an entry there and a name for it in both languages under `STRINGS`; the headless test then checks its contrast along with the others.

## Pull requests

- Keep the diff focused and explain the user-facing effect.
- Update documentation, release notes, and tests when behaviour changes.
- Avoid unrelated formatting or dependency upgrades.
- Confirm that generated output, local profiles, keys, and release artifacts are not included in the commit.

By contributing, you agree that your contribution may be distributed under the [MIT License](LICENSE).
