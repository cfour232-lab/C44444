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

const MIN_GAP_MS = 260; // Discord allows roughly 1 reaction every 0.25s, going faster only gets rate limited
const MAX_QUEUE = 30;
const MAX_PER_MINUTE = 40;

type Job = { channelId: string; messageId: string; emoji: string };
const queue: Job[] = [];
const done = new Set<string>(); // messageId:emoji already handled
const sentAt: number[] = [];
let busy = false;
let lastAt = 0;
let unregs: Array<() => void> = [];

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Local-only message (no showToast: it crashes ToastContainer on some builds)
function say(msg: string, channelId?: string) {
    try {
        const id = channelId ?? SelectedChannelStore.getChannelId();
        if (id) BotMessages.sendBotMessage(id, msg);
    } catch {}
}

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
            const s = Number(e?.body?.retry_after ?? 1);
            await sleep(Math.min(s, 10) * 1000 + 50);
            return send(job, false);
        }
    }
}

async function pump() {
    if (busy) return;
    busy = true;
    try {
        while (queue.length) {
            const job = queue.shift()!;
            const wait = MIN_GAP_MS - (Date.now() - lastAt);
            if (wait > 0) await sleep(wait);
            lastAt = Date.now();
            await send(job);
        }
    } finally {
        busy = false;
    }
}

function enqueue(job: Job) {
    const key = `${job.messageId}:${job.emoji}`;
    if (done.has(key)) return;

    const now = Date.now();
    while (sentAt.length && now - sentAt[0] > 60000) sentAt.shift();
    if (sentAt.length >= MAX_PER_MINUTE || queue.length >= MAX_QUEUE) return;

    done.add(key);
    if (done.size > 500) done.delete(done.values().next().value as string);
    sentAt.push(now);

    queue.push(job);
    pump();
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

function removeTarget(t: Target) {
    storage.targets = targets().filter((x) => !(x.guildId === t.guildId && x.channelId === t.channelId));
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

export const onLoad = () => {
    storage.enabled ??= true;
    storage.botsOnly ??= false;
    storage.targets ??= [];
    done.clear();
    queue.length = 0;

    FluxDispatcher.subscribe("MESSAGE_REACTION_ADD", onReactionAdd);
    FluxDispatcher.subscribe("MESSAGE_CREATE", onMessageCreate);

    unregs.push(
        registerCommand({
            name: "autoreact",
            displayName: "autoreact",
            description: "Manage AutoReact (here = add this channel, remove, list, on, off)",
            displayDescription: "Manage AutoReact (here = add this channel, remove, list, on, off)",
            applicationId: "-1",
            type: 1,
            inputType: 1,
            options: [
                {
                    name: "action",
                    displayName: "action",
                    description: "here, remove, list, on or off",
                    displayDescription: "here, remove, list, on or off",
                    type: 3,
                    required: true,
                    choices: ["here", "remove", "list", "on", "off"].map((v) => ({ name: v, displayName: v, value: v })),
                },
            ],
            execute: (args: any[], ctx: any) => {
                const chat = ctx?.channel?.id;
                const action = String(args.find((a) => a.name === "action")?.value ?? "").toLowerCase();
                const here: Target = {
                    guildId: ctx?.guild?.id ?? ctx?.channel?.guild_id ?? "@me",
                    channelId: chat ?? "",
                };

                switch (action) {
                    case "here":
                        return say(addTarget(here) ? `Added: ${label(here)}` : "This channel is already in the list", chat);
                    case "remove":
                        removeTarget(here);
                        return say(`Removed: ${label(here)}`, chat);
                    case "list":
                        return say(
                            `AutoReact is ${storage.enabled ? "ON" : "OFF"}\n` +
                                (targets().length ? targets().map(label).join("\n") : "no channels yet"),
                            chat
                        );
                    case "on":
                        storage.enabled = true;
                        return say("AutoReact ON", chat);
                    case "off":
                        storage.enabled = false;
                        return say("AutoReact OFF", chat);
                    default:
                        return say("Use: here, remove, list, on or off", chat);
                }
            },
        })
    );
};

export const onUnload = () => {
    FluxDispatcher.unsubscribe("MESSAGE_REACTION_ADD", onReactionAdd);
    FluxDispatcher.unsubscribe("MESSAGE_CREATE", onMessageCreate);
    unregs.forEach((u) => u());
    unregs = [];
    queue.length = 0;
    done.clear();
};
