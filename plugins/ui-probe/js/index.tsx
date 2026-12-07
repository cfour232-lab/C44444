import { Design } from '@valenced/discord/design'
import { Clipboard } from '@valenced/externals/react-native-clipboard'
import { Stores } from '@valenced/discord/flux'
import { lookupModules } from '@valenced/modules/finders'
import { withProps } from '@valenced/modules/finders/filters'
import { before } from '@valenced/patcher'
import { useState } from 'react'
import { ScrollView } from 'react-native'

// Names that could be the profile sheet or its moderator actions.
const NAME_RE =
	/VoiceChanger|VoiceEffect|VoiceFilter|Voicemod|VoiceMask|PitchShift|setPitch|AudioEffect|Soundboard|Clips|Clip[A-Z]|Reverb|Robot|Distort|InputVolume|NoiseSuppress|setNoise|setEchoCancel|AudioSubsystem|MediaEngine/i

// Native modules that could hold the audio engine.
const NATIVE_RE = /voice|audio|media|rtc|sound|clip|record|webrtc|dcd/i

// What the Moderator Actions group received the last time it rendered.
let captured = ''

const keysOf = (o: any, n = 25) => {
	try {
		return Object.keys(o ?? {})
			.slice(0, n)
			.join(', ')
	} catch {
		return '?'
	}
}

function describeChild(c: any, i: number): string {
	try {
		if (!c || typeof c !== 'object') return `  child ${i}: ${typeof c}`
		const t = c.type
		const name = t?.displayName ?? t?.name ?? (typeof t === 'string' ? t : typeof t)
		const p = c.props ?? {}
		const label = typeof p.label === 'string' ? ` label="${p.label}"` : ''
		return `  child ${i}: <${name}${label}> props: ${keysOf(p)}`
	} catch {
		return `  child ${i}: ?`
	}
}

function scan(): string {
	const hits = new Set<string>()
	let count = 0
	try {
		for (const [exp, id] of lookupModules(withProps('default'), {
			initialize: false,
		} as any) as Iterable<[any, number]>) {
			count++
			const targets: Array<[string, any]> = [['default', exp?.default]]
			for (const k of Object.keys(exp ?? {}).slice(0, 40)) {
				if (k !== 'default') targets.push([k, exp[k]])
			}
			for (const [k, v] of targets) {
				let fname = ''
				try {
					fname = typeof v === 'function' ? (v.displayName ?? v.name ?? '') : ''
				} catch {}
				if (NAME_RE.test(k) || NAME_RE.test(fname))
					hits.add(`m${id}: ${k}${fname && fname !== k ? ` (fn ${fname})` : ''}`)
			}
		}
	} catch (e: any) {
		hits.add(`scan error: ${String(e?.message ?? e)}`)
	}
	let natives = ''
	try {
		const proxy = (globalThis as any).nativeModuleProxy
		natives = Object.keys(proxy ?? {})
			.filter(k => NATIVE_RE.test(k))
			.join(', ')
	} catch {}
	return [
		`modules scanned: ${count}`,
		`native modules: ${natives || 'none visible'}`,
		`matches: ${hits.size}`,
		...[...hits].slice(0, 120),
		'',
		'MODERATOR ACTIONS GROUP',
		captured || 'not seen yet: open the profile of someone in voice (where you see Moderator Actions), then come back and press Scan again',
	].join('\n')
}


const SKIP_FN_KEYS = ['length', 'name', 'prototype', 'arguments', 'caller']

/** Lists what the given Metro modules export (names only, nothing is called). */
function inspect(ids: number[]): string {
	const want = new Set(ids)
	const out: string[] = []
	const found = new Set<number>()
	try {
		for (const [exp, id] of lookupModules(withProps('default'), {
			initialize: false,
		} as any) as Iterable<[any, number]>) {
			if (!want.has(id)) continue
			found.add(id)
			out.push(`MODULE ${id}`)
			out.push(`  exports: ${keysOf(exp, 50)}`)
			const d = exp?.default
			try {
				if (typeof d === 'function') {
					out.push(`  default: function ${d.name} (${d.length} args)`)
					const own = Object.getOwnPropertyNames(d).filter(k => !SKIP_FN_KEYS.includes(k))
					if (own.length) out.push(`  default props: ${own.slice(0, 60).join(', ')}`)
					const proto = Object.getOwnPropertyNames(d.prototype ?? {}).filter(k => k !== 'constructor')
					if (proto.length) out.push(`  default methods: ${proto.slice(0, 80).join(', ')}`)
				} else if (d && typeof d === 'object') {
					out.push(`  default object keys: ${keysOf(d, 80)}`)
					const proto = Object.getOwnPropertyNames(Object.getPrototypeOf(d) ?? {}).filter(k => k !== 'constructor')
					if (proto.length) out.push(`  default methods: ${proto.slice(0, 80).join(', ')}`)
				}
			} catch {}
			for (const k of Object.keys(exp ?? {}).filter(k => k !== 'default').slice(0, 20)) {
				const v = exp[k]
				if (typeof v === 'function') {
					const own = Object.getOwnPropertyNames(v).filter(x => !SKIP_FN_KEYS.includes(x))
					const proto = Object.getOwnPropertyNames(v.prototype ?? {}).filter(x => x !== 'constructor')
					if (own.length || proto.length)
						out.push(`  ${k}: ${[...own, ...proto.map(p => `#${p}`)].slice(0, 40).join(', ')}`)
				}
			}
		}
	} catch (e: any) {
		out.push(`inspect error: ${String(e?.message ?? e)}`)
	}
	for (const id of ids) if (!found.has(id)) out.push(`MODULE ${id}: not found (open the voice panel / a clip first, then try again)`)
	return out.join('\n')
}


const ENGINE_METHODS = [
	'hasClipsV3Support',
	'setClipsRecordingEnabled',
	'setClipBufferLength',
	'saveClipEx',
	'exportClipToFile',
	'startLocalAudioRecording',
	'stopLocalAudioRecording',
	'startRecordingRawSamples',
	'stopRecordingRawSamples',
	'applyMediaFilterSettings',
	'setNcModels',
	'setAudioMixerOptions',
	'setLoopback',
	'getAudioSubsystem',
	'getAudioLayer',
	'getLoopback',
]
// Only getters: nothing here starts, stops or changes anything.
const SAFE_CALLS = ['hasClipsV3Support', 'getAudioSubsystem', 'getAudioLayer', 'getLoopback']

const withTimeout = (p: any, ms = 1500) =>
	Promise.race([Promise.resolve(p), new Promise(r => setTimeout(() => r('(no answer)'), ms))])

/** Read-only check of the media engine: which functions exist, how many args, and the safe getters. */
async function engineCheck(): Promise<string> {
	const out: string[] = []
	let engine: any
	try {
		engine = (Stores as Record<string, any>).MediaEngineStore?.getMediaEngine?.()
	} catch {}
	if (!engine) return 'No media engine yet: join a voice channel first, then press again.'

	out.push(`engine: ${engine?.constructor?.name ?? typeof engine}`)
	for (const m of ENGINE_METHODS) {
		const f = engine[m]
		out.push(`${m}: ${typeof f === 'function' ? `function (${f.length} args)` : typeof f}`)
	}
	out.push('')
	out.push('SAFE GETTERS')
	for (const m of SAFE_CALLS) {
		try {
			if (typeof engine[m] !== 'function') continue
			const r = await withTimeout(engine[m]())
			out.push(`${m}() = ${typeof r === 'object' ? JSON.stringify(r)?.slice(0, 200) : String(r)}`)
		} catch (e: any) {
			out.push(`${m}() failed: ${String(e?.message ?? e)}`)
		}
	}
	return out.join('\n')
}

export default plugin({
	start({ cleanup }) {
		captured = ''
		try {
			cleanup(
				before(Design as any, 'TableRowGroup', ([props]: any[]) => {
					try {
						if (props?.title === 'Moderator Actions' && !captured) {
							const kids = Array.isArray(props.children)
								? props.children
								: [props.children]
							const stack = String(new Error().stack ?? '')
								.split('\n')
								.slice(1, 9)
								.join('\n')
							captured = [
								`group props: ${keysOf(props)}`,
								`children: ${kids.length}`,
								...kids.slice(0, 10).map(describeChild),
								'stack:',
								stack,
							].join('\n')
						}
					} catch {}
					return undefined
				}),
			)
		} catch (e: any) {
			captured = `could not hook TableRowGroup: ${String(e?.message ?? e)}`
		}
	},

	stop() {
		captured = ''
	},

	SettingsComponent() {
		const [text, setText] = useState('')
		const [ids, setIds] = useState('5738, 19295, 18485, 15777')
		return (
			<ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 48 }}>
				<Design.Stack spacing={12}>
					<Design.Text variant="text-sm/normal">
						1) Join a voice channel and open the voice panel once. 2) Press Scan here. 3) Copy and send the result.
					</Design.Text>
					<Design.Button text="Scan" variant="primary" onPress={() => setText(scan())} />
					<Design.TextInput
						label="Module IDs to inspect"
						value={ids}
						onChange={setIds}
						isClearable
					/>
					<Design.Button
						text="Check the media engine (read-only)"
						variant="secondary"
						onPress={async () => setText(await engineCheck())}
					/>
					<Design.Button
						text="Inspect these modules"
						variant="secondary"
						onPress={() =>
							setText(
								inspect(
									ids
										.split(/[ ,]+/)
										.map(x => Number(x))
										.filter(n => Number.isFinite(n) && n > 0),
								),
							)
						}
					/>
					{text !== '' && (
						<Design.Card>
							<Design.Stack spacing={8} style={{ padding: 12 }}>
								<Design.Text variant="text-xs/normal" selectable>
									{text}
								</Design.Text>
								<Design.Button
									text="Copy"
									size="sm"
									variant="tertiary"
									onPress={() => Clipboard.setString(text)}
								/>
							</Design.Stack>
						</Design.Card>
					)}
				</Design.Stack>
			</ScrollView>
		)
	},
})
