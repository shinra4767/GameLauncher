/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * GameLauncher – Vencord userplugin (main-process part)
 * Finds installed games (automatically via Steam / Epic / Riot / GOG / Ubisoft, plus
 * any extra folders you add) and launches them. Runs in Electron's main process,
 * so it has full Node/Electron access. Only exported functions are callable
 * from the renderer, and their first parameter is always the IPC event.
 */

import { execFile, spawn } from "child_process";
import { app, IpcMainInvokeEvent, nativeImage, shell } from "electron";
import { promises as fs } from "fs";
import path from "path";

export interface Game {
    name: string;
    /** exe (or install folder) – also the game's id towards the renderer */
    path: string;
    /** where it was found: "Steam", "Epic Games", "Riot Games", "GOG", "Ubisoft" or "Folder" */
    source: string;
}

type Launch = { url: string; } | { client: string; args: string[]; };

interface KnownGame extends Game {
    installDir?: string;
    launch?: Launch;
    icon?: string;
}

/** Only games found by a scan may be launched, so random renderer code can't run arbitrary files. */
const known = new Map<string, KnownGame>();

const SHORTCUT_EXTS = new Set([".exe", ".lnk", ".url"]);
const MAX_DEPTH = 3;

/** Executables that are almost never the actual game. */
const IGNORED_EXE = /(unins|uninstall|setup|installer|crash|report|redist|vc_?redist|dxsetup|directx|dotnet|prereq|updater|easyanticheat|battleye|be_service|cefprocess|webhelper|helper|benchmark|cleanup|touchup|activation|dxwebsetup|oalinst|physx|7z)/i;

/** Sub-folders not worth descending into. */
const IGNORED_DIRS = /^(steamworks shared|_commonredist|commonredist|redist|redistributables?|__installer|installer|directx|dotnet|support|prereqs?|easyanticheat|battleye|vcredist|_?redist|engine|tools|logs?|crashreport.*|screenshots|saves?|mods?)$/i;

/** Folder names that say nothing about the game (e.g. Riot Games\VALORANT\live). */
const GENERIC_DIRS = /^(live|game|games|bin|binaries|win64|win32|x64|client|app|release|retail|current|launcher)$/i;

/** Steam "apps" that aren't games. */
const STEAM_NON_GAMES = /(redistributable|steamworks|proton|steam linux runtime|steamvr|\bsdk\b|dedicated server|soundtrack|wallpaper engine)/i;

const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

const isInside = (child: string, dir: string) => {
    const c = path.resolve(child).toLowerCase();
    const d = path.resolve(dir).toLowerCase();
    return c === d || c.startsWith(d + path.sep);
};

const exists = (p: string) => fs.access(p).then(() => true, () => false);

async function readJson(file: string): Promise<any> {
    try {
        return JSON.parse(await fs.readFile(file, "utf8"));
    } catch {
        return null;
    }
}

/* ------------------------------------------------------------------ */
/* Folder scanning (extra folders + finding the main exe of a game)    */
/* ------------------------------------------------------------------ */

/**
 * Display name: the folder name. Generic names ("live", "bin", …) use the parent folder instead
 * (Riot Games\Teamfight Tactics\Live -> "Teamfight Tactics"), falling back to the exe name.
 */
function gameName(dir: string, exe: string) {
    const folder = path.basename(dir);
    if (!GENERIC_DIRS.test(folder)) return folder;
    const parent = path.basename(path.dirname(dir));
    if (parent && !GENERIC_DIRS.test(parent) && path.dirname(dir) !== dir) return parent;
    return path.basename(exe, path.extname(exe)).replace(/[-_ ]?(win64|win32|x64|shipping)/gi, "") || folder;
}

async function collectExes(dir: string, depth: number, out: { file: string; depth: number; size: number; }[]) {
    let entries;
    try {
        entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
        return;
    }

    for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
            if (depth < MAX_DEPTH && !IGNORED_DIRS.test(e.name)) await collectExes(full, depth + 1, out);
        } else if (e.isFile() && e.name.toLowerCase().endsWith(".exe") && !IGNORED_EXE.test(e.name)) {
            try {
                const { size } = await fs.stat(full);
                out.push({ file: full, depth, size });
            } catch { }
        }
    }
}

/** Guess the main executable of a game folder. */
async function findMainExe(gameDir: string): Promise<string | null> {
    const candidates: { file: string; depth: number; size: number; }[] = [];
    await collectExes(gameDir, 0, candidates);
    if (!candidates.length) return null;

    const folderName = normalize(path.basename(gameDir));

    // If the game folder has its own .exe at the top, that's the entry point (launcher/bootstrapper).
    // Deeper exes like ShooterGame\Binaries\Win64\*-Shipping.exe often refuse to start directly (anti-cheat).
    const topLevel = candidates.filter(c => c.depth === 0);
    if (topLevel.length) candidates.splice(0, candidates.length, ...topLevel);

    let best: string | null = null;
    let bestScore = -Infinity;
    for (const c of candidates) {
        const exeName = normalize(path.basename(c.file, ".exe"));
        let score = 0;
        if (exeName === folderName) score += 100;
        else if (folderName.includes(exeName) || exeName.includes(folderName)) score += 50;
        if (/(win64|shipping|x64)/i.test(c.file)) score += 10;
        if (/launcher/i.test(exeName)) score -= 5;
        score -= c.depth * 8;
        score += Math.min(c.size / (1024 * 1024), 60) / 2; // bigger exe = more likely the game
        if (score > bestScore) {
            bestScore = score;
            best = c.file;
        }
    }
    return best;
}

async function scanFolder(rawRoot: string): Promise<KnownGame[]> {
    const root = rawRoot.trim().replace(/^"|"$/g, "");
    if (!root) return [];

    let entries;
    try {
        entries = await fs.readdir(root, { withFileTypes: true });
    } catch {
        return [];
    }

    // The folder itself is a game install (has its own .exe plus data sub-folders, no shortcuts):
    // list it as ONE game instead of every sub-folder separately.
    const hasTopExe = entries.some(e => e.isFile() && e.name.toLowerCase().endsWith(".exe") && !IGNORED_EXE.test(e.name));
    const hasShortcuts = entries.some(e => e.isFile() && /\.(lnk|url)$/i.test(e.name));
    const hasDirs = entries.some(e => e.isDirectory());
    if (hasTopExe && hasDirs && !hasShortcuts) {
        const exe = await findMainExe(root);
        return exe ? [{ name: gameName(root, exe), path: exe, source: "Folder" }] : [];
    }

    const games: KnownGame[] = [];
    await Promise.all(entries.map(async e => {
        const full = path.join(root, e.name);
        const ext = path.extname(e.name).toLowerCase();

        if (e.isFile() && SHORTCUT_EXTS.has(ext)) {
            // a folder full of shortcuts (e.g. Desktop or a "Games" folder)
            if (ext === ".exe" && IGNORED_EXE.test(e.name)) return;
            games.push({ name: path.basename(e.name, ext), path: full, source: "Folder" });
        } else if (e.isDirectory() && !IGNORED_DIRS.test(e.name)) {
            // one sub-folder per game (e.g. steamapps\common)
            const exe = await findMainExe(full);
            if (exe) games.push({ name: gameName(full, exe), path: exe, source: "Folder" });
        }
    }));
    return games;
}

/* ------------------------------------------------------------------ */
/* Auto-detection                                                      */
/* ------------------------------------------------------------------ */

type RegKeys = Record<string, Record<string, string>>;

/** Read a registry key recursively via reg.exe (no native modules needed). */
function regQuery(key: string): Promise<RegKeys> {
    return new Promise(resolve => {
        execFile("reg", ["query", key, "/s"], { windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (_err, stdout) => {
            const out: RegKeys = {};
            let cur: Record<string, string> | null = null;
            for (const line of (stdout ?? "").split(/\r?\n/)) {
                if (line.startsWith("HKEY_")) {
                    cur = out[line.trim()] = {};
                    continue;
                }
                const m = /^ {4}(.+?) {4}REG_\w+ {4}(.*)$/.exec(line);
                if (m && cur) cur[m[1]] = m[2];
            }
            resolve(out);
        });
    });
}

const UNINSTALL_KEYS = [
    "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall"
];

/** "C:\x\y.exe,0" / "\"C:\x\y.exe\"" -> C:\x\y.exe */
const cleanRegPath = (p?: string) => p?.trim().replace(/,\s*-?\d+$/, "").replace(/^"|"$/g, "") || undefined;

/** Riot, Epic, GOG and Ubisoft all register their games as normal Windows programs. */
async function detectFromUninstallEntries(): Promise<KnownGame[]> {
    const games: KnownGame[] = [];
    const all = await Promise.all(UNINSTALL_KEYS.map(regQuery));

    for (const keys of all) for (const v of Object.values(keys)) {
        const name = v.DisplayName;
        const uninstall = v.UninstallString ?? "";
        const installDir = cleanRegPath(v.InstallLocation);
        const icon = cleanRegPath(v.DisplayIcon);
        if (!name) continue;

        // Epic: ... "com.epicgames.launcher://apps/fn:<id>:Fortnite?action=uninstall"
        const epic = /com\.epicgames\.launcher:\/\/apps\/([^?"\s]+)\?action=uninstall/i.exec(uninstall);
        if (epic) {
            const exe = icon?.toLowerCase().endsWith(".exe") ? icon : undefined;
            const p = exe ?? installDir;
            if (p) games.push({
                name, path: path.resolve(p), source: "Epic Games", installDir: installDir && path.resolve(installDir),
                launch: { url: `com.epicgames.launcher://apps/${epic[1]}?action=launch&silent=true` }, icon
            });
            continue;
        }

        // Riot: "C:\Riot Games\Riot Client\RiotClientServices.exe" --uninstall-product=valorant --uninstall-patchline=live
        const riot = /^"?(.+?RiotClientServices\.exe)"?\s+--uninstall-product=(\S+)\s+--uninstall-patchline=(\S*)/i.exec(uninstall);
        if (riot) {
            const [, client, product, patchline] = riot;
            if (/^riot_client$/i.test(product) || !installDir) continue;
            const dir = path.resolve(installDir);
            games.push({
                name, path: await findMainExe(dir) ?? dir, source: "Riot Games", installDir: dir, icon,
                launch: { client: path.resolve(client), args: [`--launch-product=${product}`, `--launch-patchline=${patchline || "live"}`] }
            });
            continue;
        }

        // Ubisoft Connect: uplay://uninstall/<id>
        const ubi = /uplay:\/\/uninstall\/(\d+)/i.exec(uninstall);
        if (ubi && installDir) {
            const dir = path.resolve(installDir);
            games.push({ name, path: await findMainExe(dir) ?? dir, source: "Ubisoft", installDir: dir, icon, launch: { url: `uplay://launch/${ubi[1]}/0` } });
            continue;
        }

        // GOG: DRM-free, the exe can be started directly
        if (/^GOG\.com$/i.test(v.Publisher ?? "") && installDir) {
            const dir = path.resolve(installDir);
            const exe = await findMainExe(dir);
            if (exe) games.push({ name, path: exe, source: "GOG", installDir: dir, icon });
        }
    }
    return games;
}

async function getSteamRoot(): Promise<string | null> {
    const keys = await regQuery("HKCU\\Software\\Valve\\Steam");
    const fromReg = Object.values(keys).find(v => v.SteamPath)?.SteamPath;
    const defaults = ["C:\\Program Files (x86)\\Steam", "C:\\Program Files\\Steam"];
    for (let p of [fromReg, ...defaults]) {
        if (!p) continue;
        // Steam stores its path all-lowercase; prefer the normally-cased spelling so paths stay stable
        p = defaults.find(d => d.toLowerCase() === path.resolve(p!).toLowerCase()) ?? p;
        if (await exists(path.join(p, "steamapps"))) return path.resolve(p);
    }
    return null;
}

/** Steam icon from its library cache (new layout: librarycache\<appid>\<sha1>.jpg, old: <appid>_icon.jpg). */
async function findSteamIcon(steamRoot: string, appid: string): Promise<string | undefined> {
    const cache = path.join(steamRoot, "appcache", "librarycache");
    const old = path.join(cache, `${appid}_icon.jpg`);
    if (await exists(old)) return old;
    try {
        const f = (await fs.readdir(path.join(cache, appid))).find(f => /^[0-9a-f]{40}\.jpg$/i.test(f));
        if (f) return path.join(cache, appid, f);
    } catch { }
    return undefined;
}

async function detectSteam(): Promise<KnownGame[]> {
    const steamRoot = await getSteamRoot();
    if (!steamRoot) return [];

    const libraries = new Set([steamRoot]);
    try {
        const vdf = await fs.readFile(path.join(steamRoot, "steamapps", "libraryfolders.vdf"), "utf8");
        for (const m of vdf.matchAll(/"path"\s+"(.+?)"/g)) libraries.add(path.resolve(m[1].replace(/\\\\/g, "\\")));
    } catch { }

    const games: KnownGame[] = [];
    for (const lib of libraries) {
        const steamapps = path.join(lib, "steamapps");
        let files: string[];
        try {
            files = await fs.readdir(steamapps);
        } catch {
            continue;
        }

        await Promise.all(files.filter(f => /^appmanifest_\d+\.acf$/i.test(f)).map(async f => {
            const acf = await fs.readFile(path.join(steamapps, f), "utf8").catch(() => "");
            const appid = /"appid"\s+"(\d+)"/i.exec(acf)?.[1];
            const name = /"name"\s+"([^"]+)"/i.exec(acf)?.[1];
            const installdir = /"installdir"\s+"([^"]+)"/i.exec(acf)?.[1];
            if (!appid || !name || !installdir || STEAM_NON_GAMES.test(name)) return;

            const dir = path.join(steamapps, "common", installdir);
            if (!await exists(dir)) return;

            games.push({
                name,
                path: await findMainExe(dir) ?? dir,
                source: "Steam",
                installDir: dir,
                launch: { url: `steam://rungameid/${appid}` },
                icon: await findSteamIcon(steamRoot, appid)
            });
        }));
    }
    return games;
}

/* ------------------------------------------------------------------ */
/* Exported API                                                        */
/* ------------------------------------------------------------------ */

export async function scanGames(_: IpcMainInvokeEvent, folders: string[], autoDetect: boolean): Promise<Game[]> {
    const auto = autoDetect
        ? (await Promise.all([detectSteam(), detectFromUninstallEntries()])).flat()
        : [];
    const fromFolders = (await Promise.all(folders.map(scanFolder))).flat();

    // de-duplicate: auto-detected entries win (they know the right launcher), then by path / name
    const result: KnownGame[] = [];
    const seenPaths = new Set<string>();
    const seenNames = new Set<string>();
    for (const g of [...auto, ...fromFolders]) {
        const p = g.path.toLowerCase();
        const n = normalize(g.name);
        if (seenPaths.has(p) || seenNames.has(n)) continue;
        if (g.source === "Folder" && auto.some(a => a.installDir && isInside(g.path, a.installDir))) continue;
        seenPaths.add(p);
        seenNames.add(n);
        result.push(g);
    }

    known.clear();
    exeNameCache.clear();
    for (const g of result) known.set(g.path, g);

    return result
        .map(({ name, path, source }) => ({ name, path, source }))
        .sort((a, b) => a.name.localeCompare(b.name));
}

/** Start a process detached from Discord. Resolves once it really started, rejects on errors like EPERM. */
function spawnDetached(file: string, args: string[] = []) {
    return new Promise<void>((resolve, reject) => {
        try {
            const child = spawn(file, args, {
                cwd: path.dirname(file), // many games need their own folder as working directory
                detached: true,
                stdio: "ignore"
            });
            child.once("spawn", () => { child.unref(); resolve(); });
            child.once("error", reject);
        } catch (e) {
            reject(e);
        }
    });
}

/* ---- launcher lookups for games from extra folders (auto-detected games already know their launcher) ---- */

const RIOT_PRODUCTS: Record<string, string> = {
    "valorant": "valorant",
    "league of legends": "league_of_legends",
    "teamfight tactics": "teamfighttactics"
};

/** Riot games refuse to be started directly and must go through the Riot Client. */
async function getRiotLaunch(gamePath: string): Promise<{ client: string; args: string[]; } | null> {
    const installs = await readJson(path.join(process.env.ProgramData ?? "C:\\ProgramData", "Riot Games", "RiotClientInstalls.json"));
    for (const [dir, client] of Object.entries<string>(installs?.associated_client ?? {})) {
        const installDir = path.resolve(dir);
        if (!isInside(gamePath, installDir)) continue;

        // "C:/Riot Games/VALORANT/live/" -> valorant + live, "C:/Riot Games/League of Legends/" -> league_of_legends + live
        const parts = installDir.split(path.sep).filter(Boolean);
        const last = parts[parts.length - 1];
        const hasPatchline = /^(live|pbe|ptr|esports)$/i.test(last);
        const folder = (hasPatchline ? parts[parts.length - 2] : last).toLowerCase();
        const product = RIOT_PRODUCTS[folder] ?? folder.replace(/\s+/g, "_");
        const patchline = hasPatchline ? last.toLowerCase() : "live";

        return { client: path.resolve(client), args: [`--launch-product=${product}`, `--launch-patchline=${patchline}`] };
    }
    return null;
}

/** Epic games show "Please launch the game through the Epic Games launcher" when started directly. */
async function getEpicLaunchUrl(gamePath: string): Promise<string | null> {
    const toUrl = (app: string, ns?: string, item?: string) =>
        `com.epicgames.launcher://apps/${encodeURIComponent(ns && item ? `${ns}:${item}:${app}` : app)}?action=launch&silent=true`;

    const programData = process.env.ProgramData ?? "C:\\ProgramData";

    const manifestDir = path.join(programData, "Epic", "EpicGamesLauncher", "Data", "Manifests");
    try {
        for (const f of await fs.readdir(manifestDir)) {
            if (!f.endsWith(".item")) continue;
            const m = await readJson(path.join(manifestDir, f));
            if (m?.InstallLocation && m.AppName && isInside(gamePath, m.InstallLocation))
                return toUrl(m.MainGameAppName || m.AppName, m.CatalogNamespace, m.CatalogItemId);
        }
    } catch { }

    const installed = await readJson(path.join(programData, "Epic", "UnrealEngineLauncher", "LauncherInstalled.dat"));
    for (const i of installed?.InstallationList ?? []) {
        if (i.InstallLocation && i.AppName && isInside(gamePath, i.InstallLocation))
            return toUrl(i.AppName, i.NamespaceId, i.ItemId);
    }

    let dir = path.dirname(gamePath);
    for (let i = 0; i < 6; i++) {
        const egstore = path.join(dir, ".egstore");
        const files = await fs.readdir(egstore).catch(() => null);
        if (files) {
            for (const f of files.filter(f => f.endsWith(".mancpn"))) {
                const m = await readJson(path.join(egstore, f));
                if (m?.AppName) return toUrl(m.AppName, m.CatalogNamespace, m.CatalogItemId);
            }
            return toUrl(path.basename(dir));
        }
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return null;
}

/** Steam games: steam://rungameid/<appid>, looked up via steamapps\appmanifest_<appid>.acf. */
async function getSteamLaunchUrl(gamePath: string): Promise<string | null> {
    const parts = path.resolve(gamePath).split(path.sep);
    const idx = parts.findIndex((p, i) => p.toLowerCase() === "steamapps" && parts[i + 1]?.toLowerCase() === "common");
    if (idx === -1 || !parts[idx + 2]) return null;

    const steamapps = parts.slice(0, idx + 1).join(path.sep);
    const installDir = parts[idx + 2].toLowerCase();
    try {
        for (const f of await fs.readdir(steamapps)) {
            if (!/^appmanifest_\d+\.acf$/i.test(f)) continue;
            const acf = await fs.readFile(path.join(steamapps, f), "utf8");
            const appid = /"appid"\s+"(\d+)"/i.exec(acf)?.[1];
            const dir = /"installdir"\s+"([^"]+)"/i.exec(acf)?.[1];
            if (appid && dir?.toLowerCase() === installDir) return `steam://rungameid/${appid}`;
        }
    } catch { }
    return null;
}

async function runLaunch(launch: Launch): Promise<string | null> {
    try {
        if ("url" in launch) await shell.openExternal(launch.url);
        else await spawnDetached(launch.client, launch.args);
        return null;
    } catch (e) {
        return `Launcher failed: ${e}`;
    }
}

export async function launchGame(_: IpcMainInvokeEvent, gamePath: string): Promise<string | null> {
    const game = known.get(gamePath);
    if (!game) return "Unknown game, rescan.";

    if (game.launch) return runLaunch(game.launch);

    if (gamePath.toLowerCase().endsWith(".exe")) {
        const url = await getSteamLaunchUrl(gamePath) ?? await getEpicLaunchUrl(gamePath);
        if (url) return runLaunch({ url });

        const riot = await getRiotLaunch(gamePath);
        if (riot) return runLaunch(riot);

        try {
            await spawnDetached(gamePath);
            return null;
        } catch (e) {
            // Some games refuse to be started by another program; let Windows start it like a double-click instead.
            const err = await shell.openPath(gamePath);
            return err ? `${e} / ${err}` : null;
        }
    }

    // .lnk / .url shortcuts, or an install folder without a recognisable exe
    const err = await shell.openPath(gamePath);
    return err || null;
}

export async function getIcon(_: IpcMainInvokeEvent, gamePath: string): Promise<string | null> {
    const game = known.get(gamePath);
    if (!game) return null;

    // launcher-provided icon (.ico / Steam .jpg) looks best
    if (game.icon && /\.(ico|png|jpe?g)$/i.test(game.icon)) {
        const img = nativeImage.createFromPath(game.icon);
        if (!img.isEmpty()) return img.resize({ width: 64, height: 64, quality: "best" }).toDataURL();
    }

    try {
        const img = await app.getFileIcon(game.icon ?? gamePath, { size: "large" });
        return img.isEmpty() ? null : img.toDataURL();
    } catch {
        return null;
    }
}

/* ------------------------------------------------------------------ */
/* Playtime: which known games are running right now                   */
/* ------------------------------------------------------------------ */

/** Launchers/clients that live next to games but aren't playing time. */
const LAUNCHER_EXE = /\\(riotclient\w*|riot client\w*|epicgameslauncher|epicwebhelper|steam|steamwebhelper|steamservice|upc|uplaywebcore|ubisoftconnect|galaxyclient\w*|gogcom\w*|crashreport\w*|unrealcefsubprocess)\.exe$/i;

interface Proc { name: string; path: string; }

/**
 * All running processes. `path` is empty for processes we may not inspect – notably games protected
 * by anti-cheat (VALORANT/Vanguard hides its path), so those are matched by exe name instead.
 */
function runningProcesses(): Promise<Proc[]> {
    return new Promise(resolve => {
        execFile(
            "powershell.exe",
            // CIM is ~25x faster than Get-Process' .Path (which opens every process' modules)
            ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process -Property Name,ExecutablePath | ForEach-Object { $_.Name + '|' + $_.ExecutablePath }"],
            { windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: 20000 },
            (_err, stdout) => resolve((stdout ?? "").split(/\r?\n/).map(line => {
                const i = line.indexOf("|");
                return { name: line.slice(0, i).trim().toLowerCase(), path: line.slice(i + 1).trim() };
            }).filter(p => p.name))
        );
    });
}

/** Lower-case exe file names inside each game's folder (for processes whose path is hidden). Cached per folder. */
const exeNameCache = new Map<string, Set<string>>();
async function exeNamesIn(dir: string) {
    let names = exeNameCache.get(dir);
    if (!names) {
        const found: { file: string; depth: number; size: number; }[] = [];
        await collectExes(dir, 0, found);
        names = new Set(found.map(f => path.basename(f.file).toLowerCase()));
        exeNameCache.set(dir, names);
    }
    return names;
}

/** The folder a game's processes run from. */
function gameDir(g: KnownGame): string | null {
    if (g.installDir) return g.installDir;
    if (g.path.toLowerCase().endsWith(".exe")) return path.dirname(g.path);
    return null; // shortcuts: we can't tell where the game lives
}

/** Paths (ids) of the scanned games that currently have a process running from their install folder. */
export async function getRunningGames(_: IpcMainInvokeEvent): Promise<string[]> {
    if (!known.size) return [];
    const procs = (await runningProcesses()).filter(p => !LAUNCHER_EXE.test("\\" + p.name) && !(p.path && LAUNCHER_EXE.test(p.path)));
    if (!procs.length) return [];
    const withPath = procs.filter(p => p.path).map(p => p.path);
    const hiddenNames = new Set(procs.filter(p => !p.path).map(p => p.name));

    const running: string[] = [];
    for (const g of known.values()) {
        const dir = gameDir(g);
        if (!dir || path.parse(dir).root.toLowerCase() === path.resolve(dir).toLowerCase()) continue; // never a whole drive
        if (withPath.some(p => isInside(p, dir))) {
            running.push(g.path);
            continue;
        }
        if (hiddenNames.size) {
            const names = await exeNamesIn(dir);
            for (const n of hiddenNames) if (names.has(n)) {
                running.push(g.path);
                break;
            }
        }
    }
    return running;
}

export function showInFolder(_: IpcMainInvokeEvent, gamePath: string) {
    if (!known.has(gamePath)) return;
    if (gamePath.toLowerCase().endsWith(".exe") || /\.(lnk|url)$/i.test(gamePath)) shell.showItemInFolder(gamePath);
    else shell.openPath(gamePath);
}
