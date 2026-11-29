import { registerCommand } from "@vendetta/commands";
import { findByProps, findByStoreName } from "@vendetta/metro";
import { FluxDispatcher, React, ReactNative } from "@vendetta/metro/common";
import { storage } from "@vendetta/plugin";
import { useProxy } from "@vendetta/storage";
import { Forms } from "@vendetta/ui/components";

const { ScrollView, TextInput } = ReactNative;
const { FormSection, FormRow, FormSwitchRow } = Forms;

const UserStore = findByStoreName("UserStore");
const ChannelStore = findByStoreName("ChannelStore");
const SelectedChannelStore = findByStoreName("SelectedChannelStore");
const RestAPI = findByProps("getAPIBaseURL", "get") ?? findByProps("put", "patch", "post");
const BotMessages = findByProps("sendBotMessage");

type Target = { guildId: string; channelId: string }; // channelId "" = every channel of that guild

// gap = minimum time between two reactions in the SAME channel (different channels go out in parallel)
// perMin = safety cap for the whole plugin
const SPEEDS: Record<string, { gap: number; perMin: number; label: string }> = {
    normal: { gap: 400, perMin: 30, label: "Normal" },
    fast: { gap: 250, perMin: 60, label: "Fast" },
    turbo: { gap: 0, perMin: 120, label: "Turbo (instant, only Discord's 429 slows it down)" },
};

type Job = { channelId: string; messageId: string; emoji: string };
const done = new Set<string>(); // messageId:emoji already handled
const nextFree = new Map<string, number>(); // channelId -> earliest time for its next reaction
const sentAt: number[] = [];
const timers = new Set<any>();
let unregs: Array<() => void> = [];

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Local-only message (no showToast: it crashes ToastContainer on some builds)
function say(msg: string, channelId?: string) {
    try {
        const id = channelId ?? SelectedChannelStore.getChannelId();
        if (id) BotMessages.sendBotMessage(id, msg);
    } catch {}
}

const speed = () => SPEEDS[storage.speed] ?? SPEEDS.fast;

function targets(): Target[] {
    return storage.targets ?? [];
}

function matches(guildId: string | undefined, channelId: string): boolean {
    const g = guildId ?? "@me";
    return targets().some((t) => t.guildId === g && (!t.channelId || t.channelId === channelId));
}

function emojiParam(emoji: any): string | null {
    if (!emoji?.name) return null;
    return emoji.id ? `${encodeURIComponent(emoji.name)}:${emoji.id}` : encodeURIComponent(emoji.name);
}

async function send(job: Job, retry = true): Promise<void> {
    try {
        await RestAPI.put({
            url: `/channels/${job.channelId}/messages/${job.messageId}/reactions/${job.emoji}/@me?location=Message&type=0`,
        });
    } catch (e: any) {
        if (e?.status === 429 && retry) {
            const s = Math.min(Number(e?.body?.retry_after ?? 1), 10);
            nextFree.set(job.channelId, Date.now() + s * 1000 + 50); // slow this channel down, not the others
            await sleep(s * 1000 + 50);
            return send(job, false);
        }
    }
}

function enqueue(job: Job) {
    const key = `${job.messageId}:${job.emoji}`;
    if (done.has(key)) return;

    const sp = speed();
    const now = Date.now();
    while (sentAt.length && now - sentAt[0] > 60000) sentAt.shift();
    if (sentAt.length >= sp.perMin) return;

    // nothing waiting in this channel -> goes out right now, no timer, no queue
    const start = Math.max(now, nextFree.get(job.channelId) ?? 0);
    if (start - now > 8000) return; // too late to be useful
    nextFree.set(job.channelId, start + sp.gap);

    done.add(key);
    if (done.size > 500) done.delete(done.values().next().value as string);
    sentAt.push(now);

    if (start <= now) {
        send(job);
    } else {
        const t = setTimeout(() => {
            timers.delete(t);
            send(job);
        }, start - now);
        timers.add(t);
    }
}

// someone (a person or a bot) added a reaction -> add the same one
function onReactionAdd(p: any) {
    try {
        if (!storage.enabled || !p || p.optimistic) return;
        const myId = UserStore.getCurrentUser()?.id;
        if (p.userId === myId) return;
        if (!matches(p.guildId, p.channelId)) return;
        if (storage.botsOnly && UserStore.getUser(p.userId)?.bot !== true) return;

        const emoji = emojiParam(p.emoji);
        if (!emoji) return;
        enqueue({ channelId: p.channelId, messageId: p.messageId, emoji });
    } catch {}
}

// a new message that already arrives with reactions on it
function onMessageCreate(p: any) {
    try {
        if (!storage.enabled) return;
        const m = p?.message;
        if (!m?.reactions?.length) return;
        if (m.author?.id === UserStore.getCurrentUser()?.id) return;
        const channelId = p.channelId ?? m.channel_id;
        if (!matches(p.guildId ?? m.guild_id, channelId)) return;

        for (const r of m.reactions) {
            if (r.me) continue;
            const emoji = emojiParam(r.emoji);
            if (emoji) enqueue({ channelId, messageId: m.id, emoji });
        }
    } catch {}
}

function currentTarget(): Target | null {
    const channelId = SelectedChannelStore.getChannelId();
    if (!channelId) return null;
    const ch = ChannelStore.getChannel(channelId);
    return { guildId: ch?.guild_id ?? "@me", channelId };
}

function addTarget(t: Target): boolean {
    const list = targets();
    if (list.some((x) => x.guildId === t.guildId && x.channelId === t.channelId)) return false;
    storage.targets = [...list, t];
    return true;
}

function removeTarget(t: Target): boolean {
    const before = targets().length;
    storage.targets = targets().filter((x) => !(x.guildId === t.guildId && x.channelId === t.channelId));
    return targets().length !== before;
}

const label = (t: Target) => `guild ${t.guildId} / ${t.channelId ? "channel " + t.channelId : "all channels"}`;

function Settings() {
    useProxy(storage);
    const [guildId, setGuildId] = React.useState("");
    const [channelId, setChannelId] = React.useState("");

    const inputStyle = { color: "#ffffff", padding: 12, marginHorizontal: 16, marginVertical: 4, borderRadius: 8, backgroundColor: "#2b2d31" };

    return (
        <ScrollView>
            <FormSection title="AutoReact">
                <FormSwitchRow
                    label="Enabled"
                    value={storage.enabled}
                    onValueChange={(v: boolean) => (storage.enabled = v)}
                />
                <FormSwitchRow
                    label="Only copy reactions added by bots"
                    subLabel="Ignore reactions added by normal users"
                    value={storage.botsOnly}
                    onValueChange={(v: boolean) => (storage.botsOnly = v)}
                />
            </FormSection>

            <FormSection title="Speed">
                {Object.entries(SPEEDS).map(([key, s]) => (
                    <FormRow
                        key={key}
                        label={`${storage.speed === key ? "✓ " : ""}${s.label}`}
                        subLabel={`${s.gap} ms between reactions in a channel, max ${s.perMin} per minute`}
                        onPress={() => (storage.speed = key)}
                    />
                ))}
            </FormSection>

            <FormSection title="Add a channel">
                <TextInput
                    style={inputStyle}
                    placeholder="Guild ID"
                    placeholderTextColor="#888888"
                    keyboardType="numeric"
                    value={guildId}
                    onChangeText={setGuildId}
                />
                <TextInput
                    style={inputStyle}
                    placeholder="Channel ID (empty = every channel of the guild)"
                    placeholderTextColor="#888888"
                    keyboardType="numeric"
                    value={channelId}
                    onChangeText={setChannelId}
                />
                <FormRow
                    label="Add"
                    onPress={() => {
                        const g = guildId.trim();
                        if (!/^\d+$/.test(g) && g !== "@me") return;
                        const c = channelId.trim();
                        if (c && !/^\d+$/.test(c)) return;
                        addTarget({ guildId: g, channelId: c });
                        setGuildId("");
                        setChannelId("");
                    }}
                />
                <FormRow
                    label="Add the chat I'm looking at"
                    subLabel="Uses its guild id and channel id automatically"
                    onPress={() => {
                        const t = currentTarget();
                        if (t) addTarget(t);
                    }}
                />
            </FormSection>

            <FormSection title="Active channels (tap to remove)">
                {targets().length ? (
                    targets().map((t) => (
                        <FormRow key={`${t.guildId}/${t.channelId}`} label={label(t)} onPress={() => removeTarget(t)} />
                    ))
                ) : (
                    <FormRow label="None yet" />
                )}
            </FormSection>
        </ScrollView>
    );
}

export const settings = Settings;

const choice = (v: string) => ({ name: v, displayName: v, value: v });

export const onLoad = () => {
    storage.enabled ??= true;
    storage.botsOnly ??= false;
    storage.speed ??= "fast";
    storage.targets ??= [];
    done.clear();
    nextFree.clear();
    sentAt.length = 0;

    FluxDispatcher.subscribe("MESSAGE_REACTION_ADD", onReactionAdd);
    FluxDispatcher.subscribe("MESSAGE_CREATE", onMessageCreate);

    unregs.push(
        registerCommand({
            name: "autoreact",
            displayName: "autoreact",
            description: "AutoReact: add/remove a channel by guild id + channel id, change speed, turn on/off",
            displayDescription: "AutoReact: add/remove a channel by guild id + channel id, change speed, turn on/off",
            applicationId: "-1",
            type: 1,
            inputType: 1,
            options: [
                {
                    name: "action",
                    displayName: "action",
                    description: "add, remove, list, on or off (empty + guild/channel = add)",
                    displayDescription: "add, remove, list, on or off (empty + guild/channel = add)",
                    type: 3,
                    required: false,
                    choices: ["add", "remove", "list", "on", "off"].map(choice),
                },
                {
                    name: "guild",
                    displayName: "guild",
                    description: "Guild ID (empty = this server)",
                    displayDescription: "Guild ID (empty = this server)",
                    type: 3,
                    required: false,
                },
                {
                    name: "channel",
                    displayName: "channel",
                    description: "Channel ID (empty with a guild = every channel of that guild)",
                    displayDescription: "Channel ID (empty with a guild = every channel of that guild)",
                    type: 3,
                    required: false,
                },
                {
                    name: "speed",
                    displayName: "speed",
                    description: "normal, fast or turbo (instant)",
                    displayDescription: "normal, fast or turbo (instant)",
                    type: 3,
                    required: false,
                    choices: ["normal", "fast", "turbo"].map(choice),
                },
                {
                    name: "bots_only",
                    displayName: "bots_only",
                    description: "Only copy reactions added by bots",
                    displayDescription: "Only copy reactions added by bots",
                    type: 5,
                    required: false,
                },
            ],
            execute: (args: any[], ctx: any) => {
                const chat = ctx?.channel?.id;
                const get = (n: string) => args.find((a) => a.name === n)?.value;

                const guildArg = String(get("guild") ?? "").trim();
                const channelArg = String(get("channel") ?? "").trim();
                const speedArg = get("speed");
                const botsOnlyArg = get("bots_only");
                let action = String(get("action") ?? "").toLowerCase();
                if (!action && (guildArg || channelArg)) action = "add";

                const out: string[] = [];

                if (speedArg && SPEEDS[speedArg]) {
                    storage.speed = speedArg;
                    out.push(`Speed: ${speedArg}`);
                }
                if (botsOnlyArg !== undefined) {
                    storage.botsOnly = !!botsOnlyArg;
                    out.push(`Only bots: ${storage.botsOnly ? "ON" : "OFF"}`);
                }

                if (action === "add" || action === "remove") {
                    if (guildArg && !/^\d+$/.test(guildArg) && guildArg !== "@me") return say("guild must be a number id", chat);
                    if (channelArg && !/^\d+$/.test(channelArg)) return say("channel must be a number id", chat);

                    const curGuild = ctx?.guild?.id ?? ctx?.channel?.guild_id ?? "@me";
                    let g = guildArg;
                    const c = guildArg || channelArg ? channelArg : chat ?? "";
                    if (!g) g = channelArg ? ChannelStore.getChannel(channelArg)?.guild_id ?? curGuild : curGuild;

                    const t: Target = { guildId: g, channelId: c };
                    if (action === "add") out.push(addTarget(t) ? `Added: ${label(t)}` : `Already in the list: ${label(t)}`);
                    else out.push(removeTarget(t) ? `Removed: ${label(t)}` : `Not in the list: ${label(t)}`);
                } else if (action === "on") {
                    storage.enabled = true;
                    out.push("AutoReact ON");
                } else if (action === "off") {
                    storage.enabled = false;
                    out.push("AutoReact OFF");
                }

                if (action === "list" || !out.length) {
                    out.push(
                        `AutoReact is ${storage.enabled ? "ON" : "OFF"} | speed: ${storage.speed} | only bots: ${storage.botsOnly ? "yes" : "no"}`
                    );
                    out.push(targets().length ? targets().map(label).join("\n") : "no channels yet");
                }
                say(out.join("\n"), chat);
            },
        })
    );
};

export const onUnload = () => {
    FluxDispatcher.unsubscribe("MESSAGE_REACTION_ADD", onReactionAdd);
    FluxDispatcher.unsubscribe("MESSAGE_CREATE", onMessageCreate);
    timers.forEach((t) => clearTimeout(t));
    timers.clear();
    unregs.forEach((u) => u());
    unregs = [];
    done.clear();
    nextFree.clear();
    sentAt.length = 0;
}; 
