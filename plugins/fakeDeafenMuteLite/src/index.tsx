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

// BigInt() instead of 1n literals so the build target never chokes on them
const CONNECT = BigInt(1048576); // 1 << 20
const MOVE_MEMBERS = BigInt(16777216); // 1 << 24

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
        })
    );
};

export const onUnload = () => {
    if (origSend) WebSocket.prototype.send = origSend;
    FluxDispatcher.unsubscribe("VOICE_STATE_UPDATES", onVoiceStateUpdates);
    unregs.forEach((u) => u());
    unregs = [];
    fakeMute = false;
    fakeDeaf = false;
    followUserId = "";
    lastChannelId = undefined;
};
