import { registerCommand } from "@vendetta/commands";
import { findByProps, findByStoreName } from "@vendetta/metro";
import { rawColors, semanticColors } from "@vendetta/ui";

const SelectedChannelStore = findByStoreName("SelectedChannelStore");
const BotMessages = findByProps("sendBotMessage");

let unregs: Array<() => void> = [];

function say(text: string, channelId?: string) {
    try {
        const id = channelId ?? SelectedChannelStore.getChannelId();
        if (!id) return;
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

// "#17181B", "#17181bff", "17181b" -> "17181b"
const norm = (v: any) => (typeof v === "string" ? v.toLowerCase().replace(/^#/, "").slice(0, 6) : "");

function resolver(): ((token: any) => any) | null {
    try {
        const mod = findByProps("colors", "meta");
        const ThemeStore = findByStoreName("ThemeStore");
        const fn = mod?.meta?.resolveSemanticColor;
        if (typeof fn !== "function") return null;
        return (token: any) => fn(ThemeStore.theme, token);
    } catch {
        return null;
    }
}

const LOOKS_LIKE_BG = /BACKGROUND|BG_|SURFACE|BASE|CHAT|PANEL|CARD|NESTED|FLOATING|CHANNEL|GUILD/;

export const onLoad = () => {
    unregs.push(
        registerCommand({
            name: "tokens",
            displayName: "tokens",
            description: "Find the color tokens behind a panel color (default colors: the grey panels of your DMs)",
            displayDescription: "Find the color tokens behind a panel color (default colors: the grey panels of your DMs)",
            applicationId: "-1",
            type: 1,
            inputType: 1,
            options: [
                {
                    name: "colors",
                    displayName: "colors",
                    description: "Hex colors to look for, separated by spaces (example: 17181b 111013 28272c)",
                    displayDescription: "Hex colors to look for, separated by spaces (example: 17181b 111013 28272c)",
                    type: 3,
                    required: false,
                },
            ],
            execute: (args: any[], ctx: any) => {
                const chat = ctx?.channel?.id;
                const arg = String(args.find((a) => a.name === "colors")?.value ?? "17181b 111013 28272c");
                const wanted = arg
                    .split(/[\s,]+/)
                    .map((h) => h.replace("#", "").toLowerCase())
                    .filter(Boolean);

                const out: string[] = [];

                // 1) raw palette entries with exactly these colors
                try {
                    const raw: Record<string, any> = (rawColors as any) ?? {};
                    out.push("**Raw colors**");
                    for (const w of wanted) {
                        const names = Object.keys(raw).filter((k) => norm(raw[k]) === w);
                        out.push(`#${w}: ${names.length ? names.join(", ") : "none"}`);
                    }
                } catch {
                    out.push("rawColors not available");
                }

                // 2) semantic tokens that currently resolve to these colors
                out.push("");
                out.push("**Semantic tokens**");
                try {
                    const tokens = Object.keys((semanticColors as any) ?? {});
                    const resolve = resolver();
                    if (!resolve) {
                        out.push("could not resolve token values on this version, showing background-like names only:");
                        out.push(tokens.filter((n) => LOOKS_LIKE_BG.test(n)).join(", "));
                    } else {
                        for (const w of wanted) {
                            const hits = tokens.filter((t) => {
                                try {
                                    return norm(resolve((semanticColors as any)[t])) === w;
                                } catch {
                                    return false;
                                }
                            });
                            out.push(`#${w}: ${hits.length ? hits.join(", ") : "none"}`);
                        }
                    }
                } catch {
                    out.push("semanticColors not available");
                }

                say(out.join("\n"), chat);
            },
        })
    );
};

export const onUnload = () => {
    unregs.forEach((u) => u());
    unregs = [];
};
