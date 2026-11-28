import { registerCommand } from "@vendetta/commands";
import { findByProps, findByStoreName } from "@vendetta/metro";
import { ReactNative } from "@vendetta/metro/common";
import { storage } from "@vendetta/plugin";
import { useProxy } from "@vendetta/storage";
import { Forms } from "@vendetta/ui/components";

const { ScrollView } = ReactNative;
const { FormSection, FormRow, FormSwitchRow } = Forms;

const SelectedChannelStore = findByStoreName("SelectedChannelStore");
const BotMessages = findByProps("sendBotMessage");

// same values as the Vencord PlatformSpoofer plugin
const PLATFORMS: Record<string, { label: string; browser: string }> = {
    desktop: { label: "Desktop", browser: "Discord Client" },
    web: { label: "Web", browser: "Chrome" },
    mobile: { label: "Mobile", browser: "Discord iOS" },
    console: { label: "Console", browser: "Discord Embedded" },
    vr: { label: "VR", browser: "Discord VR" },
};

let origSend: typeof WebSocket.prototype.send;
let hook: any;
let gatewaySocket: any = null;
let applied = false; // true once an IDENTIFY went out with the spoofed platform
let timers: any[] = [];
let unregs: Array<() => void> = [];

// Local-only message (no showToast: it crashes ToastContainer on some builds)
function say(msg: string, channelId?: string) {
    try {
        const id = channelId ?? SelectedChannelStore.getChannelId();
        if (id) BotMessages.sendBotMessage(id, msg);
    } catch {}
}

function reconnect(): boolean {
    try {
        if (!gatewaySocket) return false;
        gatewaySocket.close(1000);
        return true;
    } catch {
        return false;
    }
}

function Settings() {
    useProxy(storage);
    return (
        <ScrollView>
            <FormSection title="Platform to show up as">
                {Object.entries(PLATFORMS).map(([key, p]) => (
                    <FormRow
                        key={key}
                        label={`${storage.platform === key ? "✓ " : ""}${p.label}`}
                        subLabel={`browser: ${p.browser}`}
                        onPress={() => (storage.platform = key)}
                    />
                ))}
            </FormSection>
            <FormSection title="Options">
                <FormSwitchRow
                    label="Reconnect on start if needed"
                    subLabel="If Discord connected before the plugin loaded, reconnect once so the platform applies"
                    value={storage.autoReconnect}
                    onValueChange={(v: boolean) => (storage.autoReconnect = v)}
                />
            </FormSection>
        </ScrollView>
    );
}

export const settings = Settings;

export const onLoad = () => {
    storage.platform ??= "desktop";
    storage.autoReconnect ??= true;
    applied = false;
    gatewaySocket = null;

    origSend = WebSocket.prototype.send;
    hook = function (this: any, data: any) {
        try {
            if (typeof this?.url === "string" && this.url.includes("gateway")) gatewaySocket = this;

            // op 2 = IDENTIFY, the packet that tells Discord what device you are
            if (typeof data === "string" && /^\s*\{\s*"op"\s*:\s*2\b/.test(data)) {
                const obj = JSON.parse(data);
                const props = obj?.d?.properties;
                const browser = PLATFORMS[storage.platform]?.browser;
                if (props && browser) {
                    props.browser = browser;
                    if ("$browser" in props) props.$browser = browser;
                    data = JSON.stringify(obj);
                    applied = true;
                }
            }
        } catch {
            // not JSON or not relevant, send it untouched
        }
        return origSend.call(this, data);
    };
    WebSocket.prototype.send = hook;

    // Discord probably connected before this plugin loaded: reconnect once so the IDENTIFY goes through the hook
    if (storage.autoReconnect) {
        let tries = 0;
        const t = setInterval(() => {
            tries++;
            if (applied || tries > 20) return clearInterval(t);
            if (gatewaySocket) {
                clearInterval(t);
                reconnect();
            }
        }, 3000);
        timers.push(t);
    }

    unregs.push(
        registerCommand({
            name: "platform",
            displayName: "platform",
            description: "Choose which platform you show up as (applies on the next connection)",
            displayDescription: "Choose which platform you show up as (applies on the next connection)",
            applicationId: "-1",
            type: 1,
            inputType: 1,
            options: [
                {
                    name: "type",
                    displayName: "type",
                    description: "desktop, web, mobile, console or vr",
                    displayDescription: "desktop, web, mobile, console or vr",
                    type: 3,
                    required: false,
                    choices: Object.entries(PLATFORMS).map(([value, p]) => ({
                        name: p.label,
                        displayName: p.label,
                        value,
                    })),
                },
            ],
            execute: (args: any[], ctx: any) => {
                const chan = ctx?.channel?.id;
                const value = String(args.find((a) => a.name === "type")?.value ?? "").toLowerCase();

                if (!value) {
                    return say(`Current platform: ${PLATFORMS[storage.platform]?.label ?? storage.platform}`, chan);
                }
                if (!PLATFORMS[value]) return say("Use one of: desktop, web, mobile, console, vr", chan);

                storage.platform = value;
                say(`Platform set to ${PLATFORMS[value].label}. Run /reconnect (or restart Discord) to apply it`, chan);
            },
        }),
        registerCommand({
            name: "reconnect",
            displayName: "reconnect",
            description: "Reconnect to Discord's gateway so the chosen platform is applied",
            displayDescription: "Reconnect to Discord's gateway so the chosen platform is applied",
            applicationId: "-1",
            type: 1,
            inputType: 1,
            options: [],
            execute: (_args: any[], ctx: any) => {
                const chan = ctx?.channel?.id;
                if (reconnect()) say("Reconnecting...", chan);
                else say("Gateway connection not seen yet, fully restart Discord instead", chan);
            },
        })
    );
};

export const onUnload = () => {
    // only undo our hook if nobody wrapped it after us
    if (hook && WebSocket.prototype.send === hook) WebSocket.prototype.send = origSend;
    timers.forEach((t) => clearInterval(t));
    timers = [];
    unregs.forEach((u) => u());
    unregs = [];
    gatewaySocket = null;
};
