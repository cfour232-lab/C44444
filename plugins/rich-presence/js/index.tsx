import { Design } from '@valenced/discord/design'
import { Dispatcher } from '@valenced/discord/common/flux'
import { onFluxEventDispatched } from '@valenced/discord/flux'
import { lookupModule } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { useState } from 'react'
import { ScrollView } from 'react-native'

interface Storage {
	// True = apply on start and after every reconnect.
	enabled: boolean
	type: number
	name: string
	details: string
	state: string
	largeImage: string
	largeText: string
	smallImage: string
	smallText: string
	// Needed only to show images (see the hint in the settings).
	appId: string
	timer: boolean
	btn1Label: string
	btn1Url: string
	btn2Label: string
	btn2Url: string
	streamUrl: string
}

const DEFAULTS: Storage = {
	enabled: false,
	type: 0,
	name: '',
	details: '',
	state: '',
	largeImage: '',
	largeText: '',
	smallImage: '',
	smallText: '',
	appId: '',
	timer: true,
	btn1Label: '',
	btn1Url: '',
	btn2Label: '',
	btn2Url: '',
	streamUrl: '',
}

const TYPES: Array<[number, string]> = [
	[0, 'Playing'],
	[1, 'Streaming'],
	[2, 'Listening to'],
	[3, 'Watching'],
	[5, 'Competing in'],
]

const SOCKET_ID = 'C4RichPresence'

let current: Storage = { ...DEFAULTS }
let status = 'not applied'
// Keeps the timer from restarting every time the presence is re-applied.
let startedAt = 0
let applied = false
const assetCache = new Map<string, string>()
const listeners = new Set<() => void>()
const setStatus = (s: string) => {
	status = s
	for (const l of listeners) l()
}

let restCache: any
function rest(): any {
	if (restCache) return restCache
	const first = lookupModule(withProps('getAPIBaseURL', 'get'))[0] as any
	const second = first ? undefined : (lookupModule(withProps('get', 'post', 'put'))[0] as any)
	return (restCache = first ?? second)
}

const isHttp = (u: string) => /^https?:\/\/\S+$/i.test(u.trim())

/** Turns an image link into an asset key Discord accepts (needs an application ID). */
async function resolveImage(appId: string, value: string): Promise<string | undefined> {
	const v = value.trim()
	if (!v) return undefined
	// Already an asset key or a Discord media key.
	if (/^(mp|spotify|youtube|twitch):/i.test(v) || /^\d+$/.test(v)) return v
	if (!appId || !isHttp(v)) return undefined
	const hit = assetCache.get(`${appId}|${v}`)
	if (hit) return hit
	try {
		const res = await rest().post({
			url: `/applications/${appId}/external-assets`,
			body: { urls: [v] },
		})
		const path = res?.body?.[0]?.external_asset_path
		if (!path) return undefined
		const key = `mp:${path}`
		assetCache.set(`${appId}|${v}`, key)
		return key
	} catch {
		return undefined
	}
}

async function buildActivity(c: Storage) {
	const activity: any = {
		name: c.name.trim() || 'Custom',
		type: c.type,
		flags: 0,
	}
	const appId = c.appId.trim()
	if (/^\d+$/.test(appId)) activity.application_id = appId
	if (c.details.trim()) activity.details = c.details.trim()
	if (c.state.trim()) activity.state = c.state.trim()
	if (c.timer) {
		if (!startedAt) startedAt = Date.now()
		activity.timestamps = { start: startedAt }
	}

	const [large, small] = await Promise.all([
		resolveImage(appId, c.largeImage),
		resolveImage(appId, c.smallImage),
	])
	const assets: any = {}
	if (large) {
		assets.large_image = large
		if (c.largeText.trim()) assets.large_text = c.largeText.trim()
	}
	if (small) {
		assets.small_image = small
		if (c.smallText.trim()) assets.small_text = c.smallText.trim()
	}
	if (Object.keys(assets).length) activity.assets = assets

	// Buttons need a label and an http(s) link.
	const buttons = [
		{ label: c.btn1Label.trim(), url: c.btn1Url.trim() },
		{ label: c.btn2Label.trim(), url: c.btn2Url.trim() },
	].filter(b => b.label && isHttp(b.url))
	if (buttons.length) {
		activity.buttons = buttons.map(b => b.label.slice(0, 32))
		activity.metadata = { button_urls: buttons.map(b => b.url) }
	}

	if (c.type === 1 && isHttp(c.streamUrl)) activity.url = c.streamUrl.trim()
	return { activity, imageSkipped: !!(c.largeImage.trim() || c.smallImage.trim()) && !Object.keys(assets).length }
}

async function apply(c: Storage) {
	try {
		const { activity, imageSkipped } = await buildActivity(c)
		;(Dispatcher as any).dispatch({
			type: 'LOCAL_ACTIVITY_UPDATE',
			activity,
			socketId: SOCKET_ID,
		})
		applied = true
		setStatus(
			imageSkipped
				? 'Applied, but the image was skipped: add an Application ID and a direct https image link'
				: 'Applied',
		)
	} catch (e: any) {
		setStatus(`Failed: ${String(e?.message ?? e)}`)
	}
}

function clear() {
	try {
		;(Dispatcher as any).dispatch({
			type: 'LOCAL_ACTIVITY_UPDATE',
			activity: null,
			socketId: SOCKET_ID,
		})
		applied = false
		startedAt = 0
		setStatus('Cleared')
	} catch (e: any) {
		setStatus(`Failed: ${String(e?.message ?? e)}`)
	}
}

export default plugin<{ jsonStorage: Storage }>({
	jsonStorage: { default: DEFAULTS, load: true },

	init({ plugin, cleanup }) {
		const st = plugin.api.jsonStorage
		st.get().then(cache => {
			if (cache) current = { ...DEFAULTS, ...cache }
		})
		cleanup(
			st.subscribe(() => {
				current = { ...DEFAULTS, ...st.cache }
			}),
		)
	},

	start({ cleanup }) {
		// Re-apply when Discord reconnects, because it forgets local activities.
		cleanup(
			onFluxEventDispatched('CONNECTION_OPEN', (p: any) => {
				if (current.enabled) setTimeout(() => apply(current), 3000)
				return p
			}),
		)
		// On start, once the settings file has been read.
		setTimeout(() => {
			if (current.enabled) apply(current)
		}, 4000)
	},

	stop() {
		if (applied) clear()
	},

	SettingsComponent({ api }) {
		const storage = api.jsonStorage
		// Form fields live here and are saved when you press Apply.
		const [form, setForm] = useState<Storage>(() => ({ ...DEFAULTS, ...(storage.cache ?? {}) }))
		const [, tick] = useState(0)
		useState(() => {
			listeners.add(() => tick(n => n + 1))
			return 0
		})

		const set = <K extends keyof Storage>(k: K, v: Storage[K]) =>
			setForm(f => ({ ...f, [k]: v }))
		const field = (k: keyof Storage, label: string, placeholder = '') => (
			<Design.TextInput
				label={label}
				placeholder={placeholder}
				value={String(form[k] ?? '')}
				onChange={(v: string) => set(k, v as any)}
				isClearable
			/>
		)

		return (
			<ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 48 }}>
				<Design.Stack spacing={14}>
					<Design.Text variant="text-sm/normal" selectable>
						{`Status: ${status}`}
					</Design.Text>

					<Design.TableRowGroup title="Type">
						{TYPES.map(([id, label]) => (
							<Design.TableRow
								key={id}
								label={label}
								trailing={
									form.type === id ? (
										<Design.TableRow.TrailingText text="Selected" />
									) : undefined
								}
								onPress={() => set('type', id)}
							/>
						))}
					</Design.TableRowGroup>

					{field('name', 'Name', 'The activity name, e.g. a game or app')}
					{field('details', 'Details (line 1)')}
					{field('state', 'State (line 2)')}
					{form.type === 1 && field('streamUrl', 'Stream link (twitch.tv or youtube.com)', 'https://twitch.tv/...')}

					<Design.TableRowGroup>
						<Design.TableSwitchRow
							label="Show elapsed time"
							subLabel="Shows how long the activity has been running."
							value={form.timer}
							onValueChange={(v: boolean) => set('timer', v)}
						/>
					</Design.TableRowGroup>

					<Design.Text variant="heading-lg/bold">Images</Design.Text>
					<Design.Text variant="text-xs/normal">
						Images need an Application ID: create a free app at discord.com/developers, open it and copy its Application ID. Image links must be direct https links (png, jpg, gif).
					</Design.Text>
					{field('appId', 'Application ID', 'Numbers only')}
					{field('largeImage', 'Large image link', 'https://...')}
					{field('largeText', 'Large image text')}
					{field('smallImage', 'Small image link', 'https://...')}
					{field('smallText', 'Small image text')}

					<Design.Text variant="heading-lg/bold">Buttons</Design.Text>
					<Design.Text variant="text-xs/normal">
						Others see the buttons; you do not see them on your own profile.
					</Design.Text>
					{field('btn1Label', 'Button 1 label')}
					{field('btn1Url', 'Button 1 link', 'https://...')}
					{field('btn2Label', 'Button 2 label')}
					{field('btn2Url', 'Button 2 link', 'https://...')}

					<Design.Button
						text="Apply"
						variant="primary"
						onPress={() => {
							const next = { ...form, enabled: true }
							storage.set(next, true)
							current = next
							apply(next)
						}}
					/>
					<Design.Button
						text="Clear (and stop applying)"
						variant="secondary"
						onPress={() => {
							storage.set({ ...form, enabled: false }, true)
							current = { ...current, enabled: false }
							clear()
						}}
					/>
				</Design.Stack>
			</ScrollView>
		)
	},
})
