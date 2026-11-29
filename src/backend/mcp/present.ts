/**
 * How Lumovi shows clusters to AI assistants: what tells them most for the
 * fewest words, and never a Secret's values.
 */
import { stringify } from 'yaml'
import type { KubeObject, Revision } from '@shared/api'
import {
  containerStatuses,
  conventionalStatus,
  replicaCounts,
  STATUS_BY_KIND,
  type Status,
} from '@shared/health'
import type { AiAccess } from '@shared/ai-permissions'
import { isBuiltinKind, type ResourceKind } from '@shared/resources'

type EnvAccess = AiAccess['env']

const LAST_APPLIED = 'kubectl.kubernetes.io/last-applied-configuration'

export const yaml = (value: unknown) =>
  stringify(value, { lineWidth: 0, aliasDuplicateObjects: false })

/**
 * An object as an assistant reads it: without what's large and says little
 * (managed fields, the last applied configuration), with a Secret's values
 * hidden, keeping their keys (unless its rules show them), and env values as
 * its rules say. As the person sees it in a change they approve, too.
 */
export function readable(
  object: KubeObject,
  { secrets = 'keys', env = 'show' }: { secrets?: 'values' | 'keys'; env?: EnvAccess } = {},
): KubeObject {
  const copy = structuredClone(object)
  delete copy.metadata.managedFields
  const annotations = copy.metadata.annotations
  if (annotations) {
    delete annotations[LAST_APPLIED]
    if (Object.keys(annotations).length === 0) delete copy.metadata.annotations
  }
  hideEnv(copy, env)
  if (copy.kind === 'Secret' && secrets === 'keys') {
    for (const field of ['data', 'stringData'] as const) {
      const values = copy[field] as Record<string, string> | undefined
      if (values) copy[field] = Object.fromEntries(Object.keys(values).map((k) => [k, HIDDEN]))
    }
  }
  return copy
}

/**
 * A change's object before and after, as the person approving it sees them: each `readable`, and
 * where a Secret's value changes, the one after says so, with neither value (LMV-414). (A key
 * added or removed is a line of its own already.)
 */
export function readableChange(
  before: KubeObject | null,
  after: KubeObject | null,
): { before: KubeObject | null; after: KubeObject | null } {
  const shown = { before: before && readable(before), after: after && readable(after) }
  if (before?.kind !== 'Secret' || after?.kind !== 'Secret') return shown
  // (By `data` alone: both are the API server's, a read and a dry run, which folds `stringData`
  // into `data`. A `stringData` key, were there one, shows hidden on both sides all the same.)
  const was = new Map(Object.entries((before.data ?? {}) as Record<string, string>))
  const is = (after.data ?? {}) as Record<string, string>
  const values = shown.after!.data as Record<string, string> | undefined
  for (const key of Object.keys(values ?? {})) {
    if (was.has(key) && was.get(key) !== is[key]) values![key] = HIDDEN_CHANGED
  }
  return shown
}

/** What an event is about. */
export const involved = (event: KubeObject) =>
  event.involvedObject as { kind: string; name: string; namespace?: string }

/** In place of what an assistant may not read: a Secret's values, env values. */
export const HIDDEN = '(hidden by Lumovi)'

/** In place of a Secret's value a change changes: that it changes, and neither value. */
export const HIDDEN_CHANGED = '(changed, hidden by Lumovi)'

/** Words in env names that say they hold what shouldn't be read: passwords, tokens, keys… */
const SENSITIVE_WORDS = new Set(
  [
    'pass password passwd passphrase pwd pw secret secrets token tokens key keys apikey',
    'credential credentials cred creds auth authorization private cert certificate dsn',
    'jwt bearer pat sk session cookie salt sig signature hmac conn connstr',
  ]
    .join(' ')
    .split(' '),
)
/** The same, run together in a name: DBPASSWORD, GITHUBTOKEN… */
const SENSITIVE_RUN = /password|passwd|secret|token|apikey|privatekey|credential|connectionstring/
/**
 * Values that carry credentials: a URL with a password (postgres://app:pw@db,
 * redis://:pw@cache), one with a token in its query (?access_token=…, &sig=…),
 * or a webhook's address, which is its own secret.
 */
const CREDENTIAL_VALUES = [
  /:\/\/[^/\s@]*:[^/\s@]+@/,
  /[?&][^=&\s]*(token|key|secret|sig|signature|password|passwd|pass|auth|code|credential)[^=&\s]*=[^&\s]/i,
  /^https:\/\/(hooks\.slack\.com|discord(app)?\.com\/api\/webhooks|[^/\s]*\.webhook\.office\.com)\//i,
]

/** Whether an env var's name says it holds what shouldn't be read: by its words (DB_PASSWORD, apiKey), or run together. */
function sensitiveName(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
  return words.some((word) => SENSITIVE_WORDS.has(word)) || SENSITIVE_RUN.test(words.join(''))
}

/**
 * Hides env values, wherever an object has containers (pods, workloads'
 * templates, custom resources' too): sensitive ones (by their name, or a
 * value that carries credentials), or all.
 */
export function hideEnv(object: KubeObject, which: EnvAccess): void {
  if (which === 'show') return
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(walk)
    else if (value !== null && typeof value === 'object') {
      for (const [key, inner] of Object.entries(value)) {
        if (key === 'env' && Array.isArray(inner)) inner.forEach((variable) => hide(variable))
        else walk(inner)
      }
    }
  }
  const hide = (variable: unknown) => {
    const { name, value } = Object(variable) as { name?: unknown; value?: unknown }
    if (typeof name !== 'string' || typeof value !== 'string') return
    if (
      which === 'all' ||
      sensitiveName(name) ||
      CREDENTIAL_VALUES.some((pattern) => pattern.test(value))
    ) {
      ;(variable as { value: string }).value = HIDDEN
    }
  }
  walk(object)
}

/** An object's health, by Lumovi's rules for its kind, or the conventions controllers follow. */
export function statusOf(kind: ResourceKind, object: KubeObject): Status | null {
  return isBuiltinKind(kind) ? (STATUS_BY_KIND[kind]?.(object) ?? null) : conventionalStatus(object)
}

/** A status in words: "CrashLoopBackOff (critical): back-off restarting failed container". */
export const describeStatus = ({ label, health, detail }: Status) =>
  `${label} (${health})${detail ? `: ${detail}` : ''}`

/** How long ago, as kubectl shows ages: 45s, 12m, 5h, 3d. */
export function age(timestamp: string, now: number): string {
  const seconds = Math.max(0, Math.floor((now - Date.parse(timestamp)) / 1000))
  if (seconds < 120) return `${seconds}s`
  if (seconds < 7_200) return `${Math.floor(seconds / 60)}m`
  if (seconds < 172_800) return `${Math.floor(seconds / 3_600)}h`
  return `${Math.floor(seconds / 86_400)}d`
}

/** One object in a list: its name, health and age, and what its kind's table shows. */
export function row(kind: ResourceKind, object: KubeObject, now: number): Record<string, unknown> {
  const status = statusOf(kind, object)
  return {
    name: object.metadata.name,
    ...(object.metadata.namespace ? { namespace: object.metadata.namespace } : {}),
    ...(status ? { status: describeStatus(status) } : {}),
    age: age(object.metadata.creationTimestamp!, now),
    ...columns(kind, object),
  }
}

function columns(kind: ResourceKind, o: KubeObject): Record<string, unknown> {
  switch (kind) {
    case 'Pod': {
      const statuses = containerStatuses(o)
      return {
        ready: `${statuses.filter((c) => c.ready).length}/${o.spec.containers.length}`,
        restarts: statuses.reduce((sum, c) => sum + c.restartCount, 0),
        node: o.spec.nodeName,
      }
    }
    case 'Deployment':
    case 'StatefulSet':
    case 'ReplicaSet':
    case 'DaemonSet': {
      const { ready, desired } = replicaCounts(o)
      return {
        ready: `${ready}/${desired}`,
        images: o.spec.template.spec.containers.map((c: { image: string }) => c.image),
      }
    }
    case 'Service':
      return {
        type: o.spec.type,
        clusterIP: o.spec.clusterIP,
        ports: (o.spec.ports ?? []).map(
          (p: { port: number; protocol: string }) => `${p.port}/${p.protocol}`,
        ),
      }
    case 'Node':
      return {
        roles: Object.keys(o.metadata.labels!)
          .filter((label) => label.startsWith('node-role.kubernetes.io/'))
          .map((label) => label.slice('node-role.kubernetes.io/'.length)),
        version: o.status?.nodeInfo?.kubeletVersion,
      }
    default:
      return {}
  }
}

/** What the API server keeps for itself: not what a change sets. */
const SERVER_KEPT = ['uid', 'resourceVersion', 'generation', 'creationTimestamp', 'managedFields']

/** Every field an object sets, by its path ("spec.replicas"), as JSON; not its status. */
function fields(object: KubeObject | null): Map<string, string> {
  const found = new Map<string, string>()
  const walk = (value: unknown, path: string) => {
    if (value !== null && typeof value === 'object') {
      for (const [key, inner] of Object.entries(value)) walk(inner, `${path}.${key}`)
    } else found.set(path, JSON.stringify(value))
  }
  if (object) {
    const { status: _status, metadata, ...rest } = object
    walk(
      {
        ...rest,
        metadata: Object.fromEntries(
          Object.entries(metadata).filter(([key]) => !SERVER_KEPT.includes(key)),
        ),
      },
      '',
    )
  }
  return found
}

/**
 * What a change does, as text to compare: each field it sets, changes or
 * removes, from what to what. The same change to an object that has changed
 * elsewhere (its status, other fields) does the same.
 */
export function changesOf(before: KubeObject | null, after: KubeObject | null): string {
  const was = fields(before)
  const is = fields(after)
  return [...new Set([...was.keys(), ...is.keys()])]
    .filter((path) => was.get(path) !== is.get(path))
    .sort()
    .map((path) => `${path}: ${was.get(path)} → ${is.get(path)}`)
    .join('\n')
}

/** An annotation longer than this is left out of an object as it's shown, unless it's asked for. */
export const LONG_ANNOTATION = 1_000

/**
 * Of an object as it's shown: annotations too long to be read at a glance (a tool's own record
 * of the object, often), each left out in words that say how long it is and how to have it.
 */
export function withoutLongAnnotations(object: KubeObject): KubeObject {
  const annotations = object.metadata.annotations
  if (!annotations) return object
  const long = Object.entries(annotations).filter(([, value]) => value.length > LONG_ANNOTATION)
  if (long.length === 0) return object
  const copy = structuredClone(object)
  for (const [key, value] of long) {
    copy.metadata.annotations![key] =
      `(${value.length} characters, left out: ask for the field metadata.annotations to have it)`
  }
  return copy
}

/**
 * Only these fields of an object, by dotted paths (`spec.replicas`, `status`,
 * `spec.template.spec.containers.image`): a list along the way is followed into each of its
 * items. Its kind, name and namespace are always there; a path that leads nowhere is said so.
 */
export function fieldsOf(object: KubeObject, paths: readonly string[]): Record<string, unknown> {
  const picked: Record<string, unknown> = {
    kind: object.kind,
    name: object.metadata.name,
    ...(object.metadata.namespace ? { namespace: object.metadata.namespace } : {}),
  }
  const follow = (value: unknown, steps: readonly string[]): unknown => {
    if (steps.length === 0) return value
    if (Array.isArray(value)) return value.map((item) => follow(item, steps))
    if (typeof value !== 'object' || value === null || !Object.hasOwn(value, steps[0]!)) {
      return undefined
    }
    return follow((value as Record<string, unknown>)[steps[0]!], steps.slice(1))
  }
  for (const path of paths) {
    const found = follow(object, path.split('.'))
    picked[path] = found === undefined ? '(not in this object)' : found
  }
  return picked
}

/**
 * The reasons that say a warning's trouble is over, by the warning's reason: an object that was
 * scheduled after failing to be, an image pulled after failing to be, a node ready again. (Not a
 * back-off: a container started after one is still the one that keeps crashing.)
 */
/** Whether a "Failed" event's message is a failure to pull an image. */
const pullFailed = (message: string) =>
  message.startsWith('Failed to pull image') || /ErrImagePull|ImagePullBackOff/.test(message)

const RESOLVED_BY: Readonly<Record<string, readonly string[]>> = {
  FailedScheduling: ['Scheduled'],
  FailedCreate: ['SuccessfulCreate'],
  FailedAttachVolume: ['SuccessfulAttachVolume'],
  FailedMount: ['SuccessfulMountVolume'],
  Failed: ['Pulled'],
  ErrImagePull: ['Pulled'],
  NodeNotReady: ['NodeReady'],
}

/**
 * Of a warning, the later event about the same object that says its trouble is over, if one
 * among `events` does: as the warning's own reason is resolved, and after it was last seen.
 */
export function resolvedBy(
  warning: KubeObject,
  events: readonly KubeObject[],
  seen: (event: KubeObject) => number,
): KubeObject | undefined {
  const by = RESOLVED_BY[String(warning.reason)]
  if (warning.type !== 'Warning' || !by) return undefined
  // (The kubelet's "Failed" is any failure to start a container: only a pull's is over once
  // its image is pulled. A missing key, say, fails again right after "Pulled", on every try.)
  if (warning.reason === 'Failed' && !pullFailed(String(warning.message ?? ''))) {
    return undefined
  }
  const about = involved(warning)
  return events
    .filter((event) => {
      const theirs = involved(event)
      return (
        event.type === 'Normal' &&
        by.includes(String(event.reason)) &&
        theirs.kind === about.kind &&
        theirs.name === about.name &&
        theirs.namespace === about.namespace &&
        seen(event) > seen(warning)
      )
    })
    .sort((a, b) => seen(b) - seen(a))[0]
}

/** The digest an image resolved to, as a container's imageID says it: sha256:…, or nothing. */
export const digestOf = (imageID: string | undefined) => /sha256:[0-9a-f]+/.exec(imageID ?? '')?.[0]

/**
 * A workload's rollouts as an assistant reads them, as `revisions` lists them: when each was
 * made and why, whether it runs now, and each container's image with the digest its pods pulled.
 * Where none of its pods is left, it says so: an old one's digests went with them. Without
 * `pods` (they couldn't be listed), its images alone.
 */
export function rollouts(
  revisions: readonly Revision[],
  pods: readonly KubeObject[] | undefined,
  now: number,
) {
  return revisions.map((r) => {
    const own = (pods ?? []).filter((pod) =>
      r.pods.values.includes(pod.metadata.labels?.[r.pods.label] ?? ''),
    )
    const statuses: { name: string; imageID?: string }[] = own.flatMap((pod) => [
      ...((pod.status?.initContainerStatuses ?? []) as { name: string; imageID?: string }[]),
      ...containerStatuses(pod),
    ])
    const spec = r.template.spec as { initContainers?: Named[]; containers?: Named[] }
    return {
      revision: r.revision,
      made: `${r.createdAt} (${age(r.createdAt, now)} ago)`,
      ...(r.current ? { current: true } : {}),
      ...(r.changeCause ? { changeCause: r.changeCause } : {}),
      ...(pods ? { pods: own.length } : {}),
      containers: [...(spec.initContainers ?? []), ...(spec.containers ?? [])].map((c) => {
        if (!pods) return { name: c.name, image: c.image }
        const digests = [
          ...new Set(
            statuses
              .filter((s) => s.name === c.name)
              .map((s) => digestOf(s.imageID))
              .filter((d): d is string => d !== undefined),
          ),
        ]
        return {
          name: c.name,
          image: c.image,
          ...(own.length === 0
            ? { digest: 'no pod of it is left to say' }
            : digests.length === 0
              ? { digest: 'none of its pods has pulled it yet' }
              : digests.length === 1
                ? { digest: digests[0] }
                : // (A tag that moved between its pods' pulls.)
                  { digests }),
        }
      }),
    }
  })
}

interface Named {
  name: string
  image?: string
}
