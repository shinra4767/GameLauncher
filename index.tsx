/*
 * SPDX-License-Identifier: GPL-3.0-or-later
 *
 * GameLauncher – Vencord userplugin
 * Adds a "Games" entry to the DM list (right below "Friends"). It opens a Games page
 * in Discord's normal content area – where the Friends page lives – listing all
 * installed games, which you can start with one click.
 */

import * as DataStore from "@api/DataStore";
import { definePluginSettings } from "@api/Settings";
import ErrorBoundary from "@components/ErrorBoundary";
import definePlugin, { OptionType, PluginNative } from "@utils/types";
import { React, Tooltip, useEffect, useMemo, useState } from "@webpack/common";
import type { ComponentType, ReactElement, ReactNode } from "react";


import type { Game } from "./native";

const Native = VencordNative.pluginHelpers.GameLauncher as PluginNative<typeof import("./native")>;

const settings = definePluginSettings({
    autoDetect: {
        type: OptionType.BOOLEAN,
        description: "Automatically find installed games (Steam, Epic Games, Riot Games, GOG, Ubisoft Connect)",
        default: true,
        onChange: () => { gameCache = null; }
    },
    folders: {
        type: OptionType.STRING,
        multiline: true,
        description: "Extra game folders, one per line, for games the auto-detection doesn't find. Each sub-folder counts as one game; shortcuts (.lnk/.url/.exe) directly inside a folder are listed too.",
        placeholder: "C:\\Games\nD:\\Emulators",
        default: "",
        onChange: () => { gameCache = null; }
    },
    closeOnLaunch: {
        type: OptionType.BOOLEAN,
        description: "Go back to Friends after starting a game",
        default: false
    },
    trackPlaytime: {
        type: OptionType.BOOLEAN,
        description: "Track how long you play each game (checks once a minute which of your games are running – only while Discord is open)",
        default: true
    },
    lastPlayed: {
        type: OptionType.CUSTOM,
        description: "Last launch time per game (internal)",
        default: {} as Record<string, number>
    }
});

/* ------------------------------------------------------------------ */
/* Game list cache + scanning                                          */
/* ------------------------------------------------------------------ */

let gameCache: Game[] | null = null;
const iconCache: Record<string, string | null> = {};

const getFolders = () => settings.store.folders.split(/\r?\n/).map(s => s.trim()).filter(Boolean);

/** One scan at a time; callers share the running one. */
let runningScan: Promise<Game[]> | null = null;

function scan() {
    runningScan ??= Native.scanGames(getFolders(), settings.store.autoDetect)
        .then(games => (gameCache = games))
        .finally(() => { runningScan = null; });
    return runningScan;
}

/** Background rescan while Discord is running, so new installs show up without pressing anything. */
const RESCAN_INTERVAL = 10 * 60 * 1000;
let rescanTimer: ReturnType<typeof setInterval> | null = null;
let startupTimer: ReturnType<typeof setTimeout> | null = null;

/* ------------------------------------------------------------------ */
/* Playtime tracking                                                   */
/* ------------------------------------------------------------------ */

interface Playtime {
    /** seconds played in total */
    total: number;
    /** seconds played per local day, "YYYY-MM-DD" -> seconds */
    days: Record<string, number>;
}

const PLAYTIME_KEY = "GameLauncher_playtime";
const TRACK_INTERVAL = 60 * 1000;
const KEEP_DAYS = 120;

let playtime: Record<string, Playtime> = {};
/** game path -> when we first saw it running this session */
const runningSince = new Map<string, number>();
let lastTick = 0;
let trackTimer: ReturnType<typeof setInterval> | null = null;

const playtimeListeners = new Set<() => void>();
const notifyPlaytime = () => playtimeListeners.forEach(l => l());

function usePlaytimeVersion() {
    const [v, rerender] = useState(0);
    useEffect(() => {
        const l = () => rerender(x => x + 1);
        playtimeListeners.add(l);
        return () => void playtimeListeners.delete(l);
    }, []);
    return v;
}

const dayKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** The last 7 days, oldest first. */
function lastWeek() {
    const out: Date[] = [];
    for (let i = 6; i >= 0; i--) {
        const d = new Date();
        d.setHours(12, 0, 0, 0);
        d.setDate(d.getDate() - i);
        out.push(d);
    }
    return out;
}

const weekSeconds = (p: Playtime | undefined) => p ? lastWeek().reduce((s, d) => s + (p.days[dayKey(d)] ?? 0), 0) : 0;

function formatDuration(sec: number) {
    const min = Math.floor(sec / 60);
    if (min < 1) return "<1 min";
    if (min < 60) return `${min} min`;
    const h = Math.floor(min / 60);
    return h >= 100 || min % 60 === 0 ? `${h} h` : `${h} h ${min % 60} min`;
}

function addPlaytime(gamePath: string, sec: number) {
    if (sec <= 0) return;
    const p = playtime[gamePath] ??= { total: 0, days: {} };
    const day = dayKey(new Date());
    p.total += sec;
    p.days[day] = (p.days[day] ?? 0) + sec;
}

/** Once a minute: ask which games run and add the time since the last check. */
async function trackTick() {
    if (!settings.store.trackPlaytime || !gameCache) return;

    let now: number;
    let current: Set<string>;
    try {
        current = new Set(await Native.getRunningGames());
        now = Date.now();
    } catch {
        return;
    }

    // after sleep/hibernation the gap is huge – never count more than two intervals
    const elapsed = lastTick ? Math.min(now - lastTick, 2 * TRACK_INTERVAL) / 1000 : 0;
    lastTick = now;

    let changed = false;
    for (const gamePath of new Set([...current, ...runningSince.keys()])) {
        const was = runningSince.has(gamePath);
        const is = current.has(gamePath);
        // still running: the full gap; just started or just closed: on average half of it
        addPlaytime(gamePath, Math.round(was && is ? elapsed : elapsed / 2));

        if (is && !was) {
            runningSince.set(gamePath, now);
            settings.store.lastPlayed = { ...settings.store.lastPlayed, [gamePath]: now };
        } else if (!is && was) {
            runningSince.delete(gamePath);
        }
        changed = true;
    }

    if (changed) {
        notifyPlaytime();
        await DataStore.set(PLAYTIME_KEY, playtime);
    }
}

async function loadPlaytime() {
    playtime = (await DataStore.get<Record<string, Playtime>>(PLAYTIME_KEY)) ?? {};

    // drop daily entries older than KEEP_DAYS (the total stays)
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - KEEP_DAYS);
    const cutoffKey = dayKey(cutoff);
    for (const p of Object.values(playtime))
        for (const k of Object.keys(p.days)) if (k < cutoffKey) delete p.days[k];

    notifyPlaytime();
}

/* ------------------------------------------------------------------ */
/* "Games is selected" state, shared by the DM list entry and the page */
/* ------------------------------------------------------------------ */

let gamesOpen = false;
const listeners = new Set<() => void>();

function setGamesOpen(open: boolean) {
    if (gamesOpen === open) return;
    gamesOpen = open;
    listeners.forEach(l => l());
}

function useGamesOpen() {
    const [, rerender] = useState(0);
    useEffect(() => {
        const l = () => rerender(x => x + 1);
        listeners.add(l);
        return () => void listeners.delete(l);
    }, []);
    return gamesOpen;
}

/** Discord's own DM-list link component (the one "Friends" uses), grabbed by a patch. */
let LinkButton: ComponentType<any> | null = null;

/** Discord's Friends route (the page we take the place of). */
const FRIENDS_ROUTE = "/channels/@me";

/* ------------------------------------------------------------------ */
/* Styles                                                              */
/* ------------------------------------------------------------------ */

const CSS = `
.vc-gl-page {
    --gl-strong: var(--text-strong, var(--header-primary, #f2f3f5));
    --gl-text: var(--text-default, var(--text-normal, #dbdee1));
    --gl-muted: var(--text-muted, #949ba4);
    --gl-border: var(--border-subtle, rgba(255,255,255,.08));
    --gl-hover: var(--background-mod-subtle, var(--background-modifier-hover, rgba(255,255,255,.05)));
    --gl-selected: var(--background-mod-normal, var(--background-modifier-selected, rgba(255,255,255,.08)));
    --gl-icon: var(--interactive-icon-default, var(--interactive-normal, #b5bac1));
    --gl-icon-hover: var(--interactive-icon-hover, var(--interactive-hover, #dbdee1));

    flex:1; min-width:0; min-height:0; height:100%; display:flex; flex-direction:column;
    color:var(--gl-text); font-family:var(--font-primary, inherit);
}

/* header – same height and feel as the Friends header */
.vc-gl-header { height:48px; flex-shrink:0; display:flex; align-items:center; gap:8px; padding:0 8px 0 16px;
    border-bottom:1px solid var(--gl-border); }
.vc-gl-title { display:flex; align-items:center; gap:8px; font-weight:600; font-size:16px; color:var(--gl-strong); margin-right:4px; }
.vc-gl-title svg { color:var(--gl-icon); }
.vc-gl-divider { width:1px; height:24px; background:var(--gl-border); margin:0 8px; }
.vc-gl-tab { height:32px; padding:0 12px; border-radius:8px; border:none; background:none; cursor:pointer;
    font:500 15px var(--font-primary, inherit); color:var(--gl-muted); }
.vc-gl-tab:hover { color:var(--gl-text); background:var(--gl-hover); }
.vc-gl-tab.active { color:var(--gl-strong); background:var(--gl-selected); }
.vc-gl-spacer { flex:1; }
.vc-gl-icon-btn { display:flex; align-items:center; justify-content:center; width:32px; height:32px; border-radius:8px;
    border:none; background:none; color:var(--gl-icon); cursor:pointer; }
.vc-gl-icon-btn:hover { color:var(--gl-icon-hover); background:var(--gl-hover); }
.vc-gl-icon-btn:disabled { opacity:.5; cursor:default; }
.vc-gl-icon-btn.spinning svg { animation:vc-gl-spin 1s linear infinite; }
@keyframes vc-gl-spin { to { transform:rotate(360deg); } }

/* body */
.vc-gl-body { flex:1; min-height:0; overflow-y:auto; padding:16px 20px 24px 30px; }
.vc-gl-search-wrap { position:relative; margin:0 10px 20px 0; }
.vc-gl-search { width:100%; box-sizing:border-box; height:36px; padding:0 36px 0 12px; border-radius:8px; outline:none;
    border:1px solid var(--input-border-default, var(--gl-border));
    background:var(--input-background-default, var(--input-background, rgba(0,0,0,.2)));
    color:var(--gl-strong); font:400 15px var(--font-primary, inherit); }
.vc-gl-search::placeholder { color:var(--gl-muted); }
.vc-gl-search:focus { border-color:var(--border-focus, var(--brand-500, #5865f2)); }
.vc-gl-search-icon { position:absolute; right:10px; top:50%; transform:translateY(-50%); color:var(--gl-muted); pointer-events:none; display:flex; }

.vc-gl-section { color:var(--gl-muted); font-size:12px; font-weight:600; text-transform:uppercase; letter-spacing:.02em; margin:0 0 8px; }

/* rows – modelled on the Friends list */
.vc-gl-row { display:flex; align-items:center; gap:12px; height:62px; padding:0 10px; margin-right:10px; border-radius:8px;
    border-top:1px solid var(--gl-border); cursor:pointer; }
.vc-gl-row:hover { background:var(--gl-hover); border-top-color:transparent; }
.vc-gl-row:hover + .vc-gl-row { border-top-color:transparent; }
.vc-gl-icon { width:40px; height:40px; border-radius:10px; flex-shrink:0; display:flex; align-items:center; justify-content:center;
    background:var(--gl-selected); color:var(--gl-icon); object-fit:cover; }
img.vc-gl-icon { background:none; }
.vc-gl-info { flex:1; min-width:0; }
.vc-gl-name { color:var(--gl-strong); font-weight:600; font-size:16px; line-height:20px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.vc-gl-sub { color:var(--gl-muted); font-size:14px; line-height:18px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.vc-gl-actions { display:flex; gap:10px; }
.vc-gl-round { width:36px; height:36px; border-radius:50%; border:none; display:flex; align-items:center; justify-content:center; cursor:pointer;
    background:var(--background-base-lowest, var(--background-secondary, rgba(0,0,0,.25))); color:var(--gl-icon); }
.vc-gl-row:hover .vc-gl-round { background:var(--background-base-lower, rgba(0,0,0,.3)); }
.vc-gl-round:hover { color:var(--gl-icon-hover); }
.vc-gl-round.play:hover { color:var(--status-positive, #23a55a); }

/* playtime */
.vc-gl-playing { color:var(--status-positive, #23a55a); font-weight:500; }
.vc-gl-playing::before { content:""; display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:6px;
    background:currentColor; vertical-align:1px; }
.vc-gl-week { display:flex; align-items:flex-end; gap:2px; height:28px; margin-right:6px; flex-shrink:0; }
.vc-gl-week-col { width:8px; height:100%; display:flex; align-items:flex-end; }
.vc-gl-week-bar { width:100%; border-radius:4px 4px 0 0; background:var(--brand-500, #5865f2); }
.vc-gl-week-bar.zero { height:2px !important; border-radius:1px; background:var(--gl-border); }
.vc-gl-week-placeholder { width:${7 * 8 + 6 * 2}px; margin-right:6px; flex-shrink:0; }

.vc-gl-stats { display:flex; gap:12px; margin:0 10px 20px 0; }
.vc-gl-stat { flex:1; min-width:0; padding:12px 16px; border-radius:8px; border:1px solid var(--gl-border); }
.vc-gl-stat-label { color:var(--gl-muted); font-size:12px; font-weight:600; text-transform:uppercase; letter-spacing:.02em; }
.vc-gl-stat-value { color:var(--gl-strong); font-size:20px; font-weight:600; line-height:28px; margin-top:2px;
    white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.vc-gl-stat-hint { color:var(--gl-muted); font-size:13px; }

.vc-gl-section-row { display:flex; align-items:center; margin-right:10px; }
.vc-gl-section-row .vc-gl-section { flex:1; }
.vc-gl-sort { display:flex; gap:2px; margin-bottom:8px; }
.vc-gl-sort button { border:none; background:none; cursor:pointer; padding:2px 8px; border-radius:4px;
    color:var(--gl-muted); font:500 12px var(--font-primary, inherit); }
.vc-gl-sort button:hover { color:var(--gl-text); background:var(--gl-hover); }
.vc-gl-sort button.active { color:var(--gl-strong); background:var(--gl-selected); }

.vc-gl-empty { display:flex; flex-direction:column; align-items:center; justify-content:center; gap:12px; padding:80px 24px;
    color:var(--gl-muted); text-align:center; font-size:15px; line-height:1.5; }
.vc-gl-empty svg { color:var(--gl-icon); opacity:.6; }
.vc-gl-error { color:var(--text-feedback-critical, var(--text-danger, #f23f43)); margin:0 10px 12px 0; }
.vc-gl-link-fallback { display:flex; align-items:center; gap:12px; height:42px; padding:0 8px; margin:1px 8px; border-radius:8px;
    cursor:pointer; color:var(--channels-default, #949ba4); font-weight:500; font-size:16px; }
.vc-gl-link-fallback:hover, .vc-gl-link-fallback.selected { background:var(--background-mod-subtle, rgba(255,255,255,.06)); color:var(--text-strong, #f2f3f5); }
`;

/* ------------------------------------------------------------------ */
/* Icons                                                               */
/* ------------------------------------------------------------------ */

/** Accepts the props Discord passes to its own link icons (size, className, color). */
function ControllerIcon({ className, width = 20, height = 20 }: { className?: string; width?: number; height?: number; size?: string; color?: string; }) {
    return (
        <svg className={className} width={width} height={height} viewBox="0 0 24 24" fill="currentColor" aria-hidden>
            <path d="M7.5 6h9a5.5 5.5 0 0 1 5.4 6.5l-.9 4.8A2.6 2.6 0 0 1 16.5 18l-2-2h-5l-2 2a2.6 2.6 0 0 1-4.5-.7l-.9-4.8A5.5 5.5 0 0 1 7.5 6Zm0 3a.75.75 0 0 0-.75.75v1h-1a.75.75 0 0 0 0 1.5h1v1a.75.75 0 0 0 1.5 0v-1h1a.75.75 0 0 0 0-1.5h-1v-1A.75.75 0 0 0 7.5 9Zm8.75 1a1 1 0 1 0 0 2 1 1 0 0 0 0-2Zm-2 2a1 1 0 1 0 0 2 1 1 0 0 0 0-2Z" />
        </svg>
    );
}

const Icon = ({ d, size = 20 }: { d: string; size?: number; }) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden><path d={d} /></svg>
);

const PLAY = "M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5Z";
const FOLDER = "M3 6a2 2 0 0 1 2-2h4.2a2 2 0 0 1 1.4.6L12 6h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6Z";
const REFRESH = "M12 4a8 8 0 0 0-7.4 5h2.2A6 6 0 0 1 18 12h-3l4 4 4-4h-3a8 8 0 0 0-8-8Zm-6 8H3l4-4 4 4H8a6 6 0 0 0 9.2 3h2.2A8 8 0 0 1 6 12Z";
const SEARCH = "M15.6 14.2a7 7 0 1 0-1.4 1.4l4.9 4.9 1.4-1.4-4.9-4.9ZM10 15a5 5 0 1 1 0-10 5 5 0 0 1 0 10Z";

/* ------------------------------------------------------------------ */
/* DM list entry                                                       */
/* ------------------------------------------------------------------ */

function GamesLink() {
    const open = useGamesOpen();
    const onClick = () => setGamesOpen(true);

    if (LinkButton) return (
        <div>
            <LinkButton selected={open} route={FRIENDS_ROUTE} icon={ControllerIcon} text="Games" onClick={onClick} />
        </div>
    );

    // fallback if Discord changed its link component
    return (
        <div className={"vc-gl-link-fallback" + (open ? " selected" : "")} role="link" onClick={onClick}>
            <ControllerIcon /> Games
        </div>
    );
}

/**
 * Wraps Discord's Friends entry: un-highlights it while Games is open, and clicking it leaves the Games page.
 * (Our own component, so our hook never runs inside Discord's components.)
 */
function FriendsLinkWrapper({ children }: { children: ReactElement<{ selected?: boolean; }>; }) {
    const open = useGamesOpen();
    const link = open && React.isValidElement(children) ? React.cloneElement(children, { selected: false }) : children;
    return <div style={{ display: "contents" }} onClickCapture={() => setGamesOpen(false)}>{link}</div>;
}

/** Sits in front of Discord's Friends page and shows the Games page instead while Games is selected. */
function FriendsGate({ props, Original }: { props: any; Original: ComponentType<any>; }) {
    const open = useGamesOpen();
    return open
        ? <ErrorBoundary><GamesPage /></ErrorBoundary>
        : <Original {...props} />;
}

/* ------------------------------------------------------------------ */
/* Games page                                                          */
/* ------------------------------------------------------------------ */

const WEEKDAY = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "numeric" });

/** Tiny bar chart: time played on each of the last 7 days. `scaleMax` is shared by all rows so bars are comparable. */
function WeekBars({ p, scaleMax }: { p: Playtime; scaleMax: number; }) {
    return (
        <div className="vc-gl-week" aria-label="Playtime, last 7 days">
            {lastWeek().map(d => {
                const sec = p.days[dayKey(d)] ?? 0;
                return (
                    <Tooltip key={dayKey(d)} text={`${WEEKDAY.format(d)}: ${sec ? formatDuration(sec) : "not played"}`}>
                        {(tp: any) => (
                            // the hit target is the whole column, not just the (possibly tiny) bar
                            <div {...tp} className="vc-gl-week-col" onClick={e => e.stopPropagation()}>
                                <div
                                    className={"vc-gl-week-bar" + (sec ? "" : " zero")}
                                    style={{ height: `${Math.max(4, Math.round((sec / scaleMax) * 100))}%` }}
                                />
                            </div>
                        )}
                    </Tooltip>
                );
            })}
        </div>
    );
}

function GameRow({ game, onLaunch, scaleMax }: { game: Game; onLaunch(g: Game): void; scaleMax: number; }) {
    const [icon, setIcon] = useState<string | null | undefined>(iconCache[game.path]);

    useEffect(() => {
        if (icon !== undefined) return;
        let alive = true;
        Native.getIcon(game.path).then(i => {
            iconCache[game.path] = i;
            if (alive) setIcon(i);
        });
        return () => { alive = false; };
    }, [game.path]);

    const p = playtime[game.path];
    const since = runningSince.get(game.path);
    const last = settings.store.lastPlayed[game.path];
    const lastText = last ? `Last played ${new Date(last).toLocaleDateString()}` : null;
    const playedText = p?.total ? `${formatDuration(p.total)} played` : null;

    let sub: ReactNode;
    if (since) sub = <><span className="vc-gl-playing">Playing now</span> · {formatDuration((Date.now() - since) / 1000)}{playedText && ` · ${playedText}`}</>;
    else if (game.source === "Folder" && !playedText && !lastText) sub = game.path;
    else sub = [game.source === "Folder" ? null : game.source, playedText, lastText].filter(Boolean).join(" · ");

    return (
        <div className="vc-gl-row" onClick={() => onLaunch(game)}>
            {icon
                ? <img className="vc-gl-icon" src={icon} alt="" />
                : <div className="vc-gl-icon"><ControllerIcon /></div>}
            <div className="vc-gl-info">
                <div className="vc-gl-name">{game.name}</div>
                <div className="vc-gl-sub">{sub}</div>
            </div>
            {p && weekSeconds(p) > 0
                ? <WeekBars p={p} scaleMax={scaleMax} />
                : <div className="vc-gl-week-placeholder" />}
            <div className="vc-gl-actions">
                <Tooltip text="Show in folder">
                    {(p: any) => (
                        <button {...p} className="vc-gl-round" onClick={e => { e.stopPropagation(); Native.showInFolder(game.path); }}>
                            <Icon d={FOLDER} />
                        </button>
                    )}
                </Tooltip>
                <Tooltip text="Play">
                    {(p: any) => (
                        <button {...p} className="vc-gl-round play" onClick={e => { e.stopPropagation(); onLaunch(game); }}>
                            <Icon d={PLAY} />
                        </button>
                    )}
                </Tooltip>
            </div>
        </div>
    );
}

function GamesPage() {
    const [games, setGames] = useState<Game[] | null>(gameCache);
    const [query, setQuery] = useState("");
    const [tab, setTab] = useState("All");
    const [error, setError] = useState<string | null>(null);
    const [loading, setLoading] = useState(false);
    const [sort, setSort] = useState<"recent" | "played" | "name">("recent");
    const ptVersion = usePlaytimeVersion();

    async function rescan() {
        setLoading(true);
        setError(null);
        try {
            setGames(await scan());
        } catch (e) {
            setError(String(e));
        } finally {
            setLoading(false);
        }
    }

    // show the cached list instantly and refresh it in the background; leaving the page (e.g. to Nitro/Shop) deselects Games
    useEffect(() => {
        rescan();
        return () => setGamesOpen(false);
    }, []);

    async function launch(game: Game) {
        const err = await Native.launchGame(game.path);
        if (err) {
            setError(`Couldn't start ${game.name}: ${err}`);
            return;
        }
        settings.store.lastPlayed = { ...settings.store.lastPlayed, [game.path]: Date.now() };
        if (settings.store.closeOnLaunch) setGamesOpen(false);
    }

    // one tab per launcher that actually has games, like Friends' Online / All / Pending
    const tabs = useMemo(() => ["All", ...new Set((games ?? []).map(g => g.source))], [games]);

    const filtered = useMemo(() => {
        if (!games) return [];
        const q = query.trim().toLowerCase();
        const { lastPlayed } = settings.store;
        const key = (g: Game) =>
            sort === "played" ? playtime[g.path]?.total ?? 0
                : sort === "recent" ? lastPlayed[g.path] ?? 0
                    : 0;
        return games
            .filter(g => (tab === "All" || g.source === tab) && g.name.toLowerCase().includes(q))
            .sort((a, b) =>
                Number(runningSince.has(b.path)) - Number(runningSince.has(a.path)) // running games first
                || key(b) - key(a)
                || a.name.localeCompare(b.name));
    }, [games, query, tab, sort, ptVersion]);

    // shared scale for the 7-day bars + the summary cards
    const stats = useMemo(() => {
        let scaleMax = 0, week = 0, top: Game | null = null, topWeek = 0;
        const days = lastWeek().map(dayKey);
        for (const g of games ?? []) {
            const p = playtime[g.path];
            if (!p) continue;
            let w = 0;
            for (const d of days) {
                const s = p.days[d] ?? 0;
                w += s;
                scaleMax = Math.max(scaleMax, s);
            }
            week += w;
            if (w > topWeek) { topWeek = w; top = g; }
        }
        return { scaleMax: scaleMax || 1, week, top, topWeek };
    }, [games, ptVersion]);
    const playingNow = (games ?? []).filter(g => runningSince.has(g.path));

    const nothingToScan = !settings.store.autoDetect && getFolders().length === 0;

    let content: ReactNode;
    if (nothingToScan) content = (
        <div className="vc-gl-empty">
            <ControllerIcon width={48} height={48} />
            Auto-detection is off and no game folders are set.<br />Turn it on under Settings → Vencord → Plugins → GameLauncher.
        </div>
    );
    else if (!games) content = <div className="vc-gl-empty"><ControllerIcon width={48} height={48} />Looking for your games…</div>;
    else if (!filtered.length) content = (
        <div className="vc-gl-empty">
            <ControllerIcon width={48} height={48} />
            {query ? `No games matching "${query}".` : "No games found."}
        </div>
    );
    else content = <>
        {settings.store.trackPlaytime && stats.week > 0 && !query && (
            <div className="vc-gl-stats">
                <div className="vc-gl-stat">
                    <div className="vc-gl-stat-label">Played this week</div>
                    <div className="vc-gl-stat-value">{formatDuration(stats.week)}</div>
                </div>
                <div className="vc-gl-stat">
                    <div className="vc-gl-stat-label">Most played this week</div>
                    <div className="vc-gl-stat-value">{stats.top?.name ?? "–"}</div>
                    <div className="vc-gl-stat-hint">{formatDuration(stats.topWeek)}</div>
                </div>
                <div className="vc-gl-stat">
                    <div className="vc-gl-stat-label">Playing now</div>
                    <div className="vc-gl-stat-value">{playingNow.length ? playingNow.map(g => g.name).join(", ") : "–"}</div>
                </div>
            </div>
        )}
        <div className="vc-gl-section-row">
            <div className="vc-gl-section">{tab === "All" ? "All games" : tab} — {filtered.length}</div>
            <div className="vc-gl-sort">
                {([["recent", "Recent"], ["played", "Most played"], ["name", "A–Z"]] as const).map(([k, label]) => (
                    <button key={k} className={sort === k ? "active" : ""} onClick={() => setSort(k)}>{label}</button>
                ))}
            </div>
        </div>
        {filtered.map(g => <GameRow key={g.path} game={g} onLaunch={launch} scaleMax={stats.scaleMax} />)}
    </>;

    return (
        <main className="vc-gl-page" aria-label="Games">
            <div className="vc-gl-header">
                <div className="vc-gl-title"><ControllerIcon width={24} height={24} /> Games</div>
                <div className="vc-gl-divider" />
                {tabs.map(t => (
                    <button key={t} className={"vc-gl-tab" + (t === tab ? " active" : "")} onClick={() => setTab(t)}>{t}</button>
                ))}
                <div className="vc-gl-spacer" />
                <Tooltip text={loading ? "Scanning…" : "Rescan"}>
                    {(p: any) => (
                        <button {...p} className={"vc-gl-icon-btn" + (loading ? " spinning" : "")} onClick={rescan} disabled={loading || nothingToScan}>
                            <Icon d={REFRESH} />
                        </button>
                    )}
                </Tooltip>
            </div>

            <div className="vc-gl-body">
                <div className="vc-gl-search-wrap">
                    <input
                        className="vc-gl-search"
                        placeholder="Search"
                        autoFocus
                        value={query}
                        onChange={e => setQuery(e.currentTarget.value)}
                        onKeyDown={e => { if (e.key === "Enter" && filtered[0]) launch(filtered[0]); }}
                    />
                    <span className="vc-gl-search-icon"><Icon d={SEARCH} size={18} /></span>
                </div>
                {error && <div className="vc-gl-error">{error}</div>}
                {content}
            </div>
        </main>
    );
}

/* ------------------------------------------------------------------ */
/* Plugin                                                              */
/* ------------------------------------------------------------------ */

let styleEl: HTMLStyleElement | null = null;

export default definePlugin({
    name: "GameLauncher",
    description: "Adds a Games page below Friends that lists your installed games and starts them straight from Discord",
    authors: [{ name: "shinra4767", id: 0n }],
    settings,

    patches: [
        // DM list: add "Games" below "Friends", and un-highlight Friends while Games is open
        {
            find: '.FRIENDS},"friends"',
            replacement: [
                {
                    match: /\(0,(\i)\.jsx\)\((\i),\{selected:(\i)===(\i\.\i\.FRIENDS)\},"friends"\)/,
                    replace: '(0,$1.jsx)($self.FriendsLinkWrapper,{children:(0,$1.jsx)($2,{selected:$3===$4})},"friends"),(0,$1.jsx)($self.GamesLink,{},"vc-games")'
                },
                {
                    // grab Discord's own link component (used by Friends) so the Games entry looks identical
                    match: /(?<=\(0,\i\.jsx\)\()(\i\.\i)(?=,\{showHoverGradient:\i,onClick:\i,selected:\i,route:\i\.\i\.FRIENDS)/,
                    replace: "$self.setLinkButton($1)"
                }
            ]
        },
        // Friends page: rename the original component and put our gate in front of it,
        // so no hook of ours ever runs inside Discord's own component
        {
            find: ".ADD_FRIEND)},[",
            replacement: {
                match: /function (\i)\(e\)\{(?=let\{initialSection:\i\}=e,)/,
                replace: "function $1(e){return $self.renderFriendsGate(e,$1$vcOrig)}function $1$vcOrig(e){"
            }
        }
    ],

    // opening a DM or server leaves the Games page (channelId is empty when just going to Friends/Games)
    flux: {
        CHANNEL_SELECT({ channelId }: { channelId?: string; }) {
            if (channelId) setGamesOpen(false);
        }
    },

    setLinkButton(c: ComponentType<any>) {
        LinkButton = c;
        return c;
    },

    FriendsLinkWrapper,
    GamesLink: () => <ErrorBoundary noop><GamesLink /></ErrorBoundary>,
    renderFriendsGate: (props: any, Original: ComponentType<any>) => <FriendsGate props={props} Original={Original} />,

    start() {
        styleEl = document.createElement("style");
        styleEl.id = "vc-game-launcher-style";
        styleEl.textContent = CSS;
        document.head.appendChild(styleEl);

        // scan shortly after Discord starts (so the list is ready when you open it) and then every 10 minutes
        const backgroundScan = () => void scan().catch(() => { });
        startupTimer = setTimeout(backgroundScan, 5000);
        rescanTimer = setInterval(backgroundScan, RESCAN_INTERVAL);

        // playtime: once a minute check which games are running
        loadPlaytime().catch(() => { });
        trackTimer = setInterval(() => void trackTick(), TRACK_INTERVAL);
    },

    stop() {
        if (startupTimer) clearTimeout(startupTimer);
        if (rescanTimer) clearInterval(rescanTimer);
        if (trackTimer) clearInterval(trackTimer);
        startupTimer = rescanTimer = trackTimer = null;
        runningSince.clear();
        lastTick = 0;
        setGamesOpen(false);
        styleEl?.remove();
        styleEl = null;
        gameCache = null;
    }
});
