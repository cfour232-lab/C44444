import { Design } from '@valenced/discord/design'
import { onFluxEventDispatched, Stores } from '@valenced/discord/flux'
import { lookupModule, waitForModules } from '@valenced/modules/finders'
import { createFilterGenerator, withProps } from '@valenced/modules/finders/filters'
import { instead } from '@valenced/patcher'
import { Fragment, useEffect, useState } from 'react'
import { ScrollView } from 'react-native'

const S = (name: string): any => (Stores as Record<string, any>)[name]

interface Storage {
	executeOnFollow: boolean
	followLeave: boolean
	autoMoveBack: boolean
	autoRejoin: boolean
	channelFull: boolean
	notifyAuto: boolean
	// guildId -> userId (kept across restarts)
	drags: Record<string, string>
}

const DEFAULTS: Storage = {
	executeOnFollow: true,
	followLeave: false,
	autoMoveBack: false,
	autoRejoin: false,
	channelFull: true,
	notifyAuto: false,
	drags: {},
}

// BigInt() instead of 1n literals so the build target never chokes on them.
const CONNECT = BigInt(1048576) // 1 << 20
const MOVE_MEMBERS = BigInt(16777216) // 1 << 24

// Voice and stage.
const VOICE_TYPES = [2, 13]
// Pause between wake-up moves so Discord does not rate-limit you.
const STEP_DELAY_MS = 1500
// Max channels in one wake-up pass.
const MAX_PER_PASS = 15
const MAX_ROUNDS = 3
// Never move the same person more often than this while dragging.
const DRAG_MIN_GAP_MS = 1500

let current: Storage = { ...DEFAULTS }
let saveDrags: ((drags: Record<string, string>) => void) | undefined

// Wake-up runs per guild.
const running = new Map<string, { stop: boolean }>()
// Drag targets: guildId -> userId (also saved in storage).
const drags = new Map<string, string>()
const dragTimers = new Map<string, ReturnType<typeof setTimeout>>()
const lastDragAt = new Map<string, number>()
// userId -> voice channel, kept from VOICE_STATE_UPDATES events.
const tracked = new Map<string, string | null>()
const failAt = new Map<string, number>()
const blockedUntil = new Map<string, number>()
let dragPoll: ReturnType<typeof setInterval> | undefined
let eventsSeen = 0

let fakeMute = false
let fakeDeaf = false
let lastChannelId: string | null | undefined
let origSend: typeof WebSocket.prototype.send | undefined
let hook: ((this: any, data: any) => any) | undefined
let followUserId = ''
let replyTo = false

/// UI state shared with the settings page.
const logs: string[] = []
const listeners = new Set<() => void>()
const notify = () => {
	for (const l of listeners) l()
}
const bump = notify

let botMessagesCache: any
function botMessages(): any {
	if (botMessagesCache) return botMessagesCache
	return (botMessagesCache = lookupModule(withProps('sendBotMessage'))[0] as any)
}

/** Log line in the settings page, and a local-only message in the chat you are looking at. */
function say(msg: string, alsoInChat = true) {
	logs.push(msg)
	if (logs.length > 40) logs.shift()
	notify()
	if (!alsoInChat) return
	try {
		const id = S('SelectedChannelStore').getChannelId()
		if (id) botMessages()?.sendBotMessage(id, msg)
	} catch {}
}

// Automatic follow notes only show if the user asked for them (or a button was just pressed).
const note = (msg: string) => {
	if (replyTo || current.notifyAuto) say(msg)
}

let restCache: any
function rest(): any {
	if (restCache) return restCache
	const first = lookupModule(withProps('getAPIBaseURL', 'get'))[0] as any
	const second = first ? undefined : (lookupModule(withProps('patch', 'post', 'put'))[0] as any)
	return (restCache = first ?? second)
}

let voiceActionsCache: any
function voiceActions(): any {
	if (voiceActionsCache) return voiceActionsCache
	return (voiceActionsCache = lookupModule(withProps('selectVoiceChannel', 'disconnect'))[0] as any)
}

function can(perm: bigint, channel: any) {
	try {
		return !!S('PermissionStore').can(perm, channel)
	} catch {
		// If the check itself breaks, just try.
		return true
	}
}

function getUserChannelId(userId: string): string | null {
	if (!userId) return null
	const vs = S('VoiceStateStore')
	try {
		const direct = vs.getVoiceStateForUser?.(userId)
		if (direct) return direct.channelId ?? null
		const all = vs.getAllVoiceStates?.() ?? {}
		for (const users of Object.values<any>(all)) {
			if (users?.[userId]) return users[userId].channelId ?? null
		}
	} catch {}
	return null
}

function userVoiceChannelId(userId: string): string | null {
	return getUserChannelId(userId) ?? tracked.get(userId) ?? null
}

function channelMemberCount(channelId: string): number | null {
	try {
		const states = S('VoiceStateStore').getVoiceStatesForChannel(channelId)
		return states ? Object.keys(states).length : null
	} catch {
		return null
	}
}

function triggerFollow(userChannelId: string | null = getUserChannelId(followUserId)) {
	if (!followUserId) return
	const SelectedChannelStore = S('SelectedChannelStore')
	const myChanId = SelectedChannelStore.getVoiceChannelId()

	if (userChannelId) {
		if (userChannelId === myChanId) return note('You are already in the same channel')

		const channel = S('ChannelStore').getChannel(userChannelId)
		if (!channel) return note("Unable to access the followed user's voice channel")

		// Type 1 is a DM call.
		if (channel.type !== 1 && !can(CONNECT, channel))
			return note('Insufficient permissions to enter the voice channel')

		const count = channelMemberCount(userChannelId)
		if (
			channel.userLimit &&
			count !== null &&
			count >= channel.userLimit &&
			!can(MOVE_MEMBERS, channel)
		)
			return note('Channel is full')

		voiceActions()?.selectVoiceChannel(userChannelId)
		note('Followed user into a new voice channel')
	} else if (myChanId) {
		if (current.followLeave) {
			voiceActions()?.disconnect()
			note('Followed user left, disconnected')
		} else {
			note('Followed user left, but not following disconnect')
		}
	} else {
		note('Followed user is not in a voice channel')
	}
}

// Every Flux patch must return the payload or Discord drops the event.
function onVoiceStateUpdates(p: any) {
	try {
		if (!followUserId) return p
		const myId = S('UserStore').getCurrentUser()?.id

		for (const { userId, channelId, oldChannelId } of p.voiceStates ?? []) {
			if (channelId === oldChannelId) continue
			const isMe = userId === myId

			// I got moved by someone: go back.
			if (current.autoMoveBack && isMe && channelId && oldChannelId) {
				triggerFollow()
				continue
			}

			// I disconnected: rejoin.
			if (current.autoRejoin && isMe && !channelId && oldChannelId) {
				triggerFollow()
				continue
			}

			// The followed user's channel was full and a spot just opened up.
			if (
				current.channelFull &&
				!isMe &&
				!channelId &&
				oldChannelId &&
				oldChannelId !== S('SelectedChannelStore').getVoiceChannelId()
			) {
				const channel = S('ChannelStore').getChannel(oldChannelId)
				if (channel?.userLimit && !can(MOVE_MEMBERS, channel)) {
					const count = channelMemberCount(oldChannelId)
					if (count !== null && count === channel.userLimit - 1) {
						const users = Object.keys(
							S('VoiceStateStore').getVoiceStatesForChannel(oldChannelId) ?? {},
						)
						if (users.includes(followUserId)) {
							triggerFollow(oldChannelId)
							continue
						}
					}
				}
			}

			if (userId !== followUserId) continue

			// Joined or moved: follow. Left: disconnect (if enabled).
			if (channelId) triggerFollow(channelId)
			else if (oldChannelId) triggerFollow(null)
		}
	} catch {}
	return p
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

function errText(e: any): string {
	return e?.body?.message ?? e?.message ?? (e?.status ? `HTTP ${e.status}` : String(e))
}

function voiceChannels(guildId: string): any[] {
	try {
		const all = S('ChannelStore').getMutableGuildChannelsForGuild(guildId)
		const list = Object.values<any>(all ?? {}).filter(c => VOICE_TYPES.includes(c.type))
		if (list.length) return list.sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
	} catch {}
	try {
		const r = S('GuildChannelStore').getChannels(guildId)
		return (r?.VOCAL ?? []).map((x: any) => x.channel)
	} catch {}
	return []
}

async function moveTo(guildId: string, userId: string, channelId: string) {
	const api = rest()
	if (!api?.patch) throw new Error('RestAPI not found in this Discord version')
	return api.patch({
		url: `/guilds/${guildId}/members/${userId}`,
		body: { channel_id: channelId },
	})
}

async function wake(
	guildId: string,
	userId: string,
	rounds: number,
	reply: (m: string) => void,
) {
	const state = { stop: false }
	running.set(guildId, state)
	bump()

	try {
		const original = userVoiceChannelId(userId)
		if (!original) return reply('That user is not in a voice channel')

		const originalChannel = S('ChannelStore').getChannel(original)
		if (!originalChannel || originalChannel.guild_id !== guildId)
			return reply('That user is not in a voice channel of this server')

		const targets = voiceChannels(guildId)
			.filter(c => c.id !== original)
			.slice(0, MAX_PER_PASS)
		if (!targets.length) return reply('No other voice channel in this server')

		const name = S('UserStore').getUser(userId)?.username ?? userId
		reply(`Waking up ${name}...`)

		let moved = 0
		let fails = 0
		outer: for (let r = 0; r < rounds; r++) {
			for (const ch of targets) {
				if (state.stop) break outer
				if (!userVoiceChannelId(userId)) {
					reply(`${name} left voice, stopped`)
					return
				}
				try {
					await moveTo(guildId, userId, ch.id)
					moved++
					fails = 0
				} catch (e: any) {
					if (e?.status === 429) {
						reply('Rate limited by Discord, stopped')
						break outer
					}
					fails++
					if (moved === 0 && fails >= 3) {
						reply(`Discord refused the move: ${errText(e)}`)
						break outer
					}
				}
				await sleep(STEP_DELAY_MS)
			}
		}

		// Put them back where they were.
		if (userVoiceChannelId(userId)) {
			try {
				await moveTo(guildId, userId, original)
			} catch {}
		}
		reply(
			state.stop
				? `Stopped after ${moved} moves, ${name} put back`
				: `Done, moved ${name} ${moved} times and put them back`,
		)
	} finally {
		running.delete(guildId)
		bump()
	}
}

function failNote(guildId: string, msg: string) {
	if (Date.now() - (failAt.get(guildId) ?? 0) < 30000) return
	failAt.set(guildId, Date.now())
	say(msg)
}

// `reply` is given when you start a drag (it explains every reason), automatic calls stay quiet.
async function dragNow(guildId: string, userId: string, reply?: (m: string) => void) {
	// A wake-up is moving them right now.
	if (running.has(guildId)) return
	if (!reply && (blockedUntil.get(guildId) ?? 0) > Date.now()) return

	const ChannelStore = S('ChannelStore')
	const myChannelId = S('SelectedChannelStore').getVoiceChannelId()
	if (!myChannelId)
		return reply?.('You are not in a voice channel yet, they will be dragged when you join one')
	const myChannel = ChannelStore.getChannel(myChannelId)
	if (!myChannel || myChannel.guild_id !== guildId)
		return reply?.('Your voice channel is in another server')

	const theirChannelId = userVoiceChannelId(userId)
	if (!theirChannelId)
		return reply?.('They are not in a voice channel right now, they will be dragged when they join one')
	if (theirChannelId === myChannelId) return reply?.('They are already in your channel')
	const theirChannel = ChannelStore.getChannel(theirChannelId)
	if (!theirChannel || theirChannel.guild_id !== guildId)
		return reply?.('They are in a voice channel of another server')

	try {
		await moveTo(guildId, userId, myChannelId)
		blockedUntil.delete(guildId)
	} catch (e: any) {
		// Back off after a failure.
		blockedUntil.set(guildId, Date.now() + 15000)
		const msg = `Drag failed: ${errText(e)}`
		if (reply) reply(msg)
		else failNote(guildId, msg)
	}
}

function scheduleDrag(guildId: string, target: string) {
	// Debounce quick hopping and keep a minimum gap between moves.
	const old = dragTimers.get(guildId)
	if (old) clearTimeout(old)
	const wait = Math.max(600, DRAG_MIN_GAP_MS - (Date.now() - (lastDragAt.get(guildId) ?? 0)))
	dragTimers.set(
		guildId,
		setTimeout(() => {
			dragTimers.delete(guildId)
			if (drags.get(guildId) !== target) return
			lastDragAt.set(guildId, Date.now())
			dragNow(guildId, target)
		}, wait),
	)
}

function onDragVoiceUpdates(p: any) {
	try {
		eventsSeen++
		for (const v of p.voiceStates ?? []) tracked.set(v.userId, v.channelId ?? null)

		if (!drags.size) return p
		const myId = S('UserStore').getCurrentUser()?.id

		for (const { userId, channelId, oldChannelId, guildId } of p.voiceStates ?? []) {
			if (!guildId || !channelId || channelId === oldChannelId) continue
			const target = drags.get(guildId)
			if (!target) continue

			if (userId === myId) {
				// I joined or switched channel: bring them.
				scheduleDrag(guildId, target)
			} else if (
				userId === target &&
				channelId !== S('SelectedChannelStore').getVoiceChannelId()
			) {
				// They joined voice or went somewhere else: bring them back to me.
				scheduleDrag(guildId, target)
			}
		}
	} catch {}
	return p
}

/** The server you are in (your voice channel's) or looking at. */
function currentGuildId(): string | null {
	try {
		const vc = S('SelectedChannelStore').getVoiceChannelId()
		const g = vc && S('ChannelStore').getChannel(vc)?.guild_id
		return g || S('SelectedGuildStore')?.getGuildId?.() || null
	} catch {
		return null
	}
}

/** Everyone currently in a voice channel of that server (except you). */
function guildVoiceMembers(guildId: string | null) {
	if (!guildId) return [] as Array<{ userId: string; name: string; where: string }>
	const myId = S('UserStore').getCurrentUser()?.id
	const out: Array<{ userId: string; name: string; where: string }> = []
	for (const ch of voiceChannels(guildId)) {
		let states: Record<string, any> = {}
		try {
			states = S('VoiceStateStore').getVoiceStatesForChannel(ch.id) ?? {}
		} catch {}
		for (const id of Object.keys(states)) {
			if (id === myId) continue
			const u = S('UserStore').getUser(id)
			out.push({ userId: id, name: u?.globalName ?? u?.username ?? id, where: ch.name })
		}
	}
	return out.slice(0, 40)
}

function nameOf(userId: string): string {
	return S('UserStore').getUser(userId)?.username ?? userId
}

function startDrag(guildId: string, userId: string) {
	drags.set(guildId, userId)
	saveDrags?.(Object.fromEntries(drags))
	say(`Dragging ${nameOf(userId)} with you, stays on until you stop it (even after restarting the app)`)
	// Bring them to your current channel right away.
	dragNow(guildId, userId, m => say(m))
	bump()
}

function stopDrag(guildId: string) {
	drags.delete(guildId)
	saveDrags?.(Object.fromEntries(drags))
	const t = dragTimers.get(guildId)
	if (t) clearTimeout(t)
	dragTimers.delete(guildId)
	say('Stopped dragging')
	bump()
}

function PickUser({
	value,
	onChange,
	members,
	label = 'User ID',
}: {
	value: string
	onChange: (id: string) => void
	members: ReturnType<typeof guildVoiceMembers>
	label?: string
}) {
	return (
		<Design.Stack spacing={12}>
			{members.length > 0 && (
				<Design.TableRowGroup title="In voice in this server">
					{members.map(m => (
						<Design.TableRow
							key={m.userId}
							label={m.name}
							subLabel={m.where}
							trailing={
								value === m.userId ? (
									<Design.TableRow.TrailingText text="Selected" />
								) : undefined
							}
							onPress={() => onChange(m.userId)}
						/>
					))}
				</Design.TableRowGroup>
			)}
			<Design.TextInput
				label={label}
				placeholder="Or paste a user ID"
				value={value}
				onChange={v => onChange(v.trim())}
				isClearable
			/>
		</Design.Stack>
	)
}

/// FAKE DEAFEN SWITCH IN THE VOICE PANEL

let deafenStatus = 'waiting: open the voice panel once'

function FakeDeafenRow() {
	const [, rerender] = useState(0)
	useEffect(() => {
		const l = () => rerender(n => n + 1)
		listeners.add(l)
		return () => {
			listeners.delete(l)
		}
	}, [])
	return (
		<Design.TableSwitchRow
			label="Fake Deafen"
			subLabel="Others see you deafened, you still hear everything"
			value={fakeDeaf}
			onValueChange={(v: boolean) => {
				fakeDeaf = v
				bump()
			}}
		/>
	)
}

/// PROFILE SHEET BUTTONS

// Status shown in the settings page, so a problem can be reported.
let profileStatus = 'waiting for the profile component (open someone\'s profile once)'

const SNOWFLAKE = /^\d{17,20}$/

function keysOfObj(o: any, n = 25): string {
	try {
		return Object.keys(o ?? {})
			.slice(0, n)
			.join(', ')
	} catch {
		return '?'
	}
}

/** Finds the user the profile sheet is about, whatever the prop is called. */
function pickUserId(props: any): string | null {
	if (!props || typeof props !== 'object') return null
	const direct =
		props.userId ??
		props.user?.id ??
		props.user_id ??
		props.profile?.userId ??
		props.userProfile?.userId ??
		props.member?.userId ??
		props.member?.user?.id
	if (typeof direct === 'string' && SNOWFLAKE.test(direct)) return direct

	for (const [k, v] of Object.entries(props)) {
		if (!/user|member|profile/i.test(k) || /guild|channel/i.test(k)) continue
		if (typeof v === 'string' && SNOWFLAKE.test(v)) return v
		const id = (v as any)?.userId ?? (v as any)?.id
		if (typeof id === 'string' && SNOWFLAKE.test(id)) return id
	}
	return null
}

function pickGuildId(props: any): string | null {
	const g = props?.guildId ?? props?.guild?.id ?? props?.member?.guildId
	return typeof g === 'string' && SNOWFLAKE.test(g) ? g : null
}

function ProfileActions({ userId, guildHint }: { userId: string; guildHint: string | null }) {
	const [, rerender] = useState(0)
	useEffect(() => {
		const l = () => rerender(n => n + 1)
		listeners.add(l)
		return () => {
			listeners.delete(l)
		}
	}, [])

	const myId = S('UserStore').getCurrentUser()?.id
	if (!userId || userId === myId) return null

	// Their voice channel decides the server, then what the profile said, then where you are.
	const theirChannel = userVoiceChannelId(userId)
	const guildId =
		(theirChannel && S('ChannelStore').getChannel(theirChannel)?.guild_id) ||
		guildHint ||
		currentGuildId()
	const name = nameOf(userId)

	const following = followUserId === userId
	const dragging = !!guildId && drags.get(guildId) === userId
	const waking = guildId ? running.get(guildId) : undefined

	return (
		<Design.TableRowGroup title="C4 Actions">
			<Design.TableRow
				label={following ? `Stop following ${name}` : 'Follow in voice'}
				subLabel={following ? 'You join every channel they join' : 'Join the same voice channel as them'}
				onPress={() => {
					if (following) {
						followUserId = ''
						say('Unfollowed', false)
						bump()
						return
					}
					followUserId = userId
					replyTo = true
					try {
						say(`Following ${name}`, false)
						if (current.executeOnFollow) triggerFollow()
					} finally {
						replyTo = false
					}
					bump()
				}}
			/>
			{guildId && (
				<Design.TableRow
					label={dragging ? `Stop dragging ${name}` : 'Drag with me'}
					subLabel="Needs Move Members. They follow every voice channel you join."
					onPress={() => (dragging ? stopDrag(guildId) : startDrag(guildId, userId))}
				/>
			)}
			{guildId && (
				<Design.TableRow
					label={waking ? 'Stop wake-up' : 'Wake up (fi9)'}
					subLabel="Needs Move Members. Moves them through the voice channels, then back."
					onPress={() => {
						if (waking) {
							waking.stop = true
							return
						}
						wake(guildId, userId, 1, m => say(m)).catch(() =>
							say('Something went wrong, stopped'),
						)
					}}
				/>
			)}
		</Design.TableRowGroup>
	)
}

export default plugin<{ jsonStorage: Storage }>({
	jsonStorage: { default: DEFAULTS, load: true },

	init({ plugin, cleanup }) {
		const st = plugin.api.jsonStorage
		saveDrags = d => st.set({ ...DEFAULTS, ...st.cache, drags: d }, true)
		st.get().then(cache => {
			if (!cache) return
			current = { ...DEFAULTS, ...cache }
			// Drags stay on after restarting the app.
			drags.clear()
			for (const [g, u] of Object.entries(current.drags ?? {})) drags.set(g, u)
			for (const [g, u] of drags) setTimeout(() => dragNow(g, u), 2000)
			bump()
		})
		cleanup(
			st.subscribe(() => {
				current = { ...DEFAULTS, ...st.cache }
			}),
		)
	},

	start({ cleanup }) {
		followUserId = ''
		lastChannelId = S('SelectedChannelStore').getVoiceChannelId() ?? null

		const send = WebSocket.prototype.send
		origSend = send
		hook = function (this: any, data: any) {
			try {
				if (typeof data === 'string' && data.includes('"op":4')) {
					const obj = JSON.parse(data)
					if (obj.op === 4 && obj.d) {
						const switchingChannel = obj.d.channel_id !== lastChannelId
						lastChannelId = obj.d.channel_id

						if (!switchingChannel) {
							// Plain toggle of mute/deafen: swallow the unmute/undeafen packet.
							if (fakeDeaf && obj.d.self_deaf === false) return
							if (fakeMute && obj.d.self_mute === false) return
						} else if (obj.d.channel_id) {
							// Joining or switching channel (including via follow): keep the fake state.
							let changed = false
							if (fakeDeaf && obj.d.self_deaf === false) {
								obj.d.self_deaf = true
								changed = true
							}
							if (fakeMute && obj.d.self_mute === false) {
								obj.d.self_mute = true
								changed = true
							}
							if (changed) data = JSON.stringify(obj)
						}
					}
				}
			} catch {
				// Not JSON or not relevant, fall through.
			}
			return send.call(this, data)
		}
		WebSocket.prototype.send = hook

		// Safety net: even if a voice event is missed, check every 3 seconds.
		clearInterval(dragPoll)
		dragPoll = setInterval(() => {
			for (const [g, u] of drags) dragNow(g, u)
		}, 3000)

		cleanup(
			onFluxEventDispatched('VOICE_STATE_UPDATES', onVoiceStateUpdates),
			onFluxEventDispatched('VOICE_STATE_UPDATES', onDragVoiceUpdates),
		)

		// Add a Fake Deafen switch under the normal Deafen switch of the voice panel.
		// The switch component is patched where it is defined AND where it is re-exported,
		// because the voice panel may import it from either.
		try {
			const patchedExports = new WeakSet<object>()
			const seenLabels: string[] = []
			let rows = 0
			const unpatches: Array<() => void> = []

			const wrap = (exp: any, key: string) => {
				try {
					if (patchedExports.has(exp) || typeof exp?.[key] !== 'function') return
					patchedExports.add(exp)
					unpatches.push(
						instead(exp, key, function (this: any, args: any[], original: any) {
							const res = original.apply(this, args)
							try {
								const p = args[0]
								const label =
									typeof p?.label === 'string' ? p.label : `<${typeof p?.label}>`
								if (seenLabels.length < 12 && !seenLabels.includes(label))
									seenLabels.push(label)
								const sub = typeof p?.subLabel === 'string' ? p.subLabel : ''
								if (label === 'Deafen' || /disables all sound/i.test(sub)) {
									rows++
									deafenStatus = `row added (${rows})`
									return (
										<Fragment>
											{res}
											<FakeDeafenRow />
										</Fragment>
									)
								}
								deafenStatus = `hooked ${unpatches.length} place(s), no Deafen row yet. switches seen: ${seenLabels.join(' | ')}`
							} catch (e: any) {
								deafenStatus = `render error: ${String(e?.message ?? e)}`
							}
							return res
						}),
					)
				} catch (e: any) {
					deafenStatus = `could not patch: ${String(e?.message ?? e)}`
				}
			}

			// 4 = FilterScopes.Initialized
			const filter = createFilterGenerator<[]>(
				(_args, _id, exports) =>
					typeof exports?.TableSwitchRow === 'function' ||
					exports?.default?.name === 'TableSwitchRow',
				() => 'c4.tableSwitchRow',
				4,
			)()
			const stopWaiting = waitForModules(filter, (exp: any) => {
				if (typeof exp?.TableSwitchRow === 'function') wrap(exp, 'TableSwitchRow')
				if (exp?.default?.name === 'TableSwitchRow') wrap(exp, 'default')
			})
			cleanup(stopWaiting, () => {
				for (const u of unpatches) u()
			})
			deafenStatus = 'waiting: open the voice panel once'
		} catch (e: any) {
			deafenStatus = `could not hook: ${String(e?.message ?? e)}`
		}

		// Add the C4 Actions group under Moderator Actions in the user profile sheet.
		let unpatch: (() => void) | undefined
		try {
			// 4 = FilterScopes.Initialized
			const filter = createFilterGenerator<[]>(
				(_args, _id, exports) =>
					exports?.default?.name === 'UserProfileModeratorActions',
				() => 'c4.userProfileModeratorActions',
				4,
			)()
			const stopWaiting = waitForModules(filter, (exp: any) => {
				try {
					unpatch = instead(exp, 'default', function (this: any, args: any[], original: any) {
						const res = original.apply(this, args)
						try {
							const props = args[0]
							const uid = pickUserId(props)
							profileStatus = `hooked. last props: ${keysOfObj(props)} | user: ${uid ?? 'not found'}`
							if (!uid) return res
							return (
								<Fragment>
									{res}
									<ProfileActions userId={uid} guildHint={pickGuildId(props)} />
								</Fragment>
							)
						} catch (e: any) {
							profileStatus = `render error: ${String(e?.message ?? e)}`
							return res
						}
					})
					profileStatus = 'hooked, open someone\'s profile'
				} catch (e: any) {
					profileStatus = `could not patch: ${String(e?.message ?? e)}`
				}
			})
			cleanup(stopWaiting, () => unpatch?.())
		} catch (e: any) {
			profileStatus = `could not set up: ${String((e as any)?.message ?? e)}`
		}
	},

	stop() {
		// Only undo the hook if nobody wrapped it after us.
		if (hook && origSend && WebSocket.prototype.send === hook)
			WebSocket.prototype.send = origSend
		hook = origSend = undefined
		clearInterval(dragPoll)
		for (const t of dragTimers.values()) clearTimeout(t)
		dragTimers.clear()
		lastDragAt.clear()
		tracked.clear()
		blockedUntil.clear()
		failAt.clear()
		// Only memory: the storage file keeps the drags so they come back on next load.
		drags.clear()
		for (const st of running.values()) st.stop = true
		running.clear()
		fakeMute = false
		fakeDeaf = false
		followUserId = ''
		lastChannelId = undefined
	},

	SettingsComponent({ api }) {
		const storage = api.jsonStorage
		const state: Storage = { ...DEFAULTS, ...(storage.use() ?? {}) }
		const [, rerender] = useState(0)
		useEffect(() => {
			const l = () => rerender(n => n + 1)
			listeners.add(l)
			return () => {
				listeners.delete(l)
			}
		}, [])

		const [followId, setFollowId] = useState(followUserId)
		const [wakeId, setWakeId] = useState('')
		const [dragId, setDragId] = useState('')
		const [rounds, setRounds] = useState(1)

		const guildId = currentGuildId()
		const members = guildVoiceMembers(guildId)
		const myId = S('UserStore').getCurrentUser()?.id
		const wakeRunning = guildId ? running.get(guildId) : undefined

		const flag = (key: keyof Storage) => (v: boolean) => storage.set({ [key]: v })

		return (
			<ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 48 }}>
				<Design.Stack spacing={20}>
					<Design.TableRowGroup
						title="Fake mute / deafen"
						description="Your mic and sound keep working while others see you as muted or deafened. Toggle mute or deafen normally in Discord after turning these on."
					>
						<Design.TableSwitchRow
							label="Fake mute"
							value={fakeMute}
							onValueChange={(v: boolean) => {
								fakeMute = v
								rerender(n => n + 1)
							}}
						/>
						<Design.TableSwitchRow
							label="Fake deafen"
							value={fakeDeaf}
							onValueChange={(v: boolean) => {
								fakeDeaf = v
								rerender(n => n + 1)
							}}
						/>
					</Design.TableRowGroup>

					<Design.Stack spacing={12}>
						<Design.Text variant="heading-lg/bold">Follow a user</Design.Text>
						<PickUser value={followId} onChange={setFollowId} members={members} />
						<Design.Button
							text={followUserId && followUserId === followId ? 'Follow again now' : 'Follow'}
							variant="primary"
							disabled={!followId || followId === myId}
							onPress={() => {
								const same = followUserId === followId
								followUserId = followId
								replyTo = true
								try {
									if (same) triggerFollow()
									else {
										say(`Following ${nameOf(followId)}`, false)
										if (state.executeOnFollow) triggerFollow()
									}
								} finally {
									replyTo = false
								}
								rerender(n => n + 1)
							}}
						/>
						{followUserId !== '' && (
							<Design.Button
								text={`Stop following ${nameOf(followUserId)}`}
								variant="secondary"
								onPress={() => {
									followUserId = ''
									say('Unfollowed', false)
									rerender(n => n + 1)
								}}
							/>
						)}
						<Design.TableRowGroup title="Follow options">
							<Design.TableSwitchRow
								label="Join right away when following"
								subLabel="Move into their voice channel as soon as you press Follow."
								value={state.executeOnFollow}
								onValueChange={flag('executeOnFollow')}
							/>
							<Design.TableSwitchRow
								label="Leave when they leave"
								subLabel="Disconnect when the followed user disconnects."
								value={state.followLeave}
								onValueChange={flag('followLeave')}
							/>
							<Design.TableSwitchRow
								label="Auto move back"
								subLabel="Go back to their channel if someone moves you."
								value={state.autoMoveBack}
								onValueChange={flag('autoMoveBack')}
							/>
							<Design.TableSwitchRow
								label="Auto rejoin"
								subLabel="Rejoin their channel if you get disconnected."
								value={state.autoRejoin}
								onValueChange={flag('autoRejoin')}
							/>
							<Design.TableSwitchRow
								label="Join when channel is no longer full"
								subLabel="Take the free spot as soon as it opens."
								value={state.channelFull}
								onValueChange={flag('channelFull')}
							/>
							<Design.TableSwitchRow
								label="Show messages for automatic follows"
								subLabel="Local message in the current chat each time the plugin moves you."
								value={state.notifyAuto}
								onValueChange={flag('notifyAuto')}
							/>
						</Design.TableRowGroup>
					</Design.Stack>

					<Design.Stack spacing={12}>
						<Design.Text variant="heading-lg/bold">Wake up (needs Move Members)</Design.Text>
						<Design.Text variant="text-sm/normal">
							Moves a person through the voice channels of this server, then puts them back.
						</Design.Text>
						<PickUser value={wakeId} onChange={setWakeId} members={members} />
						<Design.TableRowGroup title="Rounds">
							{Array.from({ length: MAX_ROUNDS }, (_, i) => i + 1).map(n => (
								<Design.TableRow
									key={n}
									label={`${n} ${n === 1 ? 'round' : 'rounds'}`}
									trailing={
										rounds === n ? (
											<Design.TableRow.TrailingText text="Selected" />
										) : undefined
									}
									onPress={() => setRounds(n)}
								/>
							))}
						</Design.TableRowGroup>
						{wakeRunning ? (
							<Design.Button
								text="Stop wake-up"
								variant="destructive"
								onPress={() => {
									wakeRunning.stop = true
								}}
							/>
						) : (
							<Design.Button
								text="Start wake-up"
								variant="primary"
								disabled={!guildId || !wakeId || wakeId === myId}
								onPress={() => {
									if (!guildId) return
									wake(guildId, wakeId, rounds, m => say(m)).catch(() =>
										say('Something went wrong, stopped'),
									)
								}}
							/>
						)}
					</Design.Stack>

					<Design.Stack spacing={12}>
						<Design.Text variant="heading-lg/bold">Drag (needs Move Members)</Design.Text>
						<Design.Text variant="text-sm/normal">
							The person is moved to every voice channel you join in this server. It stays on after restarting the app until you stop it.
						</Design.Text>
						<PickUser value={dragId} onChange={setDragId} members={members} />
						<Design.Button
							text="Start dragging"
							variant="primary"
							disabled={!guildId || !dragId || dragId === myId}
							onPress={() => guildId && startDrag(guildId, dragId)}
						/>
						{drags.size > 0 && (
							<Design.TableRowGroup title="Active drags (tap to stop)">
								{[...drags].map(([g, u]) => {
									const gname = S('GuildStore').getGuild(g)?.name ?? g
									return (
										<Design.TableRow
											key={g}
											label={nameOf(u)}
											subLabel={gname}
											onPress={() => stopDrag(g)}
										/>
									)
								})}
							</Design.TableRowGroup>
						)}
						<Design.Button
							text="Show drag debug"
							variant="tertiary"
							size="sm"
							onPress={() => {
								const g = guildId
								const u = g ? drags.get(g) : undefined
								const api2 = rest()
								say(
									[
										`server: ${g ?? 'none'}`,
										`dragging: ${u ?? 'nobody'}`,
										`me in voice: ${S('SelectedChannelStore').getVoiceChannelId() ?? 'no'}`,
										`they in voice: ${u ? (userVoiceChannelId(u) ?? 'no') : '-'}`,
										`RestAPI.patch: ${typeof api2?.patch}`,
										`voice events seen: ${eventsSeen}`,
										`blocked for: ${g ? Math.max(0, Math.round(((blockedUntil.get(g) ?? 0) - Date.now()) / 1000)) : 0}s`,
									].join('\n'),
									false,
								)
								if (g && u) dragNow(g, u, m => say(m, false))
							}}
						/>
					</Design.Stack>

					<Design.Text variant="text-xs/normal" selectable>
						{`Profile buttons: ${profileStatus}\nFake Deafen row: ${deafenStatus}`}
					</Design.Text>

					{logs.length > 0 && (
						<Design.Card>
							<Design.Stack spacing={8} style={{ padding: 12 }}>
								<Design.Text variant="text-sm/normal" selectable>
									{logs.join('\n')}
								</Design.Text>
								<Design.Button
									text="Clear"
									size="sm"
									variant="tertiary"
									onPress={() => {
										logs.length = 0
										notify()
									}}
								/>
							</Design.Stack>
						</Design.Card>
					)}
				</Design.Stack>
			</ScrollView>
		)
	},
})
