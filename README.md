# GameLauncher

A [Vencord](https://github.com/Vendicated/Vencord) userplugin that adds a **Games** page to Discord, right below **Friends** in the DM list. It lists your installed games and starts them with one click, and tracks how long you play each one.

## Features

- **Finds your games automatically.** Steam, Epic Games, Riot Games (VALORANT, League of Legends, Teamfight Tactics), GOG and Ubisoft Connect. You can add extra folders for anything else.
- **Starts games the right way:**
  - Steam games through `steam://`
  - Epic games through the Epic launcher
  - Riot games through the Riot Client
  - everything else directly
- **Rescans in the background.** New installs show up on their own.
- **Search.** Press Enter to start the first match.
- **Tabs** for each launcher: All / Steam / Epic Games / Riot Games / …
- **Playtime tracking:**
  - **"Playing now"** for running games, including games you started outside Discord.
  - **Per game:** total playtime and a small 7-day bar chart.
  - **Weekly summary:** time played this week, the most-played game, and what's running now.
  - **Sorting:** recent, most played, or A–Z.
  - **Anti-cheat games** like VALORANT are detected even though the anti-cheat hides their process path.

Playtime is only counted while Discord is open. It's checked once a minute (about 0.2 s per check) and stored locally in Vencord's data store.

Windows desktop app only. The browser and the web app can't access your files or processes.

## Install

You need [Git](https://git-scm.com/) and [Node.js](https://nodejs.org/) (LTS).

1. **Set up Vencord from source** in a short path such as `C:\Vencord`. Deep folders run into Windows' 260-character path limit.

   ```powershell
   git clone https://github.com/Vendicated/Vencord C:\Vencord
   cd C:\Vencord
   npx pnpm install --frozen-lockfile
   ```

2. **Add this plugin** as a userplugin:

   ```powershell
   git clone https://github.com/shinra4767/GameLauncher src\userplugins\gameLauncher
   ```

3. **Build and inject:**

   ```powershell
   npx pnpm build
   npx pnpm inject
   ```

   Keep the `C:\Vencord` folder: Discord loads Vencord from its `dist` folder.

4. **Fully quit Discord** (tray icon → Quit Discord) and start it again. Then enable **GameLauncher** under *Settings → Vencord → Plugins*.

### Updating

```powershell
cd C:\Vencord\src\userplugins\gameLauncher
git pull
cd C:\Vencord
npx pnpm build
```

Then fully restart Discord.

## Settings

| Setting | Default | |
|---|---|---|
| Auto-detect | on | Find games from Steam, Epic, Riot, GOG and Ubisoft |
| Extra folders | – | One per line. Every sub-folder counts as one game, and shortcuts (`.lnk`/`.url`/`.exe`) directly inside are listed too |
| Go back to Friends after starting a game | off | |
| Track playtime | on | |

## How it works

- `native.ts` runs in Discord's main process:
  - **Scanning:** reads the registry, Steam's `libraryfolders.vdf`/`appmanifest_*.acf` and the launchers' install data, and finds the main `.exe` of each game.
  - **Launching:** starts games. Only games found by a scan can be started.
  - **Playtime:** lists running processes through one `Get-CimInstance Win32_Process` call.
- `index.tsx` is the UI:
  - It patches Discord's DM list to add the **Games** entry.
  - It puts a small gate in front of the Friends page that shows the Games page instead.

A Discord update can break the patches. If that happens, the Games entry simply doesn't appear. Please open an issue.

## License

[GPL-3.0-or-later](LICENSE), the same license as Vencord.
