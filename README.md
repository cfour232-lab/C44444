# C4 plugins for Valenced

Plugins for [Valenced](https://github.com/Valenced/valenced), built from the official
[plugin template](https://github.com/Valenced/valenced-plugin-template). Each one has its own
settings page (no slash commands: Valenced has no command API).

| Plugin | What it does |
| --- | --- |
| `platform-spoofer` | Show up as Desktop, Web, Mobile, Console or VR. |
| `vc-info` | Info about a voice channel: members, your permissions, voice server hostname/IP/ping. |
| `dm-purge` | Delete your own messages in a DM (amount or all), with a preview step and a stop button. |
| `auto-react` | Copy reactions in channels you choose, with speed limits and a per-minute cap. |
| `clip-vc` | Mark the moments to keep while you record a voice chat with any recorder (time + last N seconds). |
| `rich-presence` | Custom Rich Presence: type, text, images, timer and link buttons. |
| `soundpad` | Pin Discord Soundboard sounds, play them in voice with one tap, upload new ones from a link. |
| `ui-probe` | Read-only helper that lists Discord components and the media engine. |
| `fake-deafen-mute` | Fake mute/deafen, follow a user into voice, wake-up and drag (need Move Members). |

The old Vendetta/Kettu versions are still on the `master` branch.

## Build

Needs Node 22.18+ (or Bun).

```sh
npm install
npx valenced-plugin build        # bundles every plugin's JS to plugins/<name>/build/js/index.js
```

Packaging the ZIPs for a repository index (`./gradlew packageAllPlugins`) needs JDK 25 and the
Valenced API package, see the template README.

These plugins were type-checked against `@valenced/types` and bundled with the official CLI, but
have not been run on a device yet.
