import { Design } from '@valenced/discord/design'
import { Stores } from '@valenced/discord/flux'
import { lookupModule } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { useRef, useState } from 'react'
import { ScrollView } from 'react-native'

const S = (name: string): any => (Stores as Record<string, any>)[name]

// Pause between two deletions so Discord does not rate-limit you.
const DELETE_GAP_MS = 700
// Normal message and reply.
const DELETABLE_TYPES = [0, 19]

let restCache: any
function rest(): any {
	if (restCache) return restCache
	const first = lookupModule(withProps('getAPIBaseURL', 'get'))[0] as any
	const second = first ? undefined : (lookupModule(withProps('get', 'post', 'del'))[0] as any)
	return (restCache = first ?? second)
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

async function dmChannelId(userId: string): Promise<string | null> {
	try {
		const known = S('ChannelStore').getDMFromUserId?.(userId)
		if (known) return known
	} catch {}
	try {
		const res = await rest().post({
			url: '/users/@me/channels',
			body: { recipient_id: userId },
		})
		return res?.body?.id ?? null
	} catch {
		return null
	}
}

async function fetchPage(channelId: string, before?: string): Promise<any[]> {
	const res = await rest().get({
		url: `/channels/${channelId}/messages?limit=100${before ? `&before=${before}` : ''}`,
	})
	return res?.body ?? []
}

async function del(
	channelId: string,
	messageId: string,
	retry = true,
): Promise<boolean> {
	try {
		await rest().del({ url: `/channels/${channelId}/messages/${messageId}` })
		return true
	} catch (e: any) {
		if (e?.status === 429 && retry) {
			const s = Math.min(Number(e?.body?.retry_after ?? 1), 15)
			await sleep(s * 1000 + 100)
			return del(channelId, messageId, false)
		}
		// Already gone.
		if (e?.status === 404) return true
		return false
	}
}

interface PurgeState {
	stop: boolean
}

async function purge(
	state: PurgeState,
	opts: {
		userId: string
		amount: number
		close: boolean
		log: (m: string) => void
	},
) {
	const { userId, amount, close, log } = opts
	const myId = S('UserStore').getCurrentUser()?.id
	const name = S('UserStore').getUser(userId)?.username ?? userId

	const channelId = await dmChannelId(userId)
	if (!channelId) return log('Could not find your DM with that user')

	log(
		`Deleting your messages with ${name}${amount ? ` (up to ${amount})` : ' (all)'}...`,
	)

	let deleted = 0
	let failed = 0
	let before: string | undefined
	let done = false

	while (!done && !state.stop) {
		const page = await fetchPage(channelId, before)
		if (!page.length) break
		before = page[page.length - 1].id

		for (const m of page) {
			if (state.stop) break
			if (m.author?.id !== myId || !DELETABLE_TYPES.includes(m.type)) continue

			if (await del(channelId, m.id)) deleted++
			else if (++failed >= 5) {
				log('Too many errors in a row, stopped')
				done = true
				break
			}

			if (amount && deleted >= amount) {
				done = true
				break
			}
			if (deleted > 0 && deleted % 10 === 0) log(`${deleted} deleted so far...`)
			await sleep(DELETE_GAP_MS)
		}
		if (page.length < 100) break
	}

	if (close && !state.stop) {
		try {
			await rest().del({ url: `/channels/${channelId}` })
		} catch {}
	}
	log(
		state.stop
			? `Stopped. ${deleted} of your messages deleted.`
			: `Done. ${deleted} of your messages deleted${close ? ' and the DM was closed' : ''}.`,
	)
}

/** DM channels with one person, newest first. */
function listDMs(): Array<{ userId: string; name: string }> {
	try {
		const list: any[] = S('ChannelStore').getSortedPrivateChannels?.() ?? []
		return list
			.filter(c => c.type === 1 && c.recipients?.[0])
			.slice(0, 40)
			.map(c => {
				const id = c.recipients[0] as string
				const u = S('UserStore').getUser(id)
				return { userId: id, name: (u?.globalName ?? u?.username ?? id) as string }
			})
	} catch {
		return []
	}
}

const AMOUNTS = [10, 50, 100, 500, 0]

let activeRun: PurgeState | null = null

export default plugin({
	stop() {
		if (activeRun) activeRun.stop = true
	},

	SettingsComponent() {
		const [userId, setUserId] = useState('')
		const [amount, setAmount] = useState(50)
		const [close, setClose] = useState(false)
		const [armed, setArmed] = useState(false)
		const [running, setRunning] = useState(false)
		const [lines, setLines] = useState<string[]>([])
		const runRef = useRef<PurgeState | null>(null)

		const name = userId ? (S('UserStore').getUser(userId)?.username ?? userId) : ''
		const log = (m: string) => setLines(l => [...l.slice(-30), m])

		const start = async () => {
			if (!userId || activeRun) return
			const state: PurgeState = { stop: false }
			runRef.current = state
			activeRun = state
			setRunning(true)
			setArmed(false)
			setLines([])
			try {
				await purge(state, { userId, amount, close, log })
			} catch {
				log('Something went wrong, stopped')
			} finally {
				activeRun = null
				runRef.current = null
				setRunning(false)
			}
		}

		const dms = listDMs()

		return (
			<ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 48 }}>
				<Design.Stack spacing={16}>
					{dms.length > 0 && (
						<Design.TableRowGroup title="Pick a DM">
							{dms.map(d => (
								<Design.TableRow
									key={d.userId}
									label={d.name}
									trailing={
										userId === d.userId ? (
											<Design.TableRow.TrailingText text="Selected" />
										) : undefined
									}
									disabled={running}
									onPress={() => {
										setUserId(d.userId)
										setArmed(false)
									}}
								/>
							))}
						</Design.TableRowGroup>
					)}

					<Design.TextInput
						label="Or user ID"
						placeholder="The person's user ID"
						value={userId}
						onChange={v => {
							setUserId(v.trim())
							setArmed(false)
						}}
						isDisabled={running}
						isClearable
					/>

					<Design.TableRowGroup title="How many of YOUR messages">
						{AMOUNTS.map(n => (
							<Design.TableRow
								key={n}
								label={n === 0 ? 'All of them' : `Up to ${n}`}
								trailing={
									amount === n ? (
										<Design.TableRow.TrailingText text="Selected" />
									) : undefined
								}
								disabled={running}
								onPress={() => {
									setAmount(n)
									setArmed(false)
								}}
							/>
						))}
					</Design.TableRowGroup>

					<Design.TableRowGroup title="Options">
						<Design.TableSwitchRow
							label="Close the DM when done"
							subLabel="Removes it from your DM list."
							value={close}
							onValueChange={(v: boolean) => {
								setClose(v)
								setArmed(false)
							}}
							disabled={running}
						/>
					</Design.TableRowGroup>

					{!running && !armed && (
						<Design.Button
							text="Preview"
							variant="primary"
							disabled={!userId || userId === S('UserStore').getCurrentUser()?.id}
							onPress={() => setArmed(true)}
						/>
					)}

					{!running && armed && (
						<Design.Card>
							<Design.Stack spacing={12} style={{ padding: 12 }}>
								<Design.Text variant="text-md/semibold">
									Nothing deleted yet
								</Design.Text>
								<Design.Text variant="text-sm/normal">
									{`This will delete ${amount ? `up to ${amount}` : 'ALL'} of YOUR messages in your DM with ${name}${close ? ' and close the DM' : ''}. It cannot be undone. The other person's messages stay.`}
								</Design.Text>
								<Design.Button
									text="Delete for real"
									variant="destructive"
									onPress={start}
								/>
								<Design.Button
									text="Cancel"
									variant="secondary"
									onPress={() => setArmed(false)}
								/>
							</Design.Stack>
						</Design.Card>
					)}

					{running && (
						<Design.Button
							text="Stop"
							variant="destructive"
							onPress={() => {
								if (runRef.current) runRef.current.stop = true
							}}
						/>
					)}

					{lines.length > 0 && (
						<Design.Card>
							<Design.Text variant="text-sm/normal" style={{ padding: 12 }}>
								{lines.join('\n')}
							</Design.Text>
						</Design.Card>
					)}
				</Design.Stack>
			</ScrollView>
		)
	},
})
