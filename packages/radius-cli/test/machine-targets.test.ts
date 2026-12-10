import assert from 'node:assert/strict'
import test from 'node:test'

import { buildMoveTargets, formatMoveTargets } from '../src/machine-targets.js'
import { shellQuote, type MachineRecord, type MachineStatus } from '../src/machines.js'
import type { SshConfigHost } from '../src/ssh-config.js'

function record(overrides: Partial<MachineRecord>): MachineRecord {
  return {
    addedAt: '2026-12-01T00:00:00.000Z',
    appVersion: '0.1.105',
    arch: 'arm64',
    cliVersion: '0.1.63',
    hostname: 'studio.local',
    lastSeenAt: '2026-12-01T00:00:00.000Z',
    machineId: 'm-1',
    name: 'studio',
    osVersion: '26.1',
    target: 'studio',
    user: 'me',
    ...overrides,
  }
}

function sshHost(alias: string, overrides: Partial<SshConfigHost> = {}): SshConfigHost {
  return { alias, aliases: [], gitOnly: false, hostname: `${alias}.lan`, port: null, user: 'me', ...overrides }
}

const byMachine = (report: ReturnType<typeof buildMoveTargets>, machine: string) =>
  report.targets.find((target) => target.machine === machine)

test('lists this Mac, Cloud Macs, added Macs, ssh hosts and Amika rigs with what each needs', () => {
  const report = buildMoveTargets({
    app: {
      cloudMacs: true,
      otherMacs: true,
      hosts: [
        { name: 'Cloud Mac 1', kind: 'cloud_mac', target: 'cloud:vm_0123456789abcdef01234567', cloudVmState: 'stopped' },
        { name: 'studio', kind: 'machine', target: 'studio' },
        { name: 'mini', kind: 'ssh_host', target: 'mini' },
      ],
    },
    machines: [
      record({}),
      record({ name: 'barn', target: 'amika:barn', machineId: 'm-2', hostname: 'barn.local' }),
    ],
    sshHosts: [sshHost('studio'), sshHost('mini'), sshHost('github.com', { gitOnly: true }), sshHost('box', { hostname: null })],
    amika: {
      available: true,
      rigs: [
        { name: 'barn', target: 'amika:barn', host: 'barn', id: 'r1', runtime: 'bare_metal', state: 'running' },
        { name: 'attic', target: 'amika:attic', host: 'attic', id: 'r2', runtime: 'bare_metal', state: 'running' },
        { name: 'shed', target: 'amika:shed', host: 'shed', id: 'r3', runtime: 'bare_metal', state: 'stopped' },
      ],
    },
    quote: shellQuote,
  })

  assert.deepEqual(report.app, { reachable: true, cloudMacs: true, otherMacs: true })
  assert.equal(byMachine(report, 'local')?.move, 'ready')

  const cloud = byMachine(report, 'Cloud Mac 1')
  assert.equal(cloud?.kind, 'cloud_mac')
  assert.match(cloud?.note ?? '', /wakes on the move/u)
  assert.equal(byMachine(report, 'Cloud Mac')?.move, 'ready')
  assert.equal(byMachine(report, 'New Cloud Mac')?.move, 'ready')

  // Added Macs are not connected to without --check.
  const studio = byMachine(report, 'studio')
  assert.equal(studio?.kind, 'machine')
  assert.equal(studio?.move, 'unchecked')
  assert.deepEqual(studio?.installRadius, ['radius --on studio app status --launch --json'])
  // ...and never listed a second time as an ssh host.
  assert.equal(report.targets.filter((target) => target.machine === 'studio').length, 1)

  const barn = byMachine(report, 'barn')
  assert.equal(barn?.via, 'amika')
  assert.equal(barn?.state, 'running')

  const attic = byMachine(report, 'attic')
  assert.equal(attic?.kind, 'amika_rig')
  assert.equal(attic?.move, 'setup')
  assert.deepEqual(attic?.setup, ['radius machine add amika:attic --json'])
  assert.equal(byMachine(report, 'shed')?.move, 'unavailable')

  // The app offers mini to switch_workspace: the first move adds it.
  const mini = byMachine(report, 'mini')
  assert.equal(mini?.kind, 'ssh_host')
  assert.equal(mini?.move, 'ready')
  assert.deepEqual(mini?.setup, [])
  assert.equal(mini?.installRadius[0], 'radius machine add mini --install --json')
  // Not offered by the app (e.g. a name it cannot use): add it first.
  assert.deepEqual(byMachine(report, 'box')?.setup, ['radius machine add box --without-radius --json'])
  assert.equal(byMachine(report, 'github.com'), undefined)

  const text = formatMoveTargets(report)
  assert.match(text, /switch_workspace/u)
  assert.match(text, /setup: {3}radius machine add amika:attic --json/u)
})

test('turns radius machine ls states into move readiness and setup steps', () => {
  const status = (state: MachineStatus['state'], reason: string | null = null, extra: Partial<MachineRecord> = {}): MachineStatus => ({
    ...record({ name: state.replace(/_/gu, '-'), target: `${state}.lan`, ...extra }),
    consoleSession: true,
    reason,
    state,
  })
  const report = buildMoveTargets({
    app: { error: 'RADIUS_NOT_RUNNING: Radius is not running' },
    machines: [
      status('connected'),
      status('radius_missing', 'Radius is not installed there'),
      status('needs_login', 'ssh wants a password'),
      status('identity_changed', 'A different Mac answers at that address'),
      status('unreachable', 'Connection timed out'),
    ],
    sshHosts: [],
    amika: { available: false, reason: 'You are not signed in to Amika.', command: 'amika auth login' },
    quote: shellQuote,
  })

  assert.deepEqual(report.app, { reachable: false, reason: 'RADIUS_NOT_RUNNING: Radius is not running' })
  assert.deepEqual(report.amika, { available: false, reason: 'You are not signed in to Amika.', command: 'amika auth login' })
  assert.equal(byMachine(report, 'Cloud Mac')?.move, 'unchecked')

  assert.equal(byMachine(report, 'connected')?.move, 'ready')
  assert.equal(byMachine(report, 'connected')?.radiusApp, 'running')

  const missing = byMachine(report, 'radius-missing')
  assert.equal(missing?.move, 'ready', 'a session moves without Radius there')
  assert.deepEqual(missing?.installRadius, [
    'radius machine add radius_missing.lan --name radius-missing --install --json',
    'radius --on radius-missing app status --launch --json',
  ])

  assert.equal(byMachine(report, 'needs-login')?.move, 'needs_person')
  assert.equal(byMachine(report, 'needs-login')?.person, 'radius machine login needs-login')
  assert.equal(byMachine(report, 'identity-changed')?.move, 'needs_person')
  assert.equal(byMachine(report, 'unreachable')?.move, 'unavailable')

  assert.match(formatMoveTargets(report), /Run: amika auth login/u)
})

test('says Cloud Macs are off when the app reports them disabled', () => {
  const report = buildMoveTargets({
    app: { cloudMacs: false, otherMacs: false, hosts: [] },
    machines: [],
    sshHosts: [],
    amika: null,
    quote: shellQuote,
  })
  assert.equal(byMachine(report, 'Cloud Mac')?.move, 'unavailable')
  assert.equal(byMachine(report, 'New Cloud Mac'), undefined)
  assert.equal(report.amika, null)
  assert.match(formatMoveTargets(report), /switch_workspace is off/u)
})
