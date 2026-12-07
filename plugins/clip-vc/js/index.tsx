import { Design } from '@valenced/discord/design'
import { Stores } from '@valenced/discord/flux'
import { Clipboard } from '@valenced/externals/react-native-clipboard'
import { lookupModule } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { instead } from '@valenced/patcher'
import { Fragment, useEffect, useState } from 'react'
import { ScrollView, Vibration } from 'react-native'

const S = (name: string): any => (Stores as Record<string, any>)[name]

interface Marker {
	// Epoch ms of the tap.
	at: number
	note: string
	// Clip length in seconds, as set when it was marked.
	len: number
}

interface Session {
	startedAt: number
	channel: string
	guild: string
}

interface Storage {
	// Seconds before the tap that belong to the clip.
	length: number
	session: Session | null
	markers: Marker[]
}

const DEFAULTS: Storage = { length: 30, session: null, markers: [] }
const LENGTHS = [15, 30, 60, 120]

let store: any
let rowStatus = 'waiting: open the voice panel once'

const pad = (n: number) => String(n).padStart(2, '0')

function fmtClock(ms: number): string {
	const d = new Date(ms)
	return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function fmtOffset(totalSec: number): string {
	const s = Math.max(0, Math.round(totalSec))
	const h = Math.floor(s / 3600)
	const m = Math.floor((s % 3600) / 60)
	return h > 0 ? `${h}:${pad(m)}:${pad(s % 60)}` : `${pad(m)}:${pad(s % 60)}`
}

function cur(): Storage {
	return { ...DEFAULTS, ...(store?.cache ?? {}) }
}

function save(next: Storage) {
	// Replace mode, so removed markers really disappear.
	store?.set(next, true)
}

function voiceInfo() {
	try {
		const vc = S('SelectedChannelStore').getVoiceChannelId()
		const ch = vc ? S('ChannelStore').getChannel(vc) : null
		const guild = ch?.guild_id ? S('GuildStore').getGuild(ch.guild_id) : null
		return { channel: ch?.name ?? 'no voice channel', guild: guild?.name ?? '' }
	} catch {
		return { channel: 'no voice channel', guild: '' }
	}
}

function startSession() {
	const c = cur()
	save({ ...c, session: { startedAt: Date.now(), ...voiceInfo() }, markers: [] })
	Vibration.vibrate(40)
}

function stopSession() {
	save({ ...cur(), session: null })
}

/** One tap = one marker. Starts a session first if there is none. */
function clip(note = '') {
	let c = cur()
	if (!c.session) {
		c = { ...c, session: { startedAt: Date.now(), ...voiceInfo() }, markers: [] }
	}
	const marker: Marker = { at: Date.now(), note: note.trim(), len: c.length }
	save({ ...c, markers: [...c.markers, marker] })
	Vibration.vibrate(40)
}

function describeMarker(i: number, m: Marker, s: Session | null): string {
	const end = s ? (m.at - s.startedAt) / 1000 : 0
	const start = Math.max(0, end - m.len)
	const range = s ? `${fmtOffset(start)}-${fmtOffset(end)}` : ''
	return `#${i + 1} ${fmtClock(m.at)} | ${range} (${m.len}s)${m.note ? ` | ${m.note}` : ''}`
}

function buildReport(c: Storage): string {
	const head = c.session
		? `Session in ${c.session.channel}${c.session.guild ? ` (${c.session.guild})` : ''}, started ${fmtClock(c.session.startedAt)}`
		: 'Last markers'
	return [head, ...c.markers.map((m, i) => describeMarker(i, m, c.session))].join('\n')
}

function useTick(active: boolean) {
	const [, set] = useState(0)
	useEffect(() => {
		if (!active) return
		const t = setInterval(() => set(n => n + 1), 1000)
		return () => clearInterval(t)
	}, [active])
}

/** Row shown inside the voice panel, so you can clip without opening settings. */
function ClipRow() {
	const st: Storage = { ...DEFAULTS, ...((store?.use?.() as Storage | undefined) ?? {}) }
	useTick(!!st.session)
	const elapsed = st.session ? fmtOffset((Date.now() - st.session.startedAt) / 1000) : null
	return (
		<Design.TableRow
			label="Clip VC"
			subLabel={
				elapsed
					? `Tap to mark the last ${st.length}s | recording ${elapsed} | ${st.markers.length} clips`
					: `Tap to mark the last ${st.length}s (starts a session)`
			}
			onPress={() => clip()}
		/>
	)
}

export default plugin<{ jsonStorage: Storage }>({
	jsonStorage: { default: DEFAULTS, load: true },

	init({ plugin }) {
		store = plugin.api.jsonStorage
	},

	start({ cleanup }) {
		// Put a Clip VC row under "Invite a friend" in the voice panel.
		// Works by watching the React elements Discord creates, no component name needed.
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
									rowStatus = `row added (${added})`
									return original.call(this, Fragment, {
										children: [el, original.call(this, ClipRow, {})],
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
		const [note, setNote] = useState('')
		useTick(!!st.session)

		const report = buildReport(st)
		const elapsed = st.session ? fmtOffset((Date.now() - st.session.startedAt) / 1000) : null

		return (
			<ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 48 }}>
				<Design.Stack spacing={16}>
					<Design.Text variant="text-sm/normal">
						Start your recorder (screen recorder, Craig...) and tap Start session at the same moment. Each Clip stores the time, so you cut the same moment in your editor.
					</Design.Text>

					{st.session ? (
						<Design.Card>
							<Design.Stack spacing={6} style={{ padding: 12 }}>
								<Design.Text variant="text-md/semibold">{`Recording ${elapsed}`}</Design.Text>
								<Design.Text variant="text-sm/normal">
									{`${st.session.channel}${st.session.guild ? ` (${st.session.guild})` : ''} | started ${fmtClock(st.session.startedAt)} | ${st.markers.length} clips`}
								</Design.Text>
							</Design.Stack>
						</Design.Card>
					) : null}

					<Design.TextInput
						label="Note for the next clip (optional)"
						placeholder="e.g. funny moment"
						value={note}
						onChange={setNote}
						isClearable
					/>
					<Design.Button
						text={`Clip the last ${st.length}s`}
						variant="primary"
						onPress={() => {
							clip(note)
							setNote('')
						}}
					/>

					<Design.TableRowGroup title="Clip length">
						{LENGTHS.map(n => (
							<Design.TableRow
								key={n}
								label={`${n} seconds`}
								trailing={
									st.length === n ? (
										<Design.TableRow.TrailingText text="Selected" />
									) : undefined
								}
								onPress={() => api.jsonStorage.set({ length: n })}
							/>
						))}
					</Design.TableRowGroup>

					{st.session ? (
						<Design.Button text="Stop session" variant="secondary" onPress={stopSession} />
					) : (
						<Design.Button
							text={st.markers.length ? 'Start a new session (clears the list)' : 'Start session'}
							variant="secondary"
							onPress={startSession}
						/>
					)}

					{st.markers.length > 0 && (
						<Design.Card>
							<Design.Stack spacing={8} style={{ padding: 12 }}>
								<Design.Text variant="text-sm/normal" selectable>
									{report}
								</Design.Text>
								<Design.Button
									text="Copy list"
									size="sm"
									variant="tertiary"
									onPress={() => Clipboard.setString(report)}
								/>
								<Design.Button
									text="Remove last clip"
									size="sm"
									variant="tertiary"
									onPress={() => save({ ...cur(), markers: cur().markers.slice(0, -1) })}
								/>
							</Design.Stack>
						</Design.Card>
					)}

					<Design.Text variant="text-xs/normal" selectable>
						{`Voice panel row: ${rowStatus}`}
					</Design.Text>
				</Design.Stack>
			</ScrollView>
		)
	},
})
