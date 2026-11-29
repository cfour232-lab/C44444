import { registerCommand } from "@vendetta/commands";
import { findByProps, findByStoreName } from "@vendetta/metro";
import { FluxDispatcher } from "@vendetta/metro/common";
import { before } from "@vendetta/patcher";

const UserStore = findByStoreName("UserStore");
const ChannelStore = findByStoreName("ChannelStore");
const GuildStore = findByStoreName("GuildStore");
const PermissionStore = findByStoreName("PermissionStore");
const VoiceStateStore = findByStoreName("VoiceStateStore");
const SelectedChannelStore = findByStoreName("SelectedChannelStore");
const RTC = findByStoreName("RTCConnectionStore");
const MediaEngineStore = findByStoreName("MediaEngineStore");
const BotMessages = findByProps("sendBotMessage");

const bit = (n: number) => BigInt(1) << BigInt(n);

// [name, bit index]
const PERMS: Array<[string, number]> = [
    ["Administrator", 3],
    ["View Channel", 10],
    ["Connect", 20],
    ["Speak", 21],
    ["Video / Stream", 9],
    ["Use Voice Activity", 25],
    ["Priority Speaker", 8],
    ["Mute Members", 22],
    ["Deafen Members", 23],
    ["Move Members", 24],
    ["Manage Channel", 4],
    ["Manage Permissions", 28],
    ["Create Invite", 0],
    ["Use Soundboard", 42],
    ["Use External Sounds", 45],
    ["Set Voice Status", 48],
    ["Send Voice Messages", 46],
    ["Use Activities", 39],
    ["Request to Speak", 32],
];

const TYPES: Record<number, string> = { 2: "Voice", 13: "Stage" };

let unregs: Array<() => void> = [];

// ---- discovery of the real ip/port -------------------------------------------------
// Voice events Discord dispatches while you connect (VOICE_SERVER_UPDATE, RTC_CONNECTION_STATE, ...).
// We keep the last payload of each so /vcinfo can look for ip/port fields in them.
const EVENT_RE = /RTC|VOICE_SERVER|MEDIA_ENGINE|VOICE_CONNECTION/;
const seenEvents = new Map<string, any>();

const WANT = /^(ip|address|port|hostname|endpoint|localaddress|remoteaddress|localip|remoteip|server|region)$/i;
const SKIP = /token|key|secret|password|auth/i; // never print anything that looks like a credential

function scan(obj: any, path: string, out: Set<string>, depth = 0, visited = new Set<any>()) {
    if (!obj || typeof obj !== "object" || depth > 4 || visited.has(obj)) return;
    visited.add(obj);
    let keys: string[] = [];
    try {
        keys = Object.keys(obj);
    } catch {
        return;
    }
    for (const k of keys.slice(0, 60)) {
        if (SKIP.test(k)) continue;
        let v: any;
        try {
            v = obj[k];
        } catch {
            continue;
        }
        if (WANT.test(k) && (typeof v === "string" || typeof v === "number")) out.add(`${path}${k}: ${v}`);
        else if (v && typeof v === "object") scan(v, `${path}${k}.`, out, depth + 1, visited);
    }
}

function getStats(conn: any): Promise<any> {
    return new Promise((resolve) => {
        let done = false;
        const finish = (v: any) => {
            if (!done) {
                done = true;
                resolve(v);
            }
        };
        setTimeout(() => finish(null), 1500);
        try {
            const r = conn.getStats?.((st: any) => finish(st));
            if (r && typeof r.then === "function") r.then(finish).catch(() => finish(null));
        } catch {
            finish(null);
        }
    });
}

async function connectionDetails(): Promise<string[]> {
    const found = new Set<string>();
    const debug: string[] = [];

    // 1) payloads of the voice events
    for (const [type, data] of seenEvents) scan(data, `${type}.`, found);
    debug.push(`events seen: ${seenEvents.size ? [...seenEvents.keys()].join(", ") : "none (leave and rejoin the VC, then run /vcinfo again)"}`);

    // 2) the media engine connection objects (+ their stats)
    try {
        const engine = MediaEngineStore?.getMediaEngine?.();
        const raw = engine?.connections;
        const conns: any[] = raw ? (Array.isArray(raw) ? raw : Array.from(raw.values?.() ?? raw)) : [];
        debug.push(`media engine connections: ${conns.length}`);
        for (const [i, c] of conns.entries()) {
            scan(c, `connection${i}.`, found);
            const stats = await getStats(c);
            if (stats) scan(stats, `connection${i}.stats.`, found);
            try {
                const names = new Set([...Object.keys(c), ...Object.getOwnPropertyNames(Object.getPrototypeOf(c) ?? {})]);
                debug.push(`connection${i} members: ${[...names].filter((n) => !SKIP.test(n)).slice(0, 40).join(", ")}`);
            } catch {}
        }
    } catch {
        debug.push("media engine: not available");
    }

    const out: string[] = ["", "**Connection details (best effort)**"];
    if (found.size) out.push([...found].slice(0, 40).join("\n"));
    else out.push("no ip/port field exposed to plugins on this Discord version");
    out.push(debug.join("\n"));
    return out;
}


function say(text: string, channelId?: string) {
    try {
        const id = channelId ?? SelectedChannelStore.getChannelId();
        if (!id) return;
        // keep every message under Discord's size limit
        let buf = "";
        for (const line of text.split("\n")) {
            if (buf.length + line.length + 1 > 1800) {
                BotMessages.sendBotMessage(id, buf);
                buf = "";
            }
            buf += line + "\n";
        }
        if (buf.trim()) BotMessages.sendBotMessage(id, buf);
    } catch {}
}

function call(obj: any, method: string, ...args: any[]) {
    try {
        const fn = obj?.[method];
        if (typeof fn !== "function") return undefined;
        const r = fn.apply(obj, args);
        return r === undefined || r === null ? fn.call(obj, "default") : r;
    } catch {
        return undefined;
    }
}

function hasPerm(n: number, channel: any): boolean | null {
    try {
        return !!PermissionStore.can(bit(n), channel);
    } catch {
        return null;
    }
}

async function resolveIPs(host: string): Promise<string[]> {
    try {
        const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=A`, {
            headers: { accept: "application/dns-json" },
        });
        const j = await r.json();
        return (j.Answer ?? []).filter((a: any) => a.type === 1).map((a: any) => a.data);
    } catch {
        return [];
    }
}

function memberLine(userId: string, st: any): string {
    const u = UserStore.getUser(userId);
    const flags: string[] = [];
    if (st.selfMute) flags.push("muted");
    if (st.selfDeaf) flags.push("deaf");
    if (st.mute) flags.push("server-muted");
    if (st.deaf) flags.push("server-deaf");
    if (st.selfStream) flags.push("streaming");
    if (st.selfVideo) flags.push("camera");
    if (st.suppress) flags.push("suppressed");
    return `${u?.username ?? userId}${flags.length ? " [" + flags.join(", ") + "]" : ""}`;
}

async function buildInfo(channelId: string): Promise<string> {
    const channel = ChannelStore.getChannel(channelId);
    if (!channel) return "Channel not found";

    const guild = channel.guild_id ? GuildStore.getGuild(channel.guild_id) : null;
    const parent = channel.parent_id ? ChannelStore.getChannel(channel.parent_id) : null;

    const out: string[] = [];

    // ---- channel ----
    out.push("**Channel**");
    out.push(`${channel.name ?? "DM call"} (${channel.id})`);
    out.push(`type: ${TYPES[channel.type] ?? channel.type} | server: ${guild?.name ?? "none"} | category: ${parent?.name ?? "none"}`);
    const extra: string[] = [];
    if (channel.bitrate) extra.push(`bitrate: ${Math.round(channel.bitrate / 1000)} kbps`);
    extra.push(`user limit: ${channel.userLimit || "none"}`);
    extra.push(`region: ${channel.rtcRegion ?? "auto"}`);
    if (channel.videoQualityMode) extra.push(`video quality: ${channel.videoQualityMode === 2 ? "720p" : "auto"}`);
    out.push(extra.join(" | "));

    // ---- voice server (only when you are connected to this channel) ----
    if (SelectedChannelStore.getVoiceChannelId() === channelId) {
        out.push("");
        out.push("**Voice server**");

        const rawHost = call(RTC, "getHostname");
        if (rawHost) {
            const [host, port] = String(rawHost).split(":");
            out.push(`hostname: ${host}`);
            out.push(`port: ${port ?? "443 (voice WebSocket)"}`);
            const ips = await resolveIPs(host);
            out.push(`IP: ${ips.length ? ips.join(", ") : "could not resolve"}`);
        } else {
            out.push("hostname: not available in this Discord version");
        }

        const state = call(RTC, "getState");
        const avg = call(RTC, "getAveragePing");
        const last = call(RTC, "getLastPing");
        const quality = call(RTC, "getQuality");
        const conn = call(RTC, "getRTCConnectionId");
        const parts: string[] = [];
        if (state !== undefined) parts.push(`state: ${state}`);
        if (avg !== undefined) parts.push(`avg ping: ${Math.round(Number(avg))} ms`);
        if (last !== undefined) parts.push(`last ping: ${last} ms`);
        if (quality !== undefined) parts.push(`quality: ${quality}`);
        if (parts.length) out.push(parts.join(" | "));
        if (conn) out.push(`connection id: ${conn}`);

        if (!rawHost && RTC) {
            const proto = Object.getPrototypeOf(RTC) ?? {};
            const names = Object.getOwnPropertyNames(proto).filter((n) => n.startsWith("get")).slice(0, 25);
            out.push(`(RTC store methods: ${names.join(", ")})`);
        }
        out.push(...(await connectionDetails()));
    }

    // ---- members ----
    let states: Record<string, any> = {};
    try {
        states = VoiceStateStore.getVoiceStatesForChannel(channelId) ?? {};
    } catch {}
    const ids = Object.keys(states);
    out.push("");
    out.push(`**Members (${ids.length})**`);
    out.push(ids.length ? ids.slice(0, 40).map((id) => memberLine(id, states[id])).join("\n") : "nobody");
    if (ids.length > 40) out.push(`... and ${ids.length - 40} more`);

    // ---- your permissions ----
    out.push("");
    out.push("**Your permissions here**");
    out.push(
        PERMS.map(([name, n]) => {
            const r = hasPerm(n, channel);
            return `${r === null ? "?" : r ? "✓" : "✗"} ${name}`;
        }).join("\n")
    );
    try {
        const raw = PermissionStore.getChannelPermissions?.(channel);
        if (raw !== undefined && raw !== null) out.push(`raw bitfield: ${raw.toString()}`);
    } catch {}

    return out.join("\n");
}

export const onLoad = () => {
    seenEvents.clear();
    // remember the last payload of every voice/RTC event (credentials are filtered out when printing)
    unregs.push(
        before("dispatch", FluxDispatcher, ([payload]: any[]) => {
            try {
                const t = payload?.type;
                if (typeof t === "string" && EVENT_RE.test(t)) seenEvents.set(t, payload);
            } catch {}
        })
    );

    unregs.push(
        registerCommand({
            name: "vcinfo",
            displayName: "vcinfo",
            description: "Info about a voice channel (default: the one you are in)",
            displayDescription: "Info about a voice channel (default: the one you are in)",
            applicationId: "-1",
            type: 1,
            inputType: 1,
            options: [
                {
                    name: "channel",
                    displayName: "channel",
                    description: "A voice channel (leave empty for the one you are in)",
                    displayDescription: "A voice channel (leave empty for the one you are in)",
                    type: 7,
                    required: false,
                },
            ],
            execute: async (args: any[], ctx: any) => {
                const chat = ctx?.channel?.id;
                const picked = args.find((a) => a.name === "channel")?.value;
                const channelId = picked ?? SelectedChannelStore.getVoiceChannelId();
                if (!channelId) return say("You are not in a voice channel. Join one or pick a channel: /vcinfo channel:...", chat);
                try {
                    say(await buildInfo(channelId), chat);
                } catch (e: any) {
                    say("vcinfo failed: " + String(e?.message ?? e), chat);
                }
            },
        })
    );
};

export const onUnload = () => {
    seenEvents.clear();
    unregs.forEach((u) => u());
    unregs = [];
};
