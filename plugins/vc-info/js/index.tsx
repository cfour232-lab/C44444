import { Design } from '@valenced/discord/design'
import { onAnyFluxEventDispatched, Stores } from '@valenced/discord/flux'
import { Clipboard } from '@valenced/externals/react-native-clipboard'
import { useCallback, useState } from 'react'
import { ScrollView } from 'react-native'

const S = (name: string): any => (Stores as Record<string, any>)[name]

const bit = (n: number) => BigInt(1) << BigInt(n)

// [name, bit index]
const PERMS: Array<[string, number]> = [
	['Administrator', 3],
	['View Channel', 10],
	['Connect', 20],
	['Speak', 21],
	['Video / Stream', 9],
	['Use Voice Activity', 25],
	['Priority Speaker', 8],
	['Mute Members', 22],
	['Deafen Members', 23],
	['Move Members', 24],
	['Manage Channel', 4],
	['Manage Permissions', 28],
	['Create Invite', 0],
	['Use Soundboard', 42],
	['Use External Sounds', 45],
	['Set Voice Status', 48],
	['Send Voice Messages', 46],
	['Use Activities', 39],
	['Request to Speak', 32],
]

const TYPES: Record<number, string> = { 2: 'Voice', 13: 'Stage' }

// Voice events Discord dispatches while you connect. The last payload of each
// is kept so the report can look for ip/port fields in them.
const EVENT_RE = /RTC|VOICE_SERVER|MEDIA_ENGINE|VOICE_CONNECTION/
const seenEvents = new Map<string, any>()

const WANT =
	/^(ip|address|port|hostname|endpoint|localaddress|remoteaddress|localip|remoteip|server|region)$/i
// Never print anything that looks like a credential.
const SKIP = /token|key|secret|password|auth/i

function scan(
	obj: any,
	path: string,
	out: Set<string>,
	depth = 0,
	visited = new Set<any>(),
) {
	if (!obj || typeof obj !== 'object' || depth > 4 || visited.has(obj)) return
	visited.add(obj)
	let keys: string[] = []
	try {
		keys = Object.keys(obj)
	} catch {
		return
	}
	for (const k of keys.slice(0, 60)) {
		if (SKIP.test(k)) continue
		let v: any
		try {
			v = obj[k]
		} catch {
			continue
		}
		if (WANT.test(k) && (typeof v === 'string' || typeof v === 'number'))
			out.add(`${path}${k}: ${v}`)
		else if (v && typeof v === 'object')
			scan(v, `${path}${k}.`, out, depth + 1, visited)
	}
}

function getStats(conn: any): Promise<any> {
	return new Promise(resolve => {
		let done = false
		const finish = (v: any) => {
			if (!done) {
				done = true
				resolve(v)
			}
		}
		setTimeout(() => finish(null), 1500)
		try {
			const r = conn.getStats?.((st: any) => finish(st))
			if (r && typeof r.then === 'function')
				r.then(finish).catch(() => finish(null))
		} catch {
			finish(null)
		}
	})
}

async function connectionDetails(): Promise<string[]> {
	const found = new Set<string>()
	const debug: string[] = []

	// 1) payloads of the voice events
	for (const [type, data] of seenEvents) scan(data, `${type}.`, found)
	debug.push(
		`events seen: ${
			seenEvents.size
				? [...seenEvents.keys()].join(', ')
				: 'none (leave and rejoin the VC, then refresh)'
		}`,
	)

	// 2) the media engine connection objects (+ their stats)
	try {
		const engine = S('MediaEngineStore')?.getMediaEngine?.()
		const raw = engine?.connections
		const conns: any[] = raw
			? Array.isArray(raw)
				? raw
				: Array.from(raw.values?.() ?? raw)
			: []
		debug.push(`media engine connections: ${conns.length}`)
		for (const [i, c] of conns.entries()) {
			scan(c, `connection${i}.`, found)
			const stats = await getStats(c)
			if (stats) scan(stats, `connection${i}.stats.`, found)
		}
	} catch {
		debug.push('media engine: not available')
	}

	const out: string[] = ['', 'CONNECTION DETAILS (best effort)']
	if (found.size) out.push([...found].slice(0, 40).join('\n'))
	else out.push('no ip/port field exposed on this Discord version')
	out.push(debug.join('\n'))
	return out
}

function call(obj: any, method: string, ...args: any[]) {
	try {
		const fn = obj?.[method]
		if (typeof fn !== 'function') return undefined
		const r = fn.apply(obj, args)
		return r === undefined || r === null ? fn.call(obj, 'default') : r
	} catch {
		return undefined
	}
}

function hasPerm(n: number, channel: any): boolean | null {
	try {
		return !!S('PermissionStore').can(bit(n), channel)
	} catch {
		return null
	}
}

async function resolveIPs(host: string): Promise<string[]> {
	try {
		const r = await fetch(
			`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=A`,
			{ headers: { accept: 'application/dns-json' } },
		)
		const j = await r.json()
		return (j.Answer ?? [])
			.filter((a: any) => a.type === 1)
			.map((a: any) => a.data)
	} catch {
		return []
	}
}

function memberLine(userId: string, st: any): string {
	const u = S('UserStore').getUser(userId)
	const flags: string[] = []
	if (st.selfMute) flags.push('muted')
	if (st.selfDeaf) flags.push('deaf')
	if (st.mute) flags.push('server-muted')
	if (st.deaf) flags.push('server-deaf')
	if (st.selfStream) flags.push('streaming')
	if (st.selfVideo) flags.push('camera')
	if (st.suppress) flags.push('suppressed')
	return `${u?.username ?? userId}${flags.length ? ` [${flags.join(', ')}]` : ''}`
}

async function buildInfo(channelId: string): Promise<string> {
	const ChannelStore = S('ChannelStore')
	const channel = ChannelStore.getChannel(channelId)
	if (!channel) return 'Channel not found'

	const guild = channel.guild_id
		? S('GuildStore').getGuild(channel.guild_id)
		: null
	const parent = channel.parent_id
		? ChannelStore.getChannel(channel.parent_id)
		: null

	const out: string[] = []

	out.push('CHANNEL')
	out.push(`${channel.name ?? 'DM call'} (${channel.id})`)
	out.push(
		`type: ${TYPES[channel.type] ?? channel.type} | server: ${guild?.name ?? 'none'} | category: ${parent?.name ?? 'none'}`,
	)
	const extra: string[] = []
	if (channel.bitrate)
		extra.push(`bitrate: ${Math.round(channel.bitrate / 1000)} kbps`)
	extra.push(`user limit: ${channel.userLimit || 'none'}`)
	extra.push(`region: ${channel.rtcRegion ?? 'auto'}`)
	if (channel.videoQualityMode)
		extra.push(
			`video quality: ${channel.videoQualityMode === 2 ? '720p' : 'auto'}`,
		)
	out.push(extra.join(' | '))

	// Voice server, only when connected to this channel.
	if (S('SelectedChannelStore').getVoiceChannelId() === channelId) {
		const RTC = S('RTCConnectionStore')
		out.push('')
		out.push('VOICE SERVER')

		const rawHost = call(RTC, 'getHostname')
		if (rawHost) {
			const [host, port] = String(rawHost).split(':')
			out.push(`hostname: ${host}`)
			out.push(`port: ${port ?? '443 (voice WebSocket)'}`)
			const ips = await resolveIPs(host)
			out.push(`IP: ${ips.length ? ips.join(', ') : 'could not resolve'}`)
		} else {
			out.push('hostname: not available in this Discord version')
		}

		const state = call(RTC, 'getState')
		const avg = call(RTC, 'getAveragePing')
		const last = call(RTC, 'getLastPing')
		const quality = call(RTC, 'getQuality')
		const conn = call(RTC, 'getRTCConnectionId')
		const parts: string[] = []
		if (state !== undefined) parts.push(`state: ${state}`)
		if (avg !== undefined) parts.push(`avg ping: ${Math.round(Number(avg))} ms`)
		if (last !== undefined) parts.push(`last ping: ${last} ms`)
		if (quality !== undefined) parts.push(`quality: ${quality}`)
		if (parts.length) out.push(parts.join(' | '))
		if (conn) out.push(`connection id: ${conn}`)
		out.push(...(await connectionDetails()))
	}

	let states: Record<string, any> = {}
	try {
		states = S('VoiceStateStore').getVoiceStatesForChannel(channelId) ?? {}
	} catch {}
	const ids = Object.keys(states)
	out.push('')
	out.push(`MEMBERS (${ids.length})`)
	out.push(
		ids.length
			? ids
					.slice(0, 40)
					.map(id => memberLine(id, states[id]))
					.join('\n')
			: 'nobody',
	)
	if (ids.length > 40) out.push(`... and ${ids.length - 40} more`)

	out.push('')
	out.push('YOUR PERMISSIONS HERE')
	out.push(
		PERMS.map(([name, n]) => {
			const r = hasPerm(n, channel)
			return `${r === null ? '?' : r ? '✓' : '✗'} ${name}`
		}).join('\n'),
	)
	try {
		const raw = S('PermissionStore').getChannelPermissions?.(channel)
		if (raw !== undefined && raw !== null)
			out.push(`raw bitfield: ${raw.toString()}`)
	} catch {}

	return out.join('\n')
}

/** Voice channels of the server you are in (or viewing). */
function listVoiceChannels(): Array<{ id: string; name: string }> {
	try {
		const myVc = S('SelectedChannelStore').getVoiceChannelId()
		const guildId =
			(myVc && S('ChannelStore').getChannel(myVc)?.guild_id) ||
			S('SelectedGuildStore')?.getGuildId?.()
		if (!guildId) return []
		const all = S('ChannelStore').getMutableGuildChannelsForGuild(guildId)
		return Object.values<any>(all ?? {})
			.filter(c => c.type === 2 || c.type === 13)
			.sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
			.map(c => ({ id: c.id as string, name: c.name as string }))
	} catch {
		return []
	}
}

export default plugin({
	start({ cleanup }) {
		seenEvents.clear()
		// Remember the last payload of every voice/RTC event.
		// The patch must return the payload or Discord drops the event.
		cleanup(
			onAnyFluxEventDispatched(payload => {
				try {
					const t = payload?.type
					if (typeof t === 'string' && EVENT_RE.test(t)) seenEvents.set(t, payload)
				} catch {}
				return payload
			}),
		)
	},

	stop() {
		seenEvents.clear()
	},

	SettingsComponent() {
		const [report, setReport] = useState('')
		const [loading, setLoading] = useState(false)
		const [channelId, setChannelId] = useState('')
		const [version, setVersion] = useState(0)

		const run = useCallback(async (id?: string) => {
			const target = (id ?? '').trim() || S('SelectedChannelStore').getVoiceChannelId()
			if (!target) {
				setReport('You are not in a voice channel. Join one or pick a channel below.')
				return
			}
			setLoading(true)
			try {
				setReport(await buildInfo(target))
			} catch (e: any) {
				setReport(`VC Info failed: ${String(e?.message ?? e)}`)
			} finally {
				setLoading(false)
				setVersion(v => v + 1)
			}
		}, [])

		const channels = listVoiceChannels()

		return (
			<ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 48 }}>
				<Design.Stack spacing={16}>
					<Design.Button
						text="Inspect my current voice channel"
						variant="primary"
						loading={loading}
						onPress={() => run()}
					/>

					<Design.TextInput
						label="Channel ID (optional)"
						placeholder="Any voice channel ID"
						value={channelId}
						onChange={setChannelId}
						isClearable
					/>
					<Design.Button
						text="Inspect this channel ID"
						variant="secondary"
						disabled={!channelId.trim() || loading}
						onPress={() => run(channelId)}
					/>

					{channels.length > 0 && (
						<Design.TableRowGroup title="Voice channels in this server">
							{channels.slice(0, 30).map(c => (
								<Design.TableRow
									key={c.id}
									label={c.name}
									arrow
									onPress={() => run(c.id)}
								/>
							))}
						</Design.TableRowGroup>
					)}

					{report !== '' && (
						<Design.Card>
							<Design.Stack spacing={8} style={{ padding: 12 }}>
								<Design.Text key={version} variant="text-sm/normal" selectable>
									{report}
								</Design.Text>
								<Design.Button
									text="Copy"
									size="sm"
									variant="tertiary"
									onPress={() => Clipboard.setString(report)}
								/>
							</Design.Stack>
						</Design.Card>
					)}
				</Design.Stack>
			</ScrollView>
		)
	},
})
