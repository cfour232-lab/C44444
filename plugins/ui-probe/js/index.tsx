import { Design } from '@valenced/discord/design'
import { Clipboard } from '@valenced/externals/react-native-clipboard'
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
		return (
			<ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 48 }}>
				<Design.Stack spacing={12}>
					<Design.Text variant="text-sm/normal">
						1) Join a voice channel and open the voice panel once. 2) Press Scan here. 3) Copy and send the result.
					</Design.Text>
					<Design.Button text="Scan" variant="primary" onPress={() => setText(scan())} />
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
