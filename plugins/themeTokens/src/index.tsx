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

const hex2 = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");

// any color format -> "rrggbb" (lowercase, alpha dropped), or "" if unknown
function norm(v: any): string {
    try {
        if (typeof v === "number") {
            // RN color ints are 0xAARRGGBB
            const n = v >>> 0;
            return hex2((n >> 16) & 255) + hex2((n >> 8) & 255) + hex2(n & 255);
        }
        if (typeof v !== "string") return "";
        const s = v.trim().toLowerCase();
        if (s.startsWith("#")) {
            const h = s.slice(1);
            if (h.length === 3) return h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
            return h.slice(0, 6);
        }
        const m = s.match(/rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/);
        if (m) return hex2(+m[1]) + hex2(+m[2]) + hex2(+m[3]);
    } catch {}
    return "";
}

// perceived brightness 0..255 of "rrggbb"
function brightness(h: string): number {
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    return 0.299 * r + 0.587 * g + 0.114 * b;
}

function resolver(): ((token: any) => any) | null {
    try {
        const mod = findByProps("colors", "meta");
        const ThemeStore = findByStoreName("ThemeStore");
        const fn = mod?.meta?.resolveSemanticColor;
        if (typeof fn !== "function") return null;
        return (token: any) => fn(ThemeStore?.theme ?? "dark", token);
    } catch {
        return null;
    }
}

const short = (v: any) => {
    try {
        const s = typeof v === "string" ? v : JSON.stringify(v);
        return String(s).slice(0, 60);
    } catch {
        return String(v);
    }
};

export const onLoad = () => {
    unregs.push(
        registerCommand({
            name: "tokens",
            displayName: "tokens",
            description: "Find the color tokens behind panels (default colors: the grey panels of your DMs)",
            displayDescription: "Find the color tokens behind panels (default colors: the grey panels of your DMs)",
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
                const arg = String(args.find((a) => a.name === "colors")?.value ?? "17181b 111013 28272c 121316 111215");
                const wanted = arg
                    .split(/[\s,]+/)
                    .map((h) => h.replace("#", "").toLowerCase())
                    .filter(Boolean);

                const out: string[] = [];
                const tokens = Object.keys((semanticColors as any) ?? {});
                const resolve = resolver();

                // 1) what a resolved token looks like on this version
                out.push("**Format check**");
                out.push(`tokens: ${tokens.length} | resolver: ${resolve ? "yes" : "NO"}`);
                if (resolve) {
                    for (const t of ["BACKGROUND_PRIMARY", "BACKGROUND_BASE_LOW", "BG_BASE_PRIMARY", "CHAT_BACKGROUND"]) {
                        if (!(semanticColors as any)[t]) continue;
                        try {
                            const v = resolve((semanticColors as any)[t]);
                            out.push(`${t} -> ${typeof v}: ${short(v)}`);
                        } catch (e: any) {
                            out.push(`${t} -> error`);
                        }
                    }
                }

                // 2) raw palette entries with exactly these colors
                out.push("");
                out.push("**Raw colors**");
                try {
                    const raw: Record<string, any> = (rawColors as any) ?? {};
                    for (const w of wanted) {
                        const names = Object.keys(raw).filter((k) => norm(raw[k]) === w);
                        out.push(`#${w}: ${names.length ? names.join(", ") : "none"}`);
                    }
                } catch {
                    out.push("rawColors not available");
                }

                // 3) semantic tokens that resolve to these colors
                out.push("");
                out.push("**Semantic tokens with these colors**");
                const dark: string[] = [];
                if (resolve) {
                    const byColor: Record<string, string[]> = {};
                    for (const t of tokens) {
                        try {
                            const h = norm(resolve((semanticColors as any)[t]));
                            if (!h) continue;
                            (byColor[h] ??= []).push(t);
                            if (brightness(h) < 45 && /BACKGROUND|BG_|SURFACE|BASE|CHAT|PANEL|CARD|NESTED|FLOATING|CHANNEL|GUILD|INPUT|MODIFIER|MOD_/.test(t)) {
                                dark.push(t);
                            }
                        } catch {}
                    }
                    for (const w of wanted) out.push(`#${w}: ${byColor[w]?.length ? byColor[w].join(", ") : "none"}`);
                }

                // 4) every dark background-like token (these are the ones to make transparent)
                out.push("");
                out.push(`**Dark background-like tokens (${dark.length})**`);
                out.push(dark.length ? dark.join(", ") : "none (resolver missing, showing names)");
                if (!dark.length) {
                    out.push(tokens.filter((n) => /BACKGROUND|BG_|SURFACE|BASE/.test(n)).slice(0, 150).join(", "));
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
