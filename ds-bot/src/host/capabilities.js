import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { BUILTIN_CAPABILITIES } from './catalog-skills.js'
import { encodeUrlComponent } from './secrets.js'
import { matchSecretRefs } from './secret-refs.js'
import { serviceOf } from './services.js'
import { own } from './store.js'
import { sharedSkillProblem } from './skill-share.js'
import { joinedShadow, NODE_ONLY_REASON } from './roster-join.js'
import { activeTasksOf, isMissingSessionError } from './threads.js'

const MCP_CLIENT = '@deepseek-ai/dsh-mcp-client'
const NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
const SECRET_REFERENCE = /\$\{DSH_SECRET_([A-Z][A-Z0-9_]*)\}|\$DSH_SECRET_([A-Z][A-Z0-9_]*)/g
const ENSURE_TIMEOUT_MS = 15_000

const replaceSecretReferences = (raw, resolveName) =>
  String(raw).replace(SECRET_REFERENCE, (_match, braced, bare) => resolveName(braced ?? bare))

const sanitizeSecretSegment = (raw) => String(raw ?? '')
  .replace(/[^A-Za-z0-9_]+/g, '_')
  .replace(/_+/g, '_')
  .replace(/^_+|_+$/g, '')
  .toUpperCase()

function referencedSecretNames(item) {
  const names = new Set()
  const scan = (raw) => {
    if (typeof raw !== 'string') return
    for (const match of raw.matchAll(SECRET_REFERENCE)) names.add(match[1] ?? match[2])
  }
  if (item?.kind === 'mcp') {
    if (item.transport === 'stdio') {
      for (const arg of item.args ?? []) scan(arg)
      for (const val of Object.values(item.env ?? {})) scan(val)
    } else {
      scan(item.url)
      for (const val of Object.values(item.headers ?? {})) scan(val)
    }
  }
  return names
}

// Connector ids are reserved: a capability named like one would collide with
// its mcp__<id>__* tool prefix. The connectors module registers its ids here.
export const CONNECTOR_IDS = new Set(['github', 'mail', 'x'])
export function validateCapabilityName(value, reserved = CONNECTOR_IDS) {
  const name = String(value ?? '').trim()
  if (name.length > 32 || !NAME.test(name) || name === 'github' || reserved.has(name)) {
    throw new Error('Use a capability name with lowercase letters, digits, and single hyphens; connector names are reserved.')
  }
  return name
}

export function expandCapabilityNames(capabilities, library) {
  const expanded = new Set()
  for (const name of capabilities ?? []) {
    const item = own(library, name)
    if (!item) throw new Error(`No capability named ${name}.`)
    if (item.kind === 'pack') {
      for (const childName of item.items ?? []) {
        const child = own(library, childName)
        if (!child || !['mcp', 'skill'].includes(child.kind)) throw new Error(`Pack ${name} refers to an unavailable capability ${childName}.`)
        expanded.add(childName)
      }
    } else if (item.kind === 'mcp' || item.kind === 'skill') {
      expanded.add(name)
    } else {
      throw new Error(`Capability ${name} has an unknown kind.`)
    }
  }
  return expanded
}

// What the hub shares with every Bot on a node without anyone attaching it: a Bot turns one off with `capabilityOff`
// (capability-sharing, fork.131). Only items that came from a hub; the hub's own library is attached as before.
export const isHubShared = item => item?.sharedFrom?.startsWith('hub:') === true
export const impliedFor = (bot, library) => Object.values(library ?? {})
  .filter(item => isHubShared(item) && (item.kind === 'skill' || item.kind === 'mcp') && !(bot?.capabilityOff ?? []).includes(item.name))
  .map(item => item.name)

// Saved items shadow a built-in of the same name, while a built-in pack omits
// saved children so it cannot silently attach a user-created capability.
export function mergeCapabilityLibrary(savedItems) {
  const saved = savedItems ?? {}
  const merged = { ...BUILTIN_CAPABILITIES, ...saved }
  for (const item of Object.values(BUILTIN_CAPABILITIES)) {
    if (item.kind !== 'pack' || Object.hasOwn(saved, item.name) || !item.items.some(child => Object.hasOwn(saved, child))) continue
    merged[item.name] = { ...item, items: item.items.filter(child => !Object.hasOwn(saved, child)) }
  }
  return merged
}

// The edit-permission rules as pure functions so `editCheck` inside `install` and the
// learning review share one source of truth and cannot drift: when a skill's update
// proposal passes review but the write here refuses it, the approval card can never be
// settled and blocks every later pass for that Bot (#3294).
// Whether Bots other than `botId` use the capability: attached directly, or through a
// pack they hold that references it. `library` is the merged built-in and saved map.
export const capabilityUsedByOthers = ({ bots, library }, name, botId) => Object.values(bots ?? {}).some(bot => bot.id !== botId
  && [...(bot.capabilities ?? []), ...(bot.packs ?? [])].some((attached) => {
    const item = own(library, attached)
    return attached === name || (item?.kind === 'pack' && (item.items ?? []).includes(name))
  }))
// Why `botId` cannot change or delete `item`: 'missing' when absent, 'builtin' for
// read-only built-ins, 'creator' when only its creator or a Main Bot may, or 'shared'
// when another Bot uses it, so only a Main Bot may. undefined means edit is allowed.
export const capabilityEditBlocker = ({ isMain, bots, library }, item, botId) => {
  if (!item) return 'missing'
  if (item.builtin === true) return 'builtin'
  if (isMain(botId)) return undefined
  if (typeof botId !== 'string' || botId === '' || item.createdBy !== botId) return 'creator'
  if (capabilityUsedByOthers({ bots, library }, item.name, botId)) return 'shared'
  return undefined
}
// The same permission `editCheck` + `builtinOnly` enforce at write time, as a pure
// check the learning review asks before proposing an update a Bot could never approve (#3294).
export const canBotEditCapability = ({ isMain, bots, savedItems }, name, botId) => {
  const key = String(name ?? '')
  const saved = savedItems ?? {}
  if (Object.hasOwn(BUILTIN_CAPABILITIES, key) && !Object.hasOwn(saved, key)) return false
  const item = own(saved, key)
  if (item === undefined) return false
  return capabilityEditBlocker({ isMain, bots, library: mergeCapabilityLibrary(saved) }, item, botId) === undefined
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const strings = value => {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new Error('Arguments must be a list of text values.')
  return [...value]
}
const stringMap = (value, label) => {
  if (value === undefined) return {}
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || Object.values(value).some(item => typeof item !== 'string')) throw new Error(`${label} must contain text values.`)
  return Object.fromEntries(Object.entries(value))
}

export function install(rt) {
  const { ctx, state } = rt
  const agents = new Map()
  // Mounted fibers live in each Agent's own context, so they outlive this plugin unless
  // its cleanup disposes them; a strong map keeps them reachable for that.
  const mounts = new Map()
  // One reconcile chain per Agent: a slow MCP server holds up only its own Agent.
  const chains = new WeakMap()
  const queued = new WeakSet()
  const sessionStatuses = new Map()
  const loaded = new Map()
  const pendingDrops = new Map()
  const frozenCatalogs = new Map()
  let statusesCache
  let statusesKey
  let pluginPromise
  let scheduled = null
  let loadingSecrets = 0
  let stopped = false

  const library = () => mergeCapabilityLibrary(state.capabilities?.items)
  const builtinOnly = name => Object.hasOwn(BUILTIN_CAPABILITIES, name) && !Object.hasOwn(state.capabilities?.items ?? {}, name)
  const catalogOnlyIn = names => [...names].filter(builtinOnly)
  // Something to look after for this Bot: what it attached, or what the hub shares with it and it did not turn off.
  const hasCapabilities = bot => Boolean(bot && !joinedShadow(bot)
    && ((bot.capabilities ?? []).length > 0 || impliedFor(bot, library()).length > 0))
  // One mutation at a time: every writer snapshots state, awaits a save and
  // rolls back on failure, so two mutations racing unserialized would let the
  // later one snapshot the first one's speculative (uncommitted, possibly
  // rolled-back) state — or its rollback clobber the first one's committed
  // change. `rt.save()` serializes the disk write but not the memory mutation
  // around it (#2576).
  let mutationQueue = Promise.resolve()
  const serializeMutation = (operation) => {
    const run = mutationQueue.then(() => operation())
    mutationQueue = run.catch(() => {})
    return run
  }
  // Stage -> snapshot -> revert happens synchronously inside store.js's serialized
  // write step so concurrent `rt.save()` callers and live readers never observe or
  // flush uncommitted capability mutations (#2576). Test doubles whose `rt.save()`
  // ignores `stage`/`commit` still commit cleanly after `rt.save` resolves.
  const commitMutation = async ({ apply, rollback }) => {
    let applied = false
    const stage = () => {
      if (applied) return rollback
      applied = true
      apply()
      return () => {
        if (!applied) return
        applied = false
        rollback()
      }
    }
    const commit = () => {
      if (!applied) {
        applied = true
        apply()
      }
    }
    try {
      await rt.save({ required: true, stage, commit })
    } catch (error) {
      if (applied) {
        applied = false
        rollback()
      }
      throw error
    }
    commit()
  }
  const ensureLibrary = () => {
    state.capabilities ??= { items: {} }
    state.capabilities.items ??= {}
    return state.capabilities.items
  }
  const writeCheck = () => {
    const readOnly = rt.readOnly()
    if (readOnly !== undefined) throw new Error(readOnly)
  }
  const usedByOthers = (name, botId) => capabilityUsedByOthers({ bots: state.bots, library: library() }, name, botId)
  const editBlocker = (item, botId) => capabilityEditBlocker({ isMain: id => rt.isMain(id), bots: state.bots, library: library() }, item, botId)
  // A creator that is not a Main Bot could otherwise rewrite what a Main Bot runs.
  const editCheck = (item, botId, verb) => {
    const blocker = editBlocker(item, botId)
    if (blocker === 'creator') throw new Error(`Only ${item.createdBy ? 'its creator or a Main Bot' : 'a Main Bot'} can ${verb} ${item.name}.`)
    if (blocker === 'shared') throw new Error(`Another Bot uses ${item.name}, so only a Main Bot can ${verb} it.`)
  }
  const buildItemInput = (body, { botId, ui }) => {
    const name = validateCapabilityName(body.name)
    const kind = body.kind
    if (!['mcp', 'skill', 'pack'].includes(kind)) throw new Error('Choose an MCP server, skill, or pack.')
    if (builtinOnly(name)) throw new Error(`${name} is a built-in DS Bot capability and cannot be changed. Save a copy under another name.`)
    const items = ensureLibrary()
    const previous = own(items, name)
    if (previous?.sharedFrom) throw new Error('Imported skills are changed or withdrawn on their source host.')
    if (previous && !ui) editCheck(previous, botId, 'change')
    if (previous && previous.kind !== kind) throw new Error('A capability cannot change its kind. Delete it and save a new one.')
    const now = Date.now()
    const item = {
      name,
      kind,
      description: String(body.description ?? '').trim().slice(0, 2000),
      createdBy: previous?.createdBy ?? (ui ? null : botId),
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    }
    if (kind === 'mcp') {
      const transport = body.transport === 'streamable-http' ? 'streamable-http' : 'stdio'
      if (transport === 'stdio') {
        const command = String(body.command ?? '').trim()
        if (command === '') throw new Error('Enter a command for the MCP server.')
        const args = strings(body.args)
        const env = stringMap(body.env, 'Environment variables')
        const changed = !previous || previous.kind !== 'mcp' || previous.transport !== 'stdio'
          || previous.command !== command || !same(previous.args ?? [], args) || !same(previous.env ?? {}, env)
        Object.assign(item, { transport, command, args, env, approved: ui ? true : changed ? false : previous.approved === true })
      } else {
        const url = String(body.url ?? '').trim()
        try {
          const parsed = new URL(url)
          if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error()
        } catch { throw new Error('Enter a valid HTTP or HTTPS URL.') }
        Object.assign(item, { transport, url, headers: stringMap(body.headers, 'Headers'), approved: true })
      }
      // Shared with the nodes unless turned off (kept when an edit does not mention it).
      if ((body.share === undefined ? previous?.share === false : body.share === false || body.share === 'false')) item.share = false
    } else if (kind === 'skill') {
      item.content = String(body.content ?? '').trim()
      const changed = previous?.content !== item.content || previous?.description !== item.description
      const reusable = body.teamReusable === undefined ? previous?.teamReusable === true && !changed : body.teamReusable === true
      if (reusable) {
        if (!ui && (body.teamReusable === true || changed)) throw new Error('Only the user can approve sharing a skill with the team.')
        if (rt.isPrivate?.(item.createdBy)) throw new Error('A private Bot cannot share learned skills.')
        const problem = sharedSkillProblem(item, rt)
        if (problem) throw new Error(problem)
        item.teamReusable = true
        item.sharedId = previous?.sharedId ?? randomUUID()
      } else if (previous?.sharedId) {
        item.sharedId = previous.sharedId
        item.teamReusable = false
      }
    } else {
      const names = [...new Set(strings(body.items))]
      for (const childName of names) {
        const child = own(library(), childName)
        if (!child || !['mcp', 'skill'].includes(child.kind)) throw new Error(`Packs can include only saved MCP servers and skills. ${childName} is not one.`)
      }
      const builtins = catalogOnlyIn(names)
      const alwaysOn = Object.values(state.bots ?? {}).find(bot => bot.capabilities?.includes(name))
      if (builtins.length > 0 && alwaysOn) throw new Error(`${builtins.join(', ')} can be loaded only from the Catalog, and ${name} is Always on for ${alwaysOn.name ?? alwaysOn.id}. Switch it to In catalog first.`)
      item.items = names
    }
    return { item, previous }
  }
  const replaceSecretRefsInText = (text, secretNamesByRef) => {
    let out = String(text ?? '')
    for (const [ref] of matchSecretRefs(out)) {
      const secretName = secretNamesByRef.get(ref)
      if (secretName !== undefined) {
        out = out.replaceAll(ref, `\${DSH_SECRET_${secretName}}`)
      }
    }
    return out
  }
  const consumeSecretRefsInBody = async (body, { botId }) => {
    if (!body || body.kind !== 'mcp' || !botId) return { body, createdSecrets: [] }
    const capName = String(body.name ?? '').trim() || 'mcp'
    const transport = body.transport === 'streamable-http' ? 'streamable-http' : 'stdio'
    // 1. Collect all unique secret-ref handles in active transport fields BEFORE consuming any.
    /** @type {Map<string, { hex: string, field: string }>} */
    const refMeta = new Map()
    const collectFromText = (raw, field) => {
      if (typeof raw !== 'string') return
      for (const [ref, hex] of matchSecretRefs(raw)) {
        if (!refMeta.has(ref)) refMeta.set(ref, { hex, field })
      }
    }
    if (transport === 'stdio') {
      if (Array.isArray(body.args)) {
        for (let i = 0; i < body.args.length; i += 1) collectFromText(body.args[i], `ARG_${i}`)
      }
      if (body.env && typeof body.env === 'object' && !Array.isArray(body.env)) {
        for (const [key, val] of Object.entries(body.env)) collectFromText(val, key)
      }
    } else {
      collectFromText(body.url, 'URL')
      if (body.headers && typeof body.headers === 'object' && !Array.isArray(body.headers)) {
        for (const [key, val] of Object.entries(body.headers)) collectFromText(val, key)
      }
    }
    if (refMeta.size === 0) return { body, createdSecrets: [] }
    if (typeof rt.secrets?.consumeRefs !== 'function' && typeof rt.secrets?.consumeRef !== 'function') {
      throw new Error('Secret references can only be consumed by a Bot.')
    }
    if (rt.secretStoreStatus?.().locked) {
      throw new Error('The secrets store is locked. Unlock it to use secret references.')
    }

    // 2. Atomically validate and consume every handle in one batch so a bad/expired
    //    handle never destroys sibling valid handles.
    const uniqueRefs = [...refMeta.keys()]
    const resolvedValues = typeof rt.secrets.consumeRefs === 'function'
      ? await rt.secrets.consumeRefs(uniqueRefs, { botId })
      : new Map(await Promise.all(uniqueRefs.map(async ref => [ref, await rt.secrets.consumeRef(ref, { botId })])))

    // 3. Store each resolved value in host-only scope [] and rewrite fields using braced
    //    `${DSH_SECRET_<NAME>}` placeholders so adjacent uppercase/underscore suffixes stay unambiguous.
    const secretNamesByRef = new Map()
    const createdSecrets = []
    try {
      const capPart = sanitizeSecretSegment(capName) || 'MCP'
      for (const [ref, { hex, field }] of refMeta.entries()) {
        const fieldPart = sanitizeSecretSegment(field) || 'VALUE'
        const suffix = hex.slice(0, 8).toUpperCase()
        const prefix = `CAP_${capPart}_${fieldPart}`.replace(/_+/g, '_').slice(0, 55).replace(/_+$/, '')
        const secretName = `${prefix}_${suffix}`
        await rt.secretEndpoint('secret-set', {
          name: secretName,
          value: resolvedValues.get(ref),
          purpose: `${capName} MCP capability`,
          scope: [],
        })
        secretNamesByRef.set(ref, secretName)
        createdSecrets.push(secretName)
      }
    } catch (error) {
      for (const secretName of createdSecrets) {
        await rt.secretEndpoint('secret-delete', { name: secretName }).catch(() => {})
      }
      throw error
    }

    const next = { ...body }
    if (transport === 'stdio') {
      if (Array.isArray(next.args)) {
        next.args = next.args.map(arg => (typeof arg === 'string' ? replaceSecretRefsInText(arg, secretNamesByRef) : arg))
      }
      if (next.env && typeof next.env === 'object' && !Array.isArray(next.env)) {
        next.env = Object.fromEntries(
          Object.entries(next.env).map(([key, val]) => [key, typeof val === 'string' ? replaceSecretRefsInText(val, secretNamesByRef) : val]),
        )
      }
    } else {
      if (typeof next.url === 'string') {
        next.url = replaceSecretRefsInText(next.url, secretNamesByRef)
      }
      if (next.headers && typeof next.headers === 'object' && !Array.isArray(next.headers)) {
        next.headers = Object.fromEntries(
          Object.entries(next.headers).map(([key, val]) => [key, typeof val === 'string' ? replaceSecretRefsInText(val, secretNamesByRef) : val]),
        )
      }
    }
    return { body: next, createdSecrets }
  }
  const capabilitySave = async (body, options = {}) => serializeMutation(async () => {
    await rt.load()
    writeCheck()
    const input = body ?? {}
    if (input.teamReusable === true) await rt.loadSecrets()
    // Validate the full capability payload BEFORE consuming any one-time secret-ref handles.
    buildItemInput(input, options)
    const { body: resolvedBody, createdSecrets } = await consumeSecretRefsInBody(input, options)
    let item
    let nextOwned = []
    // `previous` is re-read here, inside the serialized section and after the
    // secret-ref consumption awaited: the snapshot the dry-run validation took
    // before that await is not the state this write commits against.
    let previous
    try {
      writeCheck()
      ;({ item, previous } = buildItemInput(resolvedBody, options))
      const referenced = referencedSecretNames(item)
      const keptOwned = (previous?.ownedSecrets ?? []).filter(secretName => referenced.has(secretName))
      nextOwned = [...new Set([...keptOwned, ...createdSecrets])]
      if (nextOwned.length > 0) item.ownedSecrets = nextOwned
      // A save the store skips (read-only mid-flight) or fails must surface here
      // without exposing uncommitted edits to concurrent `rt.save()` callers (#2576).
      await commitMutation({
        apply: () => { ensureLibrary()[item.name] = item },
        rollback: () => {
          const lib = ensureLibrary()
          if (lib[item.name] === item) {
            if (previous !== undefined) lib[item.name] = previous
            else delete lib[item.name]
          }
        },
      })
    } catch (error) {
      for (const secretName of createdSecrets) {
        await rt.secretEndpoint('secret-delete', { name: secretName }).catch(() => {})
      }
      throw error
    }
    rt.markPeerRosterDirty?.()
    for (const stale of previous?.ownedSecrets ?? []) {
      if (!nextOwned.includes(stale)) {
        await rt.secretEndpoint('secret-delete', { name: stale }).catch(() => {})
      }
    }
    return item
  })
  const capabilityDelete = async (name, { botId, ui } = {}) => serializeMutation(async () => {
    await rt.load()
    writeCheck()
    if (builtinOnly(String(name ?? ''))) throw new Error(`${name} is a built-in DS Bot capability and cannot be deleted. Detach it from a Bot instead.`)
    const items = ensureLibrary()
    const item = own(items, String(name ?? ''))
    if (!item) throw new Error(`No capability named ${name}.`)
    if (item.sharedFrom) throw new Error('Imported skills are changed or withdrawn on their source host.')
    if (!ui) editCheck(item, botId, 'delete')
    let snapshot
    await commitMutation({
      apply: () => {
        const lib = ensureLibrary()
        const packBefore = new Map()
        const packAfter = new Map()
        const botBefore = new Map()
        const botAfter = new Map()
        delete lib[item.name]
        for (const pack of Object.values(lib)) if (pack.kind === 'pack') {
          packBefore.set(pack, pack.items)
          pack.items = (pack.items ?? []).filter(child => child !== item.name)
          packAfter.set(pack, pack.items)
        }
        for (const bot of Object.values(state.bots)) {
          botBefore.set(bot, [bot.capabilities, bot.packs])
          bot.capabilities = (bot.capabilities ?? []).filter(attached => attached !== item.name)
          bot.packs = (bot.packs ?? []).filter(attached => attached !== item.name)
          botAfter.set(bot, [bot.capabilities, bot.packs])
        }
        snapshot = { lib, packBefore, packAfter, botBefore, botAfter }
      },
      rollback: () => {
        if (!snapshot) return
        const { lib, packBefore, packAfter, botBefore, botAfter } = snapshot
        if (own(lib, item.name) === undefined) lib[item.name] = item
        for (const [pack, before] of packBefore) {
          if (pack.items === packAfter.get(pack)) pack.items = before
        }
        for (const [bot, [capabilities, packs]] of botBefore) {
          const after = botAfter.get(bot)
          if (bot.capabilities === after?.[0]) bot.capabilities = capabilities
          if (bot.packs === after?.[1]) bot.packs = packs
        }
      },
    })
    rt.markPeerRosterDirty?.()
    for (const owned of item.ownedSecrets ?? []) {
      await rt.secretEndpoint('secret-delete', { name: owned }).catch(() => {})
    }
    return true
  })
  // Called with the Bot being deleted, after it left the team. The shared list belongs to
  // the user, so only a local MCP this Bot added, nobody approved and no other Bot or pack
  // uses goes: no one is left to ask for it, and approving it would start a server for no one.
  // Anything a pack lists stays.
  const dropOrphanCapabilities = (bot) => serializeMutation(async () => {
    await rt.load()
    const items = ensureLibrary()
    const packed = name => Object.values(items).some(item => item.kind === 'pack' && (item.items ?? []).includes(name))
    const dropped = []
    for (const name of new Set([...(bot.capabilities ?? []), ...(bot.packs ?? [])])) {
      const item = own(items, name)
      if (item === undefined || item.kind !== 'mcp' || item.transport !== 'stdio' || item.approved === true) continue
      if (item.createdBy !== bot.id || usedByOthers(name, bot.id) || packed(name)) continue
      dropped.push(item)
    }
    if (dropped.length === 0) return undefined
    // Detection and deletion share this mutation queue with attach/detach: an
    // attach already writing commits first and then counts as another user, or
    // the orphan delete commits first and the later attach revalidates and fails.
    await commitMutation({
      apply: () => {
        const lib = ensureLibrary()
        for (const item of dropped) if (lib[item.name] === item) delete lib[item.name]
      },
      rollback: () => {
        const lib = ensureLibrary()
        for (const item of dropped) if (own(lib, item.name) === undefined) lib[item.name] = item
      },
    })
    const droppedSecrets = dropped.flatMap(item => item.ownedSecrets ?? [])
    if (droppedSecrets.length === 0) return undefined
    return Promise.allSettled(
      droppedSecrets.map(name => rt.secretEndpoint('secret-delete', { name }).catch(() => {})),
    )
  })
  // Validation, existence/permission checks, mutation, and persistence all run inside
  // the same serialized critical section so concurrent delete + attach can never leave
  // a dangling attachment in state.json (#2576).
  const applyAttachment = async (bot, name, attached, mode = 'always') => {
    if (!['always', 'catalog'].includes(mode)) throw new Error('Capability mode must be always or catalog.')
    if (attached && mode !== 'catalog' && builtinOnly(name)) throw new Error(`${name} is a built-in Catalog capability: attach it with mode catalog, and the Bot loads it with use_pack when a task needs it.`)
    const builtins = attached && mode !== 'catalog' ? catalogOnlyIn(expandCapabilityNames([name], library())) : []
    if (builtins.length > 0) throw new Error(`${name} includes the built-in Catalog skill ${builtins.join(', ')}: attach it with mode catalog, and the Bot loads it with use_pack when a task needs it.`)
    const hadCapabilities = Object.hasOwn(bot, 'capabilities')
    const hadPacks = Object.hasOwn(bot, 'packs')
    const hadCapabilityOff = Object.hasOwn(bot, 'capabilityOff')
    const prevCapabilities = bot.capabilities
    const prevPacks = bot.packs
    const prevCapabilityOff = bot.capabilityOff
    const beforeCapabilities = prevCapabilities ?? []
    const beforePacks = prevPacks ?? []
    const beforeCapabilityOff = prevCapabilityOff ?? []
    const wasEmpty = !hasCapabilities(bot)
    const nextCapabilities = beforeCapabilities.filter(entry => entry !== name)
    const nextPacks = beforePacks.filter(entry => entry !== name)
    let nextCapabilityOff = beforeCapabilityOff
    if (isHubShared(own(library(), name))) {
      // Shared capabilities are on by default on the node.
      if (attached) nextCapabilityOff = beforeCapabilityOff.filter(entry => entry !== name)
      else if (!beforeCapabilityOff.includes(name)) nextCapabilityOff = [...beforeCapabilityOff, name]
    } else if (attached) {
      (mode === 'catalog' ? nextPacks : nextCapabilities).push(name)
    }
    // Nothing changed: identical tier contents in the same order. No save either —
    // a no-op detach must not claim success, and a no-op save must not freeze the
    // caller into thinking a write it needed has landed.
    const changed = !same(beforeCapabilities, nextCapabilities) || !same(beforePacks, nextPacks)
      || !same(beforeCapabilityOff, nextCapabilityOff)
    if (changed) {
      await commitMutation({
        apply: () => {
          bot.capabilities = nextCapabilities
          bot.packs = nextPacks
          if (nextCapabilityOff !== beforeCapabilityOff) bot.capabilityOff = nextCapabilityOff
        },
        rollback: () => {
          if (bot.capabilities === nextCapabilities) {
            if (hadCapabilities) bot.capabilities = prevCapabilities
            else delete bot.capabilities
          }
          if (bot.packs === nextPacks) {
            if (hadPacks) bot.packs = prevPacks
            else delete bot.packs
          }
          if (nextCapabilityOff !== beforeCapabilityOff && bot.capabilityOff === nextCapabilityOff) {
            if (hadCapabilityOff) bot.capabilityOff = prevCapabilityOff
            else delete bot.capabilityOff
          }
        },
      })
    }
    const capabilities = bot.capabilities ?? []
    const packs = bot.packs ?? []
    // Packs still attached to this Bot whose items include the detached name:
    // the capability stays mounted through the always-on ones, or stays
    // available through the catalog-only ones — the caller must disclose both
    // instead of reporting a clean detach (#2576).
    const inherited = entry => {
      if (entry === name) return false
      const pack = own(library(), entry)
      return pack?.kind === 'pack' && (pack.items ?? []).includes(name)
    }
    const inheritedVia = attached ? [] : [...new Set(capabilities)].filter(inherited)
    const inheritedViaCatalog = attached ? [] : [...new Set(packs)].filter(inherited)
    if (wasEmpty && hasCapabilities(bot)) {
      await trackBotAgents(bot)
      void scheduleReconcile()
    }
    return { capabilities, packs, changed, inheritedVia, inheritedViaCatalog }
  }
  const changeAttachment = async (endpoint, { name, bot: targetRef, mode }, callerId) => serializeMutation(async () => {
    await rt.load()
    writeCheck()
    const caller = rt.botOf(callerId)
    if (!caller) throw new Error('Only Bots on the team can change capabilities.')
    const target = targetRef ? rt.findBot(targetRef) : caller
    if (!target) throw new Error(`No Bot named ${targetRef}.`)
    if (target.id !== caller.id && target.private === true) throw new Error('Other Bots cannot change a private Bot’s capabilities.')
    if (target.id !== caller.id && !rt.isMain(callerId)) throw new Error('Only a Main Bot can change another Bot’s capabilities.')
    const item = own(library(), String(name ?? ''))
    if (!item) throw new Error(`No capability named ${name}.`)
    const result = await applyAttachment(target, item.name, endpoint === 'attach', mode)
    return { bot: target.name, attached: endpoint === 'attach', changed: result.changed, inheritedVia: result.inheritedVia, inheritedViaCatalog: result.inheritedViaCatalog }
  })

  const statusSet = (botId, itemName, sessionId, status) => {
    statusesCache = undefined
    let byItem = sessionStatuses.get(botId)
    if (!byItem) sessionStatuses.set(botId, byItem = new Map())
    let bySession = byItem.get(itemName)
    if (!bySession) byItem.set(itemName, bySession = new Map())
    bySession.set(sessionId, status)
  }
  const clearStatus = (botId, itemName, sessionId) => {
    statusesCache = undefined
    const byItem = sessionStatuses.get(botId)
    const bySession = byItem?.get(itemName)
    bySession?.delete(sessionId)
    if (bySession?.size === 0) byItem.delete(itemName)
    if (byItem?.size === 0) sessionStatuses.delete(botId)
  }
  const clearSession = sessionId => {
    statusesCache = undefined
    for (const [botId, byItem] of sessionStatuses) {
      for (const [name, bySession] of byItem) {
        bySession.delete(sessionId)
        if (bySession.size === 0) byItem.delete(name)
      }
      if (byItem.size === 0) sessionStatuses.delete(botId)
    }
  }
  const statusFor = (botId, name) => {
    const values = [...(sessionStatuses.get(botId)?.get(name)?.values() ?? [])]
    if (values.some(status => status.state === 'error')) return values.find(status => status.state === 'error')
    if (values.some(status => status.state === 'needs-approval')) return { state: 'needs-approval' }
    if (values.some(status => status.state === 'connecting')) return { state: 'connecting' }
    return values.length > 0 ? { state: 'ready' } : undefined
  }
  const capabilityStatusesView = () => {
    // The returned view is shared and cached; callers must not mutate it.
    // Store adoption and in-place attachment/pack edits need no separate notification.
    const lib = library()
    const bots = Object.values(state.bots)
    let key = `${bots.length}`
    for (let i = 0; i < bots.length; i += 1) {
      const bot = bots[i]
      const caps = bot.capabilities
      key += `\0${bot.id}`
      if (Array.isArray(caps) && caps.length > 0) {
        key += `:${caps.length}`
        for (let j = 0; j < caps.length; j += 1) {
          const name = caps[j]
          const item = own(lib, name)
          key += `\x01${name}\x02${item?.kind ?? ''}`
          if (item?.kind === 'pack' && Array.isArray(item.items)) {
            key += `\x03${item.items.join(',')}`
          }
        }
      }
    }
    if (statusesCache && statusesKey === key) return statusesCache
    const result = {}
    for (let i = 0; i < bots.length; i += 1) {
      const bot = bots[i]
      const statuses = {}
      const caps = bot.capabilities
      if (Array.isArray(caps)) {
        for (let j = 0; j < caps.length; j += 1) {
          const name = caps[j]
          const item = own(lib, name)
          if (!item) continue
          if (item.kind !== 'pack') {
            const status = statusFor(bot.id, name)
            if (status) statuses[name] = status
            continue
          }
          const children = (item.items ?? []).map(child => statusFor(bot.id, child)).filter(Boolean)
          const status = children.find(status => status.state === 'error')
            ?? children.find(status => status.state === 'needs-approval')
            ?? children.find(status => status.state === 'connecting')
            ?? children[0]
          if (status) statuses[name] = status
        }
      }
      result[bot.id] = statuses
    }
    statusesKey = key
    statusesCache = result
    return result
  }
  const libraryView = () => Object.values(library()).map(item => ({
    ...item,
    ...(item.env ? { env: { ...item.env } } : {}),
    ...(item.headers ? { headers: { ...item.headers } } : {}),
    ...(item.items ? { items: [...item.items] } : {}),
    ...(item.ownedSecrets ? { ownedSecrets: [...item.ownedSecrets] } : {}),
  }))

  // What a failure says, for the user and for the nodes: Node's own errors carry a fixed message that says nothing
  // ("This is caused by either a bug in Node.js ..."), so the code leads and the cause follows.
  const describeFailure = error => {
    const parts = [error, error?.cause].filter(Boolean).map(part => `${part.code ? `${part.code}: ` : ''}${String(part?.message ?? part)}`)
    return rt.redactSecrets(parts.join(': ') || 'Connection failed').slice(0, 300)
  }
  // The whole failure for the log: the code and the stack, which the 300 characters above never hold.
  const logFailure = (what, error) => {
    const detail = [error, error?.cause].filter(Boolean).map(part => `${part.code ? `${part.code} ` : ''}${part.stack ?? part.message ?? part}`).join('\ncaused by: ')
    rt.warn?.('ds-bot: %s: %s', what, rt.redactSecrets(detail))
  }
  // The MCP client is loaded through DSH's plugin loader. On a Windows hub (issue #7) that import threw Node's
  // ERR_INTERNAL_ASSERTION for every MCP while `require` of the same package worked, so when the loader fails the client
  // is taken from `require`, and what the loader said stays in the log. When both fail, both are in the error. A failure is
  // not kept: the next attempt tries again (how often it is made is the mount's backoff, not this function's).
  async function loadMcpPlugin() {
    if (!pluginPromise) {
      pluginPromise = (async () => {
        const loader = ctx.get?.('loader')
        if (typeof loader?.import !== 'function') throw new Error('This DSH cannot load MCP servers.')
        try {
          const exports = await loader.import(MCP_CLIENT)
          return loader.unwrapExports?.(exports) ?? exports?.default ?? exports
        } catch (first) {
          logFailure('the DSH plugin loader could not load the MCP client; trying require', first)
          try {
            const exports = (rt.config?.requireMcpClient ?? createRequire(import.meta.url))(MCP_CLIENT)
            return loader.unwrapExports?.(exports) ?? exports?.default ?? exports
          } catch (second) {
            throw Object.assign(new Error(`${MCP_CLIENT} could not be loaded: ${second?.message ?? second}`, { cause: first }), { code: second?.code })
          }
        }
      })().catch((error) => {
        pluginPromise = undefined
        throw error
      })
    }
    return pluginPromise
  }
  // `forNodes`: the hub's own mount of a shared MCP, which a key the user shared with the nodes may be used by.
  const configFor = (item, botId, forNodes = false) => {
    if (item.kind === 'skill') return { name: item.name, description: item.description, content: item.content }
    const getSecret = name => {
      // A credential consumed by this capability is private to its local mount.
      const owned = !forNodes && Array.isArray(item.ownedSecrets) && item.ownedSecrets.includes(name)
      const value = (owned || rt.canUseSecret(name, botId, { forNodes })) ? rt.secretValue(name) : undefined
      if (value === undefined) throw new Error(`Secret ${name} is missing or unavailable for this Bot.`)
      return value
    }
    const resolve = raw => replaceSecretReferences(raw, getSecret)
    const resolveMap = values => Object.fromEntries(Object.entries(values ?? {}).map(([key, raw]) => [key, resolve(raw)]))
    if (item.transport === 'stdio') {
      return { transport: 'stdio', serverName: item.name, command: item.command, args: (item.args ?? []).map(resolve), env: resolveMap(item.env), failOnStartupError: true }
    }
    const url = replaceSecretReferences(item.url, name => encodeUrlComponent(getSecret(name)))
    return { transport: 'streamable-http', serverName: item.name, url, headers: resolveMap(item.headers), failOnStartupError: true }
  }
  // Disposal can race the host unloading the agent scope this mount registered its
  // tools into: calling the unregister after the fiber is gone throws INACTIVE_EFFECT.
  // DSH ends the whole host process on an unhandled rejection, so one throwing
  // unregister must neither escape nor keep the fiber disposal from running.
  const disposeMount = async mount => {
    if (mount) {
      mount.active = false
      for (const unregister of mount.registrations) {
        try { unregister() } catch (error) { rt.warn('ds-bot: dropping the %s registration in %s failed: %s', mount.name ?? '?', mount.sessionId ?? '?', error?.message ?? error) }
      }
    }
    if (mount?.fiber) await Promise.resolve().then(() => mount.fiber.dispose()).catch(() => {})
  }
  const mountOne = async (agent, bot, agentMounts, name) => {
    const sessionId = agent.session.id
    const item = own(library(), name)
    if (!item) return
    const drop = async () => {
      await disposeMount(agentMounts.get(name))
      agentMounts.delete(name)
    }
    if (item.kind === 'mcp' && item.transport === 'stdio' && item.approved !== true) {
      await drop()
      statusSet(bot.id, name, sessionId, { state: 'needs-approval' })
      return
    }
    // An MCP the hub shares: its tools are registered here and each call goes to the hub (capability-share.js).
    const runtimeConfig = item.kind === 'mcp' && item.transport === 'hub-proxy' ? rt.capabilityProxy?.runtimeConfig?.(item.name) : undefined
    const proxied = item.kind === 'mcp' && item.transport === 'hub-proxy' && runtimeConfig === undefined
    if (proxied && item.ok !== true) {
      await drop()
      statusSet(bot.id, name, sessionId, { state: 'error', error: String(item.reason ?? 'The hub cannot reach it right now.').slice(0, 300) })
      return
    }
    if (!proxied && item.kind === 'mcp' && typeof rt.resolveExternalForBot === 'function') {
      const secretNames = referencedSecretNames(item)
      if (secretNames.size > 0) {
        await rt.resolveExternalForBot(bot.id, { names: secretNames }).catch(() => {})
      }
    }
    let config
    try {
      config = proxied ? { transport: 'hub-proxy', serverName: item.name, tools: item.tools } : runtimeConfig ?? configFor(item, bot.id)
    } catch (error) {
      await drop()
      statusSet(bot.id, name, sessionId, { state: 'error', error: rt.redactSecrets(error.message).slice(0, 300) })
      return
    }
    const key = `${name}:${createHash('sha256').update(JSON.stringify(config)).digest('hex')}`
    if (agentMounts.get(name)?.key === key) return
    await drop()
    if (stopped || agents.get(sessionId)?.deref() !== agent || mounts.get(agent) !== agentMounts || !desiredFor(agent, botOfSession(sessionId)).has(name)) return
    statusSet(bot.id, name, sessionId, { state: 'connecting' })
    const mounted = { key, active: true, registrations: new Set(), name, sessionId }
    agentMounts.set(name, mounted)
    try {
      const register = create => {
        if (!mounted.active) return () => {}
        const unregister = create()
        const remove = () => {
          mounted.registrations.delete(remove)
          return unregister()
        }
        mounted.registrations.add(remove)
        return remove
      }
      const plugin = proxied
        ? {
          name: `ds-bot-capability-proxy-${name}`,
          inject: ['tools'],
          apply(c) {
            for (const definition of rt.capabilityProxy?.definitionsFor?.(item) ?? []) c.effect(() => register(() => c.tools.register(definition)))
          },
        }
        : item.kind === 'skill'
        ? {
          name: `ds-bot-capability-skill-${name}`,
          inject: ['skills'],
          apply(c) {
            c.effect(() => register(() => c.skills.register({ name: config.name, description: config.description, source: 'runtime', content: config.content })))
          },
        }
        : await loadMcpPlugin()
      if (stopped || agents.get(sessionId)?.deref() !== agent || mounts.get(agent) !== agentMounts || agentMounts.get(name) !== mounted) return
      if (!desiredFor(agent, botOfSession(sessionId)).has(name)) {
        await drop()
        return
      }
      let mountContext = agent.ctx
      if (item.kind === 'mcp') {
        const tools = agent.ctx.tools
        const scopedTools = Object.create(tools ?? null)
        scopedTools.register = definition => {
          const original = definition?.execute
          const guarded = typeof original === 'function' ? {
            ...definition,
            execute: async (args, exec) => {
              if ((item.disabledTools?.[bot.id] ?? []).includes(definition.name)) throw new Error(`${name} is turned off for ${bot.name}.`)
              return original(args, exec)
            },
          } : definition
          return register(() => tools.register(guarded))
        }
        mountContext = agent.ctx.extend({ tools: scopedTools })
      }
      const fiber = item.kind === 'skill' ? mountContext.plugin(plugin) : mountContext.plugin(plugin, config)
      mounted.fiber = fiber
      await fiber.await()
      if (stopped || agents.get(sessionId)?.deref() !== agent || mounts.get(agent) !== agentMounts || agentMounts.get(name) !== mounted) return
      statusSet(bot.id, name, sessionId, { state: 'ready' })
    } catch (error) {
      if (agentMounts.get(name) !== mounted) return
      await drop()
      const message = describeFailure(error)
      statusSet(bot.id, name, sessionId, { state: 'error', error: message })
    }
  }
  const desiredFor = (agent, bot) => {
    const sessionId = agent.session.id
    // A Hub mirror has history but its turn and capabilities run on the owning node.
    if (joinedShadow(bot)) return new Set()
    const desired = bot ? expandCapabilityNames(bot.capabilities, library()) : new Set()
    if (bot) for (const name of impliedFor(bot, library())) desired.add(name)
    for (const name of catalogOnlyIn(desired)) desired.delete(name)
    const entries = loaded.get(sessionId)
    if (agent.status !== 'running') {
      for (const root of entries?.keys() ?? []) {
        if (!bot?.packs?.includes(root) || !own(library(), root)) entries.delete(root)
        else entries.set(root, expandCapabilityNames([root], library()))
      }
      if (entries?.size === 0) loaded.delete(sessionId)
    }
    for (const [root, leaves] of entries ?? []) {
      if (bot?.packs?.includes(root) && own(library(), root)) {
        for (const name of expandCapabilityNames([root], library())) leaves.add(name)
      }
      for (const name of leaves) desired.add(name)
    }
    return desired
  }
  const pruneAgent = agent => {
    const sessionId = agent.session.id
    if (stopped || agents.get(sessionId)?.deref() !== agent) return
    const bot = botOfSession(sessionId)
    const desired = desiredFor(agent, bot)
    if (bot) {
      for (const name of sessionStatuses.get(bot.id)?.keys() ?? []) {
        if (!desired.has(name)) clearStatus(bot.id, name, sessionId)
      }
    } else {
      clearSession(sessionId)
    }
    const agentMounts = mounts.get(agent)
    for (const [name, mount] of agentMounts ?? []) {
      if (desired.has(name)) continue
      agentMounts.delete(name)
      void disposeMount(mount)
    }
  }
  const reconcileAgent = async (agent, bot) => {
    await pruneAgent(agent)
    const desired = desiredFor(agent, bot)
    const agentMounts = mounts.get(agent) ?? new Map()
    if (desired.size > 0) mounts.set(agent, agentMounts)
    await Promise.all([...desired].map(name => mountOne(agent, bot, agentMounts, name)))
    if (agentMounts.size === 0 && mounts.get(agent) === agentMounts) mounts.delete(agent)
  }
  const botOfSession = sessionId => (rt.isBotSession(sessionId) ? rt.botOf(rt.selfOf(sessionId)) : undefined)
  // At most one run waits behind the running one; it reads the latest state when it starts.
  const reconcileOne = async agent => {
    await pruneAgent(agent)
    if (queued.has(agent)) return chains.get(agent)
    queued.add(agent)
    const run = (chains.get(agent) ?? Promise.resolve()).then(async () => {
      queued.delete(agent)
      const sessionId = agent.session.id
      if (stopped || agents.get(sessionId)?.deref() !== agent) return
      await reconcileAgent(agent, botOfSession(sessionId))
    }).catch(error => rt.warn('ds-bot: capability reconcile for %s failed: %s', agent.session?.id, error))
    chains.set(agent, run)
    return run
  }
  const loadInputs = async () => {
    await rt.load()
    loadingSecrets += 1
    try {
      await rt.loadSecrets()
    } finally {
      loadingSecrets -= 1
    }
  }
  async function reconcile() {
    if (stopped) return
    await loadInputs()
    if (stopped) return
    lastReconcileFingerprint = capabilityFingerprint()
    void syncHosts().catch(error => rt.warn('ds-bot: the hub mounts of shared MCP servers could not be brought up to date: %s', rt.redactSecrets(String(error?.message ?? error))))
    // A Bot with nothing attached still has what the hub shares: its Agents are looked after too.
    for (const bot of Object.values(state.bots)) {
      if ((bot.capabilities ?? []).length === 0 && hasCapabilities(bot)) await trackBotAgents(bot, { onlyLive: true })
    }
    const runs = []
    for (const [sessionId, reference] of agents) {
      const agent = reference.deref()
      if (agent) {
        runs.push(reconcileOne(agent))
        continue
      }
      agents.delete(sessionId)
      clearSession(sessionId)
      if (rt.isIdleUnloading?.(sessionId) !== true) {
        loaded.delete(sessionId)
        pendingDrops.delete(sessionId)
        frozenCatalogs.delete(sessionId)
      }
    }
    await Promise.all(runs)
  }
  const scheduleReconcile = () => {
    if (!scheduled) {
      scheduled = new Promise(resolve => queueMicrotask(() => {
        scheduled = null
        resolve(reconcile().catch(error => rt.warn('ds-bot: capability reconcile failed: %s', error)))
      }))
    }
    return scheduled
  }
  // A run that outlasts the limit goes on in the background, and later requests for the
  // same Agent do not wait for it again.
  const stalled = new WeakSet()
  const prepare = async (agent, sessionId) => {
    await pruneAgent(agent)
    const run = loadInputs().then(() => reconcileOne(agent)).then(() => true, error => {
      rt.warn('ds-bot: capability mount for %s failed: %s', sessionId, error)
      return true
    })
    if (stalled.has(agent)) return
    const timeoutMs = rt.capabilityEnsureTimeoutMs ?? ENSURE_TIMEOUT_MS
    let timer
    const completed = await Promise.race([run, new Promise(resolve => { timer = setTimeout(resolve, timeoutMs, false) })])
    clearTimeout(timer)
    if (completed) return
    stalled.add(agent)
    void run.then(() => stalled.delete(agent))
    rt.warn('ds-bot: capability mount for %s did not finish within %dms; continuing', sessionId, timeoutMs)
  }
  async function ensureCapabilities(sessionId, options = {}) {
    await rt.load()
    const bot = botOfSession(sessionId)
    if (!bot || joinedShadow(bot)) return
    if (!hasCapabilities(bot) && !loaded.get(sessionId)?.size && !mounts.get(agents.get(sessionId)?.deref())?.size) return
    let agent
    try {
      agent = await rt.resolveAgent(sessionId, options)
    } catch (error) {
      if (error?.code === 'session/activation-timeout' || error?.code === 'coordination/dispatch-timeout') throw error
      rt.warn('ds-bot: capability Agent for %s could not be resolved: %s', sessionId, rt.redactSecrets(String(error)))
      return
    }
    trackAgent(agent)
    await prepare(agent, sessionId)
  }
  const effectRegistered = new WeakSet()
  const releaseTrackedSession = (sessionId, agent) => {
    const tracked = agents.get(sessionId)?.deref()
    const target = agent ?? tracked
    if (tracked === undefined || target === tracked) {
      agents.delete(sessionId)
      clearSession(sessionId)
      if (rt.isIdleUnloading?.(sessionId) !== true) {
        loaded.delete(sessionId)
        pendingDrops.delete(sessionId)
        frozenCatalogs.delete(sessionId)
      }
    }
    if (target === undefined) return undefined
    const agentMounts = mounts.get(target)
    const pending = [...(agentMounts?.values() ?? [])].map(mount => disposeMount(mount))
    agentMounts?.clear()
    mounts.delete(target)
    chains.delete(target)
    queued.delete(target)
    return pending.length > 0 ? Promise.allSettled(pending).then(() => {}) : undefined
  }
  const trackAgent = agent => {
    const sessionId = agent?.session?.id
    if (typeof sessionId !== 'string' || !agent.ctx) return
    if (agents.get(sessionId)?.deref() === agent) return
    agents.set(sessionId, new WeakRef(agent))
    if (!effectRegistered.has(agent)) {
      effectRegistered.add(agent)
      agent.ctx.effect(() => () => releaseTrackedSession(sessionId, agent), `ds-bot: capabilities ${sessionId}`)
    }
  }
  const offReleased = rt.onSessionReleased?.((sessionId, { agent } = {}) => releaseTrackedSession(sessionId, agent))
  const offArchived = ctx.on?.('workspace/session-archived', ({ sessionId } = {}) => {
    if (typeof sessionId !== 'string') return
    agents.delete(sessionId)
    clearSession(sessionId)
    loaded.delete(sessionId)
    pendingDrops.delete(sessionId)
    frozenCatalogs.delete(sessionId)
  })
  const liveAgentsService = () => {
    const svc = serviceOf(ctx, 'agents')
    return typeof svc?.get === 'function' ? svc : undefined
  }
  const trackBotAgents = async (bot, { onlyLive = false } = {}) => {
    const sessionIds = new Set()
    const missing = typeof bot.sessionMissing === 'string' ? bot.sessionMissing : undefined
    try {
      const sessionId = rt.chatOf(bot.id)
      if (typeof sessionId === 'string' && sessionId !== missing) sessionIds.add(sessionId)
    } catch (error) {
      rt.warn('ds-bot: capability chat session for %s could not be read: %s', bot.id, error)
    }
    try {
      for (const sessionId of rt.groupSessionsOf(bot.id) ?? []) {
        if (typeof sessionId === 'string' && sessionId !== missing) sessionIds.add(sessionId)
      }
    } catch (error) {
      rt.warn('ds-bot: capability group sessions for %s could not be read: %s', bot.id, error)
    }
    const agentsSvc = liveAgentsService()
    for (const sessionId of sessionIds) {
      const live = agentsSvc?.get(sessionId)
      if (live !== undefined) {
        trackAgent(live)
        continue
      }
      // Startup only tracks already-live Agents; cold Sessions mount capabilities via
      // agent/created when activated instead of force-resuming every Bot at boot.
      if (onlyLive) continue
      try {
        trackAgent(await rt.resolveAgent(sessionId))
      } catch (error) {
        if (isMissingSessionError(error)) continue
        rt.warn('ds-bot: capability Agent for %s could not be resolved: %s', sessionId, error)
      }
    }
  }

  async function capabilityEndpoint(endpoint, body = {}) {
    if (endpoint === 'capability-save') return capabilitySave(body, { ui: true })
    if (endpoint === 'capability-delete') return capabilityDelete(body.name, { ui: true })
    if (endpoint === 'capability-approve') return serializeMutation(async () => {
      await rt.load()
      writeCheck()
      const items = ensureLibrary()
      const item = own(items, String(body.name ?? ''))
      if (!item || item.kind !== 'mcp' || item.transport !== 'stdio') throw new Error(`No unapproved stdio MCP named ${body.name}.`)
      const beforeApproved = item.approved
      const beforeUpdatedAt = item.updatedAt
      const nextUpdatedAt = Date.now()
      await commitMutation({
        apply: () => {
          item.approved = true
          item.updatedAt = nextUpdatedAt
        },
        rollback: () => {
          if (own(ensureLibrary(), item.name) === item && item.updatedAt === nextUpdatedAt) {
            item.approved = beforeApproved
            item.updatedAt = beforeUpdatedAt
          }
        },
      })
      return item
    })
    if (endpoint === 'bot-capability') return serializeMutation(async () => {
      await rt.load()
      writeCheck()
      const bot = rt.botOf(String(body.botId ?? ''))
      if (!bot) throw new Error('Unknown Bot')
      if (joinedShadow(bot)) throw Object.assign(new Error(NODE_ONLY_REASON), { code: 'bot/refused' })
      const name = String(body.name ?? '')
      if (!own(library(), name)) throw new Error(`No capability named ${name}.`)
      return applyAttachment(bot, name, body.attached === true, body.mode)
    })
    throw new Error('Unknown capability operation.')
  }
  let secretsRev = 0
  let lastReconcileFingerprint = null
  const capabilityFingerprint = () => JSON.stringify([
    secretsRev,
    state.capabilities?.items,
    Object.values(state.bots ?? {}).map(bot => [
      bot.id,
      bot.sessionId,
      bot.capabilities,
      bot.packs,
      bot.capabilityOff,
      activeTasksOf(bot).map(task => task.sessionId),
    ]),
    Object.values(state.rooms ?? {}).map(room => [room.id, room.sessions]),
  ])
  const secretsChanged = rt.secretsChanged
  rt.secretsChanged = () => {
    secretsRev += 1
    secretsChanged?.()
    if (loadingSecrets === 0) void scheduleReconcile()
  }
  rt.capabilitiesStateSaved = () => {
    const fingerprint = capabilityFingerprint()
    if (fingerprint === lastReconcileFingerprint) return
    void scheduleReconcile()
  }
  const renderCatalog = sessionId => {
    const bot = botOfSession(sessionId)
    if (!bot || joinedShadow(bot)) return ''
    const lines = [...(bot.packs ?? [])].sort().flatMap(name => {
      const item = own(library(), name)
      if (!item) return []
      const summary = String(item.description || (item.kind === 'mcp' ? 'MCP server' : item.kind === 'skill' ? 'Skill instructions' : `Includes ${(item.items ?? []).join(', ') || 'no items'}`)).replace(/\s+/g, ' ').trim().slice(0, 120)
      return [`- ${name}: ${summary}`]
    })
    return lines.length ? ['# Feature packs', ...lines, 'Call use_pack when a task needs one of these packs.'].join('\n') : ''
  }
  const catalogFor = sessionId => {
    if (!botOfSession(sessionId)) return ''
    if (frozenCatalogs.has(sessionId)) return frozenCatalogs.get(sessionId)
    const text = renderCatalog(sessionId)
    frozenCatalogs.set(sessionId, text)
    return text
  }
  ctx.systemPrompt.section({ name: 'feature-packs', order: 10310, text: ({ agent }) => {
    if (agent?.ctx) trackAgent(agent)
    return catalogFor(agent?.id)
  } })
  const usePack = async (sessionId, name) => {
    await rt.load()
    const bot = botOfSession(sessionId)
    if (!bot) throw new Error('Only Bots on the team can use feature packs.')
    writeCheck()
    if (bot.capabilities?.includes(name)) return `${name} is already always on.`
    if (!bot.packs?.includes(name)) throw new Error(`${name} is not in your feature pack catalog.`)
    const leaves = expandCapabilityNames([name], library())
    const agent = await rt.resolveAgent(sessionId)
    trackAgent(agent)
    let entries = loaded.get(sessionId)
    if (!entries) loaded.set(sessionId, entries = new Map())
    for (const child of entries.get(name) ?? []) leaves.add(child)
    entries.set(name, leaves)
    pendingDrops.get(sessionId)?.delete(name)
    let timer
    const completed = await Promise.race([
      reconcileOne(agent).then(() => true),
      new Promise(resolve => { timer = setTimeout(resolve, rt.capabilityEnsureTimeoutMs ?? ENSURE_TIMEOUT_MS, false) }),
    ]).finally(() => clearTimeout(timer))
    const summary = [...leaves].map(child => {
      const status = sessionStatuses.get(bot.id)?.get(child)?.get(sessionId)
      if (!status || status.state === 'connecting') return `${child}: error (${completed ? 'mount did not publish a status' : 'mount did not finish within the time limit'})`
      return `${child}: ${status.state}${status.error ? ` (${status.error})` : ''}`
    }).join('\n') || `${name}: ready (empty pack)`
    if (typeof rt.codeModeDeltaFor === 'function') {
      const prefixes = [...leaves].map(child => `mcp__${child}__`)
      const allSchemas = agent.ctx?.tools?.getAll?.(agent) ?? agent.ctx?.tools?.schemas?.(agent) ?? []
      const mountedSchemas = allSchemas.filter(schema => prefixes.some(prefix => schema.name.startsWith(prefix)))
      const delta = rt.codeModeDeltaFor(sessionId, mountedSchemas)
      if (delta) return `${summary}\n\n${delta}`
    }
    return summary
  }
  const dropPack = async (sessionId, name) => {
    await rt.load()
    if (!botOfSession(sessionId)) throw new Error('Only Bots on the team can use feature packs.')
    writeCheck()
    if (!loaded.get(sessionId)?.has(name)) return `${name} is not loaded in this session.`
    let drops = pendingDrops.get(sessionId)
    if (!drops) pendingDrops.set(sessionId, drops = new Set())
    drops.add(name)
    return `${name} will be dropped at the end of this turn.`
  }
  ctx.on('session/event', async function finishFeaturePacks(session, event) {
    if (event.type !== 'turn/start' && event.type !== 'turn/end') return
    const sessionId = session?.id
    if (frozenCatalogs.has(sessionId) && frozenCatalogs.get(sessionId) !== renderCatalog(sessionId)) frozenCatalogs.delete(sessionId)
    if (event.type !== 'turn/end') return
    const entries = loaded.get(sessionId)
    if (!entries) return
    const bot = botOfSession(sessionId)
    for (const name of entries.keys()) {
      if (pendingDrops.get(sessionId)?.has(name) || !bot?.packs?.includes(name) || !own(library(), name)) entries.delete(name)
      else entries.set(name, expandCapabilityNames([name], library()))
    }
    pendingDrops.delete(sessionId)
    if (!entries.size) {
      loaded.delete(sessionId)
      rt.syncScopedSession?.(sessionId)
    }
    const agent = agents.get(sessionId)?.deref()
    if (agent) {
      await pruneAgent(agent)
      void reconcileOne(agent).catch(error => rt.warn('ds-bot: capability reconcile for %s failed: %s', sessionId, error))
    }
  })
  // Creation waits for these listeners, so a new Agent's first request already has its
  // tools and skill catalog. agent/pre-step is too late: a step assembles its tools first.
  ctx.on('agent/created', async function prepareCapabilities({ agent, signal }) {
    trackAgent(agent)
    try {
      signal?.throwIfAborted?.()
      await rt.load()
      signal?.throwIfAborted?.()
      const bot = botOfSession(agent.session.id)
      const sessionId = agent.session.id
      if (hasCapabilities(bot) || (loaded.get(sessionId)?.size ?? 0) > 0) await prepare(agent, sessionId)
    } catch (error) {
      rt.warn('ds-bot: capability load failed: %s', error)
    }
  })
  ctx.effect(() => {
    void rt.load().then(async () => {
      // New Agents prepare capabilities on creation. Warming a retained chat
      // would open its history and connect its MCP servers during startup.
      for (const bot of Object.values(state.bots)) {
        if (hasCapabilities(bot)) await trackBotAgents(bot, { onlyLive: true })
      }
      await scheduleReconcile()
    }).catch(error => rt.warn('ds-bot: capability startup failed: %s', error))
    return async () => {
      stopped = true
      offReleased?.()
      offArchived?.()
      const live = [...mounts.values()]
      mounts.clear()
      agents.clear()
      sessionStatuses.clear()
      loaded.clear()
      pendingDrops.clear()
      frozenCatalogs.clear()
      statusesCache = undefined
      await Promise.all(live.flatMap(agentMounts => [...agentMounts.values()].map(disposeMount)))
      await Promise.all([...hosts.keys()].map(dropHost))
    }
  }, 'ds-bot: capabilities')

  // ── What the hub shares with its nodes (capability sharing, fork.131) ──
  // The hub mounts each shared MCP once, for the nodes, apart from the mounts of its own Bots. Nodes get its interface
  // (tool names, descriptions, schemas) and call it through the hub; the command, URL, headers and secrets stay here.
  const hosts = new Map()   // name → { key, tools: Map<name, definition>, fiber?, error? }
  let sharedConnectors = new Set()
  const connectorDescriptions = new Map()
  const hostListeners = new Set()
  const onHub = () => {
    try { return typeof rt.ctx?.get?.('remote-agent:registry')?.send === 'function' } catch { return false }
  }
  const shareable = item => item.kind === 'mcp' && !item.sharedFrom && item.share !== false
    && (item.transport !== 'stdio' || item.approved === true) && !(item.createdBy && rt.isPrivate?.(item.createdBy))
  // Whose grants resolve a shared MCP's secrets: the Bot that made it, else a Main Bot.
  const hostOwnerOf = item => (item.createdBy && rt.botOf?.(item.createdBy) ? item.createdBy : state.mainBotIds?.[0])
  const dropHost = async name => {
    const host = hosts.get(name)
    hosts.delete(name)
    if (host?.fiber) await Promise.resolve().then(() => host.fiber.dispose()).catch(() => {})
  }
  const mountHost = async item => {
    const existing = hosts.get(item.name)
    let config
    try {
      // A connector brings its own mount config (the hub's local gateway adds the credentials).
      config = item.connectorConfig ?? configFor(item, hostOwnerOf(item), true)
    } catch (error) {
      const message = rt.redactSecrets(String(error?.message ?? error)).slice(0, 300)
      if (existing?.error === message) return false
      await dropHost(item.name)
      hosts.set(item.name, { key: undefined, tools: new Map(), error: message })
      return true
    }
    const key = createHash('sha256').update(JSON.stringify(config)).digest('hex')
    if (existing?.key === key && existing.error === undefined) return false
    // A mount that failed waits before it is tried again (a changed config does not wait): a pass runs for every roster
    // push and every node's catalog, and a failed mount that is redone on each of them was 1,620 mounts in two minutes (issue #7).
    const now = (rt.config?.now ?? Date.now)()
    if (existing?.key === key && existing.error !== undefined && now < (existing.retryAt ?? 0)) return false
    const attempts = existing?.key === key ? (existing.attempts ?? 0) + 1 : 1
    await dropHost(item.name)
    const host = { key, config, requiredSecrets: item.connectorRequiredSecrets ?? (item.connectorConfig ? [] : [...referencedSecretNames(item)]), tools: new Map(), error: undefined, fiber: undefined, attempts, retryAt: 0 }
    hosts.set(item.name, host)
    try {
      const plugin = await loadMcpPlugin()
      const tools = { register: definition => { host.tools.set(definition.name, definition); return () => { host.tools.delete(definition.name) } } }
      const base = typeof ctx.extend === 'function' ? ctx.extend({ tools }) : Object.assign(Object.create(ctx), { tools })
      host.fiber = base.plugin(plugin, config)
      await host.fiber.await()
    } catch (error) {
      host.error = describeFailure(error)
      host.retryAt = now + Math.min(5_000 * 2 ** (attempts - 1), 5 * 60_000)
      logFailure(`the shared MCP ${item.name} could not be mounted (attempt ${attempts}, next try in ${Math.round((host.retryAt - now) / 1000)} s)`, error)
    }
    return true
  }
  let hostPass
  let hostPassNext
  let runtimeRevision = randomUUID().replaceAll('-', '').slice(0, 16)
  // One pass at a time. A caller that comes while a pass runs gets a pass that starts after it (the state may have
  // changed since the running one read it), shared by every caller that comes meanwhile.
  const syncHosts = () => {
    if (!onHub() || stopped) return Promise.resolve(false)
    const start = () => {
      hostPass = pass().finally(() => { hostPass = undefined })
      return hostPass
    }
    if (hostPass === undefined) return start()
    hostPassNext ??= hostPass.catch(() => {}).then(() => { hostPassNext = undefined; return start() })
    return hostPassNext
  }
  // Brings the hub's mounts in line with what is shared now. True when what the nodes see changed.
  const pass = async () => {
    let changed = false
    const wanted = new Map(Object.values(library()).filter(shareable).map(item => [item.name, item]))
    // Connected connectors (GitHub, Notion, a custom one ...) are shared the same way; a library item never has a
    // connector's name, those are reserved.
    let connectors = []
    try { connectors = await rt.connectorHosts?.() ?? [] } catch { connectors = [] }
    sharedConnectors = new Set(connectors.map(entry => entry.name))
    for (const entry of connectors) {
      connectorDescriptions.set(entry.name, entry.description)
      wanted.set(entry.name, { name: entry.name, kind: 'mcp', description: entry.description, connectorConfig: entry.config, connectorRequiredSecrets: entry.requiredSecrets ?? [] })
    }
    for (const name of [...hosts.keys()]) if (!wanted.has(name)) { await dropHost(name); changed = true }
    for (const item of wanted.values()) if (await mountHost(item)) changed = true
    if (changed) {
      runtimeRevision = randomUUID().replaceAll('-', '').slice(0, 16)
      for (const listener of hostListeners) { try { listener() } catch { /* a listener must not stop the others */ } }
    }
    return changed
  }
  const MAX_SHARED_TOOLS = 100
  const MAX_SCHEMA_BYTES = 8 * 1024
  // What a node is told about each shared MCP: its interface only.
  const sharedCatalog = async nodeId => {
    await syncHosts()
    const out = []
    for (const [name, host] of hosts) {
      const item = own(library(), name) ?? (sharedConnectors.has(name) ? { name, description: '' } : undefined)
      if (!item) continue
      const tools = []
      for (const definition of host.tools.values()) {
        if (tools.length >= MAX_SHARED_TOOLS) break
        let schema = definition.parameters
        if (schema !== undefined && Buffer.byteLength(JSON.stringify(schema), 'utf8') > MAX_SCHEMA_BYTES) schema = { type: 'object', additionalProperties: true }
        tools.push({ name: definition.name, description: String(definition.description ?? '').slice(0, 1000), ...(schema === undefined ? {} : { inputSchema: schema }) })
      }
      const disabledTools = {}
      if (typeof nodeId === 'string') for (const bot of Object.values(state.bots ?? {})) {
        if (bot?.origin !== 'joined' || bot.worker?.nodeId !== nodeId) continue
        const prefixes = rt.connectorOffFor?.(bot.id) ?? []
        const blocked = tools.filter(tool => prefixes.some(prefix => tool.name.startsWith(prefix))).map(tool => tool.name)
        if (blocked.length > 0) disabledTools[bot.worker.remoteBotId] = blocked
      }
      out.push({ name, kind: 'mcp', description: String(item.description || connectorDescriptions.get(name) || '').slice(0, 500), ok: host.error === undefined && tools.length > 0, ...(host.error === undefined ? {} : { reason: host.error }), tools, ...(Object.keys(disabledTools).length > 0 ? { disabledTools } : {}) })
    }
    return out
  }
  const SHARED_RESULT_MAX = 60 * 1024
  // Configs are returned only to the authenticated requesting node over team/act-result. They are
  // never included in the durable catalog frame and are held only in that node's process memory.
  const runtimeCatalog = async nodeId => {
    if (typeof nodeId !== 'string' || nodeId === '') return []
    await syncHosts()
    const out = []
    const sharedSecrets = new Set(rt.sharedSecretNames?.() ?? [])
    for (const [name, host] of hosts) {
      if (host.error !== undefined || !host.config || !(shareable(own(library(), name) ?? {}) || sharedConnectors.has(name))) continue
      if ((host.requiredSecrets ?? []).some(secretName => !sharedSecrets.has(secretName))) continue
      out.push({ name, config: host.config })
    }
    const bytes = Buffer.byteLength(JSON.stringify(out), 'utf8')
    if (bytes > SHARED_RESULT_MAX) throw new Error(`Shared runtime configuration is ${bytes} bytes; the secure reply limit is ${SHARED_RESULT_MAX} bytes.`)
    return { rev: createHash('sha256').update(JSON.stringify([runtimeRevision, rt.secretsRev?.()])).digest('hex').slice(0, 16), items: out }
  }
  // One call from a node Bot, run here as that Bot's shadow. Returns the result as text.
  const callShared = async (name, toolName, args, { callId = randomUUID(), signal } = {}) => {
    await syncHosts()
    const host = hosts.get(name)
    if (!host || !(shareable(own(library(), name) ?? {}) || sharedConnectors.has(name))) throw new Error(`${name} is not shared with the nodes.`)
    if (host.error !== undefined) throw new Error(`${name} is not available on the hub: ${host.error}`)
    const definition = host.tools.get(toolName)
    if (!definition) throw new Error(`${name} has no tool ${toolName}.`)
    const exec = { signal: signal ?? new AbortController().signal, callId }
    const value = await definition.execute(args ?? {}, exec)
    const blocks = typeof definition.output?.render === 'function' ? definition.output.render(args ?? {}, value) : [{ type: 'text', text: JSON.stringify(value) }]
    let text = rt.redactSecrets(blocks.map(block => (block?.type === 'text' ? block.text : '[non-text content left out]')).join('\n'))
    if (Buffer.byteLength(text, 'utf8') > SHARED_RESULT_MAX) text = `${Buffer.from(text, 'utf8').subarray(0, SHARED_RESULT_MAX).toString('utf8')}\n[result cut: it was longer than ${SHARED_RESULT_MAX / 1024} KiB]`
    return text
  }
  rt.sharedMcp = {
    catalog: sharedCatalog,
    runtimeCatalog,
    runtimeRevision: () => createHash('sha256').update(JSON.stringify([runtimeRevision, rt.secretsRev?.()])).digest('hex').slice(0, 16),
    call: callShared,
    sync: syncHosts,
    onChange: listener => { hostListeners.add(listener); return () => hostListeners.delete(listener) },
    has: name => hosts.has(name),
  }

  Object.assign(rt, {
    capabilitySave,
    capabilityDelete,
    dropOrphanCapabilities,
    capabilityEndpoint,
    capabilityLibraryView: libraryView,
    capabilityStatusesView,
    reconcileCapabilities: reconcile,
    scheduleCapabilitiesReconcile: scheduleReconcile,
    ensureCapabilities,
    expandCapabilities: names => expandCapabilityNames(names, library()),
    changeCapabilityAttachment: changeAttachment,
    usePack,
    dropPack,
    hasLoadedPacks: sessionId => (loaded.get(sessionId)?.size ?? 0) > 0,
    loadedPacksOf: sessionId => new Set(loaded.get(sessionId)?.keys() ?? []),
  })
}
