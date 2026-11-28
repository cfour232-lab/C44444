import { registerCommand } from "@vendetta/commands";
import { findByProps, findByStoreName } from "@vendetta/metro";
import { FluxDispatcher, ReactNative } from "@vendetta/metro/common";
import { storage } from "@vendetta/plugin";
import { useProxy } from "@vendetta/storage";
import { Forms } from "@vendetta/ui/components";

const { ScrollView } = ReactNative;
const { FormSection, FormSwitchRow } = Forms;

const UserStore = findByStoreName("UserStore");
const ChannelStore = findByStoreName("ChannelStore");
const PermissionStore = findByStoreName("PermissionStore");
const VoiceStateStore = findByStoreName("VoiceStateStore");
const SelectedChannelStore = findByStoreName("SelectedChannelStore");
const VoiceActions = findByProps("selectVoiceChannel", "disconnect");
const BotMessages = findByProps("sendBotMessage");
const GuildChannelStore = findByStoreName("GuildChannelStore");
const RestAPI = findByProps("getAPIBaseURL", "get") ?? findByProps("patch", "post", "put");

// BigInt() instead of 1n literals so the build target never chokes on them
const CONNECT = BigInt(1048576); // 1 << 20
const MOVE_MEMBERS = BigInt(16777216); // 1 << 24

const VOICE_TYPES = [2, 13]; // voice + stage
const STEP_DELAY_MS = 1500; // pause between /fi9 moves so Discord does not rate-limit you
const MAX_PER_PASS = 15; // max channels in one /fi9 pass
const MAX_ROUNDS = 3;

const running = new Map<string, { stop: boolean }>(); // /fi9 per guild
const drags = new Map<string, string>(); // /drag: guildId -> userId (also saved in storage.drags)
const dragTimers = new Map<string, any>();
const lastDragAt = new Map<string, number>();
const DRAG_MIN_GAP_MS = 1500; // never move the same person more often than this
const tracked = new Map<string, string | null>(); // userId -> voice channel, kept from VOICE_STATE_UPDATES events
const failAt = new Map<string, number>();
const blockedUntil = new Map<string, number>();
let dragPoll: any;
let eventsSeen = 0;

let fakeMute = false;
let fakeDeaf = false;
let lastChannelId: string | null | undefined = undefined;
let origSend: typeof WebSocket.prototype.send;
let followUserId = "";
let unregs: Array<() => void> = [];

// Local-only message (only you see it). No showToast: it crashes ToastContainer on some builds.
function say(msg: string, channelId?: string) {
    try {
        const id = channelId ?? SelectedChannelStore.getChannelId();
        if (id) BotMessages.sendBotMessage(id, msg);
    } catch {}
}

let replyTo: string | undefined;
const note = (msg: string) => {
    if (replyTo || storage.notifyAuto) say(msg, replyTo);
};

function can(perm: bigint, channel: any) {
    try {
        return !!PermissionStore.can(perm, channel);
    } catch {
        return true; // if the check itself breaks, just try to join
    }
}

function getUserChannelId(userId: string): string | null {
    if (!userId) return null;
    try {
        const direct = VoiceStateStore.getVoiceStateForUser?.(userId);
        if (direct) return direct.channelId ?? null;
        const all = VoiceStateStore.getAllVoiceStates?.() ?? {};
        for (const users of Object.values<any>(all)) {
            if (users?.[userId]) return users[userId].channelId ?? null;
        }
    } catch {}
    return null;
}

function channelMemberCount(channelId: string): number | null {
    try {
        const states = VoiceStateStore.getVoiceStatesForChannel(channelId);
        return states ? Object.keys(states).length : null;
    } catch {
        return null;
    }
}

function triggerFollow(userChannelId: string | null = getUserChannelId(followUserId)) {
    if (!followUserId) return;
    const myChanId = SelectedChannelStore.getVoiceChannelId();

    if (userChannelId) {
        if (userChannelId === myChanId) return note("You are already in the same channel");

        const channel = ChannelStore.getChannel(userChannelId);
        if (!channel) return note("Unable to access the followed user's voice channel");

        // type 1 = DM call
        if (channel.type !== 1 && !can(CONNECT, channel)) {
            return note("Insufficient permissions to enter the voice channel");
        }

        const count = channelMemberCount(userChannelId);
        if (channel.userLimit && count !== null && count >= channel.userLimit && !can(MOVE_MEMBERS, channel)) {
            return note("Channel is full");
        }

        VoiceActions.selectVoiceChannel(userChannelId);
        note("Followed user into a new voice channel");
    } else if (myChanId) {
        if (storage.followLeave) {
            VoiceActions.disconnect();
            note("Followed user left, disconnected");
        } else {
            note("Followed user left, but not following disconnect");
        }
    } else {
        note("Followed user is not in a voice channel");
    }
}

function onVoiceStateUpdates({ voiceStates }: { voiceStates: any[] }) {
    if (!followUserId) return;
    const myId = UserStore.getCurrentUser()?.id;

    for (const { userId, channelId, oldChannelId } of voiceStates) {
        if (channelId === oldChannelId) continue;
        const isMe = userId === myId;

        // I got moved by someone -> go back
        if (storage.autoMoveBack && isMe && channelId && oldChannelId) {
            triggerFollow();
            continue;
        }

        // I disconnected -> rejoin
        if (storage.autoRejoin && isMe && !channelId && oldChannelId) {
            triggerFollow();
            continue;
        }

        // the followed user's channel was full and a spot just opened up
        if (
            storage.channelFull &&
            !isMe &&
            !channelId &&
            oldChannelId &&
            oldChannelId !== SelectedChannelStore.getVoiceChannelId()
        ) {
            const channel = ChannelStore.getChannel(oldChannelId);
            if (channel?.userLimit && !can(MOVE_MEMBERS, channel)) {
                const count = channelMemberCount(oldChannelId);
                if (count !== null && count === channel.userLimit - 1) {
                    const users = Object.keys(VoiceStateStore.getVoiceStatesForChannel(oldChannelId) ?? {});
                    if (users.includes(followUserId)) {
                        triggerFollow(oldChannelId);
                        continue;
                    }
                }
            }
        }

        if (userId !== followUserId) continue;

        if (channelId) triggerFollow(channelId); // joined or moved -> follow
        else if (oldChannelId) triggerFollow(null); // left -> disconnect (if enabled)
    }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function userVoiceChannelId(userId: string): string | null {
    try {
        const st = VoiceStateStore.getVoiceStateForUser?.(userId);
        if (st) return st.channelId ?? null;
    } catch {}
    try {
        const all = VoiceStateStore.getAllVoiceStates?.() ?? {};
        for (const users of Object.values<any>(all)) {
            if (users?.[userId]) return users[userId].channelId ?? null;
        }
    } catch {}
    return tracked.get(userId) ?? null;
}

function errText(e: any): string {
    return e?.body?.message ?? e?.message ?? (e?.status ? `HTTP ${e.status}` : String(e));
}

function voiceChannels(guildId: string): any[] {
    try {
        const all = ChannelStore.getMutableGuildChannelsForGuild(guildId);
        const list = Object.values<any>(all ?? {}).filter((c) => VOICE_TYPES.includes(c.type));
        if (list.length) return list.sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    } catch {}
    try {
        const r = GuildChannelStore.getChannels(guildId);
        return (r?.VOCAL ?? []).map((x: any) => x.channel);
    } catch {}
    return [];
}

async function moveTo(guildId: string, userId: string, channelId: string) {
    if (!RestAPI?.patch) throw new Error("RestAPI not found in this Discord version");
    return RestAPI.patch({
        url: `/guilds/${guildId}/members/${userId}`,
        body: { channel_id: channelId },
    });
}

async function wake(guildId: string, userId: string, rounds: number, reply: (m: string) => void) {
    const state = { stop: false };
    running.set(guildId, state);

    try {
        const original = userVoiceChannelId(userId);
        if (!original) return reply("That user is not in a voice channel");

        const originalChannel = ChannelStore.getChannel(original);
        if (!originalChannel || originalChannel.guild_id !== guildId) {
            return reply("That user is not in a voice channel of this server");
        }

        const targets = voiceChannels(guildId)
            .filter((c) => c.id !== original)
            .slice(0, MAX_PER_PASS);
        if (!targets.length) return reply("No other voice channel in this server");

        const name = UserStore.getUser(userId)?.username ?? userId;
        reply(`Waking up ${name}... (/fi9stop to cancel)`);

        let moved = 0;
        let fails = 0;
        outer: for (let r = 0; r < rounds; r++) {
            for (const ch of targets) {
                if (state.stop) break outer;
                if (!userVoiceChannelId(userId)) {
                    reply(`${name} left voice, stopped`);
                    return;
                }
                try {
                    await moveTo(guildId, userId, ch.id);
                    moved++;
                    fails = 0;
                } catch (e: any) {
                    if (e?.status === 429) {
                        reply("Rate limited by Discord, stopped");
                        break outer;
                    }
                    fails++;
                    if (moved === 0 && fails >= 3) {
                        reply(`Discord refused the move: ${errText(e)}`);
                        break outer;
                    }
                }
                await sleep(STEP_DELAY_MS);
            }
        }

        // put them back where they were
        if (userVoiceChannelId(userId)) {
            try {
                await moveTo(guildId, userId, original);
            } catch {}
        }
        reply(state.stop ? `Stopped after ${moved} moves, ${name} put back` : `Done, moved ${name} ${moved} times and put them back`);
    } finally {
        running.delete(guildId);
    }
}

function failNote(guildId: string, msg: string) {
    if (Date.now() - (failAt.get(guildId) ?? 0) < 30000) return;
    failAt.set(guildId, Date.now());
    say(msg);
}

// reply is given when you run /drag (explains every reason), automatic calls stay quiet
async function dragNow(guildId: string, userId: string, reply?: (m: string) => void) {
    if (running.has(guildId)) return; // a /fi9 wake-up is moving them right now
    if (!reply && (blockedUntil.get(guildId) ?? 0) > Date.now()) return;

    const myChannelId = SelectedChannelStore.getVoiceChannelId();
    if (!myChannelId) return reply?.("You are not in a voice channel yet, he will be dragged when you join one");
    const myChannel = ChannelStore.getChannel(myChannelId);
    if (!myChannel || myChannel.guild_id !== guildId) return reply?.("Your voice channel is in another server");

    const theirChannelId = userVoiceChannelId(userId);
    if (!theirChannelId) return reply?.("He is not in a voice channel right now, he will be dragged when he joins one");
    if (theirChannelId === myChannelId) return reply?.("He is already in your channel");
    const theirChannel = ChannelStore.getChannel(theirChannelId);
    if (!theirChannel || theirChannel.guild_id !== guildId) return reply?.("He is in a voice channel of another server");

    try {
        await moveTo(guildId, userId, myChannelId);
        blockedUntil.delete(guildId);
    } catch (e: any) {
        blockedUntil.set(guildId, Date.now() + 15000); // back off after a failure
        const msg = `Drag failed: ${errText(e)}`;
        if (reply) reply(msg);
        else failNote(guildId, msg);
    }
}

function scheduleDrag(guildId: string, target: string) {
    // debounce quick hopping + keep a minimum gap between moves
    clearTimeout(dragTimers.get(guildId));
    const wait = Math.max(600, DRAG_MIN_GAP_MS - (Date.now() - (lastDragAt.get(guildId) ?? 0)));
    dragTimers.set(
        guildId,
        setTimeout(() => {
            dragTimers.delete(guildId);
            if (drags.get(guildId) !== target) return;
            lastDragAt.set(guildId, Date.now());
            dragNow(guildId, target);
        }, wait)
    );
}

function onDragVoiceUpdates({ voiceStates }: { voiceStates: any[] }) {
    eventsSeen++;
    for (const v of voiceStates) tracked.set(v.userId, v.channelId ?? null);

    if (!drags.size) return;
    const myId = UserStore.getCurrentUser()?.id;

    for (const { userId, channelId, oldChannelId, guildId } of voiceStates) {
        if (!guildId || !channelId || channelId === oldChannelId) continue;
        const target = drags.get(guildId);
        if (!target) continue;

        if (userId === myId) {
            // I joined / switched channel -> bring them
            scheduleDrag(guildId, target);
        } else if (userId === target && channelId !== SelectedChannelStore.getVoiceChannelId()) {
            // they joined voice or went somewhere else -> bring them back to me
            scheduleDrag(guildId, target);
        }
    }
}

function Settings() {
    useProxy(storage);
    return (
        <ScrollView>
            <FormSection title="Follow user">
                <FormSwitchRow
                    label="Join right away when following"
                    subLabel="Move into their voice channel as soon as you run /follow"
                    value={storage.executeOnFollow}
                    onValueChange={(v: boolean) => (storage.executeOnFollow = v)}
                />
                <FormSwitchRow
                    label="Leave when they leave"
                    subLabel="Disconnect when the followed user disconnects"
                    value={storage.followLeave}
                    onValueChange={(v: boolean) => (storage.followLeave = v)}
                />
                <FormSwitchRow
                    label="Auto move back"
                    subLabel="Go back to their channel if someone moves you"
                    value={storage.autoMoveBack}
                    onValueChange={(v: boolean) => (storage.autoMoveBack = v)}
                />
                <FormSwitchRow
                    label="Auto rejoin"
                    subLabel="Rejoin their channel if you get disconnected"
                    value={storage.autoRejoin}
                    onValueChange={(v: boolean) => (storage.autoRejoin = v)}
                />
                <FormSwitchRow
                    label="Join when channel is no longer full"
                    subLabel="Take the free spot as soon as it opens"
                    value={storage.channelFull}
                    onValueChange={(v: boolean) => (storage.channelFull = v)}
                />
                <FormSwitchRow
                    label="Show messages for automatic follows"
                    subLabel="Local message in the current chat each time the plugin moves you"
                    value={storage.notifyAuto}
                    onValueChange={(v: boolean) => (storage.notifyAuto = v)}
                />
            </FormSection>
        </ScrollView>
    );
}

export const settings = Settings;

export const onLoad = () => {
    storage.executeOnFollow ??= true;
    storage.followLeave ??= false;
    storage.autoMoveBack ??= false;
    storage.autoRejoin ??= false;
    storage.channelFull ??= true;
    storage.notifyAuto ??= false;
    storage.drags ??= {};

    // /drag stays on after restarting the app
    drags.clear();
    for (const [g, u] of Object.entries<string>(storage.drags)) drags.set(g, u);
    for (const [g, u] of drags) setTimeout(() => dragNow(g, u), 2000);
    // safety net: even if a voice event is missed, check every 3 seconds
    clearInterval(dragPoll);
    dragPoll = setInterval(() => {
        for (const [g, u] of drags) dragNow(g, u);
    }, 3000);

    followUserId = "";
    lastChannelId = SelectedChannelStore.getVoiceChannelId() ?? null;
    origSend = WebSocket.prototype.send;

    WebSocket.prototype.send = function (data: any) {
        try {
            if (typeof data === "string" && data.includes('"op":4')) {
                const obj = JSON.parse(data);
                if (obj.op === 4 && obj.d) {
                    const switchingChannel = obj.d.channel_id !== lastChannelId;
                    lastChannelId = obj.d.channel_id;

                    if (!switchingChannel) {
                        // plain toggle of mute/deafen: swallow the "unmute/undeafen" packet
                        if (fakeDeaf && obj.d.self_deaf === false) return;
                        if (fakeMute && obj.d.self_mute === false) return;
                    } else if (obj.d.channel_id) {
                        // joining/switching channel (including via follow): keep the fake state
                        let changed = false;
                        if (fakeDeaf && obj.d.self_deaf === false) {
                            obj.d.self_deaf = true;
                            changed = true;
                        }
                        if (fakeMute && obj.d.self_mute === false) {
                            obj.d.self_mute = true;
                            changed = true;
                        }
                        if (changed) data = JSON.stringify(obj);
                    }
                }
            }
        } catch {
            // not JSON or not relevant, fall through
        }
        return origSend.call(this, data);
    };

    FluxDispatcher.subscribe("VOICE_STATE_UPDATES", onVoiceStateUpdates);
    FluxDispatcher.subscribe("VOICE_STATE_UPDATES", onDragVoiceUpdates);

    unregs.push(
        registerCommand({
            name: "fakemute",
            displayName: "fakemute",
            description: "Toggle fake mute: your mic keeps working while others see you as muted",
            displayDescription: "Toggle fake mute: your mic keeps working while others see you as muted",
            applicationId: "-1",
            type: 1,
            inputType: 1,
            options: [],
            execute: (_args: any[], ctx: any) => {
                fakeMute = !fakeMute;
                say(`Fake mute ${fakeMute ? "ON" : "OFF"}`, ctx?.channel?.id);
            },
        }),
        registerCommand({
            name: "fakedeafen",
            displayName: "fakedeafen",
            description: "Toggle fake deafen: you keep hearing while others see you as deafened",
            displayDescription: "Toggle fake deafen: you keep hearing while others see you as deafened",
            applicationId: "-1",
            type: 1,
            inputType: 1,
            options: [],
            execute: (_args: any[], ctx: any) => {
                fakeDeaf = !fakeDeaf;
                say(`Fake deafen ${fakeDeaf ? "ON" : "OFF"}`, ctx?.channel?.id);
            },
        }),
        registerCommand({
            name: "follow",
            displayName: "follow",
            description: "Follow a user: you always join the same voice channel as them",
            displayDescription: "Follow a user: you always join the same voice channel as them",
            applicationId: "-1",
            type: 1,
            inputType: 1,
            options: [
                {
                    name: "user",
                    displayName: "user",
                    description: "The user to follow",
                    displayDescription: "The user to follow",
                    type: 6,
                    required: true,
                },
            ],
            execute: (args: any[], ctx: any) => {
                const chan = ctx?.channel?.id;
                const id = args.find((a) => a.name === "user")?.value;
                if (!id) return say("No user given", chan);
                if (id === UserStore.getCurrentUser()?.id) return say("You can't follow yourself", chan);

                const same = followUserId === id;
                followUserId = id;
                const name = UserStore.getUser(id)?.username ?? id;

                replyTo = chan;
                try {
                    if (same) {
                        triggerFollow(); // /follow on the same user = manual trigger
                    } else {
                        say(`Following ${name}`, chan);
                        if (storage.executeOnFollow) triggerFollow();
                    }
                } finally {
                    replyTo = undefined;
                }
            },
        }),
        registerCommand({
            name: "unfollow",
            displayName: "unfollow",
            description: "Stop following the current user",
            displayDescription: "Stop following the current user",
            applicationId: "-1",
            type: 1,
            inputType: 1,
            options: [],
            execute: (_args: any[], ctx: any) => {
                if (!followUserId) return say("You are not following anyone", ctx?.channel?.id);
                followUserId = "";
                say("Unfollowed", ctx?.channel?.id);
            },
        }),
        registerCommand({
            name: "fi9",
            displayName: "fi9",
            description: "Move a person through the voice channels of this server to wake them up",
            displayDescription: "Move a person through the voice channels of this server to wake them up",
            applicationId: "-1",
            type: 1,
            inputType: 1,
            options: [
                {
                    name: "user",
                    displayName: "user",
                    description: "The person to wake up (must be in voice)",
                    displayDescription: "The person to wake up (must be in voice)",
                    type: 6,
                    required: true,
                },
                {
                    name: "rounds",
                    displayName: "rounds",
                    description: `How many times to go through the channels (1-${MAX_ROUNDS}, default 1)`,
                    displayDescription: `How many times to go through the channels (1-${MAX_ROUNDS}, default 1)`,
                    type: 4,
                    required: false,
                },
            ],
            execute: (args: any[], ctx: any) => {
                const chan = ctx?.channel?.id;
                const reply = (m: string) => say(m, chan);

                const guildId = ctx?.guild?.id ?? ctx?.channel?.guild_id;
                if (!guildId) return reply("Use this inside a server");

                const userId = args.find((a) => a.name === "user")?.value;
                if (!userId) return reply("No user given");
                if (userId === UserStore.getCurrentUser()?.id) return reply("You can't fi9 yourself");
                if (running.has(guildId)) return reply("A wake-up is already running here, use /fi9stop");

                const rounds = Math.min(
                    MAX_ROUNDS,
                    Math.max(1, Number(args.find((a) => a.name === "rounds")?.value) || 1)
                );

                wake(guildId, userId, rounds, reply).catch(() => reply("Something went wrong, stopped"));
            },
        }),
        registerCommand({
            name: "fi9stop",
            displayName: "fi9stop",
            description: "Cancel the running wake-up (the person is put back)",
            displayDescription: "Cancel the running wake-up (the person is put back)",
            applicationId: "-1",
            type: 1,
            inputType: 1,
            options: [],
            execute: (_args: any[], ctx: any) => {
                const guildId = ctx?.guild?.id ?? ctx?.channel?.guild_id;
                const s = guildId ? running.get(guildId) : undefined;
                if (!s) return say("No wake-up running", ctx?.channel?.id);
                s.stop = true;
            },
        }),
        registerCommand({
            name: "drag",
            displayName: "drag",
            description: "Drag a person with you: they are moved to every voice channel you join in this server",
            displayDescription: "Drag a person with you: they are moved to every voice channel you join in this server",
            applicationId: "-1",
            type: 1,
            inputType: 1,
            options: [
                {
                    name: "user",
                    displayName: "user",
                    description: "The person to drag along (must be in voice)",
                    displayDescription: "The person to drag along (must be in voice)",
                    type: 6,
                    required: true,
                },
            ],
            execute: (args: any[], ctx: any) => {
                const chan = ctx?.channel?.id;
                const reply = (m: string) => say(m, chan);

                const guildId = ctx?.guild?.id ?? ctx?.channel?.guild_id;
                if (!guildId) return reply("Use this inside a server");

                const userId = args.find((a) => a.name === "user")?.value;
                if (!userId) return reply("No user given");
                if (userId === UserStore.getCurrentUser()?.id) return reply("You can't drag yourself");

                drags.set(guildId, userId);
                storage.drags = { ...(storage.drags ?? {}), [guildId]: userId };
                const name = UserStore.getUser(userId)?.username ?? userId;
                reply(`Dragging ${name} with you, stays on until /undrag (even after restarting the app)`);
                dragNow(guildId, userId, reply); // bring them to your current channel right away
            },
        }),
        registerCommand({
            name: "dragdebug",
            displayName: "dragdebug",
            description: "Show why /drag does or does not work",
            displayDescription: "Show why /drag does or does not work",
            applicationId: "-1",
            type: 1,
            inputType: 1,
            options: [],
            execute: (_args: any[], ctx: any) => {
                const g = ctx?.guild?.id ?? ctx?.channel?.guild_id;
                const u = g ? drags.get(g) : undefined;
                const lines = [
                    `guild: ${g ?? "none"}`,
                    `dragging: ${u ?? "nobody"}`,
                    `me in voice: ${SelectedChannelStore.getVoiceChannelId() ?? "no"}`,
                    `him in voice: ${u ? userVoiceChannelId(u) ?? "no" : "-"}`,
                    `RestAPI.patch: ${typeof RestAPI?.patch}`,
                    `getVoiceStateForUser: ${typeof VoiceStateStore.getVoiceStateForUser}`,
                    `voice events seen: ${eventsSeen}`,
                    `blocked for: ${g ? Math.max(0, Math.round(((blockedUntil.get(g) ?? 0) - Date.now()) / 1000)) : 0}s`,
                ];
                say(lines.join("\n"), ctx?.channel?.id);
                if (g && u) dragNow(g, u, (m) => say(m, ctx?.channel?.id));
            },
        }),
        registerCommand({
            name: "undrag",
            displayName: "undrag",
            description: "Stop dragging the person along with you",
            displayDescription: "Stop dragging the person along with you",
            applicationId: "-1",
            type: 1,
            inputType: 1,
            options: [],
            execute: (_args: any[], ctx: any) => {
                const guildId = ctx?.guild?.id ?? ctx?.channel?.guild_id;
                if (!guildId || !drags.has(guildId)) return say("Not dragging anyone", ctx?.channel?.id);
                drags.delete(guildId);
                const rest = { ...(storage.drags ?? {}) };
                delete rest[guildId];
                storage.drags = rest;
                clearTimeout(dragTimers.get(guildId));
                dragTimers.delete(guildId);
                say("Stopped dragging", ctx?.channel?.id);
            },
        })
    );
};

export const onUnload = () => {
    if (origSend) WebSocket.prototype.send = origSend;
    FluxDispatcher.unsubscribe("VOICE_STATE_UPDATES", onVoiceStateUpdates);
    FluxDispatcher.unsubscribe("VOICE_STATE_UPDATES", onDragVoiceUpdates);
    clearInterval(dragPoll);
    dragTimers.forEach((t) => clearTimeout(t));
    dragTimers.clear();
    lastDragAt.clear();
    tracked.clear();
    blockedUntil.clear();
    failAt.clear();
    drags.clear(); // only memory: storage.drags is kept so it comes back on next load
    running.forEach((st) => (st.stop = true));
    running.clear();
    unregs.forEach((u) => u());
    unregs = [];
    fakeMute = false;
    fakeDeaf = false;
    followUserId = "";
    lastChannelId = undefined;
}; 
