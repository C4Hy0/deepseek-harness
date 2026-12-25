// @vitest-environment jsdom
/** The browser half: which rows offer archiving, what the archived list holds, and what a refused operation says. */
import { Context, Service } from '@deepseek-ai/cordis'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionListState, SessionProjectionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError, type RemoteResult, type TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import {
  ArchivedSubagentsSection, ArchiveNotice, archivedSubagents, ArchiveSubagentAction,
  type ArchiveActions, type ArchivedSubagentsSectionProps, type ArchiveNoticeInjected, type ArchiveSubagentActionProps,
} from '../src/client/controls.tsx'
import { apply, inject } from '../src/client/index.ts'
import { en } from '../src/client/locales.ts'
import { mountSubagentArchive } from '../src/client/mount.ts'

vi.mock('@deepseek-ai/dsh-subagent-archive/remote', () => ({ default: { package: '@deepseek-ai/dsh-subagent-archive', descriptors: [] } }))

const contexts: Context[] = []
afterEach(async () => {
  cleanup()
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

const sid = (id: string) => id as SessionId
const ROOT = sid('root')
const t = makeTranslate(en) as ArchiveSubagentActionProps['t']

const ready = (values: SessionProjectionSnapshot['values']): SessionProjectionSnapshot => ({ state: 'ready', error: null, values })
const continuable = (id: string, name: string, label = '') => ({ id: sid(id), mode: 'continuable' as const, name, label, createdAt: 1 })

const STATE = {
  ids: [], phase: 'ready',
  byId: { [sid('titled')]: { id: sid('titled'), title: 'A title' } },
  projectionsBySession: {
    [ROOT]: ready({
      subagentCatalog: [
        continuable('old', 'worker', 'Scan the files'), continuable('new', 'worker-2'), continuable('renamed', 'stored'),
        { id: sid('titled'), mode: 'one-shot', createdAt: 1 }, { id: sid('bare'), mode: 'unknown', createdAt: 1 },
      ],
      subagentCatalogPresentation: { archived: [sid('old'), sid('renamed'), sid('titled'), sid('bare')], names: { renamed: 'shown' } },
    }),
    new: ready({
      subagentCatalog: [continuable('nested', 'helper'), continuable('new', 'loop')],
      subagentCatalogPresentation: { archived: [sid('nested')], names: {} },
    }),
    // Below an archived subagent: only its own archiving matters.
    old: ready({ subagentCatalog: [continuable('below', 'below')], subagentCatalogPresentation: { archived: [sid('below')], names: {} } }),
  },
} as never as SessionListState

describe('the archive control', () => {
  it('archives an inactive subagent, and is absent while the subagent works or the Peer may not archive', () => {
    const archive = vi.fn()
    const mount = (running: boolean, allowed = true) => {
      const props = {
        sessionId: ROOT, parentSessionId: ROOT, childSessionId: sid('old'), label: 'worker', running, archive, useSessionAccess: () => allowed, t,
      }
      return render(<ArchiveSubagentAction {...props as never as ArchiveSubagentActionProps} />)
    }
    expect(mount(true).container.childElementCount).toBe(0)
    expect(mount(false, false).container.childElementCount).toBe(0)
    mount(false)
    fireEvent.click(screen.getByRole('button', { name: 'Archive subagent worker' }))
    expect(archive).toHaveBeenCalledExactlyOnceWith({ parentSessionId: ROOT, childSessionId: 'old' })
  })
})

describe('the list of archived subagents', () => {
  it('names each like its row did, includes nested ones, and leaves out those below an archived subagent', () => {
    expect(archivedSubagents(STATE, ROOT)).toEqual([
      { parentSessionId: ROOT, childSessionId: 'old', label: 'Scan the files' },
      { parentSessionId: ROOT, childSessionId: 'renamed', label: 'shown' },
      { parentSessionId: ROOT, childSessionId: 'titled', label: 'A title' },
      { parentSessionId: ROOT, childSessionId: 'bare', label: 'bare' },
      { parentSessionId: 'new', childSessionId: 'nested', label: 'helper' },
    ])
    expect(archivedSubagents({ ...STATE, projectionsBySession: {} }, ROOT)).toEqual([])
  })

  it('restores a subagent, and renders nothing without archived ones', () => {
    const restore = vi.fn()
    const mount = (state: SessionListState, allowed = true) => {
      const props = {
        sessionId: ROOT, useSessions: bindSnapshotSelector(createSnapshotStore(state)), useSessionAccess: () => allowed, restore, t,
      }
      return render(<ArchivedSubagentsSection {...props as never as ArchivedSubagentsSectionProps} />)
    }
    expect(mount({ ...STATE, projectionsBySession: {} }).container.childElementCount).toBe(0)
    mount(STATE, false)
    expect(screen.queryByRole('button')).toBeNull()
    cleanup()
    mount(STATE)
    fireEvent.click(screen.getByRole('button', { name: 'Restore subagent helper' }))
    expect(restore).toHaveBeenCalledExactlyOnceWith({ parentSessionId: 'new', childSessionId: 'nested' })
  })
})

describe('the browser half', () => {
  const contribution: TypertRemoteContribution = { package: '@deepseek-ai/dsh-subagent-archive', descriptors: [] }
  const SLOTS = ['conversation.session.panel.subagent.actions', 'conversation.session.panel.section', 'shell.overlay'] as const

  async function fixture() {
    const ctx = new Context()
    contexts.push(ctx)
    const unmount = vi.fn(() => Promise.resolve())
    class TestRemote extends Service {
      constructor() { super(ctx, 'remote') }
      $mount() { return Promise.resolve(unmount) }
    }
    new TestRemote()
    const reply = (): Promise<RemoteResult<void>> => Promise.resolve({ ok: true, value: undefined })
    const remote = { archive: vi.fn(reply), restore: vi.fn(reply) }
    ctx.provide('remote:subagentArchive', remote as never)
    ctx.provide('sessions', {} as never)
    ctx.provide('locale', new LocaleRuntime(ctx))
    await ctx.plugin(SlotRegistry)
    ctx.slots.register({
      name: 'root', children: Object.fromEntries(SLOTS.map(name => [name, { kind: 'list', scope: 'root' }])),
    } as never, () => null)
    vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const face = (slot: typeof SLOTS[number]) => (ctx.slots.entries(slot)[0] as never as { inject: () => object }).inject()
    return { ctx, remote, unmount, face }
  }

  it('registers its controls, says why an operation was refused, and withdraws everything', async () => {
    const { ctx, remote, unmount, face } = await fixture()
    expect(inject).toContain('slots')
    const dispose = await mountSubagentArchive(ctx, contribution)
    const request = { parentSessionId: ROOT, childSessionId: sid('old') }
    const { archive, restore } = face('conversation.session.panel.subagent.actions') as ArchiveActions
    const { hooks: { notice }, dismiss } = face('shell.overlay') as ArchiveNoticeInjected
    archive(request)
    await vi.waitFor(() => { expect(remote.archive).toHaveBeenCalledWith(request) })
    expect(notice.getSnapshot()).toBeNull()

    const refuse = (code: string) => Promise.resolve({ ok: false as const, error: new RemoteError(code as 'gateway/internal', code, {}) })
    for (const [operation, code, key] of [
      [archive, 'subagentArchive/active', 'failed.active'], [archive, 'gateway/internal', 'failed.archive'], [restore, 'gateway/internal', 'failed.restore'],
    ] as const) {
      remote[operation === archive ? 'archive' : 'restore'].mockReturnValueOnce(refuse(code))
      operation(request)
      await vi.waitFor(() => { expect(notice.getSnapshot()?.key).toBe(key) })
    }
    const mountNotice = () => render(<ArchiveNotice
      {...{ useNotice: bindSnapshotSelector(notice as never), dismiss, t } as never as Parameters<typeof ArchiveNotice>[0]}
    />)
    mountNotice()
    expect(document.body.textContent).toContain('The subagent could not be restored')
    dismiss()
    cleanup()
    expect(mountNotice().container.childElementCount).toBe(0)

    await dispose()
    for (const slot of SLOTS) expect(ctx.slots.entries(slot)).toEqual([])
    expect(unmount).toHaveBeenCalledOnce()
  })

  it('withdraws the Remote when its controls cannot register', async () => {
    const { ctx, unmount } = await fixture()
    vi.spyOn(ctx.locale, 'register').mockImplementation(() => { throw new Error('duplicate namespace') })
    await expect(apply(ctx)).rejects.toThrow('duplicate namespace')
    expect(unmount).toHaveBeenCalledOnce()
  })
})
