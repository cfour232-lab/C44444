import { registerCommand } from "@vendetta/commands";
import { findByProps, findByStoreName } from "@vendetta/metro";

const UserStore = findByStoreName("UserStore");
const ChannelStore = findByStoreName("ChannelStore");
const SelectedChannelStore = findByStoreName("SelectedChannelStore");
const RestAPI = findByProps("getAPIBaseURL", "get") ?? findByProps("get", "post", "del");
const BotMessages = findByProps("sendBotMessage");

const DELETE_GAP_MS = 700; // pause between two deletions so Discord does not rate-limit you
const DELETABLE_TYPES = [0, 19]; // normal message, reply

let running: { stop: boolean } | null = null;
let unregs: Array<() => void> = [];

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Local-only message (no showToast: it crashes ToastContainer on some builds)
function say(msg: string, channelId?: string) {
    try {
        const id = channelId ?? SelectedChannelStore.getChannelId();
        if (id) BotMessages.sendBotMessage(id, msg);
    } catch {}
}

async function dmChannelId(userId: string): Promise<string | null> {
    try {
        const known = ChannelStore.getDMFromUserId?.(userId);
        if (known) return known;
    } catch {}
    try {
        const res = await RestAPI.post({ url: "/users/@me/channels", body: { recipient_id: userId } });
        return res?.body?.id ?? null;
    } catch {
        return null;
    }
}

async function fetchPage(channelId: string, before?: string): Promise<any[]> {
    const res = await RestAPI.get({
        url: `/channels/${channelId}/messages?limit=100${before ? `&before=${before}` : ""}`,
    });
    return res?.body ?? [];
}

async function del(channelId: string, messageId: string, retry = true): Promise<boolean> {
    try {
        await RestAPI.del({ url: `/channels/${channelId}/messages/${messageId}` });
        return true;
    } catch (e: any) {
        if (e?.status === 429 && retry) {
            const s = Math.min(Number(e?.body?.retry_after ?? 1), 15);
            await sleep(s * 1000 + 100);
            return del(channelId, messageId, false);
        }
        if (e?.status === 404) return true; // already gone
        return false;
    }
}

async function purge(opts: { userId: string; amount: number; close: boolean; reply: (m: string) => void }) {
    const { userId, amount, close, reply } = opts;
    const state = { stop: false };
    running = state;

    try {
        const myId = UserStore.getCurrentUser()?.id;
        const name = UserStore.getUser(userId)?.username ?? userId;

        const channelId = await dmChannelId(userId);
        if (!channelId) return reply("Could not find your DM with that user");

        reply(`Deleting your messages with ${name}${amount ? ` (up to ${amount})` : " (all)"}... /purgestop to cancel`);

        let deleted = 0;
        let failed = 0;
        let before: string | undefined;
        let done = false;

        while (!done && !state.stop) {
            const page = await fetchPage(channelId, before);
            if (!page.length) break;
            before = page[page.length - 1].id;

            for (const m of page) {
                if (state.stop) break;
                if (m.author?.id !== myId || !DELETABLE_TYPES.includes(m.type)) continue;

                if (await del(channelId, m.id)) deleted++;
                else if (++failed >= 5) {
                    reply("Too many errors in a row, stopped");
                    done = true;
                    break;
                }

                if (amount && deleted >= amount) {
                    done = true;
                    break;
                }
                if (deleted > 0 && deleted % 50 === 0) reply(`${deleted} deleted so far...`);
                await sleep(DELETE_GAP_MS);
            }
            if (page.length < 100) break;
        }

        if (close && !state.stop) {
            try {
                await RestAPI.del({ url: `/channels/${channelId}` });
            } catch {}
        }
        reply(
            state.stop
                ? `Stopped. ${deleted} of your messages deleted.`
                : `Done. ${deleted} of your messages deleted${close ? " and the DM was closed" : ""}.`
        );
    } finally {
        running = null;
    }
}

export const onLoad = () => {
    unregs.push(
        registerCommand({
            name: "purge",
            displayName: "purge",
            description: "Delete YOUR OWN messages in your DM with a user (cannot be undone)",
            displayDescription: "Delete YOUR OWN messages in your DM with a user (cannot be undone)",
            applicationId: "-1",
            type: 1,
            inputType: 1,
            options: [
                {
                    name: "user",
                    displayName: "user",
                    description: "The person whose DM with you to clean",
                    displayDescription: "The person whose DM with you to clean",
                    type: 6,
                    required: true,
                },
                {
                    name: "amount",
                    displayName: "amount",
                    description: "How many of your messages to delete (0 = all, default 50)",
                    displayDescription: "How many of your messages to delete (0 = all, default 50)",
                    type: 4,
                    required: false,
                },
                {
                    name: "close_dm",
                    displayName: "close_dm",
                    description: "Also close the DM when done (removes it from your list)",
                    displayDescription: "Also close the DM when done (removes it from your list)",
                    type: 5,
                    required: false,
                },
                {
                    name: "confirm",
                    displayName: "confirm",
                    description: "Set to true to really delete. Without it nothing is deleted",
                    displayDescription: "Set to true to really delete. Without it nothing is deleted",
                    type: 5,
                    required: false,
                },
            ],
            execute: (args: any[], ctx: any) => {
                const chat = ctx?.channel?.id;
                const reply = (m: string) => say(m, chat);
                const get = (n: string) => args.find((a) => a.name === n)?.value;

                const userId = get("user");
                if (!userId) return reply("No user given");
                if (userId === UserStore.getCurrentUser()?.id) return reply("Pick someone else");
                if (running) return reply("A purge is already running, use /purgestop");

                const raw = get("amount");
                const amount = raw === undefined ? 50 : Math.max(0, Math.floor(Number(raw) || 0));
                const close = !!get("close_dm");
                const name = UserStore.getUser(userId)?.username ?? userId;

                if (!get("confirm")) {
                    return reply(
                        `Preview only, nothing deleted.\nThis would delete ${amount ? "up to " + amount : "ALL"} of YOUR messages in your DM with ${name}` +
                            `${close ? " and close the DM" : ""}. It cannot be undone and the other person's messages stay.\n` +
                            `Run the command again with confirm:true to do it.`
                    );
                }

                purge({ userId, amount, close, reply }).catch(() => reply("Something went wrong, stopped"));
            },
        }),
        registerCommand({
            name: "purgestop",
            displayName: "purgestop",
            description: "Stop the running purge",
            displayDescription: "Stop the running purge",
            applicationId: "-1",
            type: 1,
            inputType: 1,
            options: [],
            execute: (_args: any[], ctx: any) => {
                if (!running) return say("No purge running", ctx?.channel?.id);
                running.stop = true;
            },
        })
    );
};

export const onUnload = () => {
    if (running) running.stop = true;
    unregs.forEach((u) => u());
    unregs = [];
};
