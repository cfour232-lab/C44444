import { Design } from '@valenced/discord/design'
import { onFluxEventDispatched, Stores } from '@valenced/discord/flux'
import { lookupModule } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { useState } from 'react'
import { ScrollView } from 'react-native'

const S = (name: string): any => (Stores as Record<string, any>)[name]

// channelId '' means every channel of that server.
interface Target {
	guildId: string
	channelId: string
}

interface Storage {
	enabled: boolean
	botsOnly: boolean
	speed: string
	targets: Target[]
}

const DEFAULTS: Storage = {
	enabled: true,
	botsOnly: false,
	speed: 'fast',
	targets: [],
}

// gap: minimum time between two reactions in the SAME channel (other channels go out in parallel).
// perMin: safety cap for the whole plugin.
const SPEEDS: Record<string, { gap: number; perMin: number; label: string }> = {
	normal: { gap: 400, perMin: 30, label: 'Normal' },
	fast: { gap: 250, perMin: 60, label: 'Fast' },
	turbo: {
		gap: 0,
		perMin: 120,
		label: "Turbo (instant, only Discord's 429 slows it down)",
	},
}

interface Job {
	channelId: string
	messageId: string
	emoji: string
}

let current: Storage = { ...DEFAULTS }
// messageId:emoji already handled.
const done = new Set<string>()
// channelId -> earliest time for its next reaction.
const nextFree = new Map<string, number>()
const sentAt: number[] = []
const timers = new Set<ReturnType<typeof setTimeout>>()

let restCache: any
function rest(): any {
	if (restCache) return restCache
	const first = lookupModule(withProps('getAPIBaseURL', 'get'))[0] as any
	const second = first ? undefined : (lookupModule(withProps('put', 'patch', 'post'))[0] as any)
	return (restCache = first ?? second)
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
const speed = () => SPEEDS[current.speed] ?? SPEEDS.fast

function matches(guildId: string | undefined, channelId: string): boolean {
	const g = guildId ?? '@me'
	return current.targets.some(
		t => t.guildId === g && (!t.channelId || t.channelId === channelId),
	)
}

function emojiParam(emoji: any): string | null {
	if (!emoji?.name) return null
	return emoji.id
		? `${encodeURIComponent(emoji.name)}:${emoji.id}`
		: encodeURIComponent(emoji.name)
}

async function send(job: Job, retry = true): Promise<void> {
	try {
		await rest().put({
			url: `/channels/${job.channelId}/messages/${job.messageId}/reactions/${job.emoji}/@me?location=Message&type=0`,
		})
	} catch (e: any) {
		if (e?.status === 429 && retry) {
			const s = Math.min(Number(e?.body?.retry_after ?? 1), 10)
			// Slow this channel down, not the others.
			nextFree.set(job.channelId, Date.now() + s * 1000 + 50)
			await sleep(s * 1000 + 50)
			return send(job, false)
		}
	}
}

function enqueue(job: Job) {
	const key = `${job.messageId}:${job.emoji}`
	if (done.has(key)) return

	const sp = speed()
	const now = Date.now()
	while (sentAt.length && now - sentAt[0] > 60000) sentAt.shift()
	if (sentAt.length >= sp.perMin) return

	// Nothing waiting in this channel: goes out right now, no timer, no queue.
	const start = Math.max(now, nextFree.get(job.channelId) ?? 0)
	// Too late to be useful.
	if (start - now > 8000) return
	nextFree.set(job.channelId, start + sp.gap)

	done.add(key)
	if (done.size > 500) done.delete(done.values().next().value as string)
	sentAt.push(now)

	if (start <= now) {
		send(job)
	} else {
		const t = setTimeout(() => {
			timers.delete(t)
			send(job)
		}, start - now)
		timers.add(t)
	}
}

// Every Flux patch must return the payload or Discord drops the event.
function onReactionAdd(p: any) {
	try {
		if (!current.enabled || !p || p.optimistic) return p
		const myId = S('UserStore').getCurrentUser()?.id
		if (p.userId === myId) return p
		if (!matches(p.guildId, p.channelId)) return p
		if (current.botsOnly && S('UserStore').getUser(p.userId)?.bot !== true) return p

		const emoji = emojiParam(p.emoji)
		if (emoji) enqueue({ channelId: p.channelId, messageId: p.messageId, emoji })
	} catch {}
	return p
}

// A new message that already arrives with reactions on it.
function onMessageCreate(p: any) {
	try {
		if (!current.enabled) return p
		const m = p?.message
		if (!m?.reactions?.length) return p
		if (m.author?.id === S('UserStore').getCurrentUser()?.id) return p
		const channelId = p.channelId ?? m.channel_id
		if (!matches(p.guildId ?? m.guild_id, channelId)) return p

		for (const r of m.reactions) {
			if (r.me) continue
			const emoji = emojiParam(r.emoji)
			if (emoji) enqueue({ channelId, messageId: m.id, emoji })
		}
	} catch {}
	return p
}

function currentTarget(): Target | null {
	const channelId = S('SelectedChannelStore').getChannelId()
	if (!channelId) return null
	const ch = S('ChannelStore').getChannel(channelId)
	return { guildId: ch?.guild_id ?? '@me', channelId }
}

const sameTarget = (a: Target, b: Target) =>
	a.guildId === b.guildId && a.channelId === b.channelId

function describe(t: Target): { label: string; sub: string } {
	let guildName = t.guildId === '@me' ? 'Direct messages' : t.guildId
	try {
		const g = S('GuildStore').getGuild(t.guildId)
		if (g?.name) guildName = g.name
	} catch {}
	let channelName = 'All channels'
	if (t.channelId) {
		channelName = t.channelId
		try {
			const c = S('ChannelStore').getChannel(t.channelId)
			if (c?.name) channelName = `#${c.name}`
		} catch {}
	}
	return { label: `${guildName} / ${channelName}`, sub: `${t.guildId} / ${t.channelId || '*'}` }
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
		done.clear()
		nextFree.clear()
		sentAt.length = 0
		cleanup(
			onFluxEventDispatched('MESSAGE_REACTION_ADD', onReactionAdd),
			onFluxEventDispatched('MESSAGE_CREATE', onMessageCreate),
		)
	},

	stop() {
		for (const t of timers) clearTimeout(t)
		timers.clear()
		done.clear()
		nextFree.clear()
		sentAt.length = 0
	},

	SettingsComponent({ api }) {
		const storage = api.jsonStorage
		const state: Storage = { ...DEFAULTS, ...(storage.use() ?? {}) }
		const [guildId, setGuildId] = useState('')
		const [channelId, setChannelId] = useState('')
		const [error, setError] = useState('')

		// Replace mode, so removed list items really disappear.
		const save = (patch: Partial<Storage>) =>
			storage.set({ ...state, ...patch }, true)

		const addTarget = (t: Target) => {
			if (state.targets.some(x => sameTarget(x, t))) return false
			save({ targets: [...state.targets, t] })
			return true
		}

		return (
			<ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 48 }}>
				<Design.Stack spacing={16}>
					<Design.TableRowGroup title="Auto React">
						<Design.TableSwitchRow
							label="Enabled"
							value={state.enabled}
							onValueChange={(v: boolean) => save({ enabled: v })}
						/>
						<Design.TableSwitchRow
							label="Only copy reactions added by bots"
							subLabel="Ignore reactions added by normal users."
							value={state.botsOnly}
							onValueChange={(v: boolean) => save({ botsOnly: v })}
						/>
					</Design.TableRowGroup>

					<Design.TableRowGroup title="Speed">
						{Object.entries(SPEEDS).map(([key, s]) => (
							<Design.TableRow
								key={key}
								label={s.label}
								subLabel={`${s.gap} ms between reactions in a channel, max ${s.perMin} per minute`}
								trailing={
									state.speed === key ? (
										<Design.TableRow.TrailingText text="Selected" />
									) : undefined
								}
								onPress={() => save({ speed: key })}
							/>
						))}
					</Design.TableRowGroup>

					<Design.TableRowGroup title="Add a channel">
						<Design.TableRow
							label="Add the chat I'm looking at"
							subLabel="Uses its server ID and channel ID automatically."
							arrow
							onPress={() => {
								const t = currentTarget()
								setError(
									t
										? addTarget(t)
											? ''
											: 'That channel is already in the list.'
										: 'Open a chat first.',
								)
							}}
						/>
					</Design.TableRowGroup>

					<Design.TextInput
						label="Server ID"
						placeholder="Server ID (or @me for DMs)"
						value={guildId}
						onChange={setGuildId}
						isClearable
					/>
					<Design.TextInput
						label="Channel ID"
						placeholder="Empty = every channel of the server"
						value={channelId}
						onChange={setChannelId}
						isClearable
					/>
					{error !== '' && (
						<Design.Text variant="text-sm/normal" color="text-danger">
							{error}
						</Design.Text>
					)}
					<Design.Button
						text="Add"
						variant="secondary"
						onPress={() => {
							const g = guildId.trim()
							const c = channelId.trim()
							if (!/^\d+$/.test(g) && g !== '@me')
								return setError('Server ID must be a number (or @me).')
							if (c && !/^\d+$/.test(c))
								return setError('Channel ID must be a number.')
							if (!addTarget({ guildId: g, channelId: c }))
								return setError('That channel is already in the list.')
							setError('')
							setGuildId('')
							setChannelId('')
						}}
					/>

					<Design.TableRowGroup title="Active channels (tap to remove)">
						{state.targets.length ? (
							state.targets.map(t => {
								const d = describe(t)
								return (
									<Design.TableRow
										key={`${t.guildId}/${t.channelId}`}
										label={d.label}
										subLabel={d.sub}
										onPress={() =>
											save({ targets: state.targets.filter(x => !sameTarget(x, t)) })
										}
									/>
								)
							})
						) : (
							<Design.TableRow label="None yet" />
						)}
					</Design.TableRowGroup>
				</Design.Stack>
			</ScrollView>
		)
	},
})
