import { Design } from '@valenced/discord/design'
import { ScrollView } from 'react-native'

interface Storage {
	platform: string
	autoReconnect: boolean
}

// Same values as the Vencord PlatformSpoofer plugin.
const PLATFORMS: Record<string, { label: string; browser: string }> = {
	desktop: { label: 'Desktop', browser: 'Discord Client' },
	web: { label: 'Web', browser: 'Chrome' },
	mobile: { label: 'Mobile', browser: 'Discord iOS' },
	console: { label: 'Console', browser: 'Discord Embedded' },
	vr: { label: 'VR', browser: 'Discord VR' },
}

const DEFAULTS: Storage = { platform: 'desktop', autoReconnect: true }

let current: Storage = { ...DEFAULTS }
let origSend: typeof WebSocket.prototype.send | undefined
let hook: ((this: any, data: any) => any) | undefined
let gatewaySocket: any = null
// True once an IDENTIFY went out with the spoofed platform.
let applied = false
let timers: ReturnType<typeof setInterval>[] = []

function reconnect(): boolean {
	try {
		if (!gatewaySocket) return false
		gatewaySocket.close(1000)
		return true
	} catch {
		return false
	}
}

export default plugin<{ jsonStorage: Storage }>({
	jsonStorage: { default: DEFAULTS, load: true },

	init({ plugin, cleanup }) {
		applied = false
		gatewaySocket = null

		// Keep the in-memory copy in sync with the storage file.
		plugin.api.jsonStorage.get().then(cache => {
			if (cache) current = { ...DEFAULTS, ...cache }
		})
		cleanup(
			plugin.api.jsonStorage.subscribe(() => {
				current = { ...DEFAULTS, ...plugin.api.jsonStorage.cache }
			}),
		)

		const send = WebSocket.prototype.send
		origSend = send
		hook = function (this: any, data: any) {
			try {
				if (typeof this?.url === 'string' && this.url.includes('gateway'))
					gatewaySocket = this

				// Op 2 is IDENTIFY, the packet that tells Discord what device you are.
				if (typeof data === 'string' && /^\s*\{\s*"op"\s*:\s*2\b/.test(data)) {
					const obj = JSON.parse(data)
					const props = obj?.d?.properties
					const browser = PLATFORMS[current.platform]?.browser
					if (props && browser) {
						props.browser = browser
						if ('$browser' in props) props.$browser = browser
						data = JSON.stringify(obj)
						applied = true
					}
				}
			} catch {
				// Not JSON or not relevant, send it untouched.
			}
			return send.call(this, data)
		}
		WebSocket.prototype.send = hook

		// Discord may have connected before this plugin loaded.
		// Reconnect once so the IDENTIFY goes through the hook.
		let tries = 0
		const t = setInterval(() => {
			tries++
			if (applied || tries > 20 || !current.autoReconnect) {
				clearInterval(t)
				return
			}
			if (gatewaySocket) {
				clearInterval(t)
				reconnect()
			}
		}, 3000)
		timers.push(t)
	},

	stop() {
		// Only undo the hook if nobody wrapped it after us.
		if (hook && origSend && WebSocket.prototype.send === hook)
			WebSocket.prototype.send = origSend
		for (const t of timers) clearInterval(t)
		timers = []
		hook = origSend = undefined
		gatewaySocket = null
	},

	SettingsComponent({ api }) {
		const storage = api.jsonStorage
		const state = (storage.use() ?? DEFAULTS) as Storage
		const platform = state.platform ?? DEFAULTS.platform

		return (
			<ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 48 }}>
				<Design.Stack spacing={16}>
					<Design.TableRowGroup
						title="Platform to show up as"
						description="Applies on the next connection. Use Reconnect below to apply it now."
					>
						{Object.entries(PLATFORMS).map(([key, p]) => (
							<Design.TableRow
								key={key}
								label={p.label}
								subLabel={`browser: ${p.browser}`}
								trailing={
									platform === key ? (
										<Design.TableRow.TrailingText text="Selected" />
									) : undefined
								}
								onPress={() => storage.set({ platform: key })}
							/>
						))}
					</Design.TableRowGroup>

					<Design.TableRowGroup title="Options">
						<Design.TableSwitchRow
							label="Reconnect on start if needed"
							subLabel="If Discord connected before the plugin loaded, reconnect once so the platform applies."
							value={state.autoReconnect ?? true}
							onValueChange={(v: boolean) => storage.set({ autoReconnect: v })}
						/>
					</Design.TableRowGroup>

					<Design.Button
						text="Reconnect now"
						variant="primary"
						onPress={() => {
							if (!reconnect()) {
								api.plugin.reportError(
									new Error('Gateway not seen yet, restart Discord instead'),
								)
							}
						}}
					/>
				</Design.Stack>
			</ScrollView>
		)
	},
})
