import { Design } from '@valenced/discord/design'
import { Stores } from '@valenced/discord/flux'
import { Clipboard } from '@valenced/externals/react-native-clipboard'
import { lookupModule } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { instead } from '@valenced/patcher'
import { Fragment, useEffect, useState } from 'react'
import { ScrollView, Vibration } from 'react-native'

const S = (name: string): any => (Stores as Record<string, any>)[name]

interface Sound {
	id: string
	// null = one of Discord's default sounds.
	guildId: string | null
	name: string
	emoji: string
}

interface Storage {
	favs: Sound[]
}

const DEFAULTS: Storage = { favs: [] }

const bit = (n: number) => BigInt(1) << BigInt(n)
const CREATE_GUILD_EXPRESSIONS = bit(43)
// Discord's limit for a soundboard file.
const MAX_BYTES = 512 * 1024
const MAX_VOICE_PANEL_ROWS = 6

let store: any
let rowStatus = 'waiting: open the voice panel once'

// Messages shown in the settings page.
const logs: string[] = []
const listeners = new Set<() => void>()
const say = (m: string) => {
	logs.push(m)
	if (logs.length > 12) logs.shift()
	for (const l of listeners) l()
}

let restCache: any
function rest(): any {
	if (restCache) return restCache
	const first = lookupModule(withProps('getAPIBaseURL', 'get'))[0] as any
	const second = first ? undefined : (lookupModule(withProps('get', 'post', 'put'))[0] as any)
	return (restCache = first ?? second)
}

function errText(e: any): string {
	if (e?.status === 429)
		return `Rate limited, try again in ${Math.ceil(Number(e?.body?.retry_after ?? 2))}s`
	return e?.body?.message ?? e?.message ?? (e?.status ? `HTTP ${e.status}` : String(e))
}

function favs(): Sound[] {
	return (store?.cache?.favs as Sound[] | undefined) ?? []
}

function saveFavs(next: Sound[]) {
	store?.set({ favs: next }, true)
}

function addFav(s: Sound) {
	if (favs().some(f => f.id === s.id)) return say(`${s.name} is already on your pad`)
	saveFavs([...favs(), s])
	say(`Added ${s.name}`)
}

function guildName(id: string | null): string {
	if (!id) return 'Default sound'
	try {
		return S('GuildStore').getGuild(id)?.name ?? id
	} catch {
		return id
	}
}

function toSound(raw: any, fallbackGuild: string | null): Sound {
	return {
		id: String(raw.sound_id ?? raw.id),
		guildId: raw.guild_id ?? fallbackGuild,
		name: String(raw.name ?? 'sound'),
		emoji: String(raw.emoji_name ?? ''),
	}
}

async function play(s: Sound) {
	const vc = S('SelectedChannelStore').getVoiceChannelId()
	if (!vc) return say('Join a voice channel first')
	try {
		await rest().post({
			url: `/channels/${vc}/send-soundboard-sound`,
			body: {
				sound_id: s.id,
				...(s.guildId ? { source_guild_id: s.guildId } : {}),
			},
		})
		Vibration.vibrate(30)
	} catch (e: any) {
		say(`${s.name}: ${errText(e)}`)
	}
}

async function loadDefaults(): Promise<Sound[]> {
	const res = await rest().get({ url: '/soundboard-default-sounds' })
	const list = Array.isArray(res?.body) ? res.body : (res?.body?.items ?? [])
	return list.map((r: any) => toSound(r, null))
}

async function loadGuild(guildId: string): Promise<Sound[]> {
	const res = await rest().get({ url: `/guilds/${guildId}/soundboard-sounds` })
	const list = Array.isArray(res?.body) ? res.body : (res?.body?.items ?? [])
	return list.map((r: any) => toSound(r, guildId))
}

function myGuilds(): Array<{ id: string; name: string }> {
	try {
		const all = S('GuildStore').getGuilds?.() ?? {}
		return Object.values<any>(all)
			.map(g => ({ id: g.id as string, name: g.name as string }))
			.sort((a, b) => a.name.localeCompare(b.name))
	} catch {
		return []
	}
}

function canUpload(guildId: string): boolean {
	try {
		const g = S('GuildStore').getGuild(guildId)
		return !!S('PermissionStore').can(CREATE_GUILD_EXPRESSIONS, g)
	} catch {
		return false
	}
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function toBase64(buf: ArrayBuffer): string {
	const b = new Uint8Array(buf)
	let out = ''
	for (let i = 0; i < b.length; i += 3) {
		const n = (b[i] << 16) | ((b[i + 1] ?? 0) << 8) | (b[i + 2] ?? 0)
		out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63]
		out += i + 1 < b.length ? B64[(n >> 6) & 63] : '='
		out += i + 2 < b.length ? B64[n & 63] : '='
	}
	return out
}

function mimeFor(url: string, header: string | null): string | null {
	const h = (header ?? '').toLowerCase()
	if (h.includes('mpeg') || h.includes('mp3')) return 'audio/mpeg'
	if (h.includes('ogg')) return 'audio/ogg'
	if (h.includes('wav')) return 'audio/wav'
	const ext = url.split('?')[0].split('.').pop()?.toLowerCase()
	if (ext === 'mp3') return 'audio/mpeg'
	if (ext === 'ogg') return 'audio/ogg'
	if (ext === 'wav') return 'audio/wav'
	return null
}

/** Downloads the link and uploads it as a new sound of that server. */
async function uploadSound(guildId: string, name: string, url: string) {
	say('Downloading...')
	const res = await fetch(url)
	if (!res.ok) return say(`Could not download the link (HTTP ${res.status})`)
	const mime = mimeFor(url, res.headers.get('content-type'))
	if (!mime) return say('Only mp3, ogg and wav files work. Check the link ends with one of them.')
	const buf = await res.arrayBuffer()
	if (buf.byteLength > MAX_BYTES)
		return say(`File is ${Math.round(buf.byteLength / 1024)} KB, Discord allows ${MAX_BYTES / 1024} KB (about 5 seconds)`)

	say('Uploading...')
	try {
		const up = await rest().post({
			url: `/guilds/${guildId}/soundboard-sounds`,
			body: {
				name: name.trim().slice(0, 32),
				sound: `data:${mime};base64,${toBase64(buf)}`,
				volume: 1,
			},
		})
		if (up?.body?.sound_id) {
			addFav(toSound(up.body, guildId))
			say(`Uploaded ${name} to ${guildName(guildId)}`)
		} else say('Uploaded')
	} catch (e: any) {
		say(`Upload failed: ${errText(e)}`)
	}
}

function useLogTick() {
	const [, set] = useState(0)
	useEffect(() => {
		const l = () => set(n => n + 1)
		listeners.add(l)
		return () => {
			listeners.delete(l)
		}
	}, [])
}

/** The favourites, shown in the voice panel so you can play without opening settings. */
function PadRows() {
	const list: Sound[] = ((store?.use?.() as Storage | undefined)?.favs ?? []).slice(0, MAX_VOICE_PANEL_ROWS)
	useLogTick()
	if (!list.length) return null
	return (
		<Design.TableRowGroup title="Soundpad">
			{list.map(s => (
				<Design.TableRow
					key={s.id}
					label={`${s.emoji ? `${s.emoji} ` : ''}${s.name}`}
					onPress={() => play(s)}
				/>
			))}
		</Design.TableRowGroup>
	)
}

export default plugin<{ jsonStorage: Storage }>({
	jsonStorage: { default: DEFAULTS, load: true },

	init({ plugin }) {
		store = plugin.api.jsonStorage
	},

	start({ cleanup }) {
		// Put the pad under "Invite a friend" in the voice panel.
		try {
			const rt = lookupModule(withProps('jsx', 'jsxs'))[0] as any
			if (!rt) {
				rowStatus = 'react jsx runtime not found'
			} else {
				let added = 0
				const unpatches: Array<() => void> = []
				for (const key of ['jsx', 'jsxs']) {
					if (typeof rt[key] !== 'function') continue
					unpatches.push(
						instead(rt, key, function (this: any, args: any[], original: any) {
							const el = original.apply(this, args)
							try {
								const props = args[1]
								const t = props?.label ?? props?.title
								if (t === 'Invite a friend' && typeof props?.subLabel !== 'function') {
									added++
									rowStatus = `pad added (${added})`
									return original.call(this, Fragment, {
										children: [el, original.call(this, PadRows, {})],
									})
								}
							} catch (e: any) {
								rowStatus = `render error: ${String(e?.message ?? e)}`
							}
							return el
						}),
					)
				}
				cleanup(() => {
					for (const u of unpatches) u()
				})
				rowStatus = `hooked ${unpatches.length} jsx function(s), open the voice panel`
			}
		} catch (e: any) {
			rowStatus = `could not hook: ${String(e?.message ?? e)}`
		}
	},

	SettingsComponent({ api }) {
		const st: Storage = { ...DEFAULTS, ...((api.jsonStorage.use() as Storage | undefined) ?? {}) }
		useLogTick()

		const [editing, setEditing] = useState(false)
		const [browse, setBrowse] = useState<{ title: string; sounds: Sound[] } | null>(null)
		const [loading, setLoading] = useState(false)
		const [name, setName] = useState('')
		const [url, setUrl] = useState('')
		const [target, setTarget] = useState('')

		const guilds = myGuilds()
		const uploadGuilds = guilds.filter(g => canUpload(g.id))
		const chosenTarget = target || uploadGuilds[0]?.id || ''

		const open = async (title: string, loader: () => Promise<Sound[]>) => {
			setLoading(true)
			try {
				const sounds = await loader()
				setBrowse({ title, sounds })
				if (!sounds.length) say(`${title} has no sounds`)
			} catch (e: any) {
				say(`${title}: ${errText(e)}`)
			} finally {
				setLoading(false)
			}
		}

		return (
			<ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 48 }}>
				<Design.Stack spacing={16}>
					<Design.Text variant="text-sm/normal">
						The sound is played by Discord's Soundboard in your voice channel, so everyone hears it. It needs the Use Soundboard permission, and sounds from other servers need Nitro.
					</Design.Text>

					<Design.TableRowGroup title="Your pad (tap to play)">
						{st.favs.length ? (
							st.favs.map(s => (
								<Design.TableRow
									key={s.id}
									label={`${s.emoji ? `${s.emoji} ` : ''}${s.name}`}
									subLabel={editing ? 'Tap to remove' : guildName(s.guildId)}
									onPress={() => (editing ? saveFavs(favs().filter(f => f.id !== s.id)) : play(s))}
								/>
							))
						) : (
							<Design.TableRow label="Empty: add sounds below" />
						)}
					</Design.TableRowGroup>
					<Design.TableRowGroup>
						<Design.TableSwitchRow
							label="Edit mode"
							subLabel="Tapping a sound removes it from your pad."
							value={editing}
							onValueChange={(v: boolean) => setEditing(v)}
						/>
					</Design.TableRowGroup>

					<Design.Text variant="heading-lg/bold">Add sounds</Design.Text>
					<Design.Button
						text="Browse Discord's default sounds"
						variant="secondary"
						loading={loading}
						onPress={() => open('Default sounds', loadDefaults)}
					/>
					<Design.TableRowGroup title="Or browse a server's sounds">
						{guilds.slice(0, 60).map(g => (
							<Design.TableRow
								key={g.id}
								label={g.name}
								arrow
								onPress={() => open(g.name, () => loadGuild(g.id))}
							/>
						))}
					</Design.TableRowGroup>

					{browse && (
						<Design.TableRowGroup title={`${browse.title} (tap to add to your pad)`}>
							{browse.sounds.map(s => (
								<Design.TableRow
									key={s.id}
									label={`${s.emoji ? `${s.emoji} ` : ''}${s.name}`}
									onPress={() => addFav(s)}
								/>
							))}
						</Design.TableRowGroup>
					)}

					<Design.Text variant="heading-lg/bold">Upload a new sound</Design.Text>
					<Design.Text variant="text-xs/normal">
						Needs a direct link to an mp3, ogg or wav of 5 seconds at most (under 512 KB). Tip: send the file in any chat, then copy the attachment link. It is uploaded to a server where you can create expressions.
					</Design.Text>
					<Design.TextInput
						label="Sound name"
						placeholder="e.g. airhorn"
						value={name}
						onChange={setName}
						isClearable
					/>
					<Design.TextInput
						label="Link to the audio file"
						placeholder="https://.../sound.mp3"
						value={url}
						onChange={setUrl}
						isClearable
					/>
					<Design.Button
						text="Paste link from clipboard"
						size="sm"
						variant="tertiary"
						onPress={async () => setUrl((await Clipboard.getString()).trim())}
					/>
					{uploadGuilds.length ? (
						<Design.TableRowGroup title="Upload to">
							{uploadGuilds.slice(0, 20).map(g => (
								<Design.TableRow
									key={g.id}
									label={g.name}
									trailing={
										chosenTarget === g.id ? (
											<Design.TableRow.TrailingText text="Selected" />
										) : undefined
									}
									onPress={() => setTarget(g.id)}
								/>
							))}
						</Design.TableRowGroup>
					) : (
						<Design.Text variant="text-sm/normal">
							No server found where you can create expressions. Create your own server (free) and come back.
						</Design.Text>
					)}
					<Design.Button
						text="Upload and add to my pad"
						variant="primary"
						disabled={!name.trim() || !/^https?:\/\//i.test(url.trim()) || !chosenTarget}
						onPress={async () => {
							await uploadSound(chosenTarget, name, url.trim())
							setName('')
							setUrl('')
						}}
					/>

					{logs.length > 0 && (
						<Design.Card>
							<Design.Text variant="text-sm/normal" style={{ padding: 12 }} selectable>
								{logs.join('\n')}
							</Design.Text>
						</Design.Card>
					)}

					<Design.Text variant="text-xs/normal" selectable>
						{`Voice panel pad: ${rowStatus}`}
					</Design.Text>
				</Design.Stack>
			</ScrollView>
		)
	},
})
