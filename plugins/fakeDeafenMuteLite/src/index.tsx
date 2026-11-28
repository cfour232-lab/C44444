import { registerCommand } from "@vendetta/commands";
import { findByProps, findByStoreName } from "@vendetta/metro";
import { FluxDispatcher } from "@vendetta/metro/common";

const ChannelStore = findByStoreName("ChannelStore");
const GuildChannelStore = findByStoreName("GuildChannelStore");
const PermissionStore = findByStoreName("PermissionStore");
const VoiceStateStore = findByStoreName("VoiceStateStore");
const UserStore = findByStoreName("UserStore");
const SelectedChannelStore = findByStoreName("SelectedChannelStore");
const RestAPI = findByProps("getAPIBaseURL", "get");
const BotMessages = findByProps("sendBotMessage");

const MOVE_MEMBERS = BigInt(16777216); // 1 << 24
const VOICE_TYPES = [2, 13]; // voice + stage

const STEP_DELAY_MS = 1500; // pause between moves so Discord does not rate-limit you
const MAX_PER_PASS = 15; // never move through more than this many channels in one pass
const MAX_ROUNDS = 3;

const running = new Map<string, { stop: boolean }>(); // guildId -> state
const drags = new Map<string, string>(); // guildId -> userId being dragged along with you
const dragTimers = new Map<string, any>();
let unregs: Array<() => void> = [];

function say(msg: string, channelId?: string) {
    try {
        const id = channelId ?? SelectedChannelStore.getChannelId();
        if (id) BotMessages.sendBotMessage(id, msg);
    } catch {}
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function can(perm: bigint, channel: any) {
    try {
        return !!PermissionStore.can(perm, channel);
    } catch {
        return false;
    }
}

function userVoiceChannelId(userId: string): string | null {
    try {
        return VoiceStateStore.getVoiceStateForUser?.(userId)?.channelId ?? null;
    } catch {
        return null;
    }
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
        if (!can(MOVE_MEMBERS, originalChannel)) {
            return reply("You don't have the Move Members permission for that channel");
        }

        const targets = voiceChannels(guildId)
            .filter((c) => c.id !== original && can(MOVE_MEMBERS, c))
            .slice(0, MAX_PER_PASS);
        if (!targets.length) return reply("No other voice channel where you can move people");

        const name = UserStore.getUser(userId)?.username ?? userId;
        reply(`Waking up ${name}... (/fi9stop to cancel)`);

        let moved = 0;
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
                } catch (e: any) {
                    if (e?.status === 429) {
                        reply("Rate limited by Discord, stopped");
                        break outer;
                    }
                    // 400/403 = they can't join that channel, just skip it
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

async function dragNow(guildId: string, userId: string, reply?: (m: string) => void) {
    if (running.has(guildId)) return; // a /fi9 wake-up is moving them right now

    const myChannelId = SelectedChannelStore.getVoiceChannelId();
    if (!myChannelId) return;
    const myChannel = ChannelStore.getChannel(myChannelId);
    if (!myChannel || myChannel.guild_id !== guildId) return;

    const theirChannelId = userVoiceChannelId(userId);
    if (!theirChannelId || theirChannelId === myChannelId) return;

    const theirChannel = ChannelStore.getChannel(theirChannelId);
    if (!theirChannel || theirChannel.guild_id !== guildId) return;

    if (!can(MOVE_MEMBERS, theirChannel) || !can(MOVE_MEMBERS, myChannel)) {
        reply?.("Can't drag: you need the Move Members permission in both channels");
        return;
    }

    try {
        await moveTo(guildId, userId, myChannelId);
    } catch (e: any) {
        if (e?.status === 429) reply?.("Rate limited by Discord, drag skipped");
        // 400/403: they can't join this channel, nothing to do
    }
}

function onVoiceStateUpdates({ voiceStates }: { voiceStates: any[] }) {
    if (!drags.size) return;
    const myId = UserStore.getCurrentUser()?.id;

    for (const { userId, channelId, oldChannelId, guildId } of voiceStates) {
        if (userId !== myId || !channelId || channelId === oldChannelId) continue;
        const target = guildId ? drags.get(guildId) : undefined;
        if (!target) continue;

        // wait a moment so quick channel hopping only drags once, to the last channel
        clearTimeout(dragTimers.get(guildId));
        dragTimers.set(
            guildId,
            setTimeout(() => {
                dragTimers.delete(guildId);
                if (drags.get(guildId) === target) dragNow(guildId, target);
            }, 600)
        );
    }
}

export const onLoad = () => {
    FluxDispatcher.subscribe("VOICE_STATE_UPDATES", onVoiceStateUpdates);

    unregs.push(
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
                const name = UserStore.getUser(userId)?.username ?? userId;
                reply(`Dragging ${name} with you (/undrag to stop)`);
                dragNow(guildId, userId, reply); // bring them to your current channel right away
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
                clearTimeout(dragTimers.get(guildId));
                dragTimers.delete(guildId);
                say("Stopped dragging", ctx?.channel?.id);
            },
        })
    );
};

export const onUnload = () => {
    FluxDispatcher.unsubscribe("VOICE_STATE_UPDATES", onVoiceStateUpdates);
    dragTimers.forEach((t) => clearTimeout(t));
    dragTimers.clear();
    drags.clear();
    running.forEach((s) => (s.stop = true));
    running.clear();
    unregs.forEach((u) => u());
    unregs = [];
};
